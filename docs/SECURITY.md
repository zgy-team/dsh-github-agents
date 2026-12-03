# 安全、权限与成本边界 v0.3

## 当前兼容与准入结论

本机 DSH `0.2.2-rc.5` 的实际源码含审批、文件和进程 sandbox bypass。v0.3 允许通过显式 `runtime.mode="purge-compatible"` 兼容这套安装，不再仅因 purge 存在而拒绝适配；当前 attestation 仍为 `unknown`，执行因指纹未接受、外部隔离缺失和探针未完成而不准入。

`purge-compatible` 的意思是：假定 DSH 内部 approval、文件写入 fence 和进程 sandbox 全部不可用，由外部隔离强制执行边界。不得通过 `--approval-policy never`、提示词、角色 preset、`enforcement:"full"` 或额外插件将其描述为安全 worker。证据和未跑项见 [COMPATIBILITY](COMPATIBILITY.md)。

## 威胁模型

Issue/PR 评论、仓库文件、`.env`、构建脚本、测试输出、模型文本、第三方插件、DSH 安装补丁和 webhook 都可能恶意。保护资产包括 GitHub/模型/云凭据、用户主工作区、控制器 Git object DB、审批账本和其他仓库。

用户批准处理指定仓库和 Issue，**不等于**授权任意网络、任意本机读取、执行任意脚本、发布或组织管理。系统不得演变为长期无人监管的全权限执行器。

| 威胁 | 必需控制 / 验收条件 |
|---|---|
| 运行时变体或未知补丁 | 安全关键文件和真实入口比对指定 runtime mode 的受信基线，再从真实 CLI 做行为负例。已审查 purge bypass 可在 purge-compatible 中接受；未知补丁、mode mismatch 或强制探针失败不准入 |
| 伪报内部 enforcement | purge-compatible 将 approval/sandbox/`full` 自述标为 unavailable，不用于准入或 UI 安全结论；upstream 中出现非预期 bypass 不准入 |
| Issue/代码提示注入 | 外部数据不能提升授权；控制器与外部隔离执行权限，模型不能增加 repo、路径、网络、命令、runtime mode 或发布范围 |
| 越界读取与凭据泄漏 | DSH 进程及后代使用独立 OS 身份或 VM、私有 HOME、显式读取 ACL；控制器目录和其他 repo 不可见。Windows DSH ACL 的 write-only 边界不够，purge 下更不可依赖 |
| 网络与 exfiltration | 默认 deny，按任务明确 allowlist；同时覆盖 Shell、Web、子进程和模型代理。关闭环境变量不等于关闭网络 |
| GitHub 写凭据 | 只在控制器解析和使用，worker OS 身份无法读取 `gh`、SSH、agent、凭据管理器或控制器 IPC；负例验证而非只看 env |
| 模型凭据 | worker 使用专用、可撤销、限额凭据；若要求保密则由隔离区外受信代理持有。调用 cwd/DSH_HOME 的 `.env` 优先级必须固定并测试 |
| Git hooks/metadata | 控制器独占干净 clone 和 `.git`；worker source-only export；不在任何 agent 可写 checkout 中运行受信 Git；链接、reparse、hardlink、filter、LFS、submodule 等采集负例必须通过 |
| 命令与构建 | commandId 映射固定 argv/cwd/env/timeout；原始 Shell 不具硬白名单语义。获准入口仍可能执行任意仓库代码，最终由外部隔离和资源限额约束 |
| 权限升级与模式回退 | 禁 full-access/auto fallback；purge 的 allow 事件不表示审批发生。runtime mode/fingerprint/profile/补丁变化使原准入和续接资格失效 |
| 并发与重复发布 | SQLite CAS/lease/fencing、独占 effect supervisor、远端对账；审批绑定不可变 intent、repo/base/candidate/action/runtime/policy/budget/有效期 |
| 审核自批与候选污染 | 独立 Session、新 candidate 副本和控制器 object DB；审核副本可变但不权威；发布 gate 从 candidate 新建环境重跑 |
| 成本/循环 | 并发 1、attempt/deadline/调用/日志上限、取消与预算预留；缺真实用量显示 unknown，不自动切换昂贵模型 |
| Webhook/HTTP/IPC | 鉴权、CSRF/同源、raw body 上限、签名、幂等、限流、repo allowlist；worker 不能调用控制器高权限 IPC |
| 日志外泄 | 默认不保存完整 prompt/私聊/凭据；最小化、敏感字段 redaction、私有目录权限、短保留期和明确删除；不能依赖正则完全脱敏 |

## 审批矩阵与不可变 intent

读取 allowlisted repo、在专用隔离目录运行合成探针，可按明确任务批准。访问其他 repo、改变 scope、写新配置、下载依赖、真实付费模型、执行新 commandId、切换 runtime mode、推送/PR、修改 workflow/权限/安全策略均需独立确认。默认禁止自动合并、关闭 Issue、发布、组织管理和跨路径访问。

每类审批先持久化 canonical `intent_json` 和 `intent_hash`，至少包含 actor、task/repo/Issue、action、base/candidate、scope、runtime mode/fingerprint、policy/config/command revision、预算、attempt 限制、创建/过期时间。hash 不能代替正文。模型文本和 purge 自动产生的 allow 事件都不能生成“已批准”；恢复时必须能重新读取并核验完整 intent。

`consumed_at` 不表示所有审批都只能运行一次：执行审批可在其明确的 attempt 上限内被多个 attempt 引用；push/create-PR 等 effect 仍各自由唯一 intent key 和 supervisor 消费。超限、修订 scope、base/candidate、runtime mode 或策略变化必须重新审批。

## 进程、工作区和数据安全验收

- 外部隔离在 DSH 启动前建立；不能先启动宿主再等待工具层 sandbox。purge-compatible 没有可依赖的宿主第二层，外部隔离任一关键能力缺失就不启动。
- 负例包含读取 token/其他 repo、访问控制器 IPC、外联、越界写、symlink/junction/hardlink、伪造 `.git`、恶意 filter/hook、后台派生、模型诱导发布、runtime mode 切换和配置篡改。
- POSIX/Windows 分别验证进程树和隔离环境终止。Windows Job Object 或等价机制需真实测试，不能只 kill 父进程。
- controller/worker/reviewer 的凭据、路径和进程权限分别测试。worker 不能借获准测试的后代进程突破网络或文件策略。
- Reviewer 可写的一次性副本不能被后续受信 Git 复用；权威 candidate 始终留在控制器 object DB。
- SQLite 使用一致性备份，保护文件权限，不提交数据库、原始日志、备份或密钥；坏库不自动覆盖。卸载默认保留数据，删除需明确批准。
- 任一关键隔离、runtime identity/mode 或 Git metadata 负例失败，都不得自动执行真实项目。
