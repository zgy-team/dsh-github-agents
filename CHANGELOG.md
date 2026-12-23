# Changelog

## 未发布

- 设计稿完善为 v0.3：新增显式 `upstream` / `purge-compatible` 运行时变体；允许保留并适配本机 dsh-purge，不再仅因 bypass 存在拒绝兼容。purge 下内部 approval/sandbox 一律视为 unavailable，必须由外部隔离、mode 绑定指纹和分模式探针补偿。
- 设计稿 v0.2：增加运行时完整性/行为准入、外部 OS/VM 隔离、Windows 安全启动、commandId 网关、控制器独占 Git metadata、source-only export、安全采集、一次性审核副本和 fresh 权威 gate；审批持久化完整 canonical intent。
- 补充[本机兼容性预检](docs/COMPATIBILITY.md)：记录 DSH `0.2.2-rc.5`、Node `v24.21.0`、真实命令退出码和 purge 安全关键源码差异。本机设计上有条件兼容，但当前 attestation 为 `unknown`，真实任务仍未准入。
- 初始技术设计、DSH 固定源码证据、权限边界、任务流程、Agent 角色模板与实施路线图。
- 新增 M0 runtime identity/JCS 指纹、fail-closed attestation、Windows 固定 argv launcher、外部隔离、commandId 网关与 Headless NDJSON 基础实现及回归。
- 新增 `@zgy-team/dsh-github-agents` `0.1.0-alpha.0` 最小控制面 bundle：复用 `RuntimeService`，提供状态和 attest，Cordis 释放时清理服务；worker 执行和 GitHub 写入保持 unavailable。
- 在本机 DSH `0.3.0-rc.2` 的独立 HOME 中完成真实 npm 包安装、bundle 启用、服务注入、fail-closed attestation 和释放测试；修复 Electron 读取物理 ASAR 与官方 profile 根配置/readiness 装配问题。完整回归 51 通过、0 失败、12 跳过。
- 将同一 npm 包安装到本机实际 Desktop profile 并在插件页确认启用，保留原有 12 个 bundle。安装时复用 profile 已有 pnpm store，解决独立 store 及最小环境默认 store 不匹配导致的两次退出 1；受控 desktop-host 注入、attestation 和释放验证退出 0。普通 Desktop 未提供 manifest 时保持 `configured:false`，不开放任务执行。
- 新增开放 Issue 有界轮询、SQLite 收件箱持久化去重、正文更新与人工接受/忽略队列；接入同一 `TaskService`、任务 CLI 和 DSH “Issue 审核”面板。默认 `review` 模式不自动调用模型或回复 Issue，接受任务与后续运行/写入仍需人工批准及真实准入。
- 新增 `0.1.0-alpha.4` 候选包，声明兼容 DSH `0.3.0-rc.2 || 0.3.0-rc.4`，以匹配本机宿主升级；版本兼容声明不代替真实面板、运行时准入或隔离验证。
- 修复带 `schemaVersion`、`repositories` 和嵌套部分配置时未合并默认值的问题；实机使用的 `scheduler: { autoClaim: false }` 与 `issueIntake` 配置现可通过校验，执行仍保持默认禁用。
- 修复控制器 API 在 Desktop 中的注册时序：通过真实 `ctx.inject(['connection'])` 注册 owner-authenticated 路由；SQLite 默认路径不再依赖连接是否已就绪。
- 新增 `0.1.0-alpha.5` 候选包；修复无 GitHub 适配器的只读 CLI 仍自动轮询、产生 `github_issue_intake_unavailable` 假错误的问题。只读列表/收件查询不自动启动调度，显式 `sync-issues` 与 Desktop 收件生命周期不变。
- alpha.4 与 alpha.5 均通过官方 CLI 安装到本机 DSH/Desktop `0.3.0-rc.4`；最终 alpha.5 实测面板无 HTTP 404，自动轮询与手动同步均为错误 0。当时远端没有开放 Issue，真实 Issue 入队后的接受/忽略闭环仍 not-run。
- 新增 `0.1.0-alpha.9` 候选包：修复 purge-compatible Headless 固定 argv、私有 profile provisioning、Worker NDJSON/真实退出码/整树停止门禁及 npm 原生 helper 打包；Windows launcher contract 为 `windows-direct-v2`。Issue 面板区分刷新与操作错误，逐仓库同步失败显示 repoId、错误码和原因，不再误报同步成功。
- alpha.9 已通过官方 CLI 安装到本机实际 Desktop 与隔离 `dga-install-test` profile，`plugin list` 均确认 `0.1.0-alpha.9`。完整回归 127 项中 114 通过、0 失败、13 按设计跳过；12 个显式隔离项及 1 个真实无凭据负例另以独立命令通过。完整性与 D0 通过，synthetic Windows 外部隔离证据通过；早期 `NetUserAdd` 错误 5 不再是当前阻断。
- 当前 runtime 指纹仍未接受，decision 为 `unknown`；D1–D5 与 D7 未完成，D6 为 `not-run`，真实 Worker 不准入。真实面板启动轮询和手动同步均为错误 0；经维护者授权创建的真实测试 Issue `#1` 已自动入队，并在实际 Desktop 接受为 `planned` 任务，无 attempts、无待审批、无自动评论或关闭。真实忽略仍为 `not-run`。未调用真实模型，token/cost 为 `unknown`；完整任务生命周期、恢复演练和 GitHub 发布写入仍未验收。
