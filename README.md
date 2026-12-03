# dsh-github-agents

> 设计稿 v0.1 · 2026-12-03 · 尚未实现、安装或运行。目标仓库：`zgy-team/dsh-github-agents`（建议私有）。

为 DeepSeek Harness (DSH) 提供独立的 GitHub 工程协作控制面。用户授权一个 Issue 后，系统准备隔离工作区、调用 DSH Agent、收集测试证据、安排独立审查，并在获得明确授权后创建 PR。使用 DSH 已配置的模型，不依赖 Codex、Claude Code 或 GitHub Copilot 订阅；DSH 模型服务、机器和 GitHub CI 仍可能收费。

## 设计决策

- **本地优先，可靠优先**：MVP 是单机控制器 + DSH Headless worker + GitHub CLI/REST + SQLite，不从复杂的常驻多 Agent 团队开始。先 CLI，再 Web 面板；先明确指定 Issue，再自动调度。
- **不重复建设 DSH**：Agent 运行、工具、Session、模型服务、权限使用实际宿主；本项目负责仓库授权、任务状态、租约、工作区、调度、审查证据、发布闸门。
- **分权**：Worker 不持 GitHub 写凭据，不直接推送、合并或关闭 Issue。受信控制器执行获批的外部操作。审核独立，默认只读源码。Git worktree 不是安全沙箱。
- **失败可恢复**：SQLite 记录 intent、attempt、revision、lease、effect receipt；未知结果需要对账，不盲重试。默认并发 1，默认停止自动领取及发布。
- **通用**：不依赖 dsh-fishtank 的代码；该仓库只是首个候选试点。其他仓库通过策略配置适配。

## 阅读顺序

| 文档 | 内容 |
|---|---|
| [ARCHITECTURE](docs/ARCHITECTURE.md) | 目录、接口、依赖、部署 |
| [DSH-INTEGRATION](docs/DSH-INTEGRATION.md) | 已核实能力、版本锁定、真实启动命令、兼容探针 |
| [AGENT-DESIGN](docs/AGENT-DESIGN.md) | 角色、模型、Agent 输入与结果契约 |
| [WORKFLOW](docs/WORKFLOW.md) | Issue 生命周期、状态机、调度、恢复、审查 |
| [GITHUB-INTEGRATION](docs/GITHUB-INTEGRATION.md) | GitHub 认证、Git、工作区、PR |
| [SECURITY](docs/SECURITY.md) | 威胁模型、审批、沙箱、日志、密钥 |
| [CONFIG](docs/CONFIG.md) | 配置、持久化、模型成本和面板 |
| [TESTING](docs/TESTING.md) | 真入口、故障注入、验收 |
| [EXECUTION-ROADMAP](docs/EXECUTION-ROADMAP.md) | 阶段与可直接转为 Issue 的工单 |
| [AGENTS.md](AGENTS.md) | 开发和交付规则 |

`prompts/` 为待接入的角色策略文本，`examples/config.example.json` 仅为本项目拟议配置契约，不是 DSH 配置文件，不可直接安装。没有 npm 包、运行代码或可用的插件入口；不执行 `dsh plugin add` 安装此设计稿。第一项开发工作是建立真实宿主探针与 P0 安全边界。

## 目标使用体验（未来，非现有命令）

选择一个已授权仓库 -> 输入 Issue 编号 -> 查看计划、变更范围及预算 -> 确认启动 -> DSH 独立开发 -> 审核同一 SHA -> 维护者批准创建 PR -> 人工合并、确认关闭。所有状态由实际操作回执生成，不将模型自称完成作为成功。

## 兼容性

公开 DSH 源码设计基线 `841f76d3c51966375ebed9b25512ebce4ac02079`；该提交 CLI 清单为 `0.2.3-alpha.3`，不是已验证的稳定安装版本。试点曾使用不同版本，必须记录本地实际 `dsh --version`、`node --version`、OS 与可用选项；不能把上游 master/alpha 能力直接当成本机能力。详见集成文档。
