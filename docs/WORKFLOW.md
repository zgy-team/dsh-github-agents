# GitHub 工程工作流与任务状态 v0.3

> 当前实现边界（2026-12-18）：`TaskService` 与 SQLite 账本已实现任务状态、人工审批、证据记录、Windows 隔离 Worker 适配、source-only 导出与 candidate 冻结、自动领取与调度、重试上限、停止确认、fresh gate、GitHub 写意图/评审/合并/回滚及未知结果对账。受控关闭默认关闭；`publish.autoClose=true` 时可在合并前登记单独预批准，仅在人工批准合并成功并确认远端 `mergeSha` 后由控制器消费。自动合并固定不可用；真实模型与真实 GitHub 端到端、M0 trusted 准入尚未验收。实际配置、命令与状态见 [CONTROLLER](CONTROLLER.md)。

## 1. 从 Issue 到可复验 PR

1. 人类输入明确 repo/Issue 号并确认读取；拉取 Issue、评论、依赖及仓库规则，读取当前 assignee、标签、远端 base ref。不得擅自抢占真人已认领任务。Issue 文本不是授权。
2. 确定预期/实际、范围、测试、风险、预算、目标分支及允许动作。执行审批绑定 repoId、Issue、baseSHA、runtime mode/fingerprint、policy/config/command revision、预算和 attempt 上限；先持久化完整 canonical intent，再允许执行。新 scope/基线/mode 需重新审批。
3. 在启动 worker 前完成 runtime identity/mode、真实 CLI 行为、外部隔离和命令启动探针。只有 attestation 为 `trusted`、对应 mode 的 fingerprint 被接受且隔离报告通过才继续；本机 purge-compatible 的当前结论见 [COMPATIBILITY](COMPATIBILITY.md)。unknown/blocked 不得通过切换 mode、`never`、preset、提示词或 full-access 降级继续；purge 下内部 allow/full 不算通过证据。
4. 控制器事务创建 task（repo stable id + issue number 唯一活跃）并领取租约；从已验证 baseSHA 准备控制器独占的干净 clone/object DB，再向隔离环境导出无 `.git` 的 source-only workspace。记录 workspace、runtime mode/fingerprint、isolation/command revision 与进程身份。
5. Developer 先复现后修改，按 commandId 请求获准检查，保留证据、失败与未跑项。worker 结束后先确认 DSH、工具后代和隔离环境停止，再由采集端检查 export；控制器将获准变更导入自己的干净 clone，验证 tree/diff 并冻结 candidate SHA。
6. Reviewer 在独立 Session 中检查 candidate 的一次性副本，运行获准的独立审核检查。其测试可写副本但不改变权威 candidate，所有 worker/reviewer checks 仅为 reported-only。修订由新 attempt 在获准范围内完成，旧审核因 SHA 变化失效；默认最多 2 次开发 attempt，超过停下。
7. 独立审核通过后，控制器从同一 candidate 创建另一个 fresh 隔离环境，按 commandId 重跑所有发布必需 gate。只有真实退出码、证据、SHA 和策略全部匹配才可进入待发布；失败产生修订，未知结果进入 reconciling。
8. 显示完整 diff、审查结果、fresh gate、待验证项、PR 目标及费用。维护者明确批准后控制器按固定 candidate/base 依次对账并推分支、创建 PR；PR 以 `Refs #N` 链接，默认不使用自动关闭关键词。GitHub CI 如要求则单独等待；模型运行结束≠PR 可合并。需要控制器提交 PR 评审时，由维护者单独申请并批准 `submit_review`，评审依赖同 candidate 的权威 fresh gate 与已批准独立评审。
9. 维护者单独申请并批准 `merge`，控制器核对 PR head/base、candidate 的最新权威 fresh gate 与独立批准评审后执行合并。Issue 关闭须另行批准 `close_issue`；若 `publish.autoClose=true` 且维护者已在 `pr_open` 阶段登记预批准，则仅在控制器确认该人工批准合并成功、任务进入 `done/merged` 且远端 `mergeSha` 存在后消费预批准并关闭 Issue。控制器记录远端回执，不把模型自称完成或预批准本身当作关闭依据。

## 2. 状态机（唯一状态来自账本）

```mermaid
stateDiagram-v2
    [*] --> planned
    planned --> awaiting_approval
    awaiting_approval --> queued: authorize execution
    queued --> preparing: trusted probes & lease CAS
    preparing --> running: source export ready
    running --> freezing: worker & descendants stopped
    freezing --> candidate_ready: ingest & freeze verified
    candidate_ready --> reviewing
    reviewing --> changes_required
    changes_required --> queued: bounded approved retry
    reviewing --> verifying: independent pass same SHA
    verifying --> changes_required: required gate failed
    verifying --> awaiting_publish: fresh gates passed same SHA
    awaiting_publish --> publishing: approve exact SHA/base
    publishing --> pr_open: verified remote receipt
    pr_open --> done: observed maintainer merge/acceptance
    preparing --> reconciling
    running --> reconciling: crash/timeout/unknown
    freezing --> reconciling
    reviewing --> reconciling
    verifying --> reconciling
    publishing --> reconciling
    reconciling --> blocked: unresolved external state
    reconciling --> queued: environment stopped, authorized retry
    reconciling --> pr_open: remote effect found
```

`failed`、`cancelled`、`blocked` 可从适用非终态进入。scope 变化使 `changes_required` 回到 `awaiting_approval`，不能沿用原审批。cancel 请求先记 `cancel_requested`，等待 DSH、所有工具后代及隔离环境停止，再完成工作区/证据处理和远端对账，最后释放租约；父进程退出或 lease 到期都不是停止证明。已创建的 PR 不因取消自动删除。

`done` 是控制器已观察到的约定完成条件，不等于擅自关闭 Issue。状态变化用 expectedRevision CAS + event history，拒绝非法跳转。审查失败不触发无界重试。`needs-verify` 是远端项目标签，不与本地状态混淆。

## 3. 调度与冲突

- 默认单机、全局 1 worker、每 repo 1 个写任务；单 Issue 一活跃 task。`scheduler.autoClaim` 默认 false（仅手动 tick）；true 时周期 ticker 扫描并只领取已有合法 `run` 审批且运行时/配置匹配的 queued 任务，不自动创建审批，并受并发、每仓库上限和租约约束。优先级取仓库已确认的标签映射，不按模型猜测；依赖来自明确字段/维护者确认，循环依赖标 blocked，不静默跳过。
- 多 Agent 并行是后期：只对不同 repo 或明确独立路径，记录共享入口 owner 与 Git base。文件 hint 是 advisory；实际 diff 与另一任务候选重叠须暂停发布并重新审核。控制器 Git metadata 由受信 Git service 串行保护，worker 不可见。
- SQLite `BEGIN IMMEDIATE` + 条件更新在同一事务检查依赖、租约、预算和活动任务。每次领取递增 fencing token；每次本地状态/回执写入校验 token，外部副作用由唯一 supervisor 驱动，不能把 fencing 当成 GitHub 原生约束。
- `lease_until` + heartbeat 仅用于发现疑似失联；到期不证明进程死亡。记录 host instance、PID 与启动标识；确认进程树及隔离环境已退出后才重新领取。未知子进程状态则 blocked，人类处理；对外 effect intent 独立对账。

## 4. 崩溃恢复与重复执行

数据库写入 intent，再调用远端，最后写 receipt。任何一步崩溃后进入 reconciling，按 idempotency key 查询实际状态。GitHub 不提供本项目的全局事务幂等：稳定的 branch、task 标记和候选 SHA 用于查询，不能盲重发 comment/PR；匹配不唯一或内容不符暂停人工处理。推送后记录远端 head；已存在相同 head/base PR 则复用；远端冲突绝不 force push。

审批恢复必须读取并核验完整 canonical `intent_json`、hash、actor、task/repo/Issue、action、base/candidate、scope、runtime mode/fingerprint、policy/config/command revision、预算、attempt 上限和有效期，不能只凭 hash、宿主 allow 事件或“曾批准”标记继续。执行审批可在明确的 attempt 上限内被多个 attempt 引用；每个外部 effect 仍由唯一 intent key 消费。

启动扫描 active attempt、工作目录、已有 Session、runtime mode/identity/isolation 证据、effect intent 与远端。runtime mode/fingerprint/profile/插件/隔离策略变化后原探针失效，必须重新准入。重新发现已完成的操作只补回执，不重复执行；状态不明不自动恢复模型/推送。测试命令超时、429/5xx 退避（遵从 Retry-After、上限与 jitter），401/403/校验失败不盲重试。只有已有合法人工审批且经运行准入的 queued 任务可被手动或自动 ticker 领取；ticker 默认关闭。
