import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import {
  DaemonMethods,
  QuickShareResultSchema,
  type QuickShareResult,
} from "@hyprlink/protocol";
import { DaemonClient } from "../client/daemon-client.ts";
import { resolveCliPaths } from "../util/paths.ts";

export const QUICK_SHARE_HELP = `Usage: hyprlinkctl quick-share <source> [options]

Sends clipboard content, the latest screenshot or a recent download to the
verified default LocalSend recipient. Local quick-share must be enabled in the
HyprLink dashboard, and the daemon must be running.

Sources:
  clipboard         Plain text, an image or copied files on the Wayland clipboard
  screenshot        Latest image in the configured screenshot folder (or cache)
  recent-download   Newest file in the configured Downloads folder
  keybind-snippet   Print a Hyprland Lua keybind snippet (nothing is installed)

Options:
  --json            Machine-readable result
  --socket <path>   Daemon socket (default: $XDG_RUNTIME_DIR/hyprlink/daemon.sock)
  -h, --help        Show this help

Sensitive clipboard content (password managers) is refused before it is read.
`;

/** Hyprland Lua-mode snippet; the user reviews and adds it manually. */
export function keybindSnippet(): string {
  return [
    "-- HyprLink local quick-share keybinds (Hyprland Lua config).",
    "-- Review the keys for conflicts, then require this file from hyprland.lua",
    "-- (for example by adding it to ~/.config/hypr/hypr-user.lua).",
    "-- Sending needs local quick-share enabled and a verified default",
    "-- LocalSend recipient selected in the HyprLink dashboard.",
    "",
    'hl.bind("SUPER + ALT + C", hl.dsp.exec_cmd("hyprlinkctl quick-share clipboard"))',
    'hl.bind("SUPER + ALT + X", hl.dsp.exec_cmd("hyprlinkctl quick-share screenshot"))',
    'hl.bind("SUPER + ALT + D", hl.dsp.exec_cmd("hyprlinkctl quick-share recent-download"))',
    "",
  ].join("\n");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function send(source: string, socketPath: string): Promise<QuickShareResult> {
  const client = new DaemonClient(socketPath, 30_000);
  switch (source) {
    case "clipboard":
      return QuickShareResultSchema.parse(
        await client.request(DaemonMethods.LocalSendQuickShareClipboard),
      );
    case "screenshot":
      return QuickShareResultSchema.parse(
        await client.request(DaemonMethods.LocalSendQuickShareRecent, { source: "screenshot" }),
      );
    case "recent-download":
      return QuickShareResultSchema.parse(
        await client.request(DaemonMethods.LocalSendQuickShareRecent, {
          source: "recent-download",
        }),
      );
    default:
      throw new Error(`unknown quick-share source: ${source}`);
  }
}

export async function runQuickShareCommand(args: string[]): Promise<number> {
  const [source, ...rest] = args;
  if (source === undefined || source === "help" || source === "--help" || source === "-h") {
    process.stdout.write(QUICK_SHARE_HELP);
    return 0;
  }
  if (source === "keybind-snippet") {
    process.stdout.write(keybindSnippet());
    return 0;
  }
  if (!["clipboard", "screenshot", "recent-download"].includes(source)) {
    process.stderr.write(`hyprlinkctl: unknown quick-share source: ${source}\n\n${QUICK_SHARE_HELP}`);
    return 2;
  }

  const { values } = parseArgs({
    args: rest,
    strict: true,
    allowPositionals: false,
    options: {
      json: { type: "boolean", default: false },
      socket: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(QUICK_SHARE_HELP);
    return 0;
  }
  if (values.socket !== undefined && !isAbsolute(values.socket)) {
    process.stderr.write(
      `hyprlinkctl: --socket must be an absolute path: ${JSON.stringify(values.socket)}\n`,
    );
    return 2;
  }
  const socketPath = values.socket ?? resolveCliPaths().daemonSocket;
  if (socketPath === null) {
    process.stderr.write("hyprlinkctl: XDG_RUNTIME_DIR is not set or not absolute\n");
    return 2;
  }
  try {
    const result = await send(source, socketPath);
    if (values.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const what = result.artifact === null ? `${result.files} file(s)` : result.artifact.name;
      process.stdout.write(
        `Sent ${what} to ${result.peer.alias} (${result.peer.fingerprint}) - transfer ${result.transferId}\n`,
      );
    }
    return 0;
  } catch (error) {
    process.stderr.write(`hyprlinkctl: quick-share failed: ${messageOf(error)}\n`);
    return 1;
  }
}
