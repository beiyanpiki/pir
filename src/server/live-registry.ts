import { onRunEvent, type RunEvent } from "../observability/run-events.js";
import type { SessionUsage } from "../agents/types.js";
import type { RunCounts, RunFindingSummary } from "../observability/run-events.js";

/**
 * In-memory live state for runs executing in THIS process. The registry
 * subscribes to the run-event bus and buffers each active run's timeline so
 * SSE viewers can join mid-run; the durable record remains SQLite + transcript
 * files, so buffers are bounded and dropped shortly after a run ends.
 */

export interface LiveSessionState {
  sessionId: string;
  sessionKind: "reviewer" | "verifier";
  role: string;
  model: string | null;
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
  transcriptFile?: string;
  prompt: string;
  startedAt: number;
  endedAt: number | null;
  error?: string;
  usage?: SessionUsage;
}

export interface LiveRunEnd {
  status: "completed" | "incomplete" | "failed";
  stoppedBecause: string;
  durationMs: number;
  usage?: SessionUsage;
  counts: RunCounts;
  findings: RunFindingSummary[];
  ts: number;
}

export interface LiveRunState {
  runId: string;
  projectId: string;
  mode: "change" | "audit";
  base: string | null;
  head: string;
  model: string | null;
  startedAt: number;
  lastEventAt: number;
  sessions: LiveSessionState[];
  /** Buffered events in emission order (run-level + session-level). */
  events: RunEvent[];
  end: LiveRunEnd | null;
  /**
   * The highest seq this segment's buffer ever held, in the run's sequence
   * space — kept past the buffer, which the budget and the event cap thin
   * (dogfood F-399). Not sent to clients: the buffer's last seq is theirs.
   */
  lastSeq: number;
}

/** What a client sees of a held run: its state without the server's own sequence bookkeeping. */
export type LiveRunSnapshot = Omit<LiveRunState, "lastSeq">;

export interface ActiveRunView {
  runId: string;
  projectId: string;
  mode: "change" | "audit";
  head: string;
  model: string | null;
  startedAt: number;
  sessions: number;
}

type RunEventListener = (event: RunEvent) => void;

/** Bounded buffering: deltas are the bulk, so they are evicted first. */
const MAX_BUFFERED_CHARS = 32 * 1024 * 1024;
/**
 * Per-run event-count cap. The char budget alone lets hundreds of
 * thousands of tiny deltas pile up (#70); a replay that large is a poor
 * trade for both sides — a synchronous serve-loop burst and tens of MB
 * per joining client. The client's live fold is built for "tens of
 * thousands" of replayed events, so 50k keeps replay bounded while a
 * mid-run joiner still sees the full recent timeline.
 */
const MAX_BUFFERED_EVENTS_PER_RUN = 50_000;
/** How far past the excess one eviction pass clears (amortizes the pass). */
const EVENT_CAP_EVICTION_BATCH = 1024;
const ENDED_RUN_GRACE_MS = 5 * 60 * 1000;
const MAX_TRACKED_RUNS = 8;
/** Sequence bases kept for runs whose buffers are gone: the newest ones, one number each. */
const MAX_SEQUENCE_BASES = 4096;
const PRUNE_INTERVAL_MS = 60 * 1000;

export interface LiveRegistryOptions {
  /** How long an ended run stays replayable (default 5 minutes). */
  endedRunGraceMs?: number;
  /** Idle sweep interval, unref'd so it never keeps the process alive. */
  pruneIntervalMs?: number;
  /** Total buffered-char budget across all runs (default 32 MB). */
  maxBufferedChars?: number;
  /** Per-run buffered-event cap (default 50k). */
  maxBufferedEventsPerRun?: number;
}

function eventChars(event: RunEvent): number {
  if (event.kind === "session-start") return event.prompt.length;
  if (event.kind === "session-tool-result") return event.result.length;
  if (event.kind === "session-delta") return event.text.length;
  if (event.kind === "session-block") {
    return event.block.type === "toolCall"
      ? JSON.stringify(event.block.arguments ?? {}).length
      : event.block.text.length;
  }
  return 0;
}

export class LiveRegistry {
  private readonly runs = new Map<string, LiveRunState>();
  /**
   * Per-run sequence base for a resumed segment (ADR 0029): the last seq the
   * segment before it reached. The new segment's events are shifted past it,
   * so a client that already folded the ended segment keeps accepting events
   * instead of dropping them as already seen (`seq <= lastSeq`). It outlives
   * the segment's buffer, which the grace evicts: a page that folded the
   * ended segment may still be open, connected or waiting to reconnect, when
   * the run is resumed minutes or hours later (dogfood F-325). One number
   * per run this process has seen the end of, bounded.
   */
  private readonly seqOffsets = new Map<string, number>();
  /** The event `handle` stored on the emit in progress, at the sequence it stored it with: what that emit's subscribers are handed (dogfood F-463). */
  private inflight: { raw: RunEvent; stored: RunEvent } | null = null;
  private readonly unsubscribeBus: () => void;
  private readonly sweep: ReturnType<typeof setInterval> | undefined;
  private readonly endedRunGraceMs: number;
  private readonly maxBufferedChars: number;
  private readonly maxBufferedEventsPerRun: number;
  private bufferedChars = 0;

  constructor(options: LiveRegistryOptions = {}) {
    this.endedRunGraceMs = options.endedRunGraceMs ?? ENDED_RUN_GRACE_MS;
    this.maxBufferedChars = options.maxBufferedChars ?? MAX_BUFFERED_CHARS;
    this.maxBufferedEventsPerRun = options.maxBufferedEventsPerRun ?? MAX_BUFFERED_EVENTS_PER_RUN;
    this.unsubscribeBus = onRunEvent((event) => this.handle(event));
    // Ended-run grace is enforced without waiting for the next event: an
    // idle serve process must release buffers on its own.
    this.sweep = setInterval(() => this.pruneEnded(), options.pruneIntervalMs ?? PRUNE_INTERVAL_MS);
    this.sweep.unref?.();
  }

  dispose(): void {
    if (this.sweep !== undefined) clearInterval(this.sweep);
    this.unsubscribeBus();
    this.runs.clear();
    this.seqOffsets.clear();
  }

  private run(runId: string): LiveRunState | undefined {
    return this.runs.get(runId);
  }

  private freshRun(event: Extract<RunEvent, { kind: "run-start" }>): LiveRunState {
    return {
      runId: event.runId,
      projectId: event.projectId,
      mode: event.mode,
      base: event.base,
      head: event.head,
      model: event.model,
      startedAt: event.ts,
      lastEventAt: event.ts,
      sessions: [],
      events: [],
      end: null,
      lastSeq: 0,
    };
  }

  private handle(event: RunEvent): void {
    let state = this.runs.get(event.runId);
    if (!state) {
      if (event.kind !== "run-start") return;
      state = this.freshRun(event);
      this.runs.set(event.runId, state);
    } else if (event.kind === "run-start") {
      // A resumed segment (ADR 0029) starts under the run's own id in a new
      // process: the run is running again, so the ended segment's sessions,
      // events and end are not its state. Its timeline stays only as the
      // sequence base the new segment's events are shifted past.
      this.rememberSequenceBase(event.runId, this.sequenceBase(state));
      for (const old of state.events) this.bufferedChars -= eventChars(old);
      state = this.freshRun(event);
      this.runs.set(event.runId, state);
    }
    state.lastEventAt = event.ts;
    // A resumed segment's sink restarts its seq at 1; shifting it keeps one
    // sequence space per run id for the replay buffer and live delivery alike.
    const offset = this.seqOffsets.get(event.runId) ?? 0;
    const stored: RunEvent = offset === 0 ? event : { ...event, seq: event.seq + offset };
    // Subscribers on this emit are handed the event as stored here. The base
    // may move before they hear it — the prune below can drop the very run
    // being handled — and a shift read again from it would shift this event
    // twice (dogfood F-463).
    this.inflight = { raw: event, stored };
    if (stored.seq > state.lastSeq) state.lastSeq = stored.seq;

    if (stored.kind === "session-start") {
      state.sessions.push({
        sessionId: stored.sessionId,
        sessionKind: stored.sessionKind,
        role: stored.role,
        model: stored.model,
        ...(stored.round !== undefined ? { round: stored.round } : {}),
        ...(stored.unitId !== undefined ? { unitId: stored.unitId } : {}),
        ...(stored.attempt !== undefined ? { attempt: stored.attempt } : {}),
        ...(stored.displayId !== undefined ? { displayId: stored.displayId } : {}),
        ...(stored.angle !== undefined ? { angle: stored.angle } : {}),
        ...(stored.coveragePass !== undefined ? { coveragePass: stored.coveragePass } : {}),
        ...(stored.slice !== undefined ? { slice: stored.slice } : {}),
        ...(stored.sliceTotal !== undefined ? { sliceTotal: stored.sliceTotal } : {}),
        ...(stored.sliceRetry !== undefined ? { sliceRetry: stored.sliceRetry } : {}),
        ...(stored.transcriptFile !== undefined ? { transcriptFile: stored.transcriptFile } : {}),
        prompt: stored.prompt,
        startedAt: stored.ts,
        endedAt: null,
      });
    } else if (stored.kind === "session-end") {
      const session = state.sessions.find((candidate) => candidate.sessionId === stored.sessionId);
      if (session) {
        session.endedAt = stored.ts;
        if (stored.error) session.error = stored.error;
        if (stored.usage) session.usage = stored.usage;
      }
    } else if (stored.kind === "run-end") {
      state.end = {
        status: stored.status,
        stoppedBecause: stored.stoppedBecause,
        durationMs: stored.durationMs,
        ...(stored.usage ? { usage: stored.usage } : {}),
        counts: stored.counts,
        findings: stored.findings,
        ts: stored.ts,
      };
    }

    state.events.push(stored);
    this.bufferedChars += eventChars(stored);
    this.enforceBudget();
    this.enforceEventCap();
    this.pruneEnded();
  }

  /**
   * Keep the total under the budget, weakest data first and oldest activity
   * first: (1) session-deltas are streaming duplicates of authoritative
   * blocks; (2) ended runs have durable transcripts on disk; (3) last
   * resort, trim the oldest events of still-active runs — live replay
   * fidelity degrades from the front, the settled record does not.
   */
  private enforceBudget(): void {
    if (this.bufferedChars <= this.maxBufferedChars) return;
    const byOldest = [...this.runs.values()].sort((a, b) => a.lastEventAt - b.lastEventAt);
    for (const state of byOldest) {
      if (this.bufferedChars <= this.maxBufferedChars) return;
      this.dropEvents(state, (event) => event.kind !== "session-delta");
    }
    for (const state of byOldest) {
      if (this.bufferedChars <= this.maxBufferedChars) return;
      if (state.end !== null) this.dropRun(state);
    }
    for (const state of byOldest) {
      if (this.bufferedChars <= this.maxBufferedChars) return;
      this.trimFront(state);
    }
  }

  /**
   * Bound each run's buffered event count (#70): the char budget alone
   * allows hundreds of thousands of tiny deltas, and replaying that many
   * events in one shot costs the serve loop and every joining client.
   *
   * First losslessly: consecutive same-session/same-type deltas coalesce
   * into one cumulative-text event — they are streaming duplicates of the
   * authoritative blocks, and the client's fold already treats cumulative
   * delta text as a replace, so a replay of coalesced deltas loses no
   * content, only streaming granularity. Only a stream still over the cap
   * after coalescing evicts: oldest deltas first, then the oldest
   * non-structural events — the same front-degradation the char budget's
   * last resort applies. run-start/session-start/session-end/run-end are
   * never evicted: they are the skeleton a joining client folds (session
   * terminal state included), and their count is bounded by the session
   * count.
   *
   * The pass is triggered lazily, a full batch past the cap: coalescing
   * often absorbs the overage of a streaming tail on its own, and without
   * the window every delta of a long streak would re-trigger an O(cap)
   * pass. A run at the cap pays one pass per batch of arrivals, not per
   * event; the buffer oscillates between cap-batch and cap+batch.
   *
   * The trailing delta run is the stream still in flight. Evicting it
   * mid-streak would re-anchor the next coalesced event past what live
   * clients already hold — on reconnect the overlap would then render
   * twice or drop silently — so both eviction passes leave it alone. The
   * zone is bounded (2× the batch): a genuinely growing streak collapses
   * to one event per pass plus at most a batch of raw tail, and a
   * non-coalescible delta run older than that is settled content —
   * without the bound, an adversarial alternating-type tail would leave
   * nothing droppable and the cap would silently stop bounding.
   */
  private enforceEventCap(): void {
    const batch = Math.min(EVENT_CAP_EVICTION_BATCH, this.maxBufferedEventsPerRun >> 1);
    for (const state of this.runs.values()) {
      if (state.events.length <= this.maxBufferedEventsPerRun + batch) continue;
      this.coalesceDeltas(state);
      let excess = state.events.length - this.maxBufferedEventsPerRun;
      if (excess <= 0) continue;
      excess += batch;
      let inflight = 0;
      for (let i = state.events.length - 1; i >= 0 && inflight < 2 * batch; i -= 1) {
        if (state.events[i]!.kind !== "session-delta") break;
        inflight += 1;
      }
      let retained: RunEvent[] = [];
      state.events.forEach((event, index) => {
        if (excess > 0 && index < state.events.length - inflight && event.kind === "session-delta") {
          excess -= 1;
          this.bufferedChars -= eventChars(event);
          return;
        }
        retained.push(event);
      });
      if (excess > 0) {
        const kept: RunEvent[] = [];
        retained.forEach((event, index) => {
          if (
            excess > 0 && index < retained.length - inflight &&
            event.kind !== "run-start" && event.kind !== "session-start" &&
            event.kind !== "session-end" && event.kind !== "run-end"
          ) {
            excess -= 1;
            this.bufferedChars -= eventChars(event);
            return;
          }
          kept.push(event);
        });
        retained = kept;
      }
      state.events = retained;
    }
  }

  /**
   * Merge consecutive same-session/same-type deltas into one event with
   * cumulative text and the newest seq/ts, marked `cumulative` so clients
   * can tell a coalesced replay delta from a raw incremental one. Text
   * content and emission order are preserved — only streaming granularity
   * collapses.
   */
  private coalesceDeltas(state: LiveRunState): void {
    const merged: RunEvent[] = [];
    for (const event of state.events) {
      const last = merged[merged.length - 1];
      if (
        event.kind === "session-delta" && last !== undefined && last.kind === "session-delta" &&
        last.sessionId === event.sessionId && last.deltaType === event.deltaType
      ) {
        merged[merged.length - 1] = { ...last, text: last.text + event.text, seq: event.seq, ts: event.ts, cumulative: true };
        continue;
      }
      merged.push(event);
    }
    state.events = merged;
  }

  private dropEvents(state: LiveRunState, keep: (event: RunEvent) => boolean): void {
    const retained: RunEvent[] = [];
    for (const event of state.events) {
      if (keep(event)) retained.push(event);
      else this.bufferedChars -= eventChars(event);
    }
    state.events = retained;
  }

  private dropRun(state: LiveRunState): void {
    // The run's sequence base stays past its buffer: the segment that continues the run must still land past what a client folded of this one.
    this.rememberSequenceBase(state.runId, this.sequenceBase(state));
    for (const event of state.events) this.bufferedChars -= eventChars(event);
    this.runs.delete(state.runId);
  }

  /**
   * The last seq a run's segment reached — what the next segment's events
   * are shifted past. Read off the segment's highest seq, not its buffer:
   * the budget's passes rewrite that buffer (the first drops deltas, the
   * last resort trims its front), so a run still held without its end can
   * have lost the event that carried it (dogfood F-399).
   */
  private sequenceBase(state: LiveRunState): number {
    return Math.max(state.lastSeq, this.seqOffsets.get(state.runId) ?? 0);
  }

  private rememberSequenceBase(runId: string, seq: number): void {
    this.seqOffsets.delete(runId);
    this.seqOffsets.set(runId, seq);
    while (this.seqOffsets.size > MAX_SEQUENCE_BASES) {
      // The oldest base goes, unless its run is still held. A resumed segment's base is seated when its `run-start` arrives and shifts every event of that segment since: evicted while the segment runs, its events would land below what the pages watching it had folded (dogfood F-435). A held run's is the oldest only while every other base is a held run's too.
      const oldest = [...this.seqOffsets.keys()].find((key) => !this.runs.has(key));
      if (oldest === undefined) return;
      this.seqOffsets.delete(oldest);
    }
  }

  /** Drop oldest events (any kind) until the budget holds again. */
  private trimFront(state: LiveRunState): void {
    while (this.bufferedChars > this.maxBufferedChars && state.events.length > 0) {
      this.bufferedChars -= eventChars(state.events.shift()!);
    }
  }

  private pruneEnded(): void {
    const now = Date.now();
    for (const [runId, state] of this.runs) {
      if (state.end && now - state.end.ts > this.endedRunGraceMs) {
        this.dropRun(state);
      }
    }
    if (this.runs.size <= MAX_TRACKED_RUNS) return;
    const ended = [...this.runs.entries()].filter(([, state]) => state.end !== null).sort((a, b) => a[1]!.end!.ts - b[1]!.end!.ts);
    for (const [, state] of ended.slice(0, Math.max(0, this.runs.size - MAX_TRACKED_RUNS))) {
      this.dropRun(state);
    }
  }

  activeRuns(): ActiveRunView[] {
    return [...this.runs.values()]
      .filter((state) => state.end === null)
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((state) => ({
        runId: state.runId, projectId: state.projectId, mode: state.mode,
        head: state.head, model: state.model, startedAt: state.startedAt, sessions: state.sessions.length,
      }));
  }

  /** Deep-enough copy for JSON serialization to a requesting client: the server's own sequence bookkeeping stays behind. */
  snapshot(runId: string): LiveRunSnapshot | null {
    const state = this.run(runId);
    if (!state) return null;
    const { lastSeq: _lastSeq, ...rest } = state;
    return {
      ...rest,
      sessions: state.sessions.map((session) => ({ ...session })),
      events: state.events.slice(),
      end: state.end ? { ...state.end } : null,
    };
  }

  /** Whether this process holds the run — running, or ended and still replayable. */
  has(runId: string): boolean {
    return this.runs.has(runId);
  }

  /** Buffered replay followed by live delivery for one run (or all runs). */
  subscribe(runId: string | null, listener: RunEventListener): { replay: RunEvent[]; unsubscribe: () => void } {
    // Copy without spread-apply: push(...events) passes every element as a
    // call argument, and V8 overflows the stack past ~125k buffered events
    // (#70) — a long audit buffers that many deltas well within the char
    // budget, which killed every SSE connection with a synchronous throw.
    const replay: RunEvent[] = [];
    if (runId) {
      const state = this.run(runId);
      if (state) {
        for (const event of state.events) replay.push(event);
      }
    } else {
      for (const state of this.runs.values()) {
        for (const event of state.events) replay.push(event);
      }
      replay.sort((a, b) => a.seq - b.seq);
    }
    const wrapped = (event: RunEvent): void => {
      if (runId && event.runId !== runId) return;
      // Live delivery speaks the same shifted sequence as the replay buffer: a
      // client folds replay and live through one seq cursor per run. The shift
      // is the one the buffer was just written with — this registry handles
      // every emit before any subscriber hears it.
      const inflight = this.inflight?.raw === event ? this.inflight.stored : null;
      if (inflight) {
        listener(inflight);
        return;
      }
      const offset = this.seqOffsets.get(event.runId) ?? 0;
      listener(offset === 0 ? event : { ...event, seq: event.seq + offset });
    };
    const off = onRunEvent(wrapped);
    return { replay, unsubscribe: off };
  }
}
