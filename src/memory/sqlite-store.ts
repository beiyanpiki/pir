import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "./migrations.js";

export interface OpenStoreOptions {
  /**
   * Open an existing db as a WAL reader: no directory creation, no
   * migrations, nothing that takes the write lock — safe to run alongside
   * the single writer the review flow holds. The file must already exist;
   * callers fall back to a creating open on first contact.
   */
  readOnly?: boolean;
}

export interface TransactionOptions {
  /**
   * Take the write lock at BEGIN instead of on the first write. A deferred
   * transaction starts on a read snapshot and upgrades later, so a
   * read-then-write sequence (read a counter, insert its successor) can race
   * another writer that commits in between. BEGIN IMMEDIATE serializes those
   * writers up front; the default stays deferred so existing callers keep
   * their current locking behavior.
   *
   * A transaction that wraps work asking for `immediate` must itself be
   * opened with it: the outermost BEGIN is the one that applies, and a
   * deferred transaction cannot be upgraded once it has read.
   */
  immediate?: boolean;
}

/**
 * Thin wrapper around node:sqlite DatabaseSync: WAL mode, ordered migrations
 * tracked in _migrations, and a transaction helper. No external dependencies.
 */
export class SqliteStore {
  /** Nesting depth of `transaction`: 0 when no transaction is open on this connection. */
  private transactionDepth = 0;
  /** Whether the open outermost transaction took the write lock at BEGIN. */
  private transactionImmediate = false;
  /**
   * The error a joined (nested) transaction's body threw. SQLite has no
   * partial rollback here, so the outermost transaction undoes everything.
   */
  private joinedFailure: { error: unknown } | null = null;

  private constructor(
    readonly db: DatabaseSync,
    readonly dbPath: string,
  ) {}

  static open(dbPath: string, options: OpenStoreOptions = {}): SqliteStore {
    if (options.readOnly) return SqliteStore.openReadOnly(dbPath);
    const dir = path.dirname(dbPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(dbPath);
    // busy_timeout first: setting journal_mode takes a write lock, and two
    // processes opening the same fresh DB must not fail with "database is
    // locked" before the timeout is even in place.
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    const store = new SqliteStore(db, dbPath);
    store.migrate();
    return store;
  }

  private static openReadOnly(dbPath: string): SqliteStore {
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
    } catch {
      // Older node patch levels lack the readOnly option; a plain handle
      // used strictly for SELECTs keeps the same guarantee.
      db = new DatabaseSync(dbPath);
      db.exec("PRAGMA query_only = ON");
    }
    // A reader never switches the journal mode — the file is already WAL
    // (every creating open set it), and the pragma itself needs a write
    // lock on a handle that must not take one.
    db.exec("PRAGMA busy_timeout = 5000");
    return new SqliteStore(db, dbPath);
  }

  private migrate(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS _migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )`);
    const row = this.db.prepare("SELECT MAX(version) AS v FROM _migrations").get() as { v: number | null };
    const current = row?.v ?? 0;
    for (const migration of MIGRATIONS) {
      if (migration.version <= current) continue;
      this.transaction(() => {
        // Claim the version first: with two connections racing to open the
        // same fresh DB, the loser of the claim skips instead of failing on
        // a UNIQUE _migrations violation. Statement and claim commit or
        // roll back together.
        const claim = this.db
          .prepare("INSERT OR IGNORE INTO _migrations (version, applied_at) VALUES (?, ?)")
          .run(migration.version, Date.now());
        if (claim.changes === 0) return;
        for (const statement of migration.statements) this.db.exec(statement);
      });
    }
  }

  /**
   * Run `fn` in a transaction. Re-entrant: a call made while a transaction is
   * open on this connection joins it instead of failing on a nested BEGIN, so
   * a caller can make an existing transactional write part of a larger atomic
   * unit (finding rows, the run row and the run's checkpoint in one commit).
   *
   * A joined transaction is all-or-nothing with the one it joined. Its body
   * cannot roll back on its own, so when it throws, the error is recorded and
   * rethrown for the outermost transaction to act on: that one rolls
   * everything back — also when its own body caught the error and returned —
   * and rethrows it. A joined transaction that asks for `immediate` under a
   * deferred outer one is refused: the guarantee it asks for cannot be given
   * any more.
   */
  transaction<T>(fn: () => T, options: TransactionOptions = {}): T {
    if (this.transactionDepth > 0) {
      if (options.immediate && !this.transactionImmediate) {
        throw new Error("transaction: a joined transaction asked for the write lock at BEGIN, but the open transaction is deferred — open the outer transaction with { immediate: true }");
      }
      this.transactionDepth += 1;
      try {
        return fn();
      } catch (error) {
        this.joinedFailure ??= { error };
        throw error;
      } finally {
        this.transactionDepth -= 1;
      }
    }
    this.db.exec(options.immediate ? "BEGIN IMMEDIATE" : "BEGIN");
    this.transactionDepth = 1;
    this.transactionImmediate = options.immediate === true;
    // No reset of joinedFailure here: an outermost call only starts once the
    // previous one's `finally` has cleared it.
    try {
      const result = fn();
      if (this.joinedFailure) throw this.joinedFailure.error;
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.transactionDepth = 0;
      this.transactionImmediate = false;
      this.joinedFailure = null;
    }
  }

  get<T = Record<string, unknown>>(sql: string, ...params: (string | number | null)[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: (string | number | null)[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: (string | number | null)[]): void {
    this.db.prepare(sql).run(...params);
  }

  /** `run` for a statement whose caller must also learn whether it matched anything: how many rows it changed. */
  runCount(sql: string, ...params: (string | number | null)[]): number {
    return Number(this.db.prepare(sql).run(...params).changes);
  }

  recordMemoryVersion(type: string, id: string, payload: unknown, reason: string): void {
    const row = this.get<{ v: number | null }>(
      "SELECT MAX(version) AS v FROM memory_versions WHERE memory_type = ? AND memory_id = ?",
      type,
      id,
    );
    const next = (row?.v ?? 0) + 1;
    this.run(
      "INSERT INTO memory_versions (memory_type, memory_id, version, payload, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      type,
      id,
      next,
      JSON.stringify(payload),
      reason,
      Date.now(),
    );
  }

  close(): void {
    this.db.close();
  }
}
