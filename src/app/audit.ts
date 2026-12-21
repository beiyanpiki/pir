import { auditIssues, DEFAULT_MAX_UNIT_ATTEMPTS, type AuditOutcome, type AuditOptions, type FindEvent } from "../core/supervisor.js";
import { resumeCommand, suggestResumeLimits } from "../core/resume.js";
import { isDirty } from "../changes/git.js";
import type { AppContext } from "./context.js";

export interface AuditServiceResult extends AuditOutcome {
  projectId: string;
  degraded: boolean;
  /** True when the checkout had uncommitted changes; they are never audited. */
  dirtyWorktree: boolean;
}

/**
 * `pir audit`: current-state review of one pinned snapshot through the shared
 * supervisor loop. The audit target is the committed tree at --head (default
 * HEAD); working-tree dirt is excluded by construction and reported.
 */
export async function runAudit(
  ctx: AppContext,
  options: AuditOptions & { onProgress?: (event: FindEvent) => void } = {},
): Promise<AuditServiceResult> {
  const dirtyWorktree = await isDirty(ctx.repoRoot);
  const outcome = await auditIssues({
    repoRoot: ctx.repoRoot,
    memory: ctx.memory,
    codeMap: ctx.codeMap,
    factory: ctx.factory,
    options,
    onProgress: options.onProgress,
  });
  return {
    ...outcome,
    projectId: ctx.memory.identity.projectId,
    degraded: ctx.codeMapDegraded,
    dirtyWorktree,
  };
}

/**
 * The command that continues an incomplete audit (ADR 0029 Part II), for the
 * text report and the JSON envelope: the run's id and only the limit that
 * stopped it, raised. Null when nothing a resume picks up is left — a complete
 * audit, or one whose units all finished, blocked or failed past the retry
 * cap with no candidate waiting.
 */
export function auditResumeHint(
  result: Pick<AuditServiceResult, "runId" | "incomplete" | "stoppedBecause" | "rounds" | "limits" | "estimatedTokens" | "usageComplete" | "findings" | "pendingCandidates" | "units">,
): string | null {
  if (!result.incomplete) return null;
  const hasWork = result.pendingCandidates > 0 || result.units.some((unit) =>
    unit.state === "pending" || unit.state === "in-progress"
    || (unit.state === "failed" && unit.attempts < DEFAULT_MAX_UNIT_ATTEMPTS));
  if (!hasWork) return null;
  return resumeCommand(result.runId, suggestResumeLimits({
    mode: "audit",
    stoppedBecause: result.stoppedBecause,
    roundsUsed: result.rounds.length,
    limits: result.limits,
    tokensSpent: result.estimatedTokens,
    usageComplete: result.usageComplete,
    reported: result.findings.filter((row) => row.status === "confirmed" || row.status === "uncertain").length,
  }), "audit");
}
