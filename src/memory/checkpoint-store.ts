import type { SqliteStore } from "./sqlite-store.js";

/**
 * Run checkpoints: the continuation state of a review run, one row per run.
 * The supervisor rewrites the row at every round boundary and at every
 * terminal path, so the row is always the latest safe point a `--resume` may
 * continue from. The payload is core's (`run-checkpoint.ts`); this store
 * persists it whole and keeps only what is selected on — whether a resume may
 * continue from it at all — in a column of its own.
 *
 * An execution artifact like `review_runs` and the audit ledgers: it never
 * enters memory sync.
 */

/** The envelope of a payload as the store reads it; the rest of the payload is core's. */
export interface RunCheckpointRecord {
  schemaVersion: number;
  round: number;
}

export interface RunCheckpointRow {
  runId: string;
  schemaVersion: number;
  /** Rounds the run had consumed when the checkpoint was written. */
  round: number;
  /** Whether a resume may continue from this checkpoint at all. */
  resumable: boolean;
  /** The parsed checkpoint payload — untyped here; core validates its shape. */
  checkpoint: unknown;
  /** The payload exactly as stored: what a resume compares the row against when it takes the run (`FindingStore.reopenRun`). */
  text: string;
  updatedAt: number;
}

export class RunCheckpointStore {
  constructor(
    private readonly store: SqliteStore,
    private readonly projectId: string,
  ) {}

  /** Rewrite the run's checkpoint. Joins an open transaction when there is one. */
  save(runId: string, checkpoint: RunCheckpointRecord, resumable: boolean): void {
    this.store.run(
      `INSERT INTO run_checkpoints (run_id, project_id, schema_version, round, resumable, checkpoint, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET
         schema_version = excluded.schema_version,
         round = excluded.round,
         resumable = excluded.resumable,
         checkpoint = excluded.checkpoint,
         updated_at = excluded.updated_at
       WHERE run_checkpoints.project_id = excluded.project_id`,
      runId,
      this.projectId,
      checkpoint.schemaVersion,
      checkpoint.round,
      resumable ? 1 : 0,
      JSON.stringify(checkpoint),
      Date.now(),
    );
  }

  load(runId: string): RunCheckpointRow | null {
    const rows = this.store.all<Record<string, unknown>>(
      "SELECT * FROM run_checkpoints WHERE run_id = ? AND project_id = ? LIMIT 1",
      runId,
      this.projectId,
    );
    if (rows.length === 0) return null;
    const row = rows[0]!;
    let checkpoint: unknown = null;
    const text = String(row.checkpoint);
    try {
      checkpoint = JSON.parse(text) as unknown;
    } catch {
      checkpoint = null;
    }
    return {
      runId: String(row.run_id),
      schemaVersion: Number(row.schema_version),
      round: Number(row.round),
      resumable: Number(row.resumable) === 1,
      checkpoint,
      text,
      updatedAt: Number(row.updated_at),
    };
  }

  /**
   * Whether the run's checkpoint is still the one a resume read, byte for
   * byte. Every path that writes a run down rewrites it — each round
   * boundary, each terminal path — so a resume that finds another text was
   * overtaken: another process continued the run after this one read it, and
   * what this one restored is no longer the run's state (dogfood F-425).
   */
  isUnchanged(runId: string, text: string): boolean {
    const rows = this.store.all<Record<string, unknown>>(
      "SELECT checkpoint FROM run_checkpoints WHERE run_id = ? AND project_id = ? LIMIT 1",
      runId,
      this.projectId,
    );
    return rows.length === 1 && String(rows[0]!.checkpoint) === text;
  }

  /**
   * The most recent run of a mode whose newest checkpoint may still be
   * resumed — what `--resume latest` names. Null when none is.
   *
   * `liveSince` is the heartbeat cutoff of a run still being executed: a
   * `running` row whose heartbeat (`updated_at`) is newer than it has not
   * stopped and is passed over — a row with no heartbeat on record cannot be
   * told how old it is, so it is not live. Left out, every resumable row
   * counts.
   */
  latestResumableRunId(mode: "change" | "audit", options: { liveSince?: number } = {}): string | null {
    const liveSince = options.liveSince;
    const row = liveSince === undefined
      ? this.store.get<{ id: string }>(
        `SELECT r.id AS id FROM review_runs r
         JOIN run_checkpoints c ON c.run_id = r.id AND c.project_id = r.project_id
         WHERE r.project_id = ? AND r.mode = ? AND c.resumable = 1
         ORDER BY r.started_at DESC LIMIT 1`,
        this.projectId,
        mode,
      )
      : this.store.get<{ id: string }>(
        `SELECT r.id AS id FROM review_runs r
         JOIN run_checkpoints c ON c.run_id = r.id AND c.project_id = r.project_id
         WHERE r.project_id = ? AND r.mode = ? AND c.resumable = 1
           AND (r.status != 'running' OR r.updated_at IS NULL OR r.updated_at <= ?)
         ORDER BY r.started_at DESC LIMIT 1`,
        this.projectId,
        mode,
        liveSince,
      );
    return row?.id ?? null;
  }
}
