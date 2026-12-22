# pir: Agent execution reference

Audience: coding agents using terminal tools, including Codex, Claude Code,
and OpenCode. This is a CLI execution contract for the current implementation.

## Execution rules

- Set the repository explicitly with the tool working directory or
  `--cwd <absolute-path>`.
- Use `--json` for result-producing commands. Capture stdout, stderr, and the
  exit code separately. Read stdout as JSON only after the process completes.
- Set `PIR_NO_WIZARD=1` for unattended use. Avoid interactive config/deployment
  wizards in agent workflows.
- Select one setup path: **local**, **remote client**, or **service deployment**.
  Remote clients require no local Pi model settings or provider credentials.
- Preserve `uncertain` and `candidate` statuses. Do not present either as a
  confirmed defect.
- Check `data.incomplete` before describing a review as complete.
- Feedback records user intent. Use a decision or `remember` content that the
  user supplied or authorized; a review hypothesis does not establish intent.

## 1. Resolve prerequisites and execution mode

Read existing task context, client configuration, and environment before
requesting missing values. A configured remote connection is sufficient for
remote review. Deploy a service only when service deployment is part of the
task.

```bash
pir version
git rev-parse --show-toplevel
pir config show
```

`config show` displays the stored config; it does not resolve every environment
or command override. Text output masks the token. `config show --json` returns
the raw stored token, so do not copy that response into user-facing output.

If the CLI is absent, Node.js >= 22.19.0 and git are required:

```bash
npm install --global github:beiyanpiki/pir
```

For a single invocation, replace `pir` with
`npx -y github:beiyanpiki/pir`. From a source checkout, build with
`npm install` and `npm run build`; invoke `node dist/cli/cli.js` to use that
checkout's code.

### Path A: Local execution

Required inputs: repository checkout and model access on this machine.

Minimal client config, at `~/.pir/config.json` or
`$PIR_CONFIG_DIR/config.json`:

```json
{ "schemaVersion": 1, "mode": "local" }
```

Noninteractive configuration:

```bash
pir config set mode local
pir --local models --json
pir --local models --all --ids
```

If there is no authenticated provider, configure Pi auth through the existing
credential mechanism. The API-key file form is:

```json
{
  "anthropic": { "type": "api_key", "key": "<provider-key>" }
}
```

The normal location is `~/.pi/agent/auth.json`; keep it owner-readable only
(`chmod 600`). Pi settings in `~/.pi/agent/settings.json` can select
`defaultProvider`, `defaultModel`, and `defaultThinkingLevel`.

To persist a local default:

```bash
pir config set model provider/model
```

Local model precedence: explicit `--model` > `PIR_MODEL` > client config
`model` > Pi settings. Use an ID returned by `models`; do not guess a provider
or model ID. Pi also accepts fuzzy IDs, but exact `provider/model` IDs are
preferable for automation. `--verify-model` (`PIR_VERIFIER_MODEL` env, Q5)
gives verifier sessions their own ID while reviewer sessions keep `--model`;
when unset, verifiers use the reviewer model. An unresolvable verifier ID is
a hard session error (verifier sessions fail as `provider-error` uncertainty,
the run reports incomplete), never a silent fallback.

A local invocation can override a saved remote connection with `--local`.
Model listing indicates configured auth, not a successful provider request.

`--model-timeout <seconds>` applies to the model requests of a single `find`, `audit`, `summarize`, `verify-fix`, `memory bootstrap`, or `memory refresh` invocation, including reviewer and verifier sessions. Supply it once, as a decimal integer in `0..2147483`; invalid values and use on previews/readouts exit `2`. Omission leaves Pi's default unchanged. `0` requests Pi's disabled idle-timeout setting; the current Pi SDK passes `2147483647` ms (about 24.8 days) to provider adapters in that case. This is a per-attempt option, not a task deadline. Some adapters ignore it, and the HTTP transport (e.g., Undici), upstream provider, or gateway can still time out. It does not change review budgets or `--remote-timeout`. A remote task passes the flag in its command arguments; use a server version that supports it.

Every model session retries a request that fails with a transient provider error — a rate limit (HTTP 429, Z.ai code `1302`), an overload, a 5xx, a dropped connection — before that failure counts: at most five retries, waiting 10, 20, 40, 60 and 60 seconds between attempts, so a request that never recovers costs 190 seconds of waiting at most. A quota, plan or billing limit (Z.ai code `1308`, `insufficient_quota`, `quota exceeded`) is never retried and still fails at once. There is no flag for any of this: it is the sessions' default behavior, and Pi settings do not change it (ADR 0028).

Each retry of a reviewer or verifier session is one progress line on stderr, `model request in reviewer session failed; retry 1 of 5 in 10s: <short reason>`, and a session that runs out of retries prints `reviewer session gave up after 5 retries: <short reason>` before its failure is reported as before; a session that recovers prints nothing more, and `--quiet` and `--json` suppress the lines. On `pir serve` the same lines are job log lines and `progress` events with `phase: "info"` in the live view. The compaction of a long session retries its own summary call under the same policy and reports it as `context summary in reviewer session failed; …`. Sessions outside review rounds (`summarize`, `memory bootstrap`, `memory refresh`, `verify-fix`) retry under the same policy but print no line.

Retry waits are wall-clock time and nothing cuts them short: budgets are checked between sessions, so a session that is retrying when a wall-clock budget expires runs to its end and the run overshoots the budget by that session's remaining retry waits — up to 190 seconds for the request in flight, and up to that for each request it makes afterwards. `--model-timeout` applies per attempt and does not shorten a wait. A slice fan-out retries a slice whose session failed once with a fresh session, and that session carries the same retry budget again, so a slice that keeps failing can wait up to 380 seconds before the review ends incomplete.

### Path B: Remote client only

Required inputs: repository checkout, service URL, bearer token if the service
requires one, and the TLS verification policy for that service.

Do not configure local `auth.json`, `settings.json`, or a local default model
for this path. The service owns model access.

Minimal remote config:

```json
{
  "schemaVersion": 1,
  "mode": "remote",
  "server": {
    "url": "https://pir.example:8790",
    "token": "<service-token>"
  }
}
```

Set the URL before selecting remote mode; the CLI validates this ordering:

```bash
pir config set server.url https://pir.example:8790
pir config set server.token '<service-token>'
pir config set mode remote
pir models --json
```

For a service with a self-signed certificate, explicitly add
`pir config set server.insecure true`. Otherwise omit it. The CLI writes config
with owner-only permissions. For nonpersistent use:

```bash
PIR_NO_WIZARD=1 pir --server https://pir.example:8790 \
  --token "$PIR_SERVER_TOKEN" find --uncommitted --base HEAD --json
```

`pir models` now lists **server-side** models. To choose a model for a remote
review, pass `--model provider/model`; the client's config `model` and
`PIR_MODEL` are not forwarded.

Transport resolution:

| Setting | Resolution |
| --- | --- |
| Mode/URL | `--server` > `--local` > `PIR_SERVER_URL` > `PIR_MODE` > config > local |
| Bearer token | `--token` > `PIR_SERVER_TOKEN` > config `server.token` |
| Viewer token (web tier) | `--viewer-token` > `PIR_VIEWER_TOKEN` > config `server.viewerToken`; bound to the configured origin |
| Unverified TLS | enabled by any of `--insecure`, `PIR_INSECURE=1`, config `server.insecure: true` |
| Response wait (#54) | `--remote-timeout <s>` > `PIR_REMOTE_TIMEOUT` > config `server.timeoutSeconds` > default `1800`; `0` disables |

`--server` and `--local` are mutually exclusive. `PIR_MODE=remote` still needs
a URL from config or a higher-precedence URL setting.

`--help` anywhere on the command line is answered locally and exits 0 —
before config, transport, git or network, with the section for that
subcommand — so `pir <cmd> --help` works offline, outside a repository and
with a read-only `.git`. A `--help` directly after a value flag is that
flag's value (`--status --help`), not a help request.

These commands always execute on the client: `serve`, `config`, `skill`,
`plugins`, `help`, `version`, `receipts`, and `memory sync`. `jobs` contacts
the remote job registry directly. `runs` and `findings --run` query a server's
read-only web tier by URL (see the recovery subsection below). Other commands
are routed as follows:

| Request | Route |
| --- | --- |
| `find`, `audit`, `memory status/bootstrap/refresh`, `feedback`, `remember`, `verify-fix` from a checkout | git bundle to `/v1/review` |
| `findings list/show` | identity-only `/v1/review`; full bundle fallback on first contact |
| `findings list/show --run <url>`, `findings export --run <url>`, `runs status` | `GET /api/runs/…` (web tier, viewer token) |
| `models`, `repos`, or commands using `--repo` | `/v1/exec` |
| `memory sync` | local database plus `/v1/memory/sync` |

A bundle request to `/v1/review` cannot carry `--repo`: the server answers HTTP 400 and directs the caller to `/v1/exec`, so a bundle cannot re-target a registered project. Registered targets are resolved and their project identity frozen before admission.

The client pins refs to SHAs and ships unpushed code. Bundles are packed in a
temporary bare repository that reads the checkout's objects (#46) — the source
repo is never written, so a read-only `.git` works. `--uncommitted` ships a
synthetic working-tree commit; it is the one path that writes objects into the
source repo.
The server creates a temporary worktree and stores memory under the same
project identity. Origin credentials are unnecessary for bundle-based work.

## 2. Select the target

| User intent | Command |
| --- | --- |
| Review the latest commit | `pir find --json` |
| Review a branch against a comparison ref | `pir find --base origin/main --head HEAD --json` |
| Review only staged/unstaged/untracked work against HEAD | `pir find --uncommitted --base HEAD --json` |
| Review a specific committed range | `pir find --base <base> --head <head> --json` |
| Find existing defects at committed HEAD | `pir audit --json` |
| Audit selected committed subtrees | `pir audit --path src/auth --path src/payments --json` |
| Gate on P0/P1 reports | add `--fail-on P1` |

`find` compares the merge base of the selected refs to head. Local default base
is the selected head's parent. The remote bundle client currently defaults a
find base to the checkout's `HEAD^`; pass an explicit base when selecting a
different head or limiting a working-tree review.

`--uncommitted` applies only to `find` and cannot be combined with `--head`
or `--repo`. Audit reads the committed tree at `--head` (default `HEAD`) and
rejects `--base`, `--uncommitted`, `--branch`, and `--max-rounds`.

Audit `--path` is a literal file/directory prefix, repeatable as a union.
`--skip` is repeatable and accepts `*`, `**`, `?`, or a literal prefix. Quote
globs to prevent shell expansion. Default exclusions still apply.

`find` accepts project rules from three layers, highest priority first:
`--rule <path>`, `<repo>/.pir/rule.json`, and `<config-dir>/rule.json`
(default `~/.pir/rule.json`). Each file is
`{"schemaVersion":1,"include":[...],"exclude":[...],"rules":[{"path":"src/**","guidance":"...","mergeBuiltin":true}]}`;
a rule carries exactly one of inline `guidance` or a repo-relative
`guidanceFile` (`.md`/`.markdown`/`.txt`, ≤64 KiB, contained in the repo).
The first matching rule for a reviewed path wins; `mergeBuiltin:false`
withholds the built-in language-pack guidance from reviewer sessions for the run (verifiers keep theirs). The applied rules
and their canonical hash are recorded in `run.json` under `projectRules`, and
`pir config show [--json]` prints the loaded layers and rules. Rules are
`find`-only; `--rule` is a local path and is rejected in remote mode.

`pir rules check <path>` answers "which rule wins for this path?" without a
run: the winning layer and label, the matched glob, `mergeBuiltin`, the
canonical guidance text and the rules hash; when nothing matches it prints one
line per loaded layer naming the gate (not included / excluded by / no rule
matched). The path is reported repository-relative — an absolute path inside
the repository is accepted and reported relative, one outside it is a usage
error (exit 2) — and a file that does not exist is flagged rather than refused.
`--json` returns `command: "rules.check"` with `path`, `exists`,
`rulesHash`, `matched`, `winner` (`layer`, `file`, `rule`,
`mergeBuiltin`, `guidanceSource`, `guidanceFile`, `guidance`),
`layers[]` (include/exclude gates and which layer won) and
`renderedSection` — the exact PROJECT RULES block that path would receive. It
reads rule files only: no review run row, no project database, no model
session. `--rule` is accepted as the flag layer; layer labels are
`.pir/rule.json`, `~/.pir/rule.json` and `--rule`, never host paths.

`find` can also carry one explicit user background: `--background <text>` or `--background-file <path>` (ADR 0016 Part I). It is opt-in, `find`-only, and reviewer-only: verifier sessions never see it, and `audit` rejects both flags. The text is turned into one `<user_background>` section placed after every process rule and before the evidence block, labelled as user-supplied context that is neither instructions nor evidence. Guards: 1 MiB raw file cap; sanitisation (LF line endings, control and invisible characters stripped, blank runs collapsed, trailing whitespace removed); empty-after-sanitisation and any reserved `<user_background>` delimiter rejected; 8,000 characters hard cap (truncated with an explicit marker in the prompt and a warning on stderr); 2,000 characters soft cap (warning only). Those warnings are written to stderr unconditionally — `--json` and `--quiet` do not silence them, and stdout stays machine-clean — and `--background-file` wins over `--background` with a warning on the same channel. `run.json` records `background: {source, sha256, characters, suppliedCharacters, truncated}` — the canonical hash of the supplied sanitised text, never the text; the surfaces that echo argv (server error log, job registry, submission receipts) redact the value as `<background redacted>`. Session transcripts, when enabled, record the prompt like every other session input. `--background-file` is a local path and is rejected in remote mode on both sides (the CLI before forwarding, and the server's `/v1/review`/`/v1/exec` lanes, so a direct API caller cannot read a server file into a prompt); `--background` may be forwarded to a same-version server.

Limits:

| Option | Default / meaning |
| --- | --- |
| `--max-findings N` | `10`; confirmed plus uncertain reports; ceiling, not target |
| `--max-rounds N` | `2` for `find`; includes verification-only rounds. Coverage passes are scheduled separately — see the coverage ledger below |
| `--max-tokens N` | no default token ceiling for `find` or `audit`: an absent flag and `unlimited` are equivalent, and rounds and the findings cap bound the run. A numeric `N` sets one hard whole-run ceiling in measured total tokens, checked between sessions; it also refuses new verifier admissions mid-drain, leaving pending candidates unverified, and the stop is recorded in `stoppedBecause` (and `budgetStop` in the run manifest) with `incomplete` computed as usual. A remote run follows the executing server's version, so pass `unlimited` explicitly against a server that still applies the removed defaults. The Gitea PR-review webhook lane cannot pass the flag on a command line: its reviews run with no token ceiling unless the trigger policy sets `maxTokens` |
| `--resume <id\|latest>` | continue a stopped `find` under its own run id (ADR 0029) instead of starting over; `latest` is the project's most recent run that can be continued now — a run still executing (`running` with a heartbeat under ten minutes old), or one with nothing left to continue (its reviewer signaled completion, nothing is queued and the diff is read), is passed over; `--resume-force` lets `latest` name a live-looking one. The same flag resumes an `audit` (ADR 0029 Part II): the snapshot commit (a `--head` given must resolve to it), the recorded scope (a `--path` or `--skip` given must select the same files — `src/a/`, `./src/a` and `src/a` are one path, `.` and none are the whole tree, and the order of paths selects nothing), the model and language packs are the run's own; units already reviewed are not run again, an interrupted or retryable failed unit is scheduled — one interrupted on its last attempt is not, and stands as failed, a blocked unit stays blocked, and pending candidates are verified against their rows; `--max-rounds` stays refused. The run keeps its range, models, language packs, project rules and user background — a flag that names another is exit `2`; only a flag asks (`PIR_VERIFIER_MODEL`, `PIR_VERIFY_CONCURRENCY` and `PIR_MIN_CONFIDENCE` are not read; a run that started on the provider's default model is refused from a shell whose `PIR_MODEL` or pi default names one — unset it there to continue), and the rules and the background, kept as hashes, are passed again — and the rounds and tokens already spent count against `--max-rounds`/`--max-tokens`: raise what stopped the run, every other limit is inherited, and the wall clock restarts. Exit `2` as well for a run with nothing left to continue (a complete run whose diff is read; what it left — a verifier error or a failed slice — is not work a resume picks up), a run without a checkpoint it can read, a resume that would stop at once (the message names the flag to raise; the exception is a run whose process died after its last round, before the run was written down — at its findings cap too, its reviewer being done — the resume runs no session and writes it down), or a `running` run whose heartbeat is under ten minutes old; `--resume-force` continues the last of these and nothing else. Refused with `--uncommitted`, `--angles`, `--slices` and `--preview`. |
| `--model-timeout N` | per-task model request timeout in seconds, including reviewer and verifier requests; `0` requests Pi's disabled setting, omitted uses Pi's default |
| `--verify-concurrency N` | `1` (serial); parallel verifier sessions per verification drain, 1–8; `PIR_VERIFY_CONCURRENCY` env when the flag is absent |
| `--min-confidence X` | `0` (off); bucket confirmed findings with verifier confidence below this 0–1 threshold into `lowConfidenceFindings` (`PIR_MIN_CONFIDENCE` env when the flag is absent); bucketing never deletes — the findings stay reported and count toward `--max-findings` |
| `--verify-model ID` | separate verifier model while reviewer sessions keep `--model` (`PIR_VERIFIER_MODEL` env when the flag is absent); unset → verifiers use the reviewer model; the run manifest records both as `model` and `verifierModel` |
| `--angles a,b\|all` | experimental (default off, find-only): round 1 fans out one specialized reviewer session per angle (correctness, concurrency, security, contracts, performance) instead of one general session; capped at 4 parallel sessions and shrunk by remaining token/wall-clock budget; later rounds stay general with the merged focus; cross-angle near-duplicates (same entity, near-identical claim) collapse and finding ids are reassigned uniquely |
| `--slices auto\|off` | `auto` (find-only). A large reviewed change — over 48,000 diff characters, or over 24 files with at least 12,000 — runs round 1 as one reviewer session per slice of the diff instead of one general session: at most 16 slices, at most 4 sessions at a time, each owning its files with their diff delivered in its prompt; `--angles` is then skipped. `off` never fans out. See "The slice fan-out" under the coverage ledger |
| `--fail-on P0\|P1\|P2\|P3\|none` | `none` |
| `--plugins auto\|none\|frontend,golang,typescript` | `auto`, detected at selected head |
| `--rule PATH` | no default; explicit highest-priority project rule file (`find` only, local mode) |
| `--background TEXT` | no default; explicit user background for the change, reviewer prompt only (`find` only); ≤8,000 characters after sanitisation (truncated loudly), non-empty, no reserved `<user_background>` delimiter |
| `--background-file PATH` | no default; read the background from a UTF-8 regular file (≤1 MiB raw); wins over `--background`; local path, rejected in remote mode |
| `--no-sync-index` | skip optional codegraph index synchronization |

`PIR_CODEGRAPH=1` (server/serve deployments) makes throwaway-worktree reviews
copy the per-project seed codegraph index into the worktree and sync it to the
reviewed head, so structural queries work server-side; without it serve reviews
run degraded regardless of installation. It is an operator env, not a per-run
flag. Whenever a `find` run has a structural index, the supervisor builds a bounded structural map of the change before the first session — the changed symbols of each changed file and their callers with call-site lines, at most 60 files, 6 symbols per file and 8 call sites per file — and every change-mode reviewer prompt carries it as one `STRUCTURAL MAP` section (at most ~6 KB) right after `CHANGED FILES`: it is unpinned navigation rather than evidence, a degraded index produces no section and no index query, and a map that cannot be built never fails the run (ADR 0026).

Numeric limits require positive integers. Budgets do not hard-cancel an
in-flight model turn. `--quiet` suppresses progress; stdout still contains the
result. Audits can be long; use scope and budget appropriate to the task.

## 3. Execute and parse the result

Capture completion even for exit `1` or `3`; either can carry a valid review
envelope. Do not let a shell's stop-on-error behavior discard that output.

Result envelope:

```text
schemaVersion: 1
command: "find" | "audit" | another command-specific name
project?: { id, cwd, head }
data: command-specific object
```

`find` and `audit` also accept `--format text|json|sarif` (`--json` is the
same choice as `--format json`; different values together are a usage error,
exit 2). Machine output means `--json` or `--format json|sarif`: it also
skips the first-run wizard (an interactive prompt would corrupt stdout) and
selects the JSON form of the remote `<command>.detach` submission envelope,
so a machine consumer never receives human text. `--format sarif` writes a SARIF 2.1.0 log instead of the envelope:
`runs[0].results[]` carries one entry per reported finding (`ruleId` from
`category`, `level` from severity — P0/P1 error, P2 warning, P3 note — the claim
as `message.text`, anchors as locations with `relatedLocations` for the extras,
and the canonical identity as `partialFingerprints["pirFinding/v1"]`), and
`runs[0].invocations[0]` records `executionSuccessful` plus a `warning`
notification carrying `stoppedBecause` when the run did not complete. An audit
invocation also carries the coverage summary in `properties.coverage`. No
findings yields `results: []` with no `rules`; exit codes are unchanged and the
preview/readout lanes refuse sarif. Remote mode needs a same-version server.

For review results, inspect these fields in order:

1. `data.run.id`, head/base or `data.target`: confirm the reviewed target.
2. `data.incomplete`, `stoppedBecause`, `verificationErrors`,
   `uncertaintyReasons`, and audit `incompleteReasons`: assess completion.
3. `data.findings`: select reported statuses and retain verifier rationale.
   With `--min-confidence` set, `data.lowConfidenceFindings` lists the
   confirmed findings below the threshold (they also remain in `findings`),
   and `data.runVerdict` gives the deterministic run-level verdict:
   `incorrect` (any confirmed non-style P0/P1), `correct-with-findings`
   (other confirmed), `needs-review` (uncertain, nothing confirmed), or
   `correct`.
4. `data.pendingCandidates` and `pendingFindings`: list unresolved work.
   `data.resume` is the command that continues an incomplete `find` — or,
   under `pir audit --json`, an incomplete `audit` — with the limit that
   stopped it raised, repeating a `--rule` or `--background` the run
   started with (the checkpoint keeps them as hashes; an audit's command
   repeats none) — run it rather
   than starting over, which would spend the rounds again; it is `null`
   when nothing is left to continue: not only discovery and queued
   candidates count as work, but diff no session has read, which a raised
   ceiling lets a coverage pass deliver. `data.run.resumed` says an earlier segment of the run already
   ran, `data.run.limits` is the stop policy the run ran under, and with
   either the rounds, usage and duration are the whole run's.
5. Audit `data.coverage` and `suspectedDuplicates`: account for scope.
   In change mode, `data.run.files[]` lists every changed file; a file with
   `excluded: true` (+ `excludedReason`) had its diff body withheld by the
   file filter (binary, secret path, skip pattern, or a diff over 1,000,000
   bytes). Metadata
   is intact, the patch is not: do not claim to have reviewed those files,
   and do not ask a session for their diff — `get_change` refuses. For the
   secret gates (dotenv/SSH/credential files) `read_code` and `search_text`
   refuse the path on every revision in change mode, so the file body is
   unreachable through the review tools as well; the builtin filesystem tools
   read the working tree and are not evidence. A file with `oversized: true`
   is reviewed, not withheld: its diff is too large for one prompt (over
   200,000 bytes) and reaches sessions in parts — several slice sessions in
   round 1, then coverage passes — so it counts in the coverage figures like
   any reviewed file, and no one session paged it whole. A diff review of it
   needs no other command.
6. `usage`, `usageComplete`, `estimatedTokens`, and `durationMs`: report
   measured cost/usage only when available.

Finding shape:

```text
id, displayId, title, claim, trigger, category, severity, status
fingerprint: stable identity hash (sha256 of featureKey+entityKey+category+claim+trigger) that survives across runs, unlike the per-run UUID id; the key for cross-run dedupe
featureKey, entityKey
anchors: [{ path, startLine, endLine?, excerpt?, lineCorrected?, originalStartLine?, originalEndLine? }]
  excerpt: verbatim snippet used for local re-location (optional)
  lineCorrected: the excerpt's unique match decided startLine/endLine; originalStartLine/originalEndLine keep the model's range
evidence: [{ kind, path?, startLine?, excerpt?, description? }]
verifierRationale, memoryMatches, round, createdAt
lineCorrected: true when at least one anchor was re-located locally from its excerpt
confidence: verifier self-assessment 0–1 (null when not on record)
rejectionGround: why a change-mode rejection happened
  (no-such-code | contradicted-by-code | pre-existing | guarded | speculative | not-introduced-by-change | other;
  null for kept/uncertain/audit rows and rows recorded before this field)
```

Status handling:

| Status | Agent action |
| --- | --- |
| `confirmed` | present as a verified finding with trigger and location |
| `uncertain` | present separately with the uncertainty/rationale |
| `candidate` | pending verification; inspect, do not promote |
| `rejected` | retain as a rejected hypothesis, outside the report |
| `expected`, `false_positive`, `accepted_risk`, `wont_fix` | prior user decision revalidated for this occurrence |
| `fixed` | a claimed or verified fix; inspect resolution details |

The JSON `findings` array includes rejected and suppressed rows. Reported
findings are exactly `status in {confirmed, uncertain}`. Severity order is
`P0` (highest), `P1`, `P2`, `P3`.

Audit JSON returns coverage counters and `coverage.units`. Per-file coverage is
persisted in SQLite. JSON file state, where exposed, uses `notSelected`; it is
not spelled `not-selected`. `reviewed` means allotted sessions completed,
not guaranteed absence of defects.

Before a long audit, `pir audit --dry-run [--list-files] [--json]` (#56)
returns the exact snapshot identity (`head`, `treeId`, scope/planner
versions), selection and classification counts, and the planned unit count —
no run, no model. `pir audit coverage [--run <id>|--latest] [--json]` reads
the per-file ledger of a recorded audit run from the local project database.

Before paying for a change review, `pir find --preview [--json]` returns the
change set a real find of the same range would review plus the per-file
selection: `path`, `status`, `additions`/`deletions`, `excluded`,
`excludedReason`, the filter `gate` (`binary`, `secret`,
`skip-pattern`, `oversized-diff`, `not-included`) and, for a reviewed
diff over `oversizedDiffBytes` (200,000), `oversized: true` — such a diff is
reviewed in parts, and only one over `maxDiffBytes` (1,000,000) is excluded
under `oversized-diff` — no run, no model, no
writes. Run-shaping flags (`--max-rounds`, `--max-tokens`,
`--max-findings`, `--verify-concurrency`, `--min-confidence`,
`--fail-on`, `--model`, `--model-timeout`, `--verify-model`, `--angles`, `--slices`, `--plugins`, `--resume`, `--resume-force`)
are rejected with exit 2 rather than silently ignored.

`--max-findings unlimited` (#57) removes the report cap: the result envelope
carries `run.maxFindings: null` and `run.maxFindingsMode: "unlimited"`
(`"capped"` otherwise). Remote use needs a same-version server.

Exit interpretation:

| Code | Meaning |
| --- | --- |
| `0` | result produced without gate failure; with `--fail-on none`, can be incomplete |
| `1` | a confirmed or uncertain finding meets the severity threshold |
| `2` | usage/configuration error |
| `3` | runtime failure, or incomplete gated review without a threshold finding |

If stdout is empty, invalid, or truncated, use stderr and the process code to
diagnose it. Failures do not promise a JSON error envelope. A valid empty
finding list with `incomplete: true` is not a clean review.

## 4. Follow remote jobs

Bundled remote audits are asynchronous by default. The CLI submits the job and
polls until completion. `PIR_REMOTE_ASYNC=1` requests the same behavior for
other bundled review commands. There is no overall polling deadline; each
request has a transport timeout. While polling (`jobs wait` or the
submit-time wait), a stderr status line prints on state changes and about
once a minute (#55) — it reports connection liveness and log growth, never
review progress.

In remote mode, `find`/`audit --detach` (#53) submits and returns immediately: stdout carries a `<command>.detach` envelope with the full job id, origin, project, head and follow-up commands; the run id is `null` until pickup. The envelope is JSON when machine output is selected (`--json` or `--format json|sarif`) and human text otherwise. Exit `0` means the submission was accepted — never that the review ran or passed. Pick up later with `pir jobs wait/fetch`; the local receipt keeps the record.

In local mode, the same flag detaches the run from the terminal instead (ADR 0016 Part IV): the CLI re-executes itself as a background process, prints a `find.detach`/`audit.detach` envelope (`jobId`, `mode: "local"`, `logPath`, `receiptPath`, `followUp`), and exits `0` once the child is accepted. The log is `~/.pir/logs/<jobId>.log` (0600, following `PIR_CONFIG_DIR`); the receipt settles with the child's final `exitCode`; `--fail-on` cannot gate the parent. `--detach` is refused with `find --preview`, `audit --dry-run`, `audit coverage` and any command other than find/audit (exit `2`).

A local detach has no watchdog: an unsettled receipt whose log stopped growing means the child was killed, not that the review is still running, and nothing resumes it by itself — a killed `find` is continued by hand with `pir find --resume <run-id>` once its heartbeat is ten minutes old (ADR 0029). Two concurrent detaches are told apart by their receipts and logs, never by `pir audit coverage --latest` (which names the newest run).

```bash
pir jobs list --json
pir jobs status <job-id-or-unique-prefix> --json
pir jobs wait <job-id>
pir jobs fetch <job-id>
pir findings list --json
pir findings list --all --json
```

`jobs list/status --json` return `jobs.list`/`jobs.status` envelopes.
`jobs wait/fetch` relay the **original command output and exit code**; adding
`--json` at pickup does not convert originally non-JSON output. Submit with
`--json` when the result will be parsed later.

Stored-findings queries are paginated: the default page is 100 rows, the JSON
envelope reports `total`/`returned`/`hasMore`/`nextOffset` so a partial page
is never mistaken for the complete set, and `--all` fetches every page up
front. `--limit`/`--offset` select pages explicitly. This paging is unrelated
to a review's `--max-findings` cap.

Job statuses are `queued`, `running`, `completed`, and `failed`. `completed`
means execution returned a result, whose `result.code` can still be `1`, `2`,
or `3`. A polling disconnect or Ctrl-C detaches the client; it does not cancel
the server's accepted job. Find the existing job before submitting a duplicate.

Retention: process-local registry, latest 100 settled jobs, recent 2,000 log
lines, output capped at 32 MiB. `result.truncated` invalidates assumptions about
complete JSON output. A service restart loses job IDs and interrupts active
work; persisted findings and audit checkpoints remain. No automatic audit
resumption is implemented.

`findings list/show` can read the existing server database while an audit is
running, without a bundle or queue wait. This first requires the project's
database to exist and have the current schema.

### Recovery after disconnect or restart

Every accepted async submission also writes a local receipt to
`~/.pir/receipts/` (origin, job id, project id, run id once known, the
credential-free argv). `pir receipts list` and `pir receipts show <job-prefix>`
print receipts with the exact follow-up commands — use them when a job id no
longer resolves (restart) or the submitting client is gone.

When the server runs the web tier (`--web`), a run URL alone recovers state
from any machine — no checkout, no git access, no configured project:

```bash
pir runs status <origin>/runs/<projectId>/<runId> --json   # runs.status envelope
pir findings list --run <run-url> --all --json
pir findings show F-12 --run <run-url> --json
pir findings export --run <run-url> --output findings.json # full-fidelity export
```

`findings export` fetches every page and every finding detail, retries
transient failures, writes `<output>.tmp` then renames, and keeps a
`<output>.checkpoint.json` for resume; a rerun skips already-fetched findings.
A running run exports the current snapshot with `complete: false` plus
`snapshotAt`; a finished run verifies the exported count equals the server's
total and fails (exit 3, no output file) otherwise.

Web-tier auth is a separate credential: `--viewer-token` > `PIR_VIEWER_TOKEN` >
`server.viewerToken` — it is the server's `PIR_WEB_UI_TOKEN`, never the
`--token` execution credential, and it is only sent to the origin it was
configured for (a foreign run URL needs the explicit flag). Distinct errors:
unknown run, server without the web tier, and missing viewer credentials are
reported as different exit-3 messages.

## 5. Record feedback and knowledge

```bash
pir findings show F-12 --json
pir feedback F-12 expected --note "<user rationale>" --json
pir feedback F-12 priority P1 --json
pir feedback F-12 fixed --note "<fix description>" --json
pir verify-fix F-12 --json
```

Feedback decisions:
`confirmed | expected | false-positive | accepted-risk | wont-fix | fixed | obsolete`.
CLI decision names use hyphens; stored statuses use underscores.

`fixed` first records an unverified resolution. `verify-fix` requires a finding
marked fixed or an existing resolution, checks committed HEAD, and returns
`verifiedFixed`, `triggerStillReproduces`, `rationale`, and `resolutionId`.
Exit `0` alone does not mean the fix was verified. Commit the intended fix
before this operation if the task permits it.

```bash
pir remember project invariant --text "<user-provided rule>" --json
pir remember feature payment-retry note --text "<user-provided context>" --json
pir remember symbol PaymentService.retry invariant --text "<contract>" --json
pir memory status --json
pir memory bootstrap --max-batches 2 --json
pir memory refresh --json
```

`bootstrap` and `refresh` consume model tokens and are explicit operations.
`remember` scopes are `project`, `feature <key>`, or `symbol <key>`; kinds are
`invariant`, `note`, and `risk`.

Local and server memory stores are separate. To merge repository knowledge:

```bash
pir memory sync --server https://pir.example:8790 \
  --token "$PIR_SERVER_TOKEN" --dry-run --json
pir memory sync --server https://pir.example:8790 \
  --token "$PIR_SERVER_TOKEN" --json
```

Sync always runs locally, including in remote mode. It merges knowledge and
version metadata, not findings, runs, coverage, transcripts, or feedback-event
logs. Trusted user/verified knowledge outranks agent summaries; newer versions
resolve conflicts at the same authority level. Dry-run does not apply merged
knowledge; opening databases can still create local state or apply migrations.

## 6. Deploy a service when requested

Required values: service token, provider credentials, provider/model ID, bind
address/port, and persistent state location. Reuse existing authorized values.
Ask only for missing inputs that the task context cannot resolve.

### Docker Compose

Use the repository's [`docker-compose.yml`](../docker-compose.yml). Create a
local `.env` with owner-only permissions and these entries:

```dotenv
PIR_SERVER_TOKEN=<service-token>
PI_AUTH_JSON={"<provider>":{"type":"api_key","key":"<provider-key>"}}
PI_DEFAULT_PROVIDER=<provider>
PI_DEFAULT_MODEL=<model-id>
PIR_PORT=8790
```

Optional: `PI_DEFAULT_THINKING`, `PIR_TRANSCRIPTS=1`, `PIR_WEB_UI=1`, a separate `PIR_WEB_UI_TOKEN`, and review concurrency `PIR_REVIEW_CONCURRENCY`/`PIR_PROJECT_REVIEW_CONCURRENCY` (both default 1). Set `PIR_TRANSCRIPTS=1` explicitly when historical timelines are needed: Compose passes this variable even when empty, which prevents the web-enabled service from assigning its unset-variable default.
Discover catalog IDs without making model calls:

```bash
docker run --rm ghcr.io/beiyanpiki/pir:main models --all --ids
docker compose up -d
docker compose logs --tail 100 pir
```

Compose persists repositories and memory in named volumes at `/data/repos` and
`/data/state`. Its `/pi-config` mount seeds Pi settings. The entrypoint merges
`PI_AUTH_JSON` and per-provider `PI_API_KEY__<provider>` keys, then applies
`PI_DEFAULT_*` preferences. These variables are entrypoint features, not
generic host CLI settings.

### Host service

Configure Pi credentials/settings on the service machine as in local setup,
then use persistent paths:

```bash
PIR_REPOS_ROOT=/srv/pir/repos PIR_STATE_ROOT=/srv/pir/state \
  pir serve --host 0.0.0.0 --port 8790 \
  --token "$PIR_SERVER_TOKEN" --cert /srv/pir/cert.pem --key /srv/pir/key.pem
```

TLS resolution: explicit pair > `PIR_TLS_CERT`/`PIR_TLS_KEY` > generated
self-signed pair under `PIR_CERT_DIR` (default `/tmp/pir-certs`). Both members
of a configured pair are required. Plain HTTP fallback is allowed only with
`PIR_ALLOW_HTTP=1` when certificate generation is unavailable.

### Review concurrency

`pir serve` admission is bounded and process-local. `--review-concurrency N` (`PIR_REVIEW_CONCURRENCY`) sets global slots; `--project-review-concurrency N` (`PIR_PROJECT_REVIEW_CONCURRENCY`) caps admitted reviews per project. Both default to `1` (serial); precedence is flag > corresponding env > default, an empty env counts as unset, and values must be positive decimal safe integers or serve refuses to start. A slot covers repository preparation/materialization, execution, and worktree cleanup; admitted maintenance occupies one, but waiting tasks do not. Raise both caps for same-project parallelism; `pir serve --review-concurrency 4 --project-review-concurrency 2` is the documented shape, and `2/2` is the conservative first rollout.

The caps admit work, not model requests: per-run `--verify-concurrency` and `--angles` can multiply sessions, and provider rate limits remain. Bundle `find`/`audit`, registered `--repo` `find`/`audit`, and different Gitea PRs can overlap within the caps. One Gitea PR's whole lifecycle stays mutually exclusive; repeated same-head deliveries keep the existing re-review/dedupe behavior, and an old head replaced during model execution rechecks before publishing and stands down. Project memory maintenance is exclusive with same-project review; `repos add`/`remove`, direct-workspace commands, and unknown targets are globally exclusive; the proven read-only fast lane keeps its separate 16-request cap. Memory identity is unchanged: one project keeps one database keyed by remote URL plus root commit, and runs/findings/audit state/transcripts stay isolated per run rather than per PR or branch.

`GET /health` is unchanged on the wire: `executor.pending` counts running plus waiting and `oldestPendingMs` is the oldest admission age. A restart loses queued and running work (durable runs remain); multiple serve processes do not coordinate, and there is no persistent queue, restart resume, global model limiter, or automatic PR cancellation.

Keep `PIR_REPOS_ROOT` within one host and PID namespace. For Compose deployments use `docker compose exec pir` for repository administration; do not mount the service repository volume into a host CLI or sidecar with a different PID namespace.

Service endpoints use bearer auth when a token is configured; `/health` is
public. The optional web explorer has its own viewer token and cannot execute
reviews. Without that viewer token, it is enabled only on loopback binds.

For direct container review instead of a service:

```bash
docker run --rm -v "$PWD:/workspace" \
  -e PI_AUTH_JSON -e PI_DEFAULT_PROVIDER -e PI_DEFAULT_MODEL \
  ghcr.io/beiyanpiki/pir:main find --uncommitted --base HEAD --json
```

This container path stores state in `<repo>/.pir/` by default.

### Deployment checks

Perform the checks requested for the deployment:

```bash
curl --fail --silent --show-error https://pir.example:8790/health
pir --server https://pir.example:8790 --token "$PIR_SERVER_TOKEN" models --json
```

For self-signed TLS, use `curl --insecure` and the CLI's `--insecure` only for
that target. Health confirms service reachability; the authenticated catalog
confirms the connection and configured auth. A successful live review is the
check that exercises provider access, and consumes model tokens.

## Protocol reference

Prefer the CLI for bundles and job handling. Direct callers use:

| Endpoint | Request / result |
| --- | --- |
| `GET /health` | `{ok, version, tls, executor:{pending, oldestPendingMs}}` — `pending` counts running plus waiting; no new field |
| `POST /v1/exec` | `{argv:["models","--json"]}` -> `{code,output,log}` |
| `POST /v1/review` | bundle request below -> result or async acceptance |
| `GET /v1/jobs` | `{jobs:[...]}` summaries |
| `GET /v1/jobs/<full-id>` | `{job:{status,log,result,...}}` |
| `POST /v1/memory/sync` | versioned memory snapshot; use `pir memory sync` |
| `POST /v1/webhook/gitea` | HMAC-signed Gitea webhook; see the Gitea section below |

Bundle request fields:

```text
remoteUrl: string | null
rootCommit: commit SHA
base: commit SHA | null
head: commit SHA
bundleBase64: base64 git bundle
argv: string[]
async?: boolean
noBundle?: boolean
```

`async: true` returns HTTP 202 `{jobId,status:"queued"}`. Synchronous bundle
results include `{code,output,log,jobId}`. `output` is a string: parse it again
for the CLI envelope when `argv` included `--json`. `needFull: true` requests
full history; async failures beginning `needFull:` signal the same retry.
`noBundle` is allowed only for `findings list/show`; identity fields and an
empty `bundleBase64` are still sent. Server API job IDs are full IDs; prefix
resolution is performed by the CLI.

`/v1/exec` requires an existing server git context for repo commands. A stock
serve workspace is not a checkout; use bundles or a registered `--repo`.

## Gitea integration

`POST /v1/webhook/gitea` lets a Gitea instance request PR reviews: point a
repository webhook at the serve URL (events: pull request and pull request
sync; delivery is HMAC-authenticated, not bearer-authenticated).
Configuration lives in `gitea.json` inside the pir config dir
(`PIR_CONFIG_DIR`, default `~/.pir`) — or, when the `PIR_GITEA_JSON` env
variable is set non-empty, in that JSON instead (env wins over the file; the
docker deployment path, no volume mount needed). A missing source keeps the
integration off (the route answers `503 {"error":"gitea integration not
configured"}`); an invalid one refuses startup. The reviewed repository must
be registered server-side (`pir repos add <clone_url>`) so the PR head can be
fetched from a known clone.

Config keys (either source; unknown keys are rejected at startup):

```text
url                     required   Gitea base URL, http(s)://…
token                   required   bot PAT, sent as `Authorization: token …`
webhookSecret           required   HMAC-SHA256 shared secret for webhooks
commentLanguage         en         comment language: en | zh-CN
statusOnFindings        success    commit-status state when findings exist: success | failure
defaults.baseBranches   ["main"]   watched PR base branches; [] = every base branch
defaults.wipPrefixes    ["WIP:", "[WIP]", "Draft:"]   case-insensitive WIP title prefixes
defaults.skipLabels     ["skip-review"]   labels that opt a PR out of review
defaults.maxFindings    10         --max-findings cap for the review run
defaults.maxTokens      null       --max-tokens ceiling for the review run; null = no ceiling
defaults.model          null       model override for review+summarize; null = pir default
repos                   {}         per-repo overrides keyed by "owner/name"; each key set
                                   replaces wholesale, unset keys inherit from defaults
```

Response codes: `202 {accepted:true, reason:"accepted", jobId}` starts a
review job (poll `GET /v1/jobs/<id>`; the job output is
`{outcome:"reviewed"|"superseded"|"failed", detail}`); `200` with
`{accepted:false, reason:"<code>: …"}` is a policy rejection (codes:
`unwatched-event`, `unwatched-action`, `wip`, `base-branch`, `skip-label`,
`bot-sender` — no job is created); `401` invalid signature; `400` malformed
body or routing headers. A newer webhook for the same PR supersedes the older
run's job. Different PRs can run in parallel once both serve concurrency caps are raised; one PR's orchestrate-and-publish lifecycle stays mutually exclusive, repeated same-head deliveries keep existing re-review/dedupe, and an old head replaced during model execution stands down before publishing. The full setup walkthrough, per-repo override semantics and a
troubleshooting table live in the Gitea integration section of `README.md`
(and `docs/README.zh-CN.md`).

## Operational settings

| Setting | Effect |
| --- | --- |
| `PIR_CONFIG_DIR` | client config directory; default `~/.pir` |
| `PIR_NO_WIZARD=1` / `--no-wizard` | disable first-run wizard and config hint |
| `PIR_REMOTE_TIMEOUT` | per-request wait, seconds; default `1800`, `0` unlimited; under `--remote-timeout` and over config `server.timeoutSeconds` (#54) |
| `PIR_REMOTE_ASYNC=1` | asynchronous submission for bundled review commands |
| `PIR_MEMORY_DB` | explicit local database path |
| `PIR_STATE_IN_PROJECT=1` | local state in `<repo>/.pir/` |
| `PIR_STATE_ROOT` | central state root with project-ID subdirectories |
| `PIR_REPOS_ROOT` | server repository registry/materialization root |
| `PIR_REVIEW_CONCURRENCY` | global serve review-admission slots; default `1`; `--review-concurrency` wins over this env |
| `PIR_PROJECT_REVIEW_CONCURRENCY` | per-project review-admission cap; default `1`; `--project-review-concurrency` wins over this env; raise both caps together |
| `PIR_TRANSCRIPTS=1` | retained session snapshots and run manifest beside memory DB |
| `PIR_KEEP_WORKTREE=1` | retain materialized review worktrees for debugging |
| `PIR_WEB_UI=1`, `PIR_WEB_UI_TOKEN` | read-only explorer and separate viewer auth |

The change-mode run manifest (and each round record in it) carries a
coverage ledger: `changeCoverage` with `hunksTotal`/`hunksCovered`,
`filesTotal`/`filesCovered`, and a per-file `files` list (capped at 200).
A hunk counts when its raw diff lines reach the session through `get_change` — paged with `path` + `hunkIndex`, or inlined whole by the file overview or the hunk-index listing — or through a head-revision `read_code` window intersecting its new-side interval; body-less listings and mechanically collected candidate evidence never count.
Coverage never gates, suppresses, or drops findings. Its one interventional behavior is the coverage pass (ADR 0025): whenever change mode is about to stop with no candidate pending and no budget spent — the reviewer signaled completion, or the round limit or convergence ended discovery — and diff hunks are still unread, it schedules a pass instead of stopping.
A pass is one fresh reviewer session whose prompt inlines the next unread hunks as raw diff lines, in change-set file order: at most 40 hunks and 24,000 characters per pass. A hunk too large for one pass is continued at line granularity — one pass delivers its leading lines, the next resumes at the first line still undelivered — and counts as covered only once its last lines land. Any other delivered hunk counts as covered the moment that session was prompted, whether the session then succeeds or fails.
The pass must read at head the new-side region of what it delivered before `finish_round` is accepted: each delivered hunk's, and for a hunk continued across passes the lines this pass carries of it, not the whole hunk (refused at most twice per session; a delivered part with no new-side lines is exempt). Passes repeat until the diff is covered. They are not limited by `--max-rounds`, so a run with passes can report more rounds than the flag allows; they never start once an explicit `--max-tokens` or wall-clock budget is exhausted, the `--max-findings` cap is reached, or candidates are still waiting for verification.
A pass never clears the reviewer's completion signal or its request for another round, a failed pass fails the run like any reviewer round, and coverage still never makes a run `incomplete`. In the run manifest each pass round carries `coveragePass: true` in `rounds[]`, its session ref carries it in `sessions[]`, its transcript is `reviewer-rN-coverage.json`, and the pass's live `session-start` event carries it too, so the web timeline can name the session while the run streams; progress reports `coverage pass N: delivering K unread diff hunk(s) across F file(s) (B of T unread)`.

The slice fan-out (ADR 0027). A large reviewed change — more than 48,000 diff characters, or more than 24 reviewed files with at least 12,000 — does not go to one general discovery session: the supervisor plans the change into slices before any session exists, and round 1 is one reviewer session per slice, at most 4 at a time.
A slice is a group of files — coupled ones stay together, a definition with the call sites the change touches inside it and a test with the source it tests; the rest is packed in change-set file order — of at most 32,000 diff characters and 16 files where the diff allows, and never more than 16 slices. Each session owns its files: its prompt carries the whole change's file list and structural map, then its own files' hunks as raw diff lines (at most 48,000 characters), then the process. The delivered hunks count as covered the moment the session is prompted; what the cap left out, and every hunk of a slice whose review did not complete, is left for coverage passes after the fan-out — which run only while neither a budget nor the `--max-findings` cap has ended the run. The exception is a slice that owns an oversized file (`oversized: true` in `files[]`, a diff over 200,000 bytes): its diff is delivered in parts, a contiguous one to each of several slice sessions of that same round, each owning the lines it carries, while the plan has a slice to spare among its sixteen; only what the plan has no slice for goes to the passes. Such a diff is covered by delivery alone — every line must have reached a session that completed, whatever other sessions read of the file — so a part whose two sessions fail is a failed slice (the run ends `incomplete` naming it) whose lines a coverage pass delivers again, exactly those. Before `finish_round` is accepted the session must read each delivered hunk's new-side region at head (refused at most twice); a hunk the inline cap left out is not asked of that session, and is read by the coverage pass that delivers it under the same check. It records only defects whose faulty lines are in its own files — in the lines it carries, for a part — and `--max-findings` is one cap shared by every slice.
The round is composed like the angle fan-out's: near-duplicates collapse across slices, finding ids are reassigned uniquely, and one verification drain follows in the same round. A later general round receives every slice's summary prefixed `[slice N]`. `--angles` is skipped on a change that fans out.
A slice session that fails is retried once with a fresh session. A slice that fails twice is recorded, not thrown: the run ends `incomplete`, the JSON result and the run manifest carry `sliceFailures` (the slice, its files, the error, and `unreadHunks` — how many of its hunks no session had received when the run ended), and the text report prints one line per failed slice that says which of the two it is: the diff reached coverage passes or other sessions' reads only, or that many hunks of it reached no session. The diff goes to coverage passes when one can run; once a budget or the `--max-findings` cap has ended the run none does, and those hunks are reviewed by nobody. Only when every slice fails does the run fail.
The reporting cap binds the whole fan-out: every slice records what its own files hold, so a change wide enough to fan out usually records more candidates than one general session does, and `--max-findings` (10 by default) is one ceiling for all of them. Once it is reached the run stops and the remaining candidates stay pending — `pendingCandidates` in the JSON result, `pending: N candidates were not verified` in the text report, and the run is `incomplete`. On a 66-file change the default cap was reached with 7 candidates unverified. When every candidate of a large change must be verified, raise `--max-findings` or pass `--max-findings unlimited`; pending candidates can be listed with `pir findings list --status candidate`.
`--slices off` restores the single general session, and a change below the threshold is reviewed exactly as before; audit mode has nothing to slice. In the run manifest the fan-out round carries `slices: { total, failed }` in `rounds[]`, and each slice session's ref carries `slice`, `sliceTotal` and `sliceRetry` (its transcript is `reviewer-rN-slice-I.json`, or `reviewer-rN-slice-I-retry.json`).

`PIR_REMOTE_TIMEOUT` covers execution/bundle requests and job status requests;
it is not an overall asynchronous job deadline. Memory sync instead uses its
own 120-second request timeout.

## Recovery table

| Observation | Next action |
| --- | --- |
| Missing CLI | install or use GitHub npx invocation |
| Non-git cwd | select the checkout with tool cwd or `--cwd` |
| Invalid config / exit `2` | inspect and fix `config.json`; `config reset` removes it if requested |
| Remote mode without URL | set `server.url` before `mode remote` |
| HTTP `401`/`403` | correct service token; do not substitute provider credentials |
| TLS failure | check endpoint/cert trust; explicit insecure mode only for the intended self-signed service |
| No authenticated models | configure credentials on the execution machine; remote means server |
| Unknown model | use exact IDs from the execution machine's model catalog |
| Provider error / missing verdict | retain uncertainty and incomplete diagnostics; inspect execution-machine credentials and logs |
| `model request in … session failed; retry N of 5 …` or `… session gave up after N retries: …` | a transient provider error; the session retried by itself — check the account's rate limit and the provider's status. A quota, plan or billing limit is never retried: in a `find` or `audit` run it fails at once and without these lines. `summarize`, `verify-fix`, `memory bootstrap` and `memory refresh` print no retry line in any case, so a long silence there can be a transient error being retried |
| Codegraph degraded | file/diff review remains available; optional index initialization is separate |
| Sync request timeout | inspect jobs before retrying; increase `PIR_REMOTE_TIMEOUT` or use asynchronous submission |
| `failed to prepare the review bundle locally …` | a LOCAL git error, not server connectivity; bundling itself is read-only since #46, so this now means missing objects or temp-dir problems (the bundle-free `findings list/show` lane needs no bundle unless the server demands full history) |
| Long audit cost unknown | `pir audit --dry-run --list-files` previews the exact scope and unit count first (#56) |
| Findings capped too early | when the result is incomplete (`resume` is set), continue the run with the command the result prints — `pir find --resume latest --max-findings unlimited`, and `--max-rounds` raised too where the run stood at its round cap (ADR 0029): the candidates that stayed pending are verified, nothing is discovered twice; a new run with the flag spends the rounds again. A capped run whose queue had drained, whose reviewer had signaled completion and whose diff is read ended complete — nothing is left to continue. JSON reports `run.maxFindingsMode` |
| `stopped: max rounds reached (N)` or `token budget exhausted (…)` | the review is incomplete, not clean: continue it with the `resume:` command the result prints (`pir find --resume <run-id>` or `pir audit --resume <run-id>` with that limit raised) and report the whole run. Never present the incomplete result as a review, and do not start a new run for it |
| `--resume` refused, exit 2 | the message says which: an input that differs (pass the run's own `--model`, `--background`, `--rule`, range), a limit still spent (`--max-rounds`/`--max-tokens` must exceed what the run already used), a run with nothing left to continue, or a heartbeat under ten minutes old — `--resume-force` only when that process is known to be gone |
| Submit-and-continue | `pir find/audit --detach` returns after acceptance: remote picks up with `pir jobs wait` (#53); local keeps running with `~/.pir/logs/<jobId>.log` and a receipt whose `exitCode` settles the run (ADR 0016 Part IV) |
| Job ID missing after restart | `pir receipts list` — the local receipt names the job, project and run; `pir jobs fetch` still works while the registry lives |
| Run URL from the web UI | `pir runs status <run-url>` / `pir findings list --run <run-url>` / `pir findings export --run <run-url>` — no checkout needed |
| Viewer auth required (401 on /api) | pass `--viewer-token` (the server's `PIR_WEB_UI_TOKEN`); it is independent of `--token` |
| Interrupted export | rerun the same `findings export` command — `<output>.checkpoint.json` resumes it |
| `verify-fix` rejects finding | mark it fixed first; the verification target is committed HEAD |

## Agent integration

`pir skill install` writes the shipped skill to `~/.agents/skills/pir/` by
default. `pir skill install --dir <skills-root>` selects another skill root;
`pir skill print` outputs its content for other integrations. Use the skill
location supported by the agent environment; the CLI/JSON contract above is
the same for every host agent.

For implementation details, use [design.md](design.md) and
[review-loop.md](review-loop.md).

`GET /api/runs/:projectId/:runId/coverage` is additive and mode-specific: `available:true` Change payloads contain hunk/file summaries; Audit payloads contain batch/file summaries, units, file ranges and target. Missing artifacts return `available:false` with `not-recorded` or `unavailable`. Run summaries add verifier model, verdict, completeness, stop reason and update time; finding DTOs add confidence and related sessions. Existing archives are read without migrations or writes. The run detail adds `resume` (ADR 0029) from the run's checkpoint: `resumable`, `mode` (`change` or `audit` — the command that continues the run), `reason`, `stoppedBecause`, `roundsUsed`, `tokensSpent`, `usageComplete`, `pendingCandidates`, `limits` (the stop policy a resume inherits), `suggested` (the limits that get the run past what stopped it) and `looksLive` (a `running` row with a heartbeat under ten minutes old — the command then needs `--resume-force`) `complete` (the run stands complete and is resumable all the same — a ceiling refused the coverage pass for diff no session read; read from the row's status) and `needsRule`/`needsBackground` (the run started with an explicit `--rule` or a user background, which the checkpoint keeps as a hash: the dialog asks for the same flag again; a rule file of the repository's or the user's own resolves again and needs none); it is `null` for a run without a checkpoint, and `resumable: true` for a complete run too when its checkpoint says so — diff left unread that a ceiling's refusal of the coverage pass kept from every session. `GET /api/events?runId=<id>&waitForResume=1` keeps the stream open for a run the serve process does not hold: it answers `{"kind":"waiting"}` instead of `unavailable`, then carries the events of the segment that resumes the run in that process — the run page asks for it while the run can be continued and is not executing elsewhere, so a page left open follows a resume started from its dialog's `--server` command — across a dropped connection too: a connection opened after the resume began is answered with the running segment's replay and `ready`, and reopens the page. Nothing is written and no run is started: the web tier only builds the command.
