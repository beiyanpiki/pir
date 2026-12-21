import { useEffect, useRef, useState } from "react";
import { createLiveFold, type DerivedSession } from "./live-fold";
import type { RunEvent } from "./types";

/**
 * Incremental fold of the merged SSE buffer into per-session views. The fold
 * keeps a sequence cursor, so each render only appends events it has not seen;
 * merged cumulative deltas still land on the existing streaming tail.
 */
export function useLiveSessions(events: RunEvent[] | null, key: string): DerivedSession[] {
  const [sessions, setSessions] = useState<DerivedSession[]>([]);
  const stateRef = useRef<{ key: string; cursor: number; fold: ReturnType<typeof createLiveFold> }>({
    key,
    cursor: 0,
    fold: createLiveFold(),
  });

  useEffect(() => {
    if (stateRef.current.key === key) return;
    stateRef.current = { key, cursor: 0, fold: createLiveFold() };
    setSessions([]);
  }, [key]);

  useEffect(() => {
    if (events === null) {
      // No events are this page's any more: the stream is waiting for the
      // segment that resumes the run, and that segment is another process's
      // — numbered from 1 again (dogfood F-358). The cursor and the fold
      // start over with it: kept, every event of the new segment up to the
      // old cursor would be dropped as already seen, its session-starts
      // included, and the sessions of the old one would come back with the
      // first event past it (dogfood F-400).
      stateRef.current = { key, cursor: 0, fold: createLiveFold() };
      setSessions([]);
      return;
    }
    const state = stateRef.current;
    const batch: RunEvent[] = [];
    let cursor = state.cursor;
    for (const event of events) {
      if (event.kind === "ready" || event.kind === "waiting" || event.kind === "unavailable") continue;
      if (event.seq <= cursor) continue;
      cursor = event.seq;
      batch.push(event);
    }
    if (batch.length === 0) return;
    state.cursor = cursor;
    setSessions(state.fold.append(batch));
  }, [events]);

  return sessions;
}
