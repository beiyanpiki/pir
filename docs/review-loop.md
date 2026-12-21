# From evidence to findings

A pir run is a sequence of independent reviewer and verifier sessions. The
supervisor decides what to investigate next, keeps pending work, enforces
limits, and records results. Sessions provide evidence and structured
submissions; they do not own the run's durable state.

This guide describes the current loop in
[`src/core/supervisor.ts`](../src/core/supervisor.ts). For storage and transport
boundaries, see [the design guide](design.md).

## The question sets the evidence requirement

| Command | Target | What the verifier must establish |
| --- | --- | --- |
| `find` | diff from the resolved merge base to head | a real problem introduced or unmasked by the change |
| `audit` | one committed snapshot | a real problem that exists at that snapshot |

Change review requires attribution. A suspicious path already present on both
sides needs evidence that the change made it fail or exposed it. Audit has no
comparison side: an old defect is still in scope when it exists in the selected
commit.

Both modes look for a concrete causal chain: a reachable trigger, the code
responsible for the behavior, and an incorrect outcome. Guards, callers,
contracts, tests, and alternative paths can disprove a proposed finding. The
verifier revisits that chain independently rather than adopting the reviewer's
assertion.

## Reading the reviewed code

`read_code` and `search_text` read immutable git revisions. Change sessions can
select `head`, the requested `base`, or `merge-base`, which is the actual old
side of the diff. Audit evidence uses `head` only. Tool output carries commit
provenance and pagination information.

`get_change` pages files, hunks, and raw hunk lines, including removed code.
For deleted or renamed files, old-side reads use the explicit old path. Audit
reviewers use `list_snapshot_files` to navigate the pinned tree.

A change-mode reviewer also receives the change's file list up front — path,
status, churn, and the change-mode filter's exclusion reason for a withheld
file, capped at 60 entries with an explicit remainder line (ADR 0004 Part IV). The list
is the projection `data.run.files[]` records, so the prompt cannot disagree with
the run record. The reviewer is asked to account for every listed file before
`finish_round` — investigated, or explicitly skipped with a stated reason in
`coverage` — and a stated skip is a valid pass: no read is enforced in a
discovery round, and coverage that omits a file is visible to the operator
rather than fatal to the run.
What discovery leaves unread is not lost, though: a hunk no session received is delivered to a session by a coverage pass (next section), and a pass must read each delivered hunk's region at head before it may finish. A large change is split before discovery starts — one session per slice of the diff, each with its files' hunks in its prompt (ADR 0027, "Change-review scheduling") — so its hunks are covered by sessions that own them rather than found unread afterwards.

Built-in filesystem reads and codegraph queries are navigation aids. They can
reflect a different revision, so pinned reads are needed to support a claim
about the target. A truncated page or a search with no matches cannot prove
that a guard or caller is absent.

On a change review with a structural index, the supervisor computes a bounded structural map of the change once per run and hands it to every reviewer session — the angle sessions, the slice sessions (ADR 0027) and the coverage passes (ADR 0025) included — as a `STRUCTURAL MAP` section placed right after the changed-file list and ahead of a slice's or a coverage pass's delivered hunks (ADR 0026). The map names, for each changed file, the definitions whose extent meets a hunk — with their head line range and the hunks that touched them — and the callers of each of those definitions with their call-site line, the call sites inside the change listed first; a changed symbol's contract has to hold at every site that reaches it, so the prompt asks the reviewer to read those sites before widening with `find_symbol`, `find_callers` and `find_references`. The map comes from the unpinned index and is bounded (at most 60 files, 6 symbols per file, 8 call sites per file), so it is navigation of the same kind as the queries — never evidence, to be confirmed with pinned `read_code` — and an absent entry proves nothing. A degraded index changes nothing: no section, no index query, and the reviewer navigates with `find_*` alone; when the index is available but knows none of the changed files, or the map cannot be built, the run says so on stderr and goes on without it.

The model sessions are read-only. They inspect test source as evidence but
cannot execute tests or edit code.

## Candidate lifecycle

```mermaid
flowchart LR
    Reviewer[Reviewer] -->|record_candidate| Dedup[Deduplicate]
    Dedup --> Pending[Pending verification]
    Pending --> Verifier[Fresh verifier session]
    Verifier -->|submit_verdict| Verdict[Confirmed, rejected, or uncertain]
    Verdict --> Memory[Assess applicable prior decisions]
    Memory --> Stored[Persisted result]
    Pending -->|run stops| Candidate[Stored candidate]
```

The reviewer calls `record_candidate` for each supported hypothesis. The
collector validates its category, severity, evidence, and snapshot anchors,
then builds a stable fingerprint from claim, trigger, category, and
feature/entity scope. Line numbers are not part of the fingerprint.

Anchors normally refer to head; a file entirely deleted by a change can use
its merge-base location with an explicit evidence note.

Within a run, exact fingerprints and sufficiently similar claims in matching
entity/category scope are deduplicated. Fresh candidates enter a queue ordered
by severity. This queue, the deduplication baseline, and verified results are
separate.

A reviewer session must call `finish_round` to submit its summary, further
focus, completion signal, and optional coverage, unresolved questions, and
blockers. Missing that call makes the session fail. Candidates already
submitted through tools can still be recovered and persisted on the handled
failure path.

Each candidate is checked in a fresh verifier session. `submit_verdict` yields
`confirmed`, `rejected`, or `uncertain`, with rationale and confidence. Missing
verdicts become `uncertain` with `missing-verdict`; provider/session failures
become `uncertain` with `provider-error`. Those execution failures increment
`verificationErrors`.

A transient provider error does not get that far on its own. Before a session fails, its failed model request is retried: at most five retries, waiting 10, 20, 40, 60 and 60 seconds, without sending the turn again. Only a request that never recovers ends the session, and a quota, plan or billing limit is never retried at all. Each retry is one progress line (ADR 0028).

Tools execute sequentially. The terminal submission (`finish_round` or
`submit_verdict`) must be the only tool call in its assistant turn, after
evidence gathering and other collector calls have finished.

`confirmed` and `uncertain` consume the finding limit. Rejected and
decision-suppressed results do not. Pending candidates are returned separately
as `pendingFindings` and counted by `pendingCandidates`.

## Change-review scheduling

A change review defaults to two loop rounds, at most eight verifications per
round, and ten reported findings. These are ceilings; a review can finish with
fewer findings or none. There is no default token ceiling.

At the start of a round, existing pending work takes priority. A discovery
session runs only when the queue is empty and the reviewer has requested more
investigation. After discovery, the supervisor verifies as many queued
candidates as the limits allow. A later round can contain only verification.

`--max-rounds` counts both discovery and verification-only rounds. The loop
ends when discovery is complete and the queue is empty, a budget or report
limit is reached, or two consecutive rounds produce no new information. An
empty discovery result can continue if the reviewer requests another pass and
the limits allow it.
Coverage passes sit outside that count (ADR 0025). Whenever the loop would stop with an empty queue, no budget spent and diff hunks still unread, it runs one more round instead: a fresh reviewer session that receives the next unread hunks inline — at most 40 hunks and 24,000 characters a pass, change-set file order, a hunk too large for one pass continued by later passes at line granularity until its last lines land — and must read each delivered part's region at head — a continued hunk's delivered lines, not the whole hunk — before `finish_round` is accepted. Passes repeat until the diff is covered, so a run with passes can report more rounds than `--max-rounds`; an exhausted `--max-tokens` or wall-clock budget, the `--max-findings` cap and a pending verification queue still stop them. A pass never clears the reviewer's completion signal or its request for another round, and `incomplete` keeps its meaning.

A large change does not wait to be found unread: when the reviewed diff is over 48,000 characters, or over 24 files with at least 12,000, round 1 itself is a slice fan-out (ADR 0027) — one reviewer session per slice of the diff, at most 16 slices and at most 4 sessions at a time, in place of the general discovery session. A slice is a few files that belong together — a definition with the call sites the change touches inside it, a test with the source it tests, the rest in change-set file order — of at most 32,000 characters where the diff allows. A file whose diff is oversized — over 200,000 bytes, too large for any one prompt — is not withheld: the slice that owns it is delivered in parts, a contiguous one to each of several sessions of that same round while the plan has a slice to spare, each part recording only the defects in the lines it carries, and the rest goes to the coverage passes. Such a diff is covered by delivery alone — every line must have reached a session that completed — so a part whose sessions both fail is delivered again by a coverage pass, and the run still ends `incomplete` naming it. Each session owns its files and receives their hunks in its prompt, so those hunks are covered the moment it starts and it must read each delivered hunk's region at head before `finish_round`; it records only defects in its own files, under the one `--max-findings` cap shared by every slice — which therefore binds sooner than on a single session: candidates recorded past the cap stay pending, and the run ends `incomplete` (raise `--max-findings`, or pass `--max-findings unlimited`, when every candidate must be verified). The slices' candidates are deduplicated across slices and verified by the same drain in the same round; a later general round, if any slice asks for one, gets every slice's summary labelled `[slice N]`. `--angles` is skipped on a change that fans out, and `--slices off` restores the single general session.

The fan-out tolerates failure where a single session could not. A slice session that fails is retried once with a fresh session; a slice that fails twice is recorded — the run ends `incomplete`, naming the slice, its files, the error and how many of its hunks reached no session — and its hunks go to the coverage passes like any other unread diff when the run's ceilings let one run; when a budget or the findings cap has already ended the run, they are delivered to nobody, and the slice's line says so. Only a round in which every slice failed fails the run.

Later discovery sessions receive bounded summaries and code-only verification
feedback. Historical issue decisions stay verifier-only. Feedback from a
verifier is withheld when it received or queried issue history, preventing
decision rationale from being passed back into discovery.

Change-review rows are written on run completion or the handled failure path.
Stored pending candidates can be inspected with:

```bash
pir findings list --status candidate --json
```

This is inspection, not automatic queue resumption: a new invocation starts
a new review run. A run that stopped is continued explicitly (ADR 0029):

```bash
pir find --resume <run-id> --max-rounds 18   # or: --resume latest
```

The run keeps a checkpoint — one JSON row per run, rewritten at every round
boundary and at every terminal path, in the same transaction as the finding
rows — and the resume starts from that and nothing else. It restores the
reviewer's carry-over (the last summary, the focus, the verifier's code-only
feedback), the round counter and the round records, the coverage ledger, the
tokens spent, the candidate list with its dedup baseline, and the queue with
each queued candidate's row. Three things are checked before any session
exists:

- **Identity.** Base and head, the model and the verifier model, the thinking
  level, the language packs with their activation, the project-rules hash
  and the user background's hash must be the run's own. Any difference
  refuses the resume whole (exit 2), naming each field and both values. Only
  a flag asks: `PIR_VERIFIER_MODEL`, `PIR_VERIFY_CONCURRENCY` and
  `PIR_MIN_CONFIDENCE` in the resuming shell are not read, so the run keeps
  what it started with unless `--verify-model`, `--verify-concurrency` or
  `--min-confidence` names another. One run has no reviewer model of its
  own — it started on the provider's default — and is continued only from a
  shell that resolves none either: one whose `PIR_MODEL` or pi default names
  a model is refused, since the run's rounds would change model; unset it
  there. The pir build may differ: that is reported
  in a progress line, and the resume goes on.
- **Standing.** The decision the loop would make at the top of its next
  round, made on the restored state. A resume that would stop at once is
  refused with the loop's own reason and the limit that moves it.
- **Liveness.** A `running` row whose heartbeat (`review_runs.updated_at`,
  kept fresh by session events) is under ten minutes old is taken for live.
  `--resume-force` continues it anyway, and skips nothing else.

The resumed segment continues the same run row. Rounds and tokens already
spent count against the limits — raise what stopped the run, every other
limit is inherited, and the wall clock restarts. The convergence counter
starts over. Queued candidates are verified against their own rows and are
never discovered again; a row that already carries a verdict is not
rewritten, so a `pir feedback` decision made between two segments stands.
The run's fan-out options (`--angles`, `--slices`) are its own: a resume
neither changes nor accepts the flags, it keeps the options the run started
with. One from the round-0 checkpoint comes to round 1 as a new run does:
with nothing queued it plans round 1's fan-out and runs it. A round-0
checkpoint can carry queued candidates too — a slice that settled before a
sibling's session died — and then round 1 drains them and no fan-out runs:
the fan-out is round 1's alone (ADR 0029). One from a later checkpoint runs
no fan-out again.

## Audit scheduling and coverage

Audits enumerate the committed git tree, apply scope/exclusion rules, and
partition reviewable text into deterministic work units. Each unit owns files
or line ranges. Reviewers may follow dependencies elsewhere in the snapshot,
but those context reads do not expand the unit's coverage obligation.

The same pending queue and verification drain are shared across units.
Verification drains before another discovery session is scheduled. Global
deduplication, `--max-findings`, and the optional token budget span the whole
audit. Audit rejects `--base`, `--uncommitted`, `--branch`, and `--max-rounds`.

Each unit gets up to two discovery attempts by default. The prompt asks the
reviewer to read its owned ranges; the current completion check verifies that
every owned **file path** had a successful pinned head read in that session.
It does not measure exhaustive reading of every line. A completion claim
without those reads causes a retry, then a blocked unit if the obligation
remains unmet. A request for another pass is retried within the attempt limit.

Audit candidates are checkpointed after discovery sessions, before their
verification. Verdicts update the same durable rows. File and unit transitions
are also stored as the run progresses, so stored findings and coverage can be
examined before a long audit ends. There is no automatic restart of an
interrupted audit; a stopped or interrupted one is continued explicitly
(ADR 0029 Part II):

```bash
pir audit --resume <run-id> --max-tokens 150000000   # or: --resume latest
```

An audit keeps its checkpoint — the round history, the focus and prior summary, the error counters, the per-unit retry summaries and the tokens spent — beside the rows that already are its state: the unit and file-coverage ledger rows, the target it recorded when it began (snapshot commit, tree, scope version, planner version, scope), and the finding rows. The resume rebuilds the snapshot and plan from the recorded commit and scope and checks them: a different tree, scope version or planner version, a `--head` that is not the run's commit, or a `--path`/`--skip` that names another scope is refused (exit 2) before any session, as is an identity that differs, an audit that would stop at once (its findings cap reached, its token ceiling spent) or one with nothing left to run or verify. Units already `reviewed` are not run again; a `pending` or `in-progress` unit is scheduled while its attempts are under the cap, its attempts carrying over — an attempt is on its unit's row from the moment its session opens, so one a kill interrupts mid-session is counted too, and one interrupted on its last attempt is written `failed` and not run again; a `failed` unit runs again while its attempts are under the cap; a `blocked` unit stays blocked. Candidate rows are verified against their own rows, never discovered again; a row that already carries a verdict is not rewritten. Tokens are cumulative, the wall clock restarts, the run keeps its id and rounds, and an incomplete audit with work left prints the command that continues it as a `resume:` line (JSON `resume`, beside `run.resumed` and `run.limits`).

A long local audit can outlive its terminal with `pir audit --detach` (ADR 0016 Part IV): the run continues as a detached background process, its log is `~/.pir/logs/<jobId>.log`, and its receipt records the final exit code once it settles. That is durability, not resume — a killed detach is not restarted or continued by itself, and an unsettled receipt whose log stopped growing is how a killed detach is told apart from a running one; there is no watchdog. For a change review, `pir find --resume <run-id>` continues such a run by hand (ADR 0029); for an audit, `pir audit --resume <run-id>`. Two concurrent detaches are distinguished by their receipts and logs, not by `pir audit coverage --latest`.

Coverage records the work that was completed:

| File state | Meaning |
| --- | --- |
| `reviewed` | all owning units completed their allotted review |
| `partial` | some owning units completed |
| `unreviewed` | no owning unit completed |
| `blocked` | selected content or an owning unit could not be reviewed |
| `failed` | an owning unit failed |
| `excluded` | default policy or `--skip` excluded the file |
| `notSelected` | the file is outside `--path` selection |

`reviewed` is a process claim, not proof of defect-free code. Binary-extension,
symlink, submodule, and oversized entries in scope stay visible as blocked.
Stopping at a finding or token limit leaves the remaining scope accounted for.

`coverage.units` and summary counters are returned in JSON; per-file records
are stored in SQLite. `suspectedDuplicates` is advisory: similar reports across
units are flagged for inspection without automatically suppressing a possibly
independent defect.

## Historical decisions and fix memory

Reviewer memory packs contain project, feature, entity, and verified-fix
context. They omit historical issue decisions. Bootstrap and refresh are
explicit operations that create or update summaries; reviews do not run them
automatically.

Before verification, the supervisor matches issue history by fingerprint,
scope, claim, category, and supporting paths. The verifier receives decision
IDs, triggers, provenance, rationales, and stale markers. It assesses each
eligible ID separately with `stillApplies`; an unassessed ID does not suppress
a finding. A legacy single boolean is accepted only for a single matched ID.

Suppression requires both trusted provenance (`user_explicit` or
`verified_fix`) and explicit applicability. Supported suppressive decisions
are `expected`, `false_positive`, `accepted_risk`, and `wont_fix`. A verifier
can confirm a technical defect while also confirming that the user previously
accepted that same risk. The stored result then retains the applicable
decision status.

Code or contract changes can make the old decision inapplicable. Staleness
prompts revalidation rather than automatically invalidating a decision, and
the absence of a stale flag does not establish freshness.

Marking a finding `fixed` records an unverified resolution. `verify-fix` checks
committed HEAD against the original trigger. A successful check records a
verified fix; a reproducing trigger reopens the finding. Inspect
`verifiedFixed`, `triggerStillReproduces`, and `rationale` in its result.

## Limits, incompleteness, and exit codes

Token budgets are checked between sessions. An in-flight session may exceed
the remaining budget; pir does not cancel that model turn at the limit.
`--max-tokens` and other numeric limits must be positive integers, and
`--max-tokens unlimited` removes every token ceiling.

The wall clock is checked between sessions in the same way, and a session that is waiting out a provider rate limit when it expires is not cut short. Retry waits are wall-clock time (ADR 0028): a run can overshoot a wall-clock budget by the retrying session's remaining waits — up to 190 seconds for the request in flight, and up to that for each request it makes afterwards.

`find` and `audit` have no default token ceiling (ADR 0006, as amended on 2026-12-07): an absent `--max-tokens` and `--max-tokens unlimited` both mean no ceiling, and rounds and the findings cap are what bound a run. An explicit `--max-tokens N` is one hard whole-run ceiling measured on total tokens. It also refuses new verifier admissions mid-drain, so pending candidates stay unverified, and the stop is reported in `stoppedBecause` (and structurally as `budgetStop: {kind, reason}` in the run manifest) while `incomplete` is computed exactly as before. A budget stop is never deferred: the loop ends at the stop and whatever is still queued is reported as pending.

`data.incomplete` covers pending candidates, verification execution errors,
unfinished change discovery, and incomplete audit coverage. Audit additionally
returns `incompleteReasons`. A persisted run uses status `incomplete` when
those conditions remain.

For `find` and `audit`, exit behavior is:

| Condition | Exit code |
| --- | --- |
| `--fail-on none` and a result was produced | `0`, even when incomplete |
| a `confirmed` or `uncertain` finding meets the configured threshold | `1` |
| no qualifying finding, but a gated review is incomplete | `3` |
| no qualifying finding and the gated review completed | `0` |
| invalid usage | `2` |
| execution fails before producing a result | `3` |

Automation should check both the process code and the result diagnostics.

## Session metrics and transcripts

`usage` reports SDK-accounted input, output, cache-read, and cache-write tokens,
total tokens, cost, session durations, tool calls, and repeated read/search
calls. Output tokens already include billed reasoning. `usageComplete` is true
only when every charged session supplied usage. Missing usage remains missing;
it is not a measured zero.

`estimatedTokens` is the budget counter: measured tokens when supplied,
otherwise an estimate from available text. `durationMs` measures the review
run; summed session durations measure session work. `uncertaintyReasons`
separates `missing-evidence`, `tool-limit`, `provider-error`, and
`missing-verdict` outcomes.

With `PIR_TRANSCRIPTS=1`, retained SDK messages and effective session metadata
are written beside the database. These snapshots are useful for investigation,
but are not provider request captures. Thinking depends on provider/SDK output,
and compaction may replace earlier context.

## Evaluating changes to the loop

The model-free suite covers tool validation, scheduling, session isolation,
persistence, and output rules. [Live evaluation](../tests/eval/README.md) uses
committed labeled scenarios and is opt-in with `PIR_EVAL=1`.

Paired comparisons use the same fixtures and independently copied seed memory.
Scoring matches findings one-to-one by claim, location, category, and severity;
extra reports and duplicates count against precision, and uncertain matches
do not count as confirmed successes. Recall and precision need to be read
alongside usage completeness, cost, elapsed time, verification errors, and
pending work. Deterministic test results alone do not establish model quality.
