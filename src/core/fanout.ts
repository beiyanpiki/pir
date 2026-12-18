import { ReviewerRoundError, type ReviewerRoundResult } from "../agents/reviewer.js";
import type { SessionUsage } from "../agents/types.js";
import type { DedupResult } from "../findings/dedup.js";
import { SEVERITY_ORDER, type CandidateFinding } from "../findings/types.js";
import type { RunSessionRef } from "../observability/run-events.js";
import type { Budget } from "./budget.js";
import type { ChangeCoverage } from "./change-coverage.js";

/**
 * Supervisor-side reviewer fan-out (ADR 0003 decision 1: parallelism is deterministic orchestration in the supervisor, never a model-facing spawn tool, so budget accountability and reproducibility survive it).
 *
 * `findIssues` runs round 1's angle fan-out on this machinery, and — since ADR 0027 — the slice fan-out of a large change builds on the same helpers: a bounded worker pool, a per-session budget charge with coverage-evidence replay, displayId reassignment across the merged candidates, per-session transcript id maps with transitive survivor folding, and a failure merge into one `ReviewerRoundError`. That bookkeeping carries about fifteen dogfood regressions (F-122…F-148), so it lives here once — model-free tested — instead of being copied by the next supervisor-side fan-out.
 *
 * Division of labor: these helpers own only the mechanics of one fan-out round. The supervisor keeps every `state` mutation and the order in which the helpers run — that order is part of the contract the cited findings fixed, and `composeFanoutRound` in the supervisor is where both fan-outs share it.
 */

/** One unit of fan-out work: a stable id (its label in the settled result, the failure message and the transcript ref) and the thunk that runs it. */
export interface FanoutSpec<T> {
  id: string;
  run: () => Promise<T>;
}

/** A spec whose `run` resolved. */
export interface FanoutSuccess<T> {
  id: string;
  ok: T;
}

/** A spec whose `run` threw or rejected; `err` is the thrown value, untouched. */
export interface FanoutFailure {
  id: string;
  err: unknown;
}

export type FanoutOutcome<T> = FanoutSuccess<T> | FanoutFailure;

/**
 * Run every spec through a worker pool of at most `concurrency` workers and return the settled outcomes in requested order.
 *
 * Dispatch is deterministic: a worker claims the next undispatched index the moment it is free, so the first `concurrency` specs (capped by the spec count) start synchronously in index order and each remaining spec starts as a worker frees — never more than `concurrency` at once. The index is claimed before the first await, so no two workers can take the same spec. A `run` that throws or rejects settles only its own spec as `{ id, err }` and frees its worker for the next one: siblings are neither cancelled nor reordered, and the caller decides what a failure means (the angle fan-out still charges every completed sibling, dogfood F-128).
 *
 * A cap that is not a usable worker count (0, negative, NaN) degrades to a serial run instead of stranding the specs on an empty pool, which would hand back an array of holes.
 */
export async function runFanoutRound<T>(specs: ReadonlyArray<FanoutSpec<T>>, concurrency: number): Promise<Array<FanoutOutcome<T>>> {
  const settled: Array<FanoutOutcome<T>> = new Array(specs.length);
  let dispatched = 0;
  const worker = async (): Promise<void> => {
    while (dispatched < specs.length) {
      const index = dispatched++;
      const spec = specs[index]!;
      try {
        settled[index] = { id: spec.id, ok: await spec.run() };
      } catch (err) {
        settled[index] = { id: spec.id, err };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, specs.length) || 1) }, worker));
  return settled;
}

/** What the budget charge and the coverage replay need from one completed reviewer session. */
export type FanoutSessionAccounting = Pick<ReviewerRoundResult, "usage" | "coverageEvidence" | "assistantText" | "summary">;

/**
 * Charge one completed fan-out session to the budget and replay its coverage evidence into the run's ledger.
 *
 * The caller does this per completed session the moment the pool settles and before anything else can throw: a sibling session failing must not discard the reads that already landed (dogfood F-122). Evidence replays first and the charge lands second, both in the order the session recorded them.
 *
 * `fallback` is the prompt-side content shared by every session of the round (memory pack, language guidance, user background, PROJECT RULES section — the latter is prompt content too, dogfood F-7/F-9; and for a slice session the rendered slice section, ADR 0027); the session's own assistant text and summary are appended, so a session without measured usage is estimated from everything its prompt actually carried and attributed to the reviewer role. A hunk entry's optional line count travels with it on the replay (ADR 0025), and where in the hunk those lines lie: a coverage pass delivers a hunk it could only partly fit, and a part of an oversized diff is one piece of a hunk (ADR 0004 Part I as amended), and the ledger must place either where it lies rather than take it for the whole hunk.
 */
export function settleFanoutSession(
  session: FanoutSessionAccounting,
  budget: Budget,
  coverage: Pick<ChangeCoverage, "recordHunk" | "recordRead">,
  ...fallback: Array<string | undefined>
): void {
  for (const hunk of session.coverageEvidence?.hunks ?? []) coverage.recordHunk(hunk.path, hunk.hunkIndex, hunk.lines, hunk.offset);
  for (const read of session.coverageEvidence?.reads ?? []) coverage.recordRead(read.path, read.range);
  budget.chargeSession(session.usage, "reviewer", ...fallback, session.assistantText, session.summary);
}

/**
 * Charge one FAILED fan-out session to the budget and replay into the run's ledger what the session did itself: its head reads and the hunks it paged.
 *
 * The slice fan-out tolerates failure (ADR 0027): a slice that failed is retried, and one that failed twice is recorded while the review goes on. Its account therefore lands the moment it fails — nothing throws later on its behalf — and `fallback` is what it is estimated from when it reports no measured usage: the caller passes what its prompt carried for a session that ran, the same texts a completed session is estimated from (dogfood F-246), and only the error message for one that was never created, which is what the run-failure path estimates any session without usage from.
 *
 * What is deliberately not replayed is the diff a slice delivered in its prompt. The review of those hunks did not complete: the retry or a coverage pass delivers them again, so a replay would count one delivery twice, or count a part as the whole hunk. For a part of an oversized diff that is exact (ADR 0004 Part I as amended): its lines are a gap between the parts that did complete, and a coverage pass resumes there. The session's own work stands (dogfood F-122): its reads, and the hunks it chose to page with `get_change` — another slice's diff read as context, or one of its own the inline cap left out — which nothing delivers again on its behalf (dogfood F-242). The two kinds are told apart by `lines`: a prompt-delivered entry always carries one, the count of the lines its prompt delivered (see `runReviewerRound`), and a paged or inlined one never does. A paged entry covers its hunk whole, as it always did. A failure that is not a reviewer round's — a session that was never created — carries neither and charges only its message.
 */
export function settleFailedFanoutSession(
  error: unknown,
  budget: Budget,
  coverage: Pick<ChangeCoverage, "recordHunk" | "recordRead">,
  ...fallback: Array<string | undefined>
): void {
  const failed = error instanceof ReviewerRoundError ? error : undefined;
  for (const hunk of failed?.coverageEvidence?.hunks ?? []) {
    if (hunk.lines === undefined) coverage.recordHunk(hunk.path, hunk.hunkIndex);
  }
  for (const read of failed?.coverageEvidence?.reads ?? []) coverage.recordRead(read.path, read.range);
  budget.chargeSession(failed?.usage, "reviewer", ...fallback);
}

/**
 * Reassign unique runtime displayIds (`F-<round><seq>`, most severe first) to every merged candidate and return the ids they carried before, keyed by candidate.
 *
 * Parallel sessions each run their own collector, so they collide on `F-<round><seq>` by construction. The reassignment must precede any failure that can throw and any persistence or transcript reference, so the failure path never publishes colliding ids either (dogfood F-134). The returned map is the `from` side of every transcript id map and deliberately holds only candidates that already carried a runtime id. The sort is stable: equal severities keep merge order, so the ids stay deterministic run to run.
 */
export function reassignFanoutDisplayIds(candidates: readonly CandidateFinding[], round: number): Map<CandidateFinding, string> {
  const oldIds: Map<CandidateFinding, string> = new Map(candidates.filter((candidate) => candidate.displayId).map((candidate) => [candidate, candidate.displayId!]));
  [...candidates]
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .forEach((candidate, index) => {
      candidate.displayId = `F-${round}${String(index + 1).padStart(2, "0")}`;
    });
  return oldIds;
}

/**
 * The base id map of one session: each id-bearing candidate's pre-reassignment runtime id → its reassigned id, in the session's own candidate order.
 *
 * A map entry is located by its `from` side afterwards (see `foldFanoutIdMaps`), so this must be built from the ids `reassignFanoutDisplayIds` returned, never from the reassigned ones. Empty when the session contributed no id-bearing candidate — the caller attaches a map only when it is non-empty, so a ref never carries an empty `idMap`.
 */
export function buildFanoutIdMap(candidates: readonly CandidateFinding[], oldIds: ReadonlyMap<CandidateFinding, string>): Array<{ from: string; to: string }> {
  return candidates
    .filter((candidate) => oldIds.has(candidate))
    .map((candidate) => ({ from: oldIds.get(candidate)!, to: candidate.displayId! }));
}

/** Every candidate a settled reviewer session contributed — a failed session's recovered candidates included (dogfood F-138): a session that failed after recording findings still owns them for the merge, the id reassignment and the id maps. */
export function fanoutSessionCandidates(outcome: FanoutOutcome<ReviewerRoundResult>): CandidateFinding[] {
  return "ok" in outcome
    ? outcome.ok.candidates
    : outcome.err instanceof ReviewerRoundError ? outcome.err.candidates : [];
}

/** One fan-out session as the id-map bookkeeping sees it: the transcript ref whose map gets rewritten, and every candidate the session contributed. */
export interface FanoutIdMapSession {
  /** Absent when the session published no transcript ref; such a session's candidates still take part through `allCandidates`. */
  ref?: Pick<RunSessionRef, "idMap">;
  candidates: readonly CandidateFinding[];
}

/**
 * Rewrite every session's id map so a collapsed candidate points at the finding that survived it — transitively (F-137, F-139, F-147).
 *
 * The cross-angle dedup collapses near-duplicates across category labels between parallel sessions (F-132, the more severe occurrence surviving, F-135). A collapsed candidate keeps its transcript traceability: its session's map entry points at the survivor (F-137). The chain is followed transitively because it can pass through a representative that a later, more severe swap displaced in turn (dogfood F-139 — the dedup's `of` stays one-hop, whatever chain remains resolves here), and a cycle ends on the candidate it revisits instead of looping.
 *
 * Both exits of the round share this fold. The success path folds against the round's dedup; the failure path folds against the same collapse recovery will apply, because recovery persists only the collapsed fresh set and an unfolded map would leave the failed run's refs pointing at ids that are never persisted (dogfood F-147). Only entries whose owner collapsed are touched; an entry's owner is found by the runtime id it was built from, since the reassigned `to` side is exactly what moves.
 */
export function foldFanoutIdMaps(
  sessions: ReadonlyArray<FanoutIdMapSession>,
  duplicates: DedupResult["duplicates"],
  allCandidates: readonly CandidateFinding[],
  oldIds: ReadonlyMap<CandidateFinding, string>,
): void {
  const survivorId = new Map<CandidateFinding, string>(duplicates.map(({ candidate, of }) => [candidate, of.displayId!]));
  const byDisplayId = new Map<string, CandidateFinding>(allCandidates.map((candidate) => [candidate.displayId!, candidate]));
  const resolveSurvivor = (dropped: CandidateFinding): string => {
    let current = dropped;
    const visited = new Set<CandidateFinding>();
    while (survivorId.has(current) && !visited.has(current)) {
      visited.add(current);
      current = byDisplayId.get(survivorId.get(current)!) ?? current;
    }
    return current.displayId!;
  };
  for (const { ref, candidates } of sessions) {
    if (!ref?.idMap) continue;
    for (const entry of ref.idMap) {
      const owner = candidates.find((candidate) => oldIds.get(candidate) === entry.from);
      if (owner !== undefined && survivorId.has(owner)) entry.to = resolveSurvivor(owner);
    }
  }
}

/** How a failed fan-out round names itself in its merged error: one label per kind of fan-out, so a reader can tell which parallel sessions failed. */
export const ANGLE_FANOUT_FAILURE_LABEL = "angle fan-out failures";
export const SLICE_FANOUT_FAILURE_LABEL = "slice fan-out failures";

export interface MergeFanoutFailuresOptions {
  /** The label of the merged failure's message; the angle fan-out's when absent. */
  label?: string;
  /**
   * The caller already charged every failed session's usage and replayed what the ledger keeps of its evidence — the slice fan-out settles each attempt the moment it fails (`settleFailedFanoutSession`). The merged error then carries neither usage nor evidence and is marked `settled`, so the run-failure path neither charges nor replays on top, and no delivered diff of a failed slice is replayed.
   */
  settled?: boolean;
}

/**
 * Merge the failed sessions of a fan-out into the single `ReviewerRoundError` the round fails with. An empty `failed` list is a caller bug and throws: there is no failure to describe, and an error naming no id would fail the run for an unrelated, misleading reason.
 *
 * Single-session failure semantics: one error carries every session's recovered candidates (`recovered`, the caller's cross-angle dedup of the merged batch) plus the failed sessions' evidence for the catch-block replay. `usage` carries ONLY the failed sessions' measured usage — the completed sessions were already charged by the caller, and the catch block charges the error's usage exactly once (F-128, F-133) — so an unmeasured failure contributes nothing, and a fan-out with no measured failure yields no usage at all rather than a zeroed record. A lone failure keeps its own cause untouched; several are wrapped in an Error naming every failed id, not just the first (F-131), under `options.label`. `crossAngle` marks the candidates as merged across parallel sessions, so recovery dedups with the same relaxation the success path used (dogfood F-140); the name is the angle fan-out's and means "merged across parallel sessions" for every fan-out. With `options.settled` the error carries no usage and no evidence at all (see `MergeFanoutFailuresOptions`).
 */
export function mergeFanoutFailures(failed: ReadonlyArray<FanoutFailure>, recovered: readonly CandidateFinding[], options: MergeFanoutFailuresOptions = {}): ReviewerRoundError {
  if (failed.length === 0) throw new Error("mergeFanoutFailures: no failed session to merge");
  const evidence = {
    hunks: failed.flatMap(({ err }) => (err instanceof ReviewerRoundError ? err.coverageEvidence?.hunks ?? [] : [])),
    reads: failed.flatMap(({ err }) => (err instanceof ReviewerRoundError ? err.coverageEvidence?.reads ?? [] : [])),
  };
  const failedUsage = failed
    .map(({ err }) => (err instanceof ReviewerRoundError ? err.usage : undefined))
    .filter((usage): usage is SessionUsage => usage !== undefined);
  const mergedUsage = failedUsage.length === 0 ? undefined : failedUsage.reduce((sum, usage) => ({
    inputTokens: sum.inputTokens + usage.inputTokens,
    outputTokens: sum.outputTokens + usage.outputTokens,
    cacheReadTokens: (sum.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0),
    cacheWriteTokens: (sum.cacheWriteTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
    totalTokens: sum.totalTokens + usage.totalTokens,
    cost: sum.cost + usage.cost,
    durationMs: sum.durationMs + usage.durationMs,
    toolCalls: (sum.toolCalls ?? 0) + (usage.toolCalls ?? 0),
    repeatedToolCalls: (sum.repeatedToolCalls ?? 0) + (usage.repeatedToolCalls ?? 0),
  }));
  const cause = failed.length === 1
    ? failed[0]!.err
    : new Error(`${options.label ?? ANGLE_FANOUT_FAILURE_LABEL}: ${failed.map(({ id, err }) => `[${id}] ${err instanceof Error ? err.message : String(err)}`).join("; ")}`);
  return new ReviewerRoundError(
    cause,
    [...recovered],
    options.settled ? undefined : mergedUsage,
    options.settled ? undefined : evidence,
    { crossAngle: true, ...(options.settled ? { settled: true } : {}) },
  );
}
