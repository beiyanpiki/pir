import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ApiError, describeError, getToken } from "./api";
import type { RunEvent } from "./types";

export interface ApiState<T> {
  data: T | null;
  error: string | null;
  errorStatus: number | null;
  loading: boolean;
  /** True while the held data answers a previous resource or query. */
  stale: boolean;
  reload: () => void;
}

export interface ApiOptions {
  /**
   * Deps whose change replaces the displayed resource. Data is discarded only
   * for these; other deps keep the held rows visible while a new request is in
   * flight, so a filter or page change does not unmount the table (and lose
   * keyboard focus). Defaults to all deps.
   */
  identity?: unknown[];
}

/**
 * Fetch-on-mount with 401 → /login. Every resource identity owns an
 * AbortController, so route changes cancel work and a late response cannot
 * populate the next resource. The reload counter is the explicit invalidation
 * signal; `stale` lets a page keep showing the previous snapshot during a
 * background recalibration.
 */
export function useApi<T>(fetcher: (signal: AbortSignal) => Promise<T>, deps: unknown[], options: ApiOptions = {}): ApiState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const loadedIdentity = useRef<string | null>(null);
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const navigate = useNavigate();
  const location = useLocation();
  const locationRef = useRef(location);
  locationRef.current = location;
  const identityKey = JSON.stringify(options.identity ?? deps);
  const resourceKey = JSON.stringify(deps);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    const identityChanged = loadedIdentity.current !== identityKey;
    loadedIdentity.current = identityKey;
    if (identityChanged) {
      setData(null);
      setErrorStatus(null);
    }
    setError(null);
    setLoading(true);
    fetcher(controller.signal)
      .then((result) => {
        if (cancelled) return;
        setData(result);
        setError(null);
        setErrorStatus(null);
        setSettledKey(resourceKey);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        if (cause instanceof ApiError && cause.status === 401) {
          const current = locationRef.current;
          navigate("/login", {
            replace: true,
            state: { from: `${current.pathname}${current.search}${current.hash}` },
          });
          return;
        }
        setError(describeError(cause));
        setErrorStatus(cause instanceof ApiError ? cause.status : null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  // The fetcher closure is intentionally not a dependency: callers encode the
  // resource in the deps array (the old hook's contract, plus identity).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);

  const reload = useCallback(() => setTick((value) => value + 1), []);
  if (loadedIdentity.current !== identityKey) return { data: null, error: null, errorStatus: null, loading: true, stale: false, reload };
  return { data, error, errorStatus, loading, stale: settledKey !== resourceKey, reload };
}

/** `watching`: the server holds no events for the run and keeps the stream open for a segment that continues it. */
export type SseStatus = "idle" | "connecting" | "open" | "watching" | "unavailable" | "closed" | "error" | "unauthorized";

export interface RunEventContext {
  /**
   * True for the frames a connection sends before its `ready` marker: the
   * run's buffered history, not what happens now — except for the running
   * segment such a replay can end inside, whose frames are live (see
   * `useRunEvents`).
   */
  replay: boolean;
}

export interface RunEventOptions {
  /** Ask the server to keep the stream open for a run it does not hold yet, instead of answering `unavailable`. */
  waitForResume?: boolean;
}

/**
 * Server-sent events over fetch-streaming, with reconnect and no 401 retry
 * loop. The callback receives every replayed and live event, told apart;
 * ordering and run identity remain the caller's responsibility.
 *
 * `waitForResume` is read when a connection opens and is not a dependency: a
 * stream asked to wait stays open through the segment it was waiting for —
 * reopening it the moment the run is running again would trade a live stream
 * for a replay. One turn does reopen it: a page that asked for no wait, opened
 * while the run executed elsewhere and answered `unavailable` — which ends a
 * connection for good — reads that the run stopped and asks to wait (dogfood
 * F-436, F-437). Every such turn does, not the first alone: a page that
 * watched a stopped run, then read it executing elsewhere and lost its
 * stream, is answered `unavailable` on reconnecting and must ask again once
 * it reads that the run stopped (dogfood F-464). A turn is counted in the
 * render that makes it, not in an effect after it: a page opened on a stopped
 * run asks in the render its record arrives, the same render that enables the
 * stream, and a count taken one render late would reopen the stream that
 * render had just opened — two connections, one aborted, for every such page.
 */
export function useRunEvents(
  runId: string | null,
  enabled: boolean,
  onEvent: (event: RunEvent, context: RunEventContext) => void,
  options: RunEventOptions = {},
): SseStatus {
  const [status, setStatus] = useState<SseStatus>("idle");
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const navigate = useNavigate();
  const location = useLocation();
  const locationRef = useRef(location);
  locationRef.current = location;
  const waitForResumeRef = useRef(options.waitForResume === true);
  waitForResumeRef.current = options.waitForResume === true;
  const askedBefore = useRef(options.waitForResume === true);
  const [waitTurns, setWaitTurns] = useState(options.waitForResume === true ? 1 : 0);
  if (options.waitForResume === true && !askedBefore.current) setWaitTurns((turns) => turns + 1);
  askedBefore.current = options.waitForResume === true;

  useEffect(() => {
    if (!enabled || runId === null) {
      setStatus("idle");
      return;
    }
    const controller = new AbortController();
    let active = true;
    let attempts = 0;

    const wait = (milliseconds: number): Promise<void> => new Promise((resolve) => {
      const timer = setTimeout(resolve, milliseconds);
      controller.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });

    const connect = async (): Promise<void> => {
      while (active) {
        setStatus("connecting");
        try {
          const token = getToken();
          const query = `runId=${encodeURIComponent(runId)}${waitForResumeRef.current ? "&waitForResume=1" : ""}`;
          const response = await fetch(`/api/events?${query}`, {
            headers: token ? { authorization: `Bearer ${token}` } : {},
            signal: controller.signal,
          });
          if (!active) return;
          if (!response.ok || !response.body) {
            if (response.status === 401) {
              setStatus("unauthorized");
              const current = locationRef.current;
              navigate("/login", { replace: true, state: { from: `${current.pathname}${current.search}${current.hash}` } });
              return;
            }
            throw new ApiError("Live stream could not connect", response.status);
          }

          const { EventSourceParserStream } = await import("eventsource-parser/stream");
          const reader = response.body
            .pipeThrough(new TextDecoderStream())
            .pipeThrough(new EventSourceParserStream())
            .getReader();
          attempts = 0;
          let readySeen = false;
          let watching = false;
          // What one run's connection is opened with is held until the frame
          // that says what it is. The registry replays the segment that ended,
          // whose `run-start` is history — or, for a connection that opens
          // after a resume began, the segment that is running now, whose
          // `run-start` is the live one a page watching the run reopens on
          // (ADR 0029; dogfood F-324). A trailing `run-start` no `run-end`
          // follows is that second kind: from it on, the frames are live.
          const held: RunEvent[] = [];
          const release = (): void => {
            let liveFrom = held.length;
            for (let index = held.length - 1; index >= 0; index -= 1) {
              const kind = held[index]!.kind;
              if (kind === "run-end") break;
              if (kind === "run-start") {
                liveFrom = index;
                break;
              }
            }
            for (const [index, event] of held.entries()) onEventRef.current(event, { replay: index < liveFrom });
            held.length = 0;
          };
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!active) return;
            const frame = value as { type?: string; data?: unknown };
            if (frame?.type !== undefined && frame.type !== "event") continue;
            if (typeof frame?.data !== "string" || frame.data.length === 0) continue;
            try {
              const event = JSON.parse(frame.data) as RunEvent;
              if (event.kind === "ready") {
                readySeen = true;
                watching = false;
                setStatus("open");
                release();
                onEventRef.current(event, { replay: false });
              } else if (event.kind === "waiting") {
                readySeen = true;
                watching = true;
                setStatus("watching");
                release();
                onEventRef.current(event, { replay: false });
              } else if (event.kind === "unavailable") {
                setStatus("unavailable");
                release();
                onEventRef.current(event, { replay: false });
                await reader.cancel();
                return;
              } else if (!readySeen && runId !== null) {
                held.push(event);
              } else {
                // A segment that began before the server could say it was
                // waiting is already live.
                if (watching) {
                  watching = false;
                  readySeen = true;
                  setStatus("open");
                }
                onEventRef.current(event, { replay: !readySeen });
              }
            } catch {
              // Ignore malformed frames; the next event resynchronizes.
            }
          }
          if (!active) return;
          setStatus("closed");
        } catch (cause) {
          if (!active || (cause instanceof DOMException && cause.name === "AbortError")) return;
          setStatus("error");
        }

        attempts += 1;
        await wait(Math.min(1_000 * 2 ** Math.min(attempts - 1, 4), 10_000));
      }
    };

    void connect();

    return () => {
      active = false;
      controller.abort();
    };
  }, [runId, enabled, navigate, waitTurns]);

  return status;
}

export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (intervalMs <= 0) return;
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function useDebouncedValue<T>(value: T, delayMs = 250): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = (): void => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}
