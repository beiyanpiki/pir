# ADR 0025: Coverage passes — delivering unread diff hunks until the change is covered

## Status

Accepted (2026-12-07).

## Context

The change-mode coverage ledger ([ADR 0003](0003-findings-quality-roadmap.md) decision 2; `src/core/change-coverage.ts`) records whether a reviewer session received each diff hunk of the reviewed change. It is an account of "did the reviewer read the change", so it counts only deliberate channels and is never padded by navigation: body-less listings and mechanically collected candidate evidence are not reads.

The ledger's only intervention was one forced follow-up round per run, whose focus entry listed at most 12 unread hunks and asked the model to page them. A reviewer that then read one or two still ended the run with the rest unread. Real runs on the development machine finished typical two-round reviews at 30/32, 61/88 and 63/75 hunks, and 17/23, 11/13 and 22/30 files; one 26-file review spent 96 tool calls and 8.6M prompt tokens and still left 33 of 96 hunks unread. Downstream projects gate merges on `hunksCovered/hunksTotal` and `filesCovered/filesTotal` — one failed at 81/177 hunks and 27/61 files. The maintainer's requirement is that a review covers every changed file; in practice, that it reads every changed file.

Two earlier decisions shape the answer. [ADR 0011](0011-deferred-and-rejected-directions.md) Part I rejected slicing large changes because the evidence pointed at attention, not structure, and named "large PRs that still leave hunks unread" as the condition to revisit. [ADR 0004](0004-change-mode-review-pipeline.md) Part II keeps coverage out of the `incomplete` contract: a quality signal must not become a correctness gate. Since then #180 made `get_change` listings count when they inline a hunk whole, and #183 removed the default token ceiling, so a run is bounded by rounds, the findings cap and an explicit budget rather than by a hidden token stop.

## Decision

**What counts as covered.** A hunk is covered when its content reached a reviewer session through one of three deliberate channels: (1) raw diff lines returned by `get_change`, paged explicitly or inlined whole by a listing (#180); (2) a head `read_code` window intersecting the hunk's new-side interval; (3) a coverage pass — the supervisor inlines the hunk's raw lines, or their leading slice, in a reviewer session's prompt, and the hunk is covered once that session was prompted. An inlined hunk is received content for the same reason a paged one is: it is the same lines a `get_change` page returns, placed in front of the model by construction instead of by its choice. A session that was never created covers nothing.

**Planning.** `ChangeCoverage.nextCoveragePass` walks the undelivered hunks in change-set file order and then hunk index, and packs them while the chunk stays within 40 hunks and 24,000 characters — the review tools' own output cap, so a pass costs about one large tool result. A hunk larger than one pass is continued across passes at line granularity: the first pass delivers its longest leading slice of whole lines, each later pass resumes at the first line still undelivered, and the hunk counts as covered only once its last lines land — a leading slice alone never covers a hunk, which would be the over-claim #180 removed for listings. A single line longer than the bound is cut to it and visibly marked, and counts as that one line. Every pass makes progress — a new hunk, or at least one further line — so the passes end. Planning never touches the ledger: delivered lines are recorded only when the session that received them is replayed, and the remainder's delivery is the supervisor's, never a request to the model.

**Scheduling.** A pass is scheduled at the loop head, at every non-budget exit. The exit reason — reviewer completion, the round limit, convergence — is decided with the same precedence and wording as before; when nothing is pending, no token or wall-clock budget is exhausted and a pass can be planned, the pass is scheduled instead of stopping. A pass therefore bypasses only the round limit and the convergence stop, the two reasons that mean "discovery has nothing more". Budgets, the findings cap and a non-empty verification queue end the run exactly as before (the F-123 and F-124 rules).

**Round-limit exemption, monotone `needsReview`.** Passes are not counted by `--max-rounds`, so a run with passes can report more rounds than the flag allows. A pass never clears `needsReview`: whether discovery has more to investigate is discovery's verdict, and a pass can only add an open question of its own.

**The read check.** `finish_round` gains an optional guard at the tool boundary, after audit mode's read requirement. For a pass the guard refuses the call while any delivered hunk's new-side region has not been read at head in that session — diff lines delivered are not code the model opened — and it refuses at most twice: the third call is accepted, so a session that will not read cannot loop. Hunks with no new-side lines (deletion-only) have no head region and are exempt.

**Failure semantics.** A failed pass session fails the run like any reviewer round, and the hunks it delivered still count: they reached the session with its prompt (the F-122 replay).

**Coverage still never gates `incomplete`.** ADR 0004 Part II stands. What changes is which reviewer sessions the supervisor schedules and what counts as a delivered hunk, not the `incomplete` and exit-code contract; reviewers still never gate.

**No new knobs.** The two bounds are internal constants, not flags. The forced coverage round, its focus entry and `forcedCoverageRoundUsed` are removed. Each pass round and its session ref carry `coveragePass: true`, its transcript is `reviewer-rN-coverage.json`, and progress reports `coverage pass N: delivering K unread diff hunk(s) across F file(s) (B of T unread)`.

Dated note (2026-12-08): the pass's live `session-start` run event carries `coveragePass: true` as well, mirroring how ADR 0027 put the slice fields on the live session — the manifest and session refs above are unchanged, and the web timeline labels the pass session from either source.

Dated note (2026-12-18): the read check asks for the delivered lines. A hunk continued across deliveries carried the hunk's whole new-side interval on every part, so each session that received a slice of it was asked to read the whole hunk at head — the same lines once per pass, and for a large new file, which is one hunk, the file entire in every session that received a slice. `nextCoveragePass` now gives a part the interval from its first to its last added line (`deliveredRegion`, `src/core/change-coverage.ts`): a whole hunk keeps its own interval, a context line delivered between two added lines lies inside their region, and a part with no added line has none to read. The prompt's ask is unchanged — the whole file when it is short, else the enclosing symbol — and stays above the floor the guard enforces. What a session is *refused* for is what it received and nothing more, which is the rule [ADR 0027](0027-slice-fan-out-of-a-large-change.md) already applied to hunks the inline cap left out (dogfood F-239).

Dated note (2026-12-18): a delivery is placed, not counted, and a hunk delivered in parts is covered by delivery alone. The ledger kept one line count per hunk and added each replayed delivery to it, which is exact while passes alone deliver a hunk — they continue one another, so a count is a prefix. The parts of an oversized diff reach their sessions in parallel ([ADR 0027](0027-slice-fan-out-of-a-large-change.md), note of the same date; [ADR 0004](0004-change-mode-review-pipeline.md) Part I as amended), and settle in any order: a count skips over the lines of a part whose sessions failed and has the passes resume inside a part that did complete. So `recordHunk` takes the delivery's offset and the ledger keeps the delivered runs of a hunk; a pass resumes at the first line no completing session received and delivers up to the next one that some did. Every hunk of a diff the fan-out delivered in parts is marked (`markDeliveryOnly`) and covered by delivery alone from then on: the read rule is a hunk's, and there a session reads no more than its own part — had reads counted, a failed part's own reads no less than a sibling's, no pass would run for it or for a remainder no slice was spare for. And what a pass leaves of a hunk counts every line later passes deliver, the lines of its other undelivered runs included, so a hunk is reported delivered only once none is.

## Consequences

- One fresh, bounded session per chunk. A pass costs its prompt plus at most about 6,000 tokens of diff; a change with N chunks costs N sessions, and nothing at all when discovery already covered the diff.
- `--max-rounds` no longer bounds a run's total reviewer sessions: it bounds discovery and verification rounds, and passes are bounded by the diff itself and by an explicit budget, the findings cap or a pending queue. The help text, the user guides and the skill docs say so.
- A delivered hunk counts as covered although the pass may end without the model having judged it carefully — the read check proves only that the region was opened. That is the ledger's existing stance: a first `get_change` page covers a hunk the same way.
- Line granularity leaves one residual: a single raw line longer than the whole bound is delivered cut, visibly marked, and counts as delivered. Everything else a hunk contains reaches a session.
- A model that ignores the read instruction costs up to two refused `finish_round` calls per pass before the round is accepted.
- Scripted test reviewers that never read the diff now trigger a pass, so fixtures outside the coverage tests read it through `readWholeDiff`.

## Revisit conditions

- Measured pass transcripts show a negligible findings yield for the cost: tighten the trigger, for example to runs with whole files uncovered.
- The 40-hunk and 24,000-character bounds prove too small or too large for real diffs: adjust them, or exempt generated-like paths from delivery.
- Large changes need parallel attention rather than sequential passes: a slice fan-out builds on `nextCoveragePass` and `hunksUncoveredByReads`, under [ADR 0011](0011-deferred-and-rejected-directions.md) Part I's conditions. Met on 2026-12-08: [ADR 0027](0027-slice-fan-out-of-a-large-change.md) builds the fan-out on that packing (with a path filter) and that read check.
- A consumer asks for coverage to be a hard guarantee: that reverses [ADR 0004](0004-change-mode-review-pipeline.md) Part II and must be decided there first.

## References

- Implementation: `src/core/change-coverage.ts` (`nextCoveragePass`, `hunksUncoveredByReads`), `src/core/supervisor.ts` (`findIssues`), `src/agents/prompts.ts` (`coveragePassLines`), `src/agents/reviewer.ts`, `src/tools/collector-tools.ts` (`createFinishRoundTool`).
- Behavior docs: `docs/review-loop.md` ("Reading the reviewed code", "Change-review scheduling") and `docs/for-llm.md` (the coverage ledger paragraph).
- Tests: `tests/unit/change-coverage.test.js`, `tests/unit/prompts.test.js`, `tests/unit/collectors.test.js`, `tests/integration/supervisor.test.js`.
- Related decisions: [ADR 0003](0003-findings-quality-roadmap.md) (the coverage ledger), [ADR 0004](0004-change-mode-review-pipeline.md) Part II (coverage never gates), [ADR 0011](0011-deferred-and-rejected-directions.md) Part I (slicing deferred; its coverage condition is what this decision addresses).
