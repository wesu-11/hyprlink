import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import type { QuickShareArtifact, QuickShareArtifactSource } from "@hyprlink/protocol";

/**
 * Short-lived opaque quick-share artifacts.
 *
 * Clients (including the phone API later) only ever see an id plus safe
 * display metadata. The canonical path stays in this daemon-owned registry
 * and is revalidated by the Rust engine immediately before a send.
 */

export const ARTIFACT_TTL_MS = 10 * 60 * 1000;
export const MAX_ARTIFACTS = 256;

export interface ArtifactRecord {
  id: string;
  source: QuickShareArtifactSource;
  name: string;
  path: string;
  size: number;
  /** True when HyprLink created the file and may delete it on expiry. */
  owned: boolean;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface CreateArtifactInput {
  source: QuickShareArtifactSource;
  path: string;
  name: string;
  size: number;
  owned?: boolean;
}

interface ArtifactRow {
  id: string;
  source: string;
  name: string;
  path: string;
  size: number;
  owned: number;
  created_at_ms: number;
  expires_at_ms: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS share_artifacts (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  owned INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS share_artifacts_expires ON share_artifacts (expires_at_ms);
`;

function rowToRecord(row: ArtifactRow): ArtifactRecord {
  return {
    id: row.id,
    source: row.source as QuickShareArtifactSource,
    name: row.name,
    path: row.path,
    size: row.size,
    owned: row.owned === 1,
    createdAtMs: row.created_at_ms,
    expiresAtMs: row.expires_at_ms,
  };
}

export class ArtifactRegistry {
  readonly #db: Database;
  readonly #now: () => number;
  readonly #ownedRoot: string;

  private constructor(db: Database, ownedRoot: string, now: () => number) {
    this.#db = db;
    this.#ownedRoot = ownedRoot;
    this.#now = now;
  }

  static open(
    databasePath: string,
    options: { ownedRoot: string; now?: () => number },
  ): ArtifactRegistry {
    // Refuse if the database path or its parent is a symlink (symlink TOCTOU).
    try {
      const parentSt = lstatSync(dirname(databasePath));
      if (parentSt.isSymbolicLink())
        throw new Error(`artifact registry parent path is a symlink: ${dirname(databasePath)}`);
      const targetSt = lstatSync(databasePath);
      if (targetSt.isSymbolicLink())
        throw new Error(`artifact registry path is a symlink: ${databasePath}`);
    } catch {
      // If the parent doesn't exist yet, lstatSync will throw; that's fine —
      // the mkdirSync below will create it.
    }
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
    const db = new Database(databasePath, { create: true });
    chmodSync(databasePath, 0o600);
    db.exec("PRAGMA secure_delete = ON;");
    db.exec(SCHEMA);
    return new ArtifactRegistry(db, options.ownedRoot, options.now ?? Date.now);
  }

  create(input: CreateArtifactInput): ArtifactRecord {
    this.prune();
    const now = this.#now();
    const record: ArtifactRecord = {
      id: `qs_${randomBytes(16).toString("hex")}`,
      source: input.source,
      name: input.name.slice(0, 512),
      path: input.path,
      size: input.size,
      owned: input.owned ?? false,
      createdAtMs: now,
      expiresAtMs: now + ARTIFACT_TTL_MS,
    };
    this.#db
      .prepare(
        `INSERT INTO share_artifacts
           (id, source, name, path, size, owned, created_at_ms, expires_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.source,
        record.name,
        record.path,
        record.size,
        record.owned ? 1 : 0,
        record.createdAtMs,
        record.expiresAtMs,
      );
    return record;
  }

  /** Resolves an id; an expired artifact is deleted and reported as missing. */
  get(id: string): ArtifactRecord | null {
    const row = this.#db
      .prepare("SELECT * FROM share_artifacts WHERE id = ?")
      .get(id) as ArtifactRow | null;
    if (row === null) return null;
    if (row.expires_at_ms <= this.#now()) {
      this.#remove([row]);
      return null;
    }
    return rowToRecord(row);
  }

  list(limit = 32): QuickShareArtifact[] {
    this.prune();
    const rows = this.#db
      .prepare(
        `SELECT * FROM share_artifacts WHERE expires_at_ms > ?
         ORDER BY created_at_ms DESC LIMIT ?`,
      )
      .all(this.#now(), Math.min(Math.max(limit, 1), 64)) as ArtifactRow[];
    return rows.map((row) => {
      const record = rowToRecord(row);
      return {
        id: record.id,
        source: record.source,
        name: record.name,
        size: record.size,
        createdAtEpochMs: record.createdAtMs,
        expiresAtEpochMs: record.expiresAtMs,
      };
    });
  }

  /** Deletes expired artifacts (and files HyprLink created). */
  prune(): number {
    const rows = this.#db
      .prepare("SELECT * FROM share_artifacts WHERE expires_at_ms <= ?")
      .all(this.#now()) as ArtifactRow[];
    return this.#remove(rows);
  }

  /** Expires every artifact of one source (e.g. after a Downloads change). */
  expireSource(source: QuickShareArtifactSource): number {
    const rows = this.#db
      .prepare("SELECT * FROM share_artifacts WHERE source = ?")
      .all(source) as ArtifactRow[];
    return this.#remove(rows);
  }

  expire(id: string): boolean {
    const row = this.#db
      .prepare("SELECT * FROM share_artifacts WHERE id = ?")
      .get(id) as ArtifactRow | null;
    if (row === null) return false;
    this.#remove([row]);
    return true;
  }

  close(): void {
    this.#db.close();
  }

  #remove(rows: ArtifactRow[]): number {
    if (rows.length === 0) return 0;
    const deleteRow = this.#db.prepare("DELETE FROM share_artifacts WHERE id = ?");
    const remove = this.#db.transaction((batch: ArtifactRow[]) => {
      for (const row of batch) {
        deleteRow.run(row.id);
        if (row.owned === 1 && row.path.startsWith(`${this.#ownedRoot}/`)) {
          try {
            rmSync(row.path, { force: true });
          } catch {
            // Best effort: expiry must not fail because a file is busy.
          }
        }
      }
      return batch.length;
    });
    return remove(rows);
  }
}
