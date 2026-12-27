import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { isAbsolute } from "node:path";
import { createSocket } from "node:dgram";
import {
  DaemonMethods,
  DaemonStatusResultSchema,
  EngineMethods,
  EngineStatusResultSchema,
  type DaemonStatusResult,
} from "@hyprlink/protocol";
import { requestUnix } from "../client/unix-client.ts";
import { resolveCliPaths } from "../util/paths.ts";
import { CLI_VERSION } from "../version.ts";

export type CheckStatus = "ok" | "warn" | "fail" | "info";

export interface DoctorCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  /** True for an observed fact, false for a heuristic warning. */
  confirmed: boolean;
  hint?: string;
}

export interface DoctorReport {
  hyprlinkVersion: string;
  generatedAt: string;
  host: { hostname: string; platform: string; arch: string };
  daemon: {
    socketPath: string | null;
    reachable: boolean;
    status: DaemonStatusResult | null;
    error: string | null;
  };
  checks: DoctorCheck[];
  summary: { ok: number; warn: number; fail: number; info: number };
}

export interface DoctorOptions {
  socketPath?: string;
  engineSocketPath?: string;
  configPath?: string;
}

type Env = Record<string, string | undefined>;

export interface DoctorDependencies {
  env: Env;
  which: (command: string) => string | null;
  exists: (path: string) => boolean;
  readableWritable: (path: string) => boolean;
  fileGid: (path: string) => number | null;
  processGroups: () => number[];
  hostname: () => string;
  platform: string;
  arch: string;
  request: typeof requestUnix;
  probeMulticast: (interfaceAddress: string | null) => Promise<{ available: boolean; detail: string }>;
  now: () => Date;
}

function defaultReadableWritable(path: string): boolean {
  try {
    accessSync(path, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultFileGid(path: string): number | null {
  try {
    return statSync(path).gid;
  } catch {
    return null;
  }
}

function defaultProcessGroups(): number[] {
  try {
    const getgroups = process.getgroups;
    return typeof getgroups === "function" ? getgroups.call(process) : [];
  } catch {
    return [];
  }
}

function firstLanIpv4(): string | null {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }
  return null;
}

/**
 * Heuristic multicast probe: binds an ephemeral UDP socket (not the LocalSend
 * port) and asks the kernel to select a multicast interface. Success does not
 * prove that LocalSend discovery works (firewalls and AP isolation still
 * apply); failure is strong evidence that multicast is unavailable.
 */
export async function probeMulticast(
  interfaceAddress: string | null,
): Promise<{ available: boolean; detail: string }> {
  if (interfaceAddress === null) {
    return { available: false, detail: "no non-loopback IPv4 interface found" };
  }
  const socket = createSocket("udp4");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, "0.0.0.0", () => resolve());
    });
    socket.setMulticastInterface(interfaceAddress);
    return {
      available: true,
      detail: `multicast interface accepted: ${interfaceAddress} (heuristic; firewall/AP isolation not tested)`,
    };
  } catch (error) {
    return {
      available: false,
      detail: `multicast probe failed on ${interfaceAddress}: ${
        error instanceof Error ? error.message : String(error)
      } (heuristic)`,
    };
  } finally {
    try {
      socket.close();
    } catch {
      // already closed
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function check(
  id: string,
  label: string,
  status: CheckStatus,
  detail: string,
  confirmed: boolean,
  hint?: string,
): DoctorCheck {
  return hint === undefined
    ? { id, label, status, detail, confirmed }
    : { id, label, status, detail, confirmed, hint };
}

const TOOL_CHECKS: ReadonlyArray<{ command: string; feature: string }> = [
  { command: "hyprctl", feature: "Hyprland control" },
  { command: "quickshell", feature: "desktop dashboard" },
  { command: "grim", feature: "screenshots" },
  { command: "wl-copy", feature: "clipboard write" },
  { command: "wl-paste", feature: "clipboard read" },
  { command: "cliphist", feature: "clipboard history" },
  { command: "wtype", feature: "keyboard input" },
  { command: "ydotool", feature: "pointer input (uinput)" },
  { command: "wpctl", feature: "audio volume/devices" },
  { command: "brightnessctl", feature: "built-in brightness" },
  { command: "ddcutil", feature: "external monitor brightness" },
  { command: "hyprsunset", feature: "night light" },
  { command: "loginctl", feature: "session lock" },
  { command: "playerctl", feature: "media control" },
  { command: "nmcli", feature: "Wi-Fi control" },
  { command: "bluetoothctl", feature: "Bluetooth control" },
  { command: "xdg-user-dir", feature: "Downloads directory resolution" },
  { command: "systemd-analyze", feature: "unit validation" },
  { command: "openssl", feature: "development CA" },
];

const FIREWALL_TOOLS = ["ufw", "firewall-cmd", "nft"] as const;

export async function runDoctor(
  options: DoctorOptions = {},
  overrides: Partial<DoctorDependencies> = {},
): Promise<DoctorReport> {
  const deps: DoctorDependencies = {
    env: process.env,
    which: (command) => Bun.which(command),
    exists: existsSync,
    readableWritable: defaultReadableWritable,
    fileGid: defaultFileGid,
    processGroups: defaultProcessGroups,
    hostname,
    platform: process.platform,
    arch: process.arch,
    request: requestUnix,
    probeMulticast,
    now: () => new Date(),
    ...overrides,
  };
  const env = deps.env;
  const paths = resolveCliPaths(env);
  const checks: DoctorCheck[] = [];

  // Runtime directory.
  const runtimeDirValue = env["XDG_RUNTIME_DIR"];
  if (runtimeDirValue === undefined || runtimeDirValue.length === 0) {
    checks.push(
      check("runtime-dir", "XDG_RUNTIME_DIR", "fail", "not set; sockets cannot be located", true, "hyprlinkd and the CLI need the session runtime directory"),
    );
  } else if (!isAbsolute(runtimeDirValue)) {
    checks.push(
      check("runtime-dir", "XDG_RUNTIME_DIR", "fail", `must be an absolute path (got ${JSON.stringify(runtimeDirValue)})`, true),
    );
  } else {
    checks.push(check("runtime-dir", "XDG_RUNTIME_DIR", "ok", runtimeDirValue, true));
  }

  // Daemon reachability. Doctor must keep working when the daemon is down.
  const daemonSocket = options.socketPath ?? paths.daemonSocket;
  let daemonStatus: DaemonStatusResult | null = null;
  let daemonError: string | null = null;
  if (daemonSocket === null) {
    checks.push(check("daemon", "hyprlinkd", "info", "socket unknown (XDG_RUNTIME_DIR unset)", true));
  } else {
    try {
      const raw = await deps.request({
        socketPath: daemonSocket,
        method: DaemonMethods.SystemGetStatus,
        timeoutMs: 1200,
      });
      daemonStatus = DaemonStatusResultSchema.parse(raw);
      checks.push(
        check("daemon", "hyprlinkd", "ok", `reachable at ${daemonSocket} (v${daemonStatus.daemonVersion}, pid ${daemonStatus.pid})`, true),
      );
    } catch (error) {
      daemonError = messageOf(error);
      const confirmed = !/timed? ?out|no answer/i.test(daemonError);
      checks.push(
        check("daemon", "hyprlinkd", "warn", `not reachable at ${daemonSocket}: ${daemonError}`, confirmed, "start it with: systemctl --user start hyprlinkd (or bun apps/daemon/src/main.ts)"),
      );
    }
  }

  // Engine link (through the daemon when available, otherwise directly).
  const engineSocket = options.engineSocketPath ?? paths.engineSocket;
  if (daemonStatus !== null) {
    const engine = daemonStatus.engine;
    if (engine.state === "connected") {
      checks.push(check("engine", "LocalSend engine", "ok", `connected via daemon (v${engine.engineVersion ?? "unknown"})`, true));
    } else {
      checks.push(
        check("engine", "LocalSend engine", "warn", `daemon reports ${engine.state}${engine.lastError === null ? "" : `: ${engine.lastError}`}`, true, "the engine is a separate service: systemctl --user start hyprlink-engine"),
      );
    }
  } else if (engineSocket !== null && deps.exists(engineSocket)) {
    try {
      const raw = await deps.request({
        socketPath: engineSocket,
        method: EngineMethods.Status,
        timeoutMs: 1200,
      });
      const status = EngineStatusResultSchema.parse(raw);
      checks.push(check("engine", "LocalSend engine", "ok", `reachable at ${engineSocket} (v${status.engineVersion}, LocalSend ${status.localsend.protocolVersion})`, true));
    } catch (error) {
      checks.push(check("engine", "LocalSend engine", "warn", `socket exists but no valid answer: ${messageOf(error)}`, true));
    }
  } else {
    checks.push(check("engine", "LocalSend engine", "info", "not running (socket absent)", true));
  }

  // Wayland session.
  const waylandDisplay = env["WAYLAND_DISPLAY"];
  const runtimeRoot = env["XDG_RUNTIME_DIR"];
  if (waylandDisplay === undefined || waylandDisplay.length === 0 || runtimeRoot === undefined) {
    checks.push(check("wayland", "Wayland session", "warn", "WAYLAND_DISPLAY is not set; desktop features unavailable", true));
  } else {
    const waylandSocket = waylandDisplay.startsWith("/") ? waylandDisplay : `${runtimeRoot}/${waylandDisplay}`;
    checks.push(
      deps.exists(waylandSocket)
        ? check("wayland", "Wayland session", "ok", `${waylandDisplay} at ${waylandSocket}`, true)
        : check("wayland", "Wayland session", "warn", `WAYLAND_DISPLAY=${waylandDisplay} but ${waylandSocket} does not exist`, true),
    );
  }

  // Hyprland session.
  const hyprSignature = env["HYPRLAND_INSTANCE_SIGNATURE"];
  if (hyprSignature === undefined || hyprSignature.length === 0 || runtimeRoot === undefined) {
    checks.push(check("hyprland", "Hyprland session", "info", "not in a Hyprland session", true));
  } else {
    const socket2 = `${runtimeRoot}/hypr/${hyprSignature}/.socket2.sock`;
    checks.push(
      deps.exists(socket2)
        ? check("hyprland", "Hyprland session", "ok", `event socket at ${socket2}`, true)
        : check("hyprland", "Hyprland session", "fail", `HYPRLAND_INSTANCE_SIGNATURE=${hyprSignature} but ${socket2} does not exist`, true),
    );
  }

  // Configuration file (syntax only; the daemon owns schema validation).
  const configPath = options.configPath ?? paths.configFile;
  if (!deps.exists(configPath)) {
    checks.push(check("config", "configuration", "info", `${configPath} not found; documented defaults apply`, true));
  } else {
    try {
      Bun.TOML.parse(readFileSync(configPath, "utf8"));
      checks.push(check("config", "configuration", "ok", `${configPath} parses as TOML (schema validated by hyprlinkd)`, true));
    } catch (error) {
      checks.push(check("config", "configuration", "fail", `${configPath}: ${messageOf(error)}`, true));
    }
  }

  // External tools: capability detection, not failures.
  for (const tool of TOOL_CHECKS) {
    const found = deps.which(tool.command);
    checks.push(
      found === null
        ? check(`tool-${tool.command}`, tool.command, "info", `not installed (${tool.feature} disabled)`, true)
        : check(`tool-${tool.command}`, tool.command, "ok", found, true),
    );
  }

  // Input permissions: report, never change.
  if (deps.which("ydotool") !== null) {
    const ydotoolSocket = runtimeRoot === undefined ? null : `${runtimeRoot}/.ydotool_socket`;
    if (ydotoolSocket !== null && deps.exists(ydotoolSocket)) {
      checks.push(check("ydotoold", "ydotoold", "ok", ydotoolSocket, true));
    } else {
      checks.push(check("ydotoold", "ydotoold", "warn", "ydotool is installed but ydotoold is not running", true, "start ydotoold; uinput access may need approval"));
    }
  }

  if (deps.exists("/dev/uinput")) {
    const rw = deps.readableWritable("/dev/uinput");
    checks.push(
      rw
        ? check("uinput", "uinput access", "ok", "/dev/uinput is readable/writable", true)
        : check("uinput", "uinput access", "warn", "/dev/uinput is not readable/writable by this user", true, "input injection stays disabled until you approve a udev/group change"),
    );
    const gid = deps.fileGid("/dev/uinput");
    if (gid !== null && !deps.processGroups().includes(gid)) {
      checks.push(check("uinput-group", "input group", "warn", `this user is not in the group owning /dev/uinput (gid ${gid})`, true));
    }
  } else {
    checks.push(check("uinput", "uinput access", "info", "/dev/uinput not present", true));
  }

  // Multicast is a heuristic: success does not prove discovery works.
  const lanAddress = firstLanIpv4();
  const multicast = await deps.probeMulticast(lanAddress);
  checks.push(
    check(
      "multicast",
      "multicast",
      multicast.available ? "ok" : "warn",
      multicast.detail,
      false,
      "LocalSend discovery needs UDP multicast on the LAN; AP isolation can block it even when the probe succeeds",
    ),
  );

  // Firewall tooling is only reported; rules are never inspected or changed.
  const firewalls = FIREWALL_TOOLS.filter((tool) => deps.which(tool) !== null);
  checks.push(
    check(
      "firewall",
      "firewall",
      "info",
      firewalls.length === 0
        ? "no common firewall tooling detected"
        : `${firewalls.join(", ")} detected; rules were not inspected or changed (requires approval)`,
      true,
    ),
  );

  const summary = { ok: 0, warn: 0, fail: 0, info: 0 };
  for (const item of checks) summary[item.status] += 1;

  return {
    hyprlinkVersion: CLI_VERSION,
    generatedAt: deps.now().toISOString(),
    host: { hostname: deps.hostname(), platform: deps.platform, arch: deps.arch },
    daemon: { socketPath: daemonSocket, reachable: daemonStatus !== null, status: daemonStatus, error: daemonError },
    checks,
    summary,
  };
}

const STATUS_SYMBOLS: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗", info: "·" };

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `HyprLink doctor ${report.hyprlinkVersion} - ${report.host.platform}/${report.host.arch} - ${report.host.hostname}`,
  ];
  if (!report.daemon.reachable) {
    lines.push(`daemon: not reachable${report.daemon.socketPath === null ? "" : ` at ${report.daemon.socketPath}`}`);
  }
  lines.push("");
  for (const item of report.checks) {
    const heuristic = item.confirmed ? "" : " [heuristic]";
    lines.push(`  ${STATUS_SYMBOLS[item.status]} ${item.label}: ${item.detail}${heuristic}`);
    if (item.hint !== undefined) lines.push(`      hint: ${item.hint}`);
  }
  lines.push("");
  lines.push(
    `summary: ${report.summary.ok} ok, ${report.summary.warn} warnings, ${report.summary.fail} failures, ${report.summary.info} info`,
  );
  return lines.join("\n");
}

export function doctorExitCode(report: DoctorReport): number {
  return report.summary.fail > 0 ? 1 : 0;
}
