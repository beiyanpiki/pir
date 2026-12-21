import { SEVERITY_ORDER } from "../findings/types.js";
import type { CandidateFinding, MemoryMatch, VerifiedFinding, VerifierResult } from "../findings/types.js";
import type { IssueDecision } from "../memory/issue-memory.js";
import type { ChangeCoverageCounts } from "./change-coverage.js";
import type { PendingRef, ReviewStateSnapshot, StoredCandidate, StoredVerified } from "./run-checkpoint.js";

export interface RoundInfo {
  round: number;
  candidates: number;
  fresh: number;
  confirmed: number;
  rejected: number;
  uncertain: number;
  suppressed?: number;
  pending?: number;
  reviewerRan?: boolean;
  /** coverage ledger: cumulative change-mode diff coverage snapshot at round end. */
  coverage?: ChangeCoverageCounts;
  /** ADR 0025: this round was a coverage pass — it delivered still-unread diff hunks inline instead of discovering freely. */
  coveragePass?: boolean;
  /**
   * ADR 0027: this round was the slice fan-out of a large change — round 1
   * split into one reviewer session per slice. `failed` holds the 1-based
   * positions of the slices whose review did not complete.
   */
  slices?: { total: number; failed: number[] };
  summary: string;
}

export interface ReviewState {
  base: string;
  head: string;
  round: number;
  maxRounds: number;
  /** All candidates accumulated across rounds (dedup baseline). A resumed run's carry the row each one already has (`rowId`). */
  known: StoredCandidate[];
  /** The unverified queue; a resumed run's candidates carry their `rowId` like the ones in `known` — they are the same objects. */
  pending: StoredCandidate[];
  investigationFeedback: string[];
  verified: StoredVerified[];
  rounds: RoundInfo[];
  focus: string[];
  priorSummary?: string;
  dryRounds: number;
  estimatedTokens: number;
  stoppedBecause: string | null;
}

export function createReviewState(base: string, head: string, maxRounds: number): ReviewState {
  return {
    base,
    head,
    round: 0,
    maxRounds,
    known: [],
    pending: [],
    investigationFeedback: [],
    verified: [],
    rounds: [],
    focus: [],
    dryRounds: 0,
    estimatedTokens: 0,
    stoppedBecause: null,
  };
}

/**
 * The state a resumed run continues (ADR 0029): the fields the checkpoint
 * kept verbatim, the candidates as they were collected, and the queue as the
 * same objects by their places in `known` — the drain takes a landed
 * candidate out of the queue by identity, so a copy there would never leave
 * it. A queued candidate that already has its row keeps the row: that is
 * where its verdict lands. The round and the verdict history carry over; the
 * convergence counter does not: a resume is the operator's explicit request
 * to go on, and the two-dry-rounds rule binds the resumed segment from zero.
 */
export function restoreReviewState(
  base: string,
  head: string,
  maxRounds: number,
  snapshot: ReviewStateSnapshot,
  known: StoredCandidate[],
  pending: readonly PendingRef[],
  verified: StoredVerified[],
): ReviewState {
  const queue = pending.map((ref): StoredCandidate => {
    const candidate = known[ref.index]!;
    if (ref.rowId !== undefined) candidate.rowId = ref.rowId;
    return candidate;
  });
  return {
    base,
    head,
    round: snapshot.round,
    maxRounds,
    known,
    pending: queue,
    investigationFeedback: [...snapshot.investigationFeedback],
    verified,
    rounds: [...snapshot.rounds],
    focus: [...snapshot.focus],
    priorSummary: snapshot.priorSummary,
    dryRounds: 0,
    estimatedTokens: 0,
    stoppedBecause: snapshot.stoppedBecause,
  };
}

/**
 * Findings that count toward the report: confirmed plus uncertain. Rejected
 * and decision-suppressed findings do not consume the maxFindings budget.
 */
export function reportedCount(state: ReviewState): number {
  return state.verified.filter((f) => f.status === "confirmed" || f.status === "uncertain").length;
}

/**
 * Deterministic run-level verdict (ADR 0003) — computed from the verified
 * findings alone, no extra session. Mirrors Codex's overall_correctness:
 * style findings never flip "incorrect" (a P0 style nit is still not a
 * broken change), and decision-suppressed findings are not reported, so
 * they cannot move the verdict.
 */
export type RunVerdict = "incorrect" | "correct-with-findings" | "needs-review" | "correct";

export function computeRunVerdict(state: ReviewState): RunVerdict {
  const confirmed = state.verified.filter((f) => f.status === "confirmed");
  if (confirmed.some((f) => f.category !== "style" && SEVERITY_ORDER[f.severity] <= 1)) return "incorrect";
  if (confirmed.length > 0) return "correct-with-findings";
  if (state.verified.some((f) => f.status === "uncertain")) return "needs-review";
  return "correct";
}

export function applyVerdict(
  state: ReviewState,
  candidate: CandidateFinding,
  verdict: VerifierResult,
  memoryMatches: MemoryMatch[],
): VerifiedFinding {
  let status: VerifiedFinding["status"];
  switch (verdict.verdict) {
    case "confirmed":
      status = "confirmed";
      break;
    case "rejected":
      status = "rejected";
      break;
    default:
      status = "uncertain";
  }

  const assessments = new Map((verdict.decisionAssessments ?? []).map((a) => [a.memoryId, a]));
  const annotated = memoryMatches.map((m) => {
    const assessment = assessments.get(m.memoryId);
    const stillApplies = assessment?.stillApplies ??
      (memoryMatches.length === 1 && verdict.decisionAssessments === undefined
        ? verdict.priorDecisionStillApplies
        : undefined);
    return { ...m, checkedByVerifier: stillApplies !== undefined, stillApplies };
  });

  // Suppression contract: a trusted prior decision that the verifier
  // explicitly endorses (stillApplies === true) turns the finding into the
  // prior decision's status — recorded, not silently dropped, and reopenable
  // when code changes. This holds even when the verifier *confirms* the
  // problem is technically real: for accepted_risk / wont_fix that is the
  // premise of the decision, not a contradiction of it.
  // Non-suppressive decisions (confirmed) are excluded: endorsing a prior
  // "confirmed" must not override the verifier's own verdict.
  const trusted = annotated.find(
    (m) => m.stillApplies === true && isTrustedSource(m.source) && isSuppressiveDecision(m.decision),
  );
  if (trusted) {
    status = decisionToStatus(trusted.decision);
  }

  const finding: VerifiedFinding = {
    ...candidate,
    status,
    verifierRationale: verdict.rationale,
    ...(verdict.rejectionGround === undefined ? {} : { rejectionGround: verdict.rejectionGround }),
    memoryMatches: annotated,
    confidence: verdict.confidence,
  };
  state.verified.push(finding);
  return finding;
}

function isTrustedSource(source: string): boolean {
  return source === "user_explicit" || source === "verified_fix";
}

/** Decisions that suppress a finding; "confirmed" is not one of them. */
const SUPPRESSIVE_DECISIONS: readonly IssueDecision[] = ["expected", "false_positive", "accepted_risk", "wont_fix"];

function isSuppressiveDecision(decision: string): decision is IssueDecision {
  return (SUPPRESSIVE_DECISIONS as readonly string[]).includes(decision);
}

function decisionToStatus(decision: string): VerifiedFinding["status"] {
  switch (decision) {
    case "expected":
      return "expected";
    case "false_positive":
      return "false_positive";
    case "accepted_risk":
      return "accepted_risk";
    case "wont_fix":
      return "wont_fix";
    default:
      return "rejected";
  }
}
