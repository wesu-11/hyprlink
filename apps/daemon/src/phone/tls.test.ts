import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TlsManager,
  desiredSubjectAltNames,
  parseSubjectAltNames,
  pemFingerprintSha256,
} from "./tls.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-tls-"));
  tempDirs.push(dir);
  return dir;
}

describe("TLS helpers", () => {
  test("builds SANs for the hostname and every address, bounded and deduplicated", () => {
    const sans = desiredSubjectAltNames("My-Laptop", ["192.168.1.5", "192.168.1.5", "::1"]);
    expect(sans).toContain("DNS:my-laptop");
    expect(sans).toContain("DNS:my-laptop.local");
    expect(sans).toContain("DNS:localhost");
    expect(sans).toContain("IP:192.168.1.5");
    expect(sans.filter((entry) => entry === "IP:192.168.1.5")).toHaveLength(1);
    expect(sans.filter((entry) => entry === "IP:::1")).toHaveLength(1);
  });

  test("does not duplicate .local hostnames", () => {
    const sans = desiredSubjectAltNames("arch.local", []);
    expect(sans).toContain("DNS:arch.local");
    expect(sans).not.toContain("DNS:arch.local.local");
  });

  test("parses openssl SAN output", () => {
    expect(
      parseSubjectAltNames(
        "X509v3 Subject Alternative Name:\n    DNS:localhost, DNS:host.local, IP Address:127.0.0.1, IP Address:0:0:0:0:0:0:0:1\n",
      ),
    ).toEqual(["DNS:localhost", "DNS:host.local", "IP:127.0.0.1", "IP:0:0:0:0:0:0:0:1"]);
    expect(parseSubjectAltNames("no san here")).toEqual([]);
  });

  test("fingerprints a PEM certificate deterministically", () => {
    const pem = "-----BEGIN CERTIFICATE-----\nAQID\n-----END CERTIFICATE-----\n";
    expect(pemFingerprintSha256(pem)).toBe(pemFingerprintSha256(pem));
    expect(pemFingerprintSha256(pem)).toMatch(/^[0-9a-f]{64}$/);
    expect(() => pemFingerprintSha256("")).toThrow();
  });
});

describe("TlsManager", () => {
  test("creates owner-only material, stays stable, then rotates only what changed", () => {
    const directory = join(tempDir(), "tls");
    const manager = new TlsManager({
      directory,
      hostname: "testhost",
      addresses: ["192.168.1.50"],
    });
    const first = manager.ensure();
    expect(first.caFingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(first.serverFingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(first.caFingerprintSha256).not.toBe(first.serverFingerprintSha256);
    expect(first.subjectAltNames).toContain("IP:192.168.1.50");
    expect(first.notAfterEpochMs).toBeGreaterThan(Date.now());
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(join(directory, "ca-key.pem")).mode & 0o777).toBe(0o600);
    expect(statSync(join(directory, "server-key.pem")).mode & 0o777).toBe(0o600);

    const second = manager.ensure();
    expect(second.caFingerprintSha256).toBe(first.caFingerprintSha256);
    expect(second.serverFingerprintSha256).toBe(first.serverFingerprintSha256);

    // A new address extends the SANs: the server certificate rotates, the CA does not.
    const moved = new TlsManager({
      directory,
      hostname: "testhost",
      addresses: ["192.168.1.50", "10.0.0.7"],
    });
    const third = moved.ensure();
    expect(third.caFingerprintSha256).toBe(first.caFingerprintSha256);
    expect(third.serverFingerprintSha256).not.toBe(first.serverFingerprintSha256);
    expect(third.subjectAltNames).toContain("IP:10.0.0.7");

    // Losing the CA forces a new trust anchor and a new server certificate.
    rmSync(join(directory, "ca.pem"));
    rmSync(join(directory, "ca-key.pem"));
    const fourth = moved.ensure();
    expect(fourth.caFingerprintSha256).not.toBe(first.caFingerprintSha256);
    expect(fourth.serverFingerprintSha256).not.toBe(third.serverFingerprintSha256);
  }, 30_000);
});
