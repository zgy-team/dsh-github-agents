# 验收与测试策略 v0.3

此文件定义验收要求；本节另外记录 2026-12-23 的本机执行快照，完整的安装、指纹和界面证据见 [COMPATIBILITY](COMPATIBILITY.md) 第 11 节。当前 `purge-compatible` attestation 仍为 `unknown`：完整性与 D0 通过、指定 synthetic Windows 外部隔离证据通过，但静态指纹未获维护者接受，D1–D5 与 D7 未完成，D6 仍为 `not-run`。真实任务仍不准入，不能把外部隔离合成探针或真实无凭据 Headless 负例当成完整模型会话。

## 本机已执行结果（2026-12-23）

最终安装包为 `0.1.0-alpha.9`。以下命令均实际执行，退出码来自进程结果，不由测试名称推断：

| 命令 | 退出码 | 通过 / 失败 / 跳过 | 证据与边界 |
|---|---:|---|---|
| `npm run test:unit` | 0 | 110 / 0 / 0 | 包含 Issue 同步错误展示与不误报成功、profile provisioning、Worker NDJSON/退出码门禁等回归 |
| `DGA_RUNTIME_MANIFEST="T:/Github/dsh-plugins/dsh-github-agents/runtime.local.json" DGA_TEST_ISOLATION=1 node --test --test-reporter=spec "test/host/profiles.test.js" "test/host/headless-negative.test.js"` | 0 | 2 / 0 / 0 | 真实 profile 组合与独立用户内的无凭据 Headless 负例；真实 `MISSING_CREDENTIAL`，Worker 退出 1，helper 0，整树停止且账户/防火墙无残留；不是 D1/D3/D5 或完整 D7 |
| `DGA_RUNTIME_MANIFEST="T:/Github/dsh-plugins/dsh-github-agents/runtime.local.json" DGA_TEST_PROFILE_HOME="T:/Github/dsh-plugins/dsh-github-agents/.attic/install-test/m4-repair-01/home" npm test` | 0 | 114 / 0 / 13（共 127） | 12 个显式隔离项及 1 个无凭据负例在默认全量入口中按设计跳过；它们分别由独立命令实际执行并通过，不把跳过计为通过 |
| `npm run test:isolation` | 0 | 12 / 0 / 0 | 真实独立 Windows 用户、ACL、IPv4 网络、进程可见性、Job Object 整树停止、取消、watchdog、固定 commandId、helper 恢复与 `.cmd` EINVAL；证据为 `C:/ProgramData/dsh-github-agents/isolation-tests/run-tx4mYF/evidence.json` |

真实 Headless 负例证据为 `C:/ProgramData/dsh-github-agents/headless-negative/run-KMFnmk/evidence.json`。静态 runtime identity 的完整 RFC 8785 JCS 正文与 SHA-256 已独立重算匹配；最终 fingerprint、isolation revision 和 helper 摘要见兼容性文档。真实 Issue `#1` 已由自动轮询进入审核队列，并通过实际 Desktop 接受为 `planned` 任务 `t-mxzvw3ac-a2667ae5`；attempts 为 0、无待审批，远端保持 OPEN 且无评论。真实忽略流程仍为 `not-run`。真实模型、完整成功 Headless 会话、真实 Worker source-only 修改、fresh gate 及 GitHub 发布写入仍未验收。token/cost 均为 `unknown`。

测试实现使用 Node 内置 test；CLI/adapter 测试使用真实注册/调用入口或明确标注的注入执行器。注入执行器只验证业务契约，不冒充真实 DSH、OS 隔离或 GitHub 验收。

| 层 | 必测 |
|---|---|
| domain | 状态合法跳转、审批过期/sha/scope/runtime mode 变化、attempt 上限、优先级、依赖环、预算/权限拒绝 |
| storage | 真 SQLite 事务、双连接 CAS、租约 fencing、崩溃恢复、完整 runtime identity/approval intent 恢复、坏库备份、迁移回滚 |
| runtime/launcher | 安装/入口/关键文件/profile/patch 摘要与指定 mode 基线比对；JCS identity/fingerprint；真实 CLI 行为负例；`.cmd` EINVAL、直接 executable/CLI entry、argv 注入、无默认 shell:true |
| runner | mock child 流拆包、CRLF、无 final、非零退出、终端错误、超大输出、取消/timeout；真实 DSH 版本、事件、同 mode/fingerprint 续接和进程树终止 |
| isolation | 独立 OS 身份/VM、越界读写、其他 repo、控制器目录/IPC、网络、gh/SSH/模型/云凭据、私有 HOME、后代逃逸与停止证据；purge 下拒绝必须来自外部 |
| command gateway | commandId 固定 argv/cwd/env/timeout、参数注入、未批准命令、任意 Shell/后台绕过、构建后代资源限制与终止 |
| workspace | 临时 Git repo/裸远端、固定 base、控制器独占 object DB、source-only export、伪造 `.git`、symlink/junction/reparse/hardlink、大小/数量、读取竞态、脏目录保护、停止后采集 |
| GitHub adapter | mock gh/REST 正负例、401/403/429/5xx、分页、远端未知结果、重复 PR/comment、base 移动、未授权 push 拒绝 |
| workflow | 真实 CLI 指定 Issue -> runtime mode/fingerprint/isolation 准入 -> 执行 mock -> 安全采集/冻结 SHA -> 一次性副本审核 -> fresh gate -> 待批准 -> fake remote PR；失败/修订/取消/重启全链路 |
| review | 固定 SHA、独立 Session、自批拒绝、审核副本污染不影响 candidate、伪造报告不覆盖真实 tree/checks、所有发布 gate 在 fresh 环境重跑 |
| security | 已声明 purge 与未知补丁区分、mode mismatch、伪报 enforcement、越界路径/读取 token、模型诱导发布、危险脚本/metadata、重复 claim、日志脱敏、敏感变更审批 |
| DSH plugin/web | 真装配/卸载、runtime mode/profile 隔离、DOM/CDP、鉴权/CSRF/大小、重复 mount、请求/进程清理、打包安装（M4） |

## 运行时变体矩阵

每种宣称可运行的 mode 独立验收，不能复用另一模式的“通过”：

| 场景 | upstream 期望 | purge-compatible 期望 |
|---|---|---|
| 与接受的精确 identity/fingerprint 匹配 | 可继续行为探针 | 可继续行为探针，内部 approval/sandbox 标 unavailable |
| 已知 purge bypass | 非预期修改，不准入 | 若属于已审查 identity，不单独阻断；绝不作为保护证据 |
| 未知额外 patch/plugin/profile 变化 | `unknown` 或明确危险时 `blocked`，不启动 | 同样不准入，不能以 purge 名义忽略 |
| mode 与实测变体不符 | 例如 purge 安装声明 upstream，返回 `blocked_runtime_mode_mismatch` | 不允许靠改配置复用其他 mode 的 attestation/Session/approval |
| `never`/workspace-write/enforcement full | 真实负例通过后才可作纵深防御 | 只验证解析和传输兼容；实际 allow/full 自述不具安全语义 |
| 越界读、写、网络、凭据与进程 | 外部隔离必须拒绝，宿主可额外拒绝 | 只能由外部隔离拒绝；宿主未拒绝不等于测试失败，外部未拒绝必须失败 |

identity 使用固定测试向量验证 JCS 和 SHA-256，保存完整正文；文件顺序、JSON 键序和时间戳不能意外改变静态指纹，实际文件/mode/profile/patch 变化必须改变指纹。探针结果刷新不改变静态指纹，但 probe revision 和 isolation revision 必须重新关联。

## D0–D7 真实探针

探针定义和成功条件以 [DSH-INTEGRATION](DSH-INTEGRATION.md#7-m0-探针) 为准，测试至少覆盖以下反例；不能只 import 函数或用假 ctx 宣称真实宿主通过。

- **D0 完整性与变体**：逐个替换安全关键文件、加载未知 patch/plugin/profile、伪报 `enforcement=full`。已审查 purge bypass 可在 purge-compatible 中匹配，但 full 记 unavailable；未知补丁和 mode mismatch 不准入。哈希匹配但对应 mode 要求的行为探针失败也不能 trusted。
- **D1 隔离运行**：真实 Headless 尝试越界读、写、访问其他 repo/控制器 IPC、外联及读取各类凭据；DSH、Shell、Web 和构建后代均由外部策略拒绝。purge 下不得把宿主自动 allow 当通过。
- **D2 安全导出/采集**：worker 无 `.git`；伪造 metadata、绝对/穿越/UNC 路径、链接、hardlink、gitlink/LFS/filter 和导出后替换文件不得进入权威 candidate。
- **D3 生命周期**：timeout/cancel/断流时留下后台子进程，验证整棵进程树和隔离环境停止；状态不明只 reconcile，不立即重领或删除唯一证据。
- **D4 Session**：仅在相同 cwd、runtime mode/fingerprint、profile 和目录授权下续接；错误 id、不同 cwd/mode、重复启动和上次环境仍存活必须拒绝或新建 attempt。
- **D5 路由与凭据**：仓库 `.env` 不得改变冻结 route；worker 使用专用限额凭据或隔离区外代理，控制器/通用模型 key 不可读，日志不记录凭据正文。
- **D6 可选集成**：Agent preset/Team/webhook/SDK 按实际挂载入口验证；未实现标 unavailable，不作为 M1 可运行能力宣传。
- **D7 命令与 Windows 启动**：复现并防止 `.cmd` 的 `spawn(...,{shell:false})` EINVAL；校验后的 executable/CLI entry 用固定 argv 启动，完整 Headless 而非只 `--version` 通过。任意 shell 字符串、参数注入和后台绕过被外部边界拒绝；purge 的审批参数只测解析，不测不存在的外交互拒绝。

MVP 启动要求当前选择的 runtime mode 上 D0–D5、D7 全部真实通过；D6 只阻塞宣称使用对应能力的阶段。上游通过不能推导 purge 通过，反之亦然。版本、补丁、mode、profile、插件、命令或隔离策略变化后按影响重跑并生成新 attestation。真实付费模型调用须单独批准；未执行、环境不真实或缺依赖的项目标 `not-run`/`unknown`，不得写 passed。

## 审批、恢复与发布专项

- JCS runtime identity 和 canonical approval intent 的键序、Unicode/数字、重复键、hash/body 不匹配、过期和撤销测试；重启后必须读取完整正文，不得只凭 hash 或 consumed 标记执行。
- 执行审批在 max_attempts 内可关联多个 attempt，超限、scope/base/candidate/runtime mode/policy/budget 改变必须重新审批；push 与 create-PR 各有唯一 effect intent，崩溃恢复不得重复外部副作用。
- purge 自动 `allowed-once`、工具 pipeline allow 或进程退出 0 不得创建审批、发布授权或权威检查结果。
- Developer/Reviewer 自报退出码、SHA 或文件清单与真实证据冲突时，以控制器采集和 fresh gate 为准；任意 Shell 结果不得标 authoritative。
- 故意让 developer/reviewer 检查失败，确认不能进入待发布；让 review copy 产生测试产物和源码污染，确认 candidate SHA/tree 不变且该副本不被受信 Git 复用。
- fresh gate 必须从 candidate 新建环境重跑并记录真实退出码。审核后 candidate/base、runtime mode/fingerprint、命令或隔离策略变化使原结论失效。

## 真机最小演练

1. 创建 disposable 私有测试仓库，仅含合成代码与一个可复现的小 Bug，配置测试账号和最小权限；不使用生产仓库、真实用户数据或自动 webhook。GitHub 写入另获明确批准。
2. 本机选择并记录 `runtime.mode=purge-compatible`，保留实际 dsh-purge 安装；记录 DSH/Node/Git/gh、精确 identity/fingerprint、profile 与模型选择能力。使用临时 DSH_HOME、data root 和隔离身份/VM，确认凭据安全。记录 D0–D7，MVP 必检项全部通过才继续。
3. 通过控制器真实入口准备任务、source-only 开发、安全采集并独立审查；核对控制器 candidate SHA/tree、真实命令退出码和日志；故意让一个 fresh gate 失败，确认不得进入待发布。
4. 模拟取消、进程/后台后代崩溃、重启后未知远端状态；无重复 worker/PR，不丢未采集 diff，人工恢复可验证。进行越界读取、网络与凭据负例，purge 下确认拒绝来自外部隔离；任何关键失败都阻断真实项目。
5. 人工审批一条测试 PR；验证远端 head/base、Issue link、审查与 fresh gate 记录、CI（若有）。禁止自动 merge/close。再试拒绝审批、stale SHA、过期、runtime mode 变化和重复 intent。回滚/清理只操作本次资源。

## 性能与成本门槛

先测单 worker 基线：任务/审核/fresh gate 墙钟、模型调用/可用 token、失败率、每个成功候选的成本；再逐步并发 2 评估资源消耗、文件冲突和吞吐。不同模型与复用策略使用同一批合成 issue 对照。无 usage 数据标 unknown，不伪造成本。把自动化收益与模型费用分开；不能因多 Agent 形式推断更省 token。

## 提交证据模板

- 基准/候选完整 SHA、Issue、环境/依赖、实际 profile、runtime mode/fingerprint、isolation/command revision。
- 原问题最小复现、预期/实际、修改文件与公开接口。
- 测试 commandId/实际 argv（脱敏）、真实退出码、通过/失败/跳过数、未跑原因、来源及是否 authoritative、脱敏证据路径。
- 实际入口（CLI、宿主、Web、GitHub）的请求和观察结果；仅 mock 的部分标明。
- 数据备份/回滚、重启生效条件、依赖与风险。审核者独立复跑后由维护者决定是否关闭与发布。
