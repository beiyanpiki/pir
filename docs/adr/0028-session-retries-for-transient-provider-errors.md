# ADR 0028: Session retries for transient provider errors

## Status

Accepted (2026-12-08).

## Context

A review session has no tolerance for provider rate limits. On 2026-12-08 a 66-file change review, with slice fan-out switched off, started beside eight concurrent sessions on the same provider account; one reviewer session failed 38 seconds after process start with `reviewer session failed: 429 {"code":"1302","message":"您的账户已达到速率限制，请您控制请求频率"}`, and the whole review failed. Parallel sessions multiply the exposure — angle fan-out today, slice fan-out next — because every session is another chance for one transient 429 to fail the run. Remote webhook reviews gate merges, so a transient limit becomes a failed gate.

The SDK already retries. `AgentSession` sends a failed model request again without sending the user turn again, after an exponential backoff, once it has classified the error as transient. Its default policy is three retries at 2, 4 and 8 seconds — 14 seconds in total — which an account-level limit shared with concurrent sessions does not clear in that time. pir set no `retry` key in `createReviewSettings`, so that default applied to every pir session.

## Decision

**1. Every pir session retries a transient provider error under one explicit, bounded policy.** `createReviewSettings` (`src/agents/session-factory.ts`) sets `retry: { enabled: true, maxRetries: 5, baseDelayMs: 10_000, maxAgentDelayMs: 60_000 }` from three named internal constants: at most five retries per failed model call, waiting 10, 20, 40, 60 and 60 seconds — the SDK's backoff, `baseDelayMs * 2^(retry-1)` capped at `maxAgentDelayMs` — so a call that never recovers fails after 190 seconds of waiting at most. Long enough to outlast an account-level rate limit, short enough that a hard outage still fails inside a few minutes.

**2. The classification stays the SDK's.** pir adds no classifier of its own. A rate limit (HTTP 429, Z.ai code `1302` among them), an overload, a 5xx and a dropped connection are retried. A quota, plan or billing limit is not — Z.ai code `1308`, which arrives as an HTTP 429, `insufficient_quota`, `quota exceeded` — so pir keeps failing fast on those: waiting cannot clear them.

**3. There is no flag.** Like the thinking level, this is the sessions' default behavior. The settings are assembled in memory and never merged with project or global Pi settings, so neither an operator's `settings.json` nor a repository can loosen or tighten it.

**4. Every retry is one bounded progress line.** The SDK emits `auto_retry_start` when it schedules a retry and `auto_retry_end` with `success: false` when a session gives up. `createRunEventSink` reduces each to one line — `model request in reviewer session failed; retry 1 of 5 in 10s: <reason>` and `reviewer session gave up after 5 retries: <reason>` — that goes to the caller's progress channel (the CLI's stderr line, a serve job's log) and to the run-event bus as a `progress` event with `phase: "info"`, the kind compaction already uses, so the live view needs no new event kind. The reason is the provider's error flattened to one line of plain text and cut at 120 code points: never the whole payload. A session that recovers prints nothing more. The summary call a compaction makes spends the same retry budget and reports its retries the same way (`context summary in reviewer session failed; …`).

**5. Nothing is cut short, and the docs say so.** Retry waits are wall-clock time. Budgets are checked between sessions, so a session that is retrying when a wall-clock budget expires runs to its end, and the run overshoots the budget by that session's remaining retry waits: up to 190 seconds for the request in flight, and up to that for each request it makes afterwards. `--model-timeout` is per attempt and does not shorten a wait. This decision builds no abort plumbing.

**Rejected alternative: a cross-process request limiter.** It would address the cause — too many concurrent requests on one account — but needs coordination pir does not have ([ADR 0024](0024-parallel-server-reviews.md) keeps admission process-local) and cannot help against other tenants of the same account. Retries inside the session need none of that and cover every source of a transient limit. **Rejected alternative: a flag.** Operators would have to know to turn on behavior a review needs by default. **Non-goal: retries inside the provider adapters.** pir leaves the SDK's `retry.provider` settings at their defaults; the session budget is the only retry layer it configures.

## Consequences

- A transient rate limit that clears within 190 seconds no longer fails the session, and so no longer fails the review or the merge gate it serves.
- A session that keeps failing waits up to 190 seconds before it reports its failure, where the SDK default waited 14; a run on an account that is hard down waits that long for its first session to fail. The `gave up` line says why.
- A run with a wall-clock budget can overshoot it by its in-flight sessions' retry waits, as stated above. The run neither measures nor reports the overshoot.
- With the slice fan-out ([ADR 0027](0027-slice-fan-out-of-a-large-change.md)) a slice session that fails is retried once with a fresh session, which carries this retry budget again: a slice that keeps failing can wait up to 380 seconds before the review ends incomplete. Slice and angle sessions that retry at the same time print lines that do not say which session is retrying.
- Sessions outside review rounds (`summarize`, `memory bootstrap`, `memory refresh`, `verify-fix`) retry under the same policy but have no event tap, so they print no retry line: on a rate-limited account they now wait where they used to fail quickly, and silently.
- A compaction whose summary call keeps failing gives up after the same five retries. The compaction then fails as it did before, and the session goes on with its context unchanged.
- The schedule rests on the SDK's formula and the fail-fast list on its classifier. If a future SDK version changes either, the waits and the list change with it; the tests pin both.

## Revisit conditions

- A run is seen to overshoot a wall-clock budget by an amount that matters: build the abort plumbing. `AgentSession.abortRetry()` ends a wait once it has begun, so a deadline could stop a retrying session without discarding its turn. It is a no-op inside the `auto_retry_start` listener, because the SDK creates its abort controller after emitting the event; the call has to come from a later task.
- Rate limits are routine on an account even with these retries: add an explicit cross-run request limiter with its own configuration and observability, as ADR 0024 already names, instead of lengthening the waits.
- `summarize`, `memory bootstrap`, `memory refresh` or `verify-fix` sessions are seen waiting silently on a rate-limited account: give those call sites the same progress tap.
- Parallel slice or angle sessions are regularly seen retrying at once, their lines indistinguishable: put the slice or the angle in the line.
- The SDK changes its defaults, its backoff formula or its classifier, for example a new limit code that must not be retried: re-pin the tests and restate the schedule here.

## References

- Implementation: `src/agents/session-factory.ts` (`createReviewSettings`: the three constants and their rationale), `src/observability/run-events.ts` (`describeSessionRetry`, `RunEventSinkHooks`, the retry branch of `sdkEvent`), `src/core/supervisor.ts` (`findIssues` and `auditIssues` hand the sink their progress channel).
- Tests: `tests/unit/session-retry.test.js` (the policy in the settings the session receives, the schedule through the SDK's `retryDelayMs`, the classifier), `tests/unit/session-retry-lines.test.js` (the lines and their bound, and real SDK sessions that recover, run out of retries and fail fast without a model), `tests/integration/session-retry.test.js` (a reviewer's and a verifier's retries reach the progress channel and the live bus once each, in change and audit mode, and a session that is retrying when the wall clock expires runs to its end).
- SDK: `@earendil-works/pi-coding-agent` 1.6.0, `AgentSession._prepareRetry` and its retry events; `@earendil-works/pi-ai` 1.6.0, `isRetryableAssistantError`, `retryDelayMs` and `retryAssistantCall` (the same policy for a compaction's summary call). The classifier stopped retrying Z.ai code `1308` in 1.5.0 (#11537).
- Behavior docs: `README.md`, `docs/README.zh-CN.md`, `docs/for-llm.md`, `docs/review-loop.md`, `docs/design.md`.
- Related decisions: [ADR 0024](0024-parallel-server-reviews.md) for the admission caps that multiply a run's model requests, [ADR 0006](0006-default-token-budget-with-grace.md) for budgets that are checked between sessions.
