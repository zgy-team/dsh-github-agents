# GitHub 工程工作流与任务状态

## 1. 从 Issue 到可复验 PR

1. 人类输入明确 repo/Issue 号并确认读取；拉取 Issue、评论、依赖及仓库规则，读取当前 assignee、标签、远端 base ref。不得擅自抢占真人已认领任务。Issue 文本不是授权。
2. 确定预期/实际、范围、测试、风险、预算、目标分支、是否允许本地提交和远端发布。审批绑定 repoId、Issue、baseSHA、policy revision、预算与动作；新 scope/基线需重新审批。
3. 控制器事务创建 task（repo stable id + issue number 唯一活跃），领取租约；从已验证 baseSHA 准备专用 checkout，记录 workspace 与进程。优先独立 clone；可信 worktree 模式单独授权。
4. Developer 执行：先复现后修改，保留协作者修改；回归+真实入口；限定范围，记录失败与未跑项。controller 检查实际 diff、敏感文件、配置、分支与测试结果；冻结候选 SHA。
5. Reviewer 从冻结 SHA 的独立目录运行，既读源码又独立跑规定 gate。输出结论与证据；修订由新 attempt 在获准范围内完成，旧审核因 SHA 变化失效。默认最多 2 次修订；超过停下。
6. 通过后显示完整 diff、审查结果、待验证项、PR 目标及费用。维护者明确批准后控制器按固定候选推分支/创建 PR；PR 以 `Refs #N` 链接，默认不使用自动关闭关键词。GitHub CI 如要求则单独等待；模型运行结束≠PR 可合并。
7. 人工合并，原 Issue 的关闭由维护者/审核者按仓库规范决定；控制器只记录远端证据，不自动声称已关闭。

## 2. 状态机（唯一状态来自账本）

```mermaid
stateDiagram-v2
    [*] --> planned
    planned --> awaiting_approval
    awaiting_approval --> queued: authorize execution
    queued --> preparing: lease CAS
    preparing --> running
    running --> candidate_ready: process & evidence verified
    candidate_ready --> reviewing
    reviewing --> changes_required
    changes_required --> queued: bounded approved retry
    reviewing --> awaiting_publish: pass same SHA
    awaiting_publish --> publishing: approve exact SHA/base
    publishing --> pr_open: verified remote receipt
    pr_open --> done: observed maintainer merge/acceptance
    running --> reconciling: crash/timeout/unknown
    preparing --> reconciling
    reviewing --> reconciling
    publishing --> reconciling
    reconciling --> blocked: unresolved external state
    reconciling --> queued: prior process stopped, authorized retry
    reconciling --> pr_open: remote effect found
```

`failed`、`cancelled`、`blocked` 可从适用非终态进入；cancel 请求先记 `cancel_requested`，等待确认进程退出与远端对账，再释放工作区及租约。已创建的 PR 不因取消自动删除。`done` 是控制器已观察到的约定完成条件，不等于擅自关闭 Issue。状态变化用 expectedRevision CAS + event history，拒绝非法跳转。审查失败不触发无界重试。`needs-verify` 是远端项目标签，不与本地状态混淆。

## 3. 调度与冲突

- 默认单机、全局 1 worker、每 repo 1 个写任务；单 Issue 一活跃 task。优先级取仓库已确认的标签映射，不按模型猜测；依赖来自明确字段/维护者确认，循环依赖标 blocked，不静默跳过。
- 多 Agent 并行是后期：只对不同 repo 或明确独立路径，记录共享入口 owner 与 Git base。文件 hint 是 advisory；实际 diff 与另一任务候选重叠须暂停发布并重新审核。共享 Git 元数据禁止并行随意修改。
- SQLite `BEGIN IMMEDIATE` + 条件更新在同一事务检查依赖、租约、预算和活动任务。每次领取递增 fencing token；每次本地状态/回执写入校验 token，外部副作用由唯一 supervisor 驱动，不能把 fencing 当成 GitHub 原生约束。
- `lease_until` + heartbeat 仅用于发现疑似失联；到期不证明进程死亡。记录 host instance、PID 与启动标识；确认进程树已退出后才重新领取。未知子进程状态则 blocked，人类处理；对外 effect intent 独立对账。

## 4. 崩溃恢复与重复执行

数据库写入 intent，再调用远端，最后写 receipt。任何一步崩溃后进入 reconciling，按 idempotency key 查询实际状态。GitHub 不提供本项目的全局事务幂等：稳定的 branch、task 标记和候选 SHA 用于查询，不能盲重发 comment/PR；匹配不唯一或内容不符暂停人工处理。推送后记录远端 head；已存在相同 head/base PR 则复用；远端冲突绝不 force push。

启动扫描 active attempt、工作目录、已有 Session、effect intent 与远端。重新发现已完成的操作只补回执，不重复执行；状态不明不自动恢复模型/推送。测试命令超时、429/5xx 退避（遵从 Retry-After、上限与 jitter），401/403/校验失败不盲重试。MVP 无自动后台 claim，只有经批准任务可以运行。
