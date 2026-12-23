# dsh-github-agents

> 设计稿 v0.3 · 实现状态更新：2026-12-23 · 已加入受信控制器、SQLite 账本、Issue 人工审核队列、人工审批/证据链、Windows Headless Worker 隔离与 candidate 冻结、GitHub CLI 写入/评审/合并/受控关闭适配器、任务 CLI 与 DSH Web 面板；真实模型与真实 GitHub 端到端验证、M0 trusted 准入尚未完成。目标仓库：`zgy-team/dsh-github-agents`（建议私有）。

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
| [CONTROLLER](docs/CONTROLLER.md) | 当前已实现的 CLI、DSH 面板、任务审批流程、错误排查与未实现边界 |
| [TESTING](docs/TESTING.md) | 真入口、purge 负例、故障注入、验收 |
| [EXECUTION-ROADMAP](docs/EXECUTION-ROADMAP.md) | 阶段与可直接转为 Issue 的工单 |
| [AGENTS.md](AGENTS.md) | 开发和交付规则 |

`prompts/` 为角色策略文本。`examples/config.example.json` 是控制器 schema v1 的**禁用默认配置**，不是 DSH/Cordis 配置文件；它可以被 `dga task ... --config` 读取，但空仓库、空 fingerprint 与 `isolation.backend=null` 会如实报告为阻塞项。完整操作说明见 [CONTROLLER](docs/CONTROLLER.md)。

## 当前实现：控制器、Issue 审核、Windows Worker 适配器与面板

当前候选包为 `@zgy-team/dsh-github-agents@0.1.0-alpha.9`。它只支持 Windows，声明的 DSH 版本为 `0.3.0-rc.2 || 0.3.0-rc.4`；`private: true` 表示尚未发布到 npm registry。代码包括受信控制器、SQLite 账本、人工审批/证据链、Windows 外部隔离与 candidate 冻结、自动领取、GitHub CLI 写入适配器、任务 CLI 和 DSH Web 面板。**安装和面板可用不等于 M0 trusted、真实模型任务或 GitHub 写入已验收。**

`ctx.get('dgaController')` 是唯一的 `TaskService`；CLI 与面板复用该服务，不另建状态源。worker 默认只有 source-only export，独立用户、私有 HOME、外部网络拒绝和 Job Object 进程树由控制器在启动 DSH 前准备。worker/reviewer 检查只记为 reported-only；发布要求控制器在精确 candidate 的 fresh 环境重跑。真实模型、真实 Worker 任务、真实远端写入/评审/合并/关闭/回滚仍未完成端到端验收，详细边界见 [CONTROLLER](docs/CONTROLLER.md) 和 [COMPATIBILITY](docs/COMPATIBILITY.md)。

### 构建与安装

npm 包包含最小 `dga-dev`/`dga-review` profile 和已构建的 Windows 原生隔离 helper。源码 checkout 不提交 `native/windows/bin/` 下的可执行文件，因此**从源码打包前必须构建 helper**；只改 JavaScript 时也必须确保该文件已经由本机对应源码构建。不要使用旧包或手工把 helper 复制进安装目录冒充新包。

```sh
npm ci
npm run build:native
npm pack
```

从命令输出取得实际 `.tgz` 路径，再用 DSH 官方 CLI 离线安装。安装 Desktop profile 前通过“应用 → 退出”正常关闭 Desktop，并确认没有残留进程；不要向通用 shell 拼接任务正文或未校验路径。

```sh
dsh plugin --profile desktop add "C:\path\to\zgy-team-dsh-github-agents-0.1.0-alpha.9.tgz" --offline --ignore-scripts
dsh plugin --profile desktop list
```

隔离测试 profile 可使用独立的 `DSH_HOME`；以下 Windows 环境变量语法用于 PowerShell，路径仅为示例，不是通用硬编码：

```powershell
$env:DSH_HOME = 'C:\dga-test\home'
dsh plugin --profile dga-install-test add 'C:\path\to\zgy-team-dsh-github-agents-0.1.0-alpha.9.tgz' --offline --ignore-scripts --config.store-dir='C:\dga-test\pnpm-store'
dsh plugin --profile dga-install-test list
```

当前安装环境使用 `D:\Software\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`；Git Bash 的 `PATH` 中未必有 `dsh`。Windows 官方 launcher 从校验后的安装清单解析 executable 与 CLI entry，以固定 argv、`shell:false` 启动，任务正文走 stdin。源码构建、安装记录和本机实际命令见 [COMPATIBILITY](docs/COMPATIBILITY.md)。

### Issue 自动收件与人工审核

配置显式仓库并设置 `issueIntake.enabled=true` 后，DSH 进程会按 `intervalMs` 有界读取开放 Issue，写入 SQLite 并在“GitHub Agents → Issue 审核”中去重展示。维护者可“接受为任务”进入 `planned`，或“忽略”只结束本地审核。**接受不会自动回复、运行模型或批准 GitHub 写入**；自动回复当前为 `unavailable`，不是可开启的虚假能力。

Issue 收件不要求开启全局 `enabled` 或 `scheduler.autoClaim`。CLI 对应 `task sync-issues`、`task issue-inbox`、`task accept-issue`、`task dismiss-issue`；DSH 退出后没有独立后台轮询。完整配置和操作见 [CONTROLLER](docs/CONTROLLER.md)。

### 运行时准入与证据

`ctx.get('dgaRuntime')` 提供 `status()`、无参数 `attest()` 和准入快照。静态 runtime identity 使用 RFC 8785 JCS 生成完整正文及 SHA-256 指纹；`attested_at`、`expires_at` 和动态探针不进入指纹。upstream 与 purge-compatible 的证据不能相互复用。`--approval-policy never`、进程退出 0、purge 的 `enforcement:"full"` 均不证明安全或任务成功。

Windows 外部隔离使用独立非管理员身份、受控 ACL、按用户 WFP 防火墙规则和 Job Object；真实合成测试覆盖越界读写、IPv4 网络/凭据边界、固定 argv、后台后代、取消和原生 watchdog 停止。该测试不代替真实 DSH 的 D1–D7。只有受信清单、维护者接受的对应指纹、符合当前 revision 的真实证据及全部必需探针通过后才可执行 Worker；本机 M0 当前不是 trusted。最新实测结果、证据路径和未跑项见 [COMPATIBILITY](docs/COMPATIBILITY.md) 与 [TESTING](docs/TESTING.md)。

## 兼容性

本机复核为 DSH/Desktop `0.3.0-rc.4`、控制器与 Electron Node `v24.22.3`、Electron `44.11.5`、Windows x64，实际加载的是解包 `resources/app` 中含 `dsh-purge` 的源码。v0.3 将其列为 **`purge-compatible` 有条件支持**：保留 dsh-purge，不修改宿主伪造探针；但内部 approval、文件 fence 和进程 sandbox 均不可信，外部隔离是唯一强制安全边界。此前 `0.2.2-rc.5`、`0.3.0-rc.2` 及 Node `v24.21.0` 的记录保留为历史预检。

直接 executable 的版本入口、最小 profile 配置组合和无凭据 Headless 负例已有真实验证；完整模型会话、D1–D7 和 M0 trusted 尚未通过。Node 直接 spawn `.cmd` 的 EINVAL 已复现；launcher 不使用 `shell:true` 绕过。

隔离 helper 开发早期曾在 T: 路径直接运行时遇到 `NetUserAdd` 错误 5；将同一已校验 helper 复制到本机受控路径后，独立用户创建及隔离测试通过。因此该历史错误与可执行路径/进程环境有关，**不能泛化为 Windows 禁止 T: 驱动器，也不再是当前安装的阻断项**。仍须核对每次运行的真实 helper 哈希与清理证据。

公开 DSH 源码参考基线为 `841f76d3c51966375ebed9b25512ebce4ac02079`，该提交 CLI 清单为 `0.2.3-alpha.3`，不是本机版本或已验证稳定版本。上游与 purge 两种 mode 必须分别生成指纹、运行探针和验收，不能相互推导。
