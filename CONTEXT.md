# Project context — pir domain vocabulary

A glossary of the terms this codebase uses. Implementation details live in
[docs/design.md](docs/design.md); this file only fixes what words mean.

- **Change review (find)** — a review whose findings must be *introduced or
  unmasked by* a specific change range. The verifier checks realness and
  attribution.
- **Audit** — a review of a single pinned snapshot asking *"what is broken
  now?"*. No attribution: a long-standing defect is in scope because it
  exists today. Age is never counter-evidence.
- **Snapshot (RepoSnapshot)** — one immutable committed revision plus its
  tree inventory (paths, blob ids, classifications). The coverage
  denominator for audits; never the working filesystem.
- **ReviewTarget** — what one review run examines: a *change target* (a
  ChangeSet with base/head/merge-base) or an *audit target* (a Snapshot with
  a scope). Decides the epistemic contract of reviewer and verifier.
- **Work unit** — a bounded, deterministic slice of an audit's scope
  (module group, possibly line-range chunks of oversized files) that owns a
  set of files. Scheduling granularity, not a review engine.
- **Owned file vs context file** — owned files carry the audit obligation
  for a unit; context files may be read freely for understanding but never
  count as reviewed.
- **Coverage** — per-file process accounting for audits: `reviewed`,
  `partial`, `unreviewed`, `blocked`, `failed`, `excluded`, `not-selected`.
  "Reviewed" means the allotted sessions completed with pinned reads of the
  owned files — it is not a promise that every defect was found.
- **Incomplete** — a run that did not finish all of its work (pending
  candidates, verification errors, non-terminal coverage). Incomplete runs
  must surface as such, never as a clean result. One that
  stopped — on a limit, or because its process died — with work a resume can
  pick up (discovery open, a candidate queued, diff still unread) is
  continued from its checkpoint with `pir find --resume` (an audit's is ADR
  0029 Part II), and its result says so with the command; one with nothing
  left is not, and prints none.
- **Candidate / verified finding** — a reviewer hypothesis vs a finding that
  passed an independent verifier session.
- **Prior decision (IssueMemory)** — a recorded user verdict over a finding
  (`expected`, `false-positive`, `accepted-risk`, `wont-fix`, …).
  Suppression is conditional: it applies only when the verifier re-validates
  the decision against current code, so drift reopens findings.
- **Memory pack** — the bounded, evidence-framed knowledge excerpt a
  reviewer session receives. Issue decisions are deliberately excluded from
  it (verifier-only).
- **Run (review run)** — one review request: a `review_runs` row with its
  own run id, verdicts and (when transcripts are on) a transcript directory.
  The unit the web UI pages over; distinct from the sessions inside it.
- **Run checkpoint** — the latest safe point of a run: one JSON row per run,
  rewritten at every round boundary and terminal path, holding what a
  continuation needs (reviewer carry-over, candidates, coverage ledger,
  budget spent, limits, identity). The only thing a resumed run may start
  from — finding rows and transcripts are records of a run, not checkpoints.
- **Resume (`--resume`)** — continuing a stopped or dead run under its own
  id from its checkpoint, instead of starting a new run. Explicit, never
  automatic. The run keeps its inputs — range, model, packs; a `--rule`
  or `--background` it started with must be given again, the checkpoint
  keeps only their hashes — and its limits are cumulative: rounds and
  tokens already spent count. A candidate is verified where it stood, never discovered
  again; a verified row is never rewritten.
- **Segment** — one process's share of a run: the first runs from the start,
  each later one is a resume from the last checkpoint. Rounds, usage and
  findings belong to the run; the wall clock and the heartbeat belong to
  the segment.
- **Job** — the serve-side delivery wrapper around one queued `/v1/review`
  execution (materialize + run + cleanup): async requests answer with its id
  and pick the result up later (`GET /v1/jobs/<id>`, `pir jobs fetch`);
  sync requests whose client disconnected keep their result in the job
  registry instead of losing it. In-memory and process-local; the durable
  record is always the run.
- **Session transcript** — the settled SDK message dump (prompt, thinking,
  tool traffic, usage) of one reviewer/verifier session, written under
  `<stateRoot>/<projectId>/transcripts/<runId>/`. Final messages, not a wire
  capture; compaction may have replaced earlier context.
- **Run manifest (run.json)** — the persisted counterpart of the stdout
  envelope (rounds, plugins, usage, files/coverage) written next to a run's
  transcripts, so finished runs are renderable without re-running anything.
- **Run event** — the live observation record (run/session lifecycle,
  streaming deltas, tool results) emitted by the supervisor into a
  process-local bus; buffered by the serve web registry, never persisted.
- **Live run** — a run executing inside a given `pir serve` process; only
  such runs can stream to the web UI. Runs from other processes (e.g. local
  CLI invocations) appear only after they finish, via their transcripts.
