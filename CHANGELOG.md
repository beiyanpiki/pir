# Changelog

## Unreleased

## v0.10.1 - 2026-12-08

### Highlights

- The web workspace now presents the engine's subagent review sessions as they are (PR #189). A refused terminal call — `finish_round`'s read guard on a coverage pass or a slice, the verifier's evidence gate — renders as the failed row it is, naming what did not happen ("Round not finished", "Candidate not recorded", "Verdict not submitted") instead of a green "Round finished". Coverage pass sessions are labelled in the session rail and the canvas. A slice fan-out that left slices unreviewed is named above the tabs, one line per slice, with the rounds table marking the fan-out. `info`-phase narration — session retry lines, fan-out and coverage-pass announcements — no longer replaces the run page's stage headline. A `find_*` row's hint names the looked-up symbol before the optional file narrow.

### Upgrade notes

The only interface change is on the live observation surface: the `session-start` run event now carries `coveragePass: true` for a coverage pass's session, mirroring the slice fields ADR 0027 introduced. The run manifest and the persisted session refs are unchanged, and no deployment step is required.

本次发布集中在只读网页端：被拒绝的终止调用（如 coverage pass / slice 的 `finish_round` 读取守卫、verifier 的证据门）按失败显示并点名未完成事项；coverage pass 会话在会话栏与画布中标出；分片审查中未完成的 slice 在页面上方逐条列出；会话重试等 `info` 进度行不再顶掉阶段标题。唯一接口变化是 live `session-start` 事件为 coverage pass 会话新增 `coveragePass: true` 字段（与 ADR 0027 的 slice 字段同一做法）；run manifest 与落盘 session ref 不变，无需任何部署步骤。

## v0.10.0 - 2026-12-08

### Highlights

- Large changes now fan review round 1 out over deterministic slices of the diff (ADR 0027): one reviewer session per slice, each slice's diff delivered inline in its prompt, up to 16 slices with 4 sessions at a time. On by default; `--slices off` restores the single-session review. On two historical PRs (34 and 66 files) the fan-out reached full hunk coverage in round 1 — the single-session review needed 3–4 follow-up passes — and confirmed roughly twice as many real defects, at 1.5–2× the tokens.
- Coverage passes (ADR 0025): when discovery ends with diff hunks no session read, the supervisor delivers them inline in fresh reviewer sessions until every hunk of the change is covered — continuing a hunk larger than one pass at line granularity. `get_change` listings that inline a hunk's whole body count as covered reads. Coverage reported to merge gates is now complete by construction, not by the reviewer's diligence.
- Reviewers receive a structural map of the change (ADR 0026): which definitions each changed file touches and who calls them at which line, read from the CodeGraph index, plus file-narrowed symbol queries and call-site lines.
- Transient provider errors are retried (ADR 0028): rate limits, overloads and 5xx back off up to five times per model call (10/20/40/60/60 s, ≤190 s per call); quota and billing limits still fail fast. Every retry prints one bounded progress line.
- `find` has no default token ceiling (ADR 0006 amendment): runs are bounded by rounds, the findings cap and explicit budgets only. `defaults.maxTokens` in `gitea.json` bounds webhook reviews on demand.
- Refactor: the parallel fan-out mechanics (worker pool, budget charge, evidence replay, id maps, failure merge) moved into one runner shared by the angle and slice fan-outs.

### Upgrade notes

Set `PIR_CODEGRAPH=1` on review servers. The structural map and coupling-aware slicing read the CodeGraph index; without it, reviews run unchanged and slices follow path order only. The Docker image bundles CodeGraph 1.6.4; a review worktree needs an index at the repository root (`codegraph index <path>`) for either feature to engage.

一次分片审查最多 4 个审查会话并行，多个审查并行时按「同时审查数 × 4」为模型账户预留并发额度（验证会话另计，见 `--verify-concurrency`）。限流由同一账户共享：实测 4 并发安全，7 并发起出现零星 429，8 并发大面积失败——瞬时限流现在会自动退避重试恢复，但吞吐会下降。403/配额与余额类错误仍然立即失败，不重试。

`find` 不再有默认 token 上限：长审查不再被隐式截断。需要给 webhook 审查设上限时，在 `gitea.json` 配 `defaults.maxTokens`（可按仓库覆盖）；CLI 的显式 `--max-tokens` 仍然生效。配额/余额不足依旧快速失败，不受重试影响。

分片会话与 coverage pass 不计入 `--max-rounds`：大改动的审查会话更多（本轮实测 11–14 个）、token 约为单会话的 1.5–2 倍（九成以上为缓存读取）。审查阶段通常更短，但验证默认串行、在发现多时会成为耗时大头——需要压缩总时长就调高 `--verify-concurrency`（默认 1）。

默认 `--max-findings 10` 不变，但分片审查更容易在上限处停止并留下未验证候选，运行随之标记 `incomplete`；依赖 `incomplete` 或要求验证全部发现的门禁应调高该值或传 `unlimited`（webhook 侧为 `defaults.maxFindings`）。个别分片首次失败后会用新会话重试一次，仍失败则记录为分片失败而不使整个审查失败：其未覆盖部分仍由 coverage pass 送达，`sliceFailures`（含 `unreadHunks`）出现在结果与 manifest 中；只有全部分片失败才使审查失败。重试等待计入真实时间，运行可能超出显式 wall-clock 预算约一个重试周期（单次模型调用最多约 190 秒，分片重试叠加后最多约 380 秒）。

## v0.9.0 - 2026-11-26

### Highlights

- Added bounded parallel server review admission for API and Gitea requests, with global and per-project concurrency controls. Repository preparation, execution, and cleanup share the admission slot; maintenance work remains exclusive at the appropriate scope.
- Isolated concurrent reviews in fresh worktrees pinned to immutable commits, and serialized shared repository mutations with owner-aware cross-process resource locks. Purge and bundle-cache recovery refuse to remove repositories with active worktrees.
- Made finding display-ID allocation and insertion atomic to prevent collisions between concurrent writers.

### Upgrade notes

Both `--review-concurrency` (`PIR_REVIEW_CONCURRENCY`) and `--project-review-concurrency` (`PIR_PROJECT_REVIEW_CONCURRENCY`) default to `1`, preserving serial execution. Raise both for same-project parallelism; `2/2` is the recommended first rollout. These limits control admitted runs, not model requests: verifier concurrency and review angles can multiply provider traffic and cost.

Admission is process-local and queued work is not durable. Do not share state, repository, or config volumes between multiple serve instances. An orphaned repository `.break` mutex is never reclaimed automatically; stop the related processes and confirm none are running before removing the named file manually.

两个并发上限默认均为 `1`，保持原有串行行为；同项目并行需同时调高，首次灰度建议从 `2/2` 开始。它们限制准入运行数而非模型请求数，请留意验证并发和评审角度带来的流量与费用放大。准入队列仅存在于进程内，不支持重启恢复；多个 serve 实例不得共享状态、仓库或配置卷。遗留的 `.break` 互斥文件不会自动回收，需停止相关进程并确认无进程运行后，才可手动删除报错中指明的文件。

## v0.8.0 - 2026-11-24

### Highlights

- Added `--model-timeout <seconds>` to set a model request timeout per task, including reviewer and verifier requests. It is not a whole-run deadline.
- Updated the Pi coding-agent SDK, TypeBox, and Undici. The minimum supported Node.js version is now 22.19.0.
- Updated the web UI's DOMPurify dependency to 3.5.0 to address security advisories.

### Upgrade notes

The Docker image now bundles CodeGraph 1.6.4. Older indexes remain readable, but obtaining the updated extraction engine's parsing improvements requires a manual full rebuild: run `codegraph index <path>` with CodeGraph 1.6.4, replacing `<path>` with the repository path whose index you manage. Incremental `codegraph sync` does not re-extract unchanged files, and upgrading the image does not automatically rebuild user-managed indexes.

Docker 镜像现已内置 CodeGraph 1.6.4。旧索引仍可读取，但需使用 CodeGraph 1.6.4 手动运行 `codegraph index <path>` 全量重建，才能获得新版解析改进；`<path>` 是你管理的仓库路径。增量 `codegraph sync` 不会重新提取未修改的文件，升级镜像也不会自动重建用户管理的索引。
