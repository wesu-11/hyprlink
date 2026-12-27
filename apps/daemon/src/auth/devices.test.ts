import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { DeviceStore } from "./devices.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-devices-"));
  tempDirs.push(dir);
  return join(dir, "hyprlink.sqlite");
}

describe("DeviceStore", () => {
  test("issues a high-entropy token once and persists only its hash", () => {
    const path = tempDb();
    const store = DeviceStore.open(path, { now: () => 1000 });
    const { device, token } = store.create({ name: "Pixel", model: "Pixel 9" });
    expect(token).toMatch(/^hl1_[A-Za-z0-9_-]{43}$/);
    expect(device.deviceId).toMatch(/^dev_[0-9a-f]{16}$/);
    expect(device.permissions).toEqual(["state.read"]);
    expect(device.createdAtEpochMs).toBe(1000);

    const db = new Database(path, { readonly: true });
    const row = db.prepare("SELECT token_hash FROM hyprlink_devices").get() as {
      token_hash: string;
    };
    db.close();
    expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.token_hash).not.toBe(token);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    store.close();
  });

  test("authenticates only the exact token", () => {
    const store = DeviceStore.open(tempDb(), { now: () => 1000 });
    const { device, token } = store.create({ name: "Pixel", model: null });
    expect(store.authenticate(token)?.deviceId).toBe(device.deviceId);
    expect(store.authenticate(`${token}x`)).toBeNull();
    expect(store.authenticate("")).toBeNull();
    expect(store.authenticate("hl1_" + "A".repeat(43))).toBeNull();
    store.close();
  });

  test("updates permissions and rejects unknown grants", () => {
    const store = DeviceStore.open(tempDb());
    const { device } = store.create({ name: "Pixel", model: null });
    const updated = store.setPermissions(device.deviceId, ["state.read", "desktop.actions"]);
    expect(updated.permissions).toEqual(["desktop.actions", "state.read"]);
    expect(store.get(device.deviceId)?.permissions).toContain("desktop.actions");
    expect(() =>
      store.setPermissions(device.deviceId, ["invalid.permission"] as unknown as ["state.read"]),
    ).toThrow();
    store.close();
  });

  test("revocation removes the credential immediately", () => {
    const store = DeviceStore.open(tempDb());
    const { device, token } = store.create({ name: "Pixel", model: null });
    expect(store.revoke(device.deviceId)).toBe(true);
    expect(store.authenticate(token)).toBeNull();
    expect(store.list()).toEqual([]);
    expect(store.revoke(device.deviceId)).toBe(false);
    store.close();
  });

  test("survives a restart: hashes and permissions persist", () => {
    const path = tempDb();
    const first = DeviceStore.open(path, { now: () => 1000 });
    const created = first.create({ name: "Pixel", model: null });
    first.setPermissions(created.device.deviceId, ["state.read", "desktop.actions"]);
    first.close();

    const second = DeviceStore.open(path, { now: () => 2000 });
    const restored = second.authenticate(created.token);
    expect(restored?.deviceId).toBe(created.device.deviceId);
    expect(restored?.permissions).toEqual(["desktop.actions", "state.read"]);
    second.close();
  });

  test("throttles last-seen writes", () => {
    let now = 1000;
    const store = DeviceStore.open(tempDb(), {
      now: () => now,
      lastSeenThrottleMs: 10_000,
    });
    const { token } = store.create({ name: "Pixel", model: null });
    expect(store.authenticate(token)?.lastSeenEpochMs).toBe(1000);
    now = 5000;
    expect(store.authenticate(token)?.lastSeenEpochMs).toBe(1000);
    now = 12_000;
    expect(store.authenticate(token)?.lastSeenEpochMs).toBe(12_000);
    store.close();
  });
});
