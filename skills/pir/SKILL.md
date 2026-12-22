---
name: pir
description: "Code review with the pir CLI: a reviewer→verifier agent loop with repository memory (SQLite) that reports only verified findings. Trigger when the user asks to review code / a diff / recent changes, find bugs introduced by a change (评审代码, 代码审查, 检查改动), gate a branch on findings, or mentions pir. Covers install (npx from GitHub), local vs remote mode, first-run config, the JSON protocol, feedback/memory commands, and troubleshooting."
metadata:
  version: "0.4.0"
---

# pir — verified code review from the CLI

`pir` reviews a git change range and reports **verified, structured findings**
(not raw LLM opinions): a read-only reviewer session proposes candidates, then
an isolated verifier session re-checks each one before it is reported. A
five-layer **repository memory** (SQLite) remembers user decisions
("intentional", "wont-fix") and stops re-reporting suppressed issues — while a
verifier re-validates those decisions against current code and reopens them
when reality changes.

## When to use

- "Review my code / this diff / my changes", "what's wrong with this commit"
- "跑一下代码评审 / 审查一下这次改动 / 检查 bug"
- Pre-merge gating: exit code `1` when findings ≥ `--fail-on P1`
- Teaching the reviewer: "this warning is intentional" → `pir feedback`
- Checking past findings: `pir findings list`
- Picking up a review or an audit that stopped before it finished (`--resume`)

Do **not** use for style-only linting or auto-fixing — pir does neither by
design. The CLI itself never posts PR comments; posting Gitea review comments
is an opt-in `pir serve`-side webhook integration (server-side
`gitea.json` / `PIR_GITEA_JSON`), not something a client invocation does.

## Prerequisites

```bash
pir version
```

- Works → continue.
- Not installed → install from GitHub (no npm publish needed):

```bash
# one-off (no install):
npx -y github:beiyanpiki/pir version
# persistent:
npm i -g github:beiyanpiki/pir
```

Requires Node ≥ 22.19.0 and git. Reviews need model credentials: pi auth at
`~/.pi/agent/auth.json` (`{"<provider>": {"type":"api_key","key":"…"}}`) or a
remote server that already has them. Check what is available:

```bash
pir models            # authenticated models
pir models --all      # full catalog
```

## Modes & configuration

First interactive run starts a setup wizard (local vs remote, server
URL/token, default model). Config lives in `~/.pir/config.json` (chmod 600).
Inspect and change it:

```bash
pir config show                       # effective config (token masked)
pir config set mode remote            # or: local
pir config set server.url https://pir.svc:8790
pir config set server.token <t>
pir config set server.insecure true   # self-signed cert
pir config wizard                     # re-run the setup wizard
```

- **local** (default): runs in the current repo, uses this machine's pi credentials.
- **remote**: every command forwards to a `pir serve` instance; repo commands
  (`find`, `audit`, `memory`, `findings`, `feedback`, `remember`,
  `verify-fix`) ship the local state as a git bundle, so **unpushed commits
  and uncommitted changes review fine without pushing or sharing
  credentials** — and memory commands reach the project's server-side db.

One-off overrides: `--server <url> [--token T] [--insecure]` forces remote,
`--local` forces local. `serve`/`config`/`skill`/`plugins`/`version` always run
locally (`plugins list` inspects the local checkout).

## Output contract (build on this, don't screen-scrape)

- stdout: pure JSON with `--json` — `{"schemaVersion":1,"command":"find","data":…}`
- stderr: progress lines (relay or ignore)
- exit codes: `0` ok · `1` findings ≥ `--fail-on` · `2` usage error · `3` runtime error

## Core workflow

```bash
# 1. Review a change range
pir find --json                          # HEAD^..HEAD
pir find --uncommitted --json            # working tree, untracked included
pir find --base origin/main --json       # branch diff
pir find --json --fail-on P1             # gate: exit 1 on P0/P1 findings
pir audit --json                        # full-repo audit of the committed HEAD snapshot
pir audit --path src/auth --json         # audit one subtree (repeatable)

# 2. Present findings from data.findings[]:
#    displayId (F-12), severity P0–P3, status confirmed|uncertain,
#    claim, trigger, anchors[], verifierRationale, memoryMatches[]
#    status expected|accepted_risk|wont_fix = suppressed by a user decision

# 3. Let the user decide on false positives — then teach, don't argue:
pir feedback F-12 expected --note "retry_count intentionally counts attempts"
pir feedback F-13 wont-fix
pir feedback F-14 priority P1
pir verify-fix F-13                      # confirm a fix removed the trigger

# 4. Re-run: suppressed issues stay gone; memory is evidence, re-validated.
```

**Audits are long — hours to days** (~5–10 min per 5-file work unit; a whole
repo is that × units). Budget accordingly (`--path` to scope down,
`--max-tokens` to bound) and never treat a quiet audit as dead: findings
commit incrementally and 20–90 min gaps between them are normal. In remote
mode audits are submitted as **async jobs**: the CLI polls and streams
progress until the result arrives; Ctrl-C detaches safely and the output
stays fetchable —

```bash
pir jobs list                    # what the server ran/is running
pir jobs status <id>             # state + recent progress
pir jobs fetch <id>              # relay a finished job's output
pir jobs wait <id>               # follow a running job
pir findings list                # mid-audit status check (never queues behind the audit)
```

Optional memory bootstrap for long-lived projects (summarizes modules into
repository memory; costs model tokens):

```bash
pir memory status
pir memory bootstrap          # one-time; --max-batches to cap
pir memory refresh            # after large refactors
```

## Command reference

| Command | Purpose |
|---|---|
| `pir find [--base B --head H --uncommitted --model M --fail-on SEV --max-findings N] [--resume <id\|latest> [--resume-force]]` | review a range; `--model provider/model` overrides the default. `--max-findings` (default 10) caps reported findings — a ceiling, not a target. `--resume` continues a run that stopped incomplete |
| `pir audit [--path P] [--resume <id\|latest> [--resume-force]]` | full-repo audit of the committed HEAD snapshot; `--resume` continues one that stopped |
| `pir findings [list [--status s]]` / `pir findings show F-12` | stored findings |
| `pir feedback <id> <decision> [--note …]` | decisions: `expected` `accepted-risk` `wont-fix` `false-positive` (+ `priority P0-P3`) |
| `pir verify-fix <id>` | verifier checks a reported fix |
| `pir memory status\|bootstrap\|refresh` | repository memory |
| `pir remember project\|feature\|symbol <target> invariant\|note\|risk --text "…"` | store code knowledge |
| `pir jobs list\|status\|wait\|fetch <id>` | inspect / pick up async review jobs on a remote server |
| `pir models [search] [--all] [--ids] [--provider p]` | model catalog |
| `pir plugins list` | built-in language packs + what this repo activates (`find --plugins <names\|none\|auto>` overrides) |
| `pir config show\|wizard\|set\|reset` | client config (`~/.pir/config.json`) |
| `pir skill install [--dir D]` | install this skill (default `~/.agents/skills`) |
| `pir serve` | run the HTTPS service side (see docs/for-llm.md) |

Reviews run LLM sessions and consume tokens of the configured model. `find` has no default token ceiling — rounds and `--max-findings` are what bound a run — so pass `--max-tokens N` when a run must stay inside a token budget, and don't loop `find` unattended. `--max-rounds` bounds discovery and verification rounds only: coverage passes that deliver still-unread diff hunks are scheduled separately, until the diff is covered or a budget stops them. A large change — over 48,000 diff characters, or over 24 files with at least 12,000 — is reviewed in slices instead: round 1 runs one reviewer session per slice, at most 4 at a time, each with its files' diff in its prompt, and a slice whose session fails twice leaves the run `incomplete` naming it rather than failing the review — only a round in which every slice fails fails it; `--slices off` restores one general session. Every slice records candidates for its own files, so a large change can reach `--max-findings` with candidates left pending (`incomplete`): raise it, or pass `--max-findings unlimited`, when every candidate must be verified.

A `find` that stops **incomplete** — `--max-rounds` or `--max-tokens` reached, `--max-findings` reached with candidates still queued or discovery still open — is **not a clean review**: candidates stayed unverified and diff may be unread. (A capped run whose queue had already drained, whose reviewer had signaled completion and whose diff is read ends complete; nothing is left to continue.) Do not report an incomplete one as a review, and do not start a new run, which spends the rounds again: continue it with the `resume:` command the result prints (`pir find --resume <run-id> --max-rounds N`, or `--resume latest`; ADR 0029) — in `--json` output that command is `data.resume`, `null` when nothing is left to continue, and `data.run.resumed` marks a result that continues an earlier segment. An incomplete result that prints no command has nothing a resume picks up — a verifier error or a failed slice, with the reviewer done and the diff read — and is reported as it is. Limits are cumulative for a resumed run — raise the one that stopped it. The run's range, models and limits are inherited. Its thinking level and language packs are resolved again from this shell and the checkout at head: a resume is refused when either differs from the run's. An explicit `--rule` or `--background` the run started with is kept only as a hash, so pass the same one again — the printed command already does; the repository's own rule files resolve again by themselves. A complete run whose ceiling refused the coverage pass for diff no session read prints the command too: its review stands, and the command continues it to read the rest. A refusal (exit 2) names its reason: a differing input, a limit still spent, a run with nothing left to continue, or a heartbeat under ten minutes old (`--resume-force` only when that process is known to be gone). An `audit` that stops is continued the same way, with the command its result prints — `pir audit --resume <run-id>` with the limit that stopped it raised, its tokens or `--max-findings` (ADR 0029 Part II): units already reviewed are not run again, and its limits are cumulative. Remote: the same command, forwarded as sent — the server must run a pir that knows `--resume`, and a run submitted with a one-off `--server` takes the flag again, since the printed command carries no routing.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `no config at ~/.pir/config.json` hint on stderr | informational only; `pir config wizard` to set up |
| `401` / "server rejected" | `pir config set server.token <t>` |
| TLS handshake error | `pir config set server.insecure true` (self-signed) |
| `could not resolve model: …` | `pir models --all` for exact ids; pass `<provider>/<model>` |
| `reviewer session failed` | provider credentials broken — check `~/.pi/agent/auth.json` |
| `codegraph` warnings | harmless; file-level review without the structural index |
| remote command times out (`UND_ERR_HEADERS_TIMEOUT`) | audits are async by default; for other long commands raise `PIR_REMOTE_TIMEOUT` (seconds, `0` = unlimited) or set `PIR_REMOTE_ASYNC=1` |
| `stopped: max rounds reached (N)` / `review incomplete` | not a clean review: continue it with the printed `resume:` command (`pir find --resume <run-id>` with the limits it names raised) instead of rerunning from scratch; one that prints none has nothing a resume picks up — report it as incomplete |
| `--resume` refused (exit 2) | the message names it: a differing input (pass the run's own `--model`/`--background`/`--rule`, or resolve the thinking level and language packs the run started with), a limit still spent (raise it above what the run already used), nothing left to continue, or a heartbeat under 10 min old — `--resume-force` only if that process is gone |
| "where is my audit output?" | `pir jobs list` → `pir jobs fetch <id>` (a serve restart loses pending job ids; findings persist in the project db) |

Deep references: `docs/for-llm.md` (deployment + JSON contract),
repo `README.md` (architecture).
