#!/usr/bin/env bun
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { DaemonClient } from "./client/daemon-client.ts";
import { runQuickShareCommand } from "./commands/quick-share.ts";
import { doctorExitCode, formatDoctorReport, runDoctor } from "./doctor/doctor.ts";
import { resolveCliPaths } from "./util/paths.ts";
import { CLI_VERSION } from "./version.ts";

const HELP = `hyprlinkctl ${CLI_VERSION} - HyprLink command line client

Usage: hyprlinkctl <command> [options]

Commands:
  doctor         Check platform capabilities and daemon/engine reachability
  status         Show daemon status (requires a running hyprlinkd)
  quick-share    Send clipboard/screenshot/recent download to the default peer
  version        Print the version
  help           Show this help

Run 'hyprlinkctl <command> --help' for command options.
`;

const DOCTOR_HELP = `Usage: hyprlinkctl doctor [options]

Checks platform capabilities, tool availability, permissions and daemon/engine
reachability. Works when hyprlinkd is not running.

Options:
  --json                  Machine-readable report
  --socket <path>         Daemon socket (default: $XDG_RUNTIME_DIR/hyprlink/daemon.sock)
  --engine-socket <path>  Engine socket (default: $XDG_RUNTIME_DIR/hyprlink/localsend.sock)
  --config <path>         Configuration file to syntax-check
  -h, --help              Show this help
`;

const STATUS_HELP = `Usage: hyprlinkctl status [options]

Options:
  --json            Machine-readable status
  --socket <path>   Daemon socket (default: $XDG_RUNTIME_DIR/hyprlink/daemon.sock)
  -h, --help        Show this help
`;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Rejects relative path overrides before any filesystem or socket access. */
function requireAbsolutePath(flag: string, value: string | undefined): boolean {
  if (value === undefined || isAbsolute(value)) return true;
  process.stderr.write(`hyprlinkctl: ${flag} must be an absolute path: ${JSON.stringify(value)}\n`);
  return false;
}

async function runDoctorCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      json: { type: "boolean", default: false },
      socket: { type: "string" },
      "engine-socket": { type: "string" },
      config: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(DOCTOR_HELP);
    return 0;
  }
  if (
    !requireAbsolutePath("--socket", values.socket) ||
    !requireAbsolutePath("--engine-socket", values["engine-socket"])
  ) {
    return 2;
  }
  const report = await runDoctor({
    ...(values.socket === undefined ? {} : { socketPath: values.socket }),
    ...(values["engine-socket"] === undefined ? {} : { engineSocketPath: values["engine-socket"] }),
    ...(values.config === undefined ? {} : { configPath: values.config }),
  });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatDoctorReport(report)}\n`);
  }
  return doctorExitCode(report);
}

async function runStatusCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      json: { type: "boolean", default: false },
      socket: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(STATUS_HELP);
    return 0;
  }
  if (!requireAbsolutePath("--socket", values.socket)) {
    return 2;
  }
  const socketPath = values.socket ?? resolveCliPaths().daemonSocket;
  if (socketPath === null) {
    process.stderr.write("hyprlinkctl: XDG_RUNTIME_DIR is not set or not absolute\n");
    return 2;
  }
  try {
    const status = await new DaemonClient(socketPath).status();
    if (values.json) {
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    } else {
      const engine =
        status.engine.state === "connected"
          ? `connected (v${status.engine.engineVersion ?? "unknown"})`
          : status.engine.state;
      process.stdout.write(
        [
          `hyprlinkd ${status.daemonVersion} (protocol ${status.protocolVersion}) pid ${status.pid}`,
          `socket: ${status.socketPath}`,
          `uptime: ${Math.round(status.uptimeMs / 1000)}s`,
          `session: wayland=${status.session.wayland ? "yes" : "no"} hyprland=${status.session.hyprland ? "yes" : "no"}`,
          `engine: ${engine}`,
          "",
        ].join("\n"),
      );
    }
    return 0;
  } catch (error) {
    process.stderr.write(`hyprlinkctl: daemon unavailable: ${messageOf(error)}\n`);
    return 1;
  }
}

/** Dispatches one CLI invocation; returns the process exit code. */
export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      return 0;
    case "version":
    case "--version":
    case "-V":
      process.stdout.write(`hyprlinkctl ${CLI_VERSION}\n`);
      return 0;
    case "doctor":
      return await runDoctorCommand(rest);
    case "status":
      return await runStatusCommand(rest);
    case "quick-share":
      return await runQuickShareCommand(rest);
    default:
      process.stderr.write(`hyprlinkctl: unknown command: ${command}\n\n${HELP}`);
      return 2;
  }
}

if (import.meta.main) {
  main(Bun.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`hyprlinkctl: ${messageOf(error)}\n`);
      process.exitCode = 2;
    },
  );
}
