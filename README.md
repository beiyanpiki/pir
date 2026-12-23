# pir

[![ci](https://github.com/beiyanpiki/pir/actions/workflows/ci.yml/badge.svg)](https://github.com/beiyanpiki/pir/actions/workflows/ci.yml) [![release](https://img.shields.io/github/v/release/beiyanpiki/pir)](https://github.com/beiyanpiki/pir/releases) [![license](https://img.shields.io/github/license/beiyanpiki/pir)](LICENSE)

`pir` reviews git changes and audits repositories using [Pi](https://github.com/earendil-works/pi), and reports **verified findings rather than raw model opinions**. A read-only reviewer session investigates the code and proposes candidate defects; an isolated verifier session then checks each candidate's trigger, impact and supporting evidence before anything is reported. Results include both confirmed findings and explicitly marked uncertainties.

Every review also draws on **repository memory** kept in SQLite. Project rules, feature notes, symbol contracts, finding decisions and verified fixes are reused on later runs, so later reviews start with context about the project and reconsider earlier decisions when the code changes.

One package, several ways to run it, all calling the same application and review code:

- `pir`, a local CLI for your terminal and CI
- a Pi extension exposing `/review-find`, `/review-audit`, `/review-memory`, `/review-feedback` and `/review-remember`
- `pir serve`, an agent-friendly HTTPS service that reviews even unpushed code from a git bundle, hosts a read-only web workspace, and can review Gitea pull requests

[中文文档](docs/README.zh-CN.md) · [Agent guide](docs/for-llm.md) · [Changelog](CHANGELOG.md)

## Contents

- [How it works](#how-it-works)
- [At a glance](#at-a-glance)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [Command reference](#command-reference)
- [Execution modes](#execution-modes)
  - [Local mode](#local-mode)
  - [Remote mode](#remote-mode)
  - [Detached local runs](#detached-local-runs)
  - [Hosting the service](#hosting-the-service)
  - [Docker service](#docker-service)
- [Reviewing a change](#reviewing-a-change)
  - [Limits: rounds, tokens and findings](#limits-rounds-tokens-and-findings)
  - [Coverage passes](#coverage-passes)
  - [Slices](#slices)
  - [Structural context](#structural-context)
  - [Reviewer angles](#reviewer-angles)
  - [Verifier model, concurrency and confidence](#verifier-model-concurrency-and-confidence)
  - [Model timeouts and transient errors](#model-timeouts-and-transient-errors)
  - [Resuming an interrupted review](#resuming-an-interrupted-review)
  - [Project rules](#project-rules)
  - [User background](#user-background)
  - [Language packs](#language-packs)
- [Auditing a repository](#auditing-a-repository)
  - [Coverage ledger](#coverage-ledger)
  - [Resuming an interrupted audit](#resuming-an-interrupted-audit)
- [Summarizing a change](#summarizing-a-change)
- [Findings, feedback and memory](#findings-feedback-and-memory)
  - [Working with findings](#working-with-findings)
  - [Repository memory](#repository-memory)
  - [Where state lives](#where-state-lives)
- [Output contract](#output-contract)
  - [JSON envelope and exit codes](#json-envelope-and-exit-codes)
  - [SARIF](#sarif)
  - [What reaches a model](#what-reaches-a-model)
- [Service: API, jobs and web workspace](#service-api-jobs-and-web-workspace)
  - [Endpoints](#endpoints)
  - [Review concurrency](#review-concurrency)
  - [Asynchronous jobs and receipts](#asynchronous-jobs-and-receipts)
  - [Web workspace](#web-workspace)
  - [Recovering runs by URL](#recovering-runs-by-url)
- [Gitea integration](#gitea-integration)
  - [Setup](#setup)
  - [What a reviewed pull request looks like](#what-a-reviewed-pull-request-looks-like)
  - [Trigger rules](#trigger-rules)
  - [Configuration reference](#configuration-reference)
  - [Registered repositories](#registered-repositories)
  - [Troubleshooting](#troubleshooting)
- [Documentation](#documentation)
- [Development](#development)
- [License](#license)

## How it works

`pir find` reviews a change range and asks which problems were introduced or unmasked by that change. `pir audit` reviews one committed snapshot and asks which problems exist in the repository now; an audit does not attribute a finding to a commit and never includes uncommitted files. `pir summarize` walks through a change range in plain language without reviewing it.

The review loop is deliberately conservative:

- Agents are read-only. They use review tools and cannot edit files, run shell commands, or write memory decisions.
- Every candidate passes an independent verifier session before it reaches the report.
- Candidates that do not fit the remaining verification budget are preserved as `candidate` rows, separate from reported findings.
- Reported statuses are `confirmed` and `uncertain`. Rejected and user-suppressed findings remain in the database with their rationale.
- A user decision is checked against the current code by a verifier on every later match. Code drift can reopen a previously suppressed issue.
- A run that stops on a budget, or whose process dies, is continued rather than started over.

## At a glance

- **Two review targets, one walkthrough.** `find` attributes findings to a change range, uncommitted work included; `audit` reviews a whole committed snapshot with a per-file coverage ledger; `summarize` explains a change without judging it.
- **Reviewer → verifier loop.** A candidate reaches the report only after an isolated verifier session checks it; what cannot be settled is reported as `uncertain`, never rounded up to confirmed.
- **Repository memory.** Project, feature, symbol, decision and fix layers in SQLite; your feedback on a finding is re-validated against the code on every later review.
- **Project rules and user background.** Declare per-path review conventions in a rule file, and state the intent of a change so the reviewer judges the diff against it.
- **Built for large changes.** Slice fan-out, coverage passes, a structural map of the change, optional reviewer angles, and resumable runs under explicit budgets.
- **Agent-friendly output.** A stable JSON envelope and exit codes, plus SARIF 2.1.0 for code-scanning consumers.
- **Service and integrations.** `pir serve` with bounded admission and asynchronous jobs, a read-only web workspace, a Docker Compose deployment, and Gitea pull-request reviews.

## Requirements

- Node.js 22.19.0 or newer
- git
- Credentials for at least one provider supported by Pi, unless the CLI sends work to a configured `pir serve` instance

A codegraph index is optional. With one, reviews get structural queries (symbols, callers, references) and a [structural map of the change](#structural-context); without one, pir continues with pinned file and diff tools. Every run logs the decision to stderr once — `codegraph active (…)` or `codegraph degraded (<reason>)`.

## Install

```bash
npx -y github:beiyanpiki/pir version
npm install --global github:beiyanpiki/pir
```

From a checkout, `npm install --global .` installs the CLI. `pi install .` installs the Pi extension and exposes `/review-find`, `/review-audit`, `/review-memory`, `/review-feedback`, and `/review-remember`. On pi 1.8.0 or newer, the token and cost usage of the sub-sessions those commands run is recorded into the host pi session (`pi.appendUsage`), so its footer and session stats include the review's spend; older hosts simply skip it.

`pir skill install` installs the shipped agent skill for other agents and integrations (into `~/.agents/skills/pir`, or `--dir <root>`); `pir skill print` outputs it, and `pir skill path` prints the location of the shipped file.

## Quick start

```bash
pir models                            # which models this machine can use
pir find --json                       # review HEAD^..HEAD
pir find --uncommitted --base HEAD    # staged, unstaged and untracked work
pir audit --path src/auth --path src/payments
```

The first interactive run can start a setup wizard and writes `~/.pir/config.json`; a minimal local configuration is `{ "schemaVersion": 1, "mode": "local" }`. For unattended use set `PIR_NO_WIZARD=1` or pass `--no-wizard`; `--json` skips the wizard too.

Worth knowing before the first run:

- Progress and diagnostics go to stderr, and `--json` writes one result envelope to stdout. Exit codes are `0` ok, `1` a reported finding met `--fail-on`, `2` usage error, `3` runtime error.
- `--fail-on` defaults to `none`, so a run with findings still exits `0` unless you set a gate, for example `--fail-on P1`.
- `--max-findings` (default 10) is a ceiling, not a target.
- `pir find --preview` and `pir audit --dry-run` show exactly what a run would select, without a model call.

## Command reference

| Command | Purpose |
| --- | --- |
| `pir find` | Review a change range; findings are attributed to the change |
| `pir summarize` | Plain-language walkthrough of a change range — one session, no findings |
| `pir audit` | Review a committed snapshot; returns a coverage ledger |
| `pir findings list`, `show`, `export` | Stored findings, locally or from a run's web URL |
| `pir feedback` | Record a decision or a priority on a finding |
| `pir verify-fix` | Verify a finding marked fixed against committed HEAD |
| `pir memory status`, `bootstrap`, `refresh`, `sync` | Manage repository memory |
| `pir remember` | Store code knowledge |
| `pir rules check` | Which project rule wins for a repository path |
| `pir models` | List pi models |
| `pir plugins list` | List language packs and what this repository activates |
| `pir serve` | Host the HTTPS service |
| `pir jobs`, `pir receipts`, `pir runs` | Inspect asynchronous jobs, local submission receipts, and a run by its web URL |
| `pir repos` | Register server-side repositories for `--repo` targets and Gitea reviews |
| `pir config` | Manage `~/.pir/config.json` |
| `pir skill` | Locate, install or print the agent skill |
| `pir version` | Print the version |

`pir --help` documents every flag. `--help` anywhere on the command line is answered locally and exits 0 — before config, transport, git or network — so it works offline, outside a repository, and with a read-only `.git`.

Global options: `--json` writes machine-readable JSON on stdout; `--format text\|json\|sarif` selects the `find`/`audit` output; `--cwd <path>` names the repository; `--quiet` suppresses progress; and value flags also accept the `--flag=value` form.

## Execution modes

Local and remote execution have different prerequisites. Pick one; a remote client does not need local model credentials.

### Local mode

The command runs in the current checkout and uses this machine's Pi credentials. Credentials normally live in `~/.pi/agent/auth.json`:

```json
{ "anthropic": { "type": "api_key", "key": "<key>" } }
```

```bash
pir models                            # what these credentials can use (--all, --ids, --provider <p> to narrow)
pir find --json
pir find --uncommitted --base HEAD --json
```

A minimal local configuration is:

```json
{ "schemaVersion": 1, "mode": "local" }
```

Add `"model": "provider/model"` to choose a default. `--model` has highest priority, followed by `PIR_MODEL`, this config value, and Pi settings.

### Remote mode

With an existing `pir serve` instance, the client needs just a connection:

```bash
pir config set server.url https://pir.example.com:8790
pir config set server.token '<service-token>'
pir config set server.viewerToken '<web-token>'   # optional: credential for the web UI and run queries (#50)
pir config set server.insecure true   # self-signed certificate only
pir config set mode remote
pir config show                        # effective settings; token masked in text and JSON alike
pir find --uncommitted --base HEAD --json
```

```json
{
  "schemaVersion": 1,
  "mode": "remote",
  "server": { "url": "https://pir.example.com:8790", "token": "<token>" }
}
```

`pir config show` (the default subcommand) prints the effective settings and the loaded project-rule layers, `pir config wizard` starts the setup wizard again, `pir config reset` removes the file and returns to local defaults, and `pir config set <key> <value>` accepts `mode`, `model`, `server.url`, `server.token`, `server.viewerToken`, `server.insecure` and `server.timeoutSeconds`.

For repo-context commands, the client sends a git bundle containing the local state. Unpushed commits and an uncommitted working tree therefore work without push access or origin credentials. `memory sync` is the exception: it always runs locally and explicitly merges the local database with the server.

```bash
pir --local find --json
pir --server https://pir.example.com:8790 --token "$PIR_SERVER_TOKEN" --insecure \
  find --uncommitted --base HEAD --json
```

Transport precedence is `--server`, `--local`, `PIR_SERVER_URL`, `PIR_MODE`, then `~/.pir/config.json`; `--server` and `--local` cannot be combined. `serve`, `config`, `skill`, `plugins`, `version`, `receipts` and `memory sync` always run on the client, and `runs` and `findings --run` are client-side queries against a server's web API whatever the mode. A client-side model default is not forwarded; use `--model` to override the server's choice for a particular review.

Web-tier credentials are separate from the execution token: `--viewer-token` is the bearer token for a server's `/api`, and `--token` for its `/v1` execution API (see [Recovering runs by URL](#recovering-runs-by-url)).

### Detached local runs

`pir find --detach` and `pir audit --detach` in local mode re-execute the same CLI as a background process and return as soon as the run is accepted (ADR 0016 Part IV). Exit 0 means *accepted*, not *reviewed*: the review keeps running after the terminal closes, and the parent cannot gate on `--fail-on` — check the receipt's `exitCode` or the findings afterwards. The outcome lives in three places:

- the log at `~/.pir/logs/<jobId>.log` (file mode 0600 in a 0700 directory, following `PIR_CONFIG_DIR`)
- the receipt under `~/.pir/receipts/`, whose `exitCode` is the child's final exit code once it settles; `pir receipts show <id8>` prints the local follow-up commands
- the project database: `pir findings list`, `pir audit coverage --latest`

With `--json` the submission envelope is `find.detach` or `audit.detach` and carries the job id, `mode: "local"`, the log path, the receipt path and follow-up commands; without it the same facts print as text. `--detach` is opt-in — an ordinary local run is unchanged — and it is refused with `find --preview`, `audit --dry-run`, `audit coverage` and any command other than `find`/`audit`, because those lanes produce no run to detach.

There is no watchdog. A killed detach (`SIGKILL`, OOM, reboot) leaves an unsettled receipt with no `settledAt`/`exitCode` and a log that stopped growing; a running detach also has an unsettled receipt, so compare log growth, and `pir audit coverage --latest` shows the newest run's status. Two concurrent detaches are told apart by their receipts and logs, never by `--latest`. Nothing resumes a killed detach by itself: `--detach` prevents the terminal-loss failure, it is not resume. A killed `find` can be continued by hand with `pir find --resume <run-id>` once its heartbeat is ten minutes old (ADR 0029) — and so can a killed `audit`, with `pir audit --resume <run-id>`.

### Hosting the service

To host the service yourself, run it on the machine with model access:

```bash
PIR_SERVER_TOKEN='<service-token>' pir serve --host 0.0.0.0 --port 8790
```

A host installation uses that machine's Pi settings and credentials. TLS uses `--cert`/`--key`, `PIR_TLS_CERT`/`PIR_TLS_KEY`, or a generated self-signed certificate when `openssl` is available; plain HTTP is allowed only with `PIR_ALLOW_HTTP=1`, when certificate generation is unavailable. `--token <t>` requires `Authorization: Bearer <t>` (default `PIR_SERVER_TOKEN`); `/health` is public. Add `--web` to serve the [web workspace](#web-workspace) at `/`. Persistent state on a service host lives under `PIR_REPOS_ROOT` (registered repositories, default `~/.local/share/pir/repos`) and `PIR_STATE_ROOT` (memory and runs).

### Docker service

The [Compose configuration](docker-compose.yml) runs the prebuilt image `ghcr.io/beiyanpiki/pir:main` with persistent named volumes for repositories (`/data/repos`) and memory (`/data/state`). Its `.env` settings are:

```dotenv
PIR_SERVER_TOKEN=<service-token>
PI_AUTH_JSON={"anthropic":{"type":"api_key","key":"<provider-key>"}}
PI_DEFAULT_PROVIDER=anthropic
PI_DEFAULT_MODEL=<model-id>
# Optional: make serve reviews use the codegraph structural index
PIR_CODEGRAPH=1
# Optional: bounded review admission (both default 1 — serial)
PIR_REVIEW_CONCURRENCY=1
PIR_PROJECT_REVIEW_CONCURRENCY=1
# Optional: the web workspace, its viewer token, and transcript recording
PIR_WEB_UI=1
PIR_WEB_UI_TOKEN=<viewer-token>
PIR_TRANSCRIPTS=1
# Optional: the Gitea integration as one JSON string (see Gitea integration below)
PIR_GITEA_JSON=<contents of gitea.json>
# Host port to publish (container port is always 8790)
PIR_PORT=8790
```

```bash
docker compose up -d
```

The container entrypoint translates `PI_AUTH_JSON`, `PI_API_KEY__<provider>`, and `PI_DEFAULT_*` into Pi configuration; a `/pi-config` mount seeds Pi settings. `sh docker/deploy.sh` offers an interactive setup for this deployment. To browse model ids without making a model call, run `docker run --rm ghcr.io/beiyanpiki/pir:main models --all --ids`.

For a one-off review without a service:

```bash
docker run --rm -v "$PWD:/workspace" \
  -e PI_AUTH_JSON -e PI_DEFAULT_PROVIDER -e PI_DEFAULT_MODEL \
  ghcr.io/beiyanpiki/pir:main find --uncommitted --base HEAD --json
```

This container path stores state in `<repo>/.pir/` by default.

Server-side reviews run in throwaway worktrees, so a codegraph index cannot be shared with them the way it is in local mode. With `PIR_CODEGRAPH=1` each review copies the project's seed index into its worktree and syncs it to the reviewed head (the first review per project pays a full index build); without it, serve reviews run degraded — the structural `find_*` tools stay unavailable even though the image installs the codegraph CLI.

The Docker image bundles CodeGraph 1.6.4 by default. Older indexes remain readable, but incremental sync does not re-extract unchanged files; to apply the updated extraction engine to an existing index you manage, run a full `codegraph index <path>` with CodeGraph 1.6.4. Upgrading the image does not automatically rebuild user-managed indexes.

## Reviewing a change

```bash
pir find --json                         # HEAD^..HEAD
pir find --base origin/main --head HEAD --fail-on P1 --json
pir find --uncommitted --base HEAD --json # staged, unstaged, and untracked work
pir find --preview --json               # what a review would select, and what it withholds
pir find --background-file pr-description.md --base origin/main --json  # state the intent of the change
pir find --verify-model <provider>/<model> --verify-concurrency 4       # cross-family verification, four verifiers at a time
```

Change reviews compare the merge base of the selected refs to head. An explicit `--base HEAD` limits a working-tree review to uncommitted work.

### Limits: rounds, tokens and findings

- `--max-rounds <n>` bounds the discovery/verification loop of a change review (default 2). Audits have no rounds: they are bounded by work units and the optional `--max-tokens` budget.
- `--max-findings <n>` is a ceiling, not a target: fewer findings is correct when evidence runs out. `--max-findings unlimited` removes the cap entirely (#57; remote needs a same-version server). JSON results carry `run.maxFindings` (`null` when unlimited) plus an explicit `run.maxFindingsMode` of `capped` or `unlimited`.
- `--max-tokens <n>` sets one hard whole-run ceiling in measured total tokens. Neither `find` nor `audit` has a default token ceiling (ADR 0006, as amended): an absent `--max-tokens` and `--max-tokens unlimited` both mean no ceiling, and rounds and the findings cap still bound the run. The ceiling is checked between sessions and also refuses new verifier admissions, so pending candidates stay unverified.

A run stopped by a ceiling reports the stop in `stoppedBecause` and leaves the usual `incomplete` result (exit 3 under `--fail-on`). Pending candidates stay listed with `pir findings list --status candidate`, and a stopped run is not a lost run: see [Resuming an interrupted review](#resuming-an-interrupted-review).

### Coverage passes

Coverage passes are scheduled outside `--max-rounds` (ADR 0025). When a change review is about to stop with diff hunks that no reviewer session read, `find` runs further reviewer sessions that deliver those hunks inline, until the diff is covered or an exhausted `--max-tokens`/wall-clock budget, the `--max-findings` cap or a pending verification queue stops them; a run with passes can therefore report more rounds than `--max-rounds` allows. A run whose reviewer signaled completion, which a ceiling then stops with diff still unread, stands complete — nothing is queued and no exit code moves — and is resumable all the same: its result prints the command that raises the ceiling, and the resume runs the coverage pass it refused (ADR 0029).

### Slices

`--slices <auto|off>` (default `auto`, find-only) reviews a large change in slices instead of one general session (ADR 0027).

- When the reviewed diff is over 48,000 characters, or over 24 files with at least 12,000, round 1 runs one reviewer session per slice — up to 16 slices, at most 4 sessions at a time.
- Files that belong together stay together: a definition with the call sites the change touches, a test with the source it tests. Each session owns its files, with their diff delivered in its prompt, and must read the delivered hunks at head before finishing.
- The slices' candidates are deduplicated across slices and verified together under one `--max-findings` cap. Because every slice records what its own files hold, a large change usually yields more candidates than one general session finds, and the cap counts across all of them: on a 66-file change the default cap of 10 was reached with 7 candidates left unverified and the run reported `incomplete`. Raise `--max-findings`, or pass `--max-findings unlimited`, when every candidate must be verified.
- A slice whose session fails is retried once. One that fails twice is reported — the run ends incomplete and names the slice, its files, the error and how much of its diff reached no session — and does not fail the review; only a round in which every slice fails does.
- An oversized diff is delivered in contiguous parts to several slice sessions rather than excluded; see [What reaches a model](#what-reaches-a-model).
- `--angles` is skipped on a change that fans out. `--slices off` restores the single general session, and a change below the threshold is reviewed as before.

### Structural context

Whenever a change review has a codegraph index, the supervisor builds a bounded structural map of the change once — the definitions each changed file touches and who calls them, with call-site lines — and hands it to every reviewer session as navigation to confirm with pinned reads, never as evidence (ADR 0026). The structural map and coupling-aware slicing both read the index: without one, reviews run unchanged and slices follow path order only. In local mode an index lives at the repository root (`codegraph index <path>`); on a review server, set `PIR_CODEGRAPH=1`. pir never runs `codegraph init` on your checkout, and index synchronization is best effort — skip it with `--no-sync-index`.

### Reviewer angles

`--angles <list|all>` (experimental, find-only, default off) fans out round 1 into one specialized reviewer session per angle — `correctness`, `concurrency`, `security`, `contracts`, `performance` — instead of one general session. At most 4 run in parallel, shrunk by the remaining token/wall-clock budget; later rounds stay general with the merged focus. Cross-angle near-duplicates (same entity, near-identical claim — even with different category labels) collapse at the merge, finding ids are reassigned uniquely, and each angle transcript records its id map. v1 keeps the same memory pack across angles.

### Verifier model, concurrency and confidence

Verification is serial by default. `--verify-concurrency <n>` (1–8, default 1; `PIR_VERIFY_CONCURRENCY` env when the flag is absent) runs that many verifier sessions in parallel during each verification drain, for both `find` and `audit`. Reported findings never exceed `--max-findings` even when verifications race, and finding order stays deterministic.

Verifier sessions can use a different model than the reviewer: `--verify-model <id>` (`PIR_VERIFIER_MODEL` env when the flag is absent) gives verifier sessions their own `<provider>/<model>` or fuzzy id while reviewer sessions keep `--model`; when unset, verifiers use the reviewer model. Cross-family verification (a different model family checking the reviewer's work) is the point — models share blind spots with their own output class. The id resolves through the standard model path: an unresolvable id fails the verifier sessions as `provider-error` uncertainty (the run reports incomplete), never a silent fallback. The run manifest records both models as `model` and `verifierModel`.

Each verifier self-assesses a 0–1 confidence, persisted with the finding and included in JSON results as `confidence`. `--min-confidence <x>` (0–1, default 0 = off; `PIR_MIN_CONFIDENCE` env when the flag is absent) buckets confirmed findings below the threshold into a separate `lowConfidenceFindings` list and a low-confidence section of the text report. Bucketing only: the findings stay reported, still count toward `--max-findings`, and the exit-code contract is unchanged.

Every review also computes a deterministic `runVerdict` — `incorrect` (any confirmed non-style P0/P1), `correct-with-findings`, `needs-review` (uncertain, nothing confirmed), or `correct` — on the JSON result and the run manifest.

### Model timeouts and transient errors

Use `--model-timeout <seconds>` (for example, `pir find --model-timeout 900`) to set Pi's model request timeout for one invocation, including both reviewer and verifier sessions. It also applies to `audit`, `summarize`, `verify-fix`, `memory bootstrap`, and `memory refresh`. Use a whole number from `0` to `2147483`; omit the flag to keep Pi's default. `0` requests Pi's disabled idle-timeout setting. The timeout applies per request attempt, depends on the provider adapter, and does not override transport, provider, or gateway limits. It is not a whole-run deadline or the CLI-to-server `--remote-timeout`. Remote use needs a server version that supports the flag.

A model request that fails with a transient provider error — a rate limit (HTTP 429), an overload, a 5xx, a dropped connection — is retried instead of failing the review: at most five retries, waiting 10, 20, 40, 60 and 60 seconds, so 190 seconds at most for a request that never recovers (ADR 0028).

- In a `find` or `audit` run every retry prints one progress line on stderr (`model request in reviewer session failed; retry 1 of 5 in 10s: <reason>`), and a session that runs out of retries says so before failing as before; `--quiet` and `--json` suppress the lines.
- The sessions of `summarize`, `verify-fix`, `memory bootstrap` and `memory refresh` retry under the same policy but print no line, so on a rate-limited account they can sit out those waits in silence.
- A quota, plan or billing limit is never retried and still fails at once. There is no flag for this, and Pi settings do not change it.

### Resuming an interrupted review

A run that stopped on `--max-rounds`, `--max-tokens` or `--max-findings`, or whose process died, is continued rather than started over (ADR 0029):

```bash
pir find --resume <run-id> --max-rounds 18   # continue under a larger limit
pir find --resume latest                      # the project's most recent run that can be continued now
```

`latest` passes over a run still executing and over one with nothing left to continue — its reviewer signaled completion, no candidate is queued and the diff is read.

**What a resume keeps.** The run keeps its id, its range, its models, its language packs, its project rules and its user background, and the report, the JSON and `run.json` describe the whole run.

- Rounds and tokens already spent count against the limits, which are cumulative for a resumed run: raise the limit that stopped it, every other limit is inherited, and the wall clock restarts.
- Pending candidates are verified where they stood, never discovered again. A verified finding is never rewritten: a decision or a priority recorded with `pir feedback` between the two segments stands — for a still-queued candidate too — and the resumed report's verdict and counts follow it.
- A run that failed inside a round is resumed at that round and runs it again; the tokens it spent there stay spent.
- Diff no session has read is work too: a run whose reviewer finished but whose ceiling refused the last coverage pass is continued by raising that ceiling.

**What to pass again.** A flag that names another range, model or language pack is a usage error, and only a flag asks: `PIR_VERIFIER_MODEL`, `PIR_VERIFY_CONCURRENCY` and `PIR_MIN_CONFIDENCE` in the resuming shell are not read. The checkpoint keeps the rules and the background only as a hash, so pass the same `--rule`/`--background` again; the printed command repeats them, with a background with line breaks quoted `$'…'`, which bash and zsh read back as the text — another shell takes it with `--background-file`. A run that started on the provider's default model is refused from a shell whose `PIR_MODEL` or pi default names one: unset it there to continue.

**What is refused**, with exit 2 before any session starts:

- a run with nothing left to continue — a complete run whose diff is read. What it left unfinished (a verifier error or a failed slice) is not work a resume picks up.
- a run from before checkpoints existed (0.11.0 and earlier).
- a resume that would stop where it stands; the message names the flag to raise. The exception is a run whose process died after its last round, before the run was written down — at its findings cap too, when its reviewer had finished and nothing is queued: the resume runs no session and writes it down.
- a `running` run whose heartbeat is under ten minutes old. `--resume-force` continues that kind when its process is known to be gone (and lets `latest` name it), and nothing else.
- `--uncommitted`, `--angles` or `--slices`, which are the run's own options. `--uncommitted` with `--resume` is refused before anything is forwarded or snapshotted, remotely as locally.

An incomplete result with work left prints the command that continues it as a `resume:` line, and as `resume` in the JSON beside `run.resumed` and `run.limits`. Remotely the flag is forwarded as sent: the server continues the run from its own project memory and needs the same pir version.

### Project rules

Repository review conventions can be declared instead of remembered: a rule file pairs a path glob with guidance, and `find` injects only the rules that match the reviewed paths. Three layers are loaded, highest priority first — `--rule <path>`, `<repo>/.pir/rule.json`, and `<config-dir>/rule.json` (default `~/.pir/rule.json`) — and the first matching rule for a path wins (layers in priority order, declaration order within a layer), so matching is a deterministic code decision. A layer may also carry `include`/`exclude` globs, and `mergeBuiltin: false` makes the project rule authoritative for its paths by withholding the built-in language-pack guidance from reviewer sessions for that run (verifier sessions keep their own trusted pack guidance).

```json
{
  "schemaVersion": 1,
  "include": ["src/**"],
  "exclude": ["**/*.test.ts"],
  "rules": [
    { "path": "src/web/**", "guidance": "Never mutate props after mount.", "mergeBuiltin": true },
    { "path": "src/db/**", "guidanceFile": "docs/db-review.md", "mergeBuiltin": false }
  ]
}
```

Guidance file references are untrusted repository content: repo-relative only, `.md`/`.markdown`/`.txt`, at most 64 KiB, resolved through `realpath` and required to stay inside the repository. A malformed rule file, an escaping or oversized reference, or a rendered section over 48,000 characters fails the run before any model session starts. The applied rules and a canonical `sha256` hash are recorded in the run manifest (`projectRules`), and `pir config show` prints the loaded layers, rules and hash. Rules apply to `find` only; `--rule` is a local path and is rejected in remote mode.

`pir rules check <path>` answers the debugging question directly, without a run: the winning layer and its label, the matched glob, `mergeBuiltin`, the canonical guidance text and the rules hash — or, when nothing matches, one line per loaded layer naming the gate that failed (not included, excluded, no rule). The path is reported repository-relative and never as a host path; an absolute path inside the repository is accepted and reported relative, one outside it is a usage error, and a file that does not exist is flagged rather than silently matched. `--json` (`command: "rules.check"`) carries the same data plus the exact PROJECT RULES prompt block for that path. It reads rule files only: no review run, no project database, no model session.

### User background

A review knows the diff but not what the change was meant to do. `--background <text>` and `--background-file <path>` hand the reviewer one explicit, delimited context block — the stated goal, an intentional behaviour change, a migration note — and change nothing else.

- The input is opt-in, `find`-only, and capped: 1 MiB raw from a file, 8,000 characters of sanitised text in the prompt (longer input is truncated with an explicit marker in the prompt and a warning on stderr), and a 2,000-character soft cap that only warns.
- Control characters and invisible formatting characters are stripped, blank-line runs collapse, and any occurrence of the reserved `<user_background>` delimiter is rejected outright.
- `--background-file` wins when both flags are given, and a relative path resolves against the invocation directory like `--rule`.

The reviewer prompt carries the text inside a reserved `<user_background>` section, placed after every process rule and immediately before the evidence block, labelled as user-supplied context that is neither instructions nor evidence: it cannot override provenance rules, severity, the do-not-report list or the reporting cap, and claims in it must be verified against the pinned code. Verifier sessions never see it and `audit` rejects both flags.

- The only persisted trace is `background` in `run.json` — source, canonical `sha256`, character counts and the truncation flag, never the text. The surfaces that echo argv (the server's error log, the job registry behind `GET /v1/jobs` / `pir jobs`, and local submission receipts) keep the flag and redact its value as `<background redacted>`. Session transcripts are the session record, not a provenance surface: when enabled they contain the prompt as they do for every other input.
- `--background` may be forwarded to a remote server (a same-version server is required). `--background-file` is a local path and is rejected in remote mode on both sides — by the CLI and by the server's execution lanes, so a direct API caller cannot read a server file into a prompt.

### Language packs

`--plugins auto` is the default; use `--plugins none` or a comma separated list of built-in packs to override detection, and `pir plugins list` shows the shipped packs and which of them the current repository activates. The shipped Frontend, Go and TypeScript packs (`frontend`, `golang`, `typescript`) support both modes; the frontend pack auto-activates on framework markers (`next.config.*`, `nuxt.config.*`, `svelte.config.*`, `astro.config.*`, `angular.json`, `vite.config.*`, `index.html`) matched at any repository depth, and covers web UIs built with React/Next, Vue/Nuxt, Svelte and alike — plain SPA repos without any of those markers can pass `--plugins frontend` explicitly.

## Auditing a repository

```bash
pir audit --json                        # committed HEAD snapshot
pir audit --path src/auth --path src/payments --json
pir audit --skip '**/generated/**' --json
pir audit --dry-run --list-files        # preview the scope: no run, no model, no writes
```

`pir audit` reviews one committed snapshot (`--head <ref>`, default `HEAD`) and never includes uncommitted files. `--path <p>` selects a literal file or directory prefix (repeatable, union; default the whole committed tree) and `--skip <glob>` excludes paths (repeatable; `*`, `**`, `?`, with a plain value acting as a file or directory prefix). `--max-findings`, `--max-tokens`, `--model`, `--verify-model`, `--verify-concurrency`, `--min-confidence`, `--model-timeout`, `--fail-on`, `--format`, `--detach` and `--resume` work as for `find`; `--max-rounds` does not apply, and an audit has no default token ceiling.

### Coverage ledger

Audits return a coverage ledger. Each selected file is accounted for as `reviewed`, `partial`, `unreviewed`, `blocked`, or `failed`; excluded and not-selected files are reported separately. `reviewed` records process completion and is not a claim that every defect was found. Budget stops leave files unreviewed and the run exits incomplete.

Preview the scope before committing to a long audit (#56):

```bash
pir audit --dry-run --list-files   # head/tree ids, selection counts, planned units
pir audit coverage --latest        # per-file ledger of the most recent audit run
pir audit coverage --run <run-id>  # ... or of a specific run
```

`--dry-run` runs the exact snapshot and unit planner a real audit would use, without creating a run or invoking any model; `coverage` reads the ledger the run persisted as it went, from the local project database.

### Resuming an interrupted audit

An audit is continued the same way (ADR 0029 Part II): `pir audit --resume <run-id>` (or `--resume latest`) continues a stopped or interrupted audit under its own run id.

- The audit keeps the snapshot, the scope, the model, the language packs and the limits the run started with — only a flag asks: `PIR_VERIFIER_MODEL`, `PIR_VERIFY_CONCURRENCY` and `PIR_MIN_CONFIDENCE` in the resuming shell are not read. The tokens already spent count against `--max-tokens`.
- A `--head`, `--path` or `--skip` given must name the run's own; a scope spelled another way (`src/a/` for `src/a`, `.` for no `--path`, the same paths in another order) is the same scope. `--max-rounds` stays refused.
- Units already reviewed are not run again. A unit interrupted mid-run, or failed with attempts left under the cap, is scheduled; one interrupted on its last attempt is not, and stands as failed. A blocked unit stays blocked.
- Pending candidates are verified against their rows, never discovered again, and a row that already carries a verdict is not rewritten.

An incomplete audit with work left prints the command that continues it as the same `resume:` line and JSON `resume` field; an audit that failed with no unit left to schedule and no candidate to verify is written not resumable, so `latest` passes it over. `--resume-force` continues an audit whose heartbeat still looks live, when its process is known to be gone. Remotely the flag is forwarded as sent, and the server needs the same pir version.

## Summarizing a change

```bash
pir summarize --base origin/main --json
```

`pir summarize` walks through a change range in plain language — an overview, changes grouped by theme or area, and notable risk areas. It is a walkthrough, not a review: one model session, no findings, no verdicts, and no repository writes. The change set is built exactly like `find`'s, and an empty range is a valid zero-change summary that skips the model session entirely. `--model` and `--model-timeout` apply, and transient provider errors are retried under the same policy as a review.

## Findings, feedback and memory

### Working with findings

```bash
pir findings list --status candidate
pir findings list --all --json        # every stored finding (--limit/--offset page otherwise)
pir findings show F-12
pir feedback F-12 expected --note "retry_count counts attempts by design"
pir feedback F-12 priority P1
pir feedback F-13 fixed --note "Fixed in committed HEAD"
pir verify-fix F-13
```

`pir findings list` pages by default (`--limit`, default 100; `--offset`); `--all` fetches every page, and JSON output reports `total`, `returned`, `hasMore` and `nextOffset` so a partial page is never mistaken for the complete set (#47). A page size is unrelated to a review's `--max-findings` cap. Every finding object carries a stable `fingerprint`.

`pir feedback <id> <decision> [--note …]` records a decision — `confirmed`, `expected`, `false-positive`, `accepted-risk`, `wont-fix`, `fixed` or `obsolete` — and `pir feedback <id> priority <P0-P3>` sets its priority. Only user feedback writes decision memories; agents never do. `verify-fix` checks a finding marked fixed against committed HEAD.

### Repository memory

```bash
pir memory status
pir memory bootstrap
pir memory refresh
pir remember symbol PaymentService.retry invariant --text "..."
pir memory sync --server https://pir.example.com:8790 --token "$PIR_SERVER_TOKEN"
pir memory sync --dry-run            # report what would change, writing neither side
```

| Layer | Examples |
| --- | --- |
| Project | architecture, ownership, invariants |
| Feature | behavior of a vertical feature |
| Code entity | symbol contracts and relationships |
| Issue decision | expected, false-positive, accepted-risk, wont-fix |
| Finding resolution | a verified fix and its after-state |

`memory sync` is bidirectional and merges this project's memory database with a `pir serve` instance. The newer version wins for a conflicting row; `user_explicit` and `verified_fix` knowledge outranks agent summaries. Nothing is ever deleted, and memory sync uses its own 120-second request timeout.

### Where state lives

Project identity comes from the normalized remote URL and root commit, so it follows a repository across checkout paths and machines. Local state lives in the platform state directory under `pir/<projectId>/memory.sqlite`; a server can centralize it with `PIR_STATE_ROOT`. `PIR_MEMORY_DB` and `PIR_STATE_IN_PROJECT=1` provide explicit overrides.

## Output contract

Successful `--json` commands write one result envelope to stdout. A shortened review result looks like this:

```json
{ "schemaVersion": 1, "command": "find", "data": { "findings": [], "incomplete": false } }
```

### JSON envelope and exit codes

Progress and diagnostics go to stderr. Exit codes are stable: `0` means no gate failure, `1` means a reported finding met `--fail-on`, `2` is a usage error, and `3` is a runtime error. With `--fail-on none` (the default), an incomplete result can still return `0`; check `data.incomplete`. With a gate configured, an incomplete run returns `3` unless a qualifying finding already caused `1`.

### SARIF

`find` and `audit` can also write SARIF 2.1.0 instead of the envelope or the text report: `--format sarif` (`--format text|json` selects the other two, and `--json` is the same choice as `--format json`; asking for both with different values is a usage error). Remote mode needs a same-version server.

- One result is emitted per reported finding: `category` becomes the `ruleId`, P0/P1 map to `error`, P2 to `warning` and P3 to `note`, and anchors become physical locations (the first is the primary entry, the rest `relatedLocations`).
- The finding's canonical identity is `partialFingerprints["pirFinding/v1"]`.
- Each invocation records whether the run completed (`executionSuccessful`) and, when it stopped early, a `warning` notification carrying `stoppedBecause`; audit invocations also carry the coverage summary.
- No findings yields valid empty `results`. Exit codes are unchanged, and the lanes that cannot express findings — `find --preview`, `audit --dry-run`, `audit coverage` — refuse `sarif`.

```bash
pir find --base origin/main --head HEAD --format sarif > pir.sarif
```

### What reaches a model

Change mode filters before an agent ever sees the diff. After the change set is built, each file passes four gates in order — binary, secret paths (never overridable), skip patterns (vendored dependencies, build output, lockfiles, minified files), and a single-file diff over 1,000,000 bytes — and an excluded file keeps its path, status and churn metadata but loses its diff body, so no reviewer session can page it.

- A diff that is merely oversized — over 200,000 bytes, too large for any one prompt — is not excluded: it is reviewed in parts, delivered to several slice sessions in round 1 and then to coverage passes, and `files[]` marks it `oversized`.
- Excluded files are reported, not hidden: `files[]` in the `find --json` envelope and in the run manifest carries `excluded` (always present) and `excludedReason` (only when filtered), additively — every pre-existing field keeps its name and value.
- Secrets are the one absolute gate: `.env`, `.ssh` material, SSH key families, `.netrc`/`.npmrc`/`.pypirc`/`.dockercfg` are never sent to a model. Their diff is withheld and change-mode `read_code`/`search_text` refuse the path on every revision, so the gate is not bypassed by reading the whole file (checked-in `.env.example`/`.sample`/`.template` stay reviewable).
- The SDK's builtin filesystem tools read the working tree rather than the pinned commit and are outside this gate; the reviewer prompt already treats them as non-evidence.

`pir find --preview` prints that selection before you pay for a run — per-file status/churn plus selected/excluded with the gate's reason, as text or `--json`. It calls the same change-set builder and the same pure filter the real run uses, creates no run row, opens no model session and writes nothing; run-shaping flags are rejected with a usage error instead of being ignored.

## Service: API, jobs and web workspace

`pir serve` exposes:

### Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | version, TLS state, and admission/queue status |
| `POST /v1/exec` | execute a non-bundled CLI invocation |
| `POST /v1/review` | execute a repo-context command from a git bundle |
| `POST /v1/memory/sync` | merge a local memory snapshot into the server |
| `POST /v1/webhook/gitea` | HMAC-signed Gitea PR webhook; see the Gitea integration section |
| `GET /v1/jobs` and `/v1/jobs/<id>` | inspect or retrieve asynchronous work |

### Review concurrency

`pir serve` admits reviews with bounded, process-local concurrency instead of one global serial queue (ADR 0024). `--review-concurrency N` (`PIR_REVIEW_CONCURRENCY`) sets the number of global executor slots, and `--project-review-concurrency N` (`PIR_PROJECT_REVIEW_CONCURRENCY`) caps admitted reviews for one project. Both default to `1`, which keeps the previous serial behavior.

- Precedence is flag > corresponding environment variable > default; an empty environment variable counts as unset. Values must be positive decimal safe integers, and an invalid value refuses to start.
- `pir serve --review-concurrency 4 --project-review-concurrency 2` allows four reviews in flight with at most two from the same project; a first rollout at `2/2` is a reasonable conservative step. Raising only the global cap does not enable same-project parallelism: raise both caps.
- A global slot covers repository preparation/materialization, review execution, and worktree cleanup; admitted maintenance work occupies one too, but waiting tasks do not.
- This is admission control, not a global model-session or request cap — each run's `--verify-concurrency` and `--angles` fan-out can multiply model requests, and provider rate limits still apply.
- Bundle `find`/`audit`, registered `--repo` `find`/`audit`, and different Gitea PRs can overlap within those caps. The full lifecycle of one Gitea PR stays mutually exclusive (status, review publication and per-PR state), repeated same-head webhooks keep the existing re-review/dedup behavior, and an old head replaced during model execution rechecks before publishing and stands down.
- Project memory maintenance (`bootstrap`, `refresh`, `feedback`, `remember`, `verify-fix`, `memory sync`) is exclusive with review of the same project. `repos add`/`remove`, direct-workspace work, and targets whose project is unknown stay globally exclusive. The proven read-only fast lane keeps its separate concurrency limit (16) outside this pool.

`GET /health` keeps its existing wire shape: `executor.pending` counts running plus waiting tasks and `oldestPendingMs` is the oldest admission age, with no new field. The scheduler is process-local: a restart loses queued and running work (durable run rows and checkpoints remain), separate `pir serve` processes do not coordinate, and this design does not add a persistent queue, restart resume, a global model limiter, or automatic PR cancellation.

### Asynchronous jobs and receipts

Remote audits sent from a checkout are asynchronous jobs by default — hours-to-days runs must not be bound to one client's wait: the CLI polls, prints progress, and relays the result; Ctrl-C detaches and `pir jobs fetch <id>` picks it up later. `PIR_REMOTE_ASYNC=1` applies job submission to other review commands. `pir jobs list`, `status`, `wait`, and `fetch` inspect them, and an 8-character id prefix is enough. The registry is in memory and retains the latest 100 settled jobs; runs and findings remain in SQLite.

In remote mode, `find`/`audit --detach` submits the job and returns immediately (#53): stdout carries the submission envelope with the full job id and follow-up commands, and the local receipt is the durable record — exit 0 means *accepted*, not *reviewed*. While waiting (`jobs wait` or the submit-time poll), a status line prints on state changes and about once a minute (#55): connection liveness, never review progress. Remote `findings list`/`show` is answered bundle-free and never waits behind an in-flight audit.

Bundles are packed in a throwaway temporary bare repository that reads the checkout's object store through git alternates (#46): the source repo's refs, index, config and objects are never written, so a read-only `.git` works. The exception is `find --uncommitted`, which records working-tree objects in the source repo before packing.

The remote response wait is `--remote-timeout <seconds>` (0 disables), then `PIR_REMOTE_TIMEOUT`, then config `server.timeoutSeconds`, then the 1800s default (#54). Async job polling (5s interval) has no overall deadline.

### Web workspace

`pir serve --web` (or `PIR_WEB_UI=1`) also serves a read-only web workspace at `/` — the "run explorer" of `--help`, an Ant Design X application built from `web/` into `dist/web`. It is protected by `PIR_WEB_UI_TOKEN`, independently of `PIR_SERVER_TOKEN`; without a viewer token it opens only on a loopback bind. The web tier is read-only: it can observe a run and build a command for it, never start one. See the [web guide](web/README.md) for development.

With the UI enabled, an unset `PIR_TRANSCRIPTS` defaults to `1`, so session transcripts and the run manifest are recorded; set it to `0` to disable recording. Compose supplies this variable, so set `PIR_TRANSCRIPTS=1` in `.env` to record timelines there. Live timelines cover runs executing in the serve process; historical transcripts also show prompts, tool traffic, and available thinking.

What the workspace shows:

- Run pages organize review work into Overview, Findings, Workflow, Coverage and Details tabs. Overview distinguishes execution from the observation connection and explains completeness and the recorded verdict; finding evidence opens in a desktop inspector or a modal drawer on narrower screens, with source-session links into Workflow; Change coverage counts diff hunks, Audit coverage reads work units and file states from the read-only ledger, and older runs display unavailable coverage explicitly.
- The Workflow view filters live and archived sessions in a session browser: a rail groups reviewer and verifier sessions by round and names each session what it was — a finder angle, a slice of a large change (`slice i/K`, `(retry)` on a retried slice), a coverage pass — while the canvas renders one session. It keeps session and finding links in the URL and shows runtime-to-project finding IDs. A refused terminal call renders as the failed row it is, and a run whose slice fan-out left slices unreviewed names them above the tabs. Connection health is separate from execution status, and selecting history pauses live scrolling until Jump to latest.
- Run list filters, search, and pagination stay in the URL so reloads and browser navigation restore the view. Signing in restores the full deep link, including its query and fragment. Failed page loads offer Retry; the run inspector becomes a keyboard-accessible drawer below 1280px and can be closed on desktop to expand the timeline.

A run that can be continued is offered a Resume… action: on the stop alert of an incomplete run — change or audit — whose checkpoint says it can be continued, and on an information alert of a complete run with diff left unread, where a ceiling refused its coverage pass. A run whose row still says running because its process died mid-round, with a heartbeat ten minutes old or more, reads as incomplete and is offered it too. The dialog (ADR 0029):

- starts from the limits that would get the run past what stopped it — rounds or tokens raised above what it used; an audit has no rounds
- previews `pir find --resume <run-id>` — `pir audit --resume` for an audit — as they change
- asks again for an explicit `--rule` or `--background` the run started with, because the checkpoint keeps them as hashes and a resume cannot inherit them (the repository's own rule file resolves again and needs no flag)
- copies the command for this checkout or for this server (`--server <origin>`). The server's copy is not offered for a draft that names a file on this machine (`--rule`, `--background-file`), which the CLI refuses to forward: the dialog says so and leaves the local command.

A page left open on such a run follows the resume to the run's end without a reload: its event stream asks the server to hold it for the segment that resumes the run there (`waitForResume=1`), across a dropped connection too. A stream answered `waiting` starts the page's cursor over, so the Workflow timeline shows the resumed segment's sessions, not the ones before it. A resume started elsewhere — in another checkout or on another server — never reaches the stream, so while it waits the page reads the run's record again every thirty seconds and keeps following the run. A run still executing elsewhere is not watched: a page opened on one is told that no stream is held, and when it reads that the run stopped it asks to wait and its stream is opened again.

### Recovering runs by URL

When a server accepts an async review, the client writes a receipt to `~/.pir/receipts/` naming the server, job, project and — once the job settles — the run id. `pir receipts list` / `pir receipts show <job-prefix>` print them with the follow-up commands; they survive disconnects and server restarts, unlike the in-memory job registry.

With the web tier enabled, a run URL (`<origin>/runs/<projectId>/<runId>`) is enough to inspect and export from any machine, no repository or git access required (`pir runs status` also accepts `--server <url> --project <id> --run <id>` instead of the URL):

```bash
pir runs status https://pir.example.com:8790/runs/<projectId>/<runId> --json
pir findings list --run https://pir.example.com:8790/runs/<projectId>/<runId> --all
pir findings show F-12 --run https://pir.example.com:8790/runs/<projectId>/<runId>
pir findings export --run https://pir.example.com:8790/runs/<projectId>/<runId> \
  --status confirmed --output findings.json
```

`findings export` walks every page and every finding's detail, retries transient failures, writes atomically (`.tmp` + rename), and keeps a `<output>.checkpoint.json` so an interrupted export resumes instead of restarting. A still-running run exports the current snapshot with `complete: false` and a `snapshotAt` timestamp; a finished run validates that the export count matches the server's total.

Web-tier credentials are separate from the execution token (#50): `--viewer-token` > `PIR_VIEWER_TOKEN` > `server.viewerToken` in the config, and neither kind ever substitutes for the other. Env/config viewer tokens are only sent to the server they were configured for; a run URL pointing elsewhere needs the explicit flag.

## Gitea integration

`pir serve` can watch Gitea pull requests for you: a repository webhook triggers an automatic review of the PR head — a plain-language walkthrough (`pir summarize`), verified findings as inline comments on the changed lines, an evolving status comment on the PR conversation, and a `pir/review` commit status that CI can read. The integration is opt-in and entirely server-side: the CLI never posts anything anywhere, and an unconfigured serve answers `503` on the webhook route. The design rationale is [ADR 0023](docs/adr/0023-gitea-pr-webhook-integration.md); the full configuration guide — Gitea-side `app.ini` settings, networking and TLS, environment variables, docker patterns, and a verification playbook — is in [docs/gitea-integration.md](docs/gitea-integration.md).

### Setup

1. Register the repository on the serve host — `pir repos add <clone-url>` (for example `pir repos add https://git.example.com/team/pir.git`). The PR head is fetched from `refs/pull/<n>/head` of that registered clone; a repo that is not registered gets a failure status on its first PR, with the `repos add` guidance in the comment.
2. Create a bot account on the Gitea instance and generate a personal access token with the scopes `read:user` (bot-account lookup), `read:repository`, `write:repository` (reviews and commit statuses) and `write:issue` (the status comment).
3. Write the integration config. Either `<pir config dir>/gitea.json` (default `~/.pir/gitea.json`, i.e. `$PIR_CONFIG_DIR/gitea.json` — it holds the bot token and the webhook secret, so keep it `chmod 600` and server-side), or the `PIR_GITEA_JSON` environment variable carrying the same JSON — docker and secret-manager friendly, no volume mount needed. A non-empty `PIR_GITEA_JSON` wins over the file:

   ```json
   {
     "url": "https://git.example.com",
     "token": "<bot PAT>",
     "webhookSecret": "<webhook secret>",
     "commentLanguage": "en",
     "statusOnFindings": "success",
     "defaults": { "baseBranches": ["main"], "wipPrefixes": ["WIP:", "[WIP]", "Draft:"], "skipLabels": ["skip-review"], "maxFindings": 10, "model": null },
     "repos": { "team/pir": { "baseBranches": ["main", "dev"] } }
   }
   ```

4. Start (or restart) `pir serve`. The config is loaded once at startup: a missing file and unset env keep the integration off; an invalid one refuses to start. A successful start logs `gitea integration enabled for <url>`.
5. In the Gitea repository settings, create a webhook: target URL `https://<serve-host>:<port>/v1/webhook/gitea`, method POST, content type `application/json`, secret = the `webhookSecret` from the config, triggering on the custom events "Pull Request" and "Pull Request Sync" (the sync event is how Gitea delivers pushes to an open PR branch).

### What a reviewed pull request looks like

pir first posts (and thereafter edits) one status comment carrying a hidden marker, `started` while the review runs, then `done` with a findings table or `failed` with the sanitized error. The `pir/review` commit status on the PR head goes `pending` → `success` (clean), the configured `statusOnFindings` state when verified findings exist, or `error` when the run failed.

Results are published as exactly one review per run (`event: COMMENT` — advisory, never REQUEST_CHANGES): the body carries context, the walkthrough and an overview table of all reportable findings; findings whose anchor falls on a changed line become inline comments on that line, everything else is listed in the table as "not on a changed line". A finding whose fingerprint was already posted on an earlier run of the same PR is counted but not reposted, and the previous pir review is deleted before the new one is posted — one current review, no duplicates.

### Trigger rules

Defaults apply unless a repo overrides them. Reviews start on `pull_request` opened/reopened, on `edited` only once a WIP prefix has been removed from the title (that edit is the "ready for review" signal), and on every `pull_request_sync` push. Draft PRs and titles starting with a `wipPrefixes` prefix (case-insensitive) are skipped — Gitea computes its own WIP marker from the server-side `WORK_IN_PROGRESS_PREFIXES` list, which may differ from yours, so align the two if you rely on both. PRs targeting a base branch outside `baseBranches` are skipped (an empty list watches every base branch), as are PRs carrying a `skipLabels` label and actions performed by the bot's own account.

### Configuration reference

See `src/gitea/config.ts` for the authoritative validation.

| Key | Default | Meaning |
| --- | --- | --- |
| `url` | required | Gitea instance base URL, `http(s)://…` (trailing slashes stripped; an `/api/v1` suffix is optional — API paths are derived from the instance root) |
| `token` | required | bot PAT, sent as `Authorization: token …` |
| `webhookSecret` | required | shared secret the webhooks are HMAC-SHA256-signed with |
| `commentLanguage` | `en` | language of the posted comments: `en` or `zh-CN` |
| `statusOnFindings` | `success` | commit-status state when findings exist: `success` (advisory) or `failure` (fails the SHA) |
| `defaults.baseBranches` | `["main"]` | PR base branches that get reviewed; `[]` = every base branch |
| `defaults.wipPrefixes` | `["WIP:", "[WIP]", "Draft:"]` | case-insensitive title prefixes marking a PR as work-in-progress |
| `defaults.skipLabels` | `["skip-review"]` | PR labels that opt a PR out of review |
| `defaults.maxFindings` | `10` | cap passed to the review run's `--max-findings` |
| `defaults.maxTokens` | `null` | whole-run token ceiling passed to the review run's `--max-tokens` (a positive integer); `find` has no default token ceiling, so webhook reviews run without one unless this is set |
| `defaults.model` | `null` | model override for the review and summarize sessions; `null` = pir's default model |
| `repos` | `{}` | per-repo overrides keyed by `owner/name` |

Per-repo overrides in `repos` replace only the keys they set; array and scalar values replace wholesale (never merge or concatenate), and an explicit `"model": null` inherits the default model. `maxTokens` inherits the same way, so a repo cannot opt out of a defaults-level ceiling — set the bound per repo instead of in `defaults` to leave the others unbounded. Unknown keys anywhere are rejected at startup rather than silently ignored.

### Registered repositories

`pir repos` manages the server-side clones that Gitea reviews read:

```bash
pir repos add https://git.example.com/team/pir.git [--name <name>]
pir repos list
pir repos remove <name> [--purge]
```

Registration clones the repository under `PIR_REPOS_ROOT` (default `~/.local/share/pir/repos`). `--repo <name>` — a registered name, project id or URL — makes `find`, `audit`, `memory`, `findings` and `verify-fix` run against a registered clone: the server fetches it (`--branch <ref>` selects a branch, `--no-fetch` skips the fetch) and reviews in a throwaway worktree, so no working checkout of yours is touched. `/v1/review` rejects `--repo` with HTTP 400 and points at `/v1/exec`, so a bundle request cannot re-target a registered repository; registered targets resolve and freeze their project identity before admission.

For a containerized service, run repository administration inside the service container with `docker compose exec pir …`, not from the host or a sidecar against the same volume: do not share `PIR_REPOS_ROOT` across PID namespaces.

Private repositories need the fetch to authenticate: either register with the token embedded in the URL (`pir repos add https://<user>:<token>@git.example.com/owner/repo.git`) or configure a git credential helper on the serve host. Treat the token like any other secret: keep it out of command history and logs.

Gitea reviews share serve's bounded admission: with the default concurrency of one they remain serial, and raising `--review-concurrency`/`--project-review-concurrency` lets different PRs overlap within those caps. One PR's whole orchestrate-and-publish lifecycle stays mutually exclusive, and a newer push supersedes an older run for the same PR; a run whose head is replaced during model execution rechecks before publishing and stands down.

The webhook answers `202 {accepted:true, jobId}` for accepted triggers (poll `GET /v1/jobs/<id>`; the job output is `{outcome:"reviewed"|"superseded"|"failed", detail}`), `200 {accepted:false, reason}` for every policy rejection so Gitea does not retry, `401` for a bad signature and `503` when the integration is not configured.

### Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| Webhook answers `401 invalid or missing webhook signature` | the webhook secret differs between the Gitea webhook and the config — retype it in one place |
| Status comment says the repository is not registered | `pir repos add <clone-url>` on the serve host; the registration must name the same repository the webhook payload carries |
| Webhook answers `503 gitea integration not configured` | no `gitea.json` and no `PIR_GITEA_JSON`, or serve was started before the config existed — write the config and restart |
| Review sits queued for a long time | admission slots are occupied (check `GET /health`'s `executor.pending`/`oldestPendingMs`); webhook reviews share the same bounded pool as bundle reviews, and only one runs per project until `--project-review-concurrency` is raised |
| pir reacts to actions performed by the bot itself | the startup `GET /user` lookup failed, so the bot-sender skip rule is off — check the serve log and restart; the login is cached once per serve process |
| An `edited` PR is never reviewed | `edited` triggers only when the WIP prefix is removed from the title; also align `wipPrefixes` with Gitea's server-side `WORK_IN_PROGRESS_PREFIXES` |
| A finding appears in the table instead of inline | its anchor is not inside a diff hunk's new-side span — demoted to the overview by design |

## Documentation

- [Chinese README](docs/README.zh-CN.md)
- [Agent execution reference](docs/for-llm.md) — the JSON protocol, the remote job flow and the operational settings, written for agents
- [Architecture](docs/design.md) and [review loop](docs/review-loop.md)
- [Architecture decision records](docs/adr/README.md)
- [Domain glossary](CONTEXT.md)
- [Gitea integration guide](docs/gitea-integration.md)
- [Web workspace guide](web/README.md)
- [Pi skill](skills/pir/SKILL.md)
- [Changelog](CHANGELOG.md)

## Development

```bash
npm install
npm run build
npm run typecheck
npm test
npm run test:web:e2e   # browser suite; mocks the API, needs `npx playwright install chromium` once
```

Model evaluation is under `tests/eval/` and requires provider access.

## License

[MIT](LICENSE) © 2026 Xin Gao
