# How pir is built

pir combines git snapshots, read-only Pi sessions, and repository memory to
produce structured review results. This document describes the implementation
in this checkout. [The review-loop guide](review-loop.md) explains how evidence
becomes a finding; [the agent guide](for-llm.md) covers operating the CLI.

## Entry points and shared code

The CLI chooses local or remote execution before dispatching a command. The
HTTPS service invokes the same command executor on the server. Pi extension
commands call the application services directly, sharing the review engine
and memory operations without going through the CLI parser.

```mermaid
flowchart TD
    CLI[CLI] --> Transport[Local or remote transport]
    Transport -->|local| Executor[Command executor]
    Transport -->|remote| Service[HTTPS service]
    Service --> Executor
    Executor --> App[Application services]
    Extension[Pi extension] --> App
    App --> Supervisor[Review supervisor]
    App --> Memory[SQLite memory and run records]
    Supervisor --> Git[Git snapshots and changes]
    Supervisor --> Sessions[Isolated reviewer and verifier sessions]
    Supervisor --> Memory
    Sessions --> Tools[Evidence and submission tools]
    Tools --> Git
    Tools --> CodeMap[Optional structural index]
```

The main boundaries are:

| Directory | Responsibility |
| --- | --- |
| `src/cli` | argument parsing, transport configuration, remote requests, job pickup |
| `src/app` | contexts, commands, result rendering, repository materialization |
| `src/core` | discovery scheduling, verification draining, budgets, audit coverage |
| `src/changes` | immutable revisions, diffs, working-tree snapshots, tree inventory |
| `src/agents` | Pi session isolation, prompts, usage, transcripts |
| `src/tools` | pinned evidence tools and structured collectors |
| `src/findings` | finding identity, statuses, deduplication |
| `src/memory` | SQLite repositories, feedback, bootstrap, refresh, synchronization |
| `src/plugins` | built-in language guidance and activation |
| `src/rules` | layered project rule files: loading, glob matching, prompt rendering, hash |
| `src/server` | HTTPS execution, jobs, read-only web access, live observation |
| `src/observability` | run events and manifests |
| `src/extension` | Pi commands and their lifecycle |
| `web` | the Ant Design X run workspace, built into `dist/web` |

## Two review targets

A change review and an audit ask different questions. They share sessions,
candidate identity, verification, budgets, and memory rules, but have different
discovery schedulers in `src/core/supervisor.ts`.

### Change reviews

`buildChangeSet` resolves the requested base and head to commits, finds their
merge base, and builds the diff from **merge base to head**. This distinction
matters when reviewing a branch against another branch: the requested base
can differ from the old side of the diff.

`find` defaults to the selected head's parent and head. `--uncommitted` creates
a synthetic commit from the working tree, including staged, unstaged, and
untracked content, using a temporary index. The user's index and branches are
preserved. For a review limited to uncommitted work, an explicit `--base HEAD`
also makes the intended comparison consistent across local and remote runs.

A change-mode reviewer also receives the change's file list before its first
read (ADR 0004 Part IV): path, status, churn, and the filter's exclusion reason for a
withheld file, capped at 60 entries with an explicit remainder line. It is the
same projection `data.run.files[]` records, so the prompt cannot disagree with
the run. The prompt asks the reviewer to account for every listed file before
`finish_round` — investigated, or explicitly skipped with a stated reason in
`coverage` — and a stated skip is a valid pass: no read is enforced in a
discovery round, and a run whose coverage omits a file is visible to the
operator, not marked failed.
Diff hunks no session read are instead delivered by coverage passes: further reviewer sessions outside `--max-rounds` that inline the unread hunks in the prompt and must read each delivered hunk's region at head before finishing, scheduled until the diff is covered or a budget, the findings cap or a pending verification queue stops them (ADR 0025).
A large change is split before discovery starts. When the reviewed diff is over 48,000 characters, or over 24 files with at least 12,000, `planSlices` (`src/core/change-slices.ts`) groups the reviewed files — a definition with the call sites the change touches inside it, a test with the source it tests, the rest in change-set order — into at most 16 slices of up to 32,000 characters where the diff allows — a file or a group too large for that is a slice of its own, and a change that cannot fit 16 slices is packed under a raised budget — and round 1 runs one reviewer session per slice through the angle fan-out's worker pool, at most four at a time (ADR 0027). Each session owns its files and receives their hunks in its prompt the way a coverage pass does, so those hunks are covered once it is prompted; it must read each delivered hunk's region at head before it may finish (a hunk the inline cap left out is the coverage pass's to read, under the same check) and records only defects in its own files. A file whose diff is oversized (`OVERSIZED_DIFF_BYTES`, 200,000 — ADR 0004 Part I as amended) is no longer withheld: the slice that owns it is delivered in parts, packed by the same ledger rules on a planning ledger while the plan has a slice to spare under the 16, each part a session of round 1 that records only the defects in the lines it carries. The ledger places each part's delivery where it lies in the hunk (`recordHunk` takes its offset) and marks every hunk of the file (`markDeliveryOnly`) covered by delivery alone from then on: a failed part's lines — whole hunks, or a gap between the parts that completed — and a remainder past the budget are the coverage passes', whatever was read of the file. The round is composed like an angle round (`composeFanoutRound`): one cross-slice dedup and one verification drain. A slice that fails is retried once and then recorded — the run ends `incomplete` with `sliceFailures` naming the slice and how many of its hunks reached no session, and the slice's hunks go to the coverage passes when one can run — and `--angles` is skipped on a change that fans out. `--slices off` restores the single general session.

### Audits

`buildRepoSnapshot` inventories the committed tree with git, recording blob
IDs, file modes, sizes, scope selection, and content classification. Its
inventory is the audit coverage denominator. Neither the working filesystem
nor the structural index decides which files belong to the snapshot.

`--path` selects literal files or directory prefixes; repeated paths form a
union. `--skip` adds exclusions using `*`, `**`, and `?`, or literal prefixes.
Default exclusions cover dependency directories, build output, lockfiles,
minified files, and pir state. Selected non-reviewable entries such as
symlinks, submodules, binary extensions, and files over 1,000,000 bytes are
marked blocked.

The planner groups files by module, using exact snapshot line counts. The
current planner allows up to five owned ranges and 1,200 lines per unit;
files over 800 lines are divided into 500-line chunks. These are scheduling
limits, not separate model token budgets. One run-wide budget, finding limit,
and deduplication state span every unit; the audit budget is unlimited
unless `--max-tokens` is set, and so is the `find` budget (ADR 0006, as amended).

`pir audit --dry-run` (#56) runs the same snapshot and planner and reports
head/tree ids, per-selection and per-classification counts, and the planned
unit count without creating a run or invoking a model. `pir audit coverage
(--run <id>|--latest)` reads the per-file ledger a run persisted through
`upsertProgress`. `--max-findings unlimited` (#57) removes the report cap:
result envelopes and run manifests carry `maxFindings: null` plus an explicit
`maxFindingsMode` of `capped`/`unlimited`, and every supervisor budget check
passes through a null cap while token/round budgets still bound the run.

## Evidence and session isolation

Evidence tools resolve `head`, `base`, and `merge-base` to the pinned commits.
`read_code`, `search_text`, and `get_change` return bounded pages with
provenance and continuation information. Audit sessions replace diff access
with `list_snapshot_files`; they have no comparison revision.

Built-in `read`, `grep`, `find`, and `ls` tools, and optional codegraph queries,
help navigation. They may describe the checkout or index rather than the
selected commit. A snapshot claim therefore needs confirmation through pinned
tools. Candidate anchors are validated against the selected head. An entirely
deleted file in a change review can instead use its merge-base location,
recorded with an explicit old-side evidence note.

`PiSessionFactory` creates a fresh in-memory session for each reviewer round
and each candidate verification. Its explicit resource loader loads no
ambient AGENTS files, SYSTEM files, skills, extensions, prompt templates, or
hooks. Settings are assembled in memory and the built-in tool allowlist
contains only read operations. The SDK model runtime still reads authorized
model credentials and selected model/thinking preferences. The SDK appends
its own `<model>` and `<cwd>` sections after pir's system prompt (since
1.9.1, with no opt-out); they name the model and working directory and carry
no instructions, and the session-factory tests pin that section set.

Those settings carry a fixed retry policy (ADR 0028): a model request that fails with a transient provider error is retried at most five times, waiting 10, 20, 40, 60 and 60 seconds, while a quota or billing limit still fails at once. `createReviewSettings` sets it from internal constants — no flag, and no project or global setting changes it — so every session built on the factory has it. The SDK's retry events are reduced in `createRunEventSink` to one bounded progress line per retry, which reaches the caller's progress channel and the run-event bus like any other `info` progress.

Repository content, tool output, and retrieved memory enter these sessions as
untrusted evidence. Installed pir language packs are a separate source of
review guidance. Agents have structured submission tools but no source-edit,
shell-execution, or decision-memory-write tools.

The reviewer prompt can additionally carry one explicit, user-supplied
background block (`--background` / `--background-file`, ADR 0016 Part I). It is
sanitised, hard-capped, delimited, and labelled as context rather than
instruction; it is injected after every process rule and immediately before
the evidence block, and every verifier session keeps its prompt unchanged.
Only its provenance is persisted: `run.json.background` records the source,
the canonical sha256 of the supplied text, the character counts, and the
truncation flag — never the text itself.

On change reviews with a structural index, the supervisor also computes a bounded structural map of the change once per run — the definitions each changed file touches and who calls them, with call-site lines — and every change-mode reviewer prompt (angle and slice sessions included) carries it as a `STRUCTURAL MAP` section right after the changed-file list; it is unpinned navigation rather than evidence, a degraded index leaves the prompt unchanged, and a map that cannot be built never fails the review (ADR 0026).

## Findings and durable state

The reviewer submits candidates through `record_candidate` and finishes with
`finish_round`. Each verifier submits one `submit_verdict`. Plain assistant
text is not parsed into either a candidate or a verdict.

The supervisor keeps three collections: known candidates for deduplication,
pending candidates for verification, and verified results. Only `confirmed`
and `uncertain` results consume the reporting limit. A result can also retain
`rejected`, `expected`, `false_positive`, `accepted_risk`, or `wont_fix` status.

Change reviews persist findings and remaining candidates when the run ends,
including the handled reviewer-failure path. Audits checkpoint candidates
after discovery sessions, update the same rows after verification, and persist
unit/file coverage transitions during execution. This makes progress visible
during long audits. Reading stored candidates does not resume them in a later
run — only a run checkpoint does, and only for the run that wrote it.

A run also keeps a **checkpoint**: one JSON row per run in `run_checkpoints`, written before the first session, rewritten at every round boundary and at every terminal path, in the same transaction as the finding rows and the run's final status. It carries what the next round reads and nothing else persists — the reviewer's carry-over (last summary, focus, verifier feedback), the loop's counters, the coverage ledger, the budget spent, the candidate lists with their row ids, and the limits and identity the run started under. A process that dies therefore loses at most the round it was in; the checkpoint is the only thing a later continuation of the run may start from, and nothing reads it before then.

`find --resume <run-id|latest>` (ADR 0029) is that continuation, in `src/core/resume.ts` and the head of `findIssues`. The run is resolved first — its checkpoint must say resumable, which is written from the work left alone: true at the round-0 checkpoint and at every round boundary of a run still going, and at the end for an `incomplete` or `failed` run with work a resume picks up, or a complete one with diff no session read. What the heartbeat (`review_runs.updated_at`) decides is not what was written but whether the resume may take the row now: a `running` row whose heartbeat is less than ten minutes old looks live and is refused unless `--resume-force` is given; a complete run with diff no session read is resumable all the same — and the resumed segment then builds the run's own change set and options: its range, its models and its limits are the run's recorded values where the flags name no others, while its thinking level and its language packs are resolved again from the resuming shell and refused if they differ; a `--rule` or `--background` the run started with is kept only as a hash and must be given again (dogfood F-293). Before the row is reopened it refuses, with exit 2, if any input differs (base and head, the models, the thinking level, the language packs, the project-rules hash, the user-background hash — a different pir build is only reported) or if the loop's own top-of-round decision, the `loopTop` the loop itself uses, would stop at once on the restored state — unless the review is over — its reviewer done, nothing queued — on a row still `running`, a process that died after its last round boundary before it wrote the run down, whatever the loop's wording of the stop (at the findings cap it is the cap; dogfood F-372): that resume runs no session and writes the run down. It then reopens the row conditionally — `reopenRun` repeats the liveness test in its own `UPDATE` — restores the review state, the coverage ledger and the budget, and enters the loop at the next round number without having sent a heartbeat of its own. Persistence at the terminal paths is row-aware (`persistFindings`): a row that already carries a verdict is returned as it stands, a queued candidate's row takes its verdict in place, and only what has no row is inserted. `audit --resume` (ADR 0029 Part II) applies the same rules to the audit loop: the snapshot and plan are rebuilt from the target the run recorded and a different tree, scope version, planner version, `--head` or scope is refused; the coverage ledger is restored from the persisted unit rows (`CoverageLedger.restore`) and the review state from the finding rows (`FindingStore.toCandidate` / `toVerified`, the fingerprint rebuilt and checked, the queue seeded from the still-candidate rows); the queue follows the state table — reviewed units reused, pending and in-progress units scheduled, failed units while their attempts are under the cap, blocked units kept; attempts and unit summaries come from the rows and the checkpoint; and the preflight uses `auditLoopStop`, the function the loop itself uses. Only the current segment's transcript refs are mapped to finding ids at a terminal path.

A run is persisted as `completed`, `incomplete`, or `failed`. Pending
verification, verification execution errors, unfinished discovery, or unfinished
audit coverage prevent a clean completion. The public result also includes
the stop reason and measured/estimated usage.

## Repository memory

The memory facade opens a SQLite database in WAL mode and exposes five
knowledge layers, alongside run records and finding evidence:

| Layer | Stores | Typical writer |
| --- | --- | --- |
| Project | responsibilities, conventions, invariants, risk areas | bootstrap or explicit user knowledge |
| Feature | feature scope and behavior | bootstrap/refresh or user knowledge |
| Code entity | symbol contracts, notes, freshness metadata | bootstrap/refresh or user knowledge |
| Issue decision | claim, trigger, decision, scope, rationale, provenance | user feedback |
| Finding resolution | original trigger and post-fix state | user feedback, then fix verification |

The reviewer receives a bounded memory pack of project, feature, entity, and
verified-fix context. Historical issue decisions and their rationales remain
verifier-only. Bootstrap and refresh are explicit model-backed operations;
starting a review does not automatically summarize the repository.

A matching suppressive decision takes effect only when it has a trusted source
(`user_explicit` or `verified_fix`) and the verifier explicitly marks that
decision's `stillApplies` as true. Agent summaries cannot grant suppression.
The original decision stays recorded when current code no longer fits it.

`feedback fixed` records a claimed fix with `verified: false`. `verify-fix`
checks the original trigger at committed HEAD, upgrades a verified resolution,
or reopens a finding when the trigger still exists. `remember` stores explicit
project, feature, or symbol knowledge. These user operations append feedback
events for auditability.

### Identity and storage paths

Project identity is computed from repository history and origin:

```text
projectId = sha256((normalizedRemote ?? "local") + "\0" + rootCommit)
```

Branches and checkout paths are absent from the key. Different clones share
memory identity when their normalized remote and root commit match. Concurrency does not change that key or split the database: all branches and PRs of one project share its memory database, while run rows, findings, audit coverage, and transcripts stay isolated by run id. A bundle review and a registered Gitea PR for the same project therefore share memory but never a run record or transcript directory.

For ordinary local opens, database resolution is:

1. Explicit application `dbPath`
2. `PIR_MEMORY_DB`
3. `<repo>/.pir/memory.sqlite` when `PIR_STATE_IN_PROJECT=1`
4. `PIR_STATE_ROOT/<projectId>/memory.sqlite`
5. Platform state directory: Linux uses `$XDG_STATE_HOME/pir/<projectId>` or
   `~/.local/state/pir/<projectId>`; macOS uses Application Support and Windows
   uses AppData.

Bundle and registered-repository service flows pass an explicit central
database path, so state survives deletion of the temporary worktree.

`memory sync` exports knowledge and version metadata, merges with the server,
and applies the merged snapshot locally. Both stores converge; user/verified
knowledge outranks agent summaries and newer versions resolve conflicts within
the same authority level. Logical feature, entity, and decision records are
reconciled across replicas. Findings, review runs, audit coverage, transcripts,
and feedback-event logs are not synchronized.

## Remote execution

Client configuration selects a transport, not a different engine. Repo-context
commands normally use `/v1/review`:

1. The client resolves refs and identifies the repository.
2. It creates a git bundle in a throwaway temporary bare repository whose
   `objects/info/alternates` points at the checkout's object store (resolved
   via `git rev-parse --git-common-dir`, so linked worktrees work): the
   source repo is never written, a read-only `.git` is sufficient, and
   concurrent invocations cannot collide (#46). Thin bundle first for change
   reviews when a base is available; other repo commands send full history.
   `find --uncommitted` is the one local-write exception — it records
   working-tree objects in the source repo before packing.
3. The service imports the bundle and creates a detached temporary worktree at the pinned head in a fresh UUID-named directory.
4. The shared executor runs against that worktree and the central database.
5. The worktree is cleaned up; the result and durable state remain.

A missing thin-bundle prerequisite causes the client to resend full history.
The server verifies the requested head exists in the shipped repository. Named
refs are pinned to SHAs before execution. Bundles carry unpushed history and
synthetic working-tree commits, so the service needs no origin credentials.

Registered repositories are an alternative: `repos add` creates a server-side
clone and `--repo <name>` materializes a worktree from it. These commands use
`/v1/exec`; fetching a private registered origin requires server credentials.
`/v1/review` rejects a bundle request carrying `--repo` with HTTP 400 and points at `/v1/exec`, so a bundle cannot re-target a registered clone. A registered `/v1/exec` target is resolved and its project id frozen before admission; an unresolved target stays globally exclusive rather than guessing a project.

Either flow coordinates per project directory with an owner-aware file lock
under `<PIR_REPOS_ROOT>/.locks/` (pid + process start time, never inside the
project dir it protects). Fetch, the shared `refs/pir/last-bundle` read, the
head pin and the worktree checkout are one critical section, as are worktree
removal, clone install and purge; the review itself runs outside the lock.

Repository operations sharing one `PIR_REPOS_ROOT` must run on the same host and in the same PID namespace. A matching hostname alone does not identify that namespace. Within this deployment boundary, a lock can be reclaimed if the owner PID is gone or belongs to a different process (verified by the kernel's start token). An unreadable owner record is never broken on an age heuristic.

A leftover `.break` mutex is never reclaimed automatically: a stale deletion could remove a live recovery mutex and let two processes delete each other's newly acquired main locks. If the `.break` owner is provably dead, acquisition fails immediately and names the path. Stop the related processes and confirm none are running before removing the file by hand. Preparation, including a CodeGraph seed build, can make a waiter queue for minutes; there is no degraded-mode fallback for that wait.

Purging a clone or rebuilding a corrupt bundle cache is refused while linked worktrees are registered. A purge deletes the clone before unregistering it, so a failed purge never strands an unreachable registration.

### Queueing, reads, and jobs

`pir serve` admits mutating executor work through a bounded, process-local scheduler instead of one global serial chain. `--review-concurrency N` (`PIR_REVIEW_CONCURRENCY`) sets the global slot count and `--project-review-concurrency N` (`PIR_PROJECT_REVIEW_CONCURRENCY`) caps admitted reviews per project; both default to `1`, and both must be positive decimal safe integers with flag > corresponding env > default and an empty env treated as unset. A slot spans repository preparation/materialization, command execution, and worktree cleanup; admitted maintenance work consumes one too, but waiting tasks do not. Raising only the global cap does not admit same-project parallelism.

The scheduler distinguishes three scopes. A `review` task is charged to its project and may run alongside different-project reviews up to the global cap; a Gitea PR also carries a `resourceKey`, so its whole orchestrate-and-publish lifecycle is mutually exclusive. A `project-exclusive` task (`memory bootstrap`/`refresh`/`feedback`/`remember`/`verify-fix`/`sync`) blocks review and maintenance for the same project. A `global-exclusive` task (`repos add`/`remove`, direct-workspace commands, unknown targets) waits for the pool to drain and blocks new admissions while it runs. Bundle `find`/`audit`, registered `--repo` `find`/`audit`, and different Gitea PRs can overlap within those caps; repeated same-head webhooks keep the existing re-review/dedupe behavior, and a run replaced by a newer head rechecks before publishing and stands down. Verified read-only commands still run outside this pool under their separate 16-request cap. SQLite reads use a read-only WAL connection and avoid migrations and index synchronization.

Workspace isolation is independent of concurrency: bundle and registered materializations use a fresh UUID-named linked worktree at an immutable pinned SHA, so overlapping runs of one project never share a checkout. The repository layer serializes shared mutations (registry, refs, seed index) with cross-process locks, and refuses to purge a project or rebuild a corrupt bundle cache while an active linked worktree still depends on it. CodeGraph keeps a private index in each worktree and a shared per-project seed protected by its existing cross-process lock.

Remote `findings list` and `findings show` first send only repository identity
to `/v1/review`. They read an existing database without uploading a bundle or
waiting for review admission. On first contact or an old database schema, the
client resends a bundle through the normal path.

Every queued `/v1/review` request has a job. With `async: true`, the service
responds with HTTP 202 and a job ID; clients poll `/v1/jobs/<id>` for the
result. A synchronous client's disconnect also leaves the job running and its
result available. Bundled remote audits use asynchronous submission by default.
In remote mode, `--detach` makes any find/audit submission asynchronous and returns right after acceptance (#53): stdout carries a submission envelope with the full job id; exit 0 attests acceptance, never review success. Wait paths render a poll-liveness line on state changes and about once a minute (#55) — connection alive and log growth, explicitly not review progress.

`GET /health` keeps its existing executor contract: `pending` counts running plus waiting admissions and `oldestPendingMs` is the oldest admission age; no new wire field was added. The admission scheduler is process-local, so a restart loses queued and running work; durable run rows and checkpoints remain, and separate serve processes do not coordinate.

In local mode the same flag keeps the run alive without a server (ADR 0016 Part IV). The CLI re-executes itself with `detached: true` and `stdio: ["ignore", logFd, logFd]` bound to `~/.pir/logs/<jobId>.log` (0600, directory 0700), writes a schemaVersion-1 receipt before the spawn, and the child settles that receipt from its exit hook (`settledAt`, `exitCode`). A signal death runs no exit hook, so an unsettled receipt plus a log that stopped growing is exactly how a killed detach is identified; there is no watchdog and nothing resumes it. The local receipt reuses the #52 layer instead of introducing a second record: `mode: "local"` carries `logPath`, no origin and no run id, and `pir receipts show` prints local follow-up commands instead of the remote jobs lane.

Jobs are process-local delivery records. They keep 2,000 recent log lines,
cap retained output at 32 MiB, and retain the latest 100 settled jobs. A restart
loses the registry and interrupts running work; it does not erase checkpointed
SQLite records. A job status of `completed` means command delivery completed;
its result code can still be nonzero.

Because that registry is volatile, every accepted async submission also writes
a client-side receipt under `~/.pir/receipts/` (0600, following
`PIR_CONFIG_DIR`): origin, job id, the locally computed project identity, the
pinned base/head, and the credential-free argv. Once the job settles, the run
id is copied from the result envelope's `data.run.id` — authoritative, never
guessed from the head. `pir receipts list/show` read them and print the exact
recovery commands; `pir jobs` surfaces them when an id no longer resolves.

Run-scoped recovery commands (`pir runs status`, `pir findings
list|show|export --run <url>`) talk to the server's read-only web tier
directly, keyed on the `<origin>/runs/<projectId>/<runId>` URL the web UI and
the receipts hand out. They perform no local git work, so they function from
any directory on an unconfigured machine. `findings export` walks all finding
pages and details with bounded concurrency and per-item retries, writes via a
temp file plus rename, and checkpoints completed findings next to the output
so an interrupted run resumes; a live run exports a snapshot marked
`complete: false`.

### Authentication and TLS

`PIR_SERVER_TOKEN` or `serve --token` protects execution, synchronization, and
job endpoints with bearer authentication. `/health` is public. TLS comes from
an explicit certificate/key pair or an automatically generated self-signed
pair. If generation is unavailable, plain HTTP requires `PIR_ALLOW_HTTP=1`.

The client's remote response wait (#54) resolves once per invocation —
`--remote-timeout` > `PIR_REMOTE_TIMEOUT` > `server.timeoutSeconds` > 1800s,
`0` disabling — and is normalized into the environment so the review, jobs
and web-tier paths share one dispatcher.

The web tier's viewer credential is deliberately separate from the execution
token: `--viewer-token` > `PIR_VIEWER_TOKEN` > `server.viewerToken`, with no
fallback in either direction. Env and config viewer tokens are bound to the
configured server origin and are never sent to a foreign origin a run URL
might name — only the explicit flag travels.

Client `server.url` and token settings are independent of model credentials.
A remote client can omit its local model configuration entirely. The client's
`model` config and `PIR_MODEL` are not forwarded; an explicit `--model` is.
Host services use Pi settings/auth on the service machine. Container-only
`PI_AUTH_JSON`, `PI_API_KEY__<provider>`, and `PI_DEFAULT_*` are translated by
the Docker entrypoint into that same Pi configuration.

## Observation and the web explorer

The supervisor emits run and session events into a process-local event bus.
The serve live registry exposes those events to the browser through SSE.
Observation does not invoke review commands or change their scheduling.

With `PIR_TRANSCRIPTS=1`, settled SDK session snapshots are stored beside the
memory database in `transcripts/<runId>/`, together with a `run.json` manifest.
Snapshots include retained messages, tool calls/results, effective session
metadata, and usage. They are not raw provider requests; compaction can replace
earlier messages and thinking appears only when the provider/SDK supplies it.

The optional web explorer uses `PIR_WEB_UI_TOKEN`, separate from executor
authentication. It is read-only and uses SQLite WAL readers. The Ant Design X
workspace in `dist/web` is served at `/`. Without a viewer
token it opens only on a loopback bind. Enabling it sets `PIR_TRANSCRIPTS=1`
only if that variable is unset. Compose passes an empty value by default,
so recording there requires an explicit `PIR_TRANSCRIPTS=1`.
Runs executing in the same serve process stream live; local CLI or extension
runs appear as historical records when their state is accessible to the server.
The stream of a run the process does not hold closes with `unavailable`,
unless it is asked to wait (`waitForResume=1`): a page left open on a run
that stopped with something to continue is answered `waiting`, and the stream
then carries the first event of the segment that resumes the run in this
process (ADR 0029). `waiting` starts the page's cursor over: the segment to
come is numbered in a sequence of its own, and whatever the page folded
before was another process's, or a buffer the grace has evicted — kept,
every event of it would be dropped as already seen — the sessions fold of the timeline starts over with the cursor, for the same reason (dogfood F-400). A waiting page reads the run's record again every thirty seconds, since a resume started elsewhere never reaches the stream; and a record fetched before a restart carries the ended segment's end, which the page ignores once the stream has shown it the run starting again. A run still executing elsewhere is not waited for — its
checkpoint says resumable from its first write, and the page asks only for a
run that is not running — by its heartbeat, not its row alone: a row that
says `running` over a stale heartbeat is a process that died mid-round, and
the page reads that run as stopped, offers its resume and watches for it
(dogfood F-401). A page opened while the run executed elsewhere asked for
no wait and was answered `unavailable`, which ends its stream; when it reads
that the run stopped it asks to wait, and the stream is opened again — the
one turn that reopens a stream (dogfood F-436, F-437). A resumed segment's
sequence is shifted past the
segment before it, and that base outlives the registry's buffer: evicted with
the grace, the events of a run long ended are gone, the base stays: it is the
segment's highest seq, kept beside the buffer rather than read off its last
event, which the budget's passes thin (dogfood F-399). The bases are kept
for a bounded number of runs; a run still held keeps its own when the store
is full (dogfood F-435). A
connection that opens after a resume began is answered with the running
segment's replay and `ready`; the page takes that replay's trailing segment
for what it is, live, and reopens the run on it.

## Structural context and language packs

The codegraph adapter is optional. An installed and initialized index provides
symbol, caller, callee, and reference queries. If it cannot be used, pir exposes
`degraded: true` and continues with pinned file/diff tools. It does not
automatically run `codegraph init` on a user's checkout; index synchronization
is best effort and can be skipped with `--no-sync-index`. Every run logs the
codemap decision to stderr once — `codegraph active (N nodes, …)` or
`codegraph degraded (<reason>)`.

Serve mode needs one more step (#64): reviews execute in throwaway worktrees,
and codegraph fixes its index at `<path>/.codegraph` with no external-index
option, so an index in the project dir is invisible to the review by
construction. `PIR_CODEGRAPH=1` (opt-in) makes materialization seed an index in
the persistent project dir (registered clone or bundle cache), copy it into the
fresh worktree, sync it to the reviewed head, and copy the database back so the
next review syncs incrementally. Activation is best effort — on any failure the
worktree index is stripped and the review runs degraded rather than blocked or
served from a suspect index. Without the opt-in, serve reviews stay degraded
even when the CLI is installed in the image.

One known cost: activation runs inside the review's admission slot, so with the default single global slot the first review of a project (full index build, minutes on large repos) head-of-line blocks unrelated queued reviews, and re-seeding after a dropped seed repeats it. Additional global slots let unrelated projects proceed; raising both concurrency caps also permits same-project review execution to overlap after coordinated preparation. Worktree-private indexes and the shared seed lock are unchanged; preparation can still wait for the repository resource lock.

Built-in `frontend`, `golang` and `typescript` packs activate from marker files
at the selected head, or from `--plugins`. Markers are repo-relative literal
paths; a leading `**/` matches at any depth (root included) and a whole-segment
`*` matches one directory level. Each provides separate reviewer and
verifier guidance for change and audit modes. A pack without audit variants
can be detected for an audit but its change guidance is withheld.

## Project rules

Project rules are the declared counterpart to the learned memory pack: a rule
file pairs a path glob with review guidance, so a repository can carry review
conventions that are versioned with the code and applied only where they
belong. Three layers are loaded independently, highest priority first: the
`--rule <path>` flag, the repository file `<root>/.pir/rule.json`, and the
global `<config-dir>/rule.json` (default `~/.pir/rule.json`). For each
reviewed, non-excluded changed path the first matching rule wins — layers in
priority order, declaration order within a layer — which makes matching a
deterministic code decision rather than an instruction for the model to sort
out. Each layer may also carry its own `include`/`exclude` globs (exclude
wins), applied before rule matching.

A rule has a `path` glob and exactly one of inline `guidance` or a
repo-relative `guidanceFile` (`.md`, `.markdown` or `.txt`, at most 64 KiB,
resolved through `realpath` and required to stay inside the repository). The
reference is untrusted repository content: absolute paths, `..`, symlink
escapes, unknown extensions and oversized files fail the run before any
session exists. `mergeBuiltin` defaults to `true`; `false` makes the project
rule authoritative for its paths and withholds the built-in language-pack
guidance from reviewer sessions for that run (verifiers keep theirs), because a pack is rendered once for the whole session.
The winning rules render into one `PROJECT RULES` section placed after the
process rules and before the built-in language guidance and the memory pack,
with an explicit evidence-not-instructions preamble. Groups are sorted by
glob and file lists are sorted, so the section is byte-stable. A canonical
hash of the effective rules (canonicalized text, globs, include/exclude and
`mergeBuiltin`; never absolute paths) is recorded in `run.json` under
`projectRules`, and `pir config show` prints the loaded layers and rules.
`pir rules check <path>` answers the per-path question — winning layer and
glob, `mergeBuiltin`, canonical guidance and rules hash, or the gate that
stopped each layer — from the same matcher the prompt uses
(`matchProjectRule`); it opens no project database and starts no session
(ADR 0010 Part II). Rules are allowed in change-mode `find` only: audit has no diff to
scope them, and `--rule` is a local path, so remote mode rejects it while the
repository and global layers keep working from the bundle.

## Related decisions

- [Shared review machinery for change and audit targets](adr/0001-shared-review-executor.md)
- [Web payloads for long runs](adr/0002-web-ui-long-run-payloads.md)
- [Findings-quality roadmap](adr/0003-findings-quality-roadmap.md)
- [Change-mode review pipeline](adr/0004-change-mode-review-pipeline.md)
- [Snippet-anchored location correction](adr/0005-snippet-anchored-location-correction.md)
- [Default token budget with graceful truncation](adr/0006-default-token-budget-with-grace.md)
- [AACR benchmarks and verifier calibration](adr/0007-aacr-benchmarks-and-verifier-calibration.md)
- [Structured verifier rejection grounds](adr/0008-structured-verifier-rejection-grounds.md)
- [Layered project rule file and rule introspection](adr/0010-project-rules-and-introspection.md)
- [Deferred and rejected directions](adr/0011-deferred-and-rejected-directions.md)
- [Invocation inputs, outputs and long-running execution](adr/0016-invocation-inputs-outputs-and-long-runs.md)
- [Bounded parallel review admission on `pir serve`](adr/0024-parallel-server-reviews.md)

The ADRs record decisions at the time they were made. Current module behavior
is described above and in the source files.
