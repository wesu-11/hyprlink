import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import {
  DevicePermissionSchema,
  PhoneDeviceSchema,
  type DevicePermission,
  type PhoneDevice,
} from "@hyprlink/protocol";

/**
 * Paired phone devices and their credentials.
 *
 * A raw token is returned exactly once (delivered as an HttpOnly cookie) and
 * only its SHA-256 hash is persisted. Tokens are 256-bit random values, so a
 * fast hash is sufficient: there is no low-entropy password to brute force.
 * This store is entirely separate from LocalSend peer trust.
 */

const TOKEN_PREFIX = "hl1_";
const TOKEN_PATTERN = /^hl1_[A-Za-z0-9_-]{43}$/;
const DEVICE_ID = /^dev_[0-9a-f]{16}$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS hyprlink_devices (
  device_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  model TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  created_at_ms INTEGER NOT NULL,
  last_seen_ms INTEGER
);
CREATE TABLE IF NOT EXISTS device_permissions (
  device_id TEXT NOT NULL REFERENCES hyprlink_devices(device_id) ON DELETE CASCADE,
  permission TEXT NOT NULL,
  PRIMARY KEY (device_id, permission)
);
`;

interface DeviceRow {
  device_id: string;
  name: string;
  model: string | null;
  token_hash: string;
  created_at_ms: number;
  last_seen_ms: number | null;
}

interface PermissionRow {
  permission: string;
}

export interface CreatedDevice {
  device: PhoneDevice;
  /** The only time the raw credential exists outside the cookie. */
  token: string;
}

export interface DeviceStoreOptions {
  now?: () => number;
  /** Minimum interval between persisted last-seen writes. */
  lastSeenThrottleMs?: number;
}

function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

function newToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString("base64url");
}

function newDeviceId(): string {
  return `dev_${randomBytes(8).toString("hex")}`;
}

function permissionsOf(db: Database, deviceId: string): DevicePermission[] {
  const rows = db
    .prepare("SELECT permission FROM device_permissions WHERE device_id = ? ORDER BY permission")
    .all(deviceId) as PermissionRow[];
  return rows.map((row) => DevicePermissionSchema.parse(row.permission));
}

function viewOf(row: DeviceRow, permissions: DevicePermission[]): PhoneDevice {
  return PhoneDeviceSchema.parse({
    deviceId: row.device_id,
    name: row.name,
    model: row.model,
    createdAtEpochMs: row.created_at_ms,
    lastSeenEpochMs: row.last_seen_ms,
    permissions,
  });
}

export class DeviceStore {
  readonly #db: Database;
  readonly #now: () => number;
  readonly #lastSeenThrottleMs: number;

  private constructor(db: Database, options: DeviceStoreOptions) {
    this.#db = db;
    this.#now = options.now ?? Date.now;
    this.#lastSeenThrottleMs = options.lastSeenThrottleMs ?? 30_000;
  }

  static open(databasePath: string, options: DeviceStoreOptions = {}): DeviceStore {
    // Refuse if the database path or its parent is a symlink (symlink TOCTOU).
    try {
      const parentSt = lstatSync(dirname(databasePath));
      if (parentSt.isSymbolicLink())
        throw new Error(`device database parent path is a symlink: ${dirname(databasePath)}`);
      const targetSt = lstatSync(databasePath);
      if (targetSt.isSymbolicLink())
        throw new Error(`device database path is a symlink: ${databasePath}`);
    } catch {
      // If the parent doesn't exist yet, lstatSync will throw; that's fine —
      // the mkdirSync below will create it.
    }
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
    const db = new Database(databasePath, { create: true });
    chmodSync(databasePath, 0o600);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA secure_delete = ON;");
    db.exec(SCHEMA);
    return new DeviceStore(db, options);
  }

  /** Creates a device and returns its one-time credential. */
  create(input: {
    name: string;
    model: string | null;
    permissions?: DevicePermission[];
  }): CreatedDevice {
    const token = newToken();
    const deviceId = newDeviceId();
    const now = this.#now();
    const permissions = input.permissions ?? ["state.read"];
    for (const permission of permissions) DevicePermissionSchema.parse(permission);

    const insert = this.#db.transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO hyprlink_devices (device_id, name, model, token_hash, created_at_ms, last_seen_ms)
           VALUES (?, ?, ?, ?, ?, NULL)`,
        )
        .run(deviceId, input.name, input.model, hashToken(token).toString("hex"), now);
      const addPermission = this.#db.prepare(
        "INSERT INTO device_permissions (device_id, permission) VALUES (?, ?)",
      );
      for (const permission of new Set(permissions)) addPermission.run(deviceId, permission);
    });
    insert();

    const row = this.#row(deviceId);
    if (row === null) throw new Error("device disappeared after insert");
    return { device: viewOf(row, permissionsOf(this.#db, deviceId)), token };
  }

  /**
   * Resolves a presented token to a device, or null.
   *
   * The lookup is by hash; the final comparison is constant-time and the raw
   * token is never stored or logged.
   */
  authenticate(token: string): PhoneDevice | null {
    if (!TOKEN_PATTERN.test(token)) return null;
    const presented = hashToken(token);
    const row = this.#db
      .prepare("SELECT * FROM hyprlink_devices WHERE token_hash = ?")
      .get(presented.toString("hex")) as DeviceRow | null;
    if (row === null) return null;
    const stored = Buffer.from(row.token_hash, "hex");
    if (stored.length !== presented.length || !timingSafeEqual(stored, presented)) return null;

    const now = this.#now();
    if (row.last_seen_ms === null || now - row.last_seen_ms >= this.#lastSeenThrottleMs) {
      this.#db
        .prepare("UPDATE hyprlink_devices SET last_seen_ms = ? WHERE device_id = ?")
        .run(now, row.device_id);
      row.last_seen_ms = now;
    }
    return viewOf(row, permissionsOf(this.#db, row.device_id));
  }

  list(): PhoneDevice[] {
    const rows = this.#db
      .prepare("SELECT * FROM hyprlink_devices ORDER BY created_at_ms")
      .all() as DeviceRow[];
    return rows.map((row) => viewOf(row, permissionsOf(this.#db, row.device_id)));
  }

  get(deviceId: string): PhoneDevice | null {
    const row = this.#row(deviceId);
    return row === null ? null : viewOf(row, permissionsOf(this.#db, deviceId));
  }

  /** Replaces a device's grants; returns the updated view. */
  setPermissions(deviceId: string, permissions: DevicePermission[]): PhoneDevice {
    const row = this.#row(deviceId);
    if (row === null) throw new Error("unknown device");
    const unique = [...new Set(permissions)];
    for (const permission of unique) DevicePermissionSchema.parse(permission);
    const update = this.#db.transaction(() => {
      this.#db.prepare("DELETE FROM device_permissions WHERE device_id = ?").run(deviceId);
      const add = this.#db.prepare(
        "INSERT INTO device_permissions (device_id, permission) VALUES (?, ?)",
      );
      for (const permission of unique) add.run(deviceId, permission);
    });
    update();
    return viewOf(row, permissionsOf(this.#db, deviceId));
  }

  /** Deletes the device and its permissions; true when it existed. */
  revoke(deviceId: string): boolean {
    const result = this.#db.prepare("DELETE FROM hyprlink_devices WHERE device_id = ?").run(deviceId);
    return result.changes > 0;
  }

  close(): void {
    this.#db.close();
  }

  #row(deviceId: string): DeviceRow | null {
    if (!DEVICE_ID.test(deviceId)) return null;
    return this.#db
      .prepare("SELECT * FROM hyprlink_devices WHERE device_id = ?")
      .get(deviceId) as DeviceRow | null;
  }
}
