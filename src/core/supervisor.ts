import { buildChangeSet, changedFileSummary, type ChangeSet } from "../changes/change-set.js";
import { applyChangeFilter, includeScopeKey, scopeSetKey } from "../changes/filter.js";
import { getHeadCommit } from "../changes/git.js";
import { buildRepoSnapshot } from "../changes/snapshot.js";
import type { CodeMapProvider } from "../codemap/types.js";
import { deduplicateCandidates } from "../findings/dedup.js";
import { claimSimilarity } from "../findings/identity.js";
import { SEVERITY_ORDER, type MemoryMatch, type UncertaintyReason, type VerifierResult } from "../findings/types.js";
import type { Memory } from "../memory/index.js";
import { buildMemoryPack, matchIssueHistory } from "../memory/retrieval.js";
import { runTranscriptDir, transcriptsEnabled } from "../agents/transcripts.js";
import type { AgentSessionFactory, SessionUsage } from "../agents/types.js";
import { ReviewerRoundError, runReviewerRound, type ReviewerRoundResult } from "../agents/reviewer.js";
import { resolveAngleIds, coveragePassLines, sliceLines, structureLines, type AngleDef, type CoveragePassContext, type SliceContext, type SliceRun } from "../agents/prompts.js";
import { runVerifier } from "../agents/verifier.js";
import { loadBuiltInPacks, resolveLanguagePacks, type ActivePack } from "../plugins/index.js";
import { applyProjectRules, loadProjectRules, type ProjectRulesSummary } from "../rules/project-rules.js";
import type { ToolContext } from "../tools/context.js";
import { planAuditUnits, PLANNER_VERSION, type ReviewWorkUnit } from "./audit-planner.js";
import { Budget, type BudgetCeilingKind } from "./budget.js";
import { CoverageLedger, type CoverageSummary } from "./coverage.js";
import { calculateInformationGain, shouldStop } from "./convergence.js";
import { expandFrontier } from "./frontier.js";
import { applyVerdict, computeRunVerdict, createReviewState, reportedCount, restoreReviewState, type RoundInfo, type RunVerdict } from "./review-state.js";
import { ChangeCoverage, COVERAGE_PASS_MAX_CHARS, COVERAGE_PASS_MAX_HUNKS, hunkChars, type CoveragePassChunk, type CoveragePassHunk } from "./change-coverage.js";
import { buildChangeStructure, type ChangeStructure, type StructureContext } from "./change-structure.js";
import { isLargeChange, MAX_SLICES, planSlices, sliceFilesOf, SLICE_FANOUT_CONCURRENCY, SLICE_INLINE_MAX_CHARS, type Slice, type SliceFailure, type SlicePlan } from "./change-slices.js";
import { ANGLE_FANOUT_FAILURE_LABEL, buildFanoutIdMap, SLICE_FANOUT_FAILURE_LABEL, fanoutSessionCandidates, foldFanoutIdMaps, mergeFanoutFailures, reassignFanoutDisplayIds, runFanoutRound, settleFailedFanoutSession, settleFanoutSession, type FanoutFailure, type FanoutIdMapSession, type FanoutOutcome, type FanoutSuccess } from "./fanout.js";
import { userBackgroundRecord, type UserBackground } from "./user-background.js";
import type { VerifiedFinding } from "../findings/types.js";
import type { FindingRow } from "../memory/finding-store.js";
import type { CandidateFinding } from "../findings/types.js";
import {
  createRunEventSink,
  writeRunManifest,
  type RunCounts,
  type RunEventSink,
  type RunFindingSummary,
  type RunSessionRef,
} from "../observability/run-events.js";
import { captureRunIdentity, isAuditLoopState, isFindLoopState, RUN_CHECKPOINT_SCHEMA_VERSION, type AuditLoopState, type FindLoopState, type PendingRef, type ReviewStateSnapshot, type RunCheckpoint, type RunLimits, type RunResumeRecord, type StoredCandidate, type StoredVerified } from "./run-checkpoint.js";
import { compareResumeIdentity, formatTokens, RESUME_HEARTBEAT_STALE_MS, resolveResume, ResumeRefusedError, wouldStopMessage, type ResumePlan } from "./resume.js";
import type { AuditRunTarget, AuditUnitRow } from "../memory/audit-store.js";
import path from "node:path";

export interface FindOptions {
  base?: string;
  head?: string;
  maxRounds?: number;
  /**
   * Explicit whole-run token ceiling (`--max-tokens`), measured on total
   * tokens. Find has no default token ceiling (ADR 0006, amended
   * 2026-12-07): `null` ("unlimited") is accepted and equivalent to unset —
   * rounds, the findings cap and the wall clock bound the run instead.
   */
  maxTokens?: number | null;
  maxWallClockMs?: number;
  model?: string;
  maxVerificationsPerRound?: number;
  /**
   * Confirmed and uncertain reports count; rejected and pending candidates do
   * not. `null` (#57) removes the ceiling entirely — every candidate the
   * evidence supports is reported; rounds/token budgets still bound the run.
   */
  maxFindings?: number | null;
  /** Parallel verifier sessions during each verification drain (1–8, default 1). */
  verifyConcurrency?: number;
  /**
   * Confirmed findings below this 0–1 verifier confidence are bucketed into
   * `lowConfidenceFindings` (0 = off). Bucketing only: they stay reported
   * and still count toward maxFindings.
   */
  minConfidence?: number;
  /**
   * Specialized finder angles (ADR 0003, default off): round 1 fans out
   * one reviewer session per angle (capped at 4, budget-guarded) instead of
   * one general session. Later rounds stay single general-session.
   */
  angles?: string[];
  /**
   * ADR 0027: slice fan-out of a large change. `auto` (the default) splits
   * round 1 into one reviewer session per slice of the diff when the reviewed
   * change is large, and leaves everything as it was otherwise; `off` never
   * fans out. Audit mode has no change to slice and ignores it.
   */
  slices?: "auto" | "off";
  /**
   * Separate verifier model (ADR 0003): `<provider>/<model>` or a fuzzy id
   * (see `pir models`). Reviewer sessions keep `model`; verifier sessions
   * resolve this one through the standard model-resolution path (an
   * unresolvable id is a hard session error, never a silent fallback).
   * Defaults to `model` when unset.
   */
  verifierModel?: string;
  /** Language-pack activation: auto-detect at head (default), manual list, or off. */
  pluginMode?: "auto" | "manual" | "off";
  /** Pack names for pluginMode "manual". */
  manualPlugins?: string[];
  /**
   * ADR 0010 Part I: explicit `--rule` layer. The repo and global layers are
   * discovered from the repository root and the client config dir.
   */
  ruleFile?: string;
  /**
   * ADR 0016 Part I: the user's stated background for this change, already
   * sanitised and capped by `resolveUserBackground`. Absent by default — the
   * reviewer prompt is then byte-identical to the pre-background one. Reviewer-only:
   * verifier and audit sessions never see it.
   */
  background?: UserBackground;
  /**
   * ADR 0029 Part I: continue a stopped or interrupted change review instead
   * of starting one. `selector` is the run's id, or `latest` for the
   * project's most recent resumable change review. The run keeps its id, its
   * range, its model and its limits — a flag that names another input is a
   * usage error — and the rounds and tokens already spent count against
   * `maxRounds` and `maxTokens`. `force` continues a run whose heartbeat
   * still looks live: only for a process the caller knows is gone.
   */
  resume?: { selector: string; force?: boolean };
}

export interface FindEvent {
  type: "round-start" | "round-end" | "verify" | "info" | "done";
  round?: number;
  message: string;
}

export interface FindDeps {
  repoRoot: string;
  memory: Memory;
  codeMap: CodeMapProvider;
  factory: AgentSessionFactory;
  options?: FindOptions;
  onProgress?: (event: FindEvent) => void;
}

export interface FindOutcome {
  base: string;
  head: string;
  changeSet: ChangeSet;
  rounds: RoundInfo[];
  findings: FindingRow[];
  pendingFindings: FindingRow[];
  pendingCandidates: number;
  incomplete: boolean;
  /** ADR 0006 (default budget): the ceiling that ended the run, when a budget stop did (null otherwise). */
  budgetStop: { kind: BudgetCeilingKind; reason: string } | null;
  verificationErrors: number;
  uncertaintyReasons: Partial<Record<UncertaintyReason, number>>;
  stoppedBecause: string;
  estimatedTokens: number;
  usage?: SessionUsage;
  usageComplete: boolean;
  durationMs: number;
  memoryPackTokens: number;
  runId: string;
  maxFindings: number | null;
  /** Effective threshold (0 when off) alongside `lowConfidenceFindings`. */
  minConfidence: number;
  /** Confirmed findings with confidence < minConfidence (bucketing only — they stay in `findings`). */
  lowConfidenceFindings: FindingRow[];
  runVerdict: RunVerdict;
  /** Language packs whose guidance was injected into reviewer/verifier prompts. */
  plugins: ActivePack[];
  transcriptDir?: string;
  /**
   * ADR 0027: the slices of the fan-out whose review did not complete — both
   * of a slice's sessions failed, its spec threw before a session was
   * recorded, or its retry was not started under an exhausted budget. Empty
   * when the change did not fan out or every slice completed; a non-empty
   * list makes the run `incomplete`. Each entry says how many of its hunks no
   * session received by the end (`unreadHunks`): a coverage pass delivers
   * them when the run's ceilings let one run, and nothing does otherwise.
   */
  sliceFailures: SliceFailure[];
  /**
   * ADR 0029 Part I: a resume would be accepted for this run — it stopped
   * incomplete with work a resume can pick up: discovery still open
   * (`needsReview`), candidates queued, or diff no session has read whose
   * coverage pass a ceiling refused. Work left is one thing and a resume that
   * stops at once another: a run at its round cap with discovery open is
   * resumable, and a bare resume of it is refused until the rounds are raised.
   * A run whose reviewer signaled completion with an empty queue and the diff
   * read has nothing, however it stopped and whatever it is incomplete for.
   */
  resumable: boolean;
  /** ADR 0029 Part I: this invocation continued an earlier segment of the run (`--resume`); false for a run that started here. */
  resumed: boolean;
  /** The stop policy the run ran under, every segment together — what a resume inherits and the next raise starts from. */
  limits: RunLimits;
}

const DEFAULT_MAX_ROUNDS = 2;
const DEFAULT_MAX_VERIFICATIONS = 8;
const DEFAULT_MAX_FINDINGS = 10;
/** Audit: discovery attempts per work unit before it settles as reviewed/blocked. */
export const DEFAULT_MAX_UNIT_ATTEMPTS = 2;
const DEFAULT_VERIFY_CONCURRENCY = 1;
/** Hard ceiling on parallel verifier sessions during one verification drain. */
export const MAX_VERIFY_CONCURRENCY = 8;

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

function verifyConcurrencyOption(value: number | undefined, name: string): number {
  if (value === undefined) return DEFAULT_VERIFY_CONCURRENCY;
  const concurrency = positiveInteger(value, name);
  if (concurrency > MAX_VERIFY_CONCURRENCY) {
    throw new Error(`${name} must be between 1 and ${MAX_VERIFY_CONCURRENCY}`);
  }
  return concurrency;
}

/** Angle fan-out: cap on concurrent finder angle sessions — the plan's 4-way parallelism (a scheduling cap, not a selection cap: every budgeted angle runs, at most 4 at a time). */
const MAX_FANOUT_CONCURRENCY = 4;
/** angle fan-out budget guard: per-angle token/time allowance before the fan-out shrinks. */
const ANGLE_TOKEN_ALLOWANCE = 150_000;
const ANGLE_WALL_CLOCK_ALLOWANCE_MS = 15 * 60_000;

/** Keep only as many angles as the remaining budget can still pay for (trailing angles drop first, floor 1). */
function angleFanoutCount(requested: number, budget: Budget, limits: { maxTokens?: number | null; maxWallClockMs?: number }): number {
  let k = requested;
  // null is the explicit "unlimited" opt-out: no ceiling to shrink against.
  const tokensLeft = limits.maxTokens == null ? Number.POSITIVE_INFINITY : limits.maxTokens - budget.tokenEstimate;
  const timeLeft = limits.maxWallClockMs === undefined ? Number.POSITIVE_INFINITY : limits.maxWallClockMs - budget.elapsedMs;
  while (k > 1 && (tokensLeft < k * ANGLE_TOKEN_ALLOWANCE || timeLeft < k * ANGLE_WALL_CLOCK_ALLOWANCE_MS)) k -= 1;
  return k;
}

const DEFAULT_MIN_CONFIDENCE = 0;

function minConfidenceOption(value: number | undefined, name: string): number {
  if (value === undefined) return DEFAULT_MIN_CONFIDENCE;
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${name} must be between 0 and 1`);
  }
  return value;
}

/**
 * The `--min-confidence` reporting split (Q4): confirmed findings below the
 * threshold. Bucketing only — the rows stay in `findings`/`state.verified`
 * reported as today, still count toward maxFindings, and keep driving the
 * exit-code contract; this is a presentation view over the same set.
 * Uncertain findings are never bucketed (they are already flagged), and
 * rows without a recorded confidence stay in the main section.
 */
function lowConfidenceRows(rows: readonly FindingRow[], threshold: number): FindingRow[] {
  if (threshold <= 0) return [];
  return rows.filter((row) => row.status === "confirmed" && row.confidence !== null && row.confidence < threshold);
}

// ---------------------------------------------------------------------------
// Observability helpers: counters and finding summaries shared by the run-end
// events and run.json manifests emitted at every terminal path.
// ---------------------------------------------------------------------------

type ReviewState = ReturnType<typeof createReviewState>;

function runCounts(state: ReviewState): RunCounts {
  return {
    rounds: state.round,
    candidates: state.known.length,
    confirmed: state.verified.filter((f) => f.status === "confirmed").length,
    rejected: state.verified.filter((f) => f.status === "rejected").length,
    uncertain: state.verified.filter((f) => f.status === "uncertain").length,
    pending: state.pending.length,
  };
}

type FindingSummarySource = { displayId?: string | null; title: string; severity: string; status?: string };

function summarizeFindings(rows: readonly FindingSummarySource[]): RunFindingSummary[] {
  return rows.map((row) => ({
    displayId: row.displayId ?? null,
    title: row.title,
    severity: row.severity,
    status: row.status ?? "candidate",
  }));
}

/** Attach project-scoped finding ids to each transcript's runtime ids. */
function mapSessionFindingIds(
  refs: RunSessionRef[],
  rows: Array<{ round: number; fingerprint: string; displayId: string }>,
  findings: Array<{ round: number; identity: { fingerprint: string }; displayId?: string }>,
  runtimeIds: Map<string, string> = new Map(),
): void {
  const byIdentity = new Map(rows.map((row) => [`${row.round}:${row.fingerprint}`, row.displayId]));
  const byRuntime = new Map(findings
    .filter((finding) => finding.displayId)
    .map((finding) => [finding.displayId!, byIdentity.get(`${finding.round}:${finding.identity.fingerprint}`)]));
  const byIdentityOnly = new Map(findings
    .filter((finding) => finding.identity)
    .map((finding) => [`${finding.round}:${finding.identity.fingerprint}`, byIdentity.get(`${finding.round}:${finding.identity.fingerprint}`)]));
  for (const ref of refs) {
    const sourceIds = ref.sessionKind === "verifier"
      ? (ref.displayId ? [ref.displayId] : [])
      // A parallel session — an angle's or a slice's — shares its round with siblings that collide on F-<round><seq>, so only its own id map says which candidates are its own.
      : ref.angle !== undefined || ref.slice !== undefined
        ? (ref.idMap?.map((entry) => entry.to) ?? [])
        : findings
        .filter((finding) => finding.round === ref.round)
        .map((finding) => finding.displayId)
        .filter((id): id is string => id !== undefined);
    // Audit candidates are checkpointed immediately after discovery, so their
    // sourceIds are durable ids. byRuntime is therefore an identity map; rewrite
    // its from-side to the collector id captured before persistence.
    const mapped = [...new Set(sourceIds)]
      .flatMap((from) => findings
        .filter((finding) => finding.displayId === from)
        .map((finding) => {
          const to = byRuntime.get(from) ?? byIdentityOnly.get(`${finding.round}:${finding.identity.fingerprint}`);
          return { from: runtimeIds.get(from) ?? from, to };
        }))
      .filter((entry): entry is { from: string; to: string } => entry.to !== undefined);
    if (mapped.length > 0) ref.findingIdMap = mapped;
  }
}

// ---------------------------------------------------------------------------
// Shared verification drain — the single verification orchestration used by
// both the change loop and the audit loop.
// ---------------------------------------------------------------------------

interface VerificationCounters {
  confirmed: number;
  rejected: number;
  uncertain: number;
  suppressed: number;
  verified: number;
  feedbackVerdicts: VerifierResult[];
}

interface DrainDeps {
  factory: AgentSessionFactory;
  ctx: ToolContext;
  memory: Memory;
  model?: string;
  /** Verifier model override seam (Q5 groundwork): defaults to `model`. */
  verifierModel?: string;
  /** Parallel verifier sessions during the drain (1–MAX_VERIFY_CONCURRENCY, default 1). */
  verifyConcurrency?: number;
  verifierGuidance?: string;
  transcriptDir?: string;
  onProgress?: (event: FindEvent) => void;
  round: number;
  /** Audit mode: current-state verification (no change attribution). */
  audit?: boolean;
  /** Observability: live event sink and transcript index for verifier sessions. */
  sink: RunEventSink;
  sessionFiles: RunSessionRef[];
}

/** Everything one candidate's verification produces. No shared state is touched. */
interface VerifyOneOutcome {
  candidate: CandidateFinding;
  verdict: VerifierResult;
  memoryMatches: MemoryMatch[];
  transcriptRef?: RunSessionRef;
}

async function verifyOne(deps: DrainDeps, candidate: CandidateFinding): Promise<VerifyOneOutcome> {
  deps.onProgress?.({ type: "verify", round: deps.round, message: `verifying ${candidate.displayId}: ${candidate.title}` });
  const matches = matchIssueHistory(deps.memory, {
    fingerprint: candidate.identity.fingerprint, featureKey: candidate.identity.featureKey || undefined,
    entityKey: candidate.identity.entityKey || undefined, normalizedClaim: candidate.identity.normalizedClaim,
    category: candidate.category, anchorPaths: [...new Set(candidate.anchors.map((a) => a.path))],
  });
  const memoryMatches: MemoryMatch[] = matches.map((m) => ({
    memoryId: m.id, decision: m.decision, scope: m.scope, source: m.source, claim: m.claim,
    rationale: m.rationale, trigger: m.trigger, stale: m.stale,
  }));
  // Cross-entity dismissal signal (observational): computed once per
  // candidate before dispatch; background context for the verifier prompt,
  // never a suppression input.
  const similarDismissed = deps.memory.issues.similarDismissed({
    category: candidate.category,
    anchorPaths: [...new Set(candidate.anchors.map((a) => a.path))],
    normalizedClaim: candidate.identity.normalizedClaim,
  });
  const transcriptName = `verifier-r${deps.round}-${candidate.displayId ?? candidate.identity.fingerprint.slice(0, 8)}.json`;
  const model = deps.verifierModel ?? deps.model;
  const verdict = await runVerifier({
    factory: deps.factory, ctx: deps.ctx, candidate, priorDecisions: memoryMatches, similarDismissed, model,
    ...(deps.audit ? { audit: true } : {}),
    languageGuidance: deps.verifierGuidance,
    transcriptFile: deps.transcriptDir ? path.join(deps.transcriptDir, transcriptName) : undefined,
    onSessionEvent: deps.sink.session({
      sessionKind: "verifier", role: "finding verifier", model, round: deps.round,
      ...(deps.transcriptDir ? { transcriptFile: transcriptName } : {}),
      ...(candidate.displayId !== undefined ? { displayId: candidate.displayId } : {}),
    }),
  });
  return {
    candidate,
    verdict,
    memoryMatches,
    ...(deps.transcriptDir
      ? {
          transcriptRef: {
            file: transcriptName, transcriptFile: transcriptName, sessionKind: "verifier", round: deps.round,
            ...(candidate.displayId !== undefined ? { displayId: candidate.displayId } : {}),
          },
        }
      : {}),
  };
}

/**
 * Verify the pending queue with up to `verifyConcurrency` parallel verifier
 * sessions. Admissions come off `state.pending` by index and stay in the queue
 * until their verdict lands, so an interrupted drain leaves every unverified
 * candidate recoverable. Results land strictly in admission order — buffered
 * when an earlier candidate is still in flight — which keeps `state.verified`
 * order, feedback order, and (change mode) displayId assignment identical to
 * the serial drain. In-flight candidates reserve a maxFindings slot each, so
 * reported findings never overshoot the cap however verdicts land; a token or
 * wall-clock budget exhaustion stops new dispatches but in-flight results
 * still land.
 */
async function drainVerifications(
  deps: DrainDeps,
  state: ReturnType<typeof createReviewState>,
  budget: Budget,
  limits: { maxVerifications: number; maxFindings: number | null },
  errors: { verificationErrors: number; uncertaintyReasons: Partial<Record<UncertaintyReason, number>> },
): Promise<VerificationCounters> {
  const counters: VerificationCounters = { confirmed: 0, rejected: 0, uncertain: 0, suppressed: 0, verified: 0, feedbackVerdicts: [] };
  const concurrency = Math.min(Math.max(1, deps.verifyConcurrency ?? 1), MAX_VERIFY_CONCURRENCY);

  let admitted = 0;
  let inFlight = 0;
  let failure: { error: unknown } | undefined;

  const land = (outcome: VerifyOneOutcome): void => {
    if (outcome.transcriptRef) deps.sessionFiles.push(outcome.transcriptRef);
    budget.chargeSession(outcome.verdict.usage, "verifier", deps.verifierGuidance, outcome.verdict.rationale);
    const idx = state.pending.indexOf(outcome.candidate);
    if (idx !== -1) state.pending.splice(idx, 1);
    inFlight -= 1;
    counters.verified += 1;
    if (outcome.verdict.verdict === "uncertain") {
      const reason = outcome.verdict.uncertaintyReason ?? "missing-evidence";
      errors.uncertaintyReasons[reason] = (errors.uncertaintyReasons[reason] ?? 0) + 1;
      if (reason === "provider-error" || reason === "missing-verdict") errors.verificationErrors += 1;
    }
    const verified = applyVerdict(state, outcome.candidate, outcome.verdict, outcome.memoryMatches);
    if (verified.status === "confirmed") counters.confirmed += 1;
    else if (verified.status === "rejected") counters.rejected += 1;
    else if (verified.status === "uncertain") counters.uncertain += 1;
    else counters.suppressed += 1;
    // Historical decisions remain verifier-only, including their rationale.
    if (outcome.memoryMatches.length === 0 && outcome.verdict.codeFeedback) {
      const feedback = `${outcome.candidate.displayId}: ${outcome.verdict.codeFeedback.slice(0, 1000)}`;
      state.investigationFeedback = [...state.investigationFeedback, feedback].slice(-12);
      counters.feedbackVerdicts.push({ ...outcome.verdict, codeFeedback: feedback });
    }
  };

  // Completed verdicts wait here until every earlier-admitted candidate has
  // landed; a failure stops landing entirely, so the failed candidate and any
  // buffered in-flight results stay in the pending queue exactly as the
  // run-failure persistence path expects them.
  const completed = new Map<number, VerifyOneOutcome>();
  let nextToLand = 0;

  const tryLand = (): void => {
    while (completed.has(nextToLand)) {
      const outcome = completed.get(nextToLand)!;
      completed.delete(nextToLand);
      nextToLand += 1;
      land(outcome);
    }
  };

  const admit = (): { candidate: CandidateFinding; seq: number } | "wait" | null => {
    if (failure) return null;
    // The first `inFlight` pending entries are exactly the admitted candidates
    // still awaiting landing (landing removes in admission order), so the
    // first unadmitted candidate sits at index `inFlight`.
    if (state.pending.length <= inFlight) return null;
    if (admitted >= limits.maxVerifications) return null;
    if (limits.maxFindings !== null && reportedCount(state) >= limits.maxFindings) return null;
    // Only the hard ceilings (explicit --max-tokens, wall clock) refuse a
    // pending verification. The default role ceilings and their grace are
    // gone (ADR 0006 amendment, dogfood F-231), so every ceiling is hard and
    // this is the same set the loop head stops on; it stays the drain's
    // named gate.
    if (budget.hardExhausted()) return null;
    // No oversubscription: every in-flight candidate holds a findings slot.
    if (limits.maxFindings !== null && reportedCount(state) + inFlight >= limits.maxFindings) return "wait";
    const candidate = state.pending[inFlight]!;
    const seq = admitted;
    admitted += 1;
    inFlight += 1;
    return { candidate, seq };
  };

  const worker = async (): Promise<void> => {
    while (true) {
      const slot = admit();
      if (slot === null) return;
      if (slot === "wait") {
        // Reservation-stalled: a landing will free a slot; re-run the checks
        // after a short timer. The timer keeps the event loop alive while the
        // worker polls — a pure-promise wait could let the loop drain under a
        // slow runner and kill the whole process.
        await new Promise<void>((resolve) => { setTimeout(resolve, 1); });
        continue;
      }
      let outcome: VerifyOneOutcome;
      try {
        outcome = await verifyOne(deps, slot.candidate);
      } catch (error) {
        // Stop the drain: nothing further is admitted or landed, and the
        // failed candidate stays pending for the run-failure path to persist.
        failure ??= { error };
        return;
      }
      completed.set(slot.seq, outcome);
      tryLand();
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (failure) throw failure.error;
  return counters;
}

/**
 * A planned chunk's flat hunk list grouped by file in its own order, each file
 * labelled with its change status — the shape a coverage pass and a slice
 * session both receive as delivered hunks. The chunk is a prefix of the
 * ledger's file order, so a file's hunks are contiguous, but grouping by path
 * keeps that a property of the output rather than an assumption about the
 * input.
 *
 * `siblings` is given by a slice session that is one part of an oversized
 * diff (ADR 0004 Part I as amended): for a hunk it carries only in part, the
 * runs of slice sessions of the same round that delivered the lines it
 * starts after and that receive the lines it leaves. Absent, the notes name
 * a coverage pass — a pass's own delivery, or a slice whose leftover is the
 * passes'.
 */
function deliveredFiles(
  chunk: CoveragePassChunk,
  fileStatus: ReadonlyMap<string, string>,
  siblings: (hunk: CoveragePassHunk) => { startedBySlices?: SliceRun; continuedBySlices?: SliceRun; passAfter?: true } = () => ({}),
): CoveragePassContext["files"] {
  const files = new Map<string, { path: string; status: string; hunks: Array<CoveragePassContext["files"][number]["hunks"][number]> }>();
  for (const hunk of chunk.hunks) {
    const { path, hunkIndex, header, lines, remainingLines, offset, newStart, newLineCount } = hunk;
    let file = files.get(path);
    if (!file) {
      file = { path, status: fileStatus.get(path) ?? "modified", hunks: [] };
      files.set(path, file);
    }
    const { startedBySlices, continuedBySlices, passAfter } = siblings(hunk);
    file.hunks.push({
      hunkIndex, header, lines, remainingLines, offset, newStart, newLineCount,
      ...(offset > 0 && startedBySlices ? { startedBySlices } : {}),
      ...(remainingLines > 0 && continuedBySlices ? { continuedBySlices } : {}),
      ...(remainingLines > 0 && continuedBySlices && passAfter ? { passAfter: true as const } : {}),
      ...(hunk.deliveredAfter > 0 ? { deliveredAfter: hunk.deliveredAfter } : {}),
      ...(hunk.deliveredInParts ? { deliveredInParts: true as const } : {}),
    });
  }
  return [...files.values()];
}

/** ADR 0025: shape a planned coverage pass for the reviewer prompt. */
function coveragePassContext(chunk: CoveragePassChunk, index: number, fileStatus: ReadonlyMap<string, string>): CoveragePassContext {
  return { index, hunksDelivered: chunk.hunks.length, hunksTotal: chunk.hunksTotal, unreadBefore: chunk.unreadBefore, unreadAfter: chunk.unreadAfter, files: deliveredFiles(chunk, fileStatus) };
}

/** One parallel reviewer round, composed from its settled sessions into what the loop consumes. */
interface FanoutComposition {
  /** The round as the loop consumes it: every merged candidate, the labelled summaries and the focus union. */
  result: ReviewerRoundResult;
  /** The candidates not known before this round, collapsed across the parallel sessions. */
  fresh: CandidateFinding[];
  /** The labelled summaries the next round's prompt carries. */
  priorSummary: string;
}

/**
 * Compose a parallel reviewer round in the order its bookkeeping fixed (dogfood F-122…F-148). The angle fan-out (ADR 0003) and the slice fan-out (ADR 0027) both go through here, so neither can drift from it:
 *
 * 1. every merged candidate — the completed sessions' and the failed sessions' recovered ones — is reassigned a unique runtime displayId, before anything can throw or persist one (F-134);
 * 2. every session's transcript id map is built from the ids its candidates carried before (F-138);
 * 3. a round that fails throws here: the merged candidates are collapsed the way recovery will collapse them, the maps are folded onto that collapse (F-147), and one `ReviewerRoundError` leaves naming every failed unit (F-131);
 * 4. otherwise the candidates are collapsed across the parallel sessions (F-132, F-135), the maps are folded onto the survivors (F-137, F-139), and the round's result, its fresh candidates and its summaries are returned.
 *
 * The caller settles each session as it completes, mutates the run's state from what comes back, drains the verifications and decides what a failure means: the angle fan-out fails on any, the slice fan-out retries and records and fails only when every slice failed.
 */
function composeFanoutRound(input: {
  /** Every session that contributed candidates, with its transcript ref — a failed session's recovered candidates included. */
  sessions: ReadonlyArray<FanoutIdMapSession>;
  /** Every settled outcome whose candidates take part in the merge: completed sessions first, failed ones after — the order equal severities keep their ids in. */
  settled: ReadonlyArray<FanoutOutcome<ReviewerRoundResult>>;
  /** The failed units whose failure fails the round; the failed outcomes of `settled` when absent. */
  failures?: ReadonlyArray<FanoutFailure>;
  /** The round survives its failures, because the caller handled them: only their recovered candidates take part. */
  tolerateFailures: boolean;
  /** How a failed round names itself in its merged error. */
  failureLabel: string;
  /** The caller already charged the failed sessions and replayed what the ledger keeps, so the merged error carries neither. */
  failureSettled?: boolean;
  /** This round's strict dedup baseline: everything accumulated in earlier rounds. */
  known: CandidateFinding[];
  round: number;
  /** The prefix of a unit's `nextFocus` entries, such as `[slice 3] `; absent leaves them unlabelled. */
  focusPrefix?: (id: string) => string;
}): FanoutComposition {
  const oks = input.settled.filter((it): it is FanoutSuccess<ReviewerRoundResult> => "ok" in it);
  const errs = input.settled.filter((it): it is FanoutFailure => "err" in it);
  const allCandidates = [
    ...oks.flatMap(({ ok }) => ok.candidates),
    ...errs.flatMap(({ err }) => (err instanceof ReviewerRoundError ? err.candidates : [])),
  ];
  const oldIds = reassignFanoutDisplayIds(allCandidates, input.round);
  for (const { ref, candidates } of input.sessions) {
    const idMap = buildFanoutIdMap(candidates, oldIds);
    if (ref && idMap.length > 0) ref.idMap = idMap;
  }
  const failures = input.failures ?? errs;
  if (!input.tolerateFailures && failures.length > 0) {
    const failureDedup = deduplicateCandidates(allCandidates, input.known, { crossAngle: true });
    foldFanoutIdMaps(input.sessions, failureDedup.duplicates, allCandidates, oldIds);
    throw mergeFanoutFailures(failures, failureDedup.fresh, { label: input.failureLabel, ...(input.failureSettled ? { settled: true } : {}) });
  }
  const dedup = deduplicateCandidates(allCandidates, input.known, { crossAngle: true });
  foldFanoutIdMaps(input.sessions, dedup.duplicates, allCandidates, oldIds);
  return {
    result: {
      candidates: allCandidates,
      summary: oks.map(({ id, ok }) => `[${id}] ${ok.summary}`).join("\n"),
      nextFocus: [...new Set(oks.flatMap(({ id, ok }) => ok.nextFocus.map((focus) => `${input.focusPrefix?.(id) ?? ""}${focus}`)))].slice(0, 16),
      needsMoreRounds: oks.some(({ ok }) => ok.needsMoreRounds),
      assistantText: "",
      submitted: true,
      coverage: oks.flatMap(({ ok }) => ok.coverage ?? []),
      unresolvedQuestions: oks.flatMap(({ ok }) => ok.unresolvedQuestions ?? []),
      blockers: oks.flatMap(({ ok }) => ok.blockers ?? []),
    },
    fresh: dedup.fresh,
    priorSummary: oks
      .map(({ id, ok }) => [`[${id}] ${ok.summary}`,
        ...(ok.coverage ?? []).map((line) => `Covered: ${line}`),
        ...(ok.unresolvedQuestions ?? []).map((line) => `Unresolved: ${line}`),
        ...(ok.blockers ?? []).map((line) => `Blocked: ${line}`)].join("\n"))
      .join("\n").slice(0, 6000),
  };
}

/** One slice error message on one line and bounded: a provider error can carry the CLI's multi-line stderr. */
function sliceErrorText(error: unknown, max = 200): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim().slice(0, max);
}

/** Hunks of `paths` that no session has received so far — what became of a failed slice's diff is the ledger's to say (ADR 0027, dogfood F-241). */
function unreadHunksIn(coverage: Pick<ChangeCoverage, "unreadHunks">, paths: ReadonlySet<string>): number {
  return coverage.unreadHunks(Number.POSITIVE_INFINITY).filter((hunk) => paths.has(hunk.path)).length;
}

/** One slice of the fan-out with everything its sessions need, and the record of every session run for it. */
interface FanoutSlice {
  /**
   * The slice as its one session sees it: its position among the slices that
   * run, the files it owns, and what it delivers. A part of an oversized
   * diff is a slice of its own (ADR 0004 Part I as amended) — then `chars`
   * and `hunks` are this part's delivery, and `oversized` is the plan slice's.
   */
  slice: Slice;
  /** What its sessions receive: the files they own and the hunks delivered inline. */
  context: SliceContext;
  /** Raw diff characters the slice's prompt delivers. */
  deliveredChars: number;
  /** The rendered slice section: prompt content, charged to a session without measured usage (F-7/F-9). */
  section: string;
  /** Every session run for this slice, in attempt order — the first, then the retry when there was one. A slice not started under an exhausted budget has one entry and no ref; so has a slice whose turn threw before it recorded anything (dogfood F-243). */
  attempts: Array<{ ref?: RunSessionRef; outcome: FanoutOutcome<ReviewerRoundResult> }>;
}

/** The slice fan-out of a large change, prepared before any session exists. */
interface SliceFanout {
  plan: SlicePlan;
  /** One entry per session round 1 runs, in slice order — a part of an oversized diff among them. */
  slices: FanoutSlice[];
  /** The plan slices delivered in more than one part: the files each owns, and how many parts. */
  split: Array<{ files: string[]; parts: number }>;
  /** Every hunk of a diff delivered in more than one part: covered by delivery alone, whatever a session reads of them. */
  deliveryOnlyHunks: Array<{ path: string; hunkIndex: number }>;
}

/**
 * Prepare the slice fan-out of a large change (ADR 0027), or null when the change does not fan out: the option is off, or the reviewed diff is below the threshold.
 *
 * Every slice's delivery is planned here — before any session exists, so a slice's prompt carries the same hunks whatever the order the sessions run in: its own files' unread hunks, packed by the coverage ledger's own rules under the slice inline cap. What the cap leaves out stays unread for the coverage passes after the fan-out — unless the slice owns an oversized file (ADR 0004 Part I as amended). Then the remainder is packed again, each part a slice and a session of its own, for as long as the fan-out has a slice to spare under `MAX_SLICES`: a diff too large for one prompt is reviewed in round 1, by parallel sessions that each own a contiguous part of it, instead of serially by passes that own nothing. Every slice's first delivery is fixed before any part is planned, so no slice loses its session to another's parts, and spare slices go to the oversized slices in plan order.
 *
 * The parts are packed and recorded on a planning ledger of this function's own, never the run's: recording a part is how the next one resumes where it stopped, and the run's ledger must still say nothing was delivered until a session is replayed.
 */
function prepareSliceFanout(
  changeSet: ChangeSet,
  structure: StructureContext | null,
  mode: "auto" | "off" | undefined,
): SliceFanout | null {
  if (mode === "off") return null;
  const files = sliceFilesOf(changeSet.files);
  if (!isLargeChange({ files: files.length, chars: files.reduce((sum, file) => sum + file.chars, 0) })) return null;
  const plan = planSlices({ files, structure });
  const fileStatus = new Map(changeSet.files.map((file) => [file.path, file.status]));
  const planning = new ChangeCoverage(changeSet);
  const empty: CoveragePassChunk = { hunks: [], hunksTotal: 0, filesTotal: 0, unreadBefore: 0, unreadAfter: 0 };
  // No hunk bound of its own: a slice is bounded by its files, and the inline cap bounds what it delivers.
  const pack = (paths: ReadonlySet<string>): CoveragePassChunk =>
    planning.nextCoveragePass({ maxChars: SLICE_INLINE_MAX_CHARS, maxHunks: Number.POSITIVE_INFINITY, paths }) ?? empty;
  const deliver = (chunk: CoveragePassChunk): void => {
    for (const hunk of chunk.hunks) planning.recordHunk(hunk.path, hunk.hunkIndex, hunk.lines.length, hunk.offset);
  };
  const deliveries = plan.slices.map((slice) => {
    const paths = new Set(slice.files.map((file) => file.path));
    const chunk = pack(paths);
    deliver(chunk);
    return { slice, paths, chunks: [chunk] };
  });
  let spare = MAX_SLICES - plan.slices.length;
  for (const { slice, paths, chunks } of deliveries) {
    if (!slice.files.some((file) => file.oversized)) continue;
    while (spare > 0) {
      const chunk = pack(paths);
      if (chunk.hunks.length === 0) break;
      deliver(chunk);
      chunks.push(chunk);
      spare -= 1;
    }
  }
  // Slice positions are assigned over every part, so the slices of one delivery are consecutive.
  const count = deliveries.reduce((sum, { chunks }) => sum + chunks.length, 0);
  let index = 0;
  const slices: FanoutSlice[] = [];
  const split: SliceFanout["split"] = [];
  const deliveryOnlyHunks: SliceFanout["deliveryOnlyHunks"] = [];
  for (const { slice, paths, chunks } of deliveries) {
    const of = chunks.length;
    const deliveredWhole = chunks.reduce((sum, chunk) => sum + chunk.hunks.filter((hunk) => hunk.remainingLines === 0).length, 0);
    if (of > 1) {
      split.push({ files: slice.files.map((file) => file.path), parts: of });
      // Every hunk of the file, carried by a part or left for a pass alike: covered by delivery alone (dogfood F-259).
      for (const file of changeSet.files) {
        if (!paths.has(file.path)) continue;
        for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex++) deliveryOnlyHunks.push({ path: file.path, hunkIndex });
      }
    }
    // Which parts carry each hunk — keyed as the ledger keys a hunk — and what the last of them leaves of it. A hunk's parts are consecutive and in order, since the planning ledger resumes it where the last part stopped.
    const carriers = new Map<string, { positions: number[]; left: number }>();
    for (const [position, part] of chunks.entries()) {
      for (const hunk of part.hunks) {
        const key = `${hunk.path}\u0000${hunk.hunkIndex}`;
        const carrier = carriers.get(key);
        if (carrier) {
          carrier.positions.push(position);
          carrier.left = hunk.remainingLines;
        } else carriers.set(key, { positions: [position], left: hunk.remainingLines });
      }
    }
    for (const [position, chunk] of chunks.entries()) {
      index += 1;
      const context: SliceContext = {
        index,
        total: count,
        files: slice.files.map(({ path, status }) => ({ path, status })),
        // A hunk other parts carry too names the sessions that got its earlier lines and those that get the rest: its parts' runs, as slice positions.
        delivery: deliveredFiles(chunk, fileStatus, (hunk) => {
          const carried = carriers.get(`${hunk.path}\u0000${hunk.hunkIndex}`) ?? { positions: [position], left: hunk.remainingLines };
          const first = carried.positions[0]!;
          const last = carried.positions[carried.positions.length - 1]!;
          // The parts of one delivery are consecutive slices, this one at `position` among them.
          const base = index - position;
          return {
            ...(first < position ? { startedBySlices: { first: base + first, last: index - 1 } } : {}),
            ...(last > position ? { continuedBySlices: { first: index + 1, last: base + last } } : {}),
            // The last part stopped inside the hunk — the fan-out had no slice left — so a pass delivers what it left (dogfood F-260).
            ...(last > position && carried.left > 0 ? { passAfter: true as const } : {}),
          };
        }),
        // A hunk delivered only in part is still to come: a later pass continues it.
        hunksUndelivered: slice.hunks - deliveredWhole,
        ...(of > 1 ? { part: { number: position + 1, of } } : {}),
      };
      const deliveredChars = chunk.hunks.reduce((sum, hunk) => sum + hunkChars(hunk.header, hunk.lines), 0);
      slices.push({
        // A slice delivered whole is the plan's own slice, at its position among the sessions; a part reports what it delivers.
        slice: of > 1 ? { ...slice, index, chars: deliveredChars, hunks: chunk.hunks.length } : { ...slice, index },
        context,
        deliveredChars,
        section: sliceLines(context).join("\n\n"),
        attempts: [],
      });
    }
  }
  return { plan, slices, split, deliveryOnlyHunks };
}

// ---------------------------------------------------------------------------
// Resume (ADR 0029 Part I): what the change loop and a `--resume` share.
// ---------------------------------------------------------------------------

type FindCheckpoint = RunCheckpoint<FindLoopState>;

/**
 * The decision at the top of every iteration of the change loop — and the
 * one a resume makes before it starts anything. One function for both, so a
 * resumed run that cannot get past what stopped it is refused with the very
 * reason the loop itself would have given, and never starts a session to
 * learn it.
 */
type LoopTop =
  | { kind: "stop"; reason: string }
  | { kind: "coverage-pass"; coveragePasses: number; pass: CoveragePassContext; line: string }
  | { kind: "round" };

function loopTop(input: {
  state: ReviewState;
  budget: Budget;
  needsReview: boolean;
  maxFindings: number | null;
  changeCoverage: ChangeCoverage;
  coveragePasses: number;
  fileStatus: ReadonlyMap<string, string>;
}): LoopTop {
  const { state, budget, needsReview, maxFindings, changeCoverage, coveragePasses, fileStatus } = input;
  if (maxFindings !== null && reportedCount(state) >= maxFindings) {
    return { kind: "stop", reason: `max findings reached (${maxFindings})` };
  }
  // The exit reason keeps its same precedence and wording: reviewer completion
  // outranks every shouldStop condition and is decided without asking it.
  const completion = !needsReview && state.pending.length === 0;
  const verdict = completion ? null : shouldStop(state, budget);
  const reason = completion ? "reviewer signaled completion" : verdict?.stop ? verdict.reason! : null;
  if (reason === null) return { kind: "round" };
  // ADR 0025: a coverage pass is scheduled at every non-budget exit. It
  // bypasses only the round limit and the convergence stop — the two
  // reasons that mean "discovery has nothing more", not "the run must
  // stop". Budgets stay final: every remaining ceiling is hard (explicit
  // --max-tokens, wall clock; ADR 0006 amendment), so a stop is a stop —
  // nothing defers it to drain a backlog, because the drain refuses
  // admissions under the same ceilings and the queue could never shrink
  // — and it refuses a pass too. The findings cap (checked above) and a
  // non-empty verification queue end the loop exactly as before.
  const chunk = state.pending.length === 0 && budget.exhausted() === null
    ? changeCoverage.nextCoveragePass({ maxChars: COVERAGE_PASS_MAX_CHARS, maxHunks: COVERAGE_PASS_MAX_HUNKS })
    : null;
  if (!chunk) return { kind: "stop", reason };
  const pass = coveragePassContext(chunk, coveragePasses + 1, fileStatus);
  return {
    kind: "coverage-pass",
    coveragePasses: coveragePasses + 1,
    pass,
    line: `coverage pass ${coveragePasses + 1}: delivering ${chunk.hunks.length} unread diff hunk(s) across ${pass.files.length} file(s) (${chunk.unreadBefore} of ${chunk.hunksTotal} unread)`,
  };
}

/**
 * The options a resumed segment runs with: the caller's flags over the run's
 * own recorded ones. Everything a flag does not name is the run's — its
 * range and models from its identity, its limits from its stop policy with
 * the raises already merged (`resolveResume`), its packs and fan-out options
 * from what it started with. So a resumed run's values pass the same
 * validation a new run's flags do, and an absent flag is never the default.
 */
function resumedOptions(flags: FindOptions, plan: ResumePlan<FindCheckpoint>): FindOptions {
  const { identity, options } = plan.checkpoint;
  // The plan's limits, not the checkpoint's: these already carry what the flags raised.
  const limits = plan.limits;
  return {
    ...flags,
    base: identity.base ?? undefined,
    head: identity.head,
    model: plan.model,
    verifierModel: plan.verifierModel,
    maxRounds: limits.maxRounds ?? undefined,
    maxTokens: limits.maxTokens,
    maxFindings: limits.maxFindings,
    maxWallClockMs: limits.maxWallClockMs ?? undefined,
    maxVerificationsPerRound: limits.maxVerificationsPerRound,
    verifyConcurrency: limits.verifyConcurrency,
    minConfidence: limits.minConfidence,
    // Not part of the limits: a flag given here is the caller's to give, and the identity comparison below is what refuses one that names another input.
    angles: flags.angles ?? options.angles,
    slices: flags.slices ?? options.slices,
    pluginMode: flags.pluginMode ?? options.pluginMode,
    manualPlugins: flags.manualPlugins ?? options.manualPlugins,
  };
}

/**
 * Write a change review's findings at a terminal path, and give the rows
 * back in the state's order: the verified ones, then the pending ones. A run
 * that started here inserts every row. A resumed one already has the rows an
 * earlier segment wrote, and each stands as it is: a row that already carries
 * a verdict is returned untouched — what the user decided about it between
 * two segments is the user's, and this segment's is the same verdict — and a
 * candidate row whose candidate this segment verified becomes the verdict's
 * row in place, under the same display id. No finding of a resumed run is
 * ever written twice.
 */
function persistFindings(memory: Memory, runId: string, state: ReviewState): { persisted: FindingRow[]; pendingFindings: FindingRow[] } {
  const rowOf = (rowId: string | undefined): FindingRow | null => (rowId === undefined ? null : memory.findings.get(rowId));
  const persisted = state.verified.map((finding): FindingRow => {
    const existing = rowOf(finding.rowId);
    if (existing && existing.status !== "candidate") return existing;
    return existing ? memory.findings.updateVerified(existing.id, finding) ?? existing : memory.findings.insert(finding, runId);
  });
  const pendingFindings = state.pending.map(
    (candidate): FindingRow => rowOf(candidate.rowId) ?? memory.findings.insert({ ...candidate, status: "candidate", memoryMatches: [] }, runId),
  );
  return { persisted, pendingFindings };
}

/** The stop policy as a progress line lists it; a wall clock is named only where one is set. */
function describeLimits(limits: RunLimits): string {
  const ceiling = (value: number | null): string => (value === null ? "unlimited" : String(value));
  return [
    `max rounds ${ceiling(limits.maxRounds)}`,
    `max tokens ${ceiling(limits.maxTokens)}`,
    `max findings ${ceiling(limits.maxFindings)}`,
    ...(limits.maxWallClockMs === null ? [] : [`wall clock ${Math.round(limits.maxWallClockMs / 1000)}s`]),
  ].join(", ");
}

// ---------------------------------------------------------------------------
// Resume (ADR 0029 Part II): what the audit loop and an `audit --resume` share.
// ---------------------------------------------------------------------------

type AuditCheckpoint = RunCheckpoint<AuditLoopState>;

/**
 * The options a resumed audit runs with: the caller's flags over the run's
 * own recorded ones. The scope is not here — it comes from the recorded
 * target, which the caller checks a given scope against — and neither is the
 * plan; the limits are the run's with the raises already merged
 * (`resolveResume`), as for a change review.
 */
function resumedAuditOptions(flags: AuditOptions, plan: ResumePlan<AuditCheckpoint>): AuditOptions {
  const { identity, options } = plan.checkpoint;
  const limits = plan.limits;
  return {
    ...flags,
    head: identity.head,
    model: plan.model,
    verifierModel: plan.verifierModel,
    maxTokens: limits.maxTokens,
    maxFindings: limits.maxFindings,
    maxVerificationsPerRound: limits.maxVerificationsPerRound,
    verifyConcurrency: limits.verifyConcurrency,
    minConfidence: limits.minConfidence,
    // Inherited as a length and measured afresh by the new process, as a change review's is (dogfood F-350).
    maxWallClockMs: limits.maxWallClockMs ?? undefined,
    pluginMode: flags.pluginMode ?? options.pluginMode,
    manualPlugins: flags.manualPlugins ?? options.manualPlugins,
  };
}

/** The audit target a run recorded when it began (`audit.beginRun`); a resume cannot rebuild the snapshot without it. */
function auditTargetOf(run: { id: string; target: string | null }): AuditRunTarget {
  let parsed: unknown = null;
  try { parsed = run.target === null ? null : JSON.parse(run.target); } catch { parsed = null; }
  const target = parsed as Partial<AuditRunTarget> | null;
  const scope = target?.scope as { includePaths?: unknown; skipGlobs?: unknown } | undefined;
  if (
    !target || typeof target !== "object"
    || typeof target.commit !== "string" || typeof target.treeId !== "string"
    || typeof target.scopeVersion !== "number" || typeof target.plannerVersion !== "number"
    || !scope || !Array.isArray(scope.includePaths) || !Array.isArray(scope.skipGlobs)
  ) {
    throw new ResumeRefusedError(`run ${run.id} has no audit target recorded, so the snapshot it audited cannot be rebuilt — start a new audit`);
  }
  return target as AuditRunTarget;
}

function describeScope(scope: { includePaths: readonly string[]; skipGlobs: readonly string[] }): string {
  const parts: string[] = [];
  if (scope.includePaths.length > 0) parts.push(`--path ${scope.includePaths.join(", ")}`);
  if (scope.skipGlobs.length > 0) parts.push(`--skip ${scope.skipGlobs.join(", ")}`);
  return parts.length > 0 ? parts.join(" ") : "the whole snapshot";
}

/** The reasons the audit loop stops at the top of an iteration — the findings cap, then the budget. Shared by the loop and a resume's preflight. */
function auditLoopStop(state: ReviewState, budget: Budget, maxFindings: number | null): string | null {
  if (maxFindings !== null && reportedCount(state) >= maxFindings) return `max findings reached (${maxFindings})`;
  return budget.exhausted();
}

/**
 * Whether an audit that stopped still has work a resume can pick up: a
 * queued candidate to verify, or a unit the resume would schedule — never
 * touched, interrupted mid-session, or failed with attempts left under the
 * cap. A run whose units are all reviewed, blocked, or failed past the cap
 * has nothing to continue, however incomplete its coverage summary is. An
 * attempt spent is spent across segments: a unit interrupted on its last
 * one has none left, and is no work to pick up (dogfood F-376).
 */
function auditHasResumableWork(pending: number, units: ReadonlyArray<{ unitId: string; state: string }>, attempts: ReadonlyMap<string, number>, maxAttempts: number): boolean {
  if (pending > 0) return true;
  return units.some((unit) =>
    (unit.state === "pending" || unit.state === "in-progress" || unit.state === "failed") && (attempts.get(unit.unitId) ?? 0) < maxAttempts);
}

/**
 * The work units a resumed audit still has to run (the ADR 0016 Part II state
 * table): `reviewed` and `blocked` units are left as they are; a `failed`
 * unit runs again only while its attempts are under the cap; `pending` and
 * `in-progress` units are scheduled, in plan order, under the same cap — one
 * interrupted on its last attempt has none left (dogfood F-376). A unit
 * with no row was never touched and is pending.
 */
function resumedAuditQueue(units: readonly ReviewWorkUnit[], persisted: readonly AuditUnitRow[], maxAttempts: number): ReviewWorkUnit[] {
  const byId = new Map(persisted.map((row) => [row.unitId, row]));
  return units.filter((unit) => {
    const row = byId.get(unit.id);
    if (!row) return true;
    if (row.state === "pending" || row.state === "in-progress") return row.attempts < maxAttempts;
    if (row.state === "failed") return row.attempts < maxAttempts;
    return false;
  });
}

/**
 * The review state a resumed audit continues, rebuilt from the run's finding
 * rows: every row is a candidate for the dedup baseline, the rows still
 * `candidate` are the pending queue, and the rows that carry a verdict are
 * the verified list. The queue holds the same objects as `known`, so the
 * drain's identity lookup lands as it does mid-run; the round and its history
 * come from the checkpoint, and the convergence counter starts over. The
 * rows are in the order the run wrote them, which is discovery's: the queue
 * is ordered as every discovery path orders it, most severe first (dogfood
 * F-373).
 */
function restoredAuditState(head: string, snapshot: ReviewStateSnapshot, rows: readonly FindingRow[], memory: Memory): ReviewState {
  const known: StoredCandidate[] = [];
  const pending: PendingRef[] = [];
  const verified: StoredVerified[] = [];
  for (const row of rows) {
    known.push(memory.findings.toCandidate(row));
    if (row.status === "candidate") pending.push({ index: known.length - 1, rowId: row.id });
    else verified.push({ ...memory.findings.toVerified(row), rowId: row.id });
  }
  const state = restoreReviewState("(snapshot)", head, Number.MAX_SAFE_INTEGER, snapshot, known, pending, verified);
  state.pending.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  // The counter is the rounds that completed (the audit counterpart of dogfood F-331); a checkpoint a build before that fix wrote counts the unit attempt that failed (dogfood F-383).
  if (state.round !== state.rounds.length) state.round = state.rounds.length;
  return state;
}

export async function findIssues(deps: FindDeps): Promise<FindOutcome> {
  const flags = deps.options ?? {};
  // --resume (ADR 0029 Part I): which run to continue, and whether it may be
  // continued at all, is decided before anything else. Refused here, nothing
  // was written and no session exists; accepted, the run's own recorded
  // options stand under the flags, so every line below reads one option set
  // whether the run started here or earlier.
  const resume = flags.resume
    ? await resolveResume<FindCheckpoint>(deps.memory, {
      selector: flags.resume.selector, mode: "change", repoRoot: deps.repoRoot, force: flags.resume.force === true,
      overrides: {
        maxRounds: flags.maxRounds, maxTokens: flags.maxTokens, maxFindings: flags.maxFindings,
        maxVerificationsPerRound: flags.maxVerificationsPerRound, verifyConcurrency: flags.verifyConcurrency, minConfidence: flags.minConfidence,
      },
      given: { base: flags.base, head: flags.head, model: flags.model, verifierModel: flags.verifierModel },
    })
    : null;
  if (resume && !isFindLoopState(resume.checkpoint.loop)) {
    throw new ResumeRefusedError(`run ${resume.run.id} has a checkpoint this pir cannot continue: its record of the review's progress is not one this build knows how to read — start a new run`);
  }
  const options = resume ? resumedOptions(flags, resume) : flags;
  const maxRounds = positiveInteger(options.maxRounds ?? DEFAULT_MAX_ROUNDS, "maxRounds");
  const maxFindings = options.maxFindings === null ? null : positiveInteger(options.maxFindings ?? DEFAULT_MAX_FINDINGS, "maxFindings");
  const maxVerifications = positiveInteger(options.maxVerificationsPerRound ?? DEFAULT_MAX_VERIFICATIONS, "maxVerificationsPerRound");
  const verifyConcurrency = verifyConcurrencyOption(options.verifyConcurrency, "verifyConcurrency");
  const minConfidence = minConfidenceOption(options.minConfidence, "minConfidence");
  // Unknown angle ids are a hard error, never a silent drop (angle fan-out).
  const angles = options.angles === undefined ? [] : resolveAngleIds(options.angles);
  // Token ceilings are opt-in (ADR 0006, amended 2026-12-07): find has no
  // default ceiling — the same budget shape as audit — so an absent flag and
  // "unlimited" (null) both build an unbounded budget, and only a positive
  // integer sets the hard, whole-run --max-tokens ceiling. Rounds, the
  // findings cap and the wall clock still bound the run. For a resumed run
  // the option is the run's own ceiling — the one it started with, or what
  // the resume raised it to — and what it already spent counts against it.
  const maxTokens = options.maxTokens == null ? null : positiveInteger(options.maxTokens, "maxTokens");
  const maxWallClockMs = options.maxWallClockMs === undefined ? undefined : positiveInteger(options.maxWallClockMs, "maxWallClockMs");
  const budget = resume
    ? Budget.restore(resume.checkpoint.budget, { maxRounds, maxTokens: maxTokens ?? undefined, maxWallClockMs })
    : new Budget({ maxRounds, maxTokens: maxTokens ?? undefined, maxWallClockMs });

  const requestedHead = options.head ?? (await getHeadCommit(deps.repoRoot));
  // File filter: the change-mode gate runs once, before any session exists — binary,
  // secret paths (non-overridable), skip patterns, the single-file diff cap.
  // Excluded files keep their path/status/churn metadata but arrive with no
  // hunks, so no reviewer/verifier tool can put their diff body in a prompt.
  // A diff that is merely oversized is marked, not excluded: the slice
  // fan-out delivers it to several sessions in parts (ADR 0004 Part I as amended).
  const changeSet = applyChangeFilter(
    await buildChangeSet(deps.repoRoot, options.base ?? `${requestedHead}^`, requestedHead),
  );
  // ADR 0010 Part I: project rules are resolved and rendered before any run row
  // or session exists, so a malformed rule file or an unusable guidance
  // reference fails the invocation instead of producing a silently different
  // review. Only reviewed (non-excluded) files are matched.
  const projectRuleSet = loadProjectRules({
    repoRoot: deps.repoRoot,
    ...(options.ruleFile ? { explicitPath: options.ruleFile } : {}),
  });
  const projectRuleApplication = applyProjectRules(projectRuleSet, changeSet.files);
  const manifestProjectRules: ProjectRulesSummary | undefined =
    projectRuleSet.layers.length > 0 ? projectRuleApplication.summary : undefined;
  // Coverage observation: one ledger per run; reviewer reads and hunk
  // pages accumulate across rounds. No behavior change — accounting only. A
  // resumed run continues the ledger its earlier rounds filled.
  const loop = resume?.checkpoint.loop;
  const changeCoverage = loop ? ChangeCoverage.restore(changeSet, loop.changeCoverage) : new ChangeCoverage(changeSet);
  const base = changeSet.baseCommit ?? changeSet.base;
  const head = changeSet.headCommit ?? changeSet.head;
  // One run, one row: a resumed segment continues the run's own row, reopened below once every check has passed.
  const run = resume ? resume.run : deps.memory.findings.createRun({ base, head });
  const state = loop
    ? restoreReviewState(base, head, maxRounds, loop.review, loop.known, loop.pending, loop.verified)
    : createReviewState(base, head, maxRounds);
  // The counter is the rounds that completed (dogfood F-331). A checkpoint a build before that fix wrote on its failure path counts the round it failed in: taken as it stands, the resume would skip that round, or be refused for having run it (dogfood F-383).
  if (loop && state.round !== state.rounds.length) state.round = state.rounds.length;
  // A row an earlier segment wrote may have been decided by the user since
  // (`pir feedback` between two segments). The restored verdict takes the
  // row's status, so the counts, the verdict and the cap read what the report
  // shows (dogfood F-275); the row itself is never rewritten.
  // A queued candidate the user decided against stays out of the report, but a session of an earlier segment recorded it: it and its row travel to the id maps, or that session's transcript loses the id (dogfood F-322). They are the checkpoint's too, or a segment resumed after the one that dropped them would remap those transcripts without them (dogfood F-469).
  const decided: typeof state.pending = loop?.decided ? [...loop.decided] : [];
  if (loop) {
    for (const finding of state.verified) {
      const row = finding.rowId === undefined ? null : deps.memory.findings.get(finding.rowId);
      if (!row) continue;
      // The row's status is a finding lifecycle's own: a decision or a fix, since the segment verified it. Its priority is
      // the user's too, where `pir feedback <id> priority` moved it between the segments: the run's verdict reads it (dogfood F-349).
      finding.severity = row.severity as VerifiedFinding["severity"];
      if (row.status !== "candidate") finding.status = row.status as VerifiedFinding["status"];
    }
    // A queued candidate whose row the user decided between two segments is not
    // verified again: the decision stands and the row is left as it is. One the
    // user confirmed is the report's as a confirmed finding — left out, it
    // would vanish from the resumed report, its verdict and its counts (dogfood
    // F-314); one decided against stays out of the report (dogfood F-288).
    state.pending = state.pending.filter((candidate) => {
      const row = candidate.rowId === undefined ? null : deps.memory.findings.get(candidate.rowId);
      if (row === null) return true;
      if (row.status === "candidate") {
        // Still queued, it is verified this segment — and the verdict it becomes carries its priority, as the row (which the verdict never rewrites) carries the user's (dogfood F-365).
        candidate.severity = row.severity as (typeof candidate)["severity"];
        return true;
      }
      if (row.status === "confirmed") state.verified.push({ ...candidate, status: "confirmed", severity: row.severity as VerifiedFinding["severity"], memoryMatches: [] });
      else decided.push(candidate);
      return false;
    });
  }
  const decidedRows = decided.flatMap((candidate) => {
    const row = candidate.rowId === undefined ? null : deps.memory.findings.get(candidate.rowId);
    return row ? [row] : [];
  });
  const transcriptDir = transcriptsEnabled() ? runTranscriptDir(deps.memory.store.dbPath, run.id) : undefined;
  // A resumed run reports the whole run: its first segment's start, and the time every segment was active.
  const startedAtMs = resume ? resume.checkpoint.startedAt : Date.now();
  // Retry lines from sessions (ADR 0028) go straight to the caller; the local onProgress below would re-emit their run event.
  // The heartbeat beats inside a long session too, not only at round ends: it is what tells a live run from a dead process's `running` row — but only once this process holds the row. A new run does from its first row; a resumed one only once its reopen has taken the row (below). A heartbeat sent before that would make a dead process's row look live to the very resume that is trying to take it.
  let holdsRun = resume === null;
  const sink = createRunEventSink(run.id, deps.memory.identity.projectId, {
    onInfo: (message) => deps.onProgress?.({ type: "info", message }),
    onHeartbeat: () => { if (holdsRun) deps.memory.findings.touchRun(run.id); },
  });
  // Transcript references of earlier segments come first; this segment appends its own, and the terminal paths map all of them.
  const sessionFiles: RunSessionRef[] = resume ? [...resume.checkpoint.sessions] : [];
  if (!resume) sink.runStarted({ mode: "change", base, head, model: options.model ?? null });
  // Progress fans out to the caller AND the observability sink; round-end
  // carries the round record that was just pushed to state.rounds.
  const onProgress = (event: FindEvent): void => {
    deps.onProgress?.(event);
    sink.progress({
      phase: event.type,
      message: event.message,
      ...(event.round !== undefined ? { round: event.round } : {}),
      ...(event.type === "round-end" ? { roundInfo: state.rounds[state.rounds.length - 1] } : {}),
    });
  };
  if (transcriptDir) onProgress({ type: "info", message: `transcripts: ${transcriptDir}` });
  // ADR 0016 Part I: the background is opt-in. When present it is named once in
  // the progress stream (sizes and hash only — the text is never logged).
  const background = options.background;
  if (background) {
    onProgress({
      type: "info",
      message: `user background: ${background.characters} characters from ${background.source}${background.truncated ? ` (truncated from ${background.suppliedCharacters})` : ""}, sha256 ${background.sha256.slice(0, 12)}`,
    });
  }

  const memoryPack = buildMemoryPack(deps.memory, {
    changedPaths: changeSet.files.flatMap((f) => f.oldPath ? [f.path, f.oldPath] : [f.path]),
    featureKeys: [], entityKeys: [], headCommit: head,
  });
  // File filter: change mode also guards the pinned read channels, so the secret gate
  // is not bypassed by read_code/search_text on a filtered path. Audit builds
  // its own context without the guard — its behavior is unchanged.
  const toolCtx: ToolContext = {
    repoRoot: deps.repoRoot, headCommit: head, changeSet, codeMap: deps.codeMap, memory: deps.memory,
    blockSecretPaths: true,
  };
  const languagePacks = await resolveLanguagePacks({
    repoRoot: deps.repoRoot,
    headCommit: head,
    // "off" must not touch the packs directory at all: `--plugins none` has to
    // work on installs where built-in packs are absent (e.g. partial images).
    packs: options.pluginMode === "off" ? [] : loadBuiltInPacks(),
    selection: { mode: options.pluginMode ?? "auto", manual: options.manualPlugins ?? [] },
  });
  if (languagePacks.active.length > 0) {
    onProgress({
      type: "info",
      message: `language packs: ${languagePacks.active.map((p) => `${p.name}@${p.version} (${p.activation})`).join(", ")}`,
    });
  }
  // ADR 0010 Part I: mergeBuiltin=false makes the project rule authoritative for its
  // paths and withholds the built-in pack guidance for this run (the pack is
  // rendered once for the whole session). The effective guidance is used for
  // both the prompt and the budget estimate, so they never disagree.
  const reviewerLanguageGuidance = projectRuleApplication.summary.builtinSuppressed ? "" : languagePacks.reviewerGuidance;
  if (manifestProjectRules) {
    onProgress({
      type: "info",
      message: `project rules: ${manifestProjectRules.rules} rule(s) for ${manifestProjectRules.matchedFiles} file(s), hash ${manifestProjectRules.hash.slice(0, 12)}${manifestProjectRules.builtinSuppressed ? ", built-in language guidance withheld" : ""}`,
    });
  }
  // ADR 0026: the structural map of the change — which definitions each
  // changed file touches and who calls them — is computed once here, before
  // any reviewer session exists, and handed to every change-mode session of
  // the run: real sessions barely reached for find_* on their own (about 15
  // calls in ~3,100), and a change is most often broken where its edited
  // symbols are used. The index is unpinned, so the prompt labels the map as
  // navigation, never evidence. A degraded provider is skipped whole —
  // nothing changes for those runs, down to the provider calls — and any
  // other failure leaves the map out: the review goes on exactly as before,
  // reviewers navigating with find_* only.
  let structure: ChangeStructure | null = null;
  // The rendered section, shared by every session: it is prompt content too,
  // so a usage-less session's fallback estimate charges it (F-7/F-9 pattern).
  let structureSection: string | undefined;
  // Why the map is missing when the index could have supplied one; null when it was built, or when nothing was attempted (degraded provider).
  let structureMissing: string | null = null;
  try {
    if (deps.codeMap.structuralQueries) {
      structure = await buildChangeStructure(changeSet, deps.codeMap);
      structureMissing = structure ? null : "no changed file indexed";
      // Empty when no changed file kept a changed symbol: then there is no section and nothing to charge.
      structureSection = structure ? structureLines(structure.context).join("\n\n") || undefined : undefined;
    }
  } catch (error) {
    // The last line of defense: the map only ever degrades, so this is an unknown unknown — and still not the review's problem.
    structure = null;
    structureSection = undefined;
    structureMissing = error instanceof Error ? error.message : String(error);
  }
  if (structure) {
    onProgress({
      type: "info",
      message: `structural map: ${structure.stats.indexedFiles}/${structure.stats.files} changed file(s) indexed, ${structure.stats.symbols} changed symbol(s), ${structure.stats.changedSites} caller site(s) inside the change${structure.truncated ? " (truncated)" : ""}`,
    });
  } else if (structureMissing !== null) {
    // One progress line: a provider error can carry the CLI's multi-line stderr.
    const reason = structureMissing.replace(/\s+/g, " ").trim().slice(0, 200);
    onProgress({ type: "info", message: `structural map unavailable (${reason}) — reviewers navigate with find_* only` });
  }
  let needsReview = loop?.needsReview ?? true;
  // ADR 0025: coverage passes scheduled so far — each pass's 1-based number; a resumed run numbers its next pass after them.
  let coveragePasses = loop?.coveragePasses ?? 0;
  const fileStatus = new Map(changeSet.files.map((file) => [file.path, file.status]));
  const errors = loop
    ? { verificationErrors: loop.errors.verificationErrors, uncertaintyReasons: { ...loop.errors.uncertaintyReasons } }
    : { verificationErrors: 0, uncertaintyReasons: {} as Partial<Record<UncertaintyReason, number>> };

  // ADR 0027: a large change fans round 1 out over the slices of its diff. The plan and every slice's delivery are fixed here, before any session exists, so no session's prompt depends on another's timing. Round 1 is also the only round that fans out, and a checkpoint taken once round 1 is over leaves nothing to plan: a resumed run past round 1 plans none — its ledger already carries the marks the plan made, and the slices that failed come back as they were recorded. One resumed from the round-0 checkpoint, written before round 1 (dogfood F-266), runs round 1 as a new run does, the plan included — its ledger carries the plan's delivery marks, so without the sessions they would pass for a review nobody gave (dogfood F-302).
  const sliceFanout = resume && state.round > 0 ? null : prepareSliceFanout(changeSet, structure?.context ?? null, options.slices);
  // Every hunk of a diff delivered in parts is covered by delivery alone (ADR 0004 Part I as amended, dogfood F-258, F-259): a part's session reads its own part, and that must not pass for a review of a failed part's lines — its own sessions' read no more than a sibling's — nor of a remainder no slice was spare for.
  for (const { path, hunkIndex } of sliceFanout?.deliveryOnlyHunks ?? []) changeCoverage.markDeliveryOnly(path, hunkIndex);
  // The failures of the attempt that died inside round 1 are not this segment's once round 1 is planned anew: every slice runs again, and kept, they would end a review whose every slice then succeeded as `incomplete` — with nothing left for a resume to pick up (dogfood F-364). They go when the fan-out runs, not on restore: a round-0 checkpoint carries queued candidates too — a slice that settled before a sibling's session died — and a round 1 that drains them runs no fan-out. There the slices that failed are this run's failures still, as they are in a run that never stopped (dogfood F-408).
  const sliceFailures: SliceFailure[] = loop?.sliceFailures ?? [];
  // Run checkpoint (run-checkpoint.ts): the latest safe point a `--resume` may
  // continue from. Rewritten at every round boundary and at every terminal
  // path, so a process that dies loses at most the round it was in.
  const identity = captureRunIdentity({
    mode: "change", base, head, model: options.model, verifierModel: options.verifierModel, plugins: languagePacks.active,
    projectRulesHash: manifestProjectRules?.hash ?? null, ruleFlag: manifestProjectRules?.layers.some((layer) => layer.layer === "flag") ?? false,
    backgroundSha256: background?.sha256 ?? null,
  });
  const limits: RunLimits = {
    maxRounds, maxTokens, maxWallClockMs: maxWallClockMs ?? null, maxFindings,
    maxVerificationsPerRound: maxVerifications, verifyConcurrency, minConfidence,
  };
  // When this process took the run: the start this segment's resume record carries.
  const segmentStartedAt = Date.now();
  // The segments that resumed this run, this one included: empty while the run is on its first.
  const resumes: RunResumeRecord[] = resume
    ? [...resume.checkpoint.resumes, { startedAt: segmentStartedAt, limits, fromStoppedBecause: resume.checkpoint.stoppedBecause }]
    : [];
  /**
   * The checkpoint as the run stands. `rows` are the finding rows a terminal
   * path has just written — the verified ones, then the pending ones, each in
   * its state list's order — the only moment a candidate's row id is known.
   */
  const checkpointOf = (stoppedBecause: string | null, rows?: { persisted: FindingRow[]; pendingFindings: FindingRow[] }): FindCheckpoint => ({
    schemaVersion: RUN_CHECKPOINT_SCHEMA_VERSION,
    mode: "change",
    identity,
    startedAt: run.startedAt,
    round: state.round,
    stoppedBecause,
    limits,
    options: {
      angles: angles.map((angle) => angle.id), slices: options.slices ?? "auto",
      pluginMode: options.pluginMode ?? "auto", manualPlugins: options.manualPlugins ?? [],
    },
    // Earlier resumed segments, this one included (ADR 0029).
    resumes,
    budget: budget.snapshot(),
    sessions: sessionFiles,
    loop: {
      needsReview, coveragePasses, sliceFailures,
      review: {
        round: state.round, dryRounds: state.dryRounds, focus: state.focus, priorSummary: state.priorSummary,
        investigationFeedback: state.investigationFeedback, rounds: state.rounds, stoppedBecause: state.stoppedBecause,
      },
      errors,
      known: state.known,
      // A candidate's row is the one this terminal path just gave it, or the one an earlier segment already had written: both are named, so a checkpoint written at a round boundary keeps the rows a resumed queue is waiting on.
      pending: state.pending.map((candidate, index) => {
        const rowId = rows?.pendingFindings[index]?.id ?? candidate.rowId;
        return { index: state.known.indexOf(candidate), ...(rowId !== undefined ? { rowId } : {}) };
      }),
      decided,
      verified: state.verified.map((finding, index) => ({ ...finding, ...(rows?.persisted[index] ? { rowId: rows.persisted[index]!.id } : {}) })),
      changeCoverage: changeCoverage.exportState(),
    },
  });
  /** `resumable` is the store's own column: whether a resume may continue from this checkpoint at all. */
  const saveCheckpoint = (resumable: boolean, stoppedBecause: string | null, rows?: { persisted: FindingRow[]; pendingFindings: FindingRow[] }): void => {
    deps.memory.checkpoints.save(run.id, checkpointOf(stoppedBecause, rows), resumable);
  };
  /**
   * What became of a failed slice's diff is known only once the run is over: a coverage pass may have delivered it, or a budget or the cap may have ended the run first. The ledger's count is taken when the slice fails and again wherever the run ends (dogfood F-241).
   */
  const accountSliceFailures = (): void => {
    for (const failure of sliceFailures) failure.unreadHunks = unreadHunksIn(changeCoverage, new Set(failure.files));
  };
  /** The fan-out's two progress lines, said once — when round 1 actually fans out, not when a ceiling already spent ends the run before it. */
  const announceSliceFanout = (): void => {
    if (!sliceFanout) return;
    const { plan, slices, split } = sliceFanout;
    const largest = plan.slices.reduce((largest, slice) => (slice.chars > largest.chars ? slice : largest));
    // A diff too large for one prompt is several of the slices, not one that passes finish serially (ADR 0004 Part I as amended): the line says how many.
    const parts = split.length > 0 ? ` — ${split.length} oversized diff(s) delivered in ${split.reduce((sum, { parts }) => sum + parts, 0)} part(s)` : "";
    onProgress({ type: "info", message: `slice fan-out: ${plan.files} reviewed file(s), ${plan.chars} diff characters → ${slices.length} slice(s), largest ${largest.chars} characters in ${largest.files.length} file(s)${parts}` });
    // Both occupy round 1. A change large enough to slice is served by slices — one session per part of the diff, each with that part in its prompt — and the angles are skipped.
    if (angles.length > 0) {
      onProgress({ type: "info", message: `slice fan-out: --angles is skipped for this review — on a large change slices take precedence over the angle fan-out (requested: ${angles.map((angle) => angle.id).join(", ")})` });
    }
  };
  /**
   * Round 1's slice fan-out: one reviewer session per slice, at most SLICE_FANOUT_CONCURRENCY at a time, every session charged and replayed the moment it settles. A slice that fails is retried once with a fresh session; one that fails twice is recorded and the review goes on, its diff left for the coverage passes. Only a round in which every slice failed throws — the merged failure a failing reviewer round has always produced. The session list comes back in slice order whatever the pool's timing.
   */
  const runSliceFanout = sliceFanout
    ? async (): Promise<{ composed: FanoutComposition; slices: NonNullable<RoundInfo["slices"]> }> => {
      const { slices: targets } = sliceFanout;
      const total = targets.length;
      const idOf = (slice: Slice): string => `slice ${slice.index}`;
      /** The error a slice ended on, or undefined when its last recorded attempt completed. A slice with no recorded attempt is not decided here: it is given one right after the pool (dogfood F-243). */
      const lastError = (target: FanoutSlice): unknown => {
        const last = target.attempts.at(-1);
        return last && "err" in last.outcome ? last.outcome.err : undefined;
      };
      /** The prompt-side texts a session of `target` carried beyond what it produced itself: the fallback strings a general round passes, and the two sections this prompt carries that a general one does not — its slice diff and the structural map. A session that reports no measured usage is estimated from them, whether it completed or failed after it ran (dogfood F-246). */
      const promptTextsOf = (target: FanoutSlice): Array<string | undefined> => [memoryPack.text, reviewerLanguageGuidance, background?.text, projectRuleApplication.section, target.section, structureSection];
      /** One session for one slice. Its transcript ref and its outcome are recorded with the slice, and it is settled — charged, and replayed for what the ledger keeps — before it returns. */
      const attempt = async (target: FanoutSlice, retry: boolean): Promise<FanoutOutcome<ReviewerRoundResult>> => {
        const { slice, context } = target;
        const name = `reviewer-r${state.round}-slice-${slice.index}${retry ? "-retry" : ""}.json`;
        const ref: RunSessionRef = { file: name, transcriptFile: name, sessionKind: "reviewer", round: state.round, slice: slice.index, sliceTotal: total, ...(retry ? { sliceRetry: true as const } : {}) };
        onProgress({ type: "info", message: `slice ${slice.index}/${total}${retry ? " (retry)" : ""}: ${slice.files.length} file(s), ${target.deliveredChars} diff characters delivered inline${context.hunksUndelivered > 0 ? ` (${context.hunksUndelivered} hunk(s) left for coverage passes)` : ""}` });
        let outcome: FanoutOutcome<ReviewerRoundResult>;
        try {
          const ok = await runReviewerRound({
            factory: deps.factory, ctx: toolCtx, memoryPack: memoryPack.text, round: state.round,
            maxRounds, maxFindings, findingsRemaining: maxFindings === null ? null : maxFindings - reportedCount(state),
            verificationCapacity: maxVerifications, focus: state.focus, priorSummary: state.priorSummary,
            investigationFeedback: state.investigationFeedback, model: options.model,
            known: state.known,
            languageGuidance: reviewerLanguageGuidance,
            projectRules: projectRuleApplication.section || undefined,
            ...(background ? { userBackground: background } : {}),
            structure: structure?.context,
            // A slice session is never an angle session and never a coverage pass: it carries its slice, and the ordinary reviewer tools with it.
            slice: context,
            transcriptFile: transcriptDir ? path.join(transcriptDir, name) : undefined,
            onSessionEvent: sink.session({ sessionKind: "reviewer", role: "code reviewer", model: options.model, round: state.round, slice: slice.index, sliceTotal: total,
              ...(retry ? { sliceRetry: true as const } : {}),
              ...(transcriptDir ? { transcriptFile: name } : {}) }),
          });
          settleFanoutSession(ok, budget, changeCoverage, ...promptTextsOf(target));
          outcome = { id: idOf(slice), ok };
        } catch (err) {
          // A failed attempt is settled here too — its head reads and its own get_change pages stand, and its measured usage is charged (dogfood F-122, F-242) — but not the diff it delivered: that review did not complete, and the retry or a coverage pass delivers the same hunks again.
          // Without measured usage, a session that ran is estimated from what its prompt carried, as a completed one is; one that was never created carried nothing but its error, and is estimated from that alone (dogfood F-246).
          settleFailedFanoutSession(err, budget, changeCoverage, ...(err instanceof ReviewerRoundError ? promptTextsOf(target) : [sliceErrorText(err)]));
          outcome = { id: idOf(slice), err };
        }
        target.attempts.push({ ref, outcome });
        return outcome;
      };
      const settled = await runFanoutRound(targets.map((target) => ({
        id: idOf(target.slice),
        run: async (): Promise<ReviewerRoundResult> => {
          // Budgets are checked between sessions, as everywhere else: an exhausted ceiling starts no further slice, and no retry. Such a slice counts as failed — nothing investigated it.
          const exhausted = budget.exhausted();
          if (exhausted !== null) {
            const err = new Error(`not started: ${exhausted}`);
            onProgress({ type: "info", message: `slice ${target.slice.index}/${total}: not started — ${exhausted}` });
            target.attempts.push({ outcome: { id: idOf(target.slice), err } });
            throw err;
          }
          const first = await attempt(target, false);
          if ("ok" in first) return first.ok;
          const stopped = budget.exhausted();
          if (stopped !== null) {
            onProgress({ type: "info", message: `slice ${target.slice.index}/${total}: failed (${sliceErrorText(first.err)}) — not retried: ${stopped}` });
            throw first.err;
          }
          onProgress({ type: "info", message: `slice ${target.slice.index}/${total}: failed (${sliceErrorText(first.err)}) — retrying once with a fresh session` });
          const second = await attempt(target, true);
          if ("ok" in second) return second.ok;
          onProgress({ type: "info", message: `slice ${target.slice.index}/${total}: failed again (${sliceErrorText(second.err)}) — its diff is left for coverage passes; the review ends incomplete` });
          throw second.err;
        },
        // The slice pool's width is the provider account's limit before it is this module's choice: the angle fan-out's cap, after eight was measured and lost to rate limits (ADR 0027).
      })), SLICE_FANOUT_CONCURRENCY);
      // A spec that threw before its slice recorded an attempt — today a progress callback that throws, or a failed attempt's own settlement; the pool settles such a throw like any other — left a slice with no session and no verdict. It is a failed slice like the others, with the error the pool caught: reported, and the run incomplete. Counted as it stood, it would crash the round and take every completed slice's candidates with it (dogfood F-243). A spec that resolved always recorded its attempt, so the pool's entry for such a slice is a failure.
      targets.forEach((target, index) => {
        if (target.attempts.length > 0) return;
        const outcome = settled[index];
        const err = outcome && "err" in outcome ? outcome.err : new Error("not started: the slice's session was never run");
        target.attempts.push({ outcome: { id: idOf(target.slice), err } });
      });
      const attempts = targets.flatMap((target) => target.attempts);
      for (const { ref } of attempts) if (ref && transcriptDir) sessionFiles.push(ref);
      const failed = targets.filter((target) => lastError(target) !== undefined);
      for (const target of failed) {
        const files = target.slice.files.map((file) => file.path);
        sliceFailures.push({ slice: target.slice.index, files, error: sliceErrorText(lastError(target)), unreadHunks: unreadHunksIn(changeCoverage, new Set(files)) });
      }
      return {
        // Every attempt takes part — a retried slice's failed first session included: its recorded candidates are validated evidence like any session's, and its transcript keeps its id map.
        composed: composeFanoutRound({
          sessions: attempts.map(({ ref, outcome }) => ({ ref, candidates: fanoutSessionCandidates(outcome) })),
          settled: attempts.map(({ outcome }) => outcome),
          failures: failed.map((target) => ({ id: idOf(target.slice), err: lastError(target) })),
          // One failed slice must not fail a review of twelve: only a round in which every slice failed does.
          tolerateFailures: failed.length < targets.length,
          failureLabel: SLICE_FANOUT_FAILURE_LABEL,
          failureSettled: true,
          known: state.known,
          round: state.round,
          focusPrefix: (id) => `[${id}] `,
        }),
        slices: { total, failed: failed.map((target) => target.slice.index) },
      };
    }
    : undefined;

  if (resume) {
    // Every input the run's report rests on must be the run's own (resume.ts). This is the last check before the row says `running` again, and it needs what the lines above resolved: the packs, the rules, the background, the build.
    const comparison = compareResumeIdentity(resume.checkpoint.identity, identity);
    if (comparison.mismatches.length > 0) {
      throw new ResumeRefusedError(
        `run ${run.id} cannot continue under these inputs — ${comparison.mismatches.join("; ")}. A resumed run keeps the inputs it started with; start a new run to review with these`,
      );
    }
    // Nothing starts when nothing can be done: the loop's own first decision, made here where refusing costs no session.
    const first = loopTop({ state, budget, needsReview, maxFindings, changeCoverage, coveragePasses, fileStatus });
    // The one stop that is no refusal: a review its reviewer completed, on a row still `running`. The process died after
    // its last round boundary and before it wrote the run down — that boundary's checkpoint says resumable, and the
    // verified findings exist nowhere but in it. Refused, the run could never be written down; the resumed segment runs
    // no session, its loop stops at once, and the terminal path writes the run down (dogfood F-343). What tells the crash is the review being over — its reviewer done, nothing queued — not the loop's wording of it: at the findings cap the loop says the cap first, completion or not (dogfood F-372).
    const diedBeforeWritingDown = first.kind === "stop" && resume.run.status === "running" && !needsReview && state.pending.length === 0;
    if (first.kind === "stop" && !diedBeforeWritingDown) {
      throw new ResumeRefusedError(wouldStopMessage(run.id, first.reason, {
        mode: "change", stoppedBecause: first.reason, roundsUsed: state.round, limits,
        tokensSpent: budget.tokenEstimate, usageComplete: budget.usageComplete, reported: reportedCount(state),
      }));
    }
    // One process per run: the reopen takes the row only where no live heartbeat defends it and nothing wrote the run since it was read, and says so where either does (dogfood F-425).
    const unchanged = (): boolean => deps.memory.checkpoints.isUnchanged(run.id, resume.checkpointText);
    if (!deps.memory.findings.reopenRun(run.id, flags.resume?.force === true ? null : Date.now() - RESUME_HEARTBEAT_STALE_MS, unchanged)) {
      if (!unchanged()) {
        throw new ResumeRefusedError(`run ${run.id} was written down since it was read — another process continued it; read it again with the same command to continue from where that left it`);
      }
      throw new ResumeRefusedError(`run ${run.id} looks live — its heartbeat is fresh, so another process may be continuing it; if the one that started it is gone, pass --resume-force`);
    }
    holdsRun = true;
    sink.runStarted({ mode: "change", base, head, model: options.model ?? null });
    if (comparison.buildChanged) {
      onProgress({ type: "info", message: `pir was rebuilt since the run started (${comparison.buildChanged.from.slice(0, 12)} → ${comparison.buildChanged.to.slice(0, 12)}): the rounds that follow run on this build's prompts and code` });
    }
    onProgress({
      type: "info",
      message: `resuming run ${run.id} (segment ${resume.segment}): ${state.round} round(s) and ${formatTokens(budget.tokenEstimate, !budget.usageComplete)} tokens carried over; it stopped because ${resume.checkpoint.stoppedBecause ?? "its process died"}; limits: ${describeLimits(limits)}`,
    });
  }

  // A new run's first safe point is before round 1: a process that dies while
  // its first round runs leaves a checkpoint a resume continues from (round 0,
  // nothing done yet) instead of a running row nothing can continue (dogfood F-266).
  if (!resume) saveCheckpoint(true, null);
  // What a resume can pick up (ADR 0029): discovery still open, candidates
  // queued, or diff no session has read — a coverage pass is the loop's next
  // step for an empty queue once the ceiling that refused it is raised, and
  // the cap, completion and budget are all checked ahead of it. What may still
  // make a run incomplete — a verifier error, a failed slice — is not work a
  // resume picks up: with the queue empty, the reviewer done and the diff
  // read, there is nothing, and the preflight would stop it at once.
  const resumableNow = (): boolean => needsReview || state.pending.length > 0
    || (state.pending.length === 0 && changeCoverage.nextCoveragePass({ maxChars: COVERAGE_PASS_MAX_CHARS, maxHunks: COVERAGE_PASS_MAX_HUNKS }) !== null);

  try {
    while (true) {
      // What this iteration does — stop here, a coverage pass, or another round — is decided in one place a resume's preflight shares (loopTop).
      const top = loopTop({ state, budget, needsReview, maxFindings, changeCoverage, coveragePasses, fileStatus });
      let coveragePass: CoveragePassContext | undefined;
      if (top.kind === "stop") {
        state.stoppedBecause = top.reason;
        break;
      }
      if (top.kind === "coverage-pass") {
        coveragePasses = top.coveragePasses;
        coveragePass = top.pass;
        onProgress({ type: "info", message: top.line });
      }
      state.round += 1;
      onProgress({ type: "round-start", round: state.round, message: `review round ${state.round}${coveragePass ? ` (coverage pass ${coveragePasses})` : state.pending.length ? " (pending verification)" : ""}` });

      let result: ReviewerRoundResult | undefined;
      let freshCount = 0;
      // ADR 0027: the slice fan-out of this round, when this round was one.
      let roundSlices: RoundInfo["slices"];
      // What a composed parallel round — angles or slices — changes in the run's state: its fresh candidates join the knowledge and the queue, and the next round inherits its verdict and its summaries. One place, so the two fan-outs cannot diverge.
      const adoptComposition = (composed: FanoutComposition): ReviewerRoundResult => {
        freshCount = composed.fresh.length;
        state.known.push(...composed.fresh);
        state.pending.push(...composed.fresh);
        state.pending.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
        needsReview = composed.result.needsMoreRounds;
        state.priorSummary = composed.priorSummary;
        return composed.result;
      };
      // Drain existing work before paying for another discovery session. A
      // scheduled pass is the one exception to the needsReview gate: it runs
      // precisely because discovery stopped, with an empty queue (ADR 0025).
      if (coveragePass || (state.pending.length === 0 && needsReview)) {
        // Angle fan-out: round 1 with --angles fans out one specialized reviewer session
        // per angle instead of one general session (every budget-affordable
        // angle runs, at most MAX_FANOUT_CONCURRENCY at a time; later rounds
        // stay general with the merged focus). A change that fans out by
        // slices takes round 1 instead (ADR 0027).
        const roundAngles = !coveragePass && state.round === 1 && sliceFanout === null && angles.length > 0
          ? angles.slice(0, angleFanoutCount(angles.length, budget, options))
          : [];
        if (roundAngles.length > 0 && roundAngles.length < angles.length) {
          const dropped = angles.slice(roundAngles.length).map((a) => a.id);
          onProgress({ type: "info", message: `angle fan-out reduced by budget: running ${roundAngles.length} of ${angles.length}, dropped ${dropped.join(", ")}` });
        }
        if (roundAngles.length > 0) {
          // Refs are pre-created in requested order so the session list stays
          // deterministic under the concurrency pool (dogfood F-144 turned the
          // former selection cap into a scheduling cap: every budgeted angle
          // runs, at most 4 at a time — "--angles all" no longer drops the
          // trailing built-in as a fake "budget" cut).
          const refs = roundAngles.map((angle): RunSessionRef => {
            const ref: RunSessionRef = { file: `reviewer-r${state.round}-${angle.id}.json`, transcriptFile: `reviewer-r${state.round}-${angle.id}.json`, sessionKind: "reviewer", round: state.round, angle: angle.id };
            if (transcriptDir) sessionFiles.push(ref);
            return ref;
          });
          // One spec per angle, in requested order; the pool runs them at most
          // MAX_FANOUT_CONCURRENCY at a time and settles every one. An angle's
          // session context (live event tap, transcript file) is built when
          // its spec is dispatched, exactly where the inline worker built it.
          const settled = await runFanoutRound(roundAngles.map((angle, index) => {
            const file = refs[index]!.file;
            return {
              id: angle.id,
              run: () => runReviewerRound({
                factory: deps.factory, ctx: toolCtx, memoryPack: memoryPack.text, round: state.round,
                maxRounds, maxFindings, findingsRemaining: maxFindings === null ? null : maxFindings - reportedCount(state),
                verificationCapacity: maxVerifications, focus: state.focus, priorSummary: state.priorSummary,
                investigationFeedback: state.investigationFeedback, model: options.model, angle,
                known: state.known,
                fanoutSize: roundAngles.length,
                languageGuidance: reviewerLanguageGuidance,
                projectRules: projectRuleApplication.section || undefined,
                ...(background ? { userBackground: background } : {}),
                structure: structure?.context,
                transcriptFile: transcriptDir ? path.join(transcriptDir, file) : undefined,
                onSessionEvent: sink.session({ sessionKind: "reviewer", role: "code reviewer", model: options.model, round: state.round, angle: angle.id,
                  ...(transcriptDir ? { transcriptFile: file } : {}) }),
              }),
            };
          }), MAX_FANOUT_CONCURRENCY);
          const oks = settled.filter((it): it is FanoutSuccess<ReviewerRoundResult> => "ok" in it);
          // Charge and replay evidence for completed sessions the moment they
          // exist (F-122 pattern); a sibling angle failing must not discard
          // the reads that already landed. F-7/F-9: the rendered PROJECT RULES
          // section is prompt content too, so a usage-less session's fallback
          // estimate charges it with the rest — and so is the structural map
          // every angle session received (ADR 0026).
          for (const { ok } of oks) {
            settleFanoutSession(ok, budget, changeCoverage, memoryPack.text, reviewerLanguageGuidance, background?.text, projectRuleApplication.section, structureSection);
          }
          // Unique runtime ids, transcript id maps, the collapse across angles and — when an angle failed — the merged failure that fails the run: composed once, in the order the dogfood regressions F-122…F-148 fixed. Any failed angle fails the round.
          result = adoptComposition(composeFanoutRound({
            sessions: settled.map((it) => ({ ref: refs.find((entry) => entry.angle === it.id), candidates: fanoutSessionCandidates(it) })),
            settled,
            tolerateFailures: false,
            failureLabel: ANGLE_FANOUT_FAILURE_LABEL,
            known: state.known,
            round: state.round,
          }));
        } else if (runSliceFanout && !coveragePass && state.round === 1) {
          // ADR 0027: round 1 of a large change is one reviewer session per slice. Every session was charged and replayed as it settled; what is left is the same composition the angle fan-out gets — a round in which every slice failed still fails the run.
          announceSliceFanout();
          // Every slice runs again: the attempt that died has no failures left here (dogfood F-364, F-408).
          if (resume) sliceFailures.length = 0;
          const fanned = await runSliceFanout();
          roundSlices = fanned.slices;
          result = adoptComposition(fanned.composed);
        } else {
        // ADR 0025: a pass is always this single general session — angle fan-out is discovery's — with its own transcript name so it never collides with a discovery round of the same number.
        const pass = coveragePass;
        const reviewerFile = pass ? `reviewer-r${state.round}-coverage.json` : `reviewer-r${state.round}.json`;
        if (transcriptDir) sessionFiles.push({ file: reviewerFile, transcriptFile: reviewerFile, sessionKind: "reviewer", round: state.round, ...(pass ? { coveragePass: true as const } : {}) });
        result = await runReviewerRound({
          factory: deps.factory, ctx: toolCtx, memoryPack: memoryPack.text, round: state.round,
          maxRounds, maxFindings, findingsRemaining: maxFindings === null ? null : maxFindings - reportedCount(state),
          verificationCapacity: maxVerifications, focus: state.focus, priorSummary: state.priorSummary,
          investigationFeedback: state.investigationFeedback, model: options.model,
          known: state.known,
          languageGuidance: reviewerLanguageGuidance,
          projectRules: projectRuleApplication.section || undefined,
          ...(background ? { userBackground: background } : {}),
          structure: structure?.context,
          ...(pass ? { coveragePass: pass } : {}),
          transcriptFile: transcriptDir ? path.join(transcriptDir, reviewerFile) : undefined,
          onSessionEvent: sink.session({ sessionKind: "reviewer", role: "code reviewer", model: options.model, round: state.round,
            ...(pass ? { coveragePass: true as const } : {}),
            ...(transcriptDir ? { transcriptFile: reviewerFile } : {}) }),
        });
        // Replay the round's coverage evidence the moment it exists: anything
        // throwing later in the round (drain, budget, persistence) must not
        // discard the reviewer's deliberate reads from the ledger (F-122).
        for (const hunk of result.coverageEvidence?.hunks ?? []) changeCoverage.recordHunk(hunk.path, hunk.hunkIndex, hunk.lines, hunk.offset);
        for (const read of result.coverageEvidence?.reads ?? []) changeCoverage.recordRead(read.path, read.range);
        // ADR 0025: the delivered diff is prompt content too, so a usage-less pass session's fallback estimate charges its rendered section (F-7/F-9, the PROJECT RULES precedent).
        budget.chargeSession(result.usage, "reviewer", memoryPack.text, reviewerLanguageGuidance, background?.text, projectRuleApplication.section, pass ? coveragePassLines(pass).join("\n\n") : undefined, result.assistantText, result.summary, structureSection);
        if (!result.submitted) throw new Error("reviewer did not call finish_round");
        const dedup = deduplicateCandidates(result.candidates, state.known);
        freshCount = dedup.fresh.length;
        state.known.push(...dedup.fresh);
        state.pending.push(...dedup.fresh);
        state.pending.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
        // ADR 0025: a pass never clears needsReview — whether discovery has more to investigate is discovery's verdict, and a pass can only add an open question of its own.
        needsReview = pass ? (needsReview || result.needsMoreRounds) : result.needsMoreRounds;
        state.priorSummary = [
          result.summary,
          ...(result.coverage ?? []).map((s) => `Covered: ${s}`),
          ...(result.unresolvedQuestions ?? []).map((s) => `Unresolved: ${s}`),
          ...(result.blockers ?? []).map((s) => `Blocked: ${s}`),
        ].join("\n").slice(0, 6000);
        }
      }

      const drained = await drainVerifications(
        { factory: deps.factory, ctx: toolCtx, memory: deps.memory, model: options.model,
          verifierModel: options.verifierModel,
          verifierGuidance: languagePacks.verifierGuidance, transcriptDir, onProgress, round: state.round,
          verifyConcurrency, sink, sessionFiles },
        state, budget, { maxVerifications, maxFindings }, errors,
      );

      state.rounds.push({
        round: state.round, candidates: result?.candidates.length ?? 0, fresh: freshCount,
        confirmed: drained.confirmed, rejected: drained.rejected, uncertain: drained.uncertain, suppressed: drained.suppressed,
        pending: state.pending.length,
        reviewerRan: result !== undefined, summary: result?.summary ?? "Verified queued candidates",
        coverage: changeCoverage.counts(),
        ...(coveragePass ? { coveragePass: true } : {}),
        ...(roundSlices ? { slices: roundSlices } : {}),
      });
      deps.memory.findings.touchRun(run.id);
      if (result) expandFrontier(state, result, drained.feedbackVerdicts);
      else if (drained.feedbackVerdicts.length) {
        state.focus = [...new Set([...drained.feedbackVerdicts.filter((v) => v.verdict === "uncertain").map((v) => v.codeFeedback!), ...state.focus])].slice(0, 16);
      }
      // Information gain counts non-rejected verdicts; drained.verified
      // includes rejections, which are dry by definition.
      calculateInformationGain(state, freshCount, drained.confirmed + drained.uncertain + drained.suppressed);
      // The round boundary is a safe point: everything the next round reads is settled by now.
      saveCheckpoint(true, null);
      onProgress({ type: "round-end", round: state.round, message: `round ${state.round}: ${freshCount} new, ${drained.confirmed} confirmed, ${drained.rejected} rejected, ${drained.uncertain} uncertain, ${state.pending.length} pending` });
    }
  } catch (error) {
    if (error instanceof ReviewerRoundError) {
      // A fan-out failure carries candidates merged across parallel sessions — angles or slices — so recovery dedups with the same cross-angle relaxation the success path used (dogfood F-140); single-session errors keep strict dedup.
      const recovered = deduplicateCandidates(error.candidates, state.known, { crossAngle: error.crossAngle }).fresh;
      state.known.push(...recovered);
      state.pending.push(...recovered);
      // The failed round's usage and deliberate reads still count toward the run — unless the fan-out that failed already settled its sessions (ADR 0027): charging again would double them, and replaying would count a failed slice's delivered diff.
      if (!error.settled) {
        budget.chargeSession(error.usage, "reviewer", error.message);
        for (const hunk of error.coverageEvidence?.hunks ?? []) changeCoverage.recordHunk(hunk.path, hunk.hunkIndex, hunk.lines, hunk.offset);
        for (const read of error.coverageEvidence?.reads ?? []) changeCoverage.recordRead(read.path, read.range);
      }
    }
    // The round that failed is not a round the run ran: its record was never
    // written, and a resume re-runs it under its own number — as it does for
    // a process that died inside a round, whose last checkpoint is the
    // boundary before it. The counter the checkpoint, the row and the event
    // carry is the rounds that completed, so a resumed segment finds
    // `rounds.length === round` as it does everywhere else (dogfood F-331).
    state.round = state.rounds.length;
    const failureMessage = error instanceof Error ? error.message : String(error);
    // The finding rows, the run row and the checkpoint land in one commit: a
    // resume that found some of them and not the rest would write the
    // findings twice.
    deps.memory.store.transaction(() => {
      const failureRows = persistFindings(deps.memory, run.id, state);
      mapSessionFindingIds(sessionFiles, [...failureRows.persisted, ...failureRows.pendingFindings, ...decidedRows], [...state.verified, ...state.pending, ...decided]);
      deps.memory.findings.finishRun(run.id, {
        rounds: state.round, candidates: state.known.length, confirmed: state.verified.filter((f) => f.status === "confirmed").length,
        rejected: state.verified.filter((f) => f.status === "rejected").length, uncertain: state.verified.filter((f) => f.status === "uncertain").length,
        status: "failed", notes: failureMessage,
      });
      // A failed run can be resumed when there is work to pick up — a session that failed is no verdict on the change, and the checkpoint holds what the next round needs — and is written not resumable when there is none, so `latest` passes it over to a run it can continue (dogfood F-289).
      saveCheckpoint(resumableNow(), failureMessage, failureRows);
    }, { immediate: true });
    // The event says what the manifest beside it says: the run's duration and
    // spend, segments together (dogfood F-296).
    sink.runEnded({
      status: "failed", stoppedBecause: failureMessage, durationMs: budget.totalDurationMs,
      ...(budget.usage ? { usage: budget.usage } : {}),
      counts: runCounts(state), findings: summarizeFindings([...state.verified, ...state.pending]),
    });
    accountSliceFailures();
    writeRunManifest(transcriptDir, {
      schemaVersion: 1, runId: run.id, projectId: deps.memory.identity.projectId, mode: "change", status: "failed",
      base, head, model: options.model ?? null, verifierModel: options.verifierModel ?? null, startedAt: startedAtMs, finishedAt: Date.now(),
      stoppedBecause: failureMessage, incomplete: true, runVerdict: computeRunVerdict(state),
      maxFindings, maxFindingsMode: maxFindings === null ? "unlimited" : "capped", rounds: state.rounds,
      changeCoverage: changeCoverage.summary(),
      plugins: languagePacks.active, sessions: sessionFiles,
      ...(budget.usage ? { usage: budget.usage } : {}),
      durationMs: budget.totalDurationMs, estimatedTokens: budget.tokenEstimate,
      files: changeSet.files.map(changedFileSummary),
      ...(manifestProjectRules ? { projectRules: manifestProjectRules } : {}),
      ...(background ? { background: userBackgroundRecord(background) } : {}),
      ...(sliceFailures.length > 0 ? { sliceFailures } : {}),
      ...(resumes.length > 0 ? { resumes } : {}),
    });
    throw error;
  }

  // ADR 0006 (default budget): name the ceiling that ended the run when one did. The
  // reason is compared rather than re-derived, so a ceiling that merely
  // happens to be reached on a run that stopped for another reason
  // (completion, max findings) is never misreported as the cause.
  const ceiling = budget.ceilingHit();
  const budgetStop = ceiling && ceiling.reason === state.stoppedBecause ? { kind: ceiling.kind, reason: ceiling.reason } : null;
  // ADR 0027: a slice whose review did not complete makes the run incomplete — no session investigated its files as their own, whatever a coverage pass made of their diff afterwards (each failure's `unreadHunks` says how much of it no session received).
  accountSliceFailures();
  const incomplete = state.pending.length > 0 || errors.verificationErrors > 0 ||
    (needsReview && state.stoppedBecause !== "reviewer signaled completion") || sliceFailures.length > 0;
  // A coverage pass still due with the queue empty was refused by a ceiling —
  // a budget, or the findings cap. The run stands complete as it is (its
  // reviewer signaled completion, nothing is queued, and exit codes do not
  // move), but part of the diff reached no session, and reading it is work a
  // resume picks up (ADR 0029 decision 4): the checkpoint says resumable and
  // the result prints the command that raises the ceiling (dogfood F-299, F-303).
  const coverageRefused = state.pending.length === 0
    && changeCoverage.nextCoveragePass({ maxChars: COVERAGE_PASS_MAX_CHARS, maxHunks: COVERAGE_PASS_MAX_HUNKS }) !== null;
  // A resume continues a run only when there is work it can pick up (`resumableNow`, ADR 0029).
  const resumable = (incomplete && resumableNow()) || coverageRefused;
  // The finding rows, the run row and the checkpoint land in one commit: a
  // resume that found the rows without the checkpoint that names them would
  // write the findings twice.
  const { persisted, pendingFindings } = deps.memory.store.transaction(() => {
    const rows = persistFindings(deps.memory, run.id, state);
    mapSessionFindingIds(sessionFiles, [...rows.persisted, ...rows.pendingFindings, ...decidedRows], [...state.verified, ...state.pending, ...decided]);
    deps.memory.findings.finishRun(run.id, {
      rounds: state.round, candidates: state.known.length,
      confirmed: state.verified.filter((f) => f.status === "confirmed").length,
      rejected: state.verified.filter((f) => f.status === "rejected").length,
      uncertain: state.verified.filter((f) => f.status === "uncertain").length,
      status: incomplete ? "incomplete" : "completed",
      notes: `${state.stoppedBecause ?? "completed"}; ${state.pending.length} pending${sliceFailures.length > 0 ? `; ${sliceFailures.length} slice(s) failed: ${sliceFailures.map((failure) => failure.slice).join(", ")}` : ""}`,
    });
    // An incomplete run with work a resume can pick up can be resumed from here; one with nothing left is not.
    saveCheckpoint(resumable, state.stoppedBecause ?? "completed", rows);
    return rows;
  }, { immediate: true });
  const runVerdict = computeRunVerdict(state);
  const lowConfidenceFindings = lowConfidenceRows(persisted, minConfidence);
  onProgress({ type: "done", message: `stopped: ${state.stoppedBecause ?? "completed"}; ${state.pending.length} pending` });
  sink.runEnded({
    status: incomplete ? "incomplete" : "completed",
    stoppedBecause: state.stoppedBecause ?? "completed",
    // The run's duration, segments together — the number the manifest and the
    // outcome carry, beside a usage and counts that are cumulative too.
    durationMs: budget.totalDurationMs,
    ...(budget.usage ? { usage: budget.usage } : {}),
    counts: runCounts(state),
    findings: summarizeFindings([...persisted, ...pendingFindings]),
  });
  writeRunManifest(transcriptDir, {
    schemaVersion: 1, runId: run.id, projectId: deps.memory.identity.projectId, mode: "change",
    status: incomplete ? "incomplete" : "completed",
    base, head, model: options.model ?? null, verifierModel: options.verifierModel ?? null, startedAt: startedAtMs, finishedAt: Date.now(),
    stoppedBecause: state.stoppedBecause ?? "completed", budgetStop, incomplete, runVerdict,
    maxFindings, maxFindingsMode: maxFindings === null ? "unlimited" : "capped", rounds: state.rounds,
    changeCoverage: changeCoverage.summary(),
    plugins: languagePacks.active, sessions: sessionFiles,
    ...(budget.usage ? { usage: budget.usage } : {}),
    durationMs: budget.totalDurationMs, estimatedTokens: budget.tokenEstimate,
    files: changeSet.files.map(changedFileSummary),
    ...(manifestProjectRules ? { projectRules: manifestProjectRules } : {}),
    ...(background ? { background: userBackgroundRecord(background) } : {}),
    ...(sliceFailures.length > 0 ? { sliceFailures } : {}),
    ...(resumes.length > 0 ? { resumes } : {}),
  });
  return {
    base, head, changeSet, rounds: state.rounds, findings: persisted, pendingFindings,
    pendingCandidates: state.pending.length, incomplete, budgetStop, verificationErrors: errors.verificationErrors, uncertaintyReasons: errors.uncertaintyReasons,
    stoppedBecause: state.stoppedBecause ?? "completed", estimatedTokens: budget.tokenEstimate,
    usage: budget.usage, usageComplete: budget.usageComplete, durationMs: budget.totalDurationMs,
    memoryPackTokens: memoryPack.approxTokens, runId: run.id, maxFindings,
    minConfidence, lowConfidenceFindings, runVerdict,
    plugins: languagePacks.active,
    sliceFailures,
    resumable,
    resumed: resume !== null,
    limits,
    ...(transcriptDir ? { transcriptDir } : {}),
  };
}

// ---------------------------------------------------------------------------
// Audit: current-state review of one pinned snapshot through the same
// reviewer/verifier machinery and verification drain as change mode.
// ---------------------------------------------------------------------------

/** Thrown when the resolved audit scope contains nothing reviewable. */
export class AuditScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditScopeError";
  }
}

export interface AuditOptions {
  head?: string;
  /** Literal files or directory prefixes selecting the audit scope. */
  includePaths?: string[];
  /** Documented globs subtracted from the selection. */
  skipGlobs?: string[];
  /**
   * Explicit whole-run token ceiling (`--max-tokens`); `null` ("unlimited")
   * removes it. Audit has no default ceiling — and neither does find since
   * the ADR 0006 amendment: both modes build the same budget shape.
   */
  maxTokens?: number | null;
  maxWallClockMs?: number;
  model?: string;
  /** `null` (#57): no whole-run cap on reported findings. */
  maxFindings?: number | null;
  maxVerificationsPerRound?: number;
  /** Parallel verifier sessions during each verification drain (1–8, default 1). */
  verifyConcurrency?: number;
  /**
   * Confirmed findings below this 0–1 verifier confidence are bucketed into
   * `lowConfidenceFindings` (0 = off). Bucketing only: they stay reported
   * and still count toward maxFindings.
   */
  minConfidence?: number;
  /** Separate verifier model (ADR 0003); defaults to `model` when unset. */
  verifierModel?: string;
  pluginMode?: "auto" | "manual" | "off";
  manualPlugins?: string[];
  /**
   * ADR 0029 Part II: continue a stopped or interrupted audit instead of
   * starting one — the run's id, or `latest` for the project's most recent
   * resumable audit. The run keeps its snapshot, scope, model, language
   * packs and limits — a flag that names another input is a usage error — and
   * the tokens already spent count against `maxTokens`. `force` continues a
   * run whose heartbeat still looks live: only for a process the caller
   * knows is gone.
   */
  resume?: { selector: string; force?: boolean };
}

export interface AuditDeps {
  repoRoot: string;
  memory: Memory;
  codeMap: CodeMapProvider;
  factory: AgentSessionFactory;
  options?: AuditOptions;
  onProgress?: (event: FindEvent) => void;
}

export interface AuditUnitView {
  id: string;
  module: string;
  state: string;
  reason?: string;
  files: number;
  attempts: number;
}

/**
 * Reported findings that a deterministic pass suspects describe the same
 * underlying defect (same category + shared anchor path, or same entity with
 * mid-band claim similarity). Suspected only: nothing is merged or
 * suppressed — cross-module paraphrases need adjudication (P1) and
 * independent defects must stay independent.
 */
export interface SuspectedDuplicateGroup {
  representative: string;
  members: string[];
  reason: string;
}

export interface AuditOutcome {
  head: string;
  mode: "audit";
  snapshot: {
    commit: string;
    treeId: string;
    scopeVersion: number;
    plannerVersion: number;
    scope: { includePaths: string[]; skipGlobs: string[] };
  };
  coverage: CoverageSummary;
  units: AuditUnitView[];
  /** Deterministic same-defect suspects among reported findings (advisory). */
  suspectedDuplicates: SuspectedDuplicateGroup[];
  rounds: RoundInfo[];
  findings: FindingRow[];
  pendingFindings: FindingRow[];
  pendingCandidates: number;
  incomplete: boolean;
  incompleteReasons: string[];
  verificationErrors: number;
  uncertaintyReasons: Partial<Record<UncertaintyReason, number>>;
  stoppedBecause: string;
  /** ADR 0006 (default budget): the ceiling that ended the run, when a budget stop did (null otherwise). */
  budgetStop: { kind: BudgetCeilingKind; reason: string } | null;
  estimatedTokens: number;
  usage?: SessionUsage;
  usageComplete: boolean;
  durationMs: number;
  runId: string;
  /** Null when the run reported without a findings cap (#57). */
  maxFindings: number | null;
  /** Effective threshold (0 when off) alongside `lowConfidenceFindings`. */
  minConfidence: number;
  /** Confirmed findings with confidence < minConfidence (bucketing only — they stay in `findings`). */
  lowConfidenceFindings: FindingRow[];
  runVerdict: RunVerdict;
  plugins: ActivePack[];
  transcriptDir?: string;
  /** ADR 0029 Part II: this invocation continued an earlier segment of the run (`--resume`); false for a run that started here. */
  resumed: boolean;
  /** The stop policy the run ran under, every segment together — what a resume inherits and the next raise starts from. */
  limits: RunLimits;
}

export async function auditIssues(deps: AuditDeps): Promise<AuditOutcome> {
  const flags = deps.options ?? {};
  // --resume (ADR 0029 Part II): which run to continue, and whether it may be
  // continued at all, is decided before anything else. Refused here, nothing
  // was written and no session exists; accepted, the run's own recorded
  // options stand under the flags.
  const resume = flags.resume
    ? await resolveResume<AuditCheckpoint>(deps.memory, {
      selector: flags.resume.selector, mode: "audit", repoRoot: deps.repoRoot, force: flags.resume.force === true,
      overrides: {
        maxTokens: flags.maxTokens, maxFindings: flags.maxFindings,
        maxVerificationsPerRound: flags.maxVerificationsPerRound, verifyConcurrency: flags.verifyConcurrency, minConfidence: flags.minConfidence,
      },
      given: { head: flags.head, model: flags.model, verifierModel: flags.verifierModel },
    })
    : null;
  if (resume && !isAuditLoopState(resume.checkpoint.loop)) {
    throw new ResumeRefusedError(`run ${resume.run.id} has a checkpoint this pir cannot continue: its record of the audit's progress is not one this build knows how to read — start a new audit`);
  }
  const target = resume ? auditTargetOf(resume.run) : null;
  if (resume && target) {
    // The scope is the run's own: a resume audits what the run audited. Given, it must select what the recorded scope selects — paths as the snapshot builder normalizes them (`src/a/`, `./src/a` and `src/a`; `.` and none), either order, and the skip globs as a set (dogfood F-377); a scope flag left out is inherited.
    const given = { includePaths: flags.includePaths ?? [], skipGlobs: flags.skipGlobs ?? [] };
    if ((given.includePaths.length > 0 && includeScopeKey(given.includePaths) !== includeScopeKey(target.scope.includePaths))
      || (given.skipGlobs.length > 0 && scopeSetKey(given.skipGlobs) !== scopeSetKey(target.scope.skipGlobs))) {
      throw new ResumeRefusedError(`the audit's scope differs: run ${resume.run.id} audits ${describeScope(target.scope)}, the request names ${describeScope(given)} — a resume audits the run's own scope`);
    }
  }
  const options = resume ? resumedAuditOptions(flags, resume) : flags;
  const maxFindings = options.maxFindings === null ? null : positiveInteger(options.maxFindings ?? DEFAULT_MAX_FINDINGS, "maxFindings");
  const maxVerifications = positiveInteger(options.maxVerificationsPerRound ?? DEFAULT_MAX_VERIFICATIONS, "maxVerificationsPerRound");
  const verifyConcurrency = verifyConcurrencyOption(options.verifyConcurrency, "verifyConcurrency");
  const minConfidence = minConfidenceOption(options.minConfidence, "minConfidence");
  const maxUnitAttempts = DEFAULT_MAX_UNIT_ATTEMPTS;
  // Budget scope: audit keeps the pre-budget semantics — no default ceiling, only an
  // explicit --max-tokens ("unlimited"/null removes it like an absent flag). A
  // resumed run continues its accounting under the run's own ceiling — or the
  // raise — so what it already spent counts.
  const maxTokens = options.maxTokens == null ? null : positiveInteger(options.maxTokens, "maxTokens");
  const maxWallClockMs = options.maxWallClockMs === undefined ? undefined : positiveInteger(options.maxWallClockMs, "maxWallClockMs");
  const budget = resume
    ? Budget.restore(resume.checkpoint.budget, { maxRounds: Number.MAX_SAFE_INTEGER, maxTokens: maxTokens ?? undefined, maxWallClockMs })
    : new Budget({ maxRounds: Number.MAX_SAFE_INTEGER, maxTokens: maxTokens ?? undefined, maxWallClockMs });

  const head = options.head ?? (await getHeadCommit(deps.repoRoot));
  const snapshot = await buildRepoSnapshot(deps.repoRoot, head, {
    includePaths: resume && target ? target.scope.includePaths : options.includePaths ?? [],
    skipGlobs: resume && target ? target.scope.skipGlobs : options.skipGlobs ?? [],
  });
  const plan = await planAuditUnits(snapshot);
  const persistedUnits = resume ? deps.memory.audit.units(resume.run.id) : [];
  if (resume && target) {
    // The rebuilt snapshot and plan must be the run's own: a different tree or
    // scope version, or a planner that now plans differently, would make the
    // ledger rows and the unit ids the resume reads describe another plan.
    if (snapshot.treeId !== target.treeId || snapshot.scopeVersion !== target.scopeVersion) {
      throw new ResumeRefusedError(`run ${resume.run.id} audited tree ${target.treeId.slice(0, 10)} of ${target.commit.slice(0, 10)}; this repository resolves tree ${snapshot.treeId.slice(0, 10)} — a resume audits the run's own snapshot`);
    }
    if (PLANNER_VERSION !== target.plannerVersion) {
      throw new ResumeRefusedError(`run ${resume.run.id} was planned by audit planner version ${target.plannerVersion}; this pir plans version ${PLANNER_VERSION} — a resume continues the run's own plan, so start a new audit`);
    }
    const planned = new Set(plan.units.map((unit) => unit.id));
    const stray = persistedUnits.find((row) => !planned.has(row.unitId));
    if (stray) {
      throw new ResumeRefusedError(`run ${resume.run.id} has progress for unit ${stray.unitId}, which this plan does not contain — a resume continues the run's own plan`);
    }
  }
  const ledger = resume
    ? CoverageLedger.restore(snapshot, plan.rangesByFile, plan.units, persistedUnits)
    : new CoverageLedger(snapshot, plan.rangesByFile, plan.units);
  // A unit interrupted on its last allowed attempt has none left: the resumed segment does not run it again, and from here on it is a failed one, as a unit whose last attempt failed is (dogfood F-376). Its row is written once the reopen has taken the run.
  const spent = resume
    ? persistedUnits.filter((row) => (row.state === "pending" || row.state === "in-progress") && row.attempts >= maxUnitAttempts)
    : [];
  for (const row of spent) ledger.markUnit(row.unitId, "failed", `interrupted on its last attempt (${row.attempts}/${maxUnitAttempts})`);
  const inScopeFiles = snapshot.entries.filter((entry) => entry.selection === "selected").length;
  if (inScopeFiles === 0) {
    throw new AuditScopeError("audit scope is empty: no committed files selected (check --path/--skip)");
  }
  if (plan.units.length === 0) {
    throw new AuditScopeError(
      `audit scope has ${inScopeFiles} selected file(s) but none are reviewable text (binary/oversized/submodule entries cannot be audited); refine --path/--skip`,
    );
  }
  deps.onProgress?.({ type: "info", message: `snapshot ${snapshot.commit.slice(0, 10)}: ${inScopeFiles} files in scope, ${plan.units.length} units` });

  // One run, one row: a resumed segment continues the run's own row, reopened below once every check has passed.
  const run = resume ? resume.run : deps.memory.findings.createRun({ base: null, head, mode: "audit" });
  if (!resume) {
    // Target first, ledger as it happens: mid-run observers (a second serve
    // request, an operator with sqlite) see scope + progress instead of a
    // running row with nothing else (#38).
    deps.memory.audit.beginRun(run.id, {
      commit: snapshot.commit, treeId: snapshot.treeId, scopeVersion: snapshot.scopeVersion,
      plannerVersion: PLANNER_VERSION, scope: snapshot.scope,
    });
  }
  // An audit's rows are its candidate and verdict lists (ADR 0029 Part II): a resumed run rebuilds its review state from them.
  const restoredRows = resume ? deps.memory.findings.listByRun(run.id) : [];
  const state = resume
    ? restoredAuditState(head, resume.checkpoint.loop.review, restoredRows, deps.memory)
    : createReviewState("(snapshot)", head, Number.MAX_SAFE_INTEGER);
  const transcriptDir = transcriptsEnabled() ? runTranscriptDir(deps.memory.store.dbPath, run.id) : undefined;
  // A resumed run reports the whole run: its first segment's start, and the time every segment was active.
  const startedAtMs = resume ? resume.checkpoint.startedAt : Date.now();
  // Retry lines from sessions (ADR 0028) go straight to the caller; the local onProgress below would re-emit their run event.
  // The heartbeat beats inside a long session too, not only between units: it is what tells a live run from a dead process's `running` row — but only once this process holds the row (a resumed segment's heartbeat waits for its reopen).
  let holdsRun = resume === null;
  const sink = createRunEventSink(run.id, deps.memory.identity.projectId, {
    onInfo: (message) => deps.onProgress?.({ type: "info", message }),
    onHeartbeat: () => { if (holdsRun) deps.memory.findings.touchRun(run.id); },
  });
  // Transcript references of earlier segments come first; this segment appends its own.
  const sessionFiles: RunSessionRef[] = resume ? [...resume.checkpoint.sessions] : [];
  // Where this segment's refs start: only they are mapped to finding ids at the end — an earlier segment's refs already carry theirs, computed with its own runtime ids.
  const segmentSessionStart = sessionFiles.length;
  if (!resume) sink.runStarted({ mode: "audit", base: null, head, model: options.model ?? null });
  const onProgress = (event: FindEvent): void => {
    deps.onProgress?.(event);
    sink.progress({
      phase: event.type,
      message: event.message,
      ...(event.round !== undefined ? { round: event.round } : {}),
      ...(event.type === "round-end" ? { roundInfo: state.rounds[state.rounds.length - 1] } : {}),
    });
  };
  if (transcriptDir) onProgress({ type: "info", message: `transcripts: ${transcriptDir}` });

  const toolCtx: ToolContext = { repoRoot: deps.repoRoot, headCommit: snapshot.commit, codeMap: deps.codeMap, memory: deps.memory };
  const languagePacks = await resolveLanguagePacks({
    repoRoot: deps.repoRoot,
    headCommit: snapshot.commit,
    // Same "off bypasses the packs directory" contract as the review flow.
    packs: options.pluginMode === "off" ? [] : loadBuiltInPacks(),
    selection: { mode: options.pluginMode ?? "auto", manual: options.manualPlugins ?? [] },
    mode: "audit",
  });
  // Audit sessions receive only packs with audit-aware guidance variants;
  // change-mode guidance assumes diff attribution and is withheld (empty render).
  if (languagePacks.active.length > 0) {
    onProgress({
      type: "info",
      message: languagePacks.reviewerGuidance || languagePacks.verifierGuidance
        ? `language packs: ${languagePacks.active.map((p) => `${p.name}@${p.version}`).join(", ")} (audit guidance)`
        : `language packs detected (${languagePacks.active.map((p) => p.name).join(", ")}); no audit-aware guidance yet, withheld`,
    });
  }

  const queue: ReviewWorkUnit[] = resume ? resumedAuditQueue(plan.units, persistedUnits, maxUnitAttempts) : [...plan.units];
  const attempts = new Map<string, number>(persistedUnits.map((row) => [row.unitId, row.attempts]));
  const unitSummaries = new Map<string, string>(resume ? Object.entries(resume.checkpoint.loop.unitSummaries) : []);
  const errors = resume
    ? { verificationErrors: resume.checkpoint.loop.errors.verificationErrors, uncertaintyReasons: { ...resume.checkpoint.loop.errors.uncertaintyReasons } }
    : { verificationErrors: 0, uncertaintyReasons: {} as Partial<Record<UncertaintyReason, number>> };
  let stoppedBecause = "audit discovery complete";
  // Checkpoint persistence: candidates become durable rows as soon as their
  // discovery session ends; verdicts update the same row, never a re-insert.
  // Keyed by displayId because applyVerdict spreads candidates into new objects.
  // A resumed run seeds the map with the rows its earlier segments wrote.
  const rowByCandidate = new Map<string, FindingRow>(restoredRows.map((row) => [row.displayId, row]));
  // Collector id by durable project id. applyVerdict creates new verified
  // objects, so object identity cannot carry the transcript id through the drain.
  const runtimeIds = new Map<string, string>();
  const persistCandidates = (candidates: CandidateFinding[]): void => {
    for (const candidate of candidates) {
      const row = deps.memory.findings.insert({ ...candidate, status: "candidate", memoryMatches: [] }, run.id);
      // Audit candidates arrive with collector ids (F-Rn) but receive durable
      // project-scoped ids here. Preserve the transcript id for findingIdMap.
      if (candidate.displayId !== undefined) runtimeIds.set(row.displayId, candidate.displayId);
      candidate.displayId = row.displayId;
      rowByCandidate.set(row.displayId, row);
    }
  };
  const persistVerified = (finding: VerifiedFinding): FindingRow => {
    const row = finding.displayId ? rowByCandidate.get(finding.displayId) : undefined;
    if (row) {
      // A row that already carries a verdict stands as it is (ADR 0029): an
      // earlier segment of this run wrote it, and between the segments the
      // user may have decided it with `pir feedback`.
      if (row.status === "candidate") {
        const updated = deps.memory.findings.updateVerified(row.id, finding);
        if (updated) return updated;
      }
      return row;
    }
    return deps.memory.findings.insert(finding, run.id);
  };
  // Durable unit progress (#38): every ledger transition is upserted as it
  // happens, so a multi-day audit is observable (and survives a kill) instead
  // of surfacing its ledger once at finishRun.
  const persistUnit = (unitId: string): void => {
    const unit = ledger.unitRecords().find((candidate) => candidate.unitId === unitId);
    if (!unit) return;
    const owned = new Set(unit.ownedPaths);
    deps.memory.audit.upsertProgress(run.id, {
      units: [{
        unitId: unit.unitId, state: unit.state, ...(unit.reason ? { reason: unit.reason } : {}),
        files: unit.ownedPaths.length, attempts: attempts.get(unit.unitId) ?? 0,
      }],
      files: ledger.fileRecords().filter((file) => owned.has(file.path)).map((file) => ({
        path: file.path, blobId: file.blobId, state: file.state,
        ...(file.reason ? { reason: file.reason } : {}),
        rangesTotal: file.rangesTotal, rangesReviewed: file.rangesReviewed,
      })),
    });
  };
  const markUnit = (unitId: string, state: Parameters<CoverageLedger["markUnit"]>[1], reason?: string): void => {
    ledger.markUnit(unitId, state, reason);
    persistUnit(unitId);
  };
  // Run checkpoint (run-checkpoint.ts): the latest safe point a `--resume` may
  // continue from, rewritten at every round boundary and at every terminal
  // path. An audit's findings and its ledger are rows already; what only the
  // checkpoint keeps is the loop's own carry-over.
  const identity = captureRunIdentity({
    mode: "audit", base: null, head: snapshot.commit, model: options.model, verifierModel: options.verifierModel, plugins: languagePacks.active,
  });
  const limits: RunLimits = {
    maxRounds: null, maxTokens, maxWallClockMs: maxWallClockMs ?? null, maxFindings,
    maxVerificationsPerRound: maxVerifications, verifyConcurrency, minConfidence,
  };
  // When this process took the run, and the segments that resumed it, this one included (ADR 0029).
  const segmentStartedAt = Date.now();
  const resumes: RunResumeRecord[] = resume
    ? [...resume.checkpoint.resumes, { startedAt: segmentStartedAt, limits, fromStoppedBecause: resume.checkpoint.stoppedBecause }]
    : [];
  const checkpointOf = (stoppedBecause: string | null): RunCheckpoint<AuditLoopState> => ({
    schemaVersion: RUN_CHECKPOINT_SCHEMA_VERSION,
    mode: "audit",
    identity,
    startedAt: run.startedAt,
    round: state.round,
    stoppedBecause,
    limits,
    options: { pluginMode: options.pluginMode ?? "auto", manualPlugins: options.manualPlugins ?? [] },
    resumes,
    budget: budget.snapshot(),
    sessions: sessionFiles,
    loop: {
      review: {
        round: state.round, dryRounds: state.dryRounds, focus: state.focus, priorSummary: state.priorSummary,
        investigationFeedback: state.investigationFeedback, rounds: state.rounds, stoppedBecause: state.stoppedBecause,
      },
      errors,
      unitSummaries: Object.fromEntries(unitSummaries),
    },
  });
  /** `resumable` is the store's own column: whether a resume may continue from this checkpoint at all. */
  const saveCheckpoint = (resumable: boolean, stoppedBecause: string | null): void => {
    deps.memory.checkpoints.save(run.id, checkpointOf(stoppedBecause), resumable);
  };

  if (resume) {
    // Every input the run's report rests on must be the run's own (resume.ts). This is the last check before the row says `running` again.
    const comparison = compareResumeIdentity(resume.checkpoint.identity, identity);
    if (comparison.mismatches.length > 0) {
      throw new ResumeRefusedError(
        `run ${run.id} cannot continue under these inputs — ${comparison.mismatches.join("; ")}. A resumed run keeps the inputs it started with; start a new audit with these`,
      );
    }
    // Nothing starts when nothing can be done: the loop's own stop reasons on the restored state, before the first session.
    const stop = auditLoopStop(state, budget, maxFindings);
    if (stop) {
      throw new ResumeRefusedError(wouldStopMessage(run.id, stop, {
        mode: "audit", stoppedBecause: stop, roundsUsed: state.round, limits,
        tokensSpent: budget.tokenEstimate, usageComplete: budget.usageComplete, reported: reportedCount(state),
      }));
    }
    // The one refusal that is none (dogfood F-343): an audit whose units are all done, on a row still `running`. Its process died after the last unit's checkpoint and before it wrote the run down; refused, the run could never be written down. The resumed segment runs no session — its loop stops at once — and the terminal path writes the run down.
    if (state.pending.length === 0 && queue.length === 0 && resume.run.status !== "running") {
      throw new ResumeRefusedError(`run ${run.id} has nothing a resume can continue: no work unit is left to schedule and no candidate awaits verification — start a new audit`);
    }
    // One process per run: the reopen takes the row only where no live heartbeat defends it and nothing wrote the run since it was read, and says so where either does (dogfood F-425) — the change review's rule, for an audit.
    const unchanged = (): boolean => deps.memory.checkpoints.isUnchanged(run.id, resume.checkpointText);
    if (!deps.memory.findings.reopenRun(run.id, flags.resume?.force === true ? null : Date.now() - RESUME_HEARTBEAT_STALE_MS, unchanged)) {
      if (!unchanged()) {
        throw new ResumeRefusedError(`run ${run.id} was written down since it was read — another process continued it; read it again with the same command to continue from where that left it`);
      }
      throw new ResumeRefusedError(`run ${run.id} looks live — its heartbeat is fresh, so another process may be continuing it; if the one that started it is gone, pass --resume-force`);
    }
    holdsRun = true;
    sink.runStarted({ mode: "audit", base: null, head, model: options.model ?? null });
    for (const row of spent) {
      persistUnit(row.unitId);
      onProgress({ type: "info", message: `unit ${row.unitId}: not run again — its last attempt (${row.attempts}/${maxUnitAttempts}) was interrupted, so it stands as failed` });
    }
    if (comparison.buildChanged) {
      onProgress({ type: "info", message: `pir was rebuilt since the run started (${comparison.buildChanged.from.slice(0, 12)} → ${comparison.buildChanged.to.slice(0, 12)}): the units that follow run on this build's prompts and code` });
    }
    onProgress({
      type: "info",
      message: `resuming run ${run.id} (segment ${resume.segment}): ${state.round} round(s) and ${formatTokens(budget.tokenEstimate, !budget.usageComplete)} tokens carried over; ${queue.length} unit(s) left to run, ${state.pending.length} candidate(s) to verify; it stopped because ${resume.checkpoint.stoppedBecause ?? "its process died"}; limits: ${describeLimits(limits)}`,
    });
  } else {
    // An audit's first safe point is the same one: a process that dies inside
    // its first unit leaves a checkpoint a resume continues from (no unit done
    // yet) instead of a running row nothing can continue (dogfood F-266).
    saveCheckpoint(true, null);
  }

  try {
    while (true) {
      const stop = auditLoopStop(state, budget, maxFindings);
      if (stop) {
        stoppedBecause = stop;
        break;
      }
      if (state.pending.length > 0) {
        state.round += 1;
        onProgress({ type: "round-start", round: state.round, message: `verification drain (round ${state.round})` });
        const verifiedBefore = state.verified.length;
        const drained = await drainVerifications(
          { factory: deps.factory, ctx: toolCtx, memory: deps.memory, model: options.model,
            verifierModel: options.verifierModel,
            verifierGuidance: languagePacks.verifierGuidance, transcriptDir, onProgress, round: state.round, audit: true,
            verifyConcurrency, sink, sessionFiles },
          state, budget, { maxVerifications, maxFindings }, errors,
        );
        for (const finding of state.verified.slice(verifiedBefore)) persistVerified(finding);
        state.rounds.push({
          round: state.round, candidates: 0, fresh: 0,
          confirmed: drained.confirmed, rejected: drained.rejected, uncertain: drained.uncertain, suppressed: drained.suppressed,
          pending: state.pending.length, reviewerRan: false, summary: "Verified queued candidates",
        });
        deps.memory.findings.touchRun(run.id);
        saveCheckpoint(true, null);
        onProgress({ type: "round-end", round: state.round, message: `verification drain: ${drained.confirmed} confirmed, ${drained.rejected} rejected, ${drained.uncertain} uncertain, ${state.pending.length} pending` });
        continue;
      }
      if (queue.length === 0) {
        stoppedBecause = ledger.allUnitsTerminal() ? "audit discovery complete" : "no further units schedulable";
        break;
      }

      const unit = queue.shift()!;
      const attempt = (attempts.get(unit.id) ?? 0) + 1;
      attempts.set(unit.id, attempt);
      // An attempt is spent from the moment its session opens, and the unit's
      // row is the only record of it. Written before the session, it outlives
      // a kill mid-session — no failure path runs then — and the resume counts
      // that attempt (dogfood F-405). Left to the attempt's end, a unit whose
      // session died every time had no row at all, and every resume ran it
      // again as a first attempt: the cap did not span the segments.
      markUnit(unit.id, "in-progress", `attempt ${attempt}/${maxUnitAttempts} in progress`);
      state.round += 1;
      const ownedPaths = [...new Set(unit.owned.map((range) => range.path))];
      onProgress({ type: "round-start", round: state.round, message: `unit ${unit.id} (${unit.module}) attempt ${attempt}/${maxUnitAttempts}: ${ownedPaths.length} files` });
      const memoryPack = buildMemoryPack(deps.memory, {
        changedPaths: [],
        focusPaths: ownedPaths,
        featureKeys: [], entityKeys: [], headCommit: snapshot.commit,
      });
      let result: ReviewerRoundResult;
      const reviewerFile = `reviewer-${unit.id}-a${attempt}.json`;
      if (transcriptDir) sessionFiles.push({ file: reviewerFile, transcriptFile: reviewerFile, sessionKind: "reviewer", round: state.round, unitId: unit.id, attempt });
      try {
        result = await runReviewerRound({
          factory: deps.factory, ctx: toolCtx, memoryPack: memoryPack.text, round: state.round,
          maxRounds: Number.MAX_SAFE_INTEGER, maxFindings, findingsRemaining: maxFindings === null ? null : maxFindings - reportedCount(state),
          verificationCapacity: maxVerifications, focus: state.focus,
          priorSummary: unitSummaries.get(unit.id),
          investigationFeedback: state.investigationFeedback, model: options.model,
          known: state.known,
          languageGuidance: languagePacks.reviewerGuidance,
          transcriptFile: transcriptDir ? path.join(transcriptDir, reviewerFile) : undefined,
          audit: { snapshot, unit, attempt, maxAttempts: maxUnitAttempts, unitsTotal: plan.units.length, unitsRemaining: queue.length },
          onSessionEvent: sink.session({
            sessionKind: "reviewer", role: "code reviewer", model: options.model,
            round: state.round, unitId: unit.id, attempt,
            ...(transcriptDir ? { transcriptFile: reviewerFile } : {}),
          }),
        });
      } catch (error) {
        if (error instanceof ReviewerRoundError) {
          const recovered = deduplicateCandidates(error.candidates, state.known).fresh;
          state.known.push(...recovered);
          state.pending.push(...recovered);
          persistCandidates(recovered);
          budget.chargeSession(error.usage, "reviewer", error.message);
          markUnit(unit.id, "failed", `reviewer session failed: ${error.message}`);
          state.rounds.push({
            round: state.round, candidates: error.candidates.length, fresh: recovered.length,
            confirmed: 0, rejected: 0, uncertain: 0, suppressed: 0, pending: state.pending.length,
            reviewerRan: true, summary: `reviewer failed on unit ${unit.id}: ${error.message}`,
          });
          saveCheckpoint(true, null);
          onProgress({ type: "round-end", round: state.round, message: `unit ${unit.id} failed: ${error.message}` });
          continue;
        }
        throw error;
      }      budget.chargeSession(result.usage, "reviewer", memoryPack.text, result.assistantText, result.summary);
      const dedup = deduplicateCandidates(result.candidates, state.known);
      state.known.push(...dedup.fresh);
      state.pending.push(...dedup.fresh);
      state.pending.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
      persistCandidates(dedup.fresh);

      // Unit completion: a valid finish requires pinned reads of every owned
      // file; otherwise the claim is rejected and the unit retried or blocked.
      const readPaths = new Set(result.readPaths ?? []);
      const unread = ownedPaths.filter((owned) => !readPaths.has(owned));
      const canRetry = attempt < maxUnitAttempts && !budget.exhausted() && (maxFindings === null || reportedCount(state) < maxFindings);
      if (unread.length > 0 && canRetry) {
        unitSummaries.set(unit.id, [
          unitSummaries.get(unit.id),
          `Previous attempt declared completion WITHOUT pinned reads of: ${unread.join(", ")}. Read those files before finishing.`,
        ].filter(Boolean).join("\n").slice(0, 6000));
        queue.unshift(unit);
        markUnit(unit.id, "in-progress", "completion claim without owned-file reads; retrying");
      } else if (unread.length > 0) {
        markUnit(unit.id, "blocked", `completion claimed without pinned reads of: ${unread.join(", ")}`);
      } else if (result.needsMoreRounds && canRetry) {
        unitSummaries.set(unit.id, [
          result.summary,
          ...(result.coverage ?? []).map((s) => `Covered: ${s}`),
          ...(result.unresolvedQuestions ?? []).map((s) => `Unresolved: ${s}`),
        ].join("\n").slice(0, 6000));
        queue.unshift(unit);
        markUnit(unit.id, "in-progress", "reviewer requested another pass");
      } else {
        markUnit(unit.id, "reviewed");
      }

      state.rounds.push({
        round: state.round, candidates: result.candidates.length, fresh: dedup.fresh.length,
        confirmed: 0, rejected: 0, uncertain: 0, suppressed: 0, pending: state.pending.length,
        reviewerRan: true, summary: `unit ${unit.id} (${unit.module}): ${result.summary}`,
      });
      expandFrontier(state, result, []);
      saveCheckpoint(true, null);
      onProgress({ type: "round-end", round: state.round, message: `unit ${unit.id}: ${dedup.fresh.length} new candidates, ${state.pending.length} pending verification` });
    }
  } catch (error) {
    // As for a change review (dogfood F-331): the unit attempt or drain that failed left no round record, and a resume schedules it again under its own number — the counter the checkpoint, the row and the event carry is the rounds that completed.
    state.round = state.rounds.length;
    const failureMessage = error instanceof Error ? error.message : String(error);
    // The verdicts still in flight, the run row and the checkpoint land in
    // one commit: a resume reads them as a pair.
    deps.memory.store.transaction(() => {
      const failureRows = state.verified.map((finding) => persistVerified(finding));
      const pendingRows = state.pending
        .map((candidate) => candidate.displayId ? rowByCandidate.get(candidate.displayId) : undefined)
        .filter((row): row is FindingRow => row !== undefined);
      mapSessionFindingIds(sessionFiles.slice(segmentSessionStart), [...failureRows, ...pendingRows], [...state.verified, ...state.pending], runtimeIds);
      deps.memory.findings.finishRun(run.id, {
        rounds: state.round, candidates: state.known.length,
        confirmed: state.verified.filter((f) => f.status === "confirmed").length,
        rejected: state.verified.filter((f) => f.status === "rejected").length,
        uncertain: state.verified.filter((f) => f.status === "uncertain").length,
        status: "failed", notes: failureMessage,
      });
      // A failed audit is resumable while its ledger and its rows say there is work to pick up — a unit to schedule, a candidate to verify — and is written not resumable when a failure after the last of it left none, so `latest` passes it over (dogfood F-378).
      saveCheckpoint(auditHasResumableWork(state.pending.length, ledger.unitRecords(), attempts, maxUnitAttempts), failureMessage);
    }, { immediate: true });
    // A failed audit still leaves its authoritative ledger: how far it got is
    // the first question any post-mortem asks (#38).
    deps.memory.audit.persistRunState(run.id, {
      snapshot: { commit: snapshot.commit, treeId: snapshot.treeId, scopeVersion: snapshot.scopeVersion, plannerVersion: PLANNER_VERSION, scope: snapshot.scope },
      coverage: ledger.summary(),
      units: ledger.unitRecords().map((unit) => ({
        unitId: unit.unitId, state: unit.state, ...(unit.reason ? { reason: unit.reason } : {}),
        files: unit.ownedPaths.length, attempts: attempts.get(unit.unitId) ?? 0,
      })),
      files: ledger.fileRecords(),
    });
    // The run's duration, segments together, as the manifest beside it says (dogfood F-296).
    sink.runEnded({
      status: "failed", stoppedBecause: failureMessage, durationMs: budget.totalDurationMs,
      ...(budget.usage ? { usage: budget.usage } : {}),
      counts: runCounts(state), findings: summarizeFindings([...state.verified, ...state.pending]),
    });
    writeRunManifest(transcriptDir, {
      schemaVersion: 1, runId: run.id, projectId: deps.memory.identity.projectId, mode: "audit", status: "failed",
      base: null, head, model: options.model ?? null, verifierModel: options.verifierModel ?? null, startedAt: startedAtMs, finishedAt: Date.now(),
      stoppedBecause: failureMessage, incomplete: true, runVerdict: computeRunVerdict(state),
      maxFindings, maxFindingsMode: maxFindings === null ? "unlimited" : "capped", rounds: state.rounds,
      plugins: languagePacks.active, sessions: sessionFiles,
      ...(budget.usage ? { usage: budget.usage } : {}),
      durationMs: budget.totalDurationMs, estimatedTokens: budget.tokenEstimate,
      ...(resumes.length > 0 ? { resumes } : {}),
    });
    throw error;
  }

  const coverage = ledger.summary();
  const persisted = state.verified.map((finding) => persistVerified(finding));
  const incompleteReasons: string[] = [];
  if (state.pending.length > 0) incompleteReasons.push(`${state.pending.length} candidates await verification`);
  if (errors.verificationErrors > 0) incompleteReasons.push(`${errors.verificationErrors} verification errors`);
  if (coverage.filesPartial > 0) incompleteReasons.push(`${coverage.filesPartial} files partially reviewed`);
  if (coverage.filesUnreviewed > 0) incompleteReasons.push(`${coverage.filesUnreviewed} files unreviewed`);
  if (coverage.filesBlocked > 0) incompleteReasons.push(`${coverage.filesBlocked} files blocked`);
  if (coverage.filesFailed > 0) incompleteReasons.push(`${coverage.filesFailed} files failed`);
  const incomplete = incompleteReasons.length > 0;
  await deps.memory.audit.persistRunState(run.id, {
    snapshot: { commit: snapshot.commit, treeId: snapshot.treeId, scopeVersion: snapshot.scopeVersion, plannerVersion: PLANNER_VERSION, scope: snapshot.scope },
    coverage,
    units: ledger.unitRecords().map((unit) => ({
      unitId: unit.unitId, state: unit.state, ...(unit.reason ? { reason: unit.reason } : {}),
      files: unit.ownedPaths.length, attempts: attempts.get(unit.unitId) ?? 0,
    })),
    files: ledger.fileRecords(),
  });
  onProgress({ type: "done", message: `stopped: ${stoppedBecause}; coverage ${coverage.filesReviewed}/${coverage.filesInScope} reviewed, ${state.pending.length} pending` });
  const unitViews: AuditUnitView[] = ledger.unitRecords().map((unit) => ({
    id: unit.unitId,
    module: plan.units.find((planned) => planned.id === unit.unitId)?.module ?? "",
    state: unit.state,
    ...(unit.reason ? { reason: unit.reason } : {}),
    files: unit.ownedPaths.length,
    attempts: attempts.get(unit.unitId) ?? 0,
  }));
  const suspectedDuplicates = suspectCrossUnitDuplicates(state.verified);
  const pendingFindings = state.pending
    .map((candidate) => (candidate.displayId ? rowByCandidate.get(candidate.displayId) : undefined))
    .filter((row): row is FindingRow => row !== undefined);
  mapSessionFindingIds(sessionFiles.slice(segmentSessionStart), [...persisted, ...pendingFindings], [...state.verified, ...state.pending], runtimeIds);
  // The run row and the checkpoint land in one commit, after the transcript
  // refs carry their finding ids: a resume reads them as a pair, and carries
  // those refs on. An incomplete audit can be resumed from here when a resume
  // would have something to do — a queued candidate, or a unit it would
  // schedule (ADR 0029 Part II); one whose units all finished, blocked or
  // failed past the cap has nothing to continue.
  const resumable = incomplete && auditHasResumableWork(state.pending.length, ledger.unitRecords(), attempts, maxUnitAttempts);
  deps.memory.store.transaction(() => {
    deps.memory.findings.finishRun(run.id, {
      rounds: state.round, candidates: state.known.length,
      confirmed: state.verified.filter((f) => f.status === "confirmed").length,
      rejected: state.verified.filter((f) => f.status === "rejected").length,
      uncertain: state.verified.filter((f) => f.status === "uncertain").length,
      status: incomplete ? "incomplete" : "completed",
      notes: `${stoppedBecause}; ${incompleteReasons.join("; ") || "full scope reviewed"}`,
    });
    saveCheckpoint(resumable, stoppedBecause);
  }, { immediate: true });
  const runVerdict = computeRunVerdict(state);
  const lowConfidenceFindings = lowConfidenceRows(persisted, minConfidence);
  // ADR 0006 (default budget): audit has no default ceiling, but an explicit --max-tokens
  // (or the wall clock) that ends the run is recorded the same way find's is.
  const auditCeiling = budget.ceilingHit();
  const budgetStop = auditCeiling && auditCeiling.reason === stoppedBecause ? { kind: auditCeiling.kind, reason: auditCeiling.reason } : null;
  sink.runEnded({
    status: incomplete ? "incomplete" : "completed",
    stoppedBecause,
    durationMs: budget.totalDurationMs,
    ...(budget.usage ? { usage: budget.usage } : {}),
    counts: runCounts(state),
    findings: summarizeFindings([...persisted, ...pendingFindings]),
  });
  writeRunManifest(transcriptDir, {
    schemaVersion: 1, runId: run.id, projectId: deps.memory.identity.projectId, mode: "audit",
    status: incomplete ? "incomplete" : "completed",
    base: null, head: snapshot.commit, model: options.model ?? null, verifierModel: options.verifierModel ?? null,
    startedAt: startedAtMs, finishedAt: Date.now(),
    stoppedBecause, budgetStop, incomplete, runVerdict,
    maxFindings, maxFindingsMode: maxFindings === null ? "unlimited" : "capped", rounds: state.rounds,
    plugins: languagePacks.active, sessions: sessionFiles,
    ...(budget.usage ? { usage: budget.usage } : {}),
    durationMs: budget.totalDurationMs, estimatedTokens: budget.tokenEstimate,
    coverage, units: unitViews,
    ...(resumes.length > 0 ? { resumes } : {}),
  });
  return {
    head: snapshot.commit,
    mode: "audit",
    snapshot: {
      commit: snapshot.commit, treeId: snapshot.treeId, scopeVersion: snapshot.scopeVersion,
      plannerVersion: PLANNER_VERSION, scope: snapshot.scope,
    },
    coverage,
    units: unitViews,
    suspectedDuplicates,
    rounds: state.rounds,
    findings: persisted,
    pendingFindings,
    pendingCandidates: state.pending.length,
    incomplete,
    incompleteReasons,
    verificationErrors: errors.verificationErrors,
    uncertaintyReasons: errors.uncertaintyReasons,
    stoppedBecause, budgetStop,
    estimatedTokens: budget.tokenEstimate,
    usage: budget.usage,
    usageComplete: budget.usageComplete,
    durationMs: budget.totalDurationMs,
    runId: run.id,
    maxFindings,
    minConfidence, lowConfidenceFindings, runVerdict,
    plugins: languagePacks.active,
    resumed: resume !== null,
    limits,
    ...(transcriptDir ? { transcriptDir } : {}),
  };
}

/**
 * Deterministic duplicate suspects among reported findings: same category
 * plus a shared anchor path, or same entityKey with claim similarity in the
 * 0.5–0.82 band that the exact dedup deliberately does NOT merge. Advisory
 * output only — merging paraphrases across modules needs adjudication and
 * must never suppress an independent defect.
 */
function suspectCrossUnitDuplicates(reported: VerifiedFinding[]): SuspectedDuplicateGroup[] {
  const REPORTED_SET = new Set(["confirmed", "uncertain"]);
  const items = reported.filter((finding) => REPORTED_SET.has(finding.status));
  const groups: SuspectedDuplicateGroup[] = [];
  const assigned = new Set<string>();
  const keyOf = (finding: VerifiedFinding): string => `${finding.identity.fingerprint}:${finding.displayId ?? ""}`;
  for (let i = 0; i < items.length; i++) {
    const anchor = items[i]!;
    if (assigned.has(keyOf(anchor))) continue;
    const members: string[] = [];
    let reason = "";
    for (let j = i + 1; j < items.length; j++) {
      const other = items[j]!;
      if (assigned.has(keyOf(other)) || other.category !== anchor.category) continue;
      const sharedPath = anchor.anchors.some((a) => other.anchors.some((b) => a.path === b.path));
      const sameEntity = !!anchor.entityKey && anchor.entityKey === other.entityKey;
      const similarity = sameEntity
        ? claimSimilarity(anchor.identity.normalizedClaim, other.identity.normalizedClaim)
        : 0;
      if (sharedPath || (sameEntity && similarity >= 0.5)) {
        members.push(other.displayId ?? other.identity.fingerprint.slice(0, 8));
        assigned.add(keyOf(other));
        reason ||= sharedPath
          ? "same category and shared anchor path"
          : `same entity, claim similarity ${similarity.toFixed(2)}`;
      }
    }
    if (members.length > 0) {
      assigned.add(keyOf(anchor));
      groups.push({
        representative: anchor.displayId ?? anchor.identity.fingerprint.slice(0, 8),
        members,
        reason,
      });
    }
  }
  return groups;
}
