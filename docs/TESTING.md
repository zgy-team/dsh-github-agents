# 验收与测试策略

此文件定义待执行的验收，不是测试报告。M0 首先选择实际支持的 Node/DSH/平台并记录证据。建议 `npm test` 为全量入口，Node 内置 test；CLI/adapter 测试使用真实注册/调用入口，而非仅检查字符串。

| 层 | 必测 |
|---|---|
| domain | 状态合法跳转、审批过期/sha 变化、优先级、依赖环、预算/权限拒绝 |
| storage | 真 SQLite 事务、双连接 CAS、租约 fencing、崩溃恢复、坏库备份、迁移回滚 |
| runner | mock child 流拆包、CRLF、无 final、非零退出、终端错误、超大输出、取消/timeout；真实 DSH 版本探针 |
| workspace | 临时 Git repo/裸远端、分支/基线锁定、独立 clone、恶意 symlink/junction、脏目录保护、确认 PID 停止才清理 |
| GitHub adapter | mock gh/REST 正负例、401/403/429/5xx、分页、远端未知结果、重复 PR/comment、base 移动、未授权 push 拒绝 |
| workflow | 通过真实 CLI 指定 Issue -> 执行 mock -> 冻结 SHA -> 审查 -> 待批准 -> fake remote PR；失败/修订/取消/重启全链路 |
| security | 越界路径/读取 token、模型诱导发布、危险脚本/metadata、重复 claim、审核自批、日志脱敏、敏感变更审批 |
| DSH plugin/web | 真装配/卸载、profile 隔离、DOM/CDP、鉴权/CSRF/大小、重复 mount、请求/进程清理、打包安装（M4） |

## 真机最小演练

1. 创建 disposable 私有测试仓库，仅含合成代码与一个可复现的小 Bug，配置测试账号和最小权限；不使用生产仓库、真实用户数据或自动 webhook。
2. 记录 DSH/Node/Git/gh 版本、平台、profile 与模型选择能力；使用临时 DSH_HOME 和 data root，确认凭据安全。运行 D0–D5。
3. 通过控制器真实入口准备任务、开发并独立审查；核对 SHA、真实命令退出码、测试日志；故意让一个测试失败，确认不得进入待发布。
4. 模拟取消、进程崩溃、重启后未知远端状态；无重复 worker/PR，不能丢未提交 diff，人工恢复可验证。进行负向权限探针，验证工作区外读写与 token 访问确实被拒。
5. 人工审批一条测试 PR；验证远端 head/base、Issue link、审查记录、CI（若有）。禁止自动 merge/close。再试拒绝审批与 stale SHA。回滚/清理只操作本次资源。

## 性能与成本门槛

先测单 worker 基线：任务/审核墙钟、模型调用/可用 token、失败率、每个成功候选的成本；再逐步并发 2 评估资源消耗、文件冲突和吞吐。不同模型与复用策略使用同一批合成 issue 对照。无 usage 数据标 unknown，不伪造成本。把自动化收益与模型费用分开；不能因多 Agent 形式推断更省 token。

## 提交证据模板

- 基准/候选完整 SHA、Issue、环境/依赖及实际 profile。
- 原问题最小复现、预期/实际、修改文件与公开接口。
- 测试命令、真实退出码、通过/失败/跳过数、未跑原因、脱敏证据路径。
- 实际入口（CLI、宿主、Web、GitHub）的请求和观察结果；仅 mock 的部分标明。
- 数据备份/回滚、重启生效条件、依赖与风险。审核者独立复跑后由维护者决定是否关闭与发布。
