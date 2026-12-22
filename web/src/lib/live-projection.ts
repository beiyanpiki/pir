import type { DerivedSession } from "./live-fold";
import type { LiveRunEnd, LiveRunMeta, RoundInfo, RunDetail, RunEvent, RunManifest, SessionRef } from "./types";

export type ConnectionState = "idle" | "connecting" | "open" | "watching" | "unavailable" | "closed" | "error" | "unauthorized";
export type ExecutionState = "unknown" | "running" | "completed" | "incomplete" | "failed";

/** Run facts and transport health are independent: a broken stream cannot end a review. */
export interface LiveRunProjection {
  runId: string;
  executionState: ExecutionState;
  connectionState: ConnectionState;
  lastSeq: number;
  lastEventAt: number | null;
  phase: string | null;
  round: number;
  rounds: RoundInfo[];
  counts: LiveRunEnd["counts"] | null;
  end: LiveRunEnd | null;
  /** The run stopped with work a resume picks up (the detail's `resume.resumable`): a live `run-start` reopens it. */
  resumable: boolean;
  /** When the stream last saw the run start; an end the detail carries from before it belongs to the segment that ended (dogfood F-362). */
  runStartedAt: number | null;
  /** The end a later finish of the row superseded (dogfood F-432): the registry holds it a while yet, and a record read in that time would hand it back (dogfood F-475). Null once none was. */
  supersededEndTs: number | null;
  sessions: Array<{
    sessionId: string;
    transcriptFile?: string;
    sessionKind: "reviewer" | "verifier";
    round?: number;
    endedAt: number | null;
  }>;
}

export type ProjectionAction =
  | { type: "detail"; detail: RunDetail }
  | { type: "connection"; state: ConnectionState }
  | { type: "event"; event: RunEvent; replay?: boolean };

export function createLiveRunProjection(runId: string): LiveRunProjection {
  return {
    runId, executionState: "unknown", connectionState: "idle", lastSeq: 0,
    lastEventAt: null, phase: null, round: 0, rounds: [], counts: null, end: null, resumable: false, runStartedAt: null, supersededEndTs: null, sessions: [],
  };
}

function runEnd(end: LiveRunMeta["end"]): LiveRunEnd | null {
  return end ? { ...end } : null;
}

function terminal(state: ExecutionState): boolean {
  return state === "completed" || state === "incomplete" || state === "failed";
}

/**
 * A run whose row still says `running` because its process died mid-round:
 * nothing finalized it, its checkpoint says it can be continued, and the
 * server read a heartbeat too old to be executing anything (ADR 0029; dogfood
 * F-401). The page reads it as a run to resume and to watch, not as one in
 * progress — in its headline, in the record it shows, and in what it waits for.
 */
export function isDeadProcess(detail: RunDetail | null | undefined): boolean {
  const run = detail?.run;
  const resume = detail?.resume;
  return run !== undefined && resume !== undefined && resume !== null
    && run.status === "running" && run.finishedAt === null
    && resume.resumable === true && resume.looksLive === false;
}

/**
 * The newest progress event that names a real stage. Retry lines (ADR 0028),
 * fan-out and coverage-pass announcements ride `phase: "info"` — they are
 * narration, not the run's stage, and must not replace the headline.
 */
export function stageProgress(events: RunEvent[] | null | undefined): Extract<RunEvent, { kind: "progress" }> | undefined {
  for (let index = (events?.length ?? 0) - 1; index >= 0; index--) {
    const event = events![index]!;
    if (event.kind === "progress" && event.phase !== "info") return event;
  }
  return undefined;
}

/** Pure reducer for REST snapshots, SSE events, and transport changes. */
export function reduceLiveRunProjection(state: LiveRunProjection, action: ProjectionAction): LiveRunProjection {
  if (action.type === "connection") return state.connectionState === action.state ? state : { ...state, connectionState: action.state };

  if (action.type === "detail") {
    const { run, live, manifest, resume } = action.detail;
    if (run.runId !== state.runId) return state;
    const rowStatus = run.status as ExecutionState;
    // A snapshot taken before the resume arrives after the stream saw the run start again: an end it carries that is older than that start is not the run's state. The registry's copy of the ended segment is one (dogfood F-362); the row's own finish is the other, in a snapshot with no registry copy at all — the page's server holds nothing of a run that was resumed elsewhere (dogfood F-433).
    const seenSince = state.runStartedAt !== null && state.executionState === "running";
    const liveEnd = runEnd(live?.end ?? null);
    const staleEnd = liveEnd !== null && state.runStartedAt !== null && liveEnd.ts <= state.runStartedAt;
    const staleRow = state.runStartedAt !== null && seenSince && state.end === null && terminal(rowStatus) && run.finishedAt !== null && run.finishedAt < state.runStartedAt
      && (live === null || live === undefined || staleEnd);
    // A row written down again after the end the page folded is the run's state now: it was continued elsewhere and finished there, and no stream of this server said so — a page that watches it through the replay of the ended segment folds that end, and would otherwise keep it for good (dogfood F-361, F-432). The row is finished before its segment's end is emitted, so a finish after a folded end is always another segment's.
    const refinished = state.end !== null && terminal(rowStatus) && run.finishedAt !== null && run.finishedAt > state.end.ts;
    // The registry holds the segment that ended for a while after the row was finished again, and a record read in that time carries its end back. Refused once, it stays refused until the run starts again (dogfood F-475).
    const supersededEnd = liveEnd !== null && state.supersededEndTs !== null && liveEnd.ts <= state.supersededEndTs;
    const end = refinished ? null : state.end ?? (staleEnd || supersededEnd ? null : liveEnd);
    // A run the stream has already seen restart is running while the registry
    // holds it without an end, whatever a row fetched a moment earlier says —
    // an end older than that start is the same row's. A row finished after
    // that start is not from a moment earlier: the segment the page saw start
    // died without an end reaching the registry, which keeps it without one
    // for good, and the run was continued elsewhere and written down there
    // (dogfood F-489).
    const finishedSinceStart = state.runStartedAt !== null && terminal(rowStatus) && run.finishedAt !== null && run.finishedAt > state.runStartedAt;
    const restarted = seenSince && ((live !== null && live !== undefined && (live.end === null || staleEnd) && !finishedSinceStart) || staleRow);
    // A stopped run's row that says it stopped again is the newest fact about it — continued elsewhere and finished there, which no
    // stream of this server told (dogfood F-361); a row that says it runs is not, for a snapshot fetched before a restart says so too.
    const executionState: ExecutionState = end?.status as ExecutionState
      ?? (terminal(state.executionState) ? (terminal(rowStatus) ? rowStatus : state.executionState) : restarted ? "running" : rowStatus);
    const rounds = [...new Map([...(manifest?.rounds ?? []), ...state.rounds].map((round) => [round.round, round])).values()]
      .sort((a, b) => a.round - b.round);
    const sessions = state.sessions.slice();
    for (const session of live?.sessions ?? []) {
      const existing = sessions.findIndex((candidate) => candidate.sessionId === session.sessionId);
      const meta = { sessionId: session.sessionId, sessionKind: session.sessionKind,
          ...(session.transcriptFile ? { transcriptFile: session.transcriptFile } : {}),
          ...(session.round !== undefined ? { round: session.round } : {}), endedAt: session.endedAt };
      if (existing === -1) sessions.push(meta);
      else sessions[existing] = { ...sessions[existing], ...meta, endedAt: sessions[existing].endedAt ?? meta.endedAt };
    }
    const counts = end?.counts ?? (terminal(executionState) && run.finishedAt !== null
      ? { rounds: run.rounds, candidates: run.candidates, confirmed: run.confirmed, rejected: run.rejected, uncertain: run.uncertain, pending: 0 }
      : state.counts);
    // `phase: "done"` was that end's too: left, the page would read a run whose row says it stopped again as finished outright.
    return { ...state, executionState, end, counts, ...(refinished ? { phase: null, supersededEndTs: state.end!.ts } : {}),
      round: Math.max(state.round, run.rounds, ...rounds.map((item) => item.round)), rounds, sessions,
      resumable: resume?.resumable === true,
      lastEventAt: Math.max(state.lastEventAt ?? 0, live?.lastEventAt ?? 0) || null };
  }

  const event = action.event;
  if (event.kind === "ready" || event.kind === "waiting" || event.kind === "unavailable" || event.runId !== state.runId || event.seq <= state.lastSeq) return state;
  const next: LiveRunProjection = { ...state, lastSeq: event.seq, lastEventAt: event.ts, ...(event.kind === "run-start" && action.replay !== true ? { runStartedAt: event.ts } : {}) };
  // A resumed segment (ADR 0029) starts under the same run id: when this
  // projection folded the segment that ended (an event-carried end), or knows
  // from the detail that the run stopped — with something to continue, or
  // without — the run is running again and its ended state is not its state
  // any more. Its rounds stay — a resumed run's rounds continue, they do not
  // restart. A `run-start` that is a connection's replay of the segment that
  // ended never reopens anything; one that is the start of the segment still
  // running when the connection opened arrives as live (`useRunEvents`).
  const revived = event.kind === "run-start" && action.replay !== true && (state.end !== null || terminal(state.executionState) || state.resumable);
  if (revived) {
    next.executionState = "running";
    next.end = null;
    next.phase = null;
    next.counts = null;
    next.supersededEndTs = null;
  } else if (event.kind === "run-start" && !terminal(state.executionState)) {
    next.executionState = "running";
  }
  if (event.kind === "progress") {
    next.phase = event.phase;
    if (event.round !== undefined) next.round = Math.max(next.round, event.round);
    if (event.roundInfo) {
      next.rounds = [...state.rounds.filter((round) => round.round !== event.roundInfo!.round), event.roundInfo]
        .sort((a, b) => a.round - b.round);
      next.round = Math.max(next.round, event.roundInfo.round);
      next.counts = {
        rounds: next.round,
        candidates: next.rounds.reduce((sum, round) => sum + round.fresh, 0),
        confirmed: next.rounds.reduce((sum, round) => sum + round.confirmed, 0),
        rejected: next.rounds.reduce((sum, round) => sum + round.rejected, 0),
        uncertain: next.rounds.reduce((sum, round) => sum + round.uncertain, 0),
        pending: event.roundInfo.pending ?? 0,
      };
    }
  }
  if (event.kind === "session-start") {
    if (!state.sessions.some((session) => session.sessionId === event.sessionId)) {
      next.sessions = [...state.sessions, { sessionId: event.sessionId, sessionKind: event.sessionKind,
        ...(event.transcriptFile ? { transcriptFile: event.transcriptFile } : {}),
        ...(event.round !== undefined ? { round: event.round } : {}), endedAt: null }];
    }
  }
  if (event.kind === "session-end") {
    next.sessions = state.sessions.map((session) => session.sessionId === event.sessionId ? { ...session, endedAt: event.ts } : session);
  }
  if (event.kind === "run-end") {
    next.end = { status: event.status, stoppedBecause: event.stoppedBecause, durationMs: event.durationMs,
      ...(event.usage ? { usage: event.usage } : {}), counts: event.counts, findings: event.findings, ts: event.ts };
    next.executionState = event.status as ExecutionState;
    next.counts = event.counts;
    next.round = event.counts.rounds;
    next.phase = "done";
  }
  if (state.end !== null && event.kind !== "run-end" && !revived) {
    next.executionState = state.executionState;
    next.end = state.end;
    next.counts = state.end.counts;
    next.round = state.end.counts.rounds;
    next.phase = "done";
  } else if (terminal(state.executionState) && event.kind !== "run-end" && !revived) {
    next.executionState = state.executionState;
    next.counts = state.counts;
    next.round = state.round;
    next.phase = "done";
  }
  return next;
}

/** The same persisted session can be rendered live, then from its transcript. */
type LiveSessionIdentity = Pick<DerivedSession, "sessionId" | "transcriptFile">;

export interface SessionIdentity<T extends LiveSessionIdentity = DerivedSession> {
  key: string;
  live?: T;
  persisted?: SessionRef;
}

function persistedFile(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

/** Prefer the durable transcript basename; runtime ids are process-local. */
export function sessionIdentity(session: Pick<DerivedSession, "sessionId" | "transcriptFile"> | Pick<SessionRef, "file">): string {
  if ("transcriptFile" in session && session.transcriptFile) return `persisted:${persistedFile(session.transcriptFile)}`;
  if ("file" in session && session.file) return `persisted:${persistedFile(session.file)}`;
  return `runtime:${"sessionId" in session ? session.sessionId : session.file}`;
}

export function mergeSessionIdentities<T extends LiveSessionIdentity>(live: T[], persisted: SessionRef[]): SessionIdentity<T>[] {
  const byId = new Map<string, SessionIdentity<T>>();
  const byFile = new Map<string, SessionIdentity<T>>();
  const result: SessionIdentity<T>[] = [];
  for (const session of live) {
    const key = sessionIdentity(session);
    const item = byId.get(session.sessionId) ?? (session.transcriptFile ? byFile.get(persistedFile(session.transcriptFile)) : undefined)
      ?? { key, live: session };
    if (!result.includes(item)) result.push(item);
    item.live = session;
    byId.set(session.sessionId, item);
    if (session.transcriptFile) byFile.set(persistedFile(session.transcriptFile), item);
  }
  for (const session of persisted) {
    const item = (session.sessionId ? byId.get(session.sessionId) : undefined) ?? byFile.get(persistedFile(session.file));
    if (item) {
      item.persisted = session;
      item.key = sessionIdentity(session);
      byFile.set(persistedFile(session.file), item);
    }
    else {
      const archived = { key: sessionIdentity(session), persisted: session };
      result.push(archived);
      byFile.set(persistedFile(session.file), archived);
    }
  }
  return result;
}

/** Encode the whole identity; replacing punctuation would collide a.b and a-b. */
export function sessionAnchor(key: string): string {
  return `session-${encodeURIComponent(key)}`;
}

export interface WorkflowSession {
  key: string;
  aliases: string[];
  kind: string;
  status: "running" | "completed" | "failed" | "archived";
  label: string;
  file?: string;
  round?: number;
  findingIds: string[];
  findingMappings: Array<{ from: string; to: string }>;
}

/** ADR 0027: how the timeline names a slice session — `slice i/K`, and ` (retry)` for a slice's second attempt; any other session has no such label. */
export function sliceLabel(session: { slice?: number; sliceTotal?: number; sliceRetry?: boolean } | undefined): string | undefined {
  if (session?.slice === undefined) return undefined;
  return `slice ${session.slice}/${session.sliceTotal ?? "?"}${session.sliceRetry ? " (retry)" : ""}`;
}

/** ADR 0025: how the timeline names a coverage pass session; any other session has no such label. */
export function coveragePassLabel(session: { coveragePass?: boolean } | undefined): string | undefined {
  return session?.coveragePass ? "coverage pass" : undefined;
}

/** ADR 0027: what kind of round a recorded round was — a coverage pass, a slice fan-out (naming the slices that did not complete), or undefined for an ordinary round. */
export function roundKind(round: Pick<RoundInfo, "coveragePass" | "slices">): string | undefined {
  if (round.coveragePass) return "coverage pass";
  if (round.slices) {
    const slices = round.slices.total === 1 ? "1 slice" : `${round.slices.total} slices`;
    const failed = round.slices.failed.length;
    return failed > 0 ? `${slices} · ${failed} not reviewed` : slices;
  }
  return undefined;
}

/** ADR 0027: the rounds whose slice fan-out left slices without a review, in round order. */
export function failedSliceRounds(rounds: RoundInfo[]): Array<{ round: number; total: number; failed: number[] }> {
  return rounds
    .filter((round) => (round.slices?.failed.length ?? 0) > 0)
    .map((round) => ({ round: round.round, total: round.slices!.total, failed: [...round.slices!.failed] }));
}

/** ADR 0027: one line per failed slice, in the wording the CLI report uses — what became of the slice's diff is part of the account. */
export function sliceFailureLines(failures: NonNullable<RunManifest["sliceFailures"]>): string[] {
  return failures.map((failure) => failure.unreadHunks > 0
    ? `slice ${failure.slice} not reviewed (${failure.files.join(", ")}): ${failure.error} — ${failure.unreadHunks} hunk(s) of its diff reached no session`
    : `slice ${failure.slice} not reviewed (${failure.files.join(", ")}): ${failure.error} — its diff reached coverage passes or other sessions' reads only; no session reviewed it as its own`);
}

/** A single reconciled index drives the workflow, rail and stream anchors. */
export function workflowSessions(events: RunEvent[] | null, refs: SessionRef[]): WorkflowSession[] {
  const starts: Array<Extract<RunEvent, { kind: "session-start" }>> = [];
  const ends = new Map<string, Extract<RunEvent, { kind: "session-end" }>>();
  for (const event of events ?? []) {
    if (event.kind === "session-start") starts.push(event);
    else if (event.kind === "session-end") ends.set(event.sessionId, event);
  }
  return mergeSessionIdentities(starts, refs).map(({ key, live, persisted }) => {
    const ref = persisted;
    const end = live ? ends.get(live.sessionId) : undefined;
    const findingMappings = (ref?.findingIdMap ?? []).map((entry) => ({
      from: ref?.idMap?.find((mapping) => mapping.to === entry.from)?.from ?? entry.from,
      to: entry.to,
    }));
    // Runtime display ids are assigned anew every run. Only an explicit map
    // makes a runtime id safe to link to a project-scoped durable finding.
    const mappedDisplayId = ref?.findingIdMap?.find((entry) => entry.from === ref.displayId)?.to;
    return {
      key, aliases: [...new Set([key, ...(live ? [sessionIdentity(live), `runtime:${live.sessionId}`] : []),
        ...(ref?.sessionId ? [`runtime:${ref.sessionId}`] : [])])],
      kind: ref?.sessionKind ?? live!.sessionKind,
      status: end ? end.error ? "failed" : "completed" : live ? "running" : "archived",
      label: mappedDisplayId ?? ref?.displayId ?? live?.displayId ?? sliceLabel(ref) ?? sliceLabel(live) ?? coveragePassLabel(ref) ?? coveragePassLabel(live) ?? ref?.angle ?? live?.angle ?? ref?.sessionKind ?? live!.sessionKind,
      ...(ref?.file || live?.transcriptFile ? { file: ref?.file ?? live?.transcriptFile } : {}),
      ...(ref?.round !== undefined || live?.round !== undefined ? { round: ref?.round ?? live?.round } : {}),
      findingIds: [...new Set(findingMappings.map((entry) => entry.to))], findingMappings,
    };
  });
}
