import { useCallback, useEffect, useRef, useState } from "react";
import { useRunEvents, type RunEventContext, type SseStatus } from "./hooks";
import { mergeEvents } from "./live-fold";
import {
  createLiveRunProjection,
  isDeadProcess,
  reduceLiveRunProjection,
  type LiveRunProjection,
} from "./live-projection";
import type { RunDetail, RunEvent } from "./types";

/** How often a page waiting for a resume reads the run's record again. */
const WATCHING_POLL_MS = 30_000;

export interface LiveRunState {
  events: RunEvent[] | null;
  projection: LiveRunProjection;
  connection: SseStatus;
  calibrating: boolean;
}

/**
 * Bridges the REST snapshot, the SSE replay, and transport health.
 *
 * Execution state and connection state are independent facts: losing the
 * observation stream never marks a running review interrupted. REST is
 * recalibrated (throttled) at semantic boundaries — replay start, round end,
 * verifier session end, run end — so long audits do not keep stale counts.
 */
export function useLiveRun(input: {
  projectId: string;
  runId: string;
  detail: RunDetail | null;
  enabled: boolean;
  /** Keep the stream open for a run the server does not hold, to follow it when a resume continues it there. */
  waitForResume?: boolean;
  reloadDetail: () => void;
}): LiveRunState {
  const { projectId, runId, detail, enabled, reloadDetail } = input;
  const waitForResume = input.waitForResume === true;
  const [events, setEvents] = useState<RunEvent[] | null>(null);
  const [projection, setProjection] = useState(() => createLiveRunProjection(runId));
  const [calibrating, setCalibrating] = useState(false);

  const pendingRef = useRef<Array<{ event: RunEvent; replay: boolean }>>([]);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const maxSeqRef = useRef(0);
  // True once this page has watched the run for the segment that continues
  // it, until that segment arrives on its stream or nothing is left to
  // continue (dogfood F-490).
  const watchingRef = useRef(false);
  // The ts of the last `run-end` this page folded, when it folded one.
  const foldedEndTsRef = useRef<number | null>(null);
  const readyRef = useRef(false);
  const verifierIdsRef = useRef(new Set<string>());
  const calibrationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCalibrationRef = useRef(0);
  const reloadRef = useRef(reloadDetail);
  reloadRef.current = reloadDetail;
  const detailRef = useRef(detail);
  detailRef.current = detail;

  const calibrate = useCallback(() => {
    if (calibrationTimerRef.current !== null) return;
    const wait = Math.max(240, 1_000 - (Date.now() - lastCalibrationRef.current));
    calibrationTimerRef.current = setTimeout(() => {
      calibrationTimerRef.current = null;
      lastCalibrationRef.current = Date.now();
      setCalibrating(true);
      reloadRef.current();
    }, wait);
  }, []);

  const flush = useCallback(() => {
    flushTimerRef.current = null;
    const pending = pendingRef.current;
    if (pending.length === 0) return;
    pendingRef.current = [];
    // A start that is not a connection's replay is the segment that continues
    // the run, on this stream: the page is live from this fold on, and its
    // events calibrate it. Said here, with the projection that says so — a
    // render between the start's arrival and this fold still reads the run as
    // stopped, and would arm the watch again.
    if (pending.some(({ event, replay }) => event.kind === "run-start" && !replay)) watchingRef.current = false;
    setEvents((previous) => mergeEvents(previous ?? [], pending.map((entry) => entry.event)));
    setProjection((previous) => pending.reduce((state, { event, replay }) => reduceLiveRunProjection(state, { type: "event", event, replay }), previous));
  }, []);

  // Whatever this page folded was another process's sequence, or one the
  // server numbers from its own first: the cursor starts over with the live
  // state, or every event of the segment to come would be dropped as already
  // seen. The run's record stays, read again from the detail.
  const startSequenceOver = useCallback(() => {
    maxSeqRef.current = 0;
    foldedEndTsRef.current = null;
    verifierIdsRef.current.clear();
    pendingRef.current = [];
    setEvents(null);
    const current = detailRef.current;
    setProjection((previous) => {
      let fresh = reduceLiveRunProjection(createLiveRunProjection(runId), { type: "connection", state: previous.connectionState });
      if (current) fresh = reduceLiveRunProjection(fresh, { type: "detail", detail: current });
      return fresh;
    });
  }, [runId]);

  // A different run owns a different sequence space; reset everything before
  // the next SSE connection opens, otherwise its early events are dropped.
  useEffect(() => {
    if (flushTimerRef.current !== null) clearTimeout(flushTimerRef.current);
    if (calibrationTimerRef.current !== null) clearTimeout(calibrationTimerRef.current);
    flushTimerRef.current = null;
    calibrationTimerRef.current = null;
    pendingRef.current = [];
    verifierIdsRef.current = new Set();
    maxSeqRef.current = 0;
    foldedEndTsRef.current = null;
    watchingRef.current = false;
    readyRef.current = false;
    lastCalibrationRef.current = 0;
    setEvents(null);
    setProjection(createLiveRunProjection(runId));
    setCalibrating(false);
    return () => {
      if (flushTimerRef.current !== null) clearTimeout(flushTimerRef.current);
      if (calibrationTimerRef.current !== null) clearTimeout(calibrationTimerRef.current);
    };
  }, [projectId, runId]);

  useEffect(() => {
    if (!detail) return;
    setProjection((previous) => reduceLiveRunProjection(previous, { type: "detail", detail }));
    setCalibrating(false);
  }, [detail]);

  const onEvent = useCallback((event: RunEvent, { replay }: RunEventContext) => {
    if (event.kind === "ready") {
      // The first ready frame is the initial replay boundary. A later one is a
      // reconnect: pull one REST snapshot to repair anything missed offline.
      if (readyRef.current) calibrate();
      readyRef.current = true;
      return;
    }
    if (event.kind === "waiting") {
      // The server holds no events for this run and keeps the stream open for a
      // segment that continues it: the segment to come starts a sequence of
      // its own (dogfood F-358).
      startSequenceOver();
      return;
    }
    if (event.kind === "unavailable") {
      calibrate();
      return;
    }
    if (event.runId !== runId || event.projectId !== projectId) return;
    // A `run-start` this page has not folded is the segment that continues the
    // run, and the page starts over with it, as it does on `waiting`: what it
    // folded was the segment before. One is newer than the end the page folded
    // at a seq the cursor has passed — a serve process that did not see the
    // segment before numbers this one from its own 1, since the base that
    // shifts a resumed segment lives in the process that saw its predecessor,
    // and answers the reconnection with its replay, not with `waiting`; dropped
    // as already seen, the page would stay on the ended segment for the whole
    // resumed one (dogfood F-466). The other lands past the cursor while the
    // page holds events of the run — the process that ran the segment before
    // is running this one too. Kept beside them, the two segments would share
    // runtime session ids, a fresh sink numbering its sessions as the one
    // before did, and the resumed segment's sessions would collapse into the
    // ended segment's (dogfood F-479). A fresh page sees the resumed segment
    // alone; so does one that stayed open.
    if (event.kind === "run-start") {
      const foldedEnd = foldedEndTsRef.current;
      const folded = maxSeqRef.current > 0;
      if ((foldedEnd !== null && event.ts > foldedEnd && event.seq <= maxSeqRef.current) || (folded && event.seq > maxSeqRef.current)) startSequenceOver();
    }
    if (event.seq <= maxSeqRef.current) return;
    maxSeqRef.current = event.seq;
    if (event.kind === "run-end") foldedEndTsRef.current = event.ts;
    if (event.kind === "session-start" && event.sessionKind === "verifier") verifierIdsRef.current.add(event.sessionId);
    pendingRef.current.push({ event, replay });
    if (flushTimerRef.current === null) flushTimerRef.current = setTimeout(flush, 80);
    if (
      event.kind === "run-end" ||
      (event.kind === "progress" && event.phase === "round-end") ||
      (event.kind === "session-end" && verifierIdsRef.current.has(event.sessionId))
    ) {
      calibrate();
    }
  }, [calibrate, flush, projectId, runId, startSequenceOver]);

  // A page that watches asks a reconnecting stream to wait as well: the run
  // it watches may be continued elsewhere by then — its record says running,
  // which is no reason to wait, for a resume on this server — and a stream
  // that reconnected without the wait would be refused, and the watch with it.
  //
  // A record that says the run executes is news the stream has not shown only
  // when it is newer than the end the page folded: the row was written again
  // after that end — reopened by a resume, in another process or about to
  // arrive here. A record no newer than the folded end is the one from before
  // it, and says nothing: a page whose run has just ended on its own stream
  // reads the row it read before, still `running`, and must not take the run
  // for executing elsewhere — asked to wait on the strength of it, its stream
  // reopened with the wait, and the `waiting` frame undid the end it had
  // folded (the sweep's CI, on the first live browser test).
  const current = detailRef.current;
  const executing = current !== null && current.run.status === "running" && current.run.finishedAt === null && !isDeadProcess(current);
  const reopenedSince = (record: RunDetail | null, state: LiveRunProjection): boolean =>
    (record?.run.lastUpdatedAt ?? 0) > (state.end?.ts ?? Number.NEGATIVE_INFINITY);
  const following = watchingRef.current && executing && reopenedSince(current, projection);
  const connection = useRunEvents(enabled ? runId : null, true, onEvent, { waitForResume: waitForResume || following });

  useEffect(() => {
    setProjection((previous) => reduceLiveRunProjection(previous, { type: "connection", state: connection }));
  }, [connection]);

  // A waiting stream is quiet by design: a resume started elsewhere — the
  // dialog's "In this checkout" command — never reaches it, and the page would
  // go on saying it watches a run that has already finished (dogfood F-361).
  // While it waits, the record is read again from time to time. Waiting is
  // the page's to say — a run it does not see executing, on an open stream —
  // whichever way the server answered it: `waiting` when it holds nothing of
  // the run, the ended segment's replay and `ready` when it still does, within
  // its grace (dogfood F-432). A run whose process died is one the page
  // watches too, although its row says running and the projection with it:
  // the page reads it as stopped, and a resume started elsewhere is not
  // something its stream would tell (dogfood F-459).
  //
  // The watch outlives what started it (dogfood F-490). Continued from a
  // terminal, that run is read as executing again — its heartbeat is fresh —
  // but nothing of the segment reaches this page's stream, and a watch that
  // ended when the row looked alive again left the page on "in progress" for
  // good. So a page that has watched keeps reading the record until the
  // segment that continues the run arrives on its stream, or until the run has
  // nothing left to continue.
  const streamUp = connection === "open" || connection === "watching";
  const stoppedOrDead = projection.executionState !== "running" || isDeadProcess(current);
  if (streamUp && stoppedOrDead) watchingRef.current = true;
  if (!executing && current?.resume?.resumable !== true) watchingRef.current = false;
  const waiting = streamUp && (stoppedOrDead || (watchingRef.current && executing && reopenedSince(current, projection)));
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => calibrate(), WATCHING_POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, calibrate]);

  return { events, projection, connection, calibrating };
}