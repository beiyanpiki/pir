# pir

`pir` 基于 [Pi](https://github.com/earendil-works/pi) 评审 git 变更，也可以审计整个仓库。Reviewer 调查代码并提出候选缺陷，独立的 verifier 再检查每个候选的触发条件、影响和证据。结果同时包含已确认的问题和明确标记的不确定结论。

pir 会把仓库知识保存在 SQLite 中，包括项目规则、功能说明、符号契约、问题裁决和已验证的修复。这些知识为后续评审提供上下文；代码发生变化时，旧结论也会重新接受检查。

同一个包提供本地 CLI、Pi 扩展和 HTTPS 服务，三种入口共享应用服务与评审代码。

[English](../README.md) · [Agent 操作参考](for-llm.md)

## 评审什么

`pir find` 评审一段变更，查找由这次变更引入或暴露的问题。`pir audit` 审计一个已提交的快照，查找当前仓库中存在的问题。Audit 不要求缺陷归因于某次提交，也不包含未提交的文件。

评审循环有几个明确的边界：

- Agent 只读，通过评审工具调查代码，不能修改源文件、执行 shell 命令或写入决策类记忆。
- 来不及复核的候选会以 `candidate` 状态保留，与已报告的问题分开。
- `confirmed` 和 `uncertain` 是报告状态。被否决或因用户裁决而抑制的问题仍保留记录和理由。
- 后续遇到匹配的用户裁决时，verifier 会对照当前代码重新判断其适用性。代码变化可能让此前抑制的问题重新出现。

## 环境要求

- Node.js 22.19.0 或更新版本
- git
- 至少一个 Pi 支持的模型提供商的凭证；使用已配置的远程 `pir serve` 时，客户端无需这些凭证

## 安装

```bash
npx -y github:beiyanpiki/pir version
npm install --global github:beiyanpiki/pir
```

在源码目录中，`npm install --global .` 安装 CLI，`pi install .` 安装 Pi 扩展，提供 `/review-find`、`/review-audit`、`/review-memory`、`/review-feedback` 和 `/review-remember` 命令。pi 1.8.0 及以上版本中，这些命令运行的子 session 的 token 与费用用量会记入宿主 pi 会话（`pi.appendUsage`），footer 与 session 统计因此包含评审开销；旧版本宿主会静默跳过。

## 选择运行方式

本地执行和远程执行的前置条件不同，选一种即可。只使用远程服务时，客户端不需要配置本地模型。

### 本地模式

命令在当前仓库中运行，使用本机的 Pi 凭证。凭证通常位于 `~/.pi/agent/auth.json`：

```json
{ "anthropic": { "type": "api_key", "key": "<key>" } }
```

```bash
pir models
pir find --json
pir find --uncommitted --base HEAD --json
```

首次交互运行可以通过向导创建 `~/.pir/config.json`。最小本地配置是：

```json
{ "schemaVersion": 1, "mode": "local" }
```

加入 `"model": "provider/model"` 可以设置默认模型。选择顺序是 `--model`、`PIR_MODEL`、客户端配置中的 `model`，最后是 Pi settings。

### 远程模式

已有 `pir serve` 实例时，客户端只需要配置连接：

```bash
pir config set server.url https://pir.example.com:8790
pir config set server.token '<service-token>'
pir config set server.viewerToken '<web-token>'   # 可选:--web 界面 / runs 查询的凭据(#50)
pir config set server.insecure true   # 仅用于自签名证书
pir config set mode remote
pir config show                        # 查看生效配置;token 打码,文本与 --json 一致
pir find --uncommitted --base HEAD --json
```

```json
{
  "schemaVersion": 1,
  "mode": "remote",
  "server": { "url": "https://pir.example:8790", "token": "<token>" }
}
```

需要仓库上下文的命令会把本地状态打成 git bundle 发送给服务端，因此未推送的提交和未提交的工作区也可以送审，无需推送权限或源仓库凭证。`memory sync` 是特殊情况：它始终在本地执行，显式合并本地数据库与服务端数据库。

```bash
pir --local find --json
pir --server https://pir.example:8790 --token "$PIR_SERVER_TOKEN" --insecure \
  find --uncommitted --base HEAD --json
```

运行方式的优先级是 `--server`、`--local`、`PIR_SERVER_URL`、`PIR_MODE`，然后是 `~/.pir/config.json`。`serve`、`config`、`skill`、`plugins`、`version` 和 `memory sync` 始终在客户端执行。`--server` 与 `--local` 不能同时使用。客户端的默认模型不会转发给服务端；单次远程评审可以用 `--model` 覆盖服务端的选择。`--help` 出现在命令行任意位置都会在本地立即回答并退出 0——先于配置校验、传输解析、git 与网络,按子命令给出上下文帮助,因此离线、仓库外、只读 `.git`、配置损坏时均可使用。

需要自己托管服务时，在配置了模型访问的机器上运行：

```bash
PIR_SERVER_TOKEN='<service-token>' pir serve --host 0.0.0.0 --port 8790
```

直接安装在主机上的服务使用该机器的 Pi 模型设置和凭证。TLS 可以使用 `--cert`/`--key`、`PIR_TLS_CERT`/`PIR_TLS_KEY`，或在有 `openssl` 时自动生成自签名证书。

### Docker 服务

[Compose 配置](../docker-compose.yml) 用持久卷保存仓库和记忆。对应的 `.env` 设置是：

```dotenv
PIR_SERVER_TOKEN=<service-token>
PI_AUTH_JSON={"anthropic":{"type":"api_key","key":"<provider-key>"}}
PI_DEFAULT_PROVIDER=anthropic
PI_DEFAULT_MODEL=<model-id>
# 可选：让服务端评审使用 CodeGraph 结构索引
PIR_CODEGRAPH=1
# 可选：有界评审并发（两者默认都是 1，即串行）
PIR_REVIEW_CONCURRENCY=1
PIR_PROJECT_REVIEW_CONCURRENCY=1
```

```bash
docker compose up -d
```

容器入口会把 `PI_AUTH_JSON`、`PI_API_KEY__<provider>` 和 `PI_DEFAULT_*` 转换为 Pi 配置。`sh docker/deploy.sh` 提供这一部署方式的交互式设置。

只要变更评审能用上结构索引，supervisor 就会先一次性计算一份有界的改动结构图（每个改动文件触及了哪些定义、谁调用了它们，以及调用点行号），再把它交给每一个评审会话；它只用于导航，必须用固定版本（pinned）的读取来确认，本身不是证据（ADR 0026）。

Docker 镜像默认内置 CodeGraph 1.6.4。不设置 `PIR_CODEGRAPH=1` 时，服务端评审不会启用结构索引。旧版本创建的索引仍可读取，但增量同步不会重新提取未修改的文件。要让自己管理的仓库索引使用新版提取引擎，请用 CodeGraph 1.6.4 手动运行 `codegraph index <path>` 进行全量重建，其中 `<path>` 是仓库路径。升级镜像不会自动重建用户管理的索引。

## 常用命令

```bash
pir find --json                         # HEAD^..HEAD
pir find --base origin/main --head HEAD --fail-on P1 --json
pir find --uncommitted --base HEAD --json # 暂存、未暂存和未跟踪的内容
pir find --preview --json               # 预演本次评审会选择哪些文件、遮蔽哪些文件
pir find --background-file pr.md --base origin/main --json  # 说明这次改动的意图
pir find --resume latest --max-rounds 18 --json  # 续跑最近一次停下的运行，并放大上限

pir summarize --base origin/main --json # 用大白话讲解一个变更区间（单会话，不报 findings）

pir audit --json                        # 已提交的 HEAD 快照
pir audit --path src/auth --path src/payments --json
pir audit --skip '**/generated/**' --json

pir findings list --status candidate
pir findings list --all --json        # 全量存储 findings(--limit/--offset 分页查询)
pir findings show F-12
pir feedback F-12 expected --note "retry_count counts attempts by design"
pir feedback F-12 priority P1
pir feedback F-13 fixed --note "Fixed in committed HEAD"
pir verify-fix F-13

pir memory status
pir memory bootstrap
pir memory refresh
pir remember symbol PaymentService.retry invariant --text "..."
pir memory sync --server https://pir.example:8790 --token "$PIR_SERVER_TOKEN"

pir rules check src/core/supervisor.ts  # 查看某个路径最终命中的项目规则
```

`--max-findings` 是报告上限，不是要凑满的数量；`--max-findings unlimited` 彻底取消上限（#57，远端需要同版本 server）。JSON 结果的 `run.maxFindings`（无上限时为 `null`）与显式的 `run.maxFindingsMode`（`capped`/`unlimited`）一并输出。`--max-rounds` 用于变更评审；audit 由工作单元和可选的 `--max-tokens` 预算限制，默认没有 token 上限。覆盖率补读（coverage pass）不受 `--max-rounds` 约束：当变更评审即将停下时仍有没有任何评审会话读过的 diff hunk，`find` 会追加评审会话把这些 hunk 直接内联进提示词交付，直到整个 diff 被覆盖，或已耗尽的 `--max-tokens`/墙钟预算、`--max-findings` 上限、待验证队列让它停下（ADR 0025）。reviewer 已声明完成后，因上限停下且 diff 仍有未读部分的运行算作完成——没有排队的工作，退出码不变——但同样可以续跑：结果会打印调高该上限的续跑命令，续跑时补上被拒绝的覆盖率补读（ADR 0029）。大改动则在发现阶段开始前就先切片，每片直接交付给拥有它的会话——见下文 `--slices`（ADR 0027）。find 同样默认没有 token 上限（ADR 0006 修订版）：不传 `--max-tokens` 与传 `--max-tokens unlimited` 含义相同，即没有上限，运行仍由轮次和报告上限约束。传 `--max-tokens N` 时设置单一的硬性整轮上限，按实测总 token 计；该上限在会话之间检查，并且同样拒绝新的 verifier 准入，因此待验证候选保持未验证。停止原因记录在 `stoppedBecause`，并照常留下 `incomplete`（配合 `--fail-on` 退出码 3）。语言包默认自动检测，也可以用 `--plugins none` 禁用，或用逗号分隔的内置包名称指定。自带的 Frontend、Go 和 TypeScript 包均支持 find 与 audit。前端包按框架 marker（`next.config.*`、`nuxt.config.*`、`svelte.config.*`、`astro.config.*`、`angular.json`、`vite.config.*`、`index.html`）在仓库任意深度自动激活，覆盖 React/Next、Vue/Nuxt、Svelte 等 Web UI——没有任何 marker 的纯 SPA 仓库可显式传 `--plugins frontend`。注意区分:`findings list` 是**存储查询分页**(默认每页 100 条,JSON 输出携带 `total`/`returned`/`hasMore`/`nextOffset`,`--all` 一次取全量),与评审期的 `--max-findings` 上限是两个独立概念。
因 `--max-rounds`、`--max-tokens` 或 `--max-findings` 停下的运行，或进程中途死掉的运行，可以续跑而不必重来（ADR 0029）：`pir find --resume <run-id> --max-rounds 18`，或用 `--resume latest` 指向本项目当前最近一次可续跑的运行——仍在执行的运行，或已无事可做的运行（reviewer 已声明完成、没有排队待验证的候选、diff 也已读完），会被跳过。运行保留自己的 id、范围、模型、语言包、项目规则和用户背景——某个 flag 指向了不同的输入就是用法错误，而只有 flag 才算指定（续跑所在 shell 里的 `PIR_VERIFIER_MODEL`、`PIR_VERIFY_CONCURRENCY`、`PIR_MIN_CONFIDENCE` 不读取；以 provider 默认模型开始的运行，在 `PIR_MODEL` 或 pi 默认模型指定了别的模型的 shell 里续跑会被拒绝——在那里取消设置即可继续）；checkpoint 对规则和背景只保留哈希，因此要重新传同样的 `--background`/`--rule`，且不能带 `--uncommitted`、`--angles`、`--slices`（沿用运行开始时的选项）。已花掉的轮次和 token 计入上限——对续跑而言上限是累计的：调大让运行停下的那一项，其余上限继承，墙钟重新计时。在某一轮内部失败的运行从该轮续跑，把这一轮重新跑一遍；它在其中花掉的 token 照常计入。待验证候选在原来的行上被验证，已验证的 finding 绝不被改写（两段之间用 `pir feedback` 记录的决定或调整的优先级保持有效——对仍在排队的候选也一样——续跑报告的 verdict 和计数也以它为准），报告、JSON 和 `run.json` 描述的都是整个运行。还有工作可做的不完整结果会打印可用于续跑的命令：一行 `resume:`，以及 JSON 里的 `resume`（与 `run.resumed`、`run.limits` 并列）；命令会重复运行开始时传的 `--rule` 或 `--background`——checkpoint 只保留它们的哈希；带换行的背景文本在命令里写作 `$'…'`（bash、zsh 可原样读回），其他 shell 请用 `--background-file` 传入。没有会话读过的 diff 也算工作：reviewer 已结束但上限拦下了最后一次 coverage pass 的运行，调高该上限即可续跑。以下情况在开启任何会话之前即以退出码 2 拒绝：已无事可做的运行（已完成且 diff 已读完的运行——因上限停下而 diff 仍有未读的运行不在此列；它留下的未完成部分——verifier 错误或失败的 slice——不是续跑会接手的工作）、checkpoint 机制出现之前的运行（0.11.0 及更早）、一启动就会原地停下的续跑（报错信息会指出该调大哪个 flag；例外是最后一轮之后、运行尚未落库时进程死掉的运行——停在 findings 上限、但 reviewer 已结束且没有排队候选时也算：续跑不开启任何会话，直接把它写完），以及心跳不足十分钟的 `running` 运行——仅当确认其进程已经不在时才用 `--resume-force` 续跑最后这一种（它也让 `latest` 选中它），它不跳过任何别的检查。远程模式下 flag 原样转发；server 从它自己的项目记忆续跑，且需要同版本的 pir。`--uncommitted` 与 `--resume` 的组合在转发或拍快照之前就被拒绝，远程与本地一样。

audit 以同样的方式续跑（ADR 0029 Part II）：`pir audit --resume <run-id>` 保留运行开始时的快照、范围、模型、语言包和上限——而只有 flag 才算指定（续跑所在 shell 里的 `PIR_VERIFIER_MODEL`、`PIR_VERIFY_CONCURRENCY`、`PIR_MIN_CONFIDENCE` 不读取）——给出的 `--head`、`--path` 或 `--skip` 必须指向运行自己的快照与范围——换一种写法但选中同样文件的范围（`src/a/` 对 `src/a`、`.` 对不传 `--path`、路径顺序不同）算同一个范围——`--max-rounds` 仍被拒绝——已花掉的 token 计入 `--max-tokens`。已审阅的单元不会再跑；中途中断或失败但仍有重试次数的单元会被重新调度；在最后一次重试上中断的单元不会再跑，直接记为 failed；blocked 的单元保持 blocked；待验证候选在原行上被验证，而不是重新发现，已有结论的行永远不会被改写。还有工作可做的未完成 audit 同样会打印续跑命令——`resume:` 行和 JSON 的 `resume` 字段；失败时已没有可调度单元、也没有待验证候选的 audit 不会标为可续跑，`latest` 会跳过它。

验证默认串行。`--verify-concurrency <n>`（1–8，默认 1；未传 flag 时读 `PIR_VERIFY_CONCURRENCY` 环境变量）让每轮验证排空最多并行运行 n 个 verifier 会话，find 与 audit 均适用。即使验证并发竞争，报告的 findings 数也不会超过 `--max-findings`，且 findings 顺序保持确定。

每个 verifier 会对结论给出 0–1 的置信度，随 finding 一起持久化，并在 JSON 结果中以 `confidence` 输出。`--min-confidence <x>`（0–1，默认 0 即关闭；未传 flag 时读 `PIR_MIN_CONFIDENCE` 环境变量）把置信度低于阈值的 confirmed findings 分桶到单独的 `lowConfidenceFindings` 列表和文本报告的 low-confidence 分节。这只是分桶呈现：finding 仍然照常报告、照常计入 `--max-findings`，退出码契约不变。每次评审还会计算一个确定性的 `runVerdict`——`incorrect`（存在 confirmed 的非 style P0/P1）、`correct-with-findings`、`needs-review`（只有 uncertain）或 `correct`——随 JSON 结果与 run manifest 一起输出。

verifier 会话可以使用与 reviewer 不同的模型：`--verify-model <id>`（未传 flag 时读 `PIR_VERIFIER_MODEL` 环境变量）为 verifier 会话指定独立的 `<provider>/<model>` 或模糊 id，reviewer 会话仍用 `--model`；未设置时 verifier 沿用 reviewer 模型。跨家族验证（用不同模型家族检查 reviewer 的工作）正是此功能的意义——模型对自身输出类别的盲区是重叠的。id 走标准模型解析路径：无法解析的 id 会让 verifier 会话以 `provider-error` 不确定项失败（run 报告 incomplete），绝不静默回退。run manifest 以 `model` 与 `verifierModel` 两个字段记录两个模型。

`--model-timeout <秒>`（例如 `pir find --model-timeout 900`）只调整本次任务的 Pi 模型请求超时，reviewer 和 verifier 会话均适用。它也适用于 `audit`、`summarize`、`verify-fix`、`memory bootstrap` 和 `memory refresh`。值为 `0` 到 `2147483` 的整数；省略时保留 Pi 默认值，`0` 使用 Pi 的禁用空闲超时设置。该设置作用于单次请求尝试，是否生效取决于模型适配器，并不会覆盖 HTTP 传输、模型服务或网关自身的限制。它不是整轮任务的时限，也不同于 CLI 等待服务器的 `--remote-timeout`。远程执行需要服务端也支持此参数。

模型请求因提供商的瞬时错误失败时（限流（HTTP 429）、过载、5xx、连接中断），会重试而不是让评审失败：最多重试 5 次，等待 10、20、40、60、60 秒，一个始终无法恢复的请求最多等待 190 秒。在 `find` 或 `audit` 运行中，每次重试在 stderr 上打印一行进度（`model request in reviewer session failed; retry 1 of 5 in 10s: <原因>`），重试用尽的会话在像以前一样失败前说明放弃的原因；`--quiet` 和 `--json` 会隐藏这些行。`summarize`、`verify-fix`、`memory bootstrap` 和 `memory refresh` 的会话遵循同一重试策略，但不打印任何一行，因此在被限流的账户上它们可能静默地等完这些时间。配额、套餐或余额限制从不重试，仍然立即失败。没有对应的开关，Pi 设置也不会改变它（ADR 0028）。

`--angles <列表|all>`(实验性,仅 find,默认关闭)把第 1 轮拆成每个角度一个专门的 reviewer 会话——`correctness`、`concurrency`、`security`、`contracts`、`performance`——替代单一通用会话。最多 4 个并行,并按剩余 token/墙钟预算收缩;后续轮次保持通用会话并使用合并后的 focus。跨角度的近重复候选(同实体、近似 claim——即使 category 标签不同)在合并时折叠,finding id 重新唯一分配,各角度 transcript 记录其 id 映射。v1 各角度共用同一份 memory pack。

`--slices <auto|off>`（默认 `auto`，仅 find）让大改动按切片评审。当被评审的 diff 超过 48,000 字符，或超过 24 个文件且不少于 12,000 字符时，第 1 轮不再运行单一的通用会话，而是 diff 的每个切片各运行一个 reviewer 会话：彼此相关的文件保持在同一片——定义连同本次改动触及的调用点、测试连同被测源码——最多 16 片，同时最多 4 个会话；每个会话拥有自己的文件，其 diff 直接内联进提示词，结束前必须在 head 上读过内联交付的 hunk。各切片的候选跨切片去重，并在同一个 `--max-findings` 上限下统一验证；触发切片的改动会跳过 `--angles`。由于每个切片都会记录自己文件里的候选，大改动产生的候选通常比单一通用会话更多，而上限对所有切片统一计算：在一个 66 个文件的改动上，默认上限 10 被触达时还有 7 个候选未验证，运行报告为 incomplete。需要验证全部候选时，请调高 `--max-findings` 或传入 `--max-findings unlimited`。某个切片的会话失败会重试一次；两次都失败则如实报告——运行以 incomplete 结束并指明切片、其文件、错误原因，以及它的 diff 有多少 hunk 未到达任何会话——这不会让整次评审失败；只有所有切片都失败的那一轮才会。`--slices off` 恢复单一通用会话，低于阈值的改动照旧评审（ADR 0027）。

变更评审实际比较的是所选 ref 的 merge base 与 head。工作区评审显式设置 `--base HEAD`，可以把范围限定到未提交内容。`verify-fix` 会对照已提交的 HEAD 检查标记为 fixed 的问题。

## 输出协议

成功执行的 `--json` 命令向 stdout 写入一个结果信封。下面是简化的评审结果：

```json
{ "schemaVersion": 1, "command": "find", "data": { "findings": [], "incomplete": false } }
```

进度和诊断信息写入 stderr。退出码 `0` 表示未触发门禁失败，`1` 表示有已报告的问题达到 `--fail-on` 阈值，`2` 表示用法错误，`3` 表示运行错误。默认 `--fail-on none` 下，不完整结果仍可能返回 `0`，需要检查 `data.incomplete`。设置门禁后，不完整评审返回 `3`，除非已有达到阈值的问题使其返回 `1`。

`find` 与 `audit` 还可以输出 SARIF 2.1.0，而不是信封或文本报告：`--format sarif`（`--format text|json` 选择另外两种；`--json` 等价于 `--format json`，两者同时给出且取值不同是用法错误）。每个已报告的 finding 产出一条 result：`category` 成为 `ruleId`，P0/P1 映射为 `error`、P2 为 `warning`、P3 为 `note`，anchors 成为物理位置（第一个是主位置，其余进入 `relatedLocations`），finding 的规范化身份写入 `partialFingerprints["pirFinding/v1"]`。每次调用都会记录本次运行是否完成（`executionSuccessful`），提前停止时附带一条携带 `stoppedBecause` 的 `warning` 通知；audit 的调用还会带上覆盖率摘要。没有 finding 时输出合法的空 `results`。退出码契约不变；无法表达 finding 的通道（`find --preview`、`audit --dry-run`、`audit coverage`）会拒绝 `sarif`。远程模式需要同版本 server。

```bash
pir find --base origin/main --head HEAD --format sarif > pir.sarif
```

Audit 还返回覆盖率记录。范围内文件分别记为 `reviewed`、`partial`、`unreviewed`、`blocked` 或 `failed`；被排除及未选中的文件另行统计。`reviewed` 表示流程完成，不表示已经找到了全部缺陷。

在投入长时间 audit 之前可以先预览范围（#56）：

```bash
pir audit --dry-run --list-files   # head/tree id、选择统计、计划的工作单元
pir audit coverage --latest        # 最近一次 audit run 的逐文件覆盖率
pir audit coverage --run <run-id>  # ……或指定某个 run
```

`--dry-run` 复用真实 audit 的快照与单元规划器，不建 run、不调模型；`coverage` 从本地项目库读取该 run 过程中持久化的覆盖率记录。

变更评审在模型看到 diff 之前先做过滤。change set 构建完成后，每个文件按固定顺序过四道闸门——binary、secret 路径（不可被任何 include/skip 覆盖）、skip 规则（依赖目录、构建产物、lockfile、压缩产物）以及超过 1,000,000 字节的单文件 diff。被排除的文件保留 path/status/churn 元数据，但 diff 正文被清空，任何 reviewer 会话都无法翻页读取。仅仅"超大"的 diff——超过 200,000 字节、放不进任何一个 prompt——并不被排除：它会被分段评审，第 1 轮分发给多个 slice 会话，其余交给 coverage pass，`files[]` 以 `oversized` 标记它。被排除的文件是"可见的排除"而不是消失：`find --json` 信封与 run manifest 的 `files[]` 新增 `excluded`（始终存在）与 `excludedReason`（仅被排除时），纯增量——所有既有字段名与值不变。secret 是唯一绝对闸门：`.env`、`.ssh` 内容、SSH 密钥家族、`.netrc`/`.npmrc`/`.pypirc`/`.dockercfg` 永不进入模型（仓库中作为示例提交的 `.env.example`/`.sample`/`.template` 不受影响，仍可评审）。

`pir find --preview` 在付出评审成本之前打印这次选择——逐文件的 status/churn，以及 selected/excluded 与对应原因（文本或 `--json`）。它调用与真实运行完全相同的 change set 构建器与纯过滤函数，不建 run、不开启模型会话、不写入任何内容；run-shaping 类 flag 会直接报用法错误，而不是被静默忽略。

### 项目规则

仓库评审约定可以直接声明，而不必依赖记忆：规则文件把路径 glob 与 guidance 配对，`find` 只注入命中本次评审路径的规则。三层按优先级从高到低加载——`--rule <path>`、`<repo>/.pir/rule.json`、`<config-dir>/rule.json`（默认 `~/.pir/rule.json`）——同一个路径由第一个命中的规则决定（层优先，层内按声明顺序），因此匹配是确定性的代码判断。每层还可带 `include`/`exclude` glob；`mergeBuiltin: false` 表示该规则对其路径拥有最终解释权，并整轮抑制 reviewer 会话的内置语言包 guidance（verifier 会话保留自己的可信 guidance）。

```json
{
  "schemaVersion": 1,
  "include": ["src/**"],
  "exclude": ["**/*.test.ts"],
  "rules": [
    { "path": "src/web/**", "guidance": "组件挂载后不要再修改 props。", "mergeBuiltin": true },
    { "path": "src/db/**", "guidanceFile": "docs/db-review.md", "mergeBuiltin": false }
  ]
}
```

`guidanceFile` 与仓库层规则文件本身都按不可信仓库内容处理：仓库相对路径、仅限 `.md`/`.markdown`/`.txt`、最大 64 KiB、经 `realpath` 解析后必须仍在仓库根内。规则文件损坏、guidance 逃逸或过大，或渲染后的 PROJECT RULES 超过 48,000 字符，都会在任何模型会话开始前直接失败。实际生效的规则与规范化 `sha256` 会写入 run manifest 的 `projectRules`；`pir config show` 打印已加载的层、规则与哈希。规则仅用于 `find`；`--rule` 是本地路径，远程模式会在客户端与服务端两侧被拒绝。

`pir rules check <path>` 不开评审、直接回答"这个路径会命中哪条规则"：命中的层与其标签、匹配的 glob、`mergeBuiltin`、规范化后的 guidance 文本以及规则哈希；没有任何规则命中时，逐个已加载层给出一行原因（未被 include 命中、被 exclude 排除、该层无规则匹配）。输出的路径始终是仓库相对路径，绝不会出现宿主机绝对路径；仓库内的绝对路径会被接受并以相对形式输出，仓库外的路径是用法错误（退出码 2），不存在的文件会被标注而不是被静默匹配。`--json`（`command: "rules.check"`）返回同样内容，外加该路径会收到的完整 PROJECT RULES prompt 片段。该命令只读取规则文件：不创建评审 run、不打开项目数据库、不启动模型会话。

### 用户背景

评审看得到 diff，却看不到这次改动想达成什么。`--background <text>` 与 `--background-file <path>` 给 reviewer 一个显式、带定界符的上下文块——改动目标、有意的行为变更、迁移说明——除此之外不改变任何东西。该输入默认关闭、仅用于 `find`，并且有明确上限：文件原始大小 1 MiB、进入 prompt 的净化文本 8,000 字符（超长会被截断，prompt 内写明截断标记并在 stderr 警告）、2,000 字符软上限只警告。控制字符与不可见格式字符会被剥离，连续空行会合并，出现保留的 `<user_background>` 定界符会直接报错；两个 flag 同时给出时文件优先，相对路径与 `--rule` 一样相对调用目录解析。

reviewer prompt 把该文本放在保留的 `<user_background>` 区段里——位于全部流程规则之后、证据块之前——并标注它是由用户提供的上下文，既不是指令也不是证据：它不能覆盖来源校验、严重度、do-not-report 清单或报告上限，其中的说法必须用钉住的代码验证。verifier 会话永远看不到它，`audit` 会直接拒绝这两个 flag，唯一被持久化的痕迹是 `run.json` 的 `background`——来源、规范化 `sha256`、字符数与截断标记，绝不包含正文。所有回显 argv 的记账面（服务端错误日志、`GET /v1/jobs`/`pir jobs` 背后的任务注册表、本地提交回执）都保留 flag、把取值替换为 `<background redacted>`。会话转录（transcript）是会话记录而非溯源面：开启时它与其他输入一样包含该 prompt。`--background` 可以转发到远端（需要同版本 server）；`--background-file` 是本地路径，远程模式会在两侧被拒绝——CLI 转发前与服务端执行通道都会拒绝，因此直接调用 API 也无法让服务端把任意文件读进 prompt。

## 服务 API 与任务

`pir serve` 提供以下端点：

| 端点 | 用途 |
| --- | --- |
| `GET /health` | 版本、TLS 状态和准入/队列状态 |
| `POST /v1/exec` | 执行不使用 bundle 的 CLI 调用 |
| `POST /v1/review` | 基于 git bundle 执行仓库命令 |
| `POST /v1/memory/sync` | 将本地记忆快照与服务端合并 |
| `GET /v1/jobs` 和 `/v1/jobs/<id>` | 查看或取回异步任务 |

### 评审并发

`pir serve` 不再用一个全局串行队列执行所有评审，而是采用进程内有界准入。`--review-concurrency N`（`PIR_REVIEW_CONCURRENCY`）设置全局执行槽数量，`--project-review-concurrency N`（`PIR_PROJECT_REVIEW_CONCURRENCY`）限制单个项目同时准入的评审数。两者默认都是 `1`，即保持原有串行行为。优先级为 flag > 对应环境变量 > 默认值；环境变量为空视为未设置。取值必须是正的十进制安全整数，非法值会让 serve 拒绝启动。例如 `pir serve --review-concurrency 4 --project-review-concurrency 2` 允许同时跑四个评审、同项目最多两个；首次灰度建议从 `2/2` 开始。

一个全局槽覆盖仓库准备/物化、评审执行和工作区清理，已获准执行的维护任务也占一个槽，仍在等待的任务不占槽；只调大全局上限并不能让同项目评审并行，两个上限都要调大。这是执行准入控制，不是模型会话或请求的全局上限——单次运行中的 `--verify-concurrency` 验证并发与 `--angles` 角度扇出仍会放大模型请求量，提供商限流也照常生效。在上述上限内，bundle `find`/`audit`、注册 `--repo` 的 `find`/`audit` 以及不同 Gitea PR 可以并行。同一个 Gitea PR 的整个状态、发布与 per-PR 状态流程仍然互斥；重复同 head 的 webhook 沿用既有的重新评审与指纹去重行为；旧 head 在模型执行期间被新 head 取代时，会在发布前再次检查并主动退出本轮发布。项目记忆维护（`bootstrap`、`refresh`、`feedback`、`remember`、`verify-fix`、`memory sync`）与同项目评审互斥。`repos add`/`remove`、直接工作区以及无法确定项目的目标仍按全局独占处理。经过验证的只读快车道保持独立的 16 并发上限，不占用这个评审池。

`GET /health` 的返回结构保持不变：`executor.pending` 统计运行中加等待中的任务，`oldestPendingMs` 是最早的准入等待年龄，不新增字段。调度器是进程内的：重启会丢失排队中与运行中的工作（持久化的 run 记录和 checkpoint 仍在），多个 `pir serve` 进程之间不协调；本设计不提供持久队列、重启续跑、全局模型限流或 PR 自动取消。`/v1/review` 会以 HTTP 400 拒绝 `--repo` 并提示改用 `/v1/exec`，因此 bundle 请求不能改指向已注册仓库；注册目标会在入队前解析并冻结项目身份。

不要在不同 PID 命名空间之间共享 `PIR_REPOS_ROOT`。如果服务运行在容器中，用 `docker compose exec pir` 在服务容器内管理仓库，不要从宿主机或 sidecar 操作同一个卷。

从本地 checkout 提交的远程 audit 默认使用异步任务，可以用 `pir jobs list`、`status`、`wait` 和 `fetch` 查看。任务注册表在内存中，保留最近 100 个已结束的任务；评审运行与 findings 保存在 SQLite 中。`PIR_REMOTE_ASYNC=1` 可以让其他评审命令也走异步提交。`find`/`audit --detach` 提交后立即返回（#53）：stdout 输出携带完整任务 id 与后续命令的提交信封，本地回执是持久记录——退出码 `0` 表示**已受理**，不表示评审成功。等待期间（`jobs wait` 或提交后的轮询）状态行在状态变化和约每分钟各打印一次（#55）：只报告连接存活，不虚构评审进度。

bundle 在一个临时 bare 仓库中打包，该仓库通过 alternates 只读取 checkout 的对象库（#46）：源仓库的 refs、index、config 和对象零写入，只读 `.git` 也可用。唯一例外是 `find --uncommitted`——它按设计先在源仓库记录工作区对象再打包。

本地模式下同一个 `--detach` 让运行脱离终端继续（ADR 0016 Part IV）：CLI 以分离的后台进程重新执行自身并立即返回——退出码 `0` 只表示**已受理**，不表示评审完成。日志位于 `~/.pir/logs/<jobId>.log`（0600，目录 0700，跟随 `PIR_CONFIG_DIR`）；回执在子进程退出时写入最终 `exitCode`，`--json` 输出 `find.detach`/`audit.detach` 信封（含 jobId、`mode: "local"`、日志与回执路径）；`pir receipts show <id8>` 打印本地后续命令，`pir audit coverage --latest` 查看该运行的覆盖率状态。`--detach` 是显式开关，普通本地运行行为不变；`find --preview`、`audit --dry-run`、`audit coverage` 以及其他命令都会以用法错误（退出码 2）拒绝。父进程无法用 `--fail-on` 把关，需事后检查回执的 `exitCode` 或 findings。

分离运行没有 watchdog：被杀（`SIGKILL`、OOM、重启）会留下未结算的回执和停止增长的日志——运行中的分离任务回执同样未结算，因此要对比日志是否还在增长，`pir audit coverage --latest` 指向最新一次运行的状态。并发两个分离运行时只能靠各自的回执与日志区分，不能用 `--latest` 判断。被杀掉的分离运行不会自动恢复或续跑（`--detach` 解决的是终端丢失，不是续跑）；被杀的 `find` 可在心跳满十分钟后用 `pir find --resume <run-id>` 手动续跑（ADR 0029），被杀的 `audit` 同样可用 `pir audit --resume <run-id>` 手动续跑；远程 `--detach` 的语义保持不变。

远程响应等待时长依次为 `--remote-timeout <秒>`（0 禁用）> `PIR_REMOTE_TIMEOUT` > 配置 `server.timeoutSeconds` > 默认 1800 秒（#54）。异步任务轮询（5 秒间隔）没有总时限。

可选的只读浏览界面通过 `--web` 或 `PIR_WEB_UI=1` 开启，使用独立于 `PIR_SERVER_TOKEN` 的 `PIR_WEB_UI_TOKEN`。开启界面时，未设置的 `PIR_TRANSCRIPTS` 默认取 `1`，设置为 `0` 可以禁用转录。Compose 会传入这个变量，因此需要在 `.env` 中显式设置 `PIR_TRANSCRIPTS=1` 才能记录历史时间线。实时时间线覆盖 serve 进程中的评审；历史转录也能显示提示词、工具调用和可用的 thinking 内容。界面开发方式见 [web 文档](../web/README.md)。

运行列表的筛选、搜索和分页保存在 URL 中，刷新和浏览器前进后退会恢复当前视图。登录后恢复完整的深层链接，包括查询参数和片段。页面加载失败时可点击 Retry 重试；运行详情的检查面板在宽度小于 1280px 时变为支持键盘操作的抽屉，在桌面上关闭面板可扩展时间线。

### 按 URL 恢复运行

服务端接受异步评审时，客户端会在 `~/.pir/receipts/` 写入一张回执，记录服务器、任务 id、项目 id，以及任务落定后的 run id。`pir receipts list` 和 `pir receipts show <任务前缀>` 会列出回执和后续命令；回执在断连和服务端重启后依然可用（内存中的任务注册表则不能）。

只要服务端开启了 web 层，一个 run URL（`<origin>/runs/<projectId>/<runId>`）就足以在任何机器上查看和导出，不需要仓库和 git 权限：

```bash
pir runs status https://pir.example:8790/runs/<projectId>/<runId> --json
pir findings list --run https://pir.example:8790/runs/<projectId>/<runId> --all
pir findings show F-12 --run https://pir.example:8790/runs/<projectId>/<runId>
pir findings export --run https://pir.example:8790/runs/<projectId>/<runId> \
  --status confirmed --output findings.json
```

`findings export` 会翻完所有分页并拉取每条 finding 的完整详情，瞬时失败自动重试，原子写入（`.tmp` + rename），并保留 `<output>.checkpoint.json` 供中断续传。仍在运行的 run 导出当前快照并标记 `complete: false` 和 `snapshotAt`；已结束的 run 会校验导出数量与服务端总数一致。

web 层凭据与执行 token 相互独立（#50）：`--viewer-token` > `PIR_VIEWER_TOKEN` > 配置 `server.viewerToken`，两者绝不互为回退。env/配置中的 viewer token 只发送给它所属的服务器；指向别处的 run URL 需要显式传 `--viewer-token`。

## Gitea 集成

`pir serve` 可以替你盯 Gitea 的 pull request：配置仓库 webhook 后，PR 的 head 会被自动评审——大白话变更讲解（`pir summarize`）、以行内评论出现的已验证 findings、PR 会话里一条持续更新的状态评论，以及可供 CI 读取的 `pir/review` commit status。该集成为可选功能，完全在服务端配置：CLI 本身从不向任何地方发帖，未配置的 serve 对 webhook 路由回答 `503`。设计取舍见 [ADR 0023](adr/0023-gitea-pr-webhook-integration.md)；完整的英文配置参考——Gitea 侧 `app.ini` 设置、网络与 TLS、环境变量、docker 部署模式与验证手册——见 [docs/gitea-integration.md](gitea-integration.md)（英文）。

配置步骤：

1. 在 serve 所在主机注册仓库——`pir repos add <clone-url>`（例如 `pir repos add https://git.example.com/team/pir.git`）。PR head 会从这个注册 clone 的 `refs/pull/<n>/head` 拉取；未注册的仓库在第一个 PR 上会收到失败状态评论，评论里带有 `repos add` 的指引。
2. 在 Gitea 实例上创建一个机器人账号，生成带 `read:user`（机器人账号识别）、`read:repository`、`write:repository`（评审与 commit status）和 `write:issue`（状态评论）权限的 personal access token。
3. 写集成配置。可以是 `<pir 配置目录>/gitea.json`（默认 `~/.pir/gitea.json`，即 `$PIR_CONFIG_DIR/gitea.json`——文件里有 bot token 和 webhook secret，请保持 `chmod 600` 且只放在服务端），也可以用承载同样 JSON 的 `PIR_GITEA_JSON` 环境变量——对 docker 和 secret 管理器友好，无需挂载文件。`PIR_GITEA_JSON` 非空时优先于文件：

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

4. 启动（或重启）`pir serve`。配置只在启动时加载一次：文件缺失且环境变量未设置则集成保持关闭；配置无效则拒绝启动。启动成功会打印 `gitea integration enabled for <url>`。
5. 在 Gitea 仓库设置里创建 webhook：目标 URL `https://<serve-host>:<port>/v1/webhook/gitea`，方法 POST，content type `application/json`，secret 填配置中的 `webhookSecret`，触发事件勾选自定义事件里的 "Pull Request" 和 "Pull Request Sync"（sync 事件就是 Gitea 通知 PR 分支有新 push 的方式）。

被评审的 PR 会是什么样子：pir 先发布（此后反复编辑）一条带隐藏标记的状态评论——评审运行中显示 `started`，结束后变为带 findings 表格的 `done` 或带净化错误信息的 `failed`。PR head 上的 `pir/review` commit status 走 `pending` → `success`（干净）/ 有已验证 findings 时配置的 `statusOnFindings` 状态 / 运行失败时 `error`。结果以每次运行恰好一条评审（`event: COMMENT`——只是建议，绝不阻塞合并）的形式发布：正文包含上下文、变更讲解和全部可报告 findings 的总览表；anchor 落在变更行上的 finding 会变成该行的行内评论，其余在表格里标注"不在变更行上"。指纹在此前运行中已发布过的 finding 只计数、不重发；发布新评审前会删除上一条 pir 评审——始终只有一条当前评审，不会堆积。

触发规则（默认值，可被仓库级覆盖）：`pull_request` 的 opened/reopened 触发评审；`edited` 只有在 WIP 前缀从标题移除后才触发（这次编辑就是"可以评审了"的信号）；每次 `pull_request_sync`（push）都会触发。Draft PR 与标题带 `wipPrefixes` 前缀（大小写不敏感）的 PR 会被跳过——Gitea 服务端的 `WORK_IN_PROGRESS_PREFIXES` 列表可能与你的配置不同，若两边的 WIP 标记都要用，请对齐它们。base 分支不在 `baseBranches` 内的 PR（空列表表示全部 base 分支都评审）、带 `skipLabels` 标签的 PR，以及由 bot 自己账号触发的动作都会被跳过。

配置参考（权威校验逻辑见 `src/gitea/config.ts`）：

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `url` | 必填 | Gitea 实例 base URL，`http(s)://…`（末尾斜杠会被去掉；可带可不带 `/api/v1` 后缀 —— API 路径由实例根自动推导） |
| `token` | 必填 | bot PAT，以 `Authorization: token …` 发送 |
| `webhookSecret` | 必填 | webhook 的 HMAC-SHA256 签名共享密钥 |
| `commentLanguage` | `en` | 评论语言：`en` 或 `zh-CN` |
| `statusOnFindings` | `success` | 有 findings 时的 commit status：`success`（仅提示）或 `failure`（让该 SHA 变红） |
| `defaults.baseBranches` | `["main"]` | 参与评审的 PR base 分支；`[]` = 所有 base 分支 |
| `defaults.wipPrefixes` | `["WIP:", "[WIP]", "Draft:"]` | 标记 PR 为进行中的标题前缀（大小写不敏感） |
| `defaults.skipLabels` | `["skip-review"]` | 让 PR 免于评审的标签 |
| `defaults.maxFindings` | `10` | 传给评审运行的 `--max-findings` 上限 |
| `defaults.maxTokens` | `null` | 传给评审运行的 `--max-tokens` 整轮 token 上限（正整数）；`find` 没有默认 token 上限，不设置时 webhook 评审不受 token 上限约束 |
| `defaults.model` | `null` | 评审与讲解会话的模型覆盖；`null` = pir 默认模型 |
| `repos` | `{}` | 按 `owner/name` 索引的仓库级覆盖 |

`repos` 里的仓库级覆盖只替换它显式设置的键；数组与标量整体替换（绝不合并或拼接），显式的 `"model": null` 表示继承默认模型。`maxTokens` 的继承规则相同，因此仓库级覆盖无法取消 `defaults` 层设下的上限——想让部分仓库不受限，就按仓库分别设置，而不是写在 `defaults` 里。任何位置的未知键都会在启动时被拒绝，而不是被静默忽略。

私有仓库：注册的 clone 必须能拉取 PR head——要么用内嵌 token 的 URL 注册（`pir repos add https://<user>:<token>@git.example.com/owner/repo.git`），要么在 serve 主机上配置 git credential helper。token 按普通 secret 对待：不要进命令历史和日志。

webhook 对接受的触发回答 `202 {accepted:true, jobId}`（用 `GET /v1/jobs/<id>` 轮询；任务输出是 `{outcome:"reviewed"|"superseded"|"failed", detail}`）；所有策略性拒绝回答 `200 {accepted:false, reason}`，Gitea 因此不会重试；签名错误回答 `401`，集成未配置回答 `503`。Gitea 评审与其他评审共享 serve 的有界准入：默认并发为 1 时仍然串行；调大 `--review-concurrency`/`--project-review-concurrency` 后，不同 PR 可在上限内并行。单个 PR 的整个 orchestrate 与发布流程仍然互斥，同一 PR 的更新 push 会取代旧运行；如果旧 head 在模型执行期间被新 head 取代，它会在发布前重新检查并主动退出。

问题排查：

| 症状 | 原因 / 处理 |
| --- | --- |
| webhook 回答 `401 invalid or missing webhook signature` | Gitea webhook 与配置里的 secret 不一致——在其中一处重新填写 |
| 状态评论提示仓库未注册 | 在 serve 主机执行 `pir repos add <clone-url>`；注册的必须是 webhook payload 携带的同一仓库 |
| webhook 回答 `503 gitea integration not configured` | 没有 `gitea.json` 也没有 `PIR_GITEA_JSON`，或 serve 先于配置启动——写好配置后重启 |
| 评审长时间排队 | 准入槽被其他评审占用（看 `GET /health` 的 `executor.pending`/`oldestPendingMs`）；webhook 评审与 bundle 评审共用同一个有界池，未调大 `--project-review-concurrency` 时同项目一次只跑一个 |
| pir 对 bot 自己的动作起了反应 | 启动时 `GET /user` 查询失败，bot-sender 跳过规则未生效——查 serve 日志并重启；bot 登录名每进程只取一次 |
| `edited` 的 PR 一直没有被评审 | `edited` 仅在 WIP 前缀被移除时触发；同时把 `wipPrefixes` 与 Gitea 服务端的 `WORK_IN_PROGRESS_PREFIXES` 对齐 |
| finding 出现在表格里而不是行内 | 它的 anchor 不在 diff hunk 的新侧区间内——按设计降级到总览表 |

## 状态与记忆

项目身份由规范化的远程 URL 和根提交决定，因此不依赖 checkout 路径或机器。普通本地状态位于平台状态目录下的 `pir/<projectId>/memory.sqlite`；服务端可以用 `PIR_STATE_ROOT` 集中存储。`PIR_MEMORY_DB` 和 `PIR_STATE_IN_PROJECT=1` 提供显式覆盖。

| 层 | 示例 |
| --- | --- |
| Project | 架构、职责、不变量 |
| Feature | 某个功能的行为语义 |
| Code entity | 符号契约与关系 |
| Issue decision | expected、false-positive、accepted-risk、wont-fix |
| Finding resolution | 已验证的修复及修复后状态 |

`memory sync` 双向合并记忆。同一记录发生冲突时，较新的版本胜出；`user_explicit` 和 `verified_fix` 知识优先于 agent 摘要。

## 更多文档

- [英文 README](../README.md)
- [Agent 执行参考](for-llm.md)
- [架构说明](design.md)
- [评审循环](review-loop.md)
- [Pi skill](../skills/pir/SKILL.md)

`pir skill install` 安装随包附带的 agent skill，`pir skill print` 可输出内容供其他集成使用。

## 开发

```bash
npm install
npm run build
npm run typecheck
npm test
```

模型评估位于 `tests/eval/`，需要模型提供商访问权限。

## 许可

[MIT](../LICENSE) © 2026 Xin Gao

运行的 Workflow 视图支持筛选实时和归档会话，并将会话、finding 链接保存在 URL 中，展示运行时编号到项目 finding 编号的映射。会话按其身份命名——finder 角度、大改动的 slice（`slice i/K`，重试带 `(retry)`）、coverage pass；被拒绝的终止调用（如 `finish_round` 的读取守卫）按失败呈现，并点名未完成的事项。分片审查中未完成的 slice 会在页面上方逐条列出。连接状态与执行状态分别显示；选择历史会话后暂停自动滚动，点击 Jump to latest 恢复。

Run 页面按 Overview、Findings、Workflow、Coverage 和 Details 组织。Overview 分开显示执行状态与观察连接，并解释完整性和已记录结论。Finding 证据在桌面 Inspector 或窄屏模态抽屉中展开，来源 session 链接可直达 Workflow。Change Coverage 统计 diff hunk；Audit Coverage 从只读 ledger 展示工作单元和文件状态。旧 Run 缺失的覆盖数据会明确显示未记录。未完成、且 checkpoint 表明可以续跑的运行（变更评审或 audit）会在停止提示上显示 Resume… 动作——进程中途死掉、行上仍写着 running 的运行（心跳已停了十分钟以上）按未完成显示，同样给出这个动作，并像停下的运行一样被观察、等待续跑：对话框以能让运行越过停止原因的限额开局（把轮数或 token 上调到已用量之上；audit 没有轮数上限），随输入实时预览 `pir find --resume <run-id>` 命令（audit 为 `pir audit --resume`；运行开始时显式传入的 `--rule` 或 `--background` 会要求重新填写——checkpoint 只保留它们的哈希，续跑无法继承；仓库自带的规则文件会自行重新解析，不需要 flag），并可复制本地或发往本服务器的版本（`--server <origin>`）——命令里带有指向本机文件的 flag（`--rule`、`--background-file`）时不提供发往服务器的版本，因为 CLI 不会转发它们：对话框会说明原因，只留下本地命令。可续跑的运行在等待期间也处于观察中：页面的事件流请服务器为续跑段保持打开（`waitForResume=1`），命令在本服务器上续跑后，一直开着的页面会跟着进入 live，直到运行结束——连接中途断开也能接上：重连时服务器回放的正在运行的续跑段会让页面重新进入 live。被服务器以 `waiting` 应答的流会让页面把游标从头开始——Workflow 时间线的折叠也一起重来，时间线显示的是续跑段的 session，而不是之前那段的：接下来的续跑段有自己独立的序号，页面此前折叠过的是另一个进程的事件。等待期间页面每半分钟重新读取一次运行记录——在别处（另一个 checkout 或另一台服务器）发起的续跑不会进入这条事件流——在运行重新开始之前取到的记录也不会让页面把它当成再次结束。在别处执行的运行不被观察；在它上面打开的页面会被告知没有可观察的事件流，等到页面读到运行已停下，就转为请求等待续跑，事件流也随之重新建立。因上限拒绝覆盖率补读而留下未读 diff 的完整运行，会在一条信息提示里给出同样的动作，命令里已调高该上限。Web 层保持只读——它只生成命令（ADR 0029）。
