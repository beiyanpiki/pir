import { readPiStartupModel } from "../agents/pi-models.js";
import type { CandidateFinding, UncertaintyReason, VerifiedFinding } from "../findings/types.js";
import type { RunSessionRef } from "../observability/run-events.js";
import { buildIdentity, type BuildIdentity } from "./build-identity.js";
import type { BudgetSnapshot } from "./budget.js";
import type { ChangeCoverageSnapshot } from "./change-coverage.js";
import type { SliceFailure } from "./change-slices.js";
import type { ActivePack } from "../plugins/index.js";
import type { RoundInfo } from "./review-state.js";

/**
 * Run checkpoints: what a later `--resume` needs to continue an interrupted
 * run from its next round, as one JSON payload per run.
 *
 * The supervisor writes a checkpoint at every round boundary and at every
 * terminal path, so the stored row is always the latest safe point to
 * continue from. Two rules shape what goes in:
 *
 * - Everything the next round reads that nothing else persists is here: the
 *   reviewer's carry-over (the last summary, the focus, the verifier
 *   feedback), the loop's own counters, the coverage ledger, the budget
 *   spent, and the limits and options a resume inherits.
 * - A change review's candidates are here in full. Their rows are written
 *   only when the run ends, and a row cannot rebuild a candidate: the
 *   normalized claim and trigger that dedup reads are not stored. An audit
 *   needs none of this — its candidates are rows the moment they are found.
 */

export const RUN_CHECKPOINT_SCHEMA_VERSION = 1;

/**
 * The inputs a resume must find unchanged, as they were when the run
 * started. Compared field by field; the stop policy is deliberately absent —
 * limits change where a run stops, not what its rounds produced.
 */
export interface RunIdentity {
  mode: "change" | "audit";
  base: string | null;
  head: string;
  /** The model sessions were asked for, after the flag > PIR_MODEL > pi-settings precedence; null when the SDK's own default applies. */
  model: string | null;
  verifierModel: string | null;
  /** The pi startup thinking level sessions ran with; null when pi settings name none. */
  thinking: string | null;
  /** Active language packs as `name@version`, plus `:activation` for a change review, whose guidance depends on how a pack activated. */
  plugins: string[];
  /** Canonical hash of the applied project rules; change mode only. */
  projectRulesHash: string | null;
  /**
   * The rules came from an explicit `--rule` flag, which a resume has to
   * repeat; the repository's and the user's own rule files resolve again by
   * themselves. Absent in checkpoints written before it was recorded.
   */
  ruleFlag?: boolean;
  /** Canonical sha256 of the user background; change mode only — never its text. */
  backgroundSha256: string | null;
  build: BuildIdentity;
}

/** The stop policy a run ran under. A resume inherits it unless it overrides a field. */
export interface RunLimits {
  /** Rounds the loop may run in total; null when the mode has no round limit (audit). */
  maxRounds: number | null;
  /** The explicit whole-run token ceiling; null for none or "unlimited". */
  maxTokens: number | null;
  maxWallClockMs: number | null;
  /** The cap on reported findings; null for none or "unlimited". */
  maxFindings: number | null;
  maxVerificationsPerRound: number;
  verifyConcurrency: number;
  minConfidence: number;
}

/** Options that are neither identity nor stop policy; a resume inherits them. */
export interface RunOptions {
  angles?: string[];
  slices?: "auto" | "off";
  pluginMode?: "auto" | "manual" | "off";
  manualPlugins?: string[];
}

/** One earlier segment that resumed the run. */
export interface RunResumeRecord {
  startedAt: number;
  /** The limits that segment ran under. */
  limits: RunLimits;
  /** Why the segment before it ended; null when that process died without a verdict. */
  fromStoppedBecause: string | null;
}

/** The part of the review state a checkpoint keeps verbatim. */
export interface ReviewStateSnapshot {
  round: number;
  dryRounds: number;
  focus: string[];
  priorSummary: string | undefined;
  investigationFeedback: string[];
  rounds: RoundInfo[];
  stoppedBecause: string | null;
}

export interface VerificationErrorCounts {
  verificationErrors: number;
  uncertaintyReasons: Partial<Record<UncertaintyReason, number>>;
}

/** A candidate as the loop held it, with the row that carries it once there is one. */
export type StoredCandidate = CandidateFinding & { rowId?: string };
export type StoredVerified = VerifiedFinding & { rowId?: string };

/** One entry of the unverified queue: the candidate's place in `known`, and its row once it has one. */
export interface PendingRef {
  index: number;
  rowId?: string;
}

export interface FindLoopState {
  /** Whether discovery still has more to investigate — the next round's gate. */
  needsReview: boolean;
  /** Coverage passes scheduled so far; a resumed run numbers its next pass after them. */
  coveragePasses: number;
  /** Slices of the round-1 fan-out whose review did not complete; they keep the run incomplete. */
  sliceFailures: SliceFailure[];
  review: ReviewStateSnapshot;
  errors: VerificationErrorCounts;
  /** Every candidate ever collected, in `known` order — the dedup baseline. */
  known: StoredCandidate[];
  /** The unverified queue, as places in `known`: the same objects, so a restored queue lands by identity as before. */
  pending: PendingRef[];
  verified: StoredVerified[];
  /**
   * Queued candidates a user decided against between segments: out of the
   * queue and of the report, they keep their ids in the transcripts of the
   * segments that recorded them (dogfood F-322). They travel in the
   * checkpoint, or a later segment — restoring a queue without them — would
   * remap those transcripts without them (dogfood F-469). Absent in
   * checkpoints written before they were recorded.
   */
  decided?: StoredCandidate[];
  changeCoverage: ChangeCoverageSnapshot;
}

export interface AuditLoopState {
  review: ReviewStateSnapshot;
  errors: VerificationErrorCounts;
  /** What a unit's retry is told about its previous attempt, by unit id. */
  unitSummaries: Record<string, string>;
}

export interface RunCheckpoint<S extends FindLoopState | AuditLoopState = FindLoopState | AuditLoopState> {
  schemaVersion: typeof RUN_CHECKPOINT_SCHEMA_VERSION;
  mode: "change" | "audit";
  /** The inputs the run started under; a resume compares its own against them. */
  identity: RunIdentity;
  /** When the run first started; a resume keeps it. */
  startedAt: number;
  /** Rounds consumed when the checkpoint was written. */
  round: number;
  /** Why the segment that wrote this checkpoint ended: null while the run is going, and when its process died. */
  stoppedBecause: string | null;
  /** The stop policy in force; a resume inherits it unless it overrides a field. */
  limits: RunLimits;
  options: RunOptions;
  /** Earlier resumed segments, oldest first. */
  resumes: RunResumeRecord[];
  budget: BudgetSnapshot;
  /** Transcript references of earlier segments; a resumed segment appends its own. */
  sessions: RunSessionRef[];
  /** The loop's own state, by mode. */
  loop: S;
}

/**
 * The model spec a run's sessions resolve, by the precedence the session
 * factory applies: the flag, then PIR_MODEL, then pi's startup settings. A
 * config-file model reaches this as PIR_MODEL.
 */
export function requestedModelSpec(model: string | undefined): string | null {
  return model ?? process.env.PIR_MODEL ?? readPiStartupModel().modelSpec ?? null;
}

/** Record a run's identity as its first session is about to start. */
export function captureRunIdentity(input: {
  mode: "change" | "audit";
  base: string | null;
  head: string;
  model: string | undefined;
  verifierModel: string | undefined;
  plugins: ActivePack[];
  projectRulesHash?: string | null;
  ruleFlag?: boolean;
  backgroundSha256?: string | null;
}): RunIdentity {
  return {
    mode: input.mode,
    base: input.base,
    head: input.head,
    model: requestedModelSpec(input.model),
    verifierModel: input.verifierModel ?? null,
    thinking: readPiStartupModel().thinking ?? null,
    plugins: input.plugins.map((pack) => `${pack.name}@${pack.version}${input.mode === "change" ? `:${pack.activation}` : ""}`),
    projectRulesHash: input.projectRulesHash ?? null,
    ...(input.ruleFlag === undefined ? {} : { ruleFlag: input.ruleFlag }),
    backgroundSha256: input.backgroundSha256 ?? null,
    build: buildIdentity(),
  };
}

/**
 * Enough of a stored payload's shape to read it without assuming anything:
 * the resume path checks the parts it goes on to use. A payload written by
 * another schema version is not a checkpoint this build knows how to read.
 */
export function isRunCheckpoint(value: unknown): value is RunCheckpoint {
  if (value === null || typeof value !== "object") return false;
  const checkpoint = value as Record<string, unknown>;
  return checkpoint.schemaVersion === RUN_CHECKPOINT_SCHEMA_VERSION
    && (checkpoint.mode === "change" || checkpoint.mode === "audit")
    && typeof checkpoint.startedAt === "number"
    && typeof checkpoint.round === "number"
    && checkpoint.budget !== null && typeof checkpoint.budget === "object"
    && Array.isArray(checkpoint.resumes)
    && Array.isArray(checkpoint.sessions)
    && checkpoint.loop !== null && typeof checkpoint.loop === "object"
    // Compared field by field before anything starts: every field of the identity the comparison reads — the build
    // digest and the packs among them — and the options the resumed segment inherits (dogfood F-283, F-348, F-416).
    && isRunIdentity(checkpoint.identity)
    // Inherited field by field: a limit missing from the payload would otherwise be resumed as if there were none.
    && isRunLimits(checkpoint.limits)
    && isRecord(checkpoint.options);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Every input `compareResumeIdentity` reads, each of its kind: one missing or of another kind is refused as unreadable, not compared. */
function isRunIdentity(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { base, head, model, verifierModel, thinking, plugins, projectRulesHash, backgroundSha256, build } = value;
  return isNullableString(base) && typeof head === "string"
    && isNullableString(model) && isNullableString(verifierModel) && isNullableString(thinking)
    && Array.isArray(plugins) && plugins.every((pack) => typeof pack === "string")
    && isNullableString(projectRulesHash) && isNullableString(backgroundSha256)
    && isRecord(build) && typeof build.digest === "string";
}

/** The limits `mergeLimits` reads, each present and of its kind — null where the run had none. */
function isRunLimits(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { maxRounds, maxTokens, maxWallClockMs, maxFindings, maxVerificationsPerRound, verifyConcurrency, minConfidence } = value;
  return isNullableNumber(maxRounds) && isNullableNumber(maxTokens) && isNullableNumber(maxWallClockMs) && isNullableNumber(maxFindings)
    && typeof maxVerificationsPerRound === "number" && typeof verifyConcurrency === "number" && typeof minConfidence === "number";
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isNullableNumber(value: unknown): boolean {
  return value === null || typeof value === "number";
}

/**
 * Whether a stored loop state is one a change review can go on to use: the
 * parts the resume path reads are checked without assuming them, so a
 * payload this build cannot read is refused before any session exists
 * instead of failing in the middle of a resumed round. A pending place must
 * point at a known candidate — the queue is rebuilt from those places.
 */
export function isFindLoopState(value: unknown): value is FindLoopState {
  if (!isRecord(value)) return false;
  const { known, pending } = value;
  if (!Array.isArray(known) || !Array.isArray(pending) || !Array.isArray(value.verified)) return false;
  if (typeof value.needsReview !== "boolean" || typeof value.coveragePasses !== "number") return false;
  if (!Array.isArray(value.sliceFailures)) return false;
  if (!pending.every((ref) => isRecord(ref) && typeof ref.index === "number" && Number.isInteger(ref.index) && ref.index >= 0 && ref.index < known.length)) return false;
  const { review, errors, changeCoverage } = value;
  if (!isRecord(review) || typeof review.round !== "number" || typeof review.dryRounds !== "number") return false;
  if (!Array.isArray(review.focus) || !Array.isArray(review.investigationFeedback) || !Array.isArray(review.rounds)) return false;
  if (!isRecord(errors) || typeof errors.verificationErrors !== "number" || !isRecord(errors.uncertaintyReasons)) return false;
  if (!isRecord(changeCoverage) || !Array.isArray(changeCoverage.paged) || !Array.isArray(changeCoverage.deliveryOnly)) return false;
  // Each entry of the two keyed lists is a `[key, list]` pair the ledger's restore maps over (dogfood F-283).
  if (!keyedLists(changeCoverage.delivered, (interval) => Array.isArray(interval) && interval.length === 2 && interval.every((bound) => typeof bound === "number"))) return false;
  if (!keyedLists(changeCoverage.reads, (range) => isRecord(range) && typeof range.start === "number" && (range.end === null || typeof range.end === "number"))) return false;
  if (value.decided !== undefined && !(Array.isArray(value.decided) && value.decided.every(isStoredCandidate))) return false;
  return known.every(isStoredCandidate) && value.verified.every(isStoredCandidate);
}

/** A candidate the loop goes on to dedup, restore and verify: the fields its identity is read through are present (dogfood F-283). */
function isStoredCandidate(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.identity)) return false;
  const { identity } = value as { identity: Record<string, unknown> };
  return typeof identity.fingerprint === "string" && typeof identity.category === "string"
    && typeof identity.normalizedClaim === "string" && typeof identity.normalizedTrigger === "string";
}

/** `[[key, entry, entry…], …]`: a keyed list with a string key, every entry of which `valid` accepts. */
function keyedLists(value: unknown, valid: (entry: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every((pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && Array.isArray(pair[1]) && pair[1].every(valid));
}

/**
 * Whether a stored loop state is one an audit resume can go on to use: the
 * carry-over the loop reads, the error counters, and the per-unit retry
 * summaries the next attempt is told about.
 */
export function isAuditLoopState(value: unknown): value is AuditLoopState {
  if (!isRecord(value)) return false;
  const { review, errors, unitSummaries } = value;
  if (!isRecord(review) || typeof review.round !== "number" || typeof review.dryRounds !== "number") return false;
  if (!Array.isArray(review.focus) || !Array.isArray(review.investigationFeedback) || !Array.isArray(review.rounds)) return false;
  if (!isRecord(errors) || typeof errors.verificationErrors !== "number" || !isRecord(errors.uncertaintyReasons)) return false;
  if (!isRecord(unitSummaries)) return false;
  return Object.values(unitSummaries).every((summary) => typeof summary === "string");
}
