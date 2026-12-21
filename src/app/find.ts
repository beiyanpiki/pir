import { findIssues, type FindEvent, type FindOutcome, type FindOptions } from "../core/supervisor.js";
import { resumeCommand, suggestResumeLimits, type ResumeAgain } from "../core/resume.js";
import type { FindingRow } from "../memory/finding-store.js";
import type { MemoryMatch } from "../findings/types.js";
import type { AppContext } from "./context.js";

export interface FindServiceResult extends FindOutcome {
  projectId: string;
  degraded: boolean;
}

/**
 * The command that continues an incomplete run (ADR 0029 Part I), for the
 * text report and the JSON envelope: the run's id, only the limit that
 * stopped it raised, and — from `again` — the inputs a resume cannot
 * inherit: the `--rule` path and the user background the run started with,
 * which the checkpoint keeps as hashes. Null when nothing is left to
 * continue. The supervisor's `resumable` is the preflight's own rule —
 * discovery open, candidates queued, or diff still unread — so an
 * incomplete run with none of these prints no command, whatever stopped it;
 * and a complete run whose ceiling refused the coverage pass for diff no
 * session read prints one (dogfood F-299): its review stands, and the
 * command continues it to read the rest.
 */
export function resumeHint(
  result: Pick<FindServiceResult, "runId" | "incomplete" | "resumable" | "stoppedBecause" | "rounds" | "limits" | "estimatedTokens" | "usageComplete" | "findings">,
  again: ResumeAgain = {},
): string | null {
  if (!result.resumable) return null;
  return resumeCommand(result.runId, suggestResumeLimits({
    mode: "change",
    stoppedBecause: result.stoppedBecause === "completed" ? null : result.stoppedBecause,
    roundsUsed: result.rounds.length,
    limits: result.limits,
    tokensSpent: result.estimatedTokens,
    usageComplete: result.usageComplete,
    reported: result.findings.filter((row) => row.status === "confirmed" || row.status === "uncertain").length,
  }), "change", again);
}

/**
 * `pir find` / `/review-find`: run the Finding Loop over a change range and
 * persist verified findings. Progress goes to the callback (stderr for the
 * CLI, UI notifications for the extension).
 */
export async function runFind(
  ctx: AppContext,
  options: FindOptions & { onProgress?: (event: FindEvent) => void } = {},
): Promise<FindServiceResult> {
  const outcome = await findIssues({
    repoRoot: ctx.repoRoot,
    memory: ctx.memory,
    codeMap: ctx.codeMap,
    factory: ctx.factory,
    options,
    onProgress: options.onProgress,
  });
  return { ...outcome, projectId: ctx.memory.identity.projectId, degraded: ctx.codeMapDegraded };
}

export interface FindingView {
  id: string;
  displayId: string;
  /**
   * Stable identity hash (sha256 of featureKey+entityKey+category+claim+trigger).
   * Unlike id — a per-run UUID — it survives across runs, so cross-run
   * consumers (e.g. the Gitea PR integration's repost suppression) key on it.
   */
  fingerprint: string;
  title: string;
  claim: string;
  trigger: string;
  category: string;
  severity: string;
  status: string;
  featureKey: string | null;
  entityKey: string | null;
  anchors: Array<{ path: string; startLine: number; endLine?: number; excerpt?: string; lineCorrected?: boolean; originalStartLine?: number; originalEndLine?: number }>;
  evidence: Array<{ kind: string; path?: string; startLine?: number; excerpt?: string; description?: string }>;
  memoryMatches: MemoryMatch[];
  verifierRationale: string | null;
  /**
   * Rejection grounds: the ground a change-mode rejection named, null for kept/uncertain
   * rows and for rows persisted before the ground was recorded.
   */
  rejectionGround: string | null;
  /** Verifier 0–1 self-assessment; null when no confidence is on record. */
  confidence: number | null;
  round: number;
  createdAt: number;
  /**
   * Snippet anchoring: at least one anchor's lines were decided locally from its excerpt
   * (never present without a correction on the stored anchors).
   */
  lineCorrected: boolean;
}

export function toFindingView(ctx: AppContext, row: FindingRow): FindingView {
  const anchors = ctx.memory.findings.anchors(row);
  return {
    id: row.id,
    displayId: row.displayId,
    fingerprint: row.fingerprint,
    title: row.title,
    claim: row.claim,
    trigger: row.trigger,
    category: row.category,
    severity: row.severity,
    status: row.status,
    featureKey: row.featureKey,
    entityKey: row.entityKey,
    anchors,
    evidence: ctx.memory.findings.evidence(row.id),
    memoryMatches: ctx.memory.findings.memoryMatches(row),
    verifierRationale: row.verifierRationale,
    rejectionGround: row.rejectionGround ?? null,
    confidence: row.confidence,
    round: row.round,
    createdAt: row.createdAt,
    lineCorrected: anchors.some((anchor) => anchor.lineCorrected === true),
  };
}
