# Changelog

## 未发布

- 设计稿完善为 v0.3：新增显式 `upstream` / `purge-compatible` 运行时变体；允许保留并适配本机 dsh-purge，不再仅因 bypass 存在拒绝兼容。purge 下内部 approval/sandbox 一律视为 unavailable，必须由外部隔离、mode 绑定指纹和分模式探针补偿。
- 设计稿 v0.2：增加运行时完整性/行为准入、外部 OS/VM 隔离、Windows 安全启动、commandId 网关、控制器独占 Git metadata、source-only export、安全采集、一次性审核副本和 fresh 权威 gate；审批持久化完整 canonical intent。
- 补充[本机兼容性预检](docs/COMPATIBILITY.md)：记录 DSH `0.2.2-rc.5`、Node `v24.21.0`、真实命令退出码和 purge 安全关键源码差异。本机设计上有条件兼容，但当前 attestation 为 `unknown`，真实任务仍未准入。
- 初始技术设计、DSH 固定源码证据、权限边界、任务流程、Agent 角色模板与实施路线图。
- 当前仍只有文档、提示词与示例配置，无运行时代码或可安装插件；未调用真实模型，D0–D7 端到端验收未完成。
