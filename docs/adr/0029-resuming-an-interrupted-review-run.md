# ADR 0029: Resuming an interrupted review run

## Status

Accepted (2026-12-21). Part I — the change review, `pir find --resume` — is
delivered by #197 (the run checkpoint) and the PR that adds the flag. Part II
— the audit, `pir audit --resume` — applies the same rules to the audit's
own durable state.

This supersedes the no-go of [ADR 0016](0016-invocation-inputs-outputs-and-long-runs.md)
Part II. That part's revisit condition — a user or automation request to
continue an interrupted run — has fired, for a change review rather than an
audit; the audit's resume follows under the same decision, as Part II
records. Its protocol is kept as it was written: identity compared field by
field and refused whole, limits cumulative, the wall clock restarted, an
explicit flag and never an implicit continuation.

## Part I — `find --resume <run-id>`

### Context

On 2026-12-21 a `pir find --max-rounds 12` review of a large change stopped
with `max rounds reached (12)` after spending about 85 million tokens. Its
confirmed findings stood, but its pending candidates were never verified and
its reviewer had asked for another round, so the result was not a clean
review. The operator asked to continue that run under a larger limit.
Nothing could. A run's next round needs what no table kept — the reviewer's
carry-over (the last summary, the focus, the verifier feedback), the loop's
counters, the coverage ledger, the tokens spent, the inputs and limits the
run started under — and a finding row cannot rebuild the candidate it came
from: the normalized claim and trigger that dedup reads are not stored, and
a change review writes its rows only when it ends. The only way forward was
a new run from round 1, spending the tokens again and reporting under a
second run id.

ADR 0016 Part II had already settled how a resume must behave and stopped at
no-go for want of a request. It also named what was missing on the ground —
identity and usage persisted on the run, a build identity anywhere — and
both are what #197 put in place.

### Decision

**1. The checkpoint is the only thing a resume starts from.** #197 keeps one
JSON row per run in `run_checkpoints`, written before the first session and
at every round boundary, and at every terminal path in the same transaction
as the finding rows and the run's final status. It carries everything the next round reads that nothing
else persists, a change review's candidates in full, each with the row it
already has. A run without a checkpoint — every run written before #197 —
cannot be resumed, and nothing reconstructs one from finding rows or
`run.json`: a resume that starts from a guess reports a review nobody ran.
A best-effort import of a pre-checkpoint run, should one ever be wanted, is
a separate decision with its own statement of what it loses.

**2. One run, one identity: compare and refuse.** The inputs the run's
report rests on must be the run's own. Any difference refuses the whole
resume with exit 2, naming every differing field and both values; there is
no partial reuse, because a report mixing two inputs has no field that says
which part came from which.

| Input | Recorded in the checkpoint | Differs at resume |
| --- | --- | --- |
| base, head | the resolved commits | refused |
| model | the spec after the flag > `PIR_MODEL` > pi settings precedence | refused |
| verifier model | `--verify-model` > `PIR_VERIFIER_MODEL`; neither named records none, and the verifier sessions then use the reviewer's model | refused — a resume naming a model for a run that recorded none names another |
| thinking level | pi's startup setting | refused |
| language packs | `name@version:activation` | refused |
| project rules | the canonical hash of what applied, and whether an explicit `--rule` was among it | refused |
| user background | the sha256 of the sanitised text | refused |
| pir build | the version and a digest of `dist/**/*.js` | reported, never refused |

The build is the one exception. Prompts and supervisor code change between
releases, and a rule that refused every run older than the last rebuild
would refuse every long-stopped run on the day pir is updated — which is
exactly when such a run gets resumed. The inputs are what the report claims;
the build that produced it is provenance, and the resume says when it
changed.

A flag that names an input is checked twice. `resolveResume` checks the
range and the models first: it needs nothing but the checkpoint, so a resume
with the wrong `--head` or `--model` is refused before a change set is
built. `compareResumeIdentity` then checks what has to be resolved to be
known — the packs at head, the rules, the background — and this is the last
check before the run row is touched. A resumed run inherits what its flags
do not name and what can be inherited — its range, its models and its
limits; its thinking level and its language packs are resolved again from
the resuming shell and the checkout at head, and a resume is refused when
they differ from the run's. A flag is what asks for another input: an
environment variable is not one.
`PIR_VERIFIER_MODEL` is not read on a resume, so a shell that exports
another verifier model continues the run under the run's own, and only
`--verify-model` is refused as asking for another (dogfood F-363); the
limits' own variables, `PIR_VERIFY_CONCURRENCY` and `PIR_MIN_CONFIDENCE`,
are not either (dogfood F-380). The reviewer's model is the run's own the
same way — with one case a resume cannot inherit: a run that has no model
of its own started on the provider's default, and a shell that now resolves
one (`PIR_MODEL`, a pi default) would run its next rounds on another. That
resume is refused, naming the model and the way out, which is the shell's:
unset it (dogfood F-381). Two inputs are kept only as hashes in the
checkpoint, never as text or a path — the user background and an explicit
`--rule` — so a run started with either needs the same flag again with the
same text or the same rule file, or the resume is refused. Of those, only an
explicit `--rule` could be mistaken for one that resolves again — the
repository's and the user's own rule files are found again where they were —
so the identity records that the run was given one (`ruleFlag`), and only
then does a resume ask for the same file again.

**3. Limits are cumulative, and what a resume does not raise it inherits.**
The rounds and tokens a run already spent count against the `--max-rounds` and
`--max-tokens` of the resumed segment: a ceiling that silently restarted would
be no ceiling. Every other limit — the findings cap, the verifications per
round, the verifier concurrency, the confidence threshold — is the run's own
unless the flag raises it. An absent flag is never the default: a run started
with `--max-rounds 12` and resumed bare still has twelve rounds, not two. A
round is spent when it completed: a run that fails inside a round keeps that
round unspent, and its resume runs it again under its own number, as it does
for a process that died inside a round — the tokens the failed round spent
stay spent (dogfood F-331), and an audit's failed unit attempt likewise; a
checkpoint written before that fix, by a build that counted the failed round,
is read as the counter now reads — the rounds that completed (dogfood F-383).
A round run again starts clean: one resumed from the round-0 checkpoint plans
round 1 anew, and when the fan-out runs, the slices that failed in the attempt
that died inside it are not this segment's failures — a review whose every
slice then succeeds is not incomplete (dogfood F-364). They go with the
fan-out, not with the restore: a round-0 checkpoint can carry a queued
candidate too — a slice that settled before a sibling's session died — and a
round 1 that drains the queue runs no fan-out; there the failed slice stands
as the run's failure, as it would had the run never stopped (dogfood F-408).
The wall clock is the exception, because it measures one process and a resumed
run is a new one: it restarts, under the length the run started with.

**4. Nothing starts when nothing can be done.** The decision at the top of
every round — stop, a coverage pass, or another round — is one function, and
the resume runs it on the restored state before its first session. A resume
that would stop at once is refused with the loop's own reason and the limit
that moves it: *has already run 12 round(s) … `--max-rounds` must be above
12 (try `--max-rounds` 18)*, or *has already spent ~85.0M tokens …
`--max-tokens` must be above that or unlimited*. A run that stopped by its
reviewer's completion is refused the same way when nothing is left: what it
left unfinished — a verifier error, a failed slice — is not work a resume
picks up, and with an empty queue and a read diff its checkpoint is written
not resumable, so `latest` does not name it either. The one completed review
a resume takes is one whose process died after its last round boundary,
before it wrote the run down: its row still says `running`, its findings
exist nowhere but in that boundary's checkpoint, and a refusal would leave
them there for good — the resumed segment runs no session and writes the run
down (dogfood F-343). What tells that crash is the review being over — its
reviewer done, nothing queued — not the loop's wording of the stop, which
at the findings cap is the cap (dogfood F-372). Diff no session has read
is work: the loop's next step for an empty queue is a coverage pass (ADR
0025), and a run whose ceiling refused it is written resumable and prints
the command that raises the ceiling — the reviewer's completion outranks the
ceiling as the stop reason, so the reason alone would not say so. Such a run
stands complete — its reviewer is done, nothing is queued, no exit code
moves — and `--resume` continues it all the same, `latest` names it, and the
result's `resume:` line says what is left: diff no session read (dogfood
F-299, F-303). The
convergence counter starts over at every resume, not only for a run that
stopped as converged: the operator asked to go on, and a run stopped at its
round cap after two dry rounds would otherwise be refused on the first
iteration by a reason no limit lifts. The two-dry-rounds rule still binds
the resumed segment from zero.

**5. One process per run.** A resumed segment reopens the run's own row, and
takes it only where no live heartbeat defends it. The heartbeat is
`review_runs.updated_at`: written at every round end and, since #197, at most
once a minute from session events, so one long session keeps it alive. A
`running` row whose heartbeat is less than ten minutes old looks live, and
the resume is refused; `--resume-force` says the caller knows that process
is gone, and skips that check and nothing else — a complete run, another
input or an empty next round are refused with it as without. `--resume
latest` names the project's most recent run that can be continued now: a
`running` row whose heartbeat is still fresh has not stopped and is passed
over, and `--resume-force` is what lets `latest` take it. The test is
made in the reopen's own `UPDATE` — `status != 'running' OR updated_at` no
newer than the cutoff — so two resumes that pass the earlier read together
still cannot both take the run. That test sees a live process only. A run
the other resume has already written down is `completed`, `incomplete` or
`failed`, which the `UPDATE` takes like any stopped run: the reopen also
compares the checkpoint against the one the resume read, byte for byte, in
the same immediate transaction as the `UPDATE` — every path that writes a
run down rewrites it — and a resume that finds another text is refused as
overtaken, `--resume-force` or not (dogfood F-425). The resumed segment sends no heartbeat of
its own before its reopen succeeds: one sent earlier would make a dead
process's row look live to the very resume trying to take it.

**6. Candidates are verified where they stood, never discovered again, and a
verified row is never rewritten.** A resumed run restores `known` as its
dedup baseline and the pending queue as the same objects, so round 13
verifies what round 12 left queued and discovers only what is new. A queued
candidate that already has its row keeps it: the verdict updates that row
in place, under the same display id, so no finding of a resumed run is
written twice. A row that already carries a verdict is returned untouched —
what the user decided about it between two segments, with `pir feedback`, is
the user's, and this segment's verdict would be the same one. The restored
verdict takes the row's status, so the run's verdict, its counts and the
cap read what the report shows; a queued candidate whose row the user
decided is not verified again. A priority the user moved between the
segments is the resumed report's too, whether the row carries a verdict or
is still a queued candidate's: the candidate verified this segment becomes
a finding with the row's priority, so the run's verdict and the row agree
(dogfood F-349, F-365). The resumed
discovery round receives the carry-over the stopped round produced: its
summary, its focus and the verifier's code-only feedback.

**7. One run id.** `reopenRun` puts the row back to `running` with its id,
its start and its target. The checkpoint's `resumes[]` records each segment
with its start, the limits it ran under and why the segment before it ended;
the manifest carries the same list. Rounds, usage and duration in the
report, the JSON envelope and `run.json` are the whole run's, every segment
together. The JSON envelope adds `run.resumed`, `run.limits` and `resume` —
the command that continues an incomplete run with the limit that stopped it
raised and, where the run started with one, the same `--rule` or
`--background` (decision 2: they are kept as hashes and cannot be inherited)
— and the text report prints the same command as a `resume:` line under the
incomplete verdict. Exit codes do not change: an incomplete run is
still incomplete, and still exits 3 under `--fail-on`.

**8. The non-resume path changes only where a stopped run can be
continued.** Exit codes and the order in which rows are written are what
they were. Stdout adds, and moves nothing: `find --json` carries
`run.resumed`, `run.limits` and `resume` in its envelope, and a text report
prints a `resume:` line for a result with something to continue — an
incomplete one, or a complete one with diff left unread. The loop's top-of-round
decision moved into the function the preflight shares; what it decides for
a run that started here did not move. `--resume` is refused with
`--uncommitted` (a resumed run reviews the range it started with),
`--angles` and `--slices` (a resume keeps the fan-out the run started with —
from the round-0 checkpoint it plans one itself), and `--preview`. Remotely it is forwarded as sent, like any flag: the server
continues the run from its own project memory, which must therefore hold
the run, and needs the same pir version to read the checkpoint.

**9. The web tier stays read-only.** It is GET-only by construction — every
`/api` route is a read, so the web tier can never start a review
(`src/server/web.ts`). Its part in a resume is to show a stopped run's
standing and offer the command that continues it: the run detail's `resume`
field reads the checkpoint (`resumable`, why not, what the run carries
over, the limits it ran under and the limits suggested), and the Run detail
page's Resume… dialog builds `pir find --resume` from it — `pir audit
--resume` for an audit, which has no rounds to raise — asking for an
explicit `--rule` or `--background` the run started with, which decision 2
keeps as a hash — for this checkout or for this server, without changing an
endpoint's method or starting anything. Not for this server where the draft
names a file on the operator's machine (`--rule`, `--background-file`), which
the CLI will not forward: there the dialog offers the local command and says
why. A page waiting for the resume reads the record again from time to
time, and ignores an end older than the start the stream showed it: a run
continued elsewhere is not watched forever, nor ended twice on the page.
`resume.complete` says of a
resumable run that it stands complete with diff no session read, read from
the row's own status: a failed run without a transcript manifest reads as
not incomplete from a page's side, and is neither complete nor a refused
coverage pass.

The live view follows. A resumed segment's `run-start` resets the live
registry's state for the run and shifts the segment's events past the previous
sequence, and a page open on the run reopens it in its projection — rounds
kept, the ended record cleared. A page opened while the run lay stopped would
learn nothing from a stream that closes at once: its request asks the events
stream to wait (`waitForResume=1`), the server answers `waiting` instead of
`unavailable` and holds the stream for the segment that continues the run in
its process, and the page goes live from that segment's first event — its
timeline too: the sessions fold starts over with the cursor, or it would drop
the segment's `session-start` frames as already seen and show the sessions of
the segment before (dogfood F-400). The page asks to wait for a run that
stopped, not one executing elsewhere — a checkpoint says resumable from the
moment it is first written — so a review running in a terminal is still
reported as not connected, not as watched. Liveness is the heartbeat's to say,
not the row's alone: a `running` row over a stale heartbeat is a process that
died mid-round, which finalizes nothing, and the page reads that run as
stopped — incomplete, Resume… offered, watched for its resume — until a stream
delivers its events again, which are the segment that resumes it whatever the
snapshot taken before it said (dogfood F-401). A page opened while the run
executed elsewhere asks for no wait, and is answered `unavailable`, which
ends its stream for good; when it reads that the run stopped it asks to
wait, and the stream is opened again for that — the one turn that reopens
a stream, the other, the wait ending because the segment it waited for
began, being the live one (dogfood F-436, F-437). A `run-start` that is a
connection's replay of the segment that ended is history and reopens nothing;
a connection that opens, or reopens, after a resume began is answered with the
segment that is running now, and from its `run-start` on those frames are
live: the page reopens on them and follows the run across a dropped
connection. A segment's first event is its `run-start` — the sink holds what
is narrated before it — so a resumed segment's events are shifted past the
segment before them whole, and a refused resume emits nothing. The shift
outlives the registry's buffer: a run's sequence base is kept past the grace
that evicts the segment's events, so a segment that continues a run long after
it ended still lands past what a page folded. The base is the segment's
highest seq, kept beside the buffer rather than read off its last event: the
budget's passes thin that buffer — deltas first, then its front — and a run
still held without its end can have lost the event that carried the seq
(dogfood F-399). The bases are kept for a bounded number of runs, and a run
still held is not the one that goes when the store is full: its base is
shifting that run's segment now (dogfood F-435). The segment's `run-end`
carries the run's duration and spend,
segments together, as the manifest written beside it does.

### Consequences

- An incomplete run is now a safe place to stop. `--max-rounds` can be a
  first budget rather than a guess that has to be right the first time:
  raise it and continue, and the rounds already paid for are kept.
- A process that dies mid-round loses that round and nothing else — in its
  first round too, and inside an audit's first unit, because the checkpoint is
  written before the first session. The next resume continues from the last
  round boundary once the heartbeat is ten minutes old, or at once with
  `--resume-force`.
- Every run writes one more row per round boundary. It is as large as the
  run's candidate list, which a change review keeps in full; it is local
  state and is not part of memory sync.
- A run older than #197 cannot be resumed — the 85-million-token run that
  prompted this among them. Its finding rows and, where transcripts were on,
  its `run.json` remain readable; what its next round needed was never
  written down.
- A process that is alive but silent for ten minutes — suspended with its
  machine, or frozen — is taken for dead, and `--resume` will continue its
  run beside it. If it then thaws, two processes write one run. The
  heartbeat is the documented liveness signal and sessions are bounded by
  `--model-timeout`, so this needs a fault outside pir; it is a known limit,
  not a case the design covers.
- The rounds of a resumed segment run on the current build's prompts. After
  an upgrade a run's round 13 may be judged by slightly different wording
  than its round 12; the resume says the build changed, and the inputs the
  report rests on are unchanged.

### Rejected alternatives

- **Start a new run seeded with the old findings.** It loses what makes the
  next round the next round — the carry-over, the coverage ledger, the
  accounting — and reports under a second run id, so the result is two runs
  that have to be read together.
- **Store enough on finding rows to rebuild candidates.** The normalized
  claim and trigger, the queue state and the reviewer's carry-over would
  turn the findings table into a second state machine. The checkpoint is one
  row, written where the loop already sits, and the rows stay what they
  were: the report.
- **Continue implicitly.** A `find` over the same range could pick up the
  last run on its own. ADR 0016 Part II's reason stands: a resume that can
  start silently is one nobody verified.
- **Continue the sessions, not the run.** Replaying a reviewer's own context
  from round 12 would carry everything and reconstruct nothing, but a
  transcript is a record of settled messages, not a wire capture —
  compaction may have replaced the earlier context — and the next round is
  built from state in any case. Session-level continuation is not attempted.
- **Refuse on a different build.** It would make every resume fail on the
  day pir is updated, for a difference that changes wording rather than
  inputs.

### Revisit conditions

- **A run from before checkpoints is to be continued.** The finding rows of
  a run this record predates — and `run.json` where transcripts were on —
  carry no carry-over, no coverage ledger and no per-role usage. Importing
  them is a decision of its own: a resume that started from an import would
  say so, and its token ceiling would have to be given explicitly.
- **The web tier is asked to start a resume.** The dialog builds the
  command and the tier stays read-only; submitting it from the page reopens
  that boundary, together with the server's token model.
- **A resume is refused for an input the run cannot reproduce.** The
  identity is compared field by field and only the build is let through; a
  refusal that names a default the provider moved, or a pack re-versioned,
  is the case for recording more of the input, not for comparing less.
- **If any fires:** a separate decision, keeping the checkpoint the only
  source of a resume and one run's id one identity.

### References

- [ADR 0016](0016-invocation-inputs-outputs-and-long-runs.md), Part II — the
  identity and state protocol this follows, and the no-go it lifts.
- [ADR 0025](0025-coverage-passes.md) — the coverage ledger a resumed run
  continues, and the passes its preflight can schedule.
- [ADR 0006](0006-default-token-budget-with-grace.md) — the token ceiling a
  resume inherits and must raise.
- `src/core/resume.ts`, `src/core/run-checkpoint.ts` and `findIssues` in
  `src/core/supervisor.ts`; `docs/review-loop.md` for the behavior.


## Part II — `audit --resume <run-id>`

### Context

An audit is the other half of the request this ADR answers: a long,
budget-bounded review that stops with work left. Its durable state already
exists in pieces — the work-unit and file-coverage ledger rows
(`audit_work_units`, `audit_file_coverage`), the target recorded on the run
row (`review_runs.target`: snapshot commit, tree, scope version, planner
version, scope), and finding rows written the moment a candidate is found and
updated in place with its verdict. What no row kept is the loop's own
carry-over — the round history, the focus and prior summary, the error
counters, the per-unit retry summaries, the tokens spent — which #197 put in
the run checkpoint. Part II applies Part I's rules to those pieces, and
ADR 0016 Part II's state table decides what each durable state means on
resume.

### Decision

**1. Rows are the state; the checkpoint is the carry-over.** A resumed audit
rebuilds its review state from the run's finding rows: every row is a
candidate for the dedup baseline, the rows still `candidate` are the pending
queue, and the rows that carry a verdict are the verified list
(`FindingStore.toCandidate` / `toVerified`; the identity is rebuilt from the
row's own fields and its fingerprint must reproduce, or the row is refused
rather than guessed at, because dedup and issue memory key on it). The
restored queue is ordered most severe first, as every discovery path orders
the one it found: the rows stand in discovery order, and which candidate a
ceiling lets in must not depend on where the run stopped (dogfood F-373).
The coverage ledger is restored from the persisted unit rows
(`CoverageLedger.restore`): the file records follow from the unit states, as
they do during a run. The round history, the focus and prior summary, the
investigation feedback, the error counters, the per-unit summaries and the
budget come from the checkpoint; the queue and the attempts come from the
unit rows.

**2. Identity is the snapshot and its scope.** The snapshot commit is the
identity's `head`; a `--head` given must resolve to that commit. The recorded
target supplies the scope (`--path`/`--skip`) the snapshot and plan are
rebuilt from — a `--path` or `--skip` given must match it, and a scope flag
left out is inherited. The rebuilt snapshot must carry the recorded tree and
scope version, and this pir's planner must be the recorded planner version:
rows and unit ids describe the plan that wrote them, so a plan that now plans
differently is refused rather than read against the old rows. The model,
verifier model, thinking level and language packs are Part I's comparison; a
different pir build is reported only.

**3. The state table is ADR 0016 Part II's.** A `reviewed` unit is reused, not
scheduled. A `pending` unit — no row yet — is scheduled. An `in-progress` unit
is scheduled again from the start; its attempt counts. A `failed` unit runs
again only while its attempts are under the cap
(`DEFAULT_MAX_UNIT_ATTEMPTS`); past it, it stays failed, as the run's own
semantics would have left it. A `blocked` unit stays blocked. Pending
candidate rows are verified against their own rows, never discovered again; a
row that already carries a verdict is returned as it stands — a decision made
with `pir feedback` between the two segments is the user's — and a candidate's
verdict updates that row in place, under the same display id. Attempts are
carried per unit from the unit rows, so the cap spans the resume boundary —
and an attempt is on its row from the moment its session opens (`in-progress`,
under its number), not from its end: a process killed mid-session runs no
failure path, and the row written at the start is what the resume counts
(dogfood F-405).

**4. Nothing starts when nothing can be done.** `auditLoopStop` — the findings
cap, then the budget — is the loop's own top-of-iteration decision, shared
with the preflight; a resume that would stop there at once is refused with
the limit that moves it. A run with no candidate queued and no unit the state
table would schedule has nothing to continue and is refused too — unless
its row still says `running`: then its process died after its last unit's
checkpoint and before it wrote the run down, and the resumed segment runs
no session and writes the run down, as Part I does for a change review
(dogfood F-343). A unit interrupted on its last allowed attempt has none
left: it is not scheduled again, and stands as failed from the resume on
(dogfood F-376). An
incomplete audit is written resumable only when `auditHasResumableWork` says a
resume would have something to do — a queued candidate, or a unit pending,
in-progress, or failed with attempts left; one whose units are all reviewed,
blocked or failed past the cap is not a run `latest` names. The liveness
rules, the conditional reopen and the heartbeat gating are Part I's, as is
the wall clock that restarts.

**5. One run id, the whole run's accounting.** The resumed segment reopens the
run's own row and records itself in the checkpoint's `resumes[]` and the
manifest; rounds, usage and duration are the whole run's. Only the current
segment's transcript refs are mapped to finding ids at a terminal path: an
earlier segment's refs that reached one carry their `findingIdMap`, computed
with its own runtime ids, which a later segment cannot reproduce — and the
refs of a segment whose process was killed carry none, since no terminal path
wrote it and the runtime ids it would have mapped died with that process. The JSON adds
`run.resumed`, `run.limits` and `resume` — `pir audit --resume <run-id>` with
the limit that stopped the audit raised — and the text report prints the same
command as a `resume:` line; exit codes do not change. An audit has no round
limit, and `--max-rounds` stays refused with `--resume`.

### Consequences

- A long audit's token ceiling can be a first budget: raise it and continue,
  and the units already reviewed are not paid for again.
- A failed unit gets its second attempt across a resume when the process died
  before giving it one; a blocked unit stays blocked, as its verdict — the
  reviewer declared completion without the owned reads — says.
- A resumed unit runs on the current build's prompts and the project's
  current memory pack; the build change is reported, the inputs the report
  rests on are unchanged (ADR 0016 Part II's caveat on mutable context).

### Revisit conditions

- **A resumed audit refuses more than it continues.** The state mapping is
  read off the ledger; if resumed audits keep stopping at a scope or an
  identity refusal that selects the same work — a `--skip` spelled another
  way is the known one — the comparison gives way before the operator does.

### References

- [ADR 0016](0016-invocation-inputs-outputs-and-long-runs.md), Part II — the
  identity and state protocol and the state table this part follows.
- `src/core/supervisor.ts` (`auditIssues`), `src/core/coverage.ts`
  (`CoverageLedger.restore`), `src/memory/finding-store.ts` (`listByRun`,
  `toCandidate`, `toVerified`); `docs/review-loop.md` for the behavior.
