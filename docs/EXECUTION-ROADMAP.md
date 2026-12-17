# 执行路线图 v0.3

> 已有 M0 基础实现和最小控制面插件的本机加载验证，不代表任一阶段已经退出。编号 DGA-xx 是计划 ID，不是 GitHub Issue 编号。每项可直接拆成六段式 Issue。优先级 P1=安全/数据/不可运行，P2=核心功能，P3=扩展优化；不以标签代替依赖关系。设计选择 `purge-compatible`，当前 attestation 为 `unknown`，真实模型端到端和当前 runtime 的完整外部隔离复验未完成，详见 [COMPATIBILITY](COMPATIBILITY.md)。

## M0 · 可行性、安全基线（首先）

| ID | 优先级 | 任务/交付与验收 |
|---|---|---|
| DGA-01 | P1 | 实际 DSH/Node/Git/gh 版本、headless help、安装来源/真实入口/安全关键文件/profile/patch 完整性；识别 upstream/purge-compatible，保存 JCS runtime identity + SHA-256 fingerprint，生成 RuntimeAttestation 与 `docs/COMPATIBILITY.md`。Windows 复现 `.cmd` EINVAL，验证固定 argv 直接 executable/CLI entry；D0、D7 启动负例按 mode 验收 |
| DGA-02 | P1 | 威胁模型落地：独立 OS 身份/一次性 VM、私有 HOME、读取/写入/网络/进程隔离、专用模型凭据或区外代理、控制器 GitHub 凭据保密；真实 D1/D3/D5 覆盖越界、泄漏、整树停止和 route/.env 优先级。purge 下必须证明拒绝来自外部，而非宿主 allow/full 自述 |
| DGA-03 | P2 | 初始化 ESM 包、模块边界、`npm test`/CI、lint/架构约束、mock runner；实际干净安装验证环境，保留 dev/main 规则 |

退出：不调用生产 GitHub、不自动运行真实 Issue。必须同时具备**与声明 mode 匹配且指纹获接受的 runtime、通过负例的外部隔离、可控凭据和安全进程树停止**，再以隔离环境运行真实一轮 DSH 并记录事件/退出。purge-compatible 不要求先换干净 DSH，但内部 approval/sandbox 必须按 unavailable 设计。当前本机不满足退出条件；unknown/blocked 只能停在 probe，不能切换 mode 或用 `never`、人工 preset、提示词、full-access 替代边界。

## M1 · 最小闭环：单 Issue + Developer

| ID | P | 任务/验收 |
|---|---|---|
| DGA-04 | P2 | config schema、仓库白名单、有效快照、revision、坏配置安全禁用；runtime.mode/fingerprint 与 isolation/workspace/review/publish 硬约束由单一字段定义校验，mode mismatch 和自动回退拒绝 |
| DGA-05 | P1 | SQLite task/attempt/event/approval/effect/runtime identity+attestation/environment、CAS/lease、备份与迁移；双连接、断电、重复领取恢复回归 |
| DGA-06 | P1 | GitHub 只读 adapter、控制器干净 clone/object DB、source-only export 与停止后的安全采集；固定 base，伪造 `.git`、链接/hardlink、路径/大小/竞态负例，控制器导入并冻结 candidate，无凭据透传 |
| DGA-07 | P1 | Headless runner + NDJSON + commandId 网关 + Windows 固定 argv 启动；同一传输参数按 runtime mode 解释，purge 下不依赖 `never`。取消/超时停止 DSH、工具后代和隔离环境，真实退出判定；未知结果 reconcile，不假报测试通过，完成 D7 |
| DGA-08 | P2 | 单任务 CLI（建议 `plan`, `start`, `status`, `cancel`, `inspect`，实现前冻结 schema）、基于实际 purge 安装的专用 dga-dev profile、Developer 模板、复现与候选证据；真实 mock 全链路 |

退出：M0 条件仍有效，用户批准一个合成 Issue，真实 purge-compatible DSH 在 source-only 隔离 export 产出变更，控制器安全采集并冻结 candidate SHA，证据可见且无远端写入。断流、取消、失败时状态真实且可恢复；唯一证据未安全采集前不清理。没有安全实测不试点生产仓库。

## M2 · 独立审查与受控 PR

| ID | P | 任务/验收 |
|---|---|---|
| DGA-09 | P2 | Reviewer 独立 Session/dga-review profile、从 candidate 新建 disposable copy、按 commandId 实际测试与 finding 契约；副本可写但不权威，candidate 或 runtime mode 变化使旧审核失效；控制器在另一个 fresh 环境重跑全部发布必需 gate，失败不得 pass/发布 |
| DGA-10 | P1 | 发布审批完整 canonical intent_json/hash、runtime mode/fingerprint、attempt 上限、intent/receipt、重启恢复与远端 head/PR 对账；过期/冲突/scope/mode/策略变化拒绝；无 force push、无 auto merge/close |
| DGA-11 | P2 | 真 GitHub disposable 私有测试仓闭环、人工批准创建 PR、CI 状态（若配置）、回滚演练；记录证据与费用，所有 P1 安全项按当前 runtime mode 复验通过后才执行 |

退出：一条真实测试 PR 可复验且与 candidate SHA 相同；未授权、重复、断网、并发、stale review、runtime mode 变化、缺失 fresh gate 都不发布。维护者确认后再将 dsh-fishtank 作为可选试点，默认选择低风险单任务，不能抢占开放协作。

## M3 · 调度、角色扩展与成本

| ID | P | 任务/验收 |
|---|---|---|
| DGA-12 | P2 | 优先级、依赖图、按仓库锁、预算预留、可恢复任务列表；默认并发1，真实负例后再提高 |
| DGA-13 | P2 | Coordinator/Architect 可选角色，模型选择/专用 profiles 真实验证，模板版本、不同 Session；不强制四个 Agent 每轮运行，不改变 purge 最小权限和外部隔离默认值 |
| DGA-14 | P2 | 量化使用、成本 unknown 语义、限额、用户确认升档；同一合成题集对照单 Agent 与多 Agent |
| DGA-15 | P3 | 可信 worktree 优化、真实 Git metadata 风险与共享入口冲突检查；普通 worker 继续 source-only export，不回退为 worker 可写的权威 metadata |

退出：可靠依赖调度、可控并发、开关真生效，成本指标有实测；同 repo 多写任务需额外验证，不默认开放。DSH Team 如接入只作为同一 session 的协作能力，不替换工程账本或外部隔离。

## M4 · DSH 插件和面板（先验证加载机制）

| ID | P | 任务/验收 |
|---|---|---|
| DGA-16 | P2 | 实测当前 purge 宿主插件 bundle、Cordis 注入/清理、API/客户端加载；只调用同一 controller service，禁止重复 scheduler，D6 对应能力有真实证据 |
| DGA-17 | P2 | 仓库、Issue、运行、审核、配置、实验页面；真实状态、runtime mode/fingerprint、isolation 指纹、失败、预算来源、批准/取消；purge 明确显示内部 approval/sandbox unavailable，不展示虚假 full enforcement；DOM/CDP 与真实宿主权限验证 |
| DGA-18 | P2 | npm pack、真实隔离 profile 安装/卸载、数据保留、升级与回滚；文档与实际入口同步，不重装或篡改目标 DSH runtime |

退出：插件是可安装的控制面，宿主关闭/重载不会留孤儿 worker 或二次领取。若宿主接口限制无法安全实现，保留可用 CLI，不强行引入假接口。

## M5 · 可选自动化与实验

DGA-19 (P3) 有界轮询/签名 webhook ingress、事件持久化去重、重放/回环/限流，明确自动领取授权，默认关闭。DGA-20 (P3) 原生 Team/SDK adapter 消融，与 Headless 对照成本和恢复，未达标不切默认。DGA-21 (P3) GitHub App 短期 token、进一步跨 repo/机器调度单独设计，当前不承诺支持；创建 Bot/App、安装、组织权限由维护者另行授权。任何自动 merge/close 与发布授权需另立需求，不在当前路线图范围。

## 协作顺序与工单模板

DGA-01/02 并行优先，03 之后 04/05/06/07 各有 owner，08 接线；09/10 依赖候选与安全基线；11 真实闭环通过才推进 12–18。不要一次性建所有空目录。每批次可独立运行、测试、回滚；共享入口唯一协调者。

工单必须包含：现象/需求、复现或最小验证、根因或设计依据、影响/优先级、建议修法/范围、验收 checkbox。开工附当前 dev SHA、原规则、认领文件/依赖；提交附真实入口、命令、测试数、未跑项、备份与 rollback。审查只基于实际 SHA，不把设计稿作为实测证据。优先级调整和安全延期须维护者确认。
