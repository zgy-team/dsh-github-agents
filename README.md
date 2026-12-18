# dsh-github-agents

> 设计稿 v0.3 · 实现状态更新：2026-12-17 · 已有最小 DSH 控制面插件及本机隔离 profile 加载验证；真实模型端到端和 M0 执行准入尚未完成。目标仓库：`zgy-team/dsh-github-agents`（建议私有）。

为 DeepSeek Harness (DSH) 提供独立的 GitHub 工程协作控制面。用户授权一个 Issue 后，系统准备隔离工作区、调用 DSH Agent、收集测试证据、安排独立审查，并在获得明确授权后创建 PR。使用 DSH 已配置的模型，不依赖 Codex、Claude Code 或 GitHub Copilot 订阅；DSH 模型服务、机器和 GitHub CI 仍可能收费。

## 设计决策

- **本地优先，可靠优先**：MVP 是单机控制器 + DSH Headless worker + GitHub CLI/REST + SQLite，不从复杂的常驻多 Agent 团队开始。先 CLI，再 Web 面板；先明确指定 Issue，再自动调度。
- **显式运行时变体**：`runtime.mode` 支持 `upstream` 和 `purge-compatible`。后者兼容保留 dsh-purge 的安装，但直接假定内部审批、文件写入 fence 和进程 sandbox 不可用；不会把 purge 的 `full`/`allow` 自述当成保护。
- **运行时先准入**：版本号、help、默认 preset 和 sandbox 声明都不是安全证明。必须比对指定 mode 下的实际安装与安全关键文件，并从真实 CLI 跑行为负例；只有对应 mode 的 trusted attestation 和已接受指纹可进入后续隔离准入，不能自动切换 mode 绕过。
- **外部隔离是硬边界**：DSH 和全部工具后代运行在独立 OS 身份或一次性 VM 中，默认 deny 网络、私有 HOME、可终止整棵进程树。两种 mode 都需要外部隔离；purge-compatible 下它是唯一强制边界。命令按 commandId 固定 argv/cwd/env/timeout。
- **控制器独占 Git metadata**：控制器持有干净 clone/object DB，worker 默认只得到无 `.git` 的 source-only export。worker 完全停止后由控制器安全采集并冻结 candidate；独立 worker clone 和 worktree 都不是安全沙箱。
- **分权与独立复验**：Worker 不持 GitHub 写凭据，不直接推送、合并或关闭 Issue。Reviewer 使用 candidate 的一次性副本；worker/reviewer 检查均为 reported-only，发布必需 gate 由控制器在 fresh candidate 环境重跑。
- **不重复建设 DSH**：在准入通过后复用实际宿主的 Agent 运行、Session 和模型服务；本项目负责仓库授权、任务状态、租约、工作区、调度、审查证据、发布闸门及宿主之外的隔离补偿。
- **失败可恢复**：SQLite 记录完整 canonical approval intent、attempt、revision、lease、effect receipt；未知结果需要对账，不盲重试。默认并发 1，默认停止自动领取及发布。
- **通用**：不依赖 dsh-fishtank 的代码；该仓库只是首个候选试点。其他仓库通过策略配置适配。

## 阅读顺序

| 文档 | 内容 |
|---|---|
| [ARCHITECTURE](docs/ARCHITECTURE.md) | 信任边界、目录、接口、依赖、部署 |
| [DSH-INTEGRATION](docs/DSH-INTEGRATION.md) | 证据分层、upstream/purge 变体、真实启动、D0–D7 探针 |
| [COMPATIBILITY](docs/COMPATIBILITY.md) | 本机版本、purge 源码差异、命令退出码、摘要和未跑项 |
| [AGENT-DESIGN](docs/AGENT-DESIGN.md) | 角色、模型、Agent 输入与结果契约 |
| [WORKFLOW](docs/WORKFLOW.md) | Issue 生命周期、冻结/fresh gate 状态、调度、恢复、审查 |
| [GITHUB-INTEGRATION](docs/GITHUB-INTEGRATION.md) | GitHub 认证、source export、安全采集、PR |
| [SECURITY](docs/SECURITY.md) | 威胁模型、审批、purge 补偿边界、日志、密钥 |
| [CONFIG](docs/CONFIG.md) | runtime mode、配置、持久化、模型成本和面板 |
| [TESTING](docs/TESTING.md) | 真入口、purge 负例、故障注入、验收 |
| [EXECUTION-ROADMAP](docs/EXECUTION-ROADMAP.md) | 阶段与可直接转为 Issue 的工单 |
| [AGENTS.md](AGENTS.md) | 开发和交付规则 |

`prompts/` 为待接入的角色策略文本，`examples/config.example.json` 仅为本项目拟议配置契约，不是 DSH 配置文件，不可直接安装。示例选择 `purge-compatible`，但空 fingerprint 和 `isolation.backend=null` 故意保持不可运行。

## 当前实现：受限控制面插件

Node ESM 包已包含 `index.js`、`cordis.patch.yml` 和 `lib/adapters/dsh/`。本机实测包为 `@zgy-team/dsh-github-agents@0.1.0-alpha.0`，可通过 DSH 官方 `plugin --profile <隔离profile> add <npm tgz> --offline --ignore-scripts` 安装。该包只支持 Windows，声明的 DSH 版本为 `0.3.0-rc.2`；`private: true` 表示尚未发布到 npm registry。

加载后，`ctx.get('dgaRuntime')` 提供 `status()` 和无参数的 `attest()`，复用控制器 `RuntimeService`，并通过 Cordis effect 在 profile 释放时清理服务。`manifestPath` 必须由控制器通过受信配置提供；没有清单时 attest 会拒绝调用。worker 执行、GitHub 写入、任务调度、面板、自动 merge/close 均不可用，不能将此入口当成完整 GitHub Agent。

本机 `dga-install-test` 隔离 HOME 中已完成真实 npm 包安装和 bundle 启用。`test/host/dsh-plugin.test.js` 使用官方 `prepareProfile`、`PluginPackages`、`provideCmdline`、启动环境快照和 readiness 流程验证安装副本：注入、非 trusted attestation、HMR ready、释放均通过，且不启动模型任务。证据边界和版本变化见 [COMPATIBILITY](docs/COMPATIBILITY.md)。

同一 npm 包也已通过官方 CLI 安装到本机实际 Desktop profile，保留原有 12 个 bundle，最终 13 个且本插件只出现一次；实际 Desktop 插件页显示 `@zgy-team/dsh-github-agents` 且启用开关为 on。受控 desktop-host 加载验证退出 0，服务注入、显式 manifest 配置和 Cordis 释放成功，当前 Desktop runtime fingerprint 为 `b3de5b7478ce96790c5e42ebe514f2534c9d7cfdfa02d6c555a193743700a691`，准入仍为 `unknown`。普通 Desktop 启动未提供受信 `DGA_RUNTIME_MANIFEST`，因此 `configured:false` 是预期的 fail-closed 行为；UI 已启用不等于任务准入。未启动模型会话或 worker，完整 M0/M4 仍未验收。

## 目标使用体验（未来，非现有命令）

选择一个已授权仓库 -> 输入 Issue 编号 -> 查看计划、变更范围及预算 -> 确认启动 -> runtime mode/指纹/隔离准入 -> source-only 开发 -> 控制器冻结 candidate -> 一次性副本独立审核 -> fresh 权威 gate -> 维护者批准创建 PR -> 人工合并、确认关闭。所有状态由实际操作回执生成，不将模型自称完成或 purge 自动 allow 作为成功/授权。

## 兼容性

2026-12-17 本机复核为 DSH/Desktop `0.3.0-rc.2`、控制器 Node `v24.21.0`、Electron Node `v24.22.3`、Electron `44.11.5`、Windows x64，实际加载的是解包 `resources/app` 中含 `dsh-purge` 的源码。v0.3 将其列为 **`purge-compatible` 有条件支持**：可以继续兼容实现和隔离探针开发，不要求先卸载 purge 或换干净 DSH；但当前 attestation 为 `unknown`，新指纹未接受、当前 runtime 的完整隔离证据和 D0–D7 未完成，因此真实任务尚不准入。此前的 `0.2.2-rc.5` 数据保留为历史预检。

直接 executable 的版本入口和最小插件加载有通过证据，Node 直接 spawn `.cmd` 的 EINVAL 已复现；真实模型和完整 Headless 尚未验证。purge 模式下 `--approval-policy never`、`workspace-write` 和 `enforcement:"full"` 都不是安全依据，详见 [COMPATIBILITY](docs/COMPATIBILITY.md)。

公开 DSH 源码参考基线为 `841f76d3c51966375ebed9b25512ebce4ac02079`，该提交 CLI 清单为 `0.2.3-alpha.3`，不是本机版本或已验证稳定版本。上游与 purge 两种 mode 必须分别生成指纹、运行探针和验收，不能相互推导。
