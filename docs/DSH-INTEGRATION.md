# DSH 集成：证据、版本与探针

## 1. 证据基线

2026-12-03 通过 GitHub 读取官方仓库 master HEAD 为 `841f76d3c51966375ebed9b25512ebce4ac02079`（2026-11-28）。以下链接均锁定该提交，按源文件语义概述，不将阅读视为安装验证。CLI [package.json](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/apps/cli/package.json) 标记 `0.2.3-alpha.3`，Node engines `^24.22.3 || >=26.13.1`；不推定该版本已发布或当前用户已安装。鱼塘历史运行版本与此不同，先检查实际版本，不盲升级。

| 能力 | 官方公开证据 | 本项目决策 |
|---|---|---|
| Headless 一次任务、NDJSON、续接 | [README](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/bundle/headless/README.md)、[startup.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/bundle/headless/src/startup.ts) | M0 实机探针；M1 采用 |
| 独立 Agent preset | [registry](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/preset/agent-preset-registry/README.md) | 正式 Cordis 声明和 profile patch；不是目录自动扫描，不是权限沙箱 |
| 原生 spawn 子智能体 | [tool-subagent](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/subagent/tool-subagent/README.md) | 支持指定允许的 preset 和可选模型路由；须验证配置，不用外部 Codex provider |
| 原生 Team | [agent-team](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/team/agent-team/README.md) | 已有任务归属 CAS，但成员共享 checkout，缺跨进程/文件锁/工作区；MVP 不将它用作唯一工程任务账本 |
| GitHub Webhook | [webhook](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/experimental/webhook/README.md)、[webhook-github](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/experimental/webhook-github/README.md) | 已有签名校验与事件分派，但进程内 fire-and-forget，无持久化队列/去重/重试；M5 可复用 ingress，必须先证明持久化确认语义 |
| Worktree 工具 | [tool-worktree](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/experimental/tool-worktree/README.md) | 实验工具能进入/退出工作树；不代替完整生命周期、授权、清理、发布。MVP 用 Git CLI |
| SDK/宿主 Agent | [SDK](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/sdk/README.md) | 后续评估；不编造 createAgent/send/wait 方法和事件字段；实测后冻结 adapter |

## 2. 可复验的真实 Headless 调用

先在已经安装 DSH 的机器执行（以下为诊断/单次任务示例，不是本项目 CLI）：

```sh
dsh --version
node --version
git --version
gh --version
dsh --profile headless --help
```

确认当前 help 包含相关选项、sandbox/approval 实际配置、模型可用性。使用隔离 profile、临时 HOME/数据目录（按实际安装方式创建，确认可用的模型认证不被泄漏）。不要在生产数据上跑首次探针。官方源码有如下启动形式；只有本地版本确认支持才执行：

```sh
# 从专用、已准备的测试 checkout 启动；stdin 是聚焦任务
# 工作目录由 supervisor 启动子进程时指定，不在 prompt 里虚构 cwd
 dsh --profile headless --permission-mode workspace-write --approval-policy never --json - < task.txt > run.jsonl
```

`--approval-policy never` 是拒绝需人审批的操作，不是自动批准；不要使用 full-access/auto 作为权限失败降级。审批交由控制器 UI/CLI；Headless 无实时审批回应通道。使用 Node spawn 传 argv，禁止 shell 拼接 Issue 正文。保留 stderr 与 exit code；NDJSON 增量解析处理跨 chunk、CRLF、最后无换行、错误事件、截断及大 payload（终端答案可能不受一般行上限约束，控制器设自己的总量上限）。

读 `session.sessionId`，仅在同一 cwd、相同可用 profile、上一次进程完全结束且 Session 存储可用时，才使用 `--session-id <id>` 续接。退出 0 且 `final.reason.kind === 'completed'` 是宿主运行完成证据，不等于任务/测试通过。非零退出、缺 final、错误或中断分别记录；不以 assistant 文本或 `tool_result` status 认定 shell 命令成功。验证真实 Git diff、测试退出码、SHA 与验收要求。流事件是投影不是完整审计日志；不要假设有 token/cost 字段。

官方文档给出工作树的 `--add-dir "$git_dir"` 共享 metadata 授权示例。它允许写共享 refs/hooks/config，且宿主后续 Git 可能执行被修改的 hooks；Windows ACL backend 的额外根支持亦有约束。因此本设计默认 worker 不授权共享 metadata：采用独立 checkout、受信控制器提交，可信工作树模式须经过单独审查。隔离失败就停止，不放宽权限。

## 3. Agent Preset 与模型选择

原生 registry 通过 `@deepseek-ai/dsh-agent-preset` 声明注册 ID 与 child plugins；真实定义通过 `cordis.patch.yml` 的 bundle patch 装入 profile。读取已安装标准 preset、包和宿主文档后复制必要工具和角色提示；不修改 Standard。独立 profile 是 MVP 的模型/工具配置边界：例如计划 `dga-dev`、`dga-review`；如何创建、绑定模型与角色，以本地 CLI/profile schema 实测为准。上述固定 startup.ts 的显式 options 没有 `--agent-preset` 或 `--model`，不能猜测可用。若无法选择不同模型，MVP 用同一已配置模型，角色以可信模板注入，并明确显示限制；不要绕过本机模型设置或自动换供应商。

后续 Web 原生 spawn 可使用官方文档的 `agentPreset`、`allowedAgentPresets`；`modelSelection`/`modelDiscovery` 需要实际挂载和路由授权，不能依赖任意模型字符串。仅在运行时确认后开放原生调用；子智能体默认不递归。角色模板不是沙箱，实际权限由 sandbox 和进程边界执行。

## 4. M0 探针（逐条记录实际输出）

| ID | 验证 | 成功条件 / 失败处理 |
|---|---|---|
| D0 | 版本、help、模块加载、安装来源 | 保存版本+路径+源码/包摘要；缺能力标 unavailable |
| D1 | 空临时 repo，只读任务 | 有 session 与 final、退出码、cwd，写入外部路径被拒；若不能证明只读，不启动 reviewer |
| D2 | 允许工作区内写一个合成文件 | 外部文件/控制器目录拒绝；验证 Windows/Linux 真实 backend |
| D3 | 超时、取消、非零命令、stderr、断流 | 子进程树停止、锁仍有效，不能假阳性 |
| D4 | 同 cwd 续接、不同 cwd/错误 id、重复启动 | 按真实版本契约识别；不支持则禁续接，新 attempt |
| D5 | 配置模型 route 与角色 profile | 记录实际 provider/model、实际选择能力；无凭据正文 |
| D6 | Agent preset/Team/webhook 可用性 | 非 M1 阻塞项；仅在实际包与挂载证据通过后登记 |

探针输出仅保留版本、事件类型、退出码、脱敏路径、能力矩阵。版本变化重新跑；缺依赖的真机测试不得报通过。
