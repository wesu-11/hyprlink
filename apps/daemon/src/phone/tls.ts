import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { networkInterfaces, hostname as osHostname } from "node:os";
import { join } from "node:path";
import type { Logger } from "../util/log.ts";

/**
 * TLS material for the phone HTTPS API.
 *
 * HyprLink runs a small development CA plus a server certificate signed by it.
 * The phone must trust the CA once (installed manually by the user); the
 * pairing QR never carries a reusable credential. The server certificate is
 * regenerated when its SANs no longer cover the machine's names/addresses,
 * while the CA stays stable so existing phone trust keeps working. If the CA
 * itself is lost, a new one is created and every phone must re-trust it.
 *
 * Uses the `openssl` CLI with fixed argv (never a shell). This CA is separate
 * from the LocalSend device certificate owned by the Rust engine.
 */

const CA_CERT = "ca.pem";
const CA_KEY = "ca-key.pem";
const SERVER_CERT = "server.pem";
const SERVER_KEY = "server-key.pem";

const CA_DAYS = 27 * 30; // ~27 months; align with server cert lifecycle; phones re-trust when CA rotates
const SERVER_DAYS = 825;

export interface TlsMaterial {
  certPem: string;
  keyPem: string;
  caCertPem: string;
  /** SHA-256 of the DER certificate, lowercase hex. */
  caFingerprintSha256: string;
  serverFingerprintSha256: string;
  caCertificatePath: string;
  serverCertificatePath: string;
  subjectAltNames: string[];
  notAfterEpochMs: number;
}

export interface TlsManagerOptions {
  directory: string;
  logger?: Logger;
  hostname?: string;
  /** Extra addresses; defaults to the machine's interface addresses. */
  addresses?: string[];
  opensslPath?: string;
}

function sanitizeHostname(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9.-]/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 200);
  return cleaned.length === 0 ? "hyprlink" : cleaned;
}

function localAddresses(): string[] {
  const result: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      const address = entry.address.split("%")[0];
      if (address !== undefined && address.length > 0) result.push(address);
    }
  }
  return result;
}

/** Certificate SAN tokens (`DNS:name`, `IP:addr`) this machine should answer for. */
export function desiredSubjectAltNames(
  hostname: string,
  addresses: string[],
): string[] {
  const host = sanitizeHostname(hostname);
  const dns = new Set<string>(["localhost"]);
  dns.add(host);
  if (!host.endsWith(".local")) dns.add(`${host}.local`);
  const ips = new Set<string>(["127.0.0.1", "::1"]);
  for (const address of addresses) {
    const trimmed = address.trim();
    if (trimmed.length > 0) ips.add(trimmed);
  }
  return [...[...dns].map((name) => `DNS:${name}`), ...[...ips].map((ip) => `IP:${ip}`)].slice(0, 64);
}

export function pemFingerprintSha256(pem: string): string {
  const base64 = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const der = Buffer.from(base64, "base64");
  if (der.length === 0) throw new Error("cannot fingerprint an empty certificate");
  return createHash("sha256").update(der).digest("hex");
}

function parseNotAfter(output: string): number {
  const match = /notAfter=(\w{3})\s+(\d+)\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})/.exec(output);
  if (match === null) return 0;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const month = months.indexOf(match[1]!);
  if (month === -1) return 0;
  return Date.UTC(
    Number(match[6]),
    month,
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
  );
}

/** Parses `openssl x509 -ext subjectAltName` output into normalized tokens. */
export function parseSubjectAltNames(output: string): string[] {
  const line = output.split("\n").find((entry) => /DNS:|IP Address:/.test(entry));
  if (line === undefined) return [];
  return line
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) =>
      entry.startsWith("IP Address:") ? `IP:${entry.slice("IP Address:".length)}` : entry,
    );
}

export class TlsManager {
  readonly #directory: string;
  readonly #logger: Logger | undefined;
  readonly #hostname: string;
  readonly #addresses: string[];
  readonly #openssl: string;

  constructor(options: TlsManagerOptions) {
    this.#directory = options.directory;
    this.#logger = options.logger;
    this.#hostname = options.hostname ?? osHostname();
    this.#addresses = options.addresses ?? localAddresses();
    this.#openssl = options.opensslPath ?? "openssl";
  }

  get directory(): string {
    const d = this.#directory;
    try {
      const st = lstatSync(d);
      if (st.isSymbolicLink())
        throw new Error(`TLS directory is a symlink: ${d}; refusing to follow`);
    } catch {
      // If lstat fails (e.g. path does not exist yet), that is handled elsewhere.
    }
    return d;
  }

  get caCertificatePath(): string {
    return join(this.#directory, CA_CERT);
  }

  get serverCertificatePath(): string {
    return join(this.#directory, SERVER_CERT);
  }

  /** Returns usable TLS material, creating or rotating files as needed. */
  ensure(): TlsMaterial {
    mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
    chmodSync(this.#directory, 0o700);

    const wanted = desiredSubjectAltNames(this.#hostname, this.#addresses);
    const caUsable =
      existsSync(join(this.#directory, CA_CERT)) && existsSync(join(this.#directory, CA_KEY));
    let caRegenerated = false;
    if (!caUsable) {
      this.#generateCa();
      caRegenerated = true;
    }

    const serverUsable =
      !caRegenerated &&
      existsSync(join(this.#directory, SERVER_CERT)) &&
      existsSync(join(this.#directory, SERVER_KEY)) &&
      this.#certificateFresh(join(this.#directory, SERVER_CERT)) &&
      sameNames(
        this.#readSubjectAltNames(join(this.#directory, SERVER_CERT)),
        wanted,
      );
    if (!serverUsable) {
      this.#generateServerCertificate(wanted);
    }

    const caCertPem = readFileSync(join(this.#directory, CA_CERT), "utf8");
    const certPem = readFileSync(join(this.#directory, SERVER_CERT), "utf8");
    return {
      certPem,
      keyPem: readFileSync(join(this.#directory, SERVER_KEY), "utf8"),
      caCertPem,
      caFingerprintSha256: pemFingerprintSha256(caCertPem),
      serverFingerprintSha256: pemFingerprintSha256(certPem),
      caCertificatePath: join(this.#directory, CA_CERT),
      serverCertificatePath: join(this.#directory, SERVER_CERT),
      subjectAltNames: wanted,
      notAfterEpochMs: parseNotAfter(
        this.#run(["x509", "-in", join(this.#directory, SERVER_CERT), "-noout", "-enddate"]),
      ),
    };
  }

  #generateCa(): void {
    const cert = join(this.#directory, `${CA_CERT}.tmp`);
    const key = join(this.#directory, `${CA_KEY}.tmp`);
    try {
      this.#run([
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-sha256",
        "-days",
        String(CA_DAYS),
        "-subj",
        "/CN=HyprLink Development CA",
        "-addext",
        "basicConstraints=critical,CA:TRUE,pathlen:0",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
      ]);
      chmodSync(key, 0o600);
      chmodSync(cert, 0o644);
      renameSync(key, join(this.#directory, CA_KEY));
      renameSync(cert, join(this.#directory, CA_CERT));
      this.#logger?.warn("created a new HyprLink development CA", {
        path: join(this.#directory, CA_CERT),
        note: "phones must trust this CA certificate",
      });
    } catch (error) {
      rmSync(cert, { force: true });
      rmSync(key, { force: true });
      throw error;
    }
  }

  #generateServerCertificate(subjectAltNames: string[]): void {
    const key = join(this.#directory, `${SERVER_KEY}.tmp`);
    const cert = join(this.#directory, `${SERVER_CERT}.tmp`);
    const csr = join(this.#directory, "server.csr.tmp");
    const ext = join(this.#directory, "server.ext.tmp");
    const serial = join(this.#directory, "ca.srl");
    try {
      this.#run([
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        csr,
        "-subj",
        "/CN=hyprlink",
      ]);
      writeFileSync(
        ext,
        [
          "basicConstraints = critical, CA:FALSE",
          "keyUsage = critical, digitalSignature, keyEncipherment",
          "extendedKeyUsage = serverAuth",
          `subjectAltName = ${subjectAltNames.join(", ")}`,
          "subjectKeyIdentifier = hash",
          "authorityKeyIdentifier = keyid, issuer",
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
      this.#run([
        "x509",
        "-req",
        "-in",
        csr,
        "-CA",
        join(this.#directory, CA_CERT),
        "-CAkey",
        join(this.#directory, CA_KEY),
        "-CAcreateserial",
        "-CAserial",
        serial,
        "-days",
        String(SERVER_DAYS),
        "-sha256",
        "-extfile",
        ext,
        "-out",
        cert,
      ]);
      chmodSync(key, 0o600);
      chmodSync(cert, 0o644);
      renameSync(key, join(this.#directory, SERVER_KEY));
      renameSync(cert, join(this.#directory, SERVER_CERT));
      this.#logger?.info("issued the HyprLink phone API certificate", {
        subjectAltNames,
      });
    } catch (error) {
      for (const path of [key, cert, csr, ext]) rmSync(path, { force: true });
      throw error;
    } finally {
      rmSync(csr, { force: true });
      rmSync(ext, { force: true });
    }
  }

  #certificateFresh(path: string): boolean {
    const result = Bun.spawnSync({
      cmd: [this.#openssl, "x509", "-in", path, "-noout", "-checkend", "86400"],
      stdout: "pipe",
      stderr: "pipe",
    });
    return result.exitCode === 0;
  }

  #readSubjectAltNames(path: string): string[] {
    return parseSubjectAltNames(
      this.#run(["x509", "-in", path, "-noout", "-ext", "subjectAltName"]),
    );
  }

  #run(args: string[]): string {
    const result = Bun.spawnSync({
      cmd: [this.#openssl, ...args],
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) {
      const stderr = result.stderr.toString().trim().split("\n").slice(0, 4).join(" ");
      throw new Error(`openssl ${args[0] ?? ""} failed: ${stderr || "unknown error"}`);
    }
    return result.stdout.toString();
  }
}

function sameNames(left: string[], right: string[]): boolean {
  const normalize = (names: string[]): string[] =>
    names.map(normalizeSanToken).sort();
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

/** Compares SAN tokens case-insensitively with canonical IPv6 spellings. */
function normalizeSanToken(token: string): string {
  const trimmed = token.trim();
  if (!trimmed.toLowerCase().startsWith("ip:")) return trimmed.toLowerCase();
  const value = trimmed.slice(3);
  if (!value.includes(":")) return `ip:${value}`;
  const [head = "", tail] = value.split("::");
  const headParts = head.length > 0 ? head.split(":") : [];
  const tailParts = tail === undefined || tail.length === 0 ? [] : tail.split(":");
  const missing = 8 - headParts.length - tailParts.length;
  const parts = [
    ...headParts,
    ...new Array<string>(Math.max(0, missing)).fill("0"),
    ...tailParts,
  ];
  return `ip:${parts.map((part) => Number.parseInt(part || "0", 16).toString(16)).join(":")}`;
}
