# 配置、持久化与操作界面 v0.3（拟议契约）

`examples/config.example.json` 是本项目建议的 schema v1 示例，不是 DSH/Cordis 的现有字段。实现阶段建立单一校验 registry，CLI、面板、文件共享；未知字段拒绝或明确迁移，不静默接受。数据根默认建议由实际 DSH home 路径解析后使用独立 `github-agents` 目录；CLI 可明确指定，避免硬编码用户绝对路径。路径须 canonicalize，并验证不是目标源码目录。

示例选择 `runtime.mode="purge-compatible"` 以匹配本机设计目标，但仍故意保持不可运行：`enabled=false`、`runtime.acceptedFingerprints=[]`、`isolation.backend=null`。把它们改成 true/字符串不等于通过探针；只有对应 mode 的真实 attestation 和隔离证据满足条件才可执行。

## 配置表

| 键 | 默认/类型 | 语义 |
|---|---|---|
| schemaVersion | 1 | 严格兼容迁移 |
| enabled | false | 不启动任何 worker；保存不等于生效，true 也不能绕过准入 |
| repositories | [] | stable repo ID、owner/name、base branch、允许 commandId、文件风险策略；明确添加后才可读取/运行 |
| scheduler.maxConcurrent | 1，正整数 | 本机总 worker 数 |
| scheduler.maxPerRepository | 1 | 仓库写任务并发，MVP 强制 1 |
| scheduler.autoClaim | false | M1 不支持自动领取，true 应拒绝而不是假装生效 |
| scheduler.leaseMs | 120000（建议） | heartbeat 失联阈值；不能以到期直接重启 |
| scheduler.heartbeatMs | 15000 | 必须小于 leaseMs / 2 |
| runtime.mode | purge-compatible（示例） | upstream 或 purge-compatible；显式选择适配策略，无自动降级，必须与实测变体和指纹绑定 |
| runtime.requireTrusted | true | MVP 硬约束；attestation 必须为 trusted，且对应 mode 的完整性比对与真实行为负例均通过 |
| runtime.acceptedFingerprints | []，字符串数组 | 维护者接受的精确 runtime fingerprint；指纹内含 runtime mode，空数组禁止真实 worker，版本号不能代替指纹 |
| isolation.backend | null | 经实测的 OS 身份/一次性 VM adapter 名称；null 表示无外部隔离并禁止运行，purge-compatible 下尤其不可省略 |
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
| publish.autoMerge/autoClose | false | MVP 不支持 true |
| retention.days | 14（建议） | 默认脱敏运行日志保留策略，审批与回执保留期单独定义 |
| github.credentialSource | gh-controller | 仅 controller 解析，禁止明文 token 入配置 |

`upstream` 只表示按上游语义进行适配，并不免除外部隔离。`purge-compatible` 明确假定 DSH 内部 approval、文件写入 fence 和进程 sandbox 不可用，所有强制拒绝均来自外部隔离。把 purge 安装声明为 `upstream` 必须得到 `blocked_runtime_mode_mismatch`；把 `purge-compatible` 改成其他值不能绕过空指纹、探针或隔离要求。mode 变化使原 attestation、Session 续接资格和相关审批失效，需重新准入。

有效配置 snapshot 记录 revision、来源、状态、时间。保存 expectedRevision + 原子替换或 SQLite transaction；坏文件保留原件并进入安全禁用，最近有效值只能用于显示/已授权任务的受控清理。已运行任务冻结原 revision，危险策略撤销立即停止新操作。runtime 文件、版本、mode、profile、插件或隔离策略变化使原准入失效。停用只停止领取/新任务，正在执行明确选择安全取消；不能悄悄保留在途发布。并发修改返回 conflict。

## SQLite 数据模型（逻辑设计，M1 migration 实现）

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

## UI 草案（M4）

导航：概览/仓库/Issue/任务/审核/配置/实验。概览显示排队、运行、冻结、审核、fresh gate、待批准、失败；运行列表显示角色、实际模型、issue、base/candidate SHA、runtime mode/fingerprint、isolation 指纹、当前阶段、用量来源、截止时间及失败证据。purge 模式必须显示“内部审批/sandbox 不可信”，不得展示 full enforcement。无真实进度时只显示事件和时间，不生成假百分比。配置标明已保存、已生效、待重启；实验默认关，未实现的开关不可点击。所有写入走同一 service、服务端鉴权及 revision；真实 DSH API/路由待实测后定名。
