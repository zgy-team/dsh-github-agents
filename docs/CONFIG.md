# 配置、持久化与操作界面（拟议契约）

`examples/config.example.json` 是本项目建议的 schema v1 示例，不是 DSH/Cordis 的现有字段。实现阶段建立单一校验 registry，CLI、面板、文件共享；未知字段拒绝或明确迁移，不静默接受。数据根默认建议由实际 DSH home 路径解析后使用独立 `github-agents` 目录；CLI 可明确指定，避免硬编码用户绝对路径。路径须 canonicalize，并验证不是目标源码目录。

## 配置表

| 键 | 默认/类型 | 语义 |
|---|---|---|
| schemaVersion | 1 | 严格兼容迁移 |
| enabled | false | 不启动任何 worker；保存不等于生效 |
| repositories | [] | stable repo ID、owner/name、base branch、允许测试命令、文件风险策略；明确添加后才可读取/运行 |
| scheduler.maxConcurrent | 1，正整数 | 本机总 worker 数 |
| scheduler.maxPerRepository | 1 | 仓库写任务并发，MVP 强制 1 |
| scheduler.autoClaim | false | M1 不支持自动领取，true 应拒绝而不是假装生效 |
| scheduler.leaseMs | 120000（建议） | heartbeat 失联阈值；不能以到期直接重启 |
| scheduler.heartbeatMs | 15000 | 必须小于 leaseMs / 2 |
| runner.kind | headless | 可选 mock 仅测试；生产真实 probe |
| runner.profile | headless（示例） | 实际安装 profile，未通过能力探针禁运行 |
| runner.timeoutMs | 900000（建议） | 单 attempt 最长运行，需真实终止 |
| runner.maxAttempts | 2 | 含初始尝试，超限人工介入 |
| workspace.mode | clone | 可信 worktree 后期单独开放 |
| roles.*.profile | null | 未配置继承 runner profile；模型映射只有探针通过才启用 |
| budget.maxRunMs | 1800000 | 任务总墙钟上限（运行和审核都计入） |
| budget.maxCost | null | 没有可靠用量/计价时不可承诺精确成本；若用户设硬金额且不可计量就拒绝自动运行 |
| publish.requireApproval | true | MVP 硬约束，禁止设 false |
| publish.autoMerge/autoClose | false | MVP 不支持 true |
| retention.days | 14（建议） | 默认脱敏运行日志保留策略，审批与回执保留期单独定义 |
| github.credentialSource | gh-controller | 仅 controller 解析，禁止明文 token 入配置 |

有效配置 snapshot 记录 revision、来源、状态、时间。保存 expectedRevision + 原子替换或 SQLite transaction；坏文件保留原件并进入安全禁用，最近有效值只能用于显示/已授权任务的受控清理。已运行任务冻结原 revision，危险策略撤销立即停止新操作。停用只停止领取/新任务，正在执行明确选择安全取消；不能悄悄保留在途发布。并发修改返回 conflict。

## SQLite 数据模型（逻辑设计，M1 migration 实现）

- repositories(repo_id PK, full_name, base_ref, canonical_remote, enabled, revision)
- tasks(task_id PK, repo_id, issue_number, state, revision, base_sha, candidate_sha, policy_revision, authorization_id, created_at, updated_at); 活跃任务部分唯一索引 (repo_id, issue_number)
- attempts(attempt_id PK, task_id FK, role, sequence, state, profile, session_id, workspace_id, host_instance, pid_identity, lease_token, started_at, ended_at, process_exit, terminal_reason, error_code)
- leases(task_id PK, owner_instance, fencing_token, expires_at, heartbeat_at)
- workspaces(workspace_id PK, task_id, canonical_path, mode, base_sha, branch, owned_marker, state)
- approvals(approval_id PK, actor, action, intent_hash, repo_id, candidate_sha, expires_at, consumed_at, revision)
- effects(effect_id PK, unique_intent_key UNIQUE, task_id, type, intent_json, status, receipt_json, remote_id, attempt_count)
- checks(check_id PK, attempt_id, candidate_sha, command_id, status, exit_code, evidence_ref, started_at, ended_at)
- reviews(review_id PK, task_id, candidate_sha, reviewer_attempt_id, verdict, findings_ref, verified_at)
- events(seq PK, task_id, attempt_id, type, redacted_payload, at)
- usage(attempt_id, source, provider, model, input_tokens nullable, output_tokens nullable, actual_cost nullable, currency nullable, quality, captured_at)
- deliveries(delivery_id UNIQUE, repo_id, event, state, received_at) 后期 webhook

约束：外键、明确迁移版本、事务和 CAS；事件只记录必要元数据，不存凭据、全仓内容。用真实 SQLite 锁验证并发（WAL 仅在支持的本地文件系统；网络盘非默认）。一致性备份与恢复测试，迁移失败保持旧库并停机。SQLite 账本不是跨主机调度；MVP 不支持共享网络 DB。

## UI 草案（M4）

导航：概览/仓库/Issue/任务/审核/配置/实验。概览显示排队、运行、待审核、待批准、失败；运行列表显示角色、实际模型、issue、base/candidate SHA、当前阶段、用量来源、截止时间及失败证据。无真实进度时只显示事件和时间，不生成假百分比。配置标明已保存、已生效、待重启；实验默认关，未实现的开关不可点击。所有写入走同一 service、服务端鉴权及 revision；真实 DSH API/路由待实测后定名。
