# 执行路线图 v0.1

> 尚无实现，以下均为建议待办，编号 DGA-xx 是计划 ID，不是 GitHub Issue 编号。每项可直接拆成六段式 Issue。优先级 P1=安全/数据/不可运行，P2=核心功能，P3=扩展优化；不以标签代替依赖关系。

## M0 · 可行性、安全基线（首先）

| ID | 优先级 | 任务/交付与验收 |
|---|---|---|
| DGA-01 | P1 | 实际 DSH/Node/Git/gh 版本、headless help、真实 D0–D5；确认模型选择、审批、sandbox、退出/事件、取消；提交 `docs/COMPATIBILITY.md` 实测矩阵，任何未知安全能力禁用 |
| DGA-02 | P1 | 威胁模型落地：最小凭据、worker 隔离、路径与进程终止、危险操作审批；合成泄漏和越界负例必须拒绝 |
| DGA-03 | P2 | 初始化 ESM 包、模块边界、`npm test`/CI、lint/架构约束、mock runner；实际干净安装验证环境，保留 dev/main 规则 |

退出：不调用生产 GitHub、不自动运行真实 Issue。能够以隔离环境运行真实一轮 DSH、记录事件/退出、限制权限并安全停止。若本机 DSH 没有可用 headless/沙箱，不推测 API；停在 probe 或人工 preset 模式。

## M1 · 最小闭环：单 Issue + Developer

| ID | P | 任务/验收 |
|---|---|---|
| DGA-04 | P2 | config schema、仓库白名单、有效快照、revision、坏配置安全禁用；单一字段定义 |
| DGA-05 | P1 | SQLite task/attempt/event/approval/effect、CAS/lease、备份与迁移；双连接、断电、重复领取回归 |
| DGA-06 | P1 | GitHub 只读 adapter 与独立 checkout provider；临时 repo 真实 clone、固定 base、路径负例、无凭据透传 |
| DGA-07 | P1 | Headless runner + NDJSON + 取消/超时/真实退出判定；未知结果 reconcile，不假报测试通过 |
| DGA-08 | P2 | 单任务 CLI（建议 `plan`, `start`, `status`, `cancel`, `inspect`，实现前冻结 schema），Developer 模板、复现与候选证据；真实 mock 全链路 |

退出：用户批准一个合成 Issue，真实 DSH 在隔离 checkout 产出变更、可见证据与冻结 SHA；无远端写入。断流、取消、失败时状态真实且可恢复。没有安全实测不试点生产仓库。

## M2 · 独立审查与受控 PR

| ID | P | 任务/验收 |
|---|---|---|
| DGA-09 | P2 | Reviewer 独立 Session/只读候选 SHA，实际测试、finding 契约；候选变化使旧审核失效，失败不得 pass |
| DGA-10 | P1 | 发布审批 intent/receipt、远端 head/PR 对账、过期/冲突拒绝；无 force push、无 auto merge/close |
| DGA-11 | P2 | 真 GitHub disposable 私有测试仓闭环、人工批准创建 PR、CI 状态（若配置）、回滚演练；记录证据与费用 |

退出：一条真实测试 PR 可复验且与候选 SHA 相同；未授权、重复、断网、并发、stale review 都不发布。维护者确认后再将 dsh-fishtank 作为可选试点，默认选择低风险单任务，不能抢占开放协作。

## M3 · 调度、Agent 专用预设与成本

| ID | P | 任务/验收 |
|---|---|---|
| DGA-12 | P2 | 优先级、依赖图、按仓库锁、预算预留、可恢复任务列表；默认并发1，真实负例后再提高 |
| DGA-13 | P2 | Coordinator/Architect 可选角色，模型选择/profiles 真实验证，模板版本、不同 Session；不强制四个 Agent 每轮运行 |
| DGA-14 | P2 | 量化使用、成本 unknown 语义、限额、用户确认升档；同一合成题集对照单 Agent 与多 Agent |
| DGA-15 | P3 | 可信 worktree 优化、真实 Git metadata 风险与共享入口冲突检查；必要时保留独立 clone |

退出：可靠依赖调度、可控并发、开关真生效，成本指标有实测；同 repo 多写任务需额外验证，不默认开放。DSH Team 如接入只作为同一 session 的协作能力，不替换工程账本。

## M4 · DSH 插件和面板（先验证加载机制）

| ID | P | 任务/验收 |
|---|---|---|
| DGA-16 | P2 | 实测当前宿主插件 bundle、Cordis 注入/清理、API/客户端加载；只调用同一 controller service，禁止重复 scheduler |
| DGA-17 | P2 | 仓库、Issue、运行、审核、配置、实验页面；真实状态、失败、预算来源、批准/取消；DOM/CDP 与真实宿主权限验证 |
| DGA-18 | P2 | npm pack、真实隔离 profile 安装/卸载、数据保留、升级与回滚；文档与实际入口同步 |

退出：插件是可安装的控制面，宿主关闭/重载不会留孤儿 worker 或二次领取。若宿主接口限制无法安全实现，保留可用 CLI，不强行引入假接口。

## M5 · 可选自动化与实验

DGA-19 (P3) 有界轮询/签名 webhook ingress、事件持久化去重、重放/回环/限流，明确自动领取授权，默认关闭。DGA-20 (P3) 原生 Team/SDK adapter 消融，与 Headless 对照成本和恢复，未达标不切默认。DGA-21 (P3) GitHub App 短期 token、进一步跨 repo/机器调度单独设计，当前不承诺支持；创建 Bot/App、安装、组织权限由维护者另行授权。任何自动 merge/close 与发布授权需另立需求，不在当前路线图范围。

## 协作顺序与工单模板

DGA-01/02 并行优先，03 之后 04/05/06/07 各有 owner，08 接线；09/10 依赖候选与安全基线；11 真实闭环通过才推进 12–18。不要一次性建所有空目录。每批次可独立运行、测试、回滚；共享入口唯一协调者。

工单必须包含：现象/需求、复现或最小验证、根因或设计依据、影响/优先级、建议修法/范围、验收 checkbox。开工附当前 dev SHA、原规则、认领文件/依赖；提交附真实入口、命令、测试数、未跑项、备份与 rollback。审查只基于实际 SHA，不把设计稿作为实测证据。优先级调整和安全延期须维护者确认。
