# 配置、持久化与操作界面 v0.3（schema v1 已实现部分）

`examples/config.example.json` 是控制器 schema v1 的禁用默认示例，不是 DSH/Cordis 配置字段。`lib/config/registry.js` 是 CLI、DSH 面板和文件共用的单一校验 registry；未知字段拒绝并报告 `invalid_config`，不静默接受。DSH 适配可用 Cordis `controllerConfigPath`（或启动时 configPath）指定 JSON；CLI 用 `--config`；面板保存走同一 `TaskService.saveConfig`，且要求人工 actor、重算 revision。未指定 `dbPath` 且不存在官方 `connection` 时使用内存库；DSH 连接下默认 `DGA_DATA_DIR` 或 `~/.dsh/github-agents/controller.sqlite`。

示例选择 `runtime.mode="purge-compatible"` 以匹配本机设计目标，但仍故意保持不可运行：`enabled=false`、`runtime.acceptedFingerprints=[]`、`isolation.backend=null`。把它们改成 true/字符串不等于通过探针；只有对应 mode 的真实 attestation 和隔离证据满足条件才可执行。

## 配置表

| 键 | 默认/类型 | 语义 |
|---|---|---|
| schemaVersion | 1 | 严格兼容迁移 |
| enabled | false | 不启动任何 worker；保存不等于生效，true 也不能绕过准入。只使用 Issue 审核队列时无需开启此项，可仅开启 `issueIntake.enabled` |
| repositories | [] | 每项必须显式包含：`id`（小写稳定 ID）、`fullName`（owner/name）、`baseBranch`、`allowedCommands`（commandId 数组）、`filePolicy{deny,maxChangedFiles,maxBytes}`、`workspaceDir`（控制器拥有的绝对 checkout 路径）。只有明确添加的仓库可以创建任务；Worker 导出以受信 base 为基线，采集检查仓库相对改动路径、拒绝策略、改动文件数和字节限制，并冻结 candidate |
| scheduler.maxConcurrent | 1，正整数 | 本机总 worker 数 |
| scheduler.maxPerRepository | 1 | 仓库写任务并发，MVP 强制 1 |
| scheduler.autoClaim | false | false 仅手动触发 tick/执行；true 时由 `TaskService` 周期 ticker 自动领取已有合法 `run` 审批且运行时/配置匹配的 queued 任务，受并发、每仓库上限和租约约束，不自动创建审批 |
| scheduler.leaseMs | 120000（建议） | heartbeat 失联阈值；不能以到期直接重启 |
| scheduler.heartbeatMs | 15000 | 必须小于 leaseMs / 2 |
| issueIntake.enabled | false | 是否轮询所有显式配置的仓库并把开放 Issue 放入本地审核队列；可独立于 `enabled` 开启，不启用 Worker、模型或 GitHub 写入 |
| issueIntake.mode | review | schema v1 固定为 `review`；不提供自动回复模式，防止把收件误解为已授权评论 |
| issueIntake.intervalMs | 60000 | 同一控制器内的轮询间隔，范围 1000–3600000；单个 GitHub 读取最长 30 秒 |
| issueIntake.limit | 100 | 每仓库每轮最多读取的开放 Issue 数，范围 1–100；按仓库与 Issue 编号持久化去重 |
| runtime.mode | purge-compatible（示例） | upstream 或 purge-compatible；显式选择适配策略，无自动降级，必须与实测变体和指纹绑定 |
| runtime.requireTrusted | true | MVP 硬约束；attestation 必须为 trusted，且对应 mode 的完整性比对与真实行为负例均通过 |
| runtime.acceptedFingerprints | []，字符串数组 | 维护者接受的精确 runtime fingerprint；指纹内含 runtime mode，空数组禁止真实 worker，版本号不能代替指纹 |
| isolation.backend | null | 实测的 OS 隔离 adapter 名称；null 表示无外部隔离并禁止运行。Windows Worker 适配器使用 `windows-user-wfp-firewall-job`，需与真实隔离证据一致；字符串校验本身不代表隔离已通过 |
| isolation.network | deny | 默认拒绝 worker 及所有后代外联；任务级例外需独立审批并纳入 isolation revision |
| isolation.privateHome | true | MVP 硬约束；worker 使用私有 HOME，不能读取控制器、gh、SSH 或通用模型凭据 |
| isolation.processTreeKill | true | MVP 硬约束；取消/超时必须停止 DSH、工具后代和隔离环境并有证据 |
| runner.kind | headless | 可选 mock 仅测试；生产真实 probe |
| runner.profile | dga-dev（示例） | 基于实际 runtime mode 的专用最小 Developer profile，未通过能力/安全探针禁运行 |
| runner.commandMode | brokered | MVP 硬约束；只能按 commandId 请求固定 argv/cwd/env/timeout，任意 Shell 不得成为权威 gate |
| runner.timeoutMs | 900000（建议） | 单 attempt 最长运行，需真实终止 |
| runner.maxAttempts | 2 | 开发 attempt 含初始尝试，且不得超过审批中的 attempt 上限；超限人工介入 |
| workspace.mode | source-export | MVP 硬约束；控制器独占干净 clone/.git，worker 只得到 source-only export |
| roles.*.profile | null 或字符串 | Developer 为 null 时继承 runner.profile；Reviewer 示例使用 dga-review；可选角色须另配已验证 profile 后才启用 |
| review.workspace | disposable-copy | MVP 硬约束；从 candidate 新建一次性副本，测试可写但不具权威性且不复用为受信 checkout |
| budget.maxRunMs | 1800000 | 任务总墙钟上限（运行、审核和 fresh gate 都计入） |
| budget.maxCost | null | 没有可靠用量/计价时不可承诺精确成本；若用户设硬金额且不可计量就拒绝自动运行 |
| publish.requireApproval | true | MVP 硬约束，禁止设 false |
| publish.freshGateRequired | true | MVP 硬约束；所有发布必需 gate 由控制器从 candidate 在 fresh 环境按 commandId 重跑 |
| publish.autoMerge | false | 固定不可用；true 被校验拒绝，合并必须由维护者单独申请并批准 `merge` |
| publish.autoClose | false | false 时关闭 Issue 需在合并后单独审批；true 时可在 `pr_open` 且门禁通过后登记 `close_issue` 预批准，仅人工批准合并成功并确认远端 `mergeSha` 后由控制器消费，不提前执行、不自动合并 |
| retention.days | 14（建议） | 默认脱敏运行日志保留策略，审批与回执保留期单独定义 |
| github.credentialSource | gh-controller | 仅 controller 解析，禁止明文 token 入配置 |

`upstream` 只表示按上游语义进行适配，并不免除外部隔离。`purge-compatible` 明确假定 DSH 内部 approval、文件写入 fence 和进程 sandbox 不可用，所有强制拒绝均来自外部隔离。把 purge 安装声明为 `upstream` 必须得到 `blocked_runtime_mode_mismatch`；把 `purge-compatible` 改成其他值不能绕过空指纹、探针或隔离要求。mode 变化使原 attestation、Session 续接资格和相关审批失效，需重新准入。

有效配置 snapshot 记录 revision、来源、状态、时间。当前实现由 `TaskService.saveConfig` 校验后用 JSON 规范化内容计算 SHA-256 revision，并将最近配置存入 SQLite；任务创建时冻结自己的 `configRevision`，之后改配置会使旧任务的审批在 `_guardConfig` 处返回 `config_changed`。runtime 文件、版本、mode、profile、插件或隔离策略变化会使原准入失效。保存 `enabled=true` 不绕过 runtime trusted、accepted fingerprint、外部隔离后端或 Worker 适配等阻塞项。当前面板保存采用先校验后原子写 SQLite；跨进程乐观并发控制、坏配置文件保留原件、独立运行日志保留策略尚未实现。

## SQLite 数据模型（下列为完整逻辑设计；当前实现见 `lib/storage/ledger.js`）

当前 `Ledger` 已落库：`config`（revision JSON）、`tasks`、`approvals`、`effects`、`checks`、`reviews`、`attempts`、`events`，采用外键、事务和 JSON 列保存 intent/receipt/evidence；每次写操作记录可追溯事件。尚未落库：完整存储库 registry、独立 runtime_attestations 历史、leases/workspaces 独立表、usage、deliveries；租约字段目前在 tasks 上。结构变更会在打开数据库时按 schema 初始化；尚无版本化迁移器，生产升级前须一致性备份。以下为完整逻辑设计：

- repositories(repo_id PK, full_name, base_ref, canonical_remote, enabled, revision)
- runtime_attestations(attestation_id PK, runtime_mode, identity_json, fingerprint UNIQUE, decision, baseline_id, internal_control_assurance, probe_revision, detail_ref, attested_at, expires_at); identity_json 保存 JCS 静态身份正文，fingerprint 为其 SHA-256；decision 为 trusted/unknown/blocked，阻断原因单独记录，purge 的内部控制 assurance 必须明确 unavailable
- worker_environments(environment_id PK, backend, isolation_revision, network_policy, private_home, launch_digest, stop_evidence_ref, state, created_at, stopped_at)
- tasks(task_id PK, repo_id, issue_number, state, revision, base_sha, candidate_sha, policy_revision, authorization_id, created_at, updated_at); 活跃任务部分唯一索引 (repo_id, issue_number)
- attempts(attempt_id PK, task_id FK, role, sequence, state, profile, session_id, workspace_id, approval_id FK, attestation_id FK, runtime_mode, environment_id FK, isolation_revision, command_policy_revision, host_instance, pid_identity, lease_token, started_at, ended_at, process_exit, terminal_reason, error_code)
- leases(task_id PK, owner_instance, fencing_token, expires_at, heartbeat_at)
- workspaces(workspace_id PK, task_id FK, kind, environment_id nullable, canonical_path, mode, base_sha, candidate_sha nullable, export_manifest_hash nullable, owned_marker, state); kind 区分 controller_checkout/worker_export/review_copy/fresh_gate，只有 controller_checkout 可含权威 Git metadata
- approvals(approval_id PK, actor, action, task_id, repo_id, issue_number, base_sha, candidate_sha nullable, scope_json, policy_revision, config_revision, command_policy_revision, budget_json, max_attempts, canonicalization, intent_json, intent_hash, created_at, expires_at, consumed_at, revision)
- effects(effect_id PK, unique_intent_key UNIQUE, task_id, type, intent_json, status, receipt_json, remote_id, attempt_count)
- checks(check_id PK, task_id FK, attempt_id nullable, environment_id nullable, candidate_sha, command_id, source, authoritative, policy_revision, status, exit_code, evidence_ref, started_at, ended_at); source 区分 developer/reviewer/controller/github，仅控制器 fresh gate 可 authoritative
- reviews(review_id PK, task_id, candidate_sha, reviewer_attempt_id, verdict, findings_ref, verified_at)
- events(seq PK, task_id, attempt_id, type, redacted_payload, at)
- usage(attempt_id, source, provider, model, input_tokens nullable, output_tokens nullable, actual_cost nullable, currency nullable, quality, captured_at)
- deliveries(delivery_id UNIQUE, repo_id, event, state, received_at) 后期 webhook

审批 canonical intent 采用版本化 JCS（RFC 8785）序列化，`canonicalization` 记录算法版本，`intent_json` 保存完整 UTF-8 canonical 文本，`intent_hash` 对这些字节计算 SHA-256；不得依赖语言对象默认键序，也不得只存 hash。runtime mode/fingerprint 通过 policy/config revision 和 attestation 绑定进 intent。执行审批按 max_attempts 限制引用次数，外部 effect 仍以 unique_intent_key 独立唯一消费。

约束：外键、明确迁移版本、事务和 CAS；事件只记录必要元数据，不存凭据、全仓内容。用真实 SQLite 锁验证并发（WAL 仅在支持的本地文件系统；网络盘非默认）。一致性备份与恢复测试，迁移失败保持旧库并停机。SQLite 账本不是跨主机调度；MVP 不支持共享网络 DB。

## UI 面板（已注册槽位，真实 Desktop 新版本未复验）

当前 `lib/client.js` 注册主视图与侧栏入口，提供“概览 / 任务与审批 / 待审批 / 配置”页签：显示 runtime decision、blocker、Worker/fresh gate/GitHub 能力、调度器状态、任务状态、候选 SHA、检查/评审/效果与事件，支持创建任务、选择维护者 actor、请求/拒绝/执行审批、重试、取消、确认停止、对账和保存配置。自动合并始终显示为 unavailable；Issue 自动关闭只显示受控预批准入口，实际能力随配置和运行器变化，不能绕过人工审批。路由 `/api/dga` 只通过官方 `connection.fetch.register` 注册；配置缺少有效 `controllerConfigPath` 时保持默认禁用并记录拒绝日志，不阻止插件加载。
