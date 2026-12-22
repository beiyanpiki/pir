# Changelog

## Unreleased

## v0.12.0 - 2026-12-22

### Highlights

- An interrupted review is continued, not started over (PR #198, PR #197; ADR 0029 Part I): a `pir find` that stopped on `--max-rounds`, `--max-tokens` or `--max-findings`, or whose process died, continues under its own run id — `pir find --resume <run-id> --max-rounds 18`, or `--resume latest` for the project's most recent run that can be continued now. The run keeps its id, its range, its models and its limits; the rounds and tokens already spent count against the ceilings, which are cumulative for a resumed run — raise the limit that stopped it, every other limit is inherited, and the wall clock restarts. Pending candidates are verified where they stood and never discovered again, a verified finding is never rewritten (a decision or a priority recorded with `pir feedback` between the two segments stands), and a run that failed inside a round is resumed at that round and runs it again. Every result with something left prints the command that continues it — a `resume:` line, and in JSON `resume` beside `run.resumed` and `run.limits` — and a resume that would stop at once is refused before any session, naming every flag to raise. One process per run: a `running` row whose heartbeat is under ten minutes old is left alone, and the reopen compares the checkpoint the resume read, so two resumes cannot both take a run. In the incident that prompted this work a 12-round `find` had spent 85M tokens when it hit its round limit, and the only way forward was a new run from round 1.
- A run checkpoint is kept at every round boundary (PR #197): migration v9 adds `run_checkpoints`, one JSON row per run carrying what the next round needs and nothing else persisted — the reviewer's carry-over, the coverage ledger, the candidate lists in full, the tokens spent, the inputs and limits the run started under. It is written before the first session, so a process killed in its first round is continued from round 0; at every round boundary, resumable with no stop reason; and at every terminal path in the same transaction as the finding rows and the run's final status, so a crash can leave neither rows without the checkpoint that names them nor a checkpoint without its rows. The heartbeat that tells a live run from a dead process's `running` row now also beats from session events, at most once a minute, so one long session keeps it alive. The non-resume path writes one more row and beats its heartbeat more often, and is otherwise what it was.
- An audit is continued the same way (PR #200; ADR 0029 Part II): `pir audit --resume <run-id>` continues a stopped or interrupted audit under its own run id from its rows and its checkpoint — the rows are the state, the checkpoint the carry-over. Units already reviewed are not run again; a unit interrupted mid-run, or failed with attempts left under the cap, is scheduled; one interrupted on its last attempt is not, and stands as failed; a blocked unit stays blocked. Pending candidates are verified against their own rows, never discovered again. A `--head`, `--path` or `--skip` given must name the run's own — a scope spelled another way is the same scope — a rebuilt snapshot whose tree or scope differs is refused before any session, and `--max-rounds` stays refused. An audit writes its first checkpoint before its first unit, so a process killed inside it is continued from there.
- The web workspace says whether a stopped run can be continued and builds the command (PR #199): the Run detail page offers a Resume… action on the stop alert of an incomplete run — change or audit — and on the information alert of a complete run with diff left unread; a run whose process died mid-round reads as incomplete and is offered it too. The dialog starts from the limits that would get the run past what stopped it, previews `pir find --resume <run-id>` — `pir audit --resume` for an audit, which has no rounds to raise — as they change, asks again for an explicit `--rule` or `--background` the run started with (the checkpoint keeps them as hashes, so a resume cannot inherit them; the repository's own rule file resolves again and needs no flag), and copies it for this checkout or for this server (`--server <origin>`). A page left open on the run watches for the resume and follows it to the run's end without a reload — across a dropped connection, and for a resume started in another process, whose events never reach the page's stream: the page reads the run's record every thirty seconds while it waits, and says when the run executes elsewhere. The web tier stays read-only: `waitForResume=1` is a query parameter on `GET /api/events`, and nothing writes or starts.
- The resume stack's first P3 sweep (PR #201): the checkpoint guards check what the resume path reads — a damaged checkpoint is refused with exit 2 before any session, where a mistyped hash or a missing limit reached a raw TypeError; language packs are compared as a set, so `--plugins a,b` reordered is not refused; `--resume` with `--angles`/`--slices` is refused for the reason that holds (a resume keeps the options the run started with); a bare `--resume-force` with `--uncommitted` is refused before any snapshot is taken; a review completed at its findings cap on a row still `running` is written down by its resume; a page watching a stopped run keeps following it while another process continues it, and a run finished elsewhere stays finished; and a background with line breaks keeps the printed resume command on one line (`$'…'`, which bash and zsh read back). ADR 0029, ADR 0016's status note, the READMEs, `docs/design.md` and `docs/review-loop.md` now say what a resume inherits — the range, the models and the limits are; the thinking level and the language packs are resolved again from the resuming shell and refused when they differ.
- The `pir` skill (PR #202): says what a resume inherits, where the command is in JSON (`data.resume`, `null` when nothing is left to continue, and `data.run.resumed`), how a remote resume is routed (the printed command carries no `--server`, and a server that predates the flag cannot serve it), and that a stopped audit's command raises `--max-findings` too; the skill's version moves from 0.3.1 to 0.4.0.

### Upgrade notes

Migration v9 adds `run_checkpoints`, one row per run, as large as the run's candidate list. It is applied where a database is opened for writing — the CLI, the first time it opens the project's database — and never by the web tier: `pir serve` reading an archive whose database predates the table reports `resume: null` for its runs, and every run page still loads. Checkpoints are execution artifacts like `review_runs`: local state, never part of memory sync, and memory exchange between 0.11.0 and 0.12.0 is unaffected. Every run now writes one more row per round boundary, and its heartbeat (`review_runs.updated_at`) beats from session events at most once a minute; exit codes and the order in which rows are written are what they were.

A resume reads its limits from flags only: `PIR_VERIFIER_MODEL`, `PIR_VERIFY_CONCURRENCY` and `PIR_MIN_CONFIDENCE` in the resuming shell are not read. A run that started on the provider's default model is refused from a shell whose `PIR_MODEL` or pi default names one — unset it there to continue. A run started with `--rule` or `--background` keeps both only as a hash in the checkpoint, so pass the same again; the printed command repeats it, quoted for a shell. `--resume` is refused with `--uncommitted` (before any snapshot is taken, on the forwarding lane as well), `--angles`, `--slices` and `--preview`; `audit --resume` refuses `--max-rounds`. A `running` row whose heartbeat is under ten minutes old is left alone — `--resume-force` is for a process known to be gone, and skips that test and nothing else.

A run from before the checkpoint mechanism (0.11.0 and earlier) cannot be resumed; its finding rows and `run.json` remain readable, and `--resume` says why. A resume is refused with exit 2, before any session, when an input differs (naming every differing field and both values) or when nothing would be done; the one stop that is no refusal is a review whose process died after its last round boundary, which the resume writes down without running a session. A different pir build is reported in a progress line, never refused — the rounds of a resumed segment run on the current build's prompts. JSON gains three additive fields (`run.resumed`, `run.limits`, `resume`) and the text report a `resume:` line for a result with something to continue; a corrupt checkpoint exits 2 instead of 1. Remotely the flag is forwarded as sent: the server continues the run from its own project memory, which must hold the run, and needs the same pir version to read the checkpoint. The run detail gains `resume` and the events stream `waitForResume=1`, both additive.

A page opened on a run that can be continued asks the events stream to wait, and a run continued in another checkout or on another server is followed through the run's record, not through the events stream. The dialog offers the `--server` command only for a draft that names no file on the operator's machine (`--rule`, `--background-file`), which the CLI will not forward. A locally installed copy of the `pir` skill is a `pir skill install` away from this release's text (0.3.1 to 0.4.0).

迁移 v9 新增 `run_checkpoints` 表（每次运行一行，大小与该运行的候选列表相当），在数据库以可写方式打开时应用——即 CLI 首次打开项目数据库时——web 层从不迁移：`pir serve` 读取早于该表的归档时，运行的 `resume` 字段为 `null`，页面照常加载。checkpoint 是与 `review_runs` 同类的执行产物：本地状态，永不参与 memory sync，0.11.0 与 0.12.0 之间的 memory 交换不受影响。非续跑路径每个轮次边界多写一行，心跳（`review_runs.updated_at`）现在也从会话事件触发、至多每分钟一次；退出码不变。

续跑只从 flag 读取上限：续跑所在 shell 里的 `PIR_VERIFIER_MODEL`、`PIR_VERIFY_CONCURRENCY`、`PIR_MIN_CONFIDENCE` 不读取；以 provider 默认模型开始的运行，在 `PIR_MODEL` 或 pi 默认模型指定了别的模型的 shell 里续跑会被拒绝——在那里取消设置即可继续。运行开始时传的 `--rule`/`--background` 在 checkpoint 里只保留哈希，续跑时要重新传同样的值（打印的命令会原样带上）。`--resume` 与 `--uncommitted`（在拍快照之前即拒绝，转发链路同样如此）、`--angles`、`--slices`、`--preview` 互斥；`audit --resume` 仍拒绝 `--max-rounds`。心跳不足十分钟的 `running` 运行不会被接手——仅当确认其进程已经不在时才用 `--resume-force`，它不跳过任何别的检查。

checkpoint 机制出现之前的运行（0.11.0 及更早）无法续跑，`--resume` 会说明原因。输入不同或无事可做的续跑在开启任何会话之前即以退出码 2 拒绝；唯一不算拒绝的停下，是最后一轮之后、运行尚未落库时进程死掉的运行——续跑不开启任何会话，直接把它写完。pir 构建不同只在进度行里提示，不会拒绝——续跑段的轮次运行在当前构建的提示词上。JSON 新增 `run.resumed`、`run.limits`、`resume` 三个字段，文本报告为还有工作可做的结果多打印一行 `resume:`；损坏的 checkpoint 以退出码 2 拒绝而非 1。远程模式下 flag 原样转发：server 从它自己的项目记忆续跑，且需要同版本的 pir。本地安装的 `pir` skill 用 `pir skill install` 更新（0.3.1 → 0.4.0）。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.11.0...v0.12.0

## v0.11.0 - 2026-12-18

### Highlights

- An oversized diff is reviewed in parts instead of being excluded (PR #194, ADR 0004 Part I amended): a selected file whose diff exceeds 200,000 bytes no longer drops out of `pir find` behind a snapshot audit — it is marked `oversized`, and the slice fan-out delivers its diff in contiguous parts to several round-1 sessions, each owning the lines it carries, until the sixteen-slice budget is spent; what no slice takes goes to the coverage passes. A part whose sessions all fail is delivered again, exactly its lines, and such a diff is covered by delivery alone — every line must have reached a session that completed. On a scratch change adding a 10,357-line file (~600 KB of diff) with a planted crash, the fan-out covered every hunk in round 1 with no coverage pass and found the crash at line 10,353 — the crash sat in territory the old cap would have excluded outright. `find --preview` now shows `oversized` per file with a count, and its JSON policy carries `oversizedDiffBytes`. Only audit's own cap (1,000,000 bytes, `MAX_AUDIT_FILE_BYTES`) still excludes, for audit's reason. Five dogfood findings found by this change's own self-review (F-258 through F-262) are fixed in the same PR.
- A continued hunk's read check asks for the lines the pass delivers (PR #193, ADR 0025 dated note): a session that received part of a hunk too large for one delivery was asked, before `finish_round` was accepted, to read the hunk's whole new-side interval — for a large new file, the file entire in every session that received a piece of it. A part now carries the interval from its first to its last added line, so a session is refused for what it received and nothing more. This is the rule that makes reviewing an oversized diff in parallel parts possible at all.
- The Pi extension records sub-session usage in the host session (PR #192): after `/review-find`, `/review-audit`, `/review-memory bootstrap` and `/review-memory refresh` settle, the run's measured usage is appended to the host pi session as one record (`kind` `pir-review` / `pir-memory`) via `pi.appendUsage()` (pi ≥ 1.8.0), so the footer's cost and the session stats include the review's spend. The append is best-effort by contract: hosts without the API are skipped silently, a throwing host never fails the review that produced the usage, and a run without measurements appends nothing. The memory lane previously discarded its sessions' usage on dispose; `bootstrap`/`refresh` now report the sum through the new optional `usage` field.
- pi-coding-agent upgraded from 1.6.0 to 1.10.0 (PR #191): refreshed model catalog (GPT-6.2 Astra/Sol, GPT-6.3 Astra, Claude Fable 5.2, Qwen Token Plan gateway moves), much wider automatic-retry coverage for transient provider errors (socket errors, gateway 5xx, Anthropic streaming `api_error`, Google `MALFORMED_RESPONSE`, Bedrock throttling), correct context-overflow detection on OpenCode Go/LiteLLM, and transitive security bumps (undici, cross-spawn, minimatch). Since SDK 1.9.1 the prompt assembly appends `<model>` and `<cwd>` sections even under a custom prompt with no opt-out, so every reviewer/verifier session now carries them — pinned by an offline real-SDK test so the next SDK addition fails in CI instead of silently reaching reviews.

### Upgrade notes

The 200,000-byte single-file diff cap is now a mark, not an exclusion. Changes that previously stood excluded from `find` (a snapshot audit standing in for them, the user asked how to close the gap) are now reviewed in full — expect more reviewer sessions and more tokens on changes that contain such files, and no more gap-closing prompts for them. Only a single-file diff over 1,000,000 bytes is still excluded, under the same `oversized-diff` gate. JSON consumers take note: `files[].oversized` and `filter.oversizedDiffBytes` are new, and `maxDiffBytes` now reports 1,000,000 (the audit cap) instead of 200,000 — anything that parsed `maxDiffBytes` as the exclusion boundary should read `filter.oversizedDiffBytes` instead. There is no flag that turns the part split off; `--slices off` restores the single general session, whose coverage passes then deliver such a diff serially.

Extension usage recording needs pi ≥ 1.8.0 on the host; older hosts are skipped silently and need no action. Reviewer/verifier sessions now carry the SDK-appended `<model>`/`<cwd>` prompt sections (SDK ≥ 1.9.1 behavior, no opt-out); no pir configuration changes, but anyone diffing session transcripts will see the two extra sections.

20 万字节的单文件 diff 上限从「排除」变为「标记」：此前被 `find` 排除、由快照审计代审的大文件 diff 现在会被完整评审——包含此类文件的变更会有更多评审会话与更多 token 消耗，也不再弹出「如何补齐缺口」的询问；仅超过 1,000,000 字节的单文件 diff 仍以同样的 `oversized-diff` 门被排除。JSON 消费方注意：新增 `files[].oversized` 与 `filter.oversizedDiffBytes`，`maxDiffBytes` 现在报 1,000,000（审计上限）而非 200,000——把它当排除边界解析的代码应改读 `filter.oversizedDiffBytes`。分片拆分没有开关；`--slices off` 恢复单会话评审，其 coverage pass 会串行送达此类 diff。

扩展的使用量记录要求宿主 pi ≥ 1.8.0，更旧的宿主静默跳过、无需动作。评审/验证会话现在带 SDK 追加的 `<model>`/`<cwd>` 提示段（SDK ≥ 1.9.1 行为，无开关）；pir 配置无变化，但对比会话转录的人会看到这两段。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.10.1...v0.11.0

## v0.10.1 - 2026-12-08

### Highlights

- The web workspace now presents the engine's subagent review sessions as they are (PR #189). A refused terminal call — `finish_round`'s read guard on a coverage pass or a slice, the verifier's evidence gate — renders as the failed row it is, naming what did not happen ("Round not finished", "Candidate not recorded", "Verdict not submitted") instead of a green "Round finished". Coverage pass sessions are labelled in the session rail and the canvas. A slice fan-out that left slices unreviewed is named above the tabs, one line per slice, with the rounds table marking the fan-out. `info`-phase narration — session retry lines, fan-out and coverage-pass announcements — no longer replaces the run page's stage headline. A `find_*` row's hint names the looked-up symbol before the optional file narrow.

### Upgrade notes

The only interface change is on the live observation surface: the `session-start` run event now carries `coveragePass: true` for a coverage pass's session, mirroring the slice fields ADR 0027 introduced. The run manifest and the persisted session refs are unchanged, and no deployment step is required.

本次发布集中在只读网页端：被拒绝的终止调用（如 coverage pass / slice 的 `finish_round` 读取守卫、verifier 的证据门）按失败显示并点名未完成事项；coverage pass 会话在会话栏与画布中标出；分片审查中未完成的 slice 在页面上方逐条列出；会话重试等 `info` 进度行不再顶掉阶段标题。唯一接口变化是 live `session-start` 事件为 coverage pass 会话新增 `coveragePass: true` 字段（与 ADR 0027 的 slice 字段同一做法）；run manifest 与落盘 session ref 不变，无需任何部署步骤。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.10.0...v0.10.1

## v0.10.0 - 2026-12-08

### Highlights

- Large changes now fan review round 1 out over deterministic slices of the diff (PR #186; ADR 0027): one reviewer session per slice, each slice's diff delivered inline in its prompt, up to 16 slices with 4 sessions at a time. On by default; `--slices off` restores the single-session review. On two historical PRs (34 and 66 files) the fan-out reached full hunk coverage in round 1 — the single-session review needed 3–4 follow-up passes — and confirmed roughly twice as many real defects, at 1.5–2× the tokens.
- Coverage passes (PR #184, #180; ADR 0025): when discovery ends with diff hunks no session read, the supervisor delivers them inline in fresh reviewer sessions until every hunk of the change is covered — continuing a hunk larger than one pass at line granularity. `get_change` listings that inline a hunk's whole body count as covered reads. Coverage reported to merge gates is now complete by construction, not by the reviewer's diligence.
- Reviewers receive a structural map of the change (PR #185, #182; ADR 0026): which definitions each changed file touches and who calls them at which line, read from the CodeGraph index, plus file-narrowed symbol queries and call-site lines.
- Transient provider errors are retried (PR #187; ADR 0028): rate limits, overloads and 5xx back off up to five times per model call (10/20/40/60/60 s, ≤190 s per call); quota and billing limits still fail fast. Every retry prints one bounded progress line.
- `find` has no default token ceiling (PR #183; ADR 0006 amendment): runs are bounded by rounds, the findings cap and explicit budgets only. `defaults.maxTokens` in `gitea.json` bounds webhook reviews on demand.
- Refactor: the parallel fan-out mechanics (worker pool, budget charge, evidence replay, id maps, failure merge) moved into one runner shared by the angle and slice fan-outs (PR #181).

### Upgrade notes

Set `PIR_CODEGRAPH=1` on review servers. The structural map and coupling-aware slicing read the CodeGraph index; without it, reviews run unchanged and slices follow path order only. The Docker image bundles CodeGraph 1.6.4; a review worktree needs an index at the repository root (`codegraph index <path>`) for either feature to engage.

一次分片审查最多 4 个审查会话并行，多个审查并行时按「同时审查数 × 4」为模型账户预留并发额度（验证会话另计，见 `--verify-concurrency`）。限流由同一账户共享：实测 4 并发安全，7 并发起出现零星 429，8 并发大面积失败——瞬时限流现在会自动退避重试恢复，但吞吐会下降。403/配额与余额类错误仍然立即失败，不重试。

`find` 不再有默认 token 上限：长审查不再被隐式截断。需要给 webhook 审查设上限时，在 `gitea.json` 配 `defaults.maxTokens`（可按仓库覆盖）；CLI 的显式 `--max-tokens` 仍然生效。配额/余额不足依旧快速失败，不受重试影响。

分片会话与 coverage pass 不计入 `--max-rounds`：大改动的审查会话更多（本轮实测 11–14 个）、token 约为单会话的 1.5–2 倍（九成以上为缓存读取）。审查阶段通常更短，但验证默认串行、在发现多时会成为耗时大头——需要压缩总时长就调高 `--verify-concurrency`（默认 1）。

默认 `--max-findings 10` 不变，但分片审查更容易在上限处停止并留下未验证候选，运行随之标记 `incomplete`；依赖 `incomplete` 或要求验证全部发现的门禁应调高该值或传 `unlimited`（webhook 侧为 `defaults.maxFindings`）。个别分片首次失败后会用新会话重试一次，仍失败则记录为分片失败而不使整个审查失败：其未覆盖部分仍由 coverage pass 送达，`sliceFailures`（含 `unreadHunks`）出现在结果与 manifest 中；只有全部分片失败才使审查失败。重试等待计入真实时间，运行可能超出显式 wall-clock 预算约一个重试周期（单次模型调用最多约 190 秒，分片重试叠加后最多约 380 秒）。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.9.0...v0.10.0

## v0.9.0 - 2026-11-26

### Highlights

- Added bounded parallel server review admission for API and Gitea requests, with global and per-project concurrency controls (PR #175, #178; ADR 0024). Repository preparation, execution, and cleanup share the admission slot; maintenance work remains exclusive at the appropriate scope.
- Isolated concurrent reviews in fresh worktrees pinned to immutable commits, and serialized shared repository mutations with owner-aware cross-process resource locks (PR #177). Purge and bundle-cache recovery refuse to remove repositories with active worktrees.
- Made finding display-ID allocation and insertion atomic to prevent collisions between concurrent writers (PR #176).

### Upgrade notes

Both `--review-concurrency` (`PIR_REVIEW_CONCURRENCY`) and `--project-review-concurrency` (`PIR_PROJECT_REVIEW_CONCURRENCY`) default to `1`, preserving serial execution. Raise both for same-project parallelism; `2/2` is the recommended first rollout. These limits control admitted runs, not model requests: verifier concurrency and review angles can multiply provider traffic and cost.

Admission is process-local and queued work is not durable. Do not share state, repository, or config volumes between multiple serve instances. An orphaned repository `.break` mutex is never reclaimed automatically; stop the related processes and confirm none are running before removing the named file manually.

两个并发上限默认均为 `1`，保持原有串行行为；同项目并行需同时调高，首次灰度建议从 `2/2` 开始。它们限制准入运行数而非模型请求数，请留意验证并发和评审角度带来的流量与费用放大。准入队列仅存在于进程内，不支持重启恢复；多个 serve 实例不得共享状态、仓库或配置卷。遗留的 `.break` 互斥文件不会自动回收，需停止相关进程并确认无进程运行后，才可手动删除报错中指明的文件。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.8.0...v0.9.0

## v0.8.0 - 2026-11-24

### Highlights

- Added `--model-timeout <seconds>` to set a model request timeout per task, including reviewer and verifier requests. It is not a whole-run deadline (PR #173).
- Updated the Pi coding-agent SDK (1.4.0 to 1.6.0), TypeBox, and Undici. The minimum supported Node.js version is now 22.19.0 (PR #170).
- Updated the web UI's DOMPurify dependency to 3.5.0 to address security advisories (PR #172).
- The Docker image now bundles CodeGraph 1.6.4 (PR #169).

### Upgrade notes

The Docker image now bundles CodeGraph 1.6.4. Older indexes remain readable, but obtaining the updated extraction engine's parsing improvements requires a manual full rebuild: run `codegraph index <path>` with CodeGraph 1.6.4, replacing `<path>` with the repository path whose index you manage. Incremental `codegraph sync` does not re-extract unchanged files, and upgrading the image does not automatically rebuild user-managed indexes (PR #171).

Docker 镜像现已内置 CodeGraph 1.6.4。旧索引仍可读取，但需使用 CodeGraph 1.6.4 手动运行 `codegraph index <path>` 全量重建，才能获得新版解析改进；`<path>` 是你管理的仓库路径。增量 `codegraph sync` 不会重新提取未修改的文件，升级镜像也不会自动重建用户管理的索引。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.7.0...v0.8.0

## v0.7.0 - 2026-11-20

### Highlights

- Gitea pull-request review, as an opt-in part of `pir serve` (PR #161, #162, #163, #164; ADR 0023). A repository webhook triggers an automatic review of the PR head. `POST /v1/webhook/gitea` verifies the HMAC signature over the raw body and applies the trigger policy: reviews start on opened and reopened pull requests, on an edit that removes a WIP prefix from the title, and on every push to an open pull request, while drafts, WIP titles, other base branches, skip labels and the bot's own actions are skipped. The orchestrator posts an evolving status comment and a pending commit status, fetches `refs/pull/<n>/head` into the registered clone, runs `find` and `summarize`, and publishes one review — a walkthrough plus the verified findings as inline comments on the changed lines; a finding that cannot anchor to a new-side diff line is demoted to the review's overview table, never dropped — followed by a done comment and a `pir/review` commit status. Re-reviews do not repost identical findings (they are recognized by fingerprint), and a newer push supersedes an older run of the same PR.
- The integration is configured server-side in `gitea.json` under the pir config directory, or as the same JSON in `PIR_GITEA_JSON` for Docker deployments, with per-repository overrides (PR #161, #164). A missing config keeps the integration off; an invalid one refuses to start.
- `pir summarize` walks through a change range in plain language — an overview, changes grouped by theme or area, and notable risk areas — as a walkthrough rather than a review: no findings, no verdicts, no repository writes (PR #160).
- Two fixes from a live run against Gitea 1.24.7: pushes to an open pull request that arrive under the umbrella `pull_request` event with action `synchronized` are accepted (PR #165), and an instance-root `url` requests `/api/v1` paths, so the documented config reaches the API (PR #166).
- `docs/gitea-integration.md` is the full configuration guide — Gitea-side delivery settings, environment variables, Docker patterns and a verification recipe (PR #167).
- Every finding object in the `--json` envelope (`find`, `findings list/show`) gains a stable `fingerprint` field (PR #162).

### Upgrade notes

The Gitea integration is opt-in and entirely server-side; the CLI never posts anything. The route `POST /v1/webhook/gitea` is always mounted but answers `503` until `gitea.json` or `PIR_GITEA_JSON` is present, and an invalid config refuses to start. The bot token needs the `read:user`, `read:repository`, `write:repository` and `write:issue` scopes. On the Gitea side, two `[webhook]` settings decide whether delivery happens at all: `ALLOWED_HOST_LIST` must admit the serve host, and `SKIP_TLS_VERIFY` matters when serve presents a self-signed certificate — see `docs/gitea-integration.md`. Every finding object in the `--json` envelope gains a `fingerprint` field; no existing field changes shape or value, and exit codes are untouched.

Gitea 集成为可选、纯服务端的功能，CLI 不会向任何地方发帖。路由 `POST /v1/webhook/gitea` 始终挂载，但在存在 `gitea.json` 或 `PIR_GITEA_JSON` 之前返回 `503`；配置非法时服务拒绝启动。机器人令牌需要 `read:user`、`read:repository`、`write:repository` 与 `write:issue` 权限。Gitea 侧有两个 `[webhook]` 设置决定能否投递：`ALLOWED_HOST_LIST` 必须放行 serve 主机，serve 使用自签名证书时需要关注 `SKIP_TLS_VERIFY`——详见 `docs/gitea-integration.md`。`--json` 信封中的每个 finding 对象新增 `fingerprint` 字段；已有字段的形状与取值不变，退出码不变。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.6.2...v0.7.0

## v0.6.2 - 2026-10-30

### Highlights

- Long workflow threads stay responsive (PR #156): markdown blocks are memoized so a re-render no longer re-parses the whole thread, blocks over 1.5 kB are parsed only when they come near the viewport, a settled thread mounts in idle slices, and offscreen blocks skip layout and paint. On an 80-tool-call session, blocking long tasks while mounting drop from 633 ms to 413 ms and a mid-thread scroll from 14 ms to 4 ms per frame.
- The `/next` compatibility redirect introduced in v0.6.1 is deleted; `/next` is an ordinary route that renders the workspace's not-found page (PR #158).
- The browser-regression suite no longer pins the dev-server port, so a server stranded on the shared CI runner cannot fail the next run (PR #157).

### Upgrade notes

The `/next` redirect that v0.6.1 kept for saved links is removed in this release: `/next` and the paths under it now render the workspace's not-found page instead of redirecting. Update any bookmarked `/next` links to their root equivalents.

v0.6.1 为兼容已保存链接而保留的 `/next` 重定向在本版本移除：`/next` 及其下级路径现在直接渲染工作区的「未找到」页面，不再重定向。请把收藏的 `/next` 链接改为对应的根路径。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.6.1...v0.6.2

## v0.6.1 - 2026-10-29

### Highlights

- The web UI is rewritten on Ant Design X and replaces the legacy explorer (PR #149, #150; breaking). The workspace leads with scope, phase, conclusion, completeness, coverage and cost instead of behaving like a session-log browser; the URL is the single source of list, tab, finding and session state; live and persisted sessions are reconciled by project, run and session; execution state is kept apart from observation health; and findings open in an accessible evidence drawer. The read-only `/api` surface is unchanged.
- The Workflow view is rebuilt as a single timeline (PR #151): a compact rail of reviewer and verifier sessions grouped by round, and one conversation canvas for the selected session — the prompt as a quiet bubble, assistant prose as plain text, reasoning as a disclosure, and tool activity in compact rows.
- In the same timeline, every tool call is listed directly as its own row with a disclosure for arguments and output, and reasoning starts expanded, since it is part of the review evidence (PR #154).
- The app-wide stylesheet rules the Workflow rewrite had dropped are restored, with a regression guard (PR #152).
- pi-coding-agent is upgraded from 0.87.1 to 1.4.0 (PR #153): the static model catalog grows from 1,515 to 1,599 entries and upstream provider fixes land, with no pir code change.

### Upgrade notes

This release replaces the web UI. The legacy explorer is removed and the Ant Design X workspace owns `/`; old `/next` deep links answer a `308` redirect to the equivalent root path, so saved URLs keep working (the redirect is removed in v0.6.2). The read-only `/api` surface, the data contracts and `pir serve --web` are unchanged.

pi-coding-agent 1.4.0 brings changes you absorb through your own pi configuration: the Azure provider id is now `azure` (was `azure-openai-responses`), `kimi-coding` `models.json` base URL overrides must include `/v1`, and several upstream models were retired. pir forwards pi's catalog verbatim and holds no reference to either provider; anyone pinned to a retired model id or the old Azure key migrates in their pi config. The Node.js requirement is unchanged.

本版本更换了网页端：旧的浏览界面被移除，Ant Design X 工作区接管 `/`；旧的 `/next` 深链接以 `308` 重定向到对应的根路径，已保存的链接仍然可用（该重定向在 v0.6.2 移除）。只读的 `/api` 接口、数据契约与 `pir serve --web` 均不变。

pi-coding-agent 1.4.0 带来的变化需要在你自己的 pi 配置里消化：Azure provider 的 id 改为 `azure`（原为 `azure-openai-responses`），`kimi-coding` 的 `models.json` base URL 覆盖值必须包含 `/v1`，若干上游模型已下线。pir 原样转发 pi 的模型目录，自身不引用这两个 provider；固定使用已下线模型 id 或旧 Azure key 的用户需自行迁移 pi 配置。Node.js 版本要求不变。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.6.0...v0.6.1

## v0.6.0 - 2026-10-28

### Highlights

- `find` filters what reaches the reviewer (PR #116; ADR 0004 Part I): four gates — binary files, secret paths (not overridable; `.env.example`-style templates exempt), skip patterns, and single-file diffs over 200,000 bytes — keep secrets, vendored code, build output and lockfiles out of the change set the model reads. Excluded files stay visible as metadata (`excluded`/`excludedReason` on `files[]`), `get_change` refuses an excluded file's hunks, the read channels refuse secret paths, and `pir find --preview` prints exactly what a real run would select, with no model session and no writes.
- Snippet-anchored location correction (PR #115; ADR 0005): a candidate may carry a verbatim `excerpt`; when it matches exactly one place in the pinned head file, the match decides the reported lines and the model's range is kept as `originalStartLine`/`originalEndLine` with `lineCorrected: true`. Zero or several matches are a tool-boundary error the model corrects, and there is no cross-file relocation.
- `find` has a default token budget with graceful truncation (PR #114; ADR 0006): 1.2M reviewer and 0.8M verifier input tokens. Hitting a ceiling starts no new reviewer round, but every candidate already pending still goes through verification, and the run stops with a `stoppedBecause` naming the ceiling and a structured `budgetStop` in the outcome and manifest.
- A rejected verdict names its ground (PR #120; ADR 0008): in change mode `submit_verdict` must carry one of seven rejection grounds — `no-such-code`, `contradicted-by-code`, `pre-existing`, `guarded`, `speculative`, `not-introduced-by-change`, `other` — persisted as `rejectionGround` on the finding. The verifier prompt also states the cost asymmetry (a false reject destroys a real finding silently) and requires a concurrency, memory-safety or security rejection to cite the contradicting code.
- Layered project rules (PR #124, #136; ADR 0010): a rule file pairs path globs with guidance, resolved in layers `--rule <path>` > `<root>/.pir/rule.json` > `~/.pir/rule.json`; for each changed path the first matching rule wins, and the winning rules are rendered into one bounded `PROJECT RULES` section in the reviewer prompt. `mergeBuiltin: false` makes the project rule authoritative for its paths. `pir rules check <path>` answers which rule wins for a path, from which layer, and the exact section it would receive.
- The reviewer gets more context (PR #134, #133, #130): an explicit user background for `find` (`--background <text>` or `--background-file <path>`, bounded and labelled as untrusted input); a `CHANGED FILES` section listing every changed file with its status, churn and any exclusion reason; and a `record_candidate` confirmation that says when a new candidate overlaps a finding the run already holds.
- `--format sarif` on `find` and `audit` emits a SARIF 2.1.0 document — one rule per finding category, P0/P1 as `error`, P2 as `warning`, P3 as `note`, findings keyed by `partialFingerprints["pirFinding/v1"]` — for GitHub Code Scanning and other SARIF consumers (PR #137).
- Local `--detach` (PR #140): `pir find --detach` and `pir audit --detach` in local mode re-execute as a detached background process with an owner-only log under `~/.pir/logs/` and a receipt that settles with the child's exit code, so a long audit survives the terminal that started it.
- AACR-Bench evaluation (PR #117, #121, #122, #126, #127, #131, #132, #145; ADR 0007): an offline verifier benchmark over AACR-Bench's reflection set, an end-to-end benchmark judged by the pinned upstream judge, a change protocol for before/after comparisons, and the 2026-10-26 full-corpus run as the repository baseline. A pre-registered experiment on the `submit_verdict` field order was run twice and not adopted.
- Directions not taken are recorded with their revisit conditions (PR #135, #138; ADR 0011 and ADR 0016 Part II): deterministic slicing of large changesets, session-audit enhancements and audit resume (a no-go), alongside the OCR mechanisms pir deliberately did not borrow.
- Roadmap record: these changes land through one integration branch (PR #146); the temporary trackers are kept in step and then retired (PR #118, #123, #125, #128, #138), and the nineteen per-item ADRs are consolidated into thematic records (PR #129, #147).
- Testing and tooling: the deferred dogfood P3 backlog is drained with regression tests (PR #139, #141, #142, #143, #144), a timing-dependent budget-drain test is made interleaving-independent (PR #119), and the `work-with-pr` skill resolves its target branch once per task — `dev` by default, an explicitly declared branch otherwise (PR #113).

### Upgrade notes

`pir find` now has default token ceilings — 1.2M reviewer and 0.8M verifier input tokens — where omitting `--max-tokens` used to mean unbounded. A ceiling hit is a controlled truncation, not a failure: no new reviewer round starts, pending candidates are still verified, and the run ends `incomplete` with `stoppedBecause` naming the ceiling (exit 3 under a `--fail-on` gate). Pass `--max-tokens unlimited` to restore the previous policy for a run; remote use needs a same-version server. An explicit `--max-tokens N` keeps its hard semantics, and `audit` has no default ceiling.

Output changes are additive: findings gain `rejectionGround`, and `lineCorrected` with `originalStartLine`/`originalEndLine` when an excerpt match moves an anchor; `--json` and text output are otherwise byte-identical for existing invocations. A rule file is optional at every layer — with none present, reviews run as before. Migration v8 adds a nullable `findings.rejection_ground`.

`pir find` 现在带有默认 token 上限——评审 120 万、验证 80 万输入 token——此前省略 `--max-tokens` 即为不设上限。触及上限是受控截断而非失败：不再开始新的评审轮次，待验证的候选仍会验证，运行以 `incomplete` 结束，`stoppedBecause` 指明所触的上限（在 `--fail-on` 门禁下退出码为 3）。传 `--max-tokens unlimited` 可为单次运行恢复此前策略；远程使用要求服务端为同一版本。显式的 `--max-tokens N` 保持硬语义，`audit` 没有默认上限。

输出变化均为新增：finding 新增 `rejectionGround`，摘录匹配移动了定位时带 `lineCorrected` 与 `originalStartLine`/`originalEndLine`；除此之外，既有调用的 `--json` 与文本输出逐字节不变。规则文件在每一层都是可选的——不存在时评审照旧运行。迁移 v8 新增可为空的 `findings.rejection_ground`。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.5.2...v0.6.0

## v0.5.2 - 2026-10-14

### Highlights

- Web store fixes (PR #107): archives written before migration v7 made the project findings and run-comparison endpoints answer 404, because the read-only web tier never migrates and the queries selected `findings.confidence` unconditionally; the column is now probed like its run-scoped sibling. The runs list pages in SQL again instead of mapping the project's entire run history on every page render.
- A resumed ReviewBench round rebuilds its prefilter input from all of a finding's anchors, so a resumed round scores identically to an uninterrupted one (PR #108).
- Docs and CI: `web/README.md` names the browser-regression knobs that exist (PR #109); the `work-with-pr` skill sends only P0–P2 findings back into its fix loop and records valid P3 findings in a deferral backlog (PR #110); Playwright browsers are cached in the runner's tool cache and only the headless shell is installed (PR #111).

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.5.1...v0.5.2

## v0.5.1 - 2026-10-14

### Highlights

- The web run page becomes a review workbench (PR #100): Overview is the first view — scope, mode, base/head, execution and connection state, current phase, verdict with an explanation, completeness, stop reason, coverage, usage and models — with Findings, Workflow, Coverage and Details as keyboard-navigable tabs over the same page; a finding opens its evidence chain in the inspector. Coverage is mode-specific — hunks and files for a change, units, file ranges and target for an audit — and an archive that never recorded coverage reports it as unavailable rather than 0%.
- Live runs and session identity reconcile (PR #99): the SSE fold is a pure reducer shared by replay and live events; execution state is separate from connection state, so a dropped stream reports an interrupted observation instead of a failed run; and sessions carry a durable identity, so the rail, the timeline and finding links address the same session.
- Project search, memory, comparison and handoff (PR #101): project Findings, Memory, Feedback and Compare pages; two runs are compared by finding fingerprint, so re-numbered findings still match; and Markdown and JSON handoff exports carry the run summary, findings with evidence, coverage and session metadata — never raw thinking or tool transcripts, tokens or auth headers.
- Run resources, navigation and the inspector are made trustworthy (PR #98): a slow response for one run can no longer repaint another, the runs list keeps its page and filters in the URL, errors are distinct and retryable, and the inspector is a keyboard-trapped drawer on narrow screens.
- The visual system is consolidated into design tokens with light, dark and system appearances, and status, severity and verdict are carried by text and icon as well as colour (PR #102).
- A frontend language pack for web UI reviews (PR #95): directions for React/Next, Vue/Nuxt, Svelte, Astro and plain Vite SPAs — SSR and hydration mismatches, effect races and leaks, DOM XSS sinks and client-side secret exposure, framework boundary misuse, reachable-path performance, and accessibility defects the diff introduces — activated by framework marker files at any repository depth.
- Tool prompt snippets reach the model (PR #97): pir's sessions always supply a custom system prompt, which made the SDK skip the section that renders per-tool `promptSnippet`s, so none of the snippets pir defined had ever reached the model; they are now rendered into the system prompt directly. The change-mode reviewer prompt gains the structural-enumeration steering that #68 had missed (PR #96).
- Language-pack guidance is budgeted per contributing pack, so a Go+TypeScript or frontend+TypeScript repository no longer loses the tail of a pack (PR #94); live tool results unwrap the MCP execution envelope, so the live view renders tool calls the way the finished view does (PR #92).
- Evaluation and docs: the ReviewBench baseline is recorded — two full test-25 runs, 50/50 OK — and the harness gains `--resume`, task concurrency and observability (PR #103); the findings-quality roadmap closes with ADR 0003 accepted and its plan record deleted (PR #104); the `work-with-pr` skill requires whole-paragraph PR bodies (PR #93).

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.5.0...v0.5.1

## v0.5.0 - 2026-10-12

### Highlights

- The findings-quality roadmap (ADR 0003; PR #74, #79, #82, #85, #89) lands in this release: the flow-driven supervisor stays, and each slice below is a measured change to what the reviewer looks for, how the verifier decides, and how coverage is accounted.
- ReviewBench as a local benchmark (PR #76): the ReviewBench test-25 corpus and its golden findings are vendored under `tests/eval/reviewbench/`, with a task runner, a normalizer and a deterministic prefilter, behind the `PIR_EVAL=1` gate — a local measurement surface, with no leaderboard submission.
- A do-not-report blacklist and P0 calibration in the reviewer prompts (PR #78): what is never a finding is now stated — a defect that reproduces on the old side (change mode), guarded or contracted code, linter-level issues, pedantic style, speculative downstream breakage, generic quality complaints — and P0 is reserved for unconditional, input-independent breakage with critical impact.
- Parallel verification drain (PR #80): `--verify-concurrency <n>` (1–8; default 1; env `PIR_VERIFY_CONCURRENCY`) runs up to `n` verifier sessions at once in `find` and `audit`. Results land in admission order, so the verified order, display ids and feedback are identical to the serial drain.
- Verifier evidence gate (PR #81): `submit_verdict` is refused while the session has made no pinned head read and no code-evidence call, and the rationale must cite a path the session actually read.
- Persisted verifier confidence (PR #83): the verifier's confidence is stored (`findings.confidence`, migration v7); confirmed findings below `--min-confidence <0-1>` (default 0, off; env `PIR_MIN_CONFIDENCE`) are split into `lowConfidenceFindings`; and every run gets a deterministic run-level `verdict` — `incorrect` when a confirmed non-style P0/P1 was reported, `correct-with-findings`, `needs-review`, else `correct`.
- A separate verifier model (PR #84): `--verify-model <id>` (env `PIR_VERIFIER_MODEL`) runs verifier sessions on a model other than the reviewer's; the run manifest records both.
- Change-mode coverage (PR #86, #88): a diff coverage ledger accounts every hunk of the change as covered only when its raw diff lines were paged from `get_change` or a head-revision `read_code` window intersects it, and reports it as `changeCoverage` on the run manifest and counts on each round. When the reviewer signals completion with hunks still unread, the supervisor spends one forced follow-up round naming them.
- Similar dismissed history for the verifier (PR #87): past findings the team dismissed that resemble a candidate — same category, shared anchor path or claim overlap — are rendered into the verifier prompt as background signal only; suppression still requires the verifier's explicit endorsement of a matched decision.
- Multi-angle finder fan-out (PR #90): behind the default-off `--angles` flag, round 1 of `find` runs one specialized reviewer session per angle (`correctness`, `concurrency`, `security`, `contracts`, `performance`; an explicit list or `all`), at most 4 at a time, with candidates deduplicated across angles and the later rounds unchanged.
- Web and live view: `get_change` results and tool invocations render as diffs and code instead of raw JSON walls (PR #69); the live replay buffer is copied without spread-apply, which overflowed the call stack on long audits and froze the live page while the REST API kept answering (PR #72, fixes #70); and the live buffer is bounded per run by coalescing delta streaks and capping the event count (PR #75).
- Audit and verifier prompts, and the `find_*` tool descriptions, steer toward enumerating call sites with the structural index (PR #71, fixes #68).

### Upgrade notes

Two behaviors change for every run, with no flag to turn them off. A verifier that gathers no evidence can no longer submit a verdict: `submit_verdict` is refused until the session has read code, and a session that never recovers ends as `uncertain` or a missing verdict instead of a confirmed or rejected finding. Every run now carries a run-level `verdict` (`incorrect`, `correct-with-findings`, `needs-review` or `correct`); style findings never make a run `incorrect`. Migration v7 adds a nullable `findings.confidence`. `--angles` is experimental and off by default, and `--verify-concurrency` defaults to 1, so verification stays serial until raised — raising it multiplies verifier traffic on the provider account.

两项行为对所有运行生效，且没有开关可关。不采集证据的验证会话无法再提交裁决：会话读取代码之前 `submit_verdict` 会被拒绝；始终未恢复的会话以 `uncertain` 或缺失裁决结束，而不是给出 confirmed 或 rejected 的 finding。每次运行都带有运行级 `verdict`（`incorrect`、`correct-with-findings`、`needs-review` 或 `correct`）；风格类 finding 不会使运行判为 `incorrect`。迁移 v7 新增可为空的 `findings.confidence`。`--angles` 为实验性功能、默认关闭；`--verify-concurrency` 默认为 1，验证保持串行——调高它会让 provider 账户上的验证流量成倍增加。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.4.3...v0.5.0

## v0.4.3 - 2026-10-09

### Highlights

- CodeGraph is active in serve-mode reviews with `PIR_CODEGRAPH=1` (PR #66, fixes #64). Reviews run in throwaway worktrees, where the untracked `.codegraph/` directory never appears, so the index was always reported as uninitialized and every serve-mode review ran degraded. pir now seeds an index in the persistent project directory, copies it into each worktree, syncs it to the reviewed head and copies it back atomically so the next review syncs incrementally. Every step is best-effort: on failure pir strips its own artifacts and the review degrades rather than failing or reading a suspect index.
- `work-with-pr`, a development skill that encodes the repository's PR lifecycle for coding agents, with pir dogfood as the review gate (PR #65).

### Upgrade notes

CodeGraph in serve mode is opt-in: set `PIR_CODEGRAPH=1` (docker-compose passes it through). Without it, serve-mode reviews keep running degraded, as before. The first review of each project pays a full index build inside its queue slot, so a first run on a large repository can block the queue for its duration — a documented trade-off.

serve 模式下的 CodeGraph 需要显式开启：设置 `PIR_CODEGRAPH=1`（docker-compose 会透传）。不开启时，serve 模式的评审与此前一样处于降级状态。每个项目的首次评审会在其队列槽位内完成一次完整索引构建，大仓库的首次运行可能因此长时间阻塞队列——这是已记录的取舍。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.4.2...v0.4.3

## v0.4.2 - 2026-10-09

### Highlights

- CLI correctness, the first batch of the #42 follow-ups (PR #58): `--help` is answered locally before config validation, network or git; a local bundle-preparation failure is reported as a local git error rather than a connectivity problem; the full-bundle fallback fires only on a real refusal (401/403 fail fast, 429/5xx retry the same request); `findings list` paginates with `--limit`/`--offset`/`--all` and reports `total`/`returned`/`hasMore`/`nextOffset`; and `config show|wizard|set --json` redacts tokens and secrets.
- Recover a finished run by URL (PR #60): viewer credentials (`--viewer-token`/`PIR_VIEWER_TOKEN`, a separate kind from the execution token), `pir runs status <run-url>`, `findings list|show --run <url>`, and `pir findings export --run <url>` with checkpoint resume. Every accepted async submission writes a local receipt under `~/.pir/receipts/`, and `pir receipts list|show` prints the recovery commands.
- Isolated bundling and long-audit operations (PR #61): bundle packing runs in a throwaway bare repository with alternates, so the source checkout's refs, index and objects are never written (a read-only `.git` packs fine); remote `--detach` submits the async job and returns immediately; `--remote-timeout <seconds>` and config `server.timeoutSeconds` join `PIR_REMOTE_TIMEOUT`; `jobs wait` prints a liveness line about once a minute; `pir audit --dry-run [--list-files]` previews the scope and planned units and `pir audit coverage` reads a run's per-file ledger; and `--max-findings unlimited` lifts the findings cap.
- CI and docs: tests run on the self-hosted runner, and the package and Docker jobs run only on `v*` tags (PR #59); the README, `docs/design.md`, `docs/review-loop.md` and `docs/for-llm.md` are rewritten around the current implementation (PR #41).

### Upgrade notes

Container images are now built only on `v*` tags: the `:dev` and `:sha` branch tags are no longer published. Pull `ghcr.io/beiyanpiki/pir:main` (republished at every release, and the tag `docker-compose.yml` pins) or a version tag (`:X.Y.Z`, `:X.Y`). The installable tarball is likewise attached to GitHub releases only. Remote use of `--max-findings unlimited` needs a same-version server.

容器镜像改为只在 `v*` tag 上构建：不再发布 `:dev` 与 `:sha` 分支标签。请拉取 `ghcr.io/beiyanpiki/pir:main`（每次发布都会重新推送，`docker-compose.yml` 固定使用它）或版本标签（`:X.Y.Z`、`:X.Y`）。可安装的 tar 包同样只随 GitHub release 附件提供。远程使用 `--max-findings unlimited` 要求服务端为同一版本。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.4.1...v0.4.2

## v0.4.1 - 2026-10-08

### Highlights

- Long remote audits are deliverable and observable (PR #39, fixes #38): every queued `/v1/review` execution is a job. `{"async": true}` answers `202 {jobId, status}` at once and the result is picked up through `GET /v1/jobs` and `GET /v1/jobs/<id>`; when a sync client disconnects mid-wait the job runs to completion and its result stays fetchable. Remote `audit` submits async by default (`PIR_REMOTE_ASYNC=1` extends this to every review command), streams progress to stderr and relays the exact stdout and exit code at the end; Ctrl-C detaches safely and `pir jobs list|status|wait|fetch <id>` re-attaches later.
- Progress is durable, and mid-run checks do not wait (PR #39): audits persist their work units and per-file coverage as each unit transitions and heartbeat the run row (migration v6 adds `review_runs.updated_at`); remote `findings list|show` read the central memory directly — a 3 KB request instead of a full-history bundle — so a status check never queues behind the audit.
- The web run page scales to runs with 100+ findings (PR #37; ADR 0002): gzip for JSON and text assets, ETag/304 for immutable transcripts, paged findings endpoints, a timeline mount window and `content-visibility: auto` for offscreen sections.

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.4.0...v0.4.1

## v0.4.0 - 2026-09-30

### Highlights

- A read-only web UI for review runs (PR #27), hosted by `pir serve` as an optional, default-off endpoint (`PIR_WEB_UI=1` or `serve --web`; viewer auth through `PIR_WEB_UI_TOKEN`): a projects → runs → sessions tree and a run page with Timeline, Findings, Coverage and Details tabs. The timeline renders each session as an activity stream — thinking, assistant prose, every tool call with its highlighted result — and runs executing inside the serve process stream live over SSE. Each run now writes a `run.json` manifest next to its transcripts, and `PIR_TRANSCRIPTS` defaults on when the web UI is enabled.
- Remote commands survive tasks longer than undici's 300-second `headersTimeout` (PR #34, fixes #32): the transport timeout comes from `PIR_REMOTE_TIMEOUT` (seconds, default 1800, `0` = unlimited), and a transport failure reports the real cause and a hint instead of a bare `fetch failed`.
- The whole repo-command family works in remote mode (PR #30, fixes #28): `memory`, `findings`, `feedback`, `remember` and `verify-fix` travel through the bundle path like `find` and `audit`, instead of failing with `not a git repository: /workspace` against a stock deployment.
- Light commands no longer hang behind an in-flight review (PR #33, fixes #31): `version`, `help`, `models` and `repos list` are answered immediately, `memory status` and `findings list/show` run as WAL readers beside the single writer, and `/health` reports the executor's pending count and oldest wait.
- CodeGraph works again on 1.6.0 (PR #29, fixes #26): the `status` and `sync` probes passed a flag that version does not support, which left the structural index permanently and silently degraded in every review; a review now prints one stderr warning when the code map degrades.
- `pir-dogfood`, a project-local skill for reviewing pir's own changes with the current worktree's build, isolated from any configured remote (PR #35).

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.3.1...v0.4.0

## v0.3.1 - 2026-09-30

### Highlights

- The Docker image ships `plugins/` and `skills/` (PR #23): the v0.3.0 image lacked both directories, so every review failed at startup with `built-in plugins directory missing: /app/plugins` and `pir skill` failed inside the container. `--plugins none` now skips the packs directory entirely.
- Corrupt bundle caches self-heal (PR #23): when a full-bundle fetch fails in a project directory that does not back a registered clone, the cache is wiped and rebuilt; registered clones are never wiped.
- CI publishes the `:main` image tag on dev builds as well (PR #24), the tag `docker-compose.yml` pins.

### Upgrade notes

The v0.3.0 Docker image is missing `/app/plugins` and `/app/skills`: every review fails at startup with `built-in plugins directory missing: /app/plugins` — with `--plugins none` too — and `pir skill` does not work inside the container. Only the image lacks the directories; the npm package and the release tarball ship them. Docker deployments of v0.3.0 should move to v0.3.1. CI also publishes `:main` again on dev builds, the image tag `docker-compose.yml` pins (since v0.2.3 only `:dev` had been published).

v0.3.0 的 Docker 镜像缺少 `/app/plugins` 与 `/app/skills`：每次评审都在启动时以 `built-in plugins directory missing: /app/plugins` 失败（传 `--plugins none` 也一样），容器内的 `pir skill` 命令同样不可用。只有镜像缺这两个目录，npm 包与 release 附带的 tar 包都包含它们。v0.3.0 的 Docker 部署请升级到 v0.3.1。CI 同时在 dev 分支构建上重新发布 `:main` 镜像标签（`docker-compose.yml` 固定拉取该标签；自 v0.2.3 起只发布过 `:dev`）。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.3.0...v0.3.1

## v0.3.0 - 2026-09-29

### Highlights

- Built-in language packs (PR #17, #19): pure-data plugin packs give the finding loop language- and framework-specific review directions, activated by marker files read at the reviewed head commit (`go.mod` for the golang pack, `tsconfig.json` for typescript). The supervisor injects the rendered guidance into every reviewer round and verifier session, ahead of the untrusted memory blocks; `find --plugins <names|none|auto>` selects packs and `pir plugins list` shows which are active.
- `pir audit` reviews a whole repository as a second mode (PR #18): a current-state review of one pinned committed snapshot through the same reviewer and verifier sessions as `find`, with deterministic work units (at most 5 files and 1,200 lines each), line-range chunks for oversized files, and a per-file coverage ledger — a unit counts as reviewed only when its session finished and read every file it owns, so a budget stop leaves files honestly `unreviewed` and the run `incomplete`. Also available as `/review-audit` in the Pi extension; a remote audit ships a full bundle.
- Fourteen defects found by dogfooding the audit on pir's own source are fixed (PR #20), among them an accidental 400K token cap that had replaced the unlimited default budget, a corrupt `config.json` that blocked `pir config reset` itself, and rejected verdicts counting toward convergence.

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.2.3...v0.3.0

## v0.2.3 - 2026-09-29

### Highlights

- Repository memory sync (PR #10): `pir memory sync [--dry-run]` and `POST /v1/memory/sync` bidirectionally merge a project's local memory DB with a `pir serve` instance's central DB. Nothing is deleted — the merge is a union plus conflict resolution: the newest write wins, except that `user_explicit` and `verified_fix` records always outrank agent-derived ones regardless of time. Features and code entities are aligned by key, the merge is deterministic and symmetric, and findings, evidence, runs and feedback events stay session-local.
- Review loop overhaul (PR #11): `read_code` and `search_text` read immutable `head`/`base`/merge-base revisions rather than the working tree, with provenance and bounded, continuable output; `get_change` pages files, hunks and raw hunk lines so both sides of a long hunk are recoverable. Reviewer and verifier prompts are risk-first; pending candidates are drained across verification-only rounds in severity order, and candidates beyond verification capacity are persisted with status `candidate` (`pendingFindings`/`pendingCandidates`) instead of being dropped. An incomplete review is explicit: `data.incomplete`, run status `incomplete`, and `--fail-on` returns 3 instead of passing the gate when the review was truncated. Sessions are isolated and reproducible (no ambient AGENTS files, skills, extensions or hooks), usage is measured by the SDK, and an evaluation harness runs paired baseline/candidate rounds.
- Hardening — 13 findings from a full codebase review fixed (PR #9), among them: candidates left out by the verification cap stay eligible for later rounds instead of being dropped as duplicates; an issue decision matches only within the same category; an endorsed `confirmed` decision keeps the verifier's verdict instead of falling through to `rejected`; bearer tokens are compared in constant time; the `.pir` state directory is excluded from `--uncommitted` snapshots; and `--max-rounds`, `--max-tokens` and `--max-batches` reject invalid values as usage errors.
- Re-bootstrap replaces obsolete agent-generated entries while keeping user-added ones (PR #12): records carry an `agent_fields` mirror of what the agent generated, so `merged = (existing − last generated) ∪ newly generated`; pre-existing rows keep the earlier keep-everything behavior (memory schema v3).
- Shared-DB safety, F-16 (PR #15): `pir memory sync` no longer touches other projects that share one memory DB through `PIR_MEMORY_DB` or `dbPath` — `finding_resolutions` is project-scoped (schema v4), the snapshot ships and applies only the project's rows, and two processes opening the same fresh DB no longer race.
- Session transcripts written in serve mode survive the cleanup of the throwaway worktree: the transcript directory is derived from the run's effective memory DB instead of re-resolving the environment (PR #8).
- Docs and CI: `docs/design.md` is rewritten as an English architecture reference tied to the source (PR #14); with `main` deleted and `dev` the trunk, CI workflows trigger on pushes to `dev` (PR #13).

### Upgrade notes

Memory schema v4: `pir memory sync` requires both sides on 0.2.3 or later — a 0.2.2 server rejects snapshots from a 0.2.3 client with a schema-version error. Upgrade `pir serve` hosts together with their clients. Separately, `main` has been deleted and `dev` is the trunk: CI now runs on pushes to `dev`, and the container image's branch tag is `:dev` rather than `:main` until v0.3.1 republishes `:main`.

内存 schema 升到 v4：`pir memory sync` 要求两端都在 0.2.3 及以上——0.2.2 的服务端会以 schema 版本错误拒绝 0.2.3 客户端的快照。请把 `pir serve` 主机与客户端一起升级。另外，`main` 分支已删除、`dev` 为主干：CI 改为在 `dev` 推送时运行，容器镜像的分支标签为 `:dev` 而非 `:main`，直到 v0.3.1 重新发布 `:main`。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.2.2...v0.2.3

## v0.2.2 - 2026-09-28

### Highlights

- Opt-in session transcripts with thinking (PR #5): `PIR_TRANSCRIPTS=1` persists every reviewer and verifier conversation as JSON under `<state>/transcripts/<runId>/` — assistant text, thinking blocks, tool calls and tool results — including the sessions of a failed run. The location follows the run's state root and is surfaced as `run.transcriptDir` in the JSON envelope and as a `transcripts:` line in the text report.

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.2.1...v0.2.2

## v0.2.1 - 2026-09-28

### Highlights

- Remote bundle reviews pin their refs (PR #1): the client resolves `--base`/`--head` to SHAs before forwarding, and the server pins argv refs with a fallback to `refs/pir/last-bundle`, fixing the `fatal: Not a valid object name` failures seen in production while keeping older clients working. The same PR closes the other eight findings of the v0.2.0 review: `/v1/review` runs a whitelist of commands only; the repository registry is written under a cross-process owner-aware lock with atomic renames and fails loudly when corrupt instead of resetting to `{}`; a claimed head that is missing from the bundle fails the request instead of silently reviewing another commit; value flags accept `--flag=value` everywhere; a non-object `PI_AUTH_JSON` fails startup; and process drain can no longer hang forever.
- `--max-findings` caps how many findings a run reports — default 10, `pir find --max-findings <n>` (PR #2, #3). The cap is a ceiling, not a target: it counts reported findings (`confirmed` and `uncertain`) only, rejected and decision-suppressed findings never consume it, verification spends nothing on candidates that could not be reported, and the run stops with `stoppedBecause: "max findings reached (N)"` once the report is full. The JSON envelope echoes the effective cap as `run.maxFindings`.

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.2.0...v0.2.1

## v0.2.0 - 2026-09-28

### Highlights

- `pir serve` gains a full server-side mode: the client packs its local state as a git bundle (thin first, falling back to a full bundle when the server lacks the base) and the server reviews it in a throwaway worktree — unpushed commits, and even uncommitted working trees, review fine, and the server needs no credentials for the origin. `POST /v1/review` is the new endpoint; `pir find --uncommitted` reviews tracked and untracked working-tree changes as a virtual commit, without touching the user's index, HEAD or branches.
- A server-side repository registry: `pir repos add|list|remove`, `--repo <name> [--branch <ref>]` on `find`, `memory`, `findings` and `verify-fix` to review a registered clone in an isolated worktree that is cleaned up afterwards, and `PIR_STATE_ROOT` for a centralized `<root>/<projectId>/` memory layout.
- GitHub-native distribution: `npx github:beiyanpiki/pir` and `npm i -g github:beiyanpiki/pir` work straight from the repository, with no npm publish; local and remote modes with a first-run wizard and `~/.pir/config.json` (`pir config show|wizard|set|reset`); an installable LLM skill (`pir skill path|install|print`); `pir models` lists pi's model catalog, and `--model` reaches the memory and extension commands.
- The repository is formalized for public use: an MIT license, an English README with the Chinese docs alongside, `docs/for-llm.md` (a deployment and JSON-contract guide for agents), an interactive `docker/deploy.sh`, issue and PR templates, and CI that packs and smoke-installs the tarball and attaches it to GitHub releases on `v*` tags.

### Upgrade notes

Remote bundle reviews against a 0.2.0 server fail with `fatal: Not a valid object name` whenever `--base`/`--head` name a ref rather than a SHA, because named refs cannot resolve in the server's bundle-materialized repository. Deploy v0.2.1 instead: it pins refs to SHAs on the client and tolerates raw refs on the server, so either side alone stops the failures and older clients keep working. The nine findings of the v0.2.0 review (F-1..F-9) are fixed in the same release.

对 0.2.0 服务端的远程 bundle 评审，只要 `--base`/`--head` 传入的是引用名而非 SHA，就会以 `fatal: Not a valid object name` 失败——命名引用在服务端由 bundle 物化的仓库中无法解析。请直接部署 v0.2.1：客户端把引用固定为 SHA，服务端也兼容原始引用，任一端单独升级即可消除该错误，旧客户端继续可用。v0.2.0 评审的九个发现（F-1..F-9）在同一版本修复。

**Full Changelog**: https://github.com/beiyanpiki/pir/compare/v0.1.0...v0.2.0

## v0.1.0 - 2026-09-24

*Tag only — no GitHub release was published for v0.1.0; this entry describes the tagged commit.*

### Highlights

- Initial version of pir, a pi-based code review engine with Repository Memory, shipped as one package with two entry points over the same application layer: a Pi extension (`/review-find`, `/review-memory`, `/review-feedback`, `/review-remember`) and an agent-friendly CLI, `pir`, speaking a JSON protocol (`pir find`, `pir memory status|bootstrap|refresh`, `pir feedback`, `pir remember`, `pir findings`, `pir verify-fix`) with documented exit codes.
- The finding loop: a supervisor runs explore → candidate → memory match → verify → expand frontier → converge or hit the budget, with one-shot in-memory reviewer and verifier sessions that get read-only tool allowlists and structured collector tools (`record_candidate`, `submit_verdict`, `finish_round`).
- Five-layer Repository Memory on `node:sqlite` (project, feature, entity, issue decision and finding resolution, plus append-only feedback events), keyed by a project identity derived from the remote URL and the root commit. Only `user_explicit` and `verified_fix` memories can suppress a finding, and only after the verifier re-validates them against the current code; the reviewer never sees historical decisions.
- A CodeMap provider over the codegraph 1.6.0 CLI, degrading gracefully to file-level review and never initializing an index on its own; memory bootstrap and incremental refresh with file-hash freshness; and the verify-fix workflow that upgrades resolutions to `verified_fixed`.
- Docker packaging with two modes in one image: an exec mode that keeps all state inside the project (`.pir/`, via `PIR_STATE_IN_PROJECT=1`) and an HTTPS service mode (`pir serve`: `POST /v1/exec`, `GET /health`, bearer-token auth, a self-signed certificate generated when none is provided). The same CLI is the remote client (`--server`/`--token`/`--insecure`).
- Model access through pi's built-in `zai-coding-cn` provider (the official bigmodel GLM endpoint). CI runs typecheck, build and the model-free tests, and publishes multi-arch images (`linux/amd64`, `linux/arm64`) to `ghcr.io/beiyanpiki/pir`. Requires Node.js 22.5 or later.
