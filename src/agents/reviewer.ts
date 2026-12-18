import type { AgentSessionFactory, SessionUsage } from "./types.js";
import { READONLY_BUILTIN_TOOLS } from "./types.js";
import { auditReviewerPrompt, reviewerPrompt, type AngleDef, type CoveragePassContext, type SliceContext, type UserBackgroundContext } from "./prompts.js";
import type { StructureContext } from "../core/change-structure.js";
import type { CandidateFinding } from "../findings/types.js";
import type { RepoSnapshot } from "../changes/snapshot.js";
import { changedFileSummary } from "../changes/change-set.js";
import type { ReviewWorkUnit } from "../core/audit-planner.js";
import { hunksUncoveredByReads } from "../core/change-coverage.js";
import type { ToolContext } from "../tools/context.js";
import type { SessionEventEmitter } from "../observability/run-events.js";
import {
  createFindCallersTool,
  createFindCalleesTool,
  createFindReferencesTool,
  createFindSymbolTool,
  createGetChangeTool,
  createListSnapshotFilesTool,
  createMemoryTools,
  createReadCodeTool,
  createSearchTextTool,
} from "../tools/review-tools.js";
import {
  createFinishRoundTool,
  createRecordCandidateTool,
  type CandidateCollector,
  type RoundOutcome,
} from "../tools/collector-tools.js";

export interface ReviewerRoundResult {
  candidates: CandidateFinding[];
  summary: string;
  nextFocus: string[];
  needsMoreRounds: boolean;
  assistantText: string;
  submitted: boolean;
  coverage?: string[];
  unresolvedQuestions?: string[];
  blockers?: string[];
  usage?: SessionUsage;
  /** Audit mode: pinned head paths read during this session (coverage evidence). */
  readPaths?: string[];
  /**
   * Change mode (coverage ledger): per-session coverage evidence — the hunks
   * whose raw diff lines this session received (paged from get_change,
   * inlined whole by a listing, or delivered by a coverage pass or a slice
   * session) and ranged head read_code windows. `lines`, the count of raw
   * lines delivered, is set on every hunk a pass or a slice session delivered
   * in its prompt — whole or in part — and on nothing else: an entry without
   * it is a page or an inlined listing, and covers its hunk whole. The two
   * kinds are told apart by exactly that mark (`settleFailedFanoutSession`,
   * dogfood F-242). `offset` is where in the hunk the delivered lines lie:
   * the ledger places a delivery there rather than counting it, because the
   * parts of one hunk settle in any order (ADR 0004 Part I as amended).
   * findIssues replays both into the run's shared
   * ChangeCoverage; reads accumulate across rounds.
   */
  coverageEvidence?: {
    hunks: Array<{ path: string; hunkIndex: number; lines?: number; offset?: number }>;
    reads: Array<{ path: string; range: { startLine: number; endLine: number | null } }>;
  };
}

/** Incomplete rounds remain failures, but retain evidence for error persistence. */
export class ReviewerRoundError extends Error {
  readonly candidates: CandidateFinding[];
  readonly usage?: SessionUsage;
  /** coverage ledger: the failed session's coverage evidence, so its reads still land. */
  readonly coverageEvidence?: { hunks: Array<{ path: string; hunkIndex: number; lines?: number; offset?: number }>; reads: Array<{ path: string; range: { startLine: number; endLine: number | null } }> };
  /**
   * Angle fan-out: candidates were merged across parallel angles, so recovery must dedup with the same cross-angle relaxation (dogfood F-140). Named for the fan-out that introduced it; it means "merged across parallel sessions" for every fan-out.
   */
  readonly crossAngle: boolean;
  /**
   * Slice fan-out (ADR 0027): the supervisor already charged the sessions
   * behind this error and replayed what the ledger keeps of their evidence,
   * so the run-failure path must neither charge nor replay again.
   */
  readonly settled: boolean;

  constructor(
    cause: unknown,
    candidates: CandidateFinding[],
    usage?: SessionUsage,
    coverageEvidence?: { hunks: Array<{ path: string; hunkIndex: number; lines?: number; offset?: number }>; reads: Array<{ path: string; range: { startLine: number; endLine: number | null } }> },
    options?: { crossAngle?: boolean; settled?: boolean },
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ReviewerRoundError";
    this.candidates = [...candidates];
    this.usage = usage ? { ...usage } : undefined;
    this.coverageEvidence = coverageEvidence;
    this.crossAngle = options?.crossAngle === true;
    this.settled = options?.settled === true;
  }
}

/** Audit-mode scheduling inputs for one reviewer session. */
export interface ReviewerAuditScope {
  snapshot: RepoSnapshot;
  unit: ReviewWorkUnit;
  attempt: number;
  maxAttempts: number;
  unitsTotal: number;
  unitsRemaining: number;
}

export interface ReviewerDeps {
  factory: AgentSessionFactory;
  ctx: ToolContext;
  memoryPack: string;
  round: number;
  maxRounds: number;
  /** Whole-run reporting cap; null = unlimited (#57). */
  maxFindings: number | null;
  /** Slots left under the maxFindings cap at the start of this round; null = unlimited. */
  findingsRemaining: number | null;
  focus: string[];
  priorSummary?: string;
  investigationFeedback?: string[];
  mergeBase?: string;
  verificationCapacity?: number;
  model?: string;
  /** Angle fan-out: specialized finder angle — restricts this session's categories. */
  angle?: AngleDef;
  /** Angle fan-out: parallel angle sessions sharing this round (prompt budget honesty). */
  fanoutSize?: number;
  /** Opt-in transcript dump location for this round's session. */
  transcriptFile?: string;
  /** Rendered built-in language-pack directions for this round's prompt. */
  languageGuidance?: string;
  /** Rendered PROJECT RULES section (ADR 0010 Part I); absent when no rule applies. */
  projectRules?: string;
  /**
   * ADR 0016 Part I: the user's stated background for this change. Reviewer
   * sessions only — the audit prompt and every verifier session ignore it.
   */
  userBackground?: UserBackgroundContext;
  /**
   * ADR 0004 Part III: prior-round candidates this session's duplicate hint compares
   * against. A snapshot is taken here, so knowledge accumulated later in the
   * run (including this round's own output) can never leak into the hint.
   */
  known?: readonly CandidateFinding[];
  /** Audit mode: current-state review of one work unit (no diff attribution). */
  audit?: ReviewerAuditScope;
  /**
   * ADR 0026: the structural map of the change, computed once by the
   * supervisor. Change-mode reviewer sessions only — the audit prompt has no
   * change to map; absent (degraded index, nothing indexed) leaves the
   * prompt byte-identical.
   */
  structure?: StructureContext;
  /**
   * ADR 0025: this session is a coverage pass and receives these unread
   * hunks inline. Change mode only; never combined with `audit` or `angle`.
   */
  coveragePass?: CoveragePassContext;
  /**
   * ADR 0027: this session is one slice of a large change. It owns the
   * slice's files and receives their diff inline, delivered the way a
   * coverage pass delivers hunks — so a slice's delivered hunks are ledger
   * evidence from the moment the session is prompted, and its `finish_round`
   * is refused until every delivered hunk's region was read at head. A slice
   * session has the ordinary reviewer tool set and nothing more: it cannot
   * spawn a session, which is what keeps the fan-out one level deep.
   * Change mode only; never combined with `audit`, `angle` or `coveragePass`.
   */
  slice?: SliceContext;
  /** Live observation tap for this round's session (web UI). */
  onSessionEvent?: SessionEventEmitter;
}

/** ADR 0025: a coverage pass refuses finish_round at most this often, so a session that will not read cannot loop. A slice session shares the bound (ADR 0027). */
const COVERAGE_PASS_MAX_READ_REFUSALS = 2;

/**
 * One reviewer round: a fresh isolated session explores the target and must
 * emit candidates through record_candidate and end via finish_round. Change
 * mode reviews the base..head diff; audit mode reviews one snapshot unit.
 */
export async function runReviewerRound(deps: ReviewerDeps): Promise<ReviewerRoundResult> {
  // A slice session is never an angle session and never a coverage pass: the
  // supervisor never combines them, and a combination that slipped through
  // would hand one session two owners of its prompt.
  if (deps.slice && (deps.audit || deps.angle || deps.coveragePass)) {
    throw new Error("a slice session cannot also be an audit, an angle session or a coverage pass");
  }
  // The hunks a pass or a slice delivers inline, grouped by file.
  const delivered = deps.coveragePass?.files ?? deps.slice?.delivery;
  const collector: CandidateCollector = {
    candidates: [],
    // ADR 0004 Part III: the hint baseline is prior-round knowledge as of round start,
    // read-only; the collector's own candidates are added by the tool itself.
    ...(deps.known && deps.known.length > 0 ? { known: [...deps.known] } : {}),
    // Snippet anchoring: surface excerpt-driven anchor overrides on the live event channel.
    ...(deps.onSessionEvent ? { onLineCorrected: (correction) => deps.onSessionEvent!.lineCorrected(correction) } : {}),
  };
  const outcome: RoundOutcome = { summary: "", nextFocus: [], needsMoreRounds: false, submitted: false };
  const readPaths = new Set<string>();
  const hunkReads: Array<{ path: string; hunkIndex: number; lines?: number; offset?: number }> = [];
  const headReads: Array<{ path: string; range: { startLine: number; endLine: number | null } }> = [];
  // The observer is per-session: only this session's pinned head reads count
  // toward this unit's coverage evidence. Change mode (coverage ledger) additionally
  // records the hunks whose raw diff lines get_change returned to this
  // session (paged, or inlined whole by a listing) and ranged head reads; the
  // range-less observer calls (readReviewFile availability, collector
  // evidence snapshots) are not reads for the change ledger.
  const sessionCtx: ToolContext = deps.audit
    ? { ...deps.ctx, readObserver: (path, revision) => { if (revision === "head") readPaths.add(path); } }
    : {
        ...deps.ctx,
        readObserver: (path, revision, range) => {
          if (revision === "head" && range !== undefined) headReads.push({ path, range });
        },
        hunkObserver: (path, hunkIndex) => hunkReads.push({ path, hunkIndex }),
      };
  // ADR 0025: the hunks a coverage pass delivers inline, as ledger entries; a slice session's delivered hunks (ADR 0027) are recorded the same way.
  const deliveredHunks = delivered
    ? delivered.flatMap((file) => file.hunks.map((hunk) => ({ path: file.path, hunkIndex: hunk.hunkIndex, lines: hunk.lines.length, offset: hunk.offset, newStart: hunk.newStart, newLineCount: hunk.newLineCount })))
    : [];
  // Audit mode's completion check, applied to a pass and to a slice: the round
  // may end only once this session has read every delivered hunk's new-side
  // region at head — diff lines delivered are not code the model opened. At
  // most two refusals: the third finish_round is accepted, because a session
  // that will not read must not loop (the delivered hunks are covered
  // regardless).
  let readRefusals = 0;
  const readGuard = (): string | null => {
    if (readRefusals >= COVERAGE_PASS_MAX_READ_REFUSALS) return null;
    const unread = hunksUncoveredByReads(deliveredHunks, headReads);
    if (unread.length === 0) return null;
    readRefusals += 1;
    return `${deps.slice ? `Slice ${deps.slice.index}` : "Coverage pass"} incomplete: the new-side regions of delivered hunks in these files were not read at head in this session: ${unread.join(", ")}. Read each region with read_code (revision head), then call finish_round again.`;
  };

  const tools = [
    ...(deps.audit
      ? [createListSnapshotFilesTool(sessionCtx, deps.audit.snapshot)]
      : [createGetChangeTool(sessionCtx)]),
    createReadCodeTool(sessionCtx),
    createSearchTextTool(sessionCtx),
    createFindSymbolTool(sessionCtx),
    createFindCallersTool(sessionCtx),
    createFindCalleesTool(sessionCtx),
    createFindReferencesTool(sessionCtx),
    ...createMemoryTools(sessionCtx),
    createRecordCandidateTool(sessionCtx, collector, deps.round),
    createFinishRoundTool(outcome, delivered ? { guard: readGuard } : {}),
  ];

  const session = await deps.factory.createSession({
    cwd: sessionCtx.repoRoot,
    systemRole: "code reviewer",
    tools,
    builtinTools: [...READONLY_BUILTIN_TOOLS],
    model: deps.model,
    transcriptFile: deps.transcriptFile,
    ...(deps.onSessionEvent ? { onEvent: (event: unknown) => deps.onSessionEvent!.sdkEvent(event) } : {}),
  });

  let assistantText = "";
  let usage: SessionUsage | undefined;
  let failure: { cause: unknown } | undefined;
  try {
    const prompt = deps.audit
      ? auditReviewerPrompt({
          head: sessionCtx.headCommit,
          unitId: deps.audit.unit.id,
          module: deps.audit.unit.module,
          attempt: deps.audit.attempt,
          maxAttempts: deps.audit.maxAttempts,
          owned: deps.audit.unit.owned,
          unitsTotal: deps.audit.unitsTotal,
          unitsRemaining: deps.audit.unitsRemaining,
          maxFindings: deps.maxFindings,
          findingsRemaining: deps.findingsRemaining,
          verificationCapacity: deps.verificationCapacity,
          focus: deps.focus,
          priorSummary: deps.priorSummary,
          investigationFeedback: deps.investigationFeedback,
          memoryPack: deps.memoryPack,
          structuralQueries: sessionCtx.codeMap.structuralQueries,
          languageGuidance: deps.languageGuidance,
        })
      : reviewerPrompt({
          base: sessionCtx.changeSet ? (sessionCtx.changeSet.baseCommit ?? sessionCtx.changeSet.base) : sessionCtx.headCommit,
          head: sessionCtx.changeSet?.headCommit ?? sessionCtx.headCommit,
          mergeBase: deps.mergeBase ?? sessionCtx.changeSet?.mergeBase,
          round: deps.round,
          maxRounds: deps.maxRounds,
          maxFindings: deps.maxFindings,
          findingsRemaining: deps.findingsRemaining,
          verificationCapacity: deps.verificationCapacity,
          focus: deps.focus,
          priorSummary: deps.priorSummary,
          investigationFeedback: deps.investigationFeedback,
          memoryPack: deps.memoryPack,
          structuralQueries: sessionCtx.codeMap.structuralQueries,
          angle: deps.angle,
          fanoutSize: deps.fanoutSize,
          languageGuidance: deps.languageGuidance,
          projectRules: deps.projectRules,
          ...(deps.userBackground ? { userBackground: deps.userBackground } : {}),
          // ADR 0004 Part IV: the same change-set projection the envelope and the
          // manifest carry — the reviewer gets the map, not just the diff.
          ...(sessionCtx.changeSet ? { changedFiles: sessionCtx.changeSet.files.map(changedFileSummary) } : {}),
          // ADR 0026: the same map for every change-mode session of the run; the key is absent, not undefined-valued, so the prompt stays byte-identical without one.
          ...(deps.structure ? { structure: deps.structure } : {}),
          // ADR 0025: a pass carries its delivered hunks in the prompt itself.
          ...(deps.coveragePass ? { coveragePass: deps.coveragePass } : {}),
          // ADR 0027: so does a slice — its own files' diff, and the files it owns.
          ...(deps.slice ? { slice: deps.slice } : {}),
        });
    // ADR 0025: the delivered hunks reach the session with this prompt, so
    // from here on they are paged-hunk evidence, exactly like a get_change
    // page — a session that fails afterwards still delivered them (F-122
    // replay). createSession throwing above never gets here: a prompt that
    // was never sent covers nothing. Each entry carries its line count and
    // where in the hunk those lines lie: a delivery of a hunk's leading
    // slice, or of one part of it, must not cover the whole (ADR 0025).
    for (const { path, hunkIndex, lines, offset } of deliveredHunks) hunkReads.push({ path, hunkIndex, lines, offset });
    deps.onSessionEvent?.sessionStarted(prompt);
    await session.prompt(prompt);
    assistantText = session.getLastAssistantText() ?? "";
    // Some providers resolve an errored turn rather than rejecting it.
    const providerError = session.getLastAssistantError();
    if (providerError) throw new Error(`reviewer session failed: ${providerError}`);
    if (!outcome.submitted) throw new Error("reviewer did not call finish_round; round incomplete");
  } catch (cause) {
    failure = { cause };
  } finally {
    try {
      const measured = session.getUsage?.();
      if (measured) usage = { ...measured };
    } catch (cause) {
      failure ??= { cause };
    }
    deps.onSessionEvent?.sessionEnded(
      failure ? (failure.cause instanceof Error ? failure.cause.message : String(failure.cause)) : undefined,
      usage,
    );
    try {
      session.dispose();
    } catch (cause) {
      failure ??= { cause };
    }
  }
  if (failure) {
    throw new ReviewerRoundError(
      failure.cause,
      collector.candidates,
      usage,
      deps.audit ? undefined : { hunks: hunkReads, reads: headReads },
    );
  }

  return {
    candidates: collector.candidates,
    summary: outcome.summary,
    nextFocus: outcome.nextFocus,
    needsMoreRounds: outcome.needsMoreRounds,
    assistantText,
    submitted: outcome.submitted,
    coverage: outcome.coverage ?? [],
    unresolvedQuestions: outcome.unresolvedQuestions ?? [],
    blockers: outcome.blockers ?? [],
    usage,
    ...(deps.audit ? { readPaths: [...readPaths] } : {}),
    ...(!deps.audit ? { coverageEvidence: { hunks: hunkReads, reads: headReads } } : {}),
  };
}
