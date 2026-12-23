# 控制器、Web 面板与任务操作（当前实现）

本页描述仓库中已经存在、可以检查或运行的行为。它是使用说明，不是验收报告；未实现或未验收的能力继续在状态和响应中如实报告。

## 1. 当前能做什么

| 能力 | 当前状态 | 说明 |
|---|---|---|
| DSH 插件加载与运行时准入 | 可用（受环境证据约束） | 注入 `dgaRuntime`、`dgaController`；启动时若配置了 `DGA_RUNTIME_MANIFEST` 会自动重新做本地 attest，不会自动接受新指纹或把缺失证据变成 trusted。 |
| 开放 Issue 自动收件与人工审核 | 已实现；默认关闭 | `issueIntake.enabled=true` 后由同一控制器有界轮询显式配置仓库，写入 SQLite `issue_inbox` 并按仓库/编号去重。接受只创建 `planned` 任务，忽略只改本地队列；不自动运行模型、回复或关闭 Issue。 |
| 持久化任务、审批、事件、检查、评审与效果回执 | 可用 | `TaskService` 通过 SQLite 账本读写；CLI 和面板共用同一服务。 |
| 人工审批、权限校验与配置 revision 绑定 | 可用 | actor 必须是显式维护者身份；模型、Issue、评审评论不能批准。改配置会使旧任务的审批失效。 |
| Windows 隔离 Worker 适配器 | 已接入；OS 隔离与无凭据负例通过，真实模型端到端未验证 | `WindowsHeadlessWorkerRunner` 重做 runtime attest、以 source-only 导出启动基线、调用既有 `WindowsWorkerIsolation` 原生辅助程序准备独立用户/WFP/Job 隔离、把 Issue 文本当不可信数据传给 headless Worker、收集证据并要求整棵进程树停止确认、最后由控制器冻结 candidate。没有受信运行时、指纹、证据或外部隔离时不会启动。 |
| 自动领取与调度 | 已实现；回归通过 | `scheduler.autoClaim=true` 时启动周期 ticker，立即并周期扫描队列；仅领取已有合法 `run` 审批且配置/运行时匹配的任务，受全局/每仓库并发和租约上限限制；不会自动创建审批。租约心跳用于发现问题，不把到期当作进程已停止。 |
| GitHub push / 创建 PR / 提交评审 / 核对 head 后合并 / revert PR | 适配器与状态机已接入；真实远端写入未端到端验证 | `GhGitHubAdapter` 使用固定 argv 调用本机 `git`、`gh`，不经 shell、不 force push、不 `--admin`。每项写入都必须由维护者显式批准；PR、评审、合并、预批准关闭等还须通过对应门禁。未知结果进入对账，不盲重试。 |
| 受控自动关闭 Issue | 已实现；真实远端未端到端验证 | 默认关闭。`publish.autoClose=true` 时，维护者可在 `pr_open` 且同 candidate 的权威 fresh gate 与独立批准评审通过后登记 `close_issue` 预批准；预批准不会提前执行，只有控制器核对人工批准合并成功、任务进入 `done/merged` 且真实 `mergeSha` 存在后，才由同一受信流程消费并调用 GitHub 关闭 Issue。也可在合并后显式申请关闭。 |
| 自动合并 | 不可用 | `publish.autoMerge` 强制为 `false`；合并必须由维护者单独申请并批准 `merge`。 |
| 回滚 | 由维护者另行批准 revert PR | 不自动合并回滚 PR，不覆盖已有分支，不 force push。 |

**边界说明**：`autoClaim`、`autoClose` 和 Worker 适配代码已经实现并测试，不等于本机已经具备可信运行条件。当前 M0 attestation 已生成，但 `decision=unknown`；只有 `decision=trusted`、对应指纹被维护者加入 `runtime.acceptedFingerprints`、真实隔离证据通过且配置 backend 匹配时，`workerExecution` 才会显示可用。没有真实 candidate 时正常界面流程不能进入 GitHub 写入。真实 GitHub 写入、模型 headless 会话、自动关闭的远端闭环未在本机执行端到端验证，不能记为通过。

## 2. 环境与依赖

- Windows x64；bundle 平台只声明 `win32`。
- Node.js `>=24.9.0`；包声明支持 DSH `0.3.0-rc.2 || 0.3.0-rc.4`。历史实测环境见根 `README.md` 与 `docs/COMPATIBILITY.md`；仅声明版本不等于该版本的隔离或端到端验收已通过。
- 从仓库运行 CLI：在仓库根目录执行 `node bin/dga.mjs ...`。
- Git：本地仓库导出、冻结 candidate、revert 需要真实 `git`。
- GitHub 写入：控制器环境需已安装并登录 `gh`（`gh auth status` 验证）；凭据只从控制器本机 `gh`/`git` 读取，不写入配置、不传给 Worker。
- 隔离 Worker：npm 安装包包含原生辅助程序 `native/windows/bin/dga-worker-native.exe`，每次使用都会校验其 SHA-256；源码在 `native/windows/`。从源码 checkout 运行须先执行 `npm run build:native`（Windows、.NET Framework `csc.exe`），生成二进制不得提交。真实启动还要求 `DGA_RUNTIME_MANIFEST` 指向实际安装的已验证清单、运行时证据满足准入。
- 面板/安装构建依赖以根 `README.md` 与 `docs/COMPATIBILITY.md` 为准。官方 `dsh plugin add` 安装需要 pnpm、目标 profile，且不应在 Desktop 运行时操作其 `desktop` profile。

## 3. 在 DSH 中加载与配置

先把仓库包按根 `README.md` 的流程安装并启用到 profile。bundle 的 `cordis.patch.yml` 把下列环境变量传入插件；必须在启动 DSH/Desktop 前设置并重启进程才生效：

| 环境变量 | 插件配置键 | 默认 | 作用 |
|---|---|---|---|
| `DGA_RUNTIME_MANIFEST` | `manifestPath` | `''` | 受控清单。为空时插件仍加载，但不会自动 attest，`attest()` 返回 `runtime_manifest_required`。 |
| `DGA_RUNTIME_CONFIG` | `configPath` | `null` | 运行时 attestation 的接受指纹/mode 配置，不是任务/仓库配置。 |
| `DGA_ISOLATION_EVIDENCE` | `evidencePath` | `null` | 外部隔离与探针证据 JSON；缺失时 D2–D7 等证据为 not-run，decision 不能成为 trusted。 |
| `DGA_CONTROLLER_CONFIG` | `controllerConfigPath` | `null` | 控制器 schema v1 JSON 配置（见下节）。非法时记录 warning 并保持默认禁用，不使插件加载失败。 |
| `DGA_CONTROLLER_DB` | `dbPath` | `%DGA_DATA_DIR%` 或 `~/.dsh/github-agents/controller.sqlite` | 控制器 SQLite 路径；不依赖面板连接的就绪时序。 |

配置了 manifest 时，插件 `apply()` 启动本地 attest 并把结果写入 `dgaRuntime.status().runtimeAdmission`；启动 attest 失败会记录 warning，不抛到宿主。信任仍只来自 `RuntimeService` 的完整性、指纹接受、探针与隔离证据判定。若运行中文件、插件、profile、模式或隔离策略变化，旧准入可能失效：Worker 每次执行前都会通过 `RuntimeService.attest()` 重新核对，需要时重启插件刷新面板状态。

其他受信插件可通过 `ctx.get('dgaRuntime')` 调用 `status()`、`attest()`、`admission()`；通过 `ctx.get('dgaController')` 取得同一 `TaskService`。`dispose()` 后不再接受 attest，等待在途 attest/Worker 清理并关闭账本。

通过官方 `ctx.inject(['connection'])` 等待 owner-authenticated 连接就绪后，使用对应作用域的 `connection.fetch.register` 注册 `GET/POST /api/dga`。`GET` 返回 `csrfToken` 和 dashboard；`POST` 必须带相同的 `x-dga-csrf` 与 `Content-Type: application/json`，正文上限 256 KiB。没有该连接时不注册路由。

## 4. 控制器配置（schema v1）

配置由 `lib/config/registry.js` 校验；未知字段直接返回 `invalid_config`。完整默认值如下（`examples/config.example.json` 为同一份禁用默认配置）：

| 键 | 默认 | 含义与约束 |
|---|---|---|
| `schemaVersion` | `1` | 只接受 1。 |
| `enabled` | `false` | 是否允许新操作；false 时 `config_disabled`。保存 true 不会绕过 runtime、指纹、隔离证据或 Worker 准入。 |
| `repositories` | `[]` | 仓库 allowlist。每项必须显式给出 `id`（小写稳定 ID）、`fullName`（`owner/name`）、`baseBranch`、`allowedCommands`（commandId 字符串数组）、`filePolicy{deny,maxChangedFiles,maxBytes}`、`workspaceDir`（控制器拥有的绝对 checkout 路径）。不自动发现仓库。 |
| `scheduler.maxConcurrent` | `1` | 总并发，1–16。 |
| `scheduler.maxPerRepository` | `1` | schema v1 强制为 1。 |
| `scheduler.autoClaim` | `false` | true 时启用周期自动领取已经人工批准的排队任务；不会自动批准 run，不改变人工审批与门禁。关闭时由面板或 `task tick` 手动触发队列处理。 |
| `scheduler.leaseMs` | `120000` | 租约过期毫秒，1000–86400000。 |
| `scheduler.heartbeatMs` | `15000` | 必须满足 `heartbeatMs * 2 < leaseMs`。 |
| `issueIntake.enabled` | `false` | 独立开启开放 Issue 轮询与本地审核队列；不要求 `enabled:true`，也不会启动 Worker 或自动回复。 |
| `issueIntake.mode` | `review` | 固定人工审核模式；`auto-reply` 等值会被拒绝，不显示虚假自动回复能力。 |
| `issueIntake.intervalMs` | `60000` | 轮询间隔，1000–3600000；每个仓库读取有 30 秒上限。 |
| `issueIntake.limit` | `100` | 每仓库每轮读取上限，1–100。 |
| `runtime.mode` | `purge-compatible` | `upstream` 或 `purge-compatible`；必须与真实 attestation 变体一致。 |
| `runtime.requireTrusted` | `true` | 强制 true。 |
| `runtime.acceptedFingerprints` | `[]` | 维护者接受的真实 64 位小写十六进制 runtime 指纹；空数组阻塞执行。 |
| `isolation.backend` | `null` | null 或适配器名。当前唯一真实 Worker 后端为 `windows-user-wfp-firewall-job`；`purge-compatible` 且 `enabled:true` 时必须非 null。只填字符串不能伪造隔离通过，实际可用还要求受信 runtime 与 Worker 匹配。 |
| `isolation.network` | `deny` | 只能是 deny。 |
| `isolation.privateHome` | `true` | 强制 true。 |
| `isolation.processTreeKill` | `true` | 强制 true。 |
| `runner.kind` | `headless` | `headless` 或 `mock`（仅测试；真实 Worker 适配器拒绝非 headless 运行范围）。 |
| `runner.profile` | `dga-dev` | DSH 隔离 profile 名；必须是清单中的受控 profile。 |
| `runner.commandMode` | `brokered` | 强制 brokered。 |
| `runner.timeoutMs` | `900000` | 单 attempt 毫秒上限，1000–86400000。 |
| `runner.maxAttempts` | `2` | 1–10；运行审批按此限制引用。 |
| `workspace.mode` | `source-export` | 强制 source-export。 |
| `roles.developer.profile` | `null` | null 表示继承 runner.profile；其余角色同理。 |
| `roles.reviewer.profile` | `dga-review` | 独立评审 profile 名。 |
| `roles.coordinator.profile` / `roles.architect.profile` | `null` | 可选角色 profile。 |
| `review.workspace` | `disposable-copy` | 强制 disposable-copy。 |
| `budget.maxRunMs` | `1800000` | 1000–604800000。 |
| `budget.maxCost` | `null` | null 或正数；没有真实用量来源时不报告确定成本（unknown）。 |
| `publish.requireApproval` / `freshGateRequired` | `true` | 强制 true。 |
| `publish.autoMerge` | `false` | 强制 false，自动合并不可开启。 |
| `publish.autoClose` | `false` | true 才允许在 `pr_open` 阶段登记合并后关闭 Issue 的预批准；仍要求 fresh gate、独立批准评审、维护者显式申请以及之后人工批准的合并。预批准不会在合并前执行。 |
| `retention.days` | `14` | 1–3650；日志保留策略，当前未实现独立清理器。 |
| `github.credentialSource` | `gh-controller` | 强制 `gh-controller`；禁止明文 token 或透传 Worker 凭据。 |

最小可用配置示例（单仓库；`enabled:true` 只表示允许进入审批流程，仍必须有受信 runtime、真实指纹与隔离证据，没有真实 Worker 准入时运行保持阻塞）：

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "repositories": [
    {
      "id": "demo",
      "fullName": "OWNER/REPO",
      "baseBranch": "dev",
      "allowedCommands": ["unit-test"],
      "filePolicy": { "deny": [".github/workflows/**"], "maxChangedFiles": 20, "maxBytes": 10485760 },
      "workspaceDir": "C:\\controller\\checkouts\\demo"
    }
  ],
  "scheduler": { "autoClaim": true },
  "runtime": { "mode": "purge-compatible", "requireTrusted": true, "acceptedFingerprints": ["YOUR_64_LOWER_HEX_FINGERPRINT"] },
  "isolation": { "backend": "windows-user-wfp-firewall-job" },
  "publish": { "autoClose": true }
}
```

未写键采用默认值。不要编造指纹或 backend 来“解锁”：attestation 必须真实 trusted，D1–D7 与隔离证据按 `docs/TESTING.md` 通过；未通过时执行仍被拒绝。`autoClose:true` 仍需显式申请预批准，不是自动批准。

## 5. 从零到第一条任务

以下命令在仓库根目录执行；`DB`、`CFG` 是占位符。

只使用 Issue 审核队列时，在 `CFG` 中配置仓库及 `issueIntake: { "enabled": true, "mode": "review", "intervalMs": 60000, "limit": 100 }` 即可，不需要把全局 `enabled` 改为 true。DSH 面板运行期间由同一控制器自动轮询；独立 CLI 可用以下命令手动同步和审核：

```sh
node bin/dga.mjs task sync-issues --db DB --config CFG --actor maintainer-alice --pretty
node bin/dga.mjs task issue-inbox --db DB --config CFG --pretty
node bin/dga.mjs task accept-issue --db DB --config CFG --repo demo --issue 12 --actor maintainer-alice --pretty
node bin/dga.mjs task dismiss-issue --db DB --config CFG --repo demo --issue 13 --actor maintainer-alice --pretty
```

轮询只调用 `gh issue list` 的固定参数只读入口，逐仓库限制数量和超时。收件按 `repoId + issueNumber` 持久化去重，正文更新不会重复建任务，也不会把 Issue 作者变成批准人。接受返回 `{ task, issue, reused }`，任务停在 `planned` 且没有自动审批；已有活动任务时只关联、不重复创建。忽略不会关闭或评论远端 Issue。进程退出后没有后台轮询，重新启动 DSH 或再次执行 `sync-issues` 才会继续读取。无 GitHub 适配器的只读 `list` / `issue-inbox` 不自动启动调度，也不会伪造轮询错误；其 `lastPoll:null` 只表示该进程未实际轮询。`lastPoll` 不持久化，Issue 行及审核状态由 SQLite 持久化。

手工创建任务和 runtime 准入命令仍为：

```sh
node bin/dga.mjs runtime attest --manifest runtime.local.json --config RUNTIME_ACCEPT.json --evidence EVIDENCE.json --pretty
node bin/dga.mjs task dashboard --db DB --config CFG --pretty
node bin/dga.mjs task create --db DB --config CFG --repo demo --issue 12 --title "修复解析器" --actor maintainer-alice --pretty
```

第一条只做本机 runtime 完整性/已提供证据的准入计算，不调用模型、不自动把指纹加入接受列表。第二条命令创建数据库并返回 dashboard；第三条在允许仓库下创建 `planned` 任务并生成 `dga/t-.../...` 分支名。actor 必须是人工名称（模型/机器人正则会被拒绝）。Issue 正文只作为数据保存，不解析为审批。

运行准入与第一次运行（DSH 面板 / 已装配插件路径）：

```sh
node bin/dga.mjs task request-approval --db DB --config CFG --task TASK_ID --action run --actor maintainer-alice --pretty
node bin/dga.mjs task execute --db DB --config CFG --task TASK_ID --approval APPROVAL_ID --actor maintainer-alice --pretty
```

`execute` 必须由提出审批的同一个人执行；它检查配置 revision、runtime trusted、审批时指纹/隔离 revision、Worker 与外部隔离配置。批准后任务进入 `queued`；`scheduler.autoClaim:true` 会由周期 ticker 领取，否则运行 `node bin/dga.mjs task tick --db DB --config CFG`。领取后 Worker 适配器再次重新 attest，runtime 不再 trusted、指纹变化或后端不匹配都会拒绝启动。没有受信证据时这里会如实拒绝，不应改代码绕过。

**当前 CLI 装配边界**：`bin/dga.mjs task ...` 在传入 `--manifest <runtime.local.json>` 时先调用 `RuntimeService.attest` 构建运行准入，并在 Windows 注入 `WindowsHeadlessWorkerRunner`；`task execute --action run`、`task tick` 及插件内面板走同一套 Worker 路径与准入门，未通过时以 `runtime_admission_not_trusted`/`runtime_not_trusted` 如实拒绝。`task fresh-gate` 与 `task dashboard` 在 Windows 还会注入 `WindowsFreshGateRunner`；该运行器当前要求任务已记录受信运行准入才会运行探针。独立 CLI 的 `--config`、`--db`、`--manifest`、`--evidence` 会传给对应构造器，attestation 异常同样 fail-closed。本机独立用户/helper 隔离套件和真实无凭据 Headless 负例已通过，早期 `NetUserAdd` 错误 5 已解除；但当前准入仍为 `unknown`，因为精确指纹未获维护者接受且 D1–D5、D7 真实探针未完成，所以 CLI 与 UI 仍不会实际执行 Worker。不要把 CLI 测试、合成隔离或模块回归当作端到端证明。

成功运行后任务进入 `candidate_ready`，账本 attempt 与事件中记录控制器冻结的 `candidateSha`、`baseSha`、有界 stdout/stderr、变更文件和停止证据；Worker 已停止确认前不会冻结候选，原仓库的用户脏改动和未跟踪文件不会被覆盖。

## 6. 已有 candidate 后的写入、评审、合并、关闭与回滚

每一步的批准绑定当前任务 scope、candidate、配置 revision 与 intent；模型输出、Issue 或评审文本都不构成批准。每次 GitHub 副作用只执行一个动作，使用唯一 effect key 记录 succeeded/unknown/failed_known。

1. **push**：对 `candidate_ready` 申请并执行 `push` 审批；适配器验证 candidate 提交存在，用非强制推送写唯一 `dga/...` 分支，并核对远端 SHA 等于已批准 candidate。返回 `pushed`。
2. **权威 fresh gate**：必须由受信控制器在精确 candidate 上真实重跑测试并记录；在面板点击“运行权威 fresh gate”（或受控插件调用 `runFreshGate` / 在已装配受信运行器且准入匹配时使用 CLI `task fresh-gate`）。`recordCheck`/CLI `task check` 只是 reported-only 证据记录，手工填结果不等于独立验证，CLI 也不接受 `--authoritative`。检查 commandId 必须位于仓库 `allowedCommands`；只有 `source=controller-fresh-gate` 且 `authoritative=true` 且最新一轮检查全部通过才计入权威门禁。
3. **独立评审**：`recordReview` 记录同 candidate 的非 `developer` 评审，verdict 为 `approved` 或 `changes_requested`。这是控制器账本内评审，不是自动伪造 GitHub 评论；只有同 candidate 的独立批准评审加权威通过检查才可创建 PR、提交批准评审或合并。
4. **create_pr**：由维护者批准并执行；适配器创建 PR 后记录编号与 URL，任务进入 `pr_open`。可使用固定标题/正文，但不会从 Issue 文本生成授权。
5. **submit_review**（可选但需显式批准）：在 `pr_open` 或 `changes_requested` 申请，`verdict=approve|request_changes`；批准型还需权威 fresh gate 与独立批准评审。适配器以固定 argv 调 `gh api` 提交到该 PR，校验返回 review 的 commit 与 candidate 一致。提交评审不会自动合并。
6. **merge**：对 `pr_open` 申请并执行 `merge`（`merge|squash|rebase`）。执行前再次要求权威 fresh gate、独立批准评审，核对 PR 仍 OPEN、head 等于 candidate、base 未变，向 `gh pr merge` 传 `--match-head-commit`，复核合并状态并取回真实 `mergeSha`。成功进入 `merged/done`。
7. **受控关闭 Issue**：合并后维护者可直接申请并执行 `close_issue`。若配置 `autoClose:true`，也可在 `pr_open` 阶段先申请预批准（必须有 fresh gate 与独立批准评审）；它只入账、不立刻关闭。人工批准合并成功且控制器确认 `mergeSha` 后，自动关闭流程只在存在同 actor/同 candidate/同分支/同 Issue 的未消费预批准时调用同一受信 `executeApproval`，校验任务已合并再关 Issue。任何校验失败会写入 `autoCloseError` 并在任务中可见，不盲重试；如果提交时 GitHub 结果不确定仍按通用对账处理。
8. **rollback**：在已合并任务申请 `rollback`，控制器在临时 worktree 基于已验证 merge SHA 生成 revert 提交并推送新的 `dga/.../rollback-...` 分支，创建新的 revert PR；已存在同名远端分支则拒绝覆盖，临时 worktree 清理不使用强制选项。该 PR 仍需独立批准才能合并，不自动回滚或合并。

对应 CLI：

```sh
node bin/dga.mjs task request-approval --db DB --config CFG --task TASK_ID --action push --actor maintainer-alice
node bin/dga.mjs task execute --db DB --config CFG --task TASK_ID --approval PUSH_APPROVAL --actor maintainer-alice
node bin/dga.mjs task fresh-gate --db DB --config CFG --task TASK_ID --actor maintainer-alice
node bin/dga.mjs task review --db DB --config CFG --task TASK_ID --candidate-sha CANDIDATE_SHA --reviewer reviewer-bob --verdict approved --findings "通过"
node bin/dga.mjs task request-approval --db DB --config CFG --task TASK_ID --action create_pr --actor maintainer-alice
node bin/dga.mjs task execute --db DB --config CFG --task TASK_ID --approval PR_APPROVAL --actor maintainer-alice
node bin/dga.mjs task request-approval --db DB --config CFG --task TASK_ID --action submit_review --verdict approve --actor maintainer-alice
node bin/dga.mjs task execute --db DB --config CFG --task TASK_ID --approval REVIEW_APPROVAL --actor maintainer-alice
node bin/dga.mjs task request-approval --db DB --config CFG --task TASK_ID --action merge --merge-method squash --actor maintainer-alice
node bin/dga.mjs task execute --db DB --config CFG --task TASK_ID --approval MERGE_APPROVAL --actor maintainer-alice
node bin/dga.mjs task request-approval --db DB --config CFG --task TASK_ID --action close_issue --actor maintainer-alice
node bin/dga.mjs task execute --db DB --config CFG --task TASK_ID --approval CLOSE_APPROVAL --actor maintainer-alice
node bin/dga.mjs task request-approval --db DB --config CFG --task TASK_ID --action rollback --actor maintainer-alice
```

参数以 `bin/dga.mjs` 的 `usage()` 与解析器为准；上例的 `--findings`、`submit_review --verdict/--body` 已由解析器支持。所有 `task` 子命令在 Windows 上可传 `--manifest` 与 `--evidence` 来建立相同的运行准入；`execute --action run` 与 `tick` 在准入 trusted 前保持 fail-closed，`fresh-gate` 需要任务记录受信准入与 Windows 运行环境。`merge`、`close_issue`、`rollback` 等经 CLI 调用账本与 GitHub 适配器时不要求 Windows Worker，但仍须满足各自状态、审批与门禁校验，真实远端端到端未验收。

其他维护者操作：

```sh
node bin/dga.mjs task reject --db DB --config CFG --approval APPROVAL_ID --actor maintainer-alice --reason "范围不清"
node bin/dga.mjs task retry --db DB --config CFG --task TASK_ID --actor maintainer-alice
node bin/dga.mjs task cancel --db DB --config CFG --task TASK_ID --actor maintainer-alice
node bin/dga.mjs task reconcile-effect --db DB --config CFG --task TASK_ID --effect-key KEY --actor maintainer-alice --outcome succeeded --receipt '{"sha":"RECEIPT_SHA"}'
node bin/dga.mjs task tick --db DB --config CFG
```

运行中取消会通过 AbortSignal 通知 Worker；只有执行结果返回 `stopEvidence.stopped: true` 才进入 `cancelled` 并设 `stopConfirmed:true`，否则保持 `reconciling`（`worker_stop_unconfirmed`），等待停止证据。Worker 返回成功但已请求取消时不冻结 candidate。超时沿用同一 signal 传播；仅明确可重试的 Worker 失败在预算和停止证据允许时重试，不盲目重跑未知状态。远端写入结果未知时效果为 `unknown`、任务为 `reconciling`，再次执行同审批被拒绝为 `effect_state_unknown`；维护者依据真实远端回执调用 `reconcile-effect`，不能盲重试。`confirm-stopped` 用于 Worker 停止证据的显式确认。

未知远端结果下的 `reconcile-effect --outcome succeeded` 必须提供真实 receipt；成功只改变账本/任务状态，不会自动重发外部操作。

## 7. Web 面板

安装并启用新插件包且 DSH 进程带有上面的环境变量后，在 DSH 侧栏点击 “GitHub Agents” 打开。面板调用同源 `GET/POST /api/dga`，必须经 DSH 的 owner-authenticated 路由，不要直接暴露公网。

页签：概览（runtime decision、阻塞项、Worker 与 GitHub 能力、调度器、自动合并不可用、Issue 关闭需显式批准）、Issue 审核（立即同步、待审核计数、正文与远端 URL、接受为任务、忽略）、任务与审批（创建任务、查看事件/检查/评审/效果、请求/执行/拒绝/取消/重试/对账、按状态显示“运行权威 fresh gate”、推送、建 PR、合并、提交评审、关闭或预批准关闭、创建回滚 PR）、待审批、配置（编辑 schema v1 JSON 并显示当前 revision）。写操作都要求 CSRF token；服务端仍执行与 CLI 相同的 actor、状态、revision 和门禁检查。面板不会显示自动合并或自动回复开关；“合并后自动关闭”仍需新鲜门禁、独立评审和人工预批准，且仅在人工批准合并且确认后发生。

## 8. 常见错误与排查

| 错误码 / 状态 | 原因 | 处理 |
|---|---|---|
| `invalid_config` | 未知字段、类型/范围错误，或试图关闭硬安全约束 | 对照第 4 节修正；查看具体路径提示。 |
| `github_issue_intake_unavailable` / `issue_poll_failed` | GitHub 适配器无列表能力，或读取超时、认证/网络失败 | 检查 `gh auth status` 和网络；失败会进入事件与最近同步错误，不会伪造收件或自动回复。 |
| `issue_not_found` / `issue_already_reviewed` | Issue 尚未收件，或已接受/忽略 | 先同步并查看“Issue 审核”；已接受项查看关联任务，已忽略项不会重复进入待审核。 |
| `model_cannot_authorize` | actor 被识别为模型/机器人 | 使用真实维护者 actor；Issue 或评论不能授权。 |
| `config_disabled` | 配置 `enabled:false` | 由维护者显式启用受控配置；仍不能绕过准入。 |
| `no_accepted_runtime_fingerprint` / `runtime_not_trusted` / `runtime_manifest_required` | 无受信清单、指纹未接受或 attestation 非 trusted | 配置 `DGA_RUNTIME_MANIFEST`，执行真实 attest，核对 mode/文件完整性/探针后由维护者接受真实指纹。 |
| `external_isolation_not_configured` / `isolation_backend_mismatch` | backend 为空或与真实 Worker 后端不一致 | 配置 `windows-user-wfp-firewall-job` 并满足隔离证据；不能只填任意名字。 |
| `worker_unavailable` / `worker_stop_unconfirmed` | 无真实 Worker 运行器、非 Windows 或提供的运行清单未装配 Runner，或取消后没有停止证据 | 在 Windows 上通过带受信 `DGA_RUNTIME_MANIFEST` 的 DSH 插件或 `bin/dga.mjs task ... --manifest runtime.local.json` 运行，查看 attempt 停止回执；未确认停止前不要当安全完成。Runner 已装配但准入未通过时会返回 `runtime_admission_not_trusted`/`runtime_not_trusted`。 |
| `runtime_fingerprint_changed` / `isolation_revision_changed` / `config_changed` | 审批后环境或配置变化 | 重新检查 runtime/配置，重新批准；不要复用旧审批。 |
| `fresh_gate_required` / `review_approval_required` | 建 PR、提交批准评审、合并或预批准关闭前缺同 candidate 的权威 fresh gate 或独立批准评审，或最新一轮任一必需检查失败/缺失 | 在精确 candidate 上由面板或受信插件重新运行全部白名单检查，并记录独立评审；旧批准保留待处理，新门禁通过后可再执行。 |
| `fresh_gate_result_invalid` / `fresh_gate_isolation_mismatch` / `fresh_gate_stop_unconfirmed` / `commands_not_configured` / `isolation_revision_unavailable` | fresh gate 运行器返回未绑定 candidate/attempt、重复/未知/遗漏 commandId、隔离 revision 不匹配或停止未确认的证据，或仓库命令配置不完整 | 拒绝本次证据且不赋予权威；检查仓库 `allowedCommands` 与 `commands` 定义、运行器与真实隔离 revision，重新运行；不会放宽校验。 |
| `invalid_transition` / `close_requires_merged_task` | 操作阶段不符（例如试图在 PR 仍 open 时执行关闭预批准） | 按第 6 节顺序；预批准仅在合并成功后由控制器消费。 |
| `close_issue_not_ready` / `missing_pr` / `candidate_sha_required` / `candidate_changed` | 依赖的任务/PR/candidate 尚不存在或不匹配 | 先完成前置审查和冻结，不伪造 SHA。 |
| `pr_head_changed` / `pr_base_changed` / `push_receipt_mismatch` | 远端状态偏离批准内容 | 人工核对分支/PR；重新评审、批准，不 force push。 |
| `effect_state_unknown` / `effect_state_unknown`/`reconciling` | 推送、评审、合并、回滚或关闭的结果不确定 | 核对 GitHub 真实状态后用 `reconcile-effect` 写回真实回执；不盲重试。 |
| `worker_failed` / `worker_error` / `runtime_not_trusted` | Worker 非零退出、隔离启动错误或执行前重新 attest 未通过 | 查看 attempt evidence、系统隔离日志、manifest/证据与权限；不会自动降低门禁。 |
| `approval_actor_mismatch` / `approval_already_consumed` / `approval_expired` | 非原批准人执行、已消费或过期 | 由原批准人处理；必要时重新申请。 |
| `github_auth_failed` / `github_command_failed` / `github_response_invalid` | `gh` 未登录、命令失败或输出非 JSON | `gh auth status`，检查仓库权限/网络；不要输出 token。 |
| `reviewer_not_independent` | developer 自审 | 使用独立评审者。 |
| `csrf_invalid` / `content_type_invalid` / `request_too_large` | 面板请求缺同源 token、非 JSON 或超 256 KiB | 通过 DSH 面板发起，不伪造写请求。 |
| `invalid_transition` / `repository_not_configured` / `task_not_found` | 状态、仓库 allowlist 或 ID 不匹配 | 用 dashboard 查看当前状态和已配置仓库。 |

## 9. 数据、恢复与已知缺口

- 账本包括 config、tasks、approvals、checks、reviews、effects、attempts、events 和 issue_inbox；写操作在 SQLite 事务中，事件保存必要元数据与回执，不保存 token 或全仓内容。issue_inbox 保存有界 Issue 正文、内容哈希、审核状态与关联任务；接受/忽略不会改动 GitHub。数据库路径由控制器控制，避免网络盘。
- 没有版本化迁移器或自动备份；升级/恢复前先对 SQLite 做一致性备份并在副本验证。坏配置在加载时被拒绝并保持默认禁用。
- 已有回归包括真实本地 git 仓库的 source-only 导出/候选冻结/用户改动保护、受注入假 Launcher 驱动的 Worker 编排与取消/越权/策略拒绝、Worker 异常时停止证据保留、调度自动领取/并发/租约/停止/回滚对账、GitHub 适配器注入命令端口的成功/未知/幂等分支、权威 fresh gate 证据校验/最新失败撤销旧门禁、Web 同源 CSRF 与面板 bundle。测试注入器不是生产运行证明。
- 本机 alpha.9 完整性与 D0、声明范围内的 synthetic Windows 外部隔离、真实无凭据 Headless 负例均已通过；但精确 runtime 指纹未获维护者接受，D1–D5 与 D7 仍为 `not-run`，所以 M0 trusted 仍未完成。真实模型 headless Worker 和真实 GitHub 远端写入/评审/合并/关闭/回滚端到端验收未执行；这些必须如实标为未知或未验收，不能由单元测试或合成隔离推断为已通过。内部 DSH approval/sandbox 在 purge-compatible 下仍按不可用/不可信处理。
