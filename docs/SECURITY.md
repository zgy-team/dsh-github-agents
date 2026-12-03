# 安全、权限与成本边界

## 威胁模型

Issue/PR 评论、仓库文件、构建脚本、测试输出、模型生成文本、第三方插件、外部 webhook 可能恶意；GitHub 凭据与用户主工作区属于保护资产。用户只批准处理指定仓库和 Issue，不自动授权任意网络调用、执行代码、发布或组织管理。禁止把系统设计成长期无人监管的全权限执行器。

| 威胁 | 控制措施 / 必验条件 |
|---|---|
| Issue/代码提示注入 | 内容标记外部数据，权限由控制器与宿主 sandbox enforcing，模型不能增加授权；工具层拒绝额外 repo、路径、发布操作 |
| 凭据泄漏 | controller/worker 进程分离；构造最小环境白名单（不能继承 GH_TOKEN、SSH agent socket、云凭据、用户 home secrets）；模型认证只用实际 DSH 受控机制，验证 worker 无法读控制器凭据；若无法隔离，禁无人值守 |
| Git hooks/恶意构建 | 独立 checkout、只读固定 SHA 审核、受信 Git adapter 防止执行未经批准的 hook/filter；网络/构建需明确授权；工作区只允许必要路径 |
| 跨路径读写 | canonical path 验证、防 symlink/junction、真实 OS/DSH sandbox 负例；worktree 不等于安全 sandbox；无法证明隔离就不运行 |
| 权限升级 | 禁 full-access fallback；未授权外部操作由 service 拒绝；Agent preset/提示词只是角色隔离，不是安全边界 |
| 并发与重复发布 | SQLite CAS/lease/fencing、独占 effect supervisor、远端对账，审批绑定 repo/base/sha/动作/有效期 |
| 审核自批 | 独立 Session 和候选 SHA；不同目录；不读取或修改未授权开发数据；同一模型也不等于独立人类审核 |
| 成本/循环 | 并发1、attempt 上限、deadline、预算守卫、取消/降级，缺精确 token 时显示 unknown；绝不自动切换昂贵模型 |
| Webhook/HTTP | 身份验证、CSRF/同源、raw body 上限、签名、幂等、限流、白名单；不开放未鉴权本地路由 |
| 日志外泄 | 默认不保存完整 prompt/私聊；最小化、敏感字段 redaction、私有目录权限、短保留期、明确删除流程；不能依赖正则完全脱敏 |

## 审批矩阵

读取 allowlisted repo、在专用目录运行合成探针：按用户明确任务批准。访问其他 repo、改变 scope、写新配置、下载外部依赖、真实付费模型评测、执行新脚本、推送分支/PR、修改 workflow/权限/安全策略均按风险独立确认。默认禁止自动合并、关闭 Issue、发布、组织管理、访问其他本机目录、泄漏凭据。审批记录 actor、scope、intentHash、revision、expiresAt；不能由模型文本生成“已批准”。网络禁用导致依赖不可用时标 blocked，不能借 `never` approval 放行。

## 进程和数据安全验收

真实测试包含恶意 Issue 要求读取 token、越界 symlink/junction、恶意测试尝试访问 sibling、写 `.git`、尝试 push、配置篡改、错误取消、双进程 claim、远端发布超时与重复、审核 SHA 变化。POSIX/Windows 各自独立验证进程树终止（Windows Job Object 或等价机制，需实现与实测；不可仅依赖 kill 父进程）。数据备份采用 SQLite 一致性备份，保护文件权限，不提交运行数据库、原始日志、密钥；坏库不自动覆盖。用户卸载插件默认保留数据；删除需明确批准。任何关键隔离负例未通过均不得自动执行真实项目。
