import path from "node:path";
import { mkdirSync } from "node:fs";
import type { SessionUsage } from "../agents/types.js";
import { writeTranscript } from "../agents/transcripts.js";
import type { RoundInfo } from "../core/review-state.js";
import type { CoverageSummary } from "../core/coverage.js";
import type { AnchorLineCorrection } from "../findings/types.js";
import type { ActivePack } from "../plugins/index.js";
import type { RunResumeRecord } from "../core/run-checkpoint.js";

/**
 * Process-wide observation channel for review runs. The supervisor (and only
 * the supervisor) emits RunEvents here while a review executes; the web UI's
 * live registry subscribes when `pir serve` runs with the web endpoint on.
 * With no listeners emission is a no-op, so local CLI runs pay nothing beyond
 * a few object allocations.
 *
 * Session-level detail is reduced from the raw SDK event stream: streaming
 * deltas for a live feel, authoritative blocks at message_end, tool results
 * at tool_execution_end. The final transcript files remain the durable,
 * complete record; this channel is ephemeral.
 */
export type SessionBlock =
  | { type: "thinking"; text: string; redacted?: boolean }
  | { type: "text"; text: string }
  | { type: "toolCall"; id: string; name: string; arguments: unknown };

export type RunEvent =
  | {
      kind: "run-start";
      runId: string;
      projectId: string;
      seq: number;
      ts: number;
      mode: "change" | "audit";
      base: string | null;
      head: string;
      model: string | null;
    }
  | {
      kind: "progress";
      runId: string;
      projectId: string;
      seq: number;
      ts: number;
      phase: "round-start" | "round-end" | "verify" | "info" | "done";
      round?: number;
      message: string;
      /** Present on round-end: the round record just pushed to state.rounds. */
      roundInfo?: RoundInfo;
    }
  | {
      kind: "session-start";
      runId: string;
      projectId: string;
      seq: number;
      ts: number;
      sessionId: string;
      sessionKind: "reviewer" | "verifier";
      role: string;
      model: string | null;
      round?: number;
      unitId?: string;
      attempt?: number;
      displayId?: string;
      angle?: string;
      /** ADR 0025: this reviewer session is a coverage pass, delivering still-unread diff hunks inline. */
      coveragePass?: true;
      /** ADR 0027: this reviewer session is one slice of a large change (1-based), how many slices the change was split into, and whether it is the retry of a slice whose first session failed. */
      slice?: number;
      sliceTotal?: number;
      sliceRetry?: true;
      /** Basename of the persisted transcript, when capture is enabled. */
      transcriptFile?: string;
      prompt: string;
    }
  | {
      kind: "session-delta";
      runId: string;
      projectId: string;
      seq: number;
      ts: number;
      sessionId: string;
      deltaType: "thinking" | "text";
      text: string;
      /**
       * Present (true) only on deltas produced by coalescing a streak of
       * raw deltas: text then spans the whole streak from its start and
       * seq is the streak's newest. Consumers append unmarked deltas and
       * may replace their held text with a marked one that extends it.
       */
      cumulative?: boolean;
    }
  | {
      kind: "session-block";
      runId: string;
      projectId: string;
      seq: number;
      ts: number;
      sessionId: string;
      block: SessionBlock;
    }
  | {
      kind: "session-tool-result";
      runId: string;
      projectId: string;
      seq: number;
      ts: number;
      sessionId: string;
      toolCallId: string;
      name: string;
      isError: boolean;
      result: string;
      truncated: boolean;
    }
  | {
      kind: "session-end";
      runId: string;
      projectId: string;
      seq: number;
      ts: number;
      sessionId: string;
      error?: string;
      usage?: SessionUsage;
    }
  | {
      /**
       * Snippet anchoring: a record_candidate anchor carried an excerpt whose unique
       * local match decided its lines. Carries both ranges so consumers can
       * tell an actual displacement from a no-op confirmation. Observational
       * only — consumers that do not know the kind must ignore it.
       */
      kind: "line-corrected";
      runId: string;
      projectId: string;
      seq: number;
      ts: number;
      sessionId: string;
      displayId: string;
      path: string;
      originalStartLine: number;
      originalEndLine?: number;
      startLine: number;
      endLine?: number;
    }
  | {
      kind: "run-end";
      runId: string;
      projectId: string;
      seq: number;
      ts: number;
      status: "completed" | "incomplete" | "failed";
      stoppedBecause: string;
      durationMs: number;
      usage?: SessionUsage;
      counts: RunCounts;
      findings: RunFindingSummary[];
    };

export interface RunCounts {
  rounds: number;
  candidates: number;
  confirmed: number;
  rejected: number;
  uncertain: number;
  pending: number;
}

export interface RunFindingSummary {
  displayId: string | null;
  title: string;
  severity: string;
  status: string;
}

type RunEventListener = (event: RunEvent) => void;

const listeners = new Set<RunEventListener>();

export function hasRunEventListeners(): boolean {
  return listeners.size > 0;
}

export function onRunEvent(listener: RunEventListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emitRunEvent(event: RunEvent): void {
  if (listeners.size === 0) return;
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // An observer must never fail the review it observes.
    }
  }
}

/**
 * Emit a synthetic run event. Internal: the supervisor emits through its
 * sink; this escape hatch exists for tests driving the live registry.
 */
export function emitRunEventForTest(event: RunEvent): void {
  emitRunEvent(event);
}

/** Tool results can carry whole files; the live channel ships a bounded slice. */
const MAX_TOOL_RESULT_CHARS = 128 * 1024;

/**
 * tool_execution_end carries the whole execution object that adaptTool
 * returns (`{content: [...], details, terminate}`), while the transcript
 * keeps only its text blocks. Reduce to that text so the live channel and
 * the finished view render identical result bodies; non-envelope results
 * return null and keep the JSON fallback.
 */
function executionContentText(result: unknown): string | null {
  if (result === null || typeof result !== "object") return null;
  const blocks = (result as { content?: unknown }).content;
  if (!Array.isArray(blocks)) return null;
  return blocks
    .map((block) => {
      const typed = block as { type?: unknown; text?: unknown };
      return typed?.type === "text" && typeof typed.text === "string" ? typed.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function serializeToolResult(result: unknown): { result: string; truncated: boolean } {
  let text: string;
  if (typeof result === "string") text = result;
  else {
    const contentText = executionContentText(result);
    if (contentText !== null) text = contentText;
    else {
      try {
        text = JSON.stringify(result, null, 2) ?? String(result);
      } catch {
        text = String(result);
      }
    }
  }
  if (text.length > MAX_TOOL_RESULT_CHARS) {
    return { result: `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n…[truncated]`, truncated: true };
  }
  return { result: text, truncated: false };
}

export interface SessionMeta {
  sessionKind: "reviewer" | "verifier";
  role: string;
  model?: string;
  round?: number;
  unitId?: string;
  attempt?: number;
  displayId?: string;
  /** Angle fan-out: the specialized finder angle this reviewer session runs as. */
  angle?: string;
  /** ADR 0025: this reviewer session is a coverage pass, delivering still-unread diff hunks inline. */
  coveragePass?: true;
  /** ADR 0027: this reviewer session is one slice of a large change (1-based), how many slices the change was split into, and whether it is the retry of a slice whose first session failed. */
  slice?: number;
  sliceTotal?: number;
  sliceRetry?: true;
  /** Basename only; never expose the server's transcript directory. */
  transcriptFile?: string;
}

/** Longest slice of a provider's error text that a retry line repeats, in code points. */
const MAX_RETRY_REASON_CHARS = 120;

/**
 * What must not reach a progress line from a provider error: line breaks,
 * control characters and invisible formatting. The same class the reviewer
 * prompt applies to repository-controlled paths (ADR 0004 Part IV), because
 * an error body is untrusted text in the same way.
 */
const RETRY_REASON_UNSAFE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]+/g;

/** A provider error as one short line of plain text: flattened, then cut. */
function retryReason(message: unknown): string {
  const text = typeof message === "string" ? message : String(message ?? "");
  const flat = text.replace(RETRY_REASON_UNSAFE, " ").trim();
  if (flat.length === 0) return "unknown error";
  const chars = [...flat];
  return chars.length > MAX_RETRY_REASON_CHARS ? `${chars.slice(0, MAX_RETRY_REASON_CHARS).join("")}…` : flat;
}

function retryWait(delayMs: unknown): string {
  if (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs < 0) return "a moment";
  if (delayMs < 1000) return "<1s";
  const seconds = delayMs / 1000;
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
}

/**
 * ADR 0028: the one progress line an SDK retry event is reduced to, or
 * undefined for any other event. Every scheduled retry is reported — the
 * turn's own model request (`auto_retry_start`) and the summary call a
 * compaction makes (`summarization_retry_scheduled`), which spends the same
 * retry budget — and so is a turn's retry sequence that ends in failure
 * (`auto_retry_end` with `success: false`). A session that recovers just
 * carries on, and its next line is whatever it does next. The provider's
 * error text is quoted only as a short reason, never as the whole payload.
 */
export function describeSessionRetry(event: unknown, sessionKind: SessionMeta["sessionKind"]): string | undefined {
  if (event === null || typeof event !== "object") return undefined;
  const typed = event as {
    type?: unknown;
    attempt?: unknown;
    maxAttempts?: unknown;
    delayMs?: unknown;
    errorMessage?: unknown;
    success?: unknown;
    finalError?: unknown;
  };
  const subject = typed.type === "auto_retry_start" ? "model request"
    : typed.type === "summarization_retry_scheduled" ? "context summary"
    : undefined;
  if (subject !== undefined) {
    if (typeof typed.attempt !== "number" || typeof typed.maxAttempts !== "number") return undefined;
    return `${subject} in ${sessionKind} session failed; retry ${typed.attempt} of ${typed.maxAttempts} in ${retryWait(typed.delayMs)}: ${retryReason(typed.errorMessage)}`;
  }
  if (typed.type === "auto_retry_end" && typed.success === false && typeof typed.attempt === "number") {
    return `${sessionKind} session gave up after ${typed.attempt} ${typed.attempt === 1 ? "retry" : "retries"}: ${retryReason(typed.finalError)}`;
  }
  return undefined;
}

/**
 * Lines the sink derives from SDK session events, beyond the run-event bus.
 * The supervisor hands them to its progress channel, so a local run shows a
 * retry on the CLI and `pir serve` in the job log, whether or not anyone
 * watches live. Must not throw; a throw is ignored so that reporting a retry
 * can never fail the review it reports on.
 */
export interface RunEventSinkHooks {
  onInfo?: (message: string) => void;
  /**
   * Progress heartbeat: called while run events flow, at most once a minute.
   * The supervisor advances the run's `updated_at` with it, so a single long
   * session keeps the heartbeat alive between round boundaries — which is
   * what tells a live run from a dead process's `running` row. Must not
   * throw; a throw is ignored, like one from `onInfo`.
   */
  onHeartbeat?: () => void;
}

/** Longest gap between two heartbeats while events keep flowing. */
export const RUN_HEARTBEAT_INTERVAL_MS = 60_000;

/** Per-session handle handed to reviewer/verifier rounds by the supervisor. */
export interface SessionEventEmitter {
  /** Call once with the rendered prompt, right before session.prompt(). */
  sessionStarted(prompt: string): void;
  /**
   * Raw SDK session event; irrelevant kinds are dropped, nothing is thrown.
   * Retry events are reduced to one progress line each (ADR 0028) that goes to
   * the run's `onInfo` hook and, while someone watches live, to the bus.
   */
  sdkEvent(event: unknown): void;
  sessionEnded(error?: string, usage?: SessionUsage): void;
  /** Snippet anchoring: one anchor's excerpt located locally and overrode the model's range. */
  lineCorrected(correction: AnchorLineCorrection): void;
}

export interface RunEndInfo {
  status: "completed" | "incomplete" | "failed";
  stoppedBecause: string;
  durationMs: number;
  usage?: SessionUsage;
  counts: RunCounts;
  findings: RunFindingSummary[];
}

export interface RunEventSink {
  readonly runId: string;
  runStarted(meta: { mode: "change" | "audit"; base: string | null; head: string; model: string | null }): void;
  progress(meta: {
    phase: "round-start" | "round-end" | "verify" | "info" | "done";
    message: string;
    round?: number;
    /** Present on round-end: the round record just pushed to state.rounds. */
    roundInfo?: RoundInfo;
  }): void;
  session(meta: SessionMeta): SessionEventEmitter;
  runEnded(info: RunEndInfo): void;
}

export function createRunEventSink(
  runId: string,
  projectId: string,
  hooks: RunEventSinkHooks = {},
): RunEventSink {
  let seq = 0;
  let sessionCounter = 0;
  const next = (): number => {
    seq += 1;
    return seq;
  };
  let lastBeat = 0;
  const beat = (): void => {
    const now = Date.now();
    if (now - lastBeat < RUN_HEARTBEAT_INTERVAL_MS) return;
    lastBeat = now;
    if (!hooks.onHeartbeat) return;
    try {
      hooks.onHeartbeat();
    } catch {
      // An observer must never fail the review it observes.
    }
  };
  // A segment's first event is its run-start: the live registry resets a run's
  // sequence when a resumed segment's run-start reaches it (ADR 0029), so an
  // event ahead of it would be filed under the segment that ended. What the
  // supervisor narrates before the start — a resumed run is resolved, and may
  // be refused, after its first lines — is held, and follows the run-start in
  // order, numbered after it.
  let started = false;
  const held: RunEvent[] = [];
  const emit = (event: RunEvent): void => {
    if (started) {
      emitRunEvent(event);
      return;
    }
    if (event.kind === "run-start") {
      started = true;
      emitRunEvent({ ...event, seq: 1 });
      for (const [index, waiting] of held.entries()) emitRunEvent({ ...waiting, seq: index + 2 });
      held.length = 0;
      return;
    }
    if (event.kind === "run-end") {
      // A sink that never started has no start to wait for.
      started = true;
      for (const waiting of held) emitRunEvent(waiting);
      held.length = 0;
      emitRunEvent(event);
      return;
    }
    held.push(event);
  };

  return {
    runId,
    runStarted(meta) {
      emit({
        kind: "run-start", runId, projectId, seq: next(), ts: Date.now(),
        mode: meta.mode, base: meta.base, head: meta.head, model: meta.model,
      });
    },
    progress(meta) {
      beat();
      emit({
        kind: "progress", runId, projectId, seq: next(), ts: Date.now(),
        phase: meta.phase, message: meta.message,
        ...(meta.round !== undefined ? { round: meta.round } : {}),
        ...(meta.roundInfo !== undefined ? { roundInfo: meta.roundInfo } : {}),
      });
    },
    session(meta) {
      sessionCounter += 1;
      const sessionId = `${meta.sessionKind}-${sessionCounter}-${runId.slice(0, 8)}`;
      let started = false;
      return {
        sessionStarted(prompt) {
          started = true;
          beat();
          emit({
            kind: "session-start", runId, projectId, seq: next(), ts: Date.now(),
            sessionId, sessionKind: meta.sessionKind, role: meta.role, model: meta.model ?? null,
            ...(meta.round !== undefined ? { round: meta.round } : {}),
            ...(meta.unitId !== undefined ? { unitId: meta.unitId } : {}),
            ...(meta.attempt !== undefined ? { attempt: meta.attempt } : {}),
            ...(meta.displayId !== undefined ? { displayId: meta.displayId } : {}),
            ...(meta.angle !== undefined ? { angle: meta.angle } : {}),
            ...(meta.coveragePass !== undefined ? { coveragePass: meta.coveragePass } : {}),
            ...(meta.slice !== undefined ? { slice: meta.slice } : {}),
            ...(meta.sliceTotal !== undefined ? { sliceTotal: meta.sliceTotal } : {}),
            ...(meta.sliceRetry !== undefined ? { sliceRetry: meta.sliceRetry } : {}),
            ...(meta.transcriptFile !== undefined ? { transcriptFile: meta.transcriptFile } : {}),
            prompt,
          });
        },
        sdkEvent(event) {
          beat();
          // Retries are reported to the caller even when nobody watches live:
          // the progress line is the only place a local run shows them.
          const retryLine = describeSessionRetry(event, meta.sessionKind);
          if (retryLine !== undefined) {
            if (hooks.onInfo) {
              try {
                hooks.onInfo(retryLine);
              } catch {
                // An observer must never fail the review it observes.
              }
            }
            if (hasRunEventListeners()) {
              emit({
                kind: "progress", runId, projectId, seq: next(), ts: Date.now(),
                phase: "info", message: retryLine,
              });
            }
            return;
          }
          if (!hasRunEventListeners()) return;
          // Structural narrowing only: the SDK's event union is not re-declared
          // here, so a future SDK can add event kinds without breaking pir.
          const typed = event as {
            type?: string;
            assistantMessageEvent?: { type?: string; delta?: string };
            message?: { role?: string; content?: Array<{ type?: string }> };
            toolCallId?: string;
            toolName?: string;
            result?: unknown;
            isError?: boolean;
            reason?: string;
          };
          if (typed.type === "message_update") {
            const delta = typed.assistantMessageEvent;
            if (delta?.type === "thinking_delta" || delta?.type === "text_delta") {
              emit({
                kind: "session-delta", runId, projectId, seq: next(), ts: Date.now(),
                sessionId, deltaType: delta.type === "thinking_delta" ? "thinking" : "text", text: delta.delta ?? "",
              });
            }
            return;
          }
          if (typed.type === "message_end") {
            const message = typed.message;
            if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
            for (const raw of message.content) {
              const block = raw as { type?: string; text?: string; thinking?: string; redacted?: boolean; id?: string; name?: string; arguments?: unknown };
              if (block.type === "thinking") {
                emit({
                  kind: "session-block", runId, projectId, seq: next(), ts: Date.now(), sessionId,
                  block: { type: "thinking", text: block.thinking ?? "", ...(block.redacted ? { redacted: true } : {}) },
                });
              } else if (block.type === "text") {
                emit({
                  kind: "session-block", runId, projectId, seq: next(), ts: Date.now(), sessionId,
                  block: { type: "text", text: block.text ?? "" },
                });
              } else if (block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
                emit({
                  kind: "session-block", runId, projectId, seq: next(), ts: Date.now(), sessionId,
                  block: { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments },
                });
              }
            }
            return;
          }
          if (typed.type === "tool_execution_end" && typeof typed.toolCallId === "string") {
            const serialized = serializeToolResult(typed.result);
            emit({
              kind: "session-tool-result", runId, projectId, seq: next(), ts: Date.now(),
              sessionId, toolCallId: typed.toolCallId, name: typed.toolName ?? "(unknown)",
              isError: Boolean(typed.isError), ...serialized,
            });
            return;
          }
          if (typed.type === "compaction_start") {
            emit({
              kind: "progress", runId, projectId, seq: next(), ts: Date.now(),
              phase: "info", message: `context compaction (${typed.reason ?? "unknown"}) in ${meta.sessionKind} session`,
            });
          }
        },
        lineCorrected(correction) {
          emit({
            kind: "line-corrected", runId, projectId, seq: next(), ts: Date.now(), sessionId,
            displayId: correction.displayId, path: correction.path,
            originalStartLine: correction.originalStartLine,
            ...(correction.originalEndLine !== undefined ? { originalEndLine: correction.originalEndLine } : {}),
            startLine: correction.startLine,
            ...(correction.endLine !== undefined ? { endLine: correction.endLine } : {}),
          });
        },
        sessionEnded(error, usage) {
          beat();
          // A session that never started (factory failure) still deserves a
          // tombstone so live viewers are not left with an open node.
          if (!started) {
            emit({
              kind: "session-start", runId, projectId, seq: next(), ts: Date.now(),
              sessionId, sessionKind: meta.sessionKind, role: meta.role, model: meta.model ?? null,
              ...(meta.round !== undefined ? { round: meta.round } : {}),
              ...(meta.unitId !== undefined ? { unitId: meta.unitId } : {}),
              ...(meta.attempt !== undefined ? { attempt: meta.attempt } : {}),
              ...(meta.displayId !== undefined ? { displayId: meta.displayId } : {}),
              ...(meta.angle !== undefined ? { angle: meta.angle } : {}),
              ...(meta.coveragePass !== undefined ? { coveragePass: meta.coveragePass } : {}),
              ...(meta.slice !== undefined ? { slice: meta.slice } : {}),
              ...(meta.sliceTotal !== undefined ? { sliceTotal: meta.sliceTotal } : {}),
              ...(meta.sliceRetry !== undefined ? { sliceRetry: meta.sliceRetry } : {}),
              ...(meta.transcriptFile !== undefined ? { transcriptFile: meta.transcriptFile } : {}),
              prompt: "",
            });
          }
          emit({
            kind: "session-end", runId, projectId, seq: next(), ts: Date.now(), sessionId,
            ...(error ? { error } : {}), ...(usage ? { usage } : {}),
          });
        },
      };
    },
    runEnded(info) {
      emit({
        kind: "run-end", runId, projectId, seq: next(), ts: Date.now(),
        status: info.status, stoppedBecause: info.stoppedBecause, durationMs: info.durationMs,
        ...(info.usage ? { usage: info.usage } : {}), counts: info.counts, findings: info.findings,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// run.json manifest — the persisted counterpart of the stdout envelope, so the
// web UI can render rounds/plugins/usage/coverage for finished runs without
// re-running anything. Written next to the transcripts, best-effort.
// ---------------------------------------------------------------------------

export interface RunSessionRef {
  file: string;
  /** Same basename carried by session-start for live/archive reconciliation. */
  transcriptFile?: string;
  sessionKind: "reviewer" | "verifier";
  round?: number;
  unitId?: string;
  attempt?: number;
  displayId?: string;
  /** Angle fan-out: the angle this reviewer session ran as. */
  angle?: string;
  /** ADR 0025: this reviewer session was a coverage pass, delivering still-unread diff hunks inline. */
  coveragePass?: true;
  /** ADR 0027: this reviewer session was one slice of a large change — its 1-based position and how many slices there were — and whether it was the retry of a slice whose first session failed. */
  slice?: number;
  sliceTotal?: number;
  sliceRetry?: true;
  /**
   * Angle fan-out: collector-assigned displayIds inside this session's transcript → the
   * supervisor-reassigned unique ids (parallel angle sessions collide on
   * F-<round><seq> by construction).
   */
  idMap?: Array<{ from: string; to: string }>;
  /** Runtime finder/verifier id → persisted project-scoped F-N id. */
  findingIdMap?: Array<{ from: string; to: string }>;
}

export interface RunManifest {
  schemaVersion: 1;
  runId: string;
  projectId: string;
  mode: "change" | "audit";
  status: "completed" | "incomplete" | "failed";
  base: string | null;
  head: string;
  model: string | null;
  /** Q5: the separate verifier model when set; null = verifiers used `model`. */
  verifierModel: string | null;
  startedAt: number;
  finishedAt: number;
  stoppedBecause: string;
  /** ADR 0006 (default budget): the token/wall-clock ceiling that ended the run, when one did. */
  budgetStop?: { kind: import("../core/budget.js").BudgetCeilingKind; reason: string } | null;
  incomplete: boolean;
  /** Deterministic run-level verdict from the verified findings (Q4). */
  runVerdict: "incorrect" | "correct-with-findings" | "needs-review" | "correct";
  /** Change mode (coverage ledger): diff coverage ledger — which hunks the reviewer read. */
  changeCoverage?: import("../core/change-coverage.js").ChangeCoverageSummary;
  /** Null = the run reported without a findings cap (#57). */
  maxFindings: number | null;
  /** Explicit cap policy alongside maxFindings (#57). */
  maxFindingsMode?: "capped" | "unlimited";
  rounds: RoundInfo[];
  plugins: ActivePack[];
  sessions: RunSessionRef[];
  /**
   * ADR 0029: the earlier segments that resumed this run, oldest first —
   * absent when the run ran in one. `rounds`, `sessions` and `usage` are the
   * whole run's, every segment together.
   */
  resumes?: RunResumeRecord[];
  usage?: SessionUsage;
  durationMs: number;
  estimatedTokens: number;
  /** Change mode: the reviewed file list (change-mode filter adds the exclusion record, and marks an oversized diff `oversized` — reviewed, delivered in parts). */
  files?: Array<{ path: string; status: string; additions: number; deletions: number; excluded?: boolean; excludedReason?: string; oversized?: boolean }>;
  /**
   * ADR 0010 Part I: applied project rules, their canonical hash and the
   * reviewer built-in-guidance suppression flag; absent when no rule file was
   * loaded.
   */
  projectRules?: import("../rules/project-rules.js").ProjectRulesSummary;
  /**
   * ADR 0016 Part I: provenance for an explicit user background — where it came
   * from, its canonical sha256 and its sizes. The text itself is never
   * persisted; absent when the run had no background (the default).
   */
  background?: import("../core/user-background.js").UserBackgroundRecord;
  /**
   * ADR 0027: the slices of the fan-out whose review did not complete, with
   * their files and the failure — present only when a slice failed, and
   * alongside `rounds[].slices`, which names the round that fanned out.
   */
  sliceFailures?: import("../core/change-slices.js").SliceFailure[];
  /** Audit mode: coverage ledger summary and work-unit states. */
  coverage?: CoverageSummary;
  units?: Array<{ id: string; module: string; state: string; reason?: string; files: number; attempts: number }>;
}

export function writeRunManifest(transcriptDir: string | undefined, manifest: RunManifest): void {
  if (!transcriptDir) return;
  try {
    mkdirSync(transcriptDir, { recursive: true });
  } catch {
    // writeTranscript reports the failure; a missing dir is not fatal here.
  }
  writeTranscript(path.join(transcriptDir, "run.json"), manifest);
}
