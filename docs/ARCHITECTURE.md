# 架构设计 v0.1

## 1. 范围与原则

独立项目、单机多仓库、可审查任务。运行时唯一任务账本为本地 SQLite；GitHub 是 Issue/PR 与远端 Git 状态的权威；DSH 是 Agent Session 与模型运行的权威；Git 是代码版本的权威。各系统各自持有状态，不假设跨系统事务。用可重入 saga、对账与人工恢复处理副作用，而非宣称 exactly once。

MVP 不包含自动合并/关闭、组织级 webhook 公网暴露、跨机器调度、训练模型、复杂团队编辑同一工作区、把 DSH Agent 伪装成 GitHub 官方 Assignee、调用 Codex。仅处理明确授权的单个 Issue。设计采用 Node ESM；SQLite 驱动优先评估 `node:sqlite`（必须匹配实际 Node 与 DSH 版本）；CLI/控制器与宿主 adapter 分开测试。不强制 TypeScript 或重型框架。

## 2. 部署拓扑

```mermaid
flowchart TD
    U[维护者 CLI / 后续 DSH 面板] --> C[本地控制器]
    C --> P[策略与审批]
    C --> S[(SQLite 任务账本)]
    C --> G[受信 GitHub/Git adapter]
    G --> H[GitHub Issue / PR / 远端 Git]
    C --> W[工作区管理器]
    W --> A[开发工作区]
    W --> B[审核工作区]
    C --> R[DSH runner adapter]
    R --> A
    R --> B
    R --> D[DSH 模型与 Session]
    R --> E[结构化证据采集]
    E --> S
```

控制器初期可作为本地 CLI 进程，用 OS 进程启动 Headless；MVP 不依赖 Web/SDK 直接 Agent 创建 API。DSH 插件后续仅作为控制面适配器，调用同一 service；如需独立守护进程，明确 IPC 鉴权及生命周期，避免 GUI 重载启动两个 scheduler。Worker 与 controller 环境隔离；不能把控制器凭据透传给模型或 Shell。模型与测试产生的结果均视为不可信输入。

## 3. 目标目录（按阶段实建）

```text
README.md  AGENTS.md  CHANGELOG.md
package.json                     # M0/M1 实现时建立，确定 Node、exports、files
bin/dga.mjs                      # 提议的 CLI，非现有命令
lib/
  app/index.js                   # 组合根，唯一构建 service/资源
  domain/                       # 任务状态、动作、错误、策略纯函数
    task.js  transitions.js  policy.js  receipts.js
  config/                       # 单一字段定义、验证、快照、版本
  storage/                      # SQLite schema、migration、repos、事务
    db.js  migrations/  task-store.js  effect-store.js
  github/                       # 权限受限的 Issue/PR adapter
    client.js  issues.js  pulls.js  reconcile.js
  git/                          # checkout/worktree、diff、对象验证
    workspace.js  refs.js  evidence.js
  runner/                       # 实际宿主 adapter / mock adapter
    contract.js  headless.js  ndjson.js  process.js  probe.js
  workflow/                     # 任务与审批、独立审核、发布 saga
    service.js  review.js  publish.js  recovery.js
  scheduler/                    # lease、并发、预算、重试
  agents/                       # role registry、模板渲染、结果验证
  security/                     # capability、路径、secret ref、脱敏
  observability/                # 事件、日志、进度、审计
  adapters/cli/                 # 参数解析与输出
  adapters/dsh/                 # M4 才接入宿主，兼容检测
  adapters/web/                 # M4，认证的本地路由
prompts/                        # 独立角色策略，无凭据或私有正文
client/                         # M4，按真实 DSH client 加载方式构建
index.js  cordis.patch.yml       # M4，真实宿主 plugin 入口
examples/  docs/  test/         # 合成数据、真入口与 mock 测试
```

避免为了目录数量拆分；同一权威只定义一次。所有业务 service 不 import CLI/Web/DSH 装配。domain 无 fs/网络/SQLite/宿主依赖；storage/github/git/runner 实现显式 port；组合根注入 Clock、Logger、ProcessFactory、CredentialResolver。测试可替换 adapter，不复制生产业务。

## 4. 核心 Port（本项目建议契约，不是宿主 API）

```ts
interface Runner {
  probe(): Promise<CapabilityReport>;
  start(spec: RunSpec, sink: EventSink, signal: AbortSignal): Promise<RunResult>;
  // resume 为可选能力；只允许同一 cwd/profile/session 且无活跃进程
  resume?(spec: RunSpec, sessionId: string, sink: EventSink, signal: AbortSignal): Promise<RunResult>;
}
interface GitHubPort {
  readIssue(repoId: string, number: number): Promise<IssueSnapshot>;
  readPull(repoId: string, number: number): Promise<PullSnapshot>;
  // 只有控制器可调用；mutationIntent 已在本地持久化且审批有效
  publishPull(intent: PublishIntent): Promise<EffectReceipt>;
}
interface WorkspacePort {
  prepare(taskId: string, baseSha: string): Promise<WorkspaceRecord>;
  inspect(workspaceId: string): Promise<GitEvidence>;
  freeze(workspaceId: string): Promise<CommitEvidence>;
  dispose(workspaceId: string): Promise<void>;
}
```

RunSpec 固化 roleId、profile、provider/model（仅在已证实的实际选择机制可用时）、promptRevision、repoId、baseSha、cwd、审批范围、attemptId、deadline、资源预算。RunResult 区分 process、host turn、domain deliverable 三层；模型输出字段需要独立验证，不授予权限。

Scheduler 每任务/仓库锁、单机事务 CAS 领取，控制器 heartbeat；任何 lease expiry 只进入 reconcile，不立即启动新 worker。服务启动按配置->数据库->adapter probes->recovery->人工授权任务，退出先停止领任务、取消本次运行、持久化状态、清理资源。端口未知则拒绝，不自动 fallback 至全权限或外部 Codex。

## 5. UI/服务边界

未来 DSH 面板：概览、仓库、Issue、运行、审核、配置、实验/诊断。列表使用状态字段和真实时间/预算来源；不得伪造百分比。用户可暂停调度、取消单任务、查看 diff 与失败证据、确认发布。所有写请求均复用 service 的权限与 CAS，不直接写 SQLite。开关区分保存/生效/待重启。API/工具名、路由及 Cordis 生命周期需 M0/M4 实测后冻结。

## 6. 取舍记录

- ADR-001: Headless 子进程作为首选 runner（实有监督用例）；原生 Team 适合后续规划/并行读，不提供工作区隔离。
- ADR-002: GitHub CLI 或 REST 采用一个 adapter；先选择现成 `gh` 并验证 JSON 输出/权限，后续更换 App 凭据，控制器业务不变。
- ADR-003: 私有仓库独立 clone 是推荐的安全基线；可信本地任务可选 worktree，但不能把共享 `.git` 权限交给不可信 worker。
- ADR-004: GitHub PR 人工合并是默认边界，绝不自动关闭 Issue。跨仓库/多进程/自动 webhook 留后期。
