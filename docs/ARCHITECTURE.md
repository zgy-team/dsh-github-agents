# 架构设计 v0.3

## 1. 范围与信任边界

独立项目、单机多仓库、可审查任务。运行时唯一任务账本为本地 SQLite；GitHub 是 Issue/PR 与远端 Git 状态的权威；DSH 是 Agent Session 与模型运行的权威；**只有控制器持有的干净 Git checkout/object database 是候选提交的权威**；worker 文件、报告和事件均不可信。跨系统无事务，用可重入 saga、对账与人工恢复处理副作用，不宣称 exactly once。

MVP 不包含自动合并、组织级公网 webhook、跨机器调度、复杂团队编辑同一工作区或调用 Codex。仅处理明确授权的单个 Issue；关闭 Issue 只通过单独人工批准，或在配置允许时登记预批准并由受信控制器在人工批准合并确认后消费。Node ESM；SQLite 使用 `node:sqlite`，按实际 Node 版本验证；CLI/控制器与宿主 adapter 分开测试。

三个前置边界不可省略：

1. **Runtime admission**：版本、入口、安全关键文件、profile、runtime mode 和行为负例均通过才可运行。支持 `upstream` 与 `purge-compatible` 两种显式变体；当前本机选择后者，但仍待指纹接受和真实探针，见 [COMPATIBILITY](COMPATIBILITY.md)。
2. **External worker isolation**：DSH 进程本身及所有工具后代运行在独立 OS 身份或一次性 VM 中。upstream 的 DSH sandbox 只做纵深防御；purge-compatible 直接假定内部 approval/sandbox 不可用。
3. **Trusted Git metadata**：控制器独占干净 clone 和 `.git`。worker 默认只得到无 `.git` 的源码导出；独立 clone 不再被视作 metadata 隔离。

`trusted` attestation 表示“匹配指定 mode 下维护者接受的精确指纹并通过探针”，不表示“未经 purge 修改”。mode 和 fingerprint 必须绑定任务、attempt、审批及 Session 续接；runtime mode 不得自动切换，purge 模式缺失外部隔离时不准入。

## 2. 部署拓扑

```mermaid
flowchart TD
    U[维护者 CLI / 后续 DSH 面板] --> C[本地受信控制器]
    C --> P[策略、运行时准入与审批]
    C --> S[(SQLite 任务账本)]
    C --> G[受信 GitHub/Git adapter]
    G --> H[GitHub Issue / PR / 远端 Git]
    C --> T[控制器干净 clone 与 object DB]
    T --> X[安全源码导出 / 采集与冻结]
    C --> I[WorkerIsolation adapter]
    I --> R[隔离环境中的 DSH Headless]
    X --> A[无 .git 的 worker 源码目录]
    R --> A
    A --> X
    X --> F[不可变 candidate SHA]
    F --> V[新建审核/权威 gate 环境]
    C --> E[结构化证据采集]
    E --> S
```

控制器初期是本地 CLI 进程，通过隔离 adapter 的 `ProcessFactory` 启动 Headless。DSH 插件入口复用同一 `RuntimeService` 与唯一 `TaskService`，不再拥有第二套状态源或 scheduler：在 Windows 且提供受信 `manifestPath` 时装配 `WindowsHeadlessWorkerRunner` 和 `WindowsFreshGateRunner`，并在 `scheduler.autoClaim=true` 时运行周期 ticker；GitHub 适配器复用同一人工审批、effect intent 与回执账本。独立 `bin/dga.mjs task ...` 暂未注入这些运行器或运行准入。如需守护进程，明确 IPC 鉴权和生命周期，避免 GUI 重载启动两个 scheduler。

Worker 与 controller 不共享凭据、HOME、可写 Git metadata 或任意本机路径。模型与测试产生的结果均为不可信输入。隔离环境外的模型代理（如需要）只暴露冻结 route 和额度，不暴露通用凭据或任意代理能力。

## 3. 目标目录（按阶段实建）

```text
README.md  AGENTS.md  CHANGELOG.md
package.json
bin/dga.mjs
lib/
  app/index.js                   # 唯一组合 service/资源
  domain/                       # 状态机、动作、错误、策略纯函数
  config/                       # 单一字段定义、验证、快照、版本
  storage/                      # SQLite migration、repos、事务、备份
  github/                       # 权限受限的 Issue/PR adapter
  git/                          # 可信 clone、对象、导出、采集、候选与证据
  runner/                       # Headless、NDJSON、进程、runtime probe
  isolation/                    # OS 身份/VM、网络、进程树、环境生命周期
  commands/                     # commandId 网关与权威 gate runner
  workflow/                     # 任务、审批、独立审核、发布 saga、恢复
  scheduler/                    # lease、并发、预算、重试
  agents/                       # role registry、模板渲染、结果验证
  security/                     # runtime attestation、capability、路径、secret ref
  observability/                # 事件、日志、进度、审计
  adapters/cli/
  adapters/dsh/                 # 最小控制面接入，不拥有第二套 service
  adapters/web/
prompts/
client/
index.js  cordis.patch.yml       # 最小控制面 bundle，已实测安装与加载
examples/  docs/  test/
```

同一权威只定义一次。业务 service 不 import CLI/Web/DSH 装配；domain 无 fs/网络/SQLite/宿主依赖。组合根注入 Clock、Logger、ProcessFactory、CredentialResolver、WorkerIsolation 和 CommandGateway。测试可替换 adapter，不复制生产业务。

## 4. 核心 Port（本项目契约，不是宿主 API）

```ts
interface RuntimeProbe {
  attest(): Promise<RuntimeAttestation>;
}

interface WorkerIsolation {
  probe(): Promise<IsolationReport>;
  prepare(spec: IsolationSpec): Promise<PreparedWorker>;
  stop(workerId: string, signal: AbortSignal): Promise<IsolationStopEvidence>;
  dispose(workerId: string): Promise<void>;
}

interface Runner {
  start(spec: RunSpec, sink: EventSink, signal: AbortSignal): Promise<RunResult>;
  resume?(spec: RunSpec, sessionId: string, sink: EventSink, signal: AbortSignal): Promise<RunResult>;
}

interface Workspace {
  prepareTrusted(taskId: string, baseSha: string): Promise<TrustedCheckout>;
  exportWorker(workspaceId: string): Promise<WorkerExport>;
  ingestAndFreeze(workspaceId: string, expectedRevision: number): Promise<CommitEvidence>;
  prepareReview(candidateSha: string): Promise<ReviewWorkspace>;
  dispose(workspaceId: string): Promise<void>;
}

interface CommandGateway {
  run(commandId: string, input: CommandInput, signal: AbortSignal): Promise<CheckEvidence>;
}
```

`PreparedWorker` 包含 opaque launch descriptor、隔离身份、workspace mapping、credential reference 和 stop evidence，不把宿主字段泄漏进 domain。`RunSpec` 固化 role、profile、route、prompt/config/command policy revision、repo、base、cwd、attempt、deadline、预算、runtime mode/fingerprint 和 isolation revision。purge-compatible 的 launch descriptor 必须标记内部 approval/sandbox 为 unavailable，不能把宿主 `full` 自述转换为隔离保证。

`Workspace.ingestAndFreeze` 只在控制器干净 clone 中执行 Git。它校验 worker export 的路径、文件类型、链接、大小和变更范围，再生成候选对象；不得在 worker 可修改的 `.git` 上运行高权限 Git。权威 candidate 一旦生成就存在于控制器 object DB，worker/reviewer 后续行为不能改变它。

`CommandGateway` 只接受已批准 commandId 和结构化参数。原始任意 Shell 若被某实验启用，其输出只能是 reported-only，不能成为权威 gate。

## 5. 工作区与审核生命周期

1. 控制器从 pinned base 建立/复用经过校验的干净 clone，创建任务专属内部 refs；worker 无权访问其 metadata。
2. 从 base tree 导出源码到隔离环境，不导出 `.git`。需要的 Git 历史、diff 和规则由控制器生成只读任务资料。
3. worker 完成并完全停止后，采集端以不跟随链接的方式检查 export，将获准变更导入干净 clone，生成 candidate SHA。
4. Reviewer 使用控制器从 candidate 新建的一次性副本。候选不可变指 SHA/对象不可变，不要求测试目录物理只读。
5. Reviewer 的测试可能修改一次性副本；该副本不得再被控制器当作干净 checkout 使用。所有发布必需 gate 在新的、由 candidate 创建的隔离环境重跑。
6. 清理先停任务，再停止整棵进程树和隔离环境，最后处理本项目拥有的目录。未知进程状态或采集失败一律 reconcile/blocked，不删除唯一证据。

## 6. 调度、恢复与 UI 边界

Scheduler 每任务/仓库锁、SQLite CAS 领取、fencing 和 heartbeat。lease expiry 只进入 reconcile；必须确认 DSH、工具后代和隔离环境均停止后才重试。外部 effect 由唯一 supervisor 按 intent/receipt 对账。

启动顺序：配置 -> 数据库 -> runtime/isolation/command probes -> recovery -> 已授权任务。探针失败只可用于显示和受控清理，不能启动新 worker。退出先停止领取，再取消运行、等待退出证据、持久化并对账。

未来面板显示真实状态、runtime mode/fingerprint、isolation 指纹、实际模型、预算来源和证据。purge-compatible 必须标明内部 approval/sandbox unavailable，不能将宿主 `full` 自述显示成有效隔离。所有写请求复用 service 的权限与 CAS；开关区分保存/生效/待重启。未通过探针的能力显示 unavailable/blocked，不显示可开启按钮。

## 7. 取舍记录

- ADR-001：Headless 子进程仍是首选 runner，但必须位于外部隔离环境内。
- ADR-002：先使用受信控制器已有的 `gh`，后续可换 GitHub App；业务不依赖具体凭据实现。
- ADR-003：默认“控制器干净 clone + worker source-only export”；独立 worker clone 和 worktree 都不是安全边界。可信 worktree 留后期。
- ADR-004：PR 必须由维护者单独批准合并，禁止自动合并；Issue 关闭必须单独人工批准，或由维护者在 `publish.autoClose=true` 时提前登记预批准，且仅在控制器确认人工批准合并成功后消费，绝不在 PR 仍开放或合并未确认时自动关闭。
- ADR-005：upstream 的 DSH sandbox/approval 只做纵深防御；purge-compatible 将它们视为 unavailable。运行时身份/mode、外部读取/网络隔离和进程终止是独立验收项。
- ADR-006：worker/reviewer 命令结果是证据线索；发布所需 gate 由控制器按 commandId 在 fresh 环境执行。
- ADR-007：Windows launcher 直接启动经校验的 executable/CLI entry，禁止默认退回 shell 拼接。
- ADR-008：dsh-purge 是可审查、可有条件接受的 runtime 变体，不是需要隐藏的例外；mode/fingerprint 显式绑定任务与审批，未知补丁和自动 mode 回退均不准入。
