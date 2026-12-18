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
- 当前 runtime 指纹仍未接受，新宿主的隔离证据与 D0–D7 未完整重跑，真实 worker 不准入；未调用真实模型，token/cost 为 unknown。M4 面板、卸载/升级/回滚和完整任务生命周期尚未实现。
