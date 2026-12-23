//! Development-only interactive harness.
//!
//! Drives the engine library directly: lists peers, asks for every incoming
//! offer, accepts or declines, sends files and shows progress. It is never
//! installed as a service, opens no control socket and cannot be selected by
//! configuration, environment or RPC. It refuses to run without an
//! interactive stdin and declines pending offers on EOF or input error.

use std::collections::VecDeque;
use std::io::{BufRead, IsTerminal};
use std::path::PathBuf;
use std::process::ExitCode;

use hyprlink_ls_engine::config::{EngineConfig, LocalSendSettings};
use hyprlink_ls_engine::engine::{Engine, EngineHandle};
use hyprlink_ls_engine::events::EngineEvent;
use hyprlink_ls_engine::logging;
use hyprlink_ls_engine::mode::ApprovalMode;
use hyprlink_ls_engine::receive::IncomingDecision;
use hyprlink_ls_engine::send::SendTargetParams;

fn main() -> ExitCode {
    if !std::io::stdin().is_terminal() {
        eprintln!("engine-harness needs an interactive terminal on stdin");
        return ExitCode::from(2);
    }
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("could not start the async runtime: {error}");
            return ExitCode::FAILURE;
        }
    };
    match runtime.block_on(run()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("engine-harness failed: {error:#}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> anyhow::Result<()> {
    // The harness opens no control socket, so a missing runtime directory is
    // not fatal here.
    let runtime_dir = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let config =
        EngineConfig::from_values_with(&runtime_dir, None, None, LocalSendSettings::from_env()?)?;
    logging::init("warn");

    let handle = Engine::new(config, ApprovalMode::Harness).start().await?;
    let status = handle.status();
    println!(
        "HyprLink engine harness\n  alias:       {}\n  fingerprint: {}\n  port:        {}\n  receive dir: {}\n  multicast:   {}",
        status["alias"].as_str().unwrap_or("?"),
        status["fingerprint"].as_str().unwrap_or("?"),
        status["port"],
        status["receiveDir"].as_str().unwrap_or("?"),
        status["discovery"]["multicastError"]
            .as_str()
            .unwrap_or("available (untested)")
    );
    println!("Type `help` for commands. Ctrl+D declines pending offers and exits.");

    let result = interact(handle).await;
    result
}

async fn interact(handle: EngineHandle) -> anyhow::Result<()> {
    let mut events = handle.subscribe();
    let (line_tx, mut line_rx) = tokio::sync::mpsc::channel::<String>(16);
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            match line {
                Ok(line) => {
                    if line_tx.blocking_send(line).is_err() {
                        return;
                    }
                }
                Err(_) => return,
            }
        }
    });

    let mut prompts: VecDeque<String> = VecDeque::new();
    loop {
        tokio::select! {
            event = events.recv() => {
                match event {
                    Ok(event) => {
                        if let Some(prompt) = show_event(&event, &mut prompts) {
                            println!("{prompt}");
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        println!("[harness] {skipped} events were dropped; state may be stale");
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            line = line_rx.recv() => {
                match line {
                    Some(line) => {
                        let line = line.trim().to_string();
                        if let Some(request_id) = prompts.front().cloned() {
                            // While an offer waits, the answer is y/n; every
                            // other input declines (fail closed).
                            prompts.pop_front();
                            let accept = matches!(line.to_ascii_lowercase().as_str(), "y" | "yes");
                            let decision = if accept {
                                IncomingDecision::Accept { file_ids: None }
                            } else {
                                IncomingDecision::Decline
                            };
                            let outcome = handle.resolve_incoming(&request_id, decision);
                            println!("[harness] decision for {request_id}: {outcome:?}");
                            continue;
                        }
                        match handle_command(&handle, &line).await {
                            CommandOutcome::Continue => {}
                            CommandOutcome::Quit => break,
                        }
                    }
                    None => {
                        // EOF: decline whatever is still pending.
                        let declined = handle.decline_all_pending("harness input closed");
                        if declined > 0 {
                            println!("[harness] declined {declined} pending offer(s)");
                        }
                        break;
                    }
                }
            }
        }
    }

    handle.shutdown().await?;
    Ok(())
}

/// Prints an event; returns a prompt line when an offer needs an answer.
fn show_event(event: &EngineEvent, prompts: &mut VecDeque<String>) -> Option<String> {
    let data = &event.data;
    match event.name {
        "localsend.device.discovered" | "localsend.device.updated" => {
            println!(
                "[device] {} ({}) {}:{} verified={}",
                data["alias"].as_str().unwrap_or("?"),
                data["fingerprint"].as_str().unwrap_or("?"),
                data["channels"][0]["protocol"].as_str().unwrap_or("?"),
                data["channels"][0]["port"],
                data["verified"]
            );
            None
        }
        "localsend.device.expired" => {
            println!(
                "[device] expired: {}",
                data["fingerprint"].as_str().unwrap_or("?")
            );
            None
        }
        "localsend.incoming.request" => {
            let request_id = data["requestId"].as_str().unwrap_or("?").to_string();
            let verification = data["verification"].as_str().unwrap_or("unavailable");
            println!(
                "[offer] {} from {} ({}, paired={})",
                request_id,
                data["senderAlias"].as_str().unwrap_or("?"),
                verification,
                data["paired"]
            );
            if let Some(message) = data["messagePreview"].as_str() {
                println!("  message: {message}");
            }
            if let Some(files) = data["files"].as_array() {
                for file in files {
                    println!(
                        "  - {} ({} bytes)",
                        file["name"].as_str().unwrap_or("?"),
                        file["size"]
                    );
                }
            }
            println!("  total: {} bytes", data["totalBytes"]);
            prompts.push_back(request_id);
            Some("Accept? [y/N]".to_string())
        }
        "localsend.incoming.resolved" => {
            let request_id = data["requestId"].as_str().unwrap_or("?").to_string();
            prompts.retain(|id| id != &request_id);
            println!(
                "[offer] {} resolved: {} ({})",
                request_id,
                data["decision"].as_str().unwrap_or("?"),
                data["reason"].as_str().unwrap_or("")
            );
            None
        }
        "localsend.transfer.started" => {
            println!(
                "[transfer] started {} {} -> {}",
                data["transferId"].as_str().unwrap_or("?"),
                data["direction"].as_str().unwrap_or("?"),
                data["peer"]["alias"].as_str().unwrap_or("?")
            );
            None
        }
        "localsend.transfer.progress" => {
            let total = data["totalBytes"].as_u64().unwrap_or(0);
            let sent = data["transferredBytes"].as_u64().unwrap_or(0);
            let percent = sent.saturating_mul(100).checked_div(total).unwrap_or(100);
            let speed = data["speedBytesPerSec"].as_f64().unwrap_or(0.0);
            println!(
                "[transfer] {}: {sent}/{total} bytes ({percent}%, {speed:.0} B/s)",
                data["transferId"].as_str().unwrap_or("?")
            );
            None
        }
        "localsend.transfer.completed"
        | "localsend.transfer.failed"
        | "localsend.transfer.cancelled" => {
            println!(
                "[transfer] {}: {}{}",
                data["transferId"].as_str().unwrap_or("?"),
                event.name.rsplit('.').next().unwrap_or("?"),
                data["reason"]
                    .as_str()
                    .map(|reason| format!(" ({reason})"))
                    .unwrap_or_default()
            );
            None
        }
        "localsend.status" => {
            let state = data["listener"]["state"].as_str().unwrap_or("?");
            if state != "listening" {
                println!(
                    "[engine] listener {state}: {}",
                    data["listener"]["error"].as_str().unwrap_or("")
                );
            }
            None
        }
        _ => None,
    }
}

enum CommandOutcome {
    Continue,
    Quit,
}

async fn handle_command(handle: &EngineHandle, line: &str) -> CommandOutcome {
    let mut parts = line.split_whitespace();
    let Some(command) = parts.next() else {
        return CommandOutcome::Continue;
    };
    match command {
        "help" => {
            println!(
                "commands:\n  status\n  devices\n  discover <ip> <port>\n  pair <fingerprint>\n  send <fingerprint> <path>...\n  send-ip <ip> <port> <path>...\n  offers\n  accept <requestId> [fileId...]\n  decline <requestId>\n  transfers\n  cancel <transferId>\n  refresh\n  quit"
            );
        }
        "status" => println!(
            "{}",
            serde_json::to_string_pretty(&handle.status()).unwrap_or_default()
        ),
        "devices" => {
            let devices = handle.devices();
            if devices.is_empty() {
                println!("[harness] no devices discovered");
            }
            for device in devices {
                println!(
                    "[harness] {} ({}) {}:{} verified={} transferable={}",
                    device.alias,
                    device.fingerprint,
                    device
                        .channels
                        .first()
                        .map(|channel| channel.protocol.as_str())
                        .unwrap_or("?"),
                    device
                        .channels
                        .first()
                        .map(|channel| channel.port)
                        .unwrap_or(0),
                    device.verified,
                    device.transferable
                );
            }
        }
        "discover" => {
            let host = parts.next().unwrap_or("");
            let port = parts.next().and_then(|port| port.parse::<u16>().ok());
            match port {
                Some(port) => match handle.discover_manual(host, port).await {
                    Ok(device) => println!(
                        "[harness] found {} ({}) verified={}",
                        device.alias, device.fingerprint, device.verified
                    ),
                    Err(error) => println!("[harness] discover failed: {error}"),
                },
                None => println!("usage: discover <ip> <port>"),
            }
        }
        "refresh" => {
            handle.refresh_discovery();
            println!("[harness] discovery refresh requested");
        }
        "pair" => {
            // Explicit first-contact trust: only a discovered, TLS-verified
            // fingerprint can be paired.
            let fingerprint = parts.next().unwrap_or("");
            match handle.pair_device(fingerprint) {
                Ok(paired) => println!("[harness] paired={paired}"),
                Err(error) => println!("[harness] pair failed: {error:#}"),
            }
        }
        "send" | "send-ip" => {
            let target = if command == "send" {
                let fingerprint = parts.next().unwrap_or("").to_string();
                SendTargetParams {
                    require_paired: false,
                    fingerprint: Some(fingerprint),
                    host: None,
                    port: None,
                }
            } else {
                let host = parts.next().unwrap_or("").to_string();
                let port = parts.next().and_then(|port| port.parse::<u16>().ok());
                match port {
                    Some(port) => SendTargetParams {
                        require_paired: false,
                        fingerprint: None,
                        host: Some(host),
                        port: Some(port),
                    },
                    None => {
                        println!("usage: send-ip <ip> <port> <path>...");
                        return CommandOutcome::Continue;
                    }
                }
            };
            let paths: Vec<PathBuf> = parts.map(PathBuf::from).collect();
            if paths.is_empty() {
                println!("usage: send <fingerprint> <path>...");
                return CommandOutcome::Continue;
            }
            match handle.send_files(target, paths).await {
                Ok(transfer_id) => println!("[harness] transfer started: {transfer_id}"),
                Err(error) => println!("[harness] send failed: {error}"),
            }
        }
        "offers" => {
            let offers = handle.pending_offers();
            if offers.is_empty() {
                println!("[harness] no pending offers");
            }
            for offer in offers {
                println!(
                    "[harness] {} from {} ({} bytes)",
                    offer.request_id, offer.sender_alias, offer.total_bytes
                );
            }
        }
        "accept" => {
            let request_id = parts.next().unwrap_or("");
            let file_ids: Vec<String> = parts.map(str::to_string).collect();
            let decision = IncomingDecision::Accept {
                file_ids: if file_ids.is_empty() {
                    None
                } else {
                    Some(file_ids)
                },
            };
            println!(
                "[harness] {:?}",
                handle.resolve_incoming(request_id, decision)
            );
        }
        "decline" => {
            let request_id = parts.next().unwrap_or("");
            println!(
                "[harness] {:?}",
                handle.resolve_incoming(request_id, IncomingDecision::Decline)
            );
        }
        "transfers" => {
            for transfer in handle.transfers() {
                println!(
                    "[harness] {} {:?} {:?} {}/{} bytes {}",
                    transfer.transfer_id,
                    transfer.direction,
                    transfer.state,
                    transfer.transferred_bytes,
                    transfer.total_bytes,
                    transfer.reason.unwrap_or_default()
                );
            }
        }
        "cancel" => {
            let transfer_id = parts.next().unwrap_or("");
            let cancelled = handle.cancel_transfer(transfer_id).await;
            println!("[harness] cancelled={cancelled}");
        }
        "quit" | "exit" => return CommandOutcome::Quit,
        other => println!("[harness] unknown command {other:?}; try `help`"),
    }
    CommandOutcome::Continue
}
