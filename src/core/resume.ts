import { commitExists, resolveCommit } from "../changes/git.js";
import type { Memory } from "../memory/index.js";
import type { ReviewRunRow } from "../memory/finding-store.js";
import { isRunCheckpoint, requestedModelSpec, type RunCheckpoint, type RunIdentity, type RunLimits } from "./run-checkpoint.js";

/**
 * `--resume` (ADR 0029 Part I): continue a stopped or interrupted review
 * under its own run id, from the checkpoint the supervisor kept of it
 * (run-checkpoint.ts).
 *
 * Four rules, checked before any session exists:
 *
 * - **One run, one identity.** The change (or the snapshot), the model, the
 *   language packs, the project rules and the user background must be the
 *   run's own. Any difference is refused whole, naming the field and both
 *   values — never a partial reuse, because a report mixing two inputs has
 *   no field that says which part came from which. A resumed run *inherits*
 *   what it started with, so a resume needs no flags but the ones it raises.
 * - **Limits are cumulative.** Rounds and tokens already spent count against
 *   the ceilings of the resumed segment: a ceiling that silently restarted
 *   would be no ceiling. What a resume does not raise, it inherits. The wall
 *   clock is the exception — it measures one process, and a resumed run is a
 *   new one.
 * - **One process per run.** A run whose heartbeat is still fresh is taken
 *   for live; `--resume-force` says otherwise, for a process the caller knows
 *   is gone. It skips that check and nothing else.
 * - **Nothing starts when nothing can be done.** The supervisor runs the
 *   loop's own top-of-round decision on the restored state before its first
 *   session, and a resume that would stop at once is refused with the limit
 *   that moves it (`wouldStopMessage`).
 */

export class ResumeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResumeRefusedError";
  }
}

/** A `running` row whose heartbeat is younger than this is taken for a live run. */
export const RESUME_HEARTBEAT_STALE_MS = 10 * 60_000;

/** The stop-policy fields a resume may raise. One left out is inherited. */
export interface ResumeOverrides {
  maxRounds?: number;
  maxTokens?: number | null;
  maxFindings?: number | null;
  maxVerificationsPerRound?: number;
  verifyConcurrency?: number;
  minConfidence?: number;
}

export interface ResumeRequest<S extends RunCheckpoint> {
  /** A run id, or `latest` for the most recent resumable run of the mode. */
  selector: string;
  mode: "change" | "audit";
  repoRoot: string;
  /** Skip the liveness check alone. */
  force: boolean;
  overrides: ResumeOverrides;
  /**
   * The identity-relevant flags the caller was given. One that is absent is
   * inherited from the run; one that is present must name the run's own.
   */
  given: { base?: string; head?: string; model?: string; verifierModel?: string };
  now?: number;
}

/** What the supervisor continues a run from. */
export interface ResumePlan<S extends RunCheckpoint> {
  run: ReviewRunRow;
  checkpoint: S;
  /** The checkpoint as stored when the plan was resolved: the reopen takes the run only while it is still exactly this (dogfood F-425). */
  checkpointText: string;
  /** The stop policy the resumed segment runs under. */
  limits: RunLimits;
  /** The model ids the segment asks for: the request's where it named one, else the run's own. */
  model: string | undefined;
  verifierModel: string | undefined;
  /** 1 for the first resumed segment. */
  segment: number;
}

function commandOf(mode: "change" | "audit"): string {
  return mode === "change" ? "find" : "audit";
}

function nounOf(mode: "change" | "audit"): string {
  return mode === "change" ? "change review" : "audit";
}

/**
 * Resolve `--resume` to the run it names and what continuing it takes, or
 * refuse. Reads only the project database and, for a change review, the two
 * commits; it starts nothing and writes nothing.
 */
export async function resolveResume<S extends RunCheckpoint>(memory: Memory, request: ResumeRequest<S>): Promise<ResumePlan<S>> {
  // `latest` names the most recent run that can be continued now: a run still
  // live (heartbeat fresh) has not stopped, so it is passed over — unless
  // `--resume-force` is given, which takes the run even while it looks live.
  const runId = request.selector === "latest"
    ? memory.checkpoints.latestResumableRunId(request.mode, request.force ? {} : { liveSince: (request.now ?? Date.now()) - RESUME_HEARTBEAT_STALE_MS })
    : request.selector;
  if (runId === null) {
    throw new ResumeRefusedError(`no ${nounOf(request.mode)} can be resumed in this project: no run of that kind stopped with work left to continue`);
  }
  const run = memory.findings.runById(runId);
  if (!run) throw new ResumeRefusedError(`unknown run: ${runId} is not a run of this project`);
  if (run.mode !== request.mode) {
    throw new ResumeRefusedError(`run ${runId} is ${run.mode === "audit" ? "an audit" : "a change review"}: continue it with \`pir ${commandOf(run.mode as "change" | "audit")} --resume ${runId}\``);
  }

  const row = memory.checkpoints.load(runId);
  if (!row) {
    throw new ResumeRefusedError(`run ${runId} has no checkpoint to continue from: nothing of its progress was kept — it predates run checkpoints, or its process died before the first one was written — start a new run`);
  }
  if (!isRunCheckpoint(row.checkpoint)) {
    // The schema number names the build that wrote the checkpoint. One under this build's own number that still fails to read is not of another schema: its content is not a checkpoint — truncated, or written under a build that read more into the schema than this one does (dogfood F-371).
    const unreadable = row.schemaVersion === 1
      ? "its content is not a checkpoint this pir can read: truncated, or written under a build that read more into the schema than this one does"
      : "this pir reads schema 1";
    throw new ResumeRefusedError(`run ${runId} has a checkpoint this pir cannot read (schema ${row.schemaVersion}: ${unreadable})`);
  }
  const checkpoint = row.checkpoint as S;
  if (!row.resumable) {
    if (run.status === "incomplete") {
      if (checkpoint.mode === "audit") {
        throw new ResumeRefusedError(`run ${runId} has nothing a resume can continue: no work unit is left to run and no candidate awaits verification — start a new audit`);
      }
      // Incomplete with nothing a resume can pick up: the reviewer signaled
      // completion with an empty queue, and what still makes the run
      // incomplete — a verifier error, a failed slice — is not work a resume
      // does. The stop reason may be the findings cap (checked before
      // completion), not the completion string.
      throw new ResumeRefusedError(`run ${runId} has nothing a resume can continue: its reviewer signaled completion, and what it left unfinished — verification errors or a failed slice — is not work a resume picks up; start a new run`);
    }
    if (run.status === "failed") {
      // A failed run is resumable while it has work to pick up; one that failed with none — the reviewer done, the queue empty, the diff read — is written not resumable.
      throw new ResumeRefusedError(run.mode === "audit"
        ? `run ${runId} failed with nothing a resume can continue: no work unit is left to schedule and no candidate awaits verification — start a new audit`
        : `run ${runId} failed with nothing a resume can continue: its reviewer had signaled completion, no candidate is queued and the diff is read — start a new run`);
    }
    throw new ResumeRefusedError(`run ${runId} is complete: there is nothing to continue, and its findings stand as they are`);
  }

  // Liveness: an ended run cannot be executing. A `running` row either is, or
  // belonged to a process that died; the heartbeat tells them apart. The
  // reopen repeats this test in its own UPDATE's WHERE clause, so two
  // resumes that pass here together still cannot both take the run.
  if (run.status === "running" && !request.force) {
    const age = run.updatedAt === null ? null : (request.now ?? Date.now()) - run.updatedAt;
    if (age !== null && age >= 0 && age < RESUME_HEARTBEAT_STALE_MS) {
      throw new ResumeRefusedError(
        `run ${runId} looks live — its heartbeat is ${Math.round(age / 1000)}s old. Two processes cannot continue one run; if the one that started it is gone, wait for the heartbeat to go stale or pass --resume-force`,
      );
    }
  }

  const limits = mergeLimits(checkpoint.limits, request.overrides, request.mode);
  const identity = checkpoint.identity;

  // The commits: given, they must be the run's own; either way, this
  // repository must have them — a resume reviews the run's own change, or
  // audits the run's own snapshot commit.
  if (request.mode === "change") {
    for (const field of ["base", "head"] as const) {
      const given = request.given[field];
      if (given !== undefined) {
        const resolved = await resolveCommit(request.repoRoot, given).catch(() => null);
        if (resolved !== identity[field]) {
          throw new ResumeRefusedError(`${field} differs from the run's: run ${runId} reviews ${field} ${identity[field]}, the request names ${given}${resolved === null ? "" : ` (${resolved})`}`);
        }
      }
    }
  } else if (request.given.head !== undefined) {
    const resolved = await resolveCommit(request.repoRoot, request.given.head).catch(() => null);
    if (resolved !== identity.head) {
      throw new ResumeRefusedError(`head differs from the run's: run ${runId} audits commit ${identity.head}, the request names ${request.given.head}${resolved === null ? "" : ` (${resolved})`}`);
    }
  }
  for (const ref of request.mode === "change" ? [identity.base!, identity.head] : [identity.head]) {
    if (!(await commitExists(request.repoRoot, ref))) {
      throw new ResumeRefusedError(
        `run ${runId} reviews commit ${ref.slice(0, 10)}, which this repository does not have: a resume reviews the run's own commits — run it from the checkout that has them, or make sure the bundle sent to a server carries them`,
      );
    }
  }

  // The model: given, it must be the run's own; not given, it is inherited.
  for (const field of ["model", "verifierModel"] as const) {
    const given = request.given[field];
    if (given === undefined) continue;
    const asked = field === "model" ? requestedModelSpec(given) : given;
    if (asked !== identity[field]) {
      throw new ResumeRefusedError(
        `${field} differs from the run's: run ${runId} ran with ${identity[field] ?? "the provider's default"}, the request asks for ${asked ?? "the provider's default"}. A run's rounds share one model; start a new run to review with another`,
      );
    }
  }

  return {
    run,
    checkpoint,
    checkpointText: row.text,
    limits,
    model: request.given.model ?? identity.model ?? undefined,
    verifierModel: request.given.verifierModel ?? identity.verifierModel ?? undefined,
    segment: checkpoint.resumes.length + 1,
  };
}

/** The resumed segment's stop policy: what the request raises, else what the run had. */
function mergeLimits(stored: RunLimits, overrides: ResumeOverrides, mode: "change" | "audit"): RunLimits {
  if (mode === "audit" && overrides.maxRounds !== undefined) {
    throw new ResumeRefusedError("an audit has no round limit, so there is no --max-rounds to raise; raise --max-tokens or --max-findings instead");
  }
  return {
    maxRounds: overrides.maxRounds ?? stored.maxRounds,
    maxTokens: overrides.maxTokens === undefined ? stored.maxTokens : overrides.maxTokens,
    // Not a flag: inherited as a length, and measured afresh by the new process.
    maxWallClockMs: stored.maxWallClockMs,
    maxFindings: overrides.maxFindings === undefined ? stored.maxFindings : overrides.maxFindings,
    maxVerificationsPerRound: overrides.maxVerificationsPerRound ?? stored.maxVerificationsPerRound,
    verifyConcurrency: overrides.verifyConcurrency ?? stored.verifyConcurrency,
    minConfidence: overrides.minConfidence ?? stored.minConfidence,
  };
}

export interface IdentityComparison {
  /** One line per input that differs, each naming the field and both values. Any entry refuses the resume. */
  mismatches: string[];
  /** The pir build differs from the run's: reported, never a refusal. */
  buildChanged: { from: string; to: string } | null;
}

/**
 * Compare the identity a resumed invocation resolved with the one the run
 * started under. Every input must match; the build is the one exception —
 * prompts and supervisor code change between releases, and refusing every
 * run that predates a rebuild would leave nothing to resume, so a different
 * build is reported and the resume goes on.
 */
export function compareResumeIdentity(stored: RunIdentity, current: RunIdentity): IdentityComparison {
  const mismatches: string[] = [];
  for (const field of ["base", "head", "model", "verifierModel", "thinking"] as const) {
    if (stored[field] !== current[field]) {
      // A run that started on the provider's own default has no model to inherit, and a shell that now resolves one would run its next rounds on another: no flag asked for it, so the way out is the shell's, not a new run's (dogfood F-381).
      mismatches.push(field === "model" && stored[field] === null
        ? `model: the run started with none (its provider's own default), and this shell resolves ${current[field]} — from PIR_MODEL or pi's settings, since no --model was given; the run's rounds would run on another model: unset it to continue the run, or start a new run for it`
        : `${field}: the run started with ${stored[field] ?? "none"}, this invocation resolves ${current[field] ?? "none"}`);
    }
  }
  // Packs are a set: auto activation sorts them, a manual list keeps the order
  // it was typed in, and the same packs typed in another order are the same
  // identity (dogfood F-273).
  const storedPacks = [...stored.plugins].sort();
  const currentPacks = [...current.plugins].sort();
  if (JSON.stringify(storedPacks) !== JSON.stringify(currentPacks)) {
    const only = (of: string[], not: string[]) => of.filter((entry) => !not.includes(entry));
    const lost = only(storedPacks, currentPacks);
    const gained = only(currentPacks, storedPacks);
    mismatches.push(
      `language packs: the run started with [${stored.plugins.join(", ")}], this invocation resolves [${current.plugins.join(", ")}]`
      + `${lost.length > 0 ? ` — no longer active: ${lost.join(", ")}` : ""}${gained.length > 0 ? ` — newly active: ${gained.join(", ")}` : ""}`,
    );
  }
  if (stored.projectRulesHash !== current.projectRulesHash) {
    mismatches.push(
      stored.projectRulesHash === null
        ? `project rules: the run started without any, this invocation applies ${current.projectRulesHash!.slice(0, 12)} — resume with the rule files the run had, or start a new run`
        : current.projectRulesHash === null
          ? `project rules: the run started with rules ${stored.projectRulesHash.slice(0, 12)}, this invocation applies none — resume with the rule files the run had, or start a new run`
          : `project rules: the run started with rules ${stored.projectRulesHash.slice(0, 12)}, this invocation resolves ${current.projectRulesHash.slice(0, 12)} — resume with the rule files the run had, or start a new run`,
    );
  }
  if (stored.backgroundSha256 !== current.backgroundSha256) {
    mismatches.push(
      stored.backgroundSha256 === null
        ? "user background: the run started without one, this invocation passes one — resume without --background, or start a new run"
        : current.backgroundSha256 === null
          ? `user background: the run started with one (sha256 ${stored.backgroundSha256.slice(0, 12)}) — pass the same text with --background or --background-file to resume`
          : `user background: the run started with sha256 ${stored.backgroundSha256.slice(0, 12)}, this invocation passes ${current.backgroundSha256.slice(0, 12)} — pass the text the run started with`,
    );
  }
  return {
    mismatches,
    buildChanged: stored.build.digest === current.build.digest ? null : { from: stored.build.digest, to: current.build.digest },
  };
}

/** Where a stopped run stands, for saying what would let it get past what stopped it. */
export interface ResumeStanding {
  mode: "change" | "audit";
  stoppedBecause: string | null;
  /** Rounds the run has run in total. */
  roundsUsed: number;
  limits: RunLimits;
  /** Tokens spent in total; an estimate where a session reported no usage. */
  tokensSpent: number;
  /** False where any session reported no usage, so the spend is partly estimated. */
  usageComplete: boolean;
  /** Findings reported so far (confirmed and uncertain). */
  reported: number;
}

/**
 * Limits that let the run get past what stopped it — a starting point for
 * the operator, not a recommendation. Only the ceiling that ended the run is
 * raised: halfway again for rounds and tokens, the default cap more for
 * findings — and never below what the run already used: coverage passes run
 * past `--max-rounds` (ADR 0025), and a limit lowered on resume or a
 * finding re-decided between segments can leave the used above the recorded
 * (dogfood F-287). A run that stopped with work queued and no round left to
 * do it in gets rounds too. The wall clock restarts with the new process, so a
 * run it stopped has nothing to raise.
 */
export function suggestResumeLimits(standing: ResumeStanding): ResumeOverrides {
  const reason = standing.stoppedBecause ?? "";
  const suggested: ResumeOverrides = {};
  if (reason.startsWith("max rounds reached")) {
    suggested.maxRounds = raiseRounds(Math.max(standing.limits.maxRounds ?? 0, standing.roundsUsed));
  } else if (/token budget exhausted/.test(reason)) {
    suggested.maxTokens = standing.limits.maxTokens === null ? null : Math.ceil(Math.max(standing.tokensSpent, standing.limits.maxTokens) * 1.5);
  } else if (reason.startsWith("max findings reached")) {
    suggested.maxFindings = Math.max(standing.limits.maxFindings ?? 10, standing.reported) + 10;
  }
  // A run that stopped with work queued and no round left to do it in gets
  // rounds too, whatever stopped it: the loop checks the findings cap before
  // the round limit, so a capped run at its round limit is refused for its
  // rounds the moment the cap is raised (dogfood F-301). A reviewer's
  // completion leaves no round to run — what may follow is a coverage pass,
  // which bypasses the round limit.
  if (suggested.maxRounds === undefined && reason !== "reviewer signaled completion" && standing.mode === "change" && standing.limits.maxRounds !== null && standing.roundsUsed >= standing.limits.maxRounds) {
    suggested.maxRounds = raiseRounds(Math.max(standing.limits.maxRounds, standing.roundsUsed));
  }
  // A run that stopped by its reviewer's completion with its token ceiling spent
  // still owes a coverage pass the ceiling refused (ADR 0025): what lets the
  // resume deliver it is a higher ceiling, whatever the stop reason says
  // (dogfood F-276).
  if (suggested.maxTokens === undefined && standing.limits.maxTokens !== null && standing.tokensSpent >= standing.limits.maxTokens) {
    suggested.maxTokens = Math.ceil(Math.max(standing.tokensSpent, standing.limits.maxTokens) * 1.5);
  }
  return suggested;
}

function raiseRounds(limit: number): number {
  return limit + Math.max(2, Math.ceil(limit / 2));
}

/**
 * Inputs a resume cannot inherit, so the command has to repeat (ADR 0029
 * decision 2): the checkpoint keeps a project rule file and a user background
 * as hashes only, so a run started with either needs the same flag again.
 */
export interface ResumeAgain {
  /** The `--rule` path the run started with. */
  rule?: string;
  /** The `--background-file` path the run started with. */
  backgroundFile?: string;
  /** The `--background` text the run started with. */
  background?: string;
}

/** The command that continues a run with the given limits raised — what an incomplete result prints and a refused preflight suggests — repeating what the run cannot inherit. */
export function resumeCommand(runId: string, suggested: ResumeOverrides, mode: "change" | "audit", again: ResumeAgain = {}): string {
  const parts = [`pir ${commandOf(mode)}`, "--resume", runId];
  if (suggested.maxRounds !== undefined) parts.push("--max-rounds", String(suggested.maxRounds));
  if (suggested.maxTokens !== undefined) parts.push("--max-tokens", suggested.maxTokens === null ? "unlimited" : String(suggested.maxTokens));
  if (suggested.maxFindings !== undefined) parts.push("--max-findings", suggested.maxFindings === null ? "unlimited" : String(suggested.maxFindings));
  if (again.rule !== undefined) parts.push("--rule", shellQuote(again.rule));
  if (again.backgroundFile !== undefined) parts.push("--background-file", shellQuote(again.backgroundFile));
  else if (again.background !== undefined) parts.push("--background", shellQuote(again.background));
  return parts.join(" ");
}

/**
 * A value the way a POSIX shell reads it literally: in single quotes, an embedded
 * quote closed, escaped and reopened. One with line breaks cannot stay on one
 * line that way, and a printed command is one line: it is quoted `$'…'`, its
 * breaks written `\n`, which bash and zsh read back as the text it was
 * (dogfood F-388); a shell without that quoting takes the text from
 * `--background-file`.
 */
export function shellQuote(value: string): string {
  if (!/[\r\n]/.test(value)) return `'${value.replace(/'/g, "'\\''")}'`;
  return `$'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\r/g, "\\r").replace(/\n/g, "\\n")}'`;
}

/** A token count the way an operator reads one — `85.0M`, `430.0K`, `912` — with `~` in front while any session's usage is an estimate. */
export function formatTokens(tokens: number, estimated = false): string {
  const text = tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M` : tokens >= 1_000 ? `${(tokens / 1_000).toFixed(1)}K` : String(tokens);
  return `${estimated ? "~" : ""}${text}`;
}

/** Every raise the resume needs, spelled as the flags take them and in the order `resumeCommand` prints them. */
function tryHint(suggested: ResumeOverrides): string {
  const flags: string[] = [];
  if (suggested.maxRounds !== undefined) flags.push(`--max-rounds ${suggested.maxRounds}`);
  if (suggested.maxTokens !== undefined) flags.push(`--max-tokens ${suggested.maxTokens === null ? "unlimited" : suggested.maxTokens}`);
  if (suggested.maxFindings !== undefined) flags.push(`--max-findings ${suggested.maxFindings === null ? "unlimited" : suggested.maxFindings}`);
  return flags.length === 0 ? "" : ` (try ${flags.join(" ")})`;
}

/**
 * Why a resume would stop the moment it starts — the loop's own reason, in
 * the loop's own words — and the limit that moves it, or the fact that none
 * does. The reason is matched by the same prefixes `suggestResumeLimits`
 * reads, so the two cannot point at different flags. The hint names every
 * raise, not only the one the reason names: the loop checks the findings cap
 * before the round limit and the budget last, so the reason is the first of
 * several ceilings a run stands at, and raising it alone is refused again
 * for the next (dogfood F-321).
 */
export function wouldStopMessage(runId: string, reason: string, standing: ResumeStanding): string {
  const tokens = `${formatTokens(standing.tokensSpent, !standing.usageComplete)} tokens`;
  const suggested = suggestResumeLimits({ ...standing, stoppedBecause: reason });
  if (suggested.maxRounds !== undefined && reason.startsWith("max rounds reached")) {
    return `run ${runId} has already run ${standing.roundsUsed} round(s), and rounds are cumulative across a resume: --max-rounds must be above ${standing.roundsUsed}${tryHint(suggested)}`;
  }
  if (/token budget exhausted/.test(reason)) {
    // The spend reads as an operator reads it; the suggestion is spelled exactly as the flag takes it, so it can be typed as it stands.
    const rounds = suggested.maxRounds === undefined ? "" : `, and no round is left to spend them in: --max-rounds must be above ${standing.roundsUsed}`;
    return `run ${runId} has already spent ${tokens}, and tokens are cumulative across a resume: --max-tokens must be above that or unlimited${rounds}${tryHint(suggested)}`;
  }
  if (reason.startsWith("max findings reached")) {
    const rounds = suggested.maxRounds === undefined ? "" : `, and no round is left to verify what the cap lets in: --max-rounds must be above ${standing.roundsUsed}`;
    return `run ${runId} reached its --max-findings cap of ${standing.limits.maxFindings} with work still queued: raise --max-findings or pass --max-findings unlimited${rounds}${tryHint(suggested)}`;
  }
  if (reason.startsWith("converged")) {
    return `run ${runId} converged — its last rounds brought nothing new — and no limit lifts that; start a new run to review the change again`;
  }
  // Completion with the queue empty and the ceiling spent: the resume would run the coverage pass the ceiling refused, so the ceiling is what moves it.
  if (suggested.maxTokens !== undefined && standing.limits.maxTokens !== null && standing.tokensSpent >= standing.limits.maxTokens) {
    return `run ${runId} stopped because ${reason} with its token ceiling spent and diff still unread: the coverage pass a resume would run needs --max-tokens above ${tokens} or unlimited${tryHint(suggested)}`;
  }
  return `run ${runId} has nothing a resume can continue: it stopped because ${reason}, and no limit lifts that`;
}
