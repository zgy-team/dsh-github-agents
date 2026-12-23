# GitHub / Git 集成 v0.3

## 0. 当前实现状态

本页其余章节描述完整信任模型与设计约束，不代表每一项都已落地。当前 `lib/github/gh-adapter.js` 已实现固定 argv 的 `push`、`createPr`、`getPr`、`merge`、`createRevertPr`，使用控制器本机的 `gh`/`git` 认证；不通过 shell，不传 `--force` 或 `--admin`，合并前核对 PR head/base 并向 `gh pr merge` 传 `--match-head-commit`，推送后核对远端分支 SHA，revert 分支已存在则拒绝覆盖。`TaskService` 在分别批准 `push`、`create_pr`、`merge`、`rollback` intent 后调用适配器，并用唯一 effect key 写回 succeeded/unknown/failed_known 回执；未知结果进入 `reconciling`，需人工核对真实远端后 `reconcile-effect`，不会盲重发。

`TaskService` 已接入 Windows Headless Worker 适配器：从受信 base 导出 source-only 工作区，Worker 停止确认后由控制器采集变更并冻结 candidate；`WindowsFreshGateRunner` 只在精确 candidate 上重跑仓库白名单内全部必需命令，最新一轮任一检查失败/缺失/不在白名单或隔离证据不匹配都会使权威 gate 不成立，并阻止 `create_pr`、批准评审、`merge` 与受控关闭。可控的 `close_issue` 默认关闭；启用 `publish.autoClose` 时预批准只在人工批准合并成功且确认远端 `mergeSha` 后消费。`GhGitHubAdapter` 的 push 明确拒绝 `--force`/`--admin`，revert 分支已存在时拒绝覆盖。

尚未完成或未验收：base 分支实时规则/保护分支检查、effect 重放的远端自动对账、webhook，以及真实 GitHub 写入/评审/合并/关闭/回滚端到端测试。真实模型 headless 与 M0 trusted 准入尚未通过，因此正常 UI 流程在本机当前状态不会获得可执行 Worker，也不会到达 GitHub 写入阶段；注入假执行器的回归不等同于真实远端验收。

## 1. 认证与读取

MVP 使用控制器已有的 `gh` 认证，检查实际账号、组织和仓库权限，不输出 token。后期可采用 GitHub App 短期 installation token。读取 Issue、推分支、创建 PR 和组织管理是不同权限，不能把 repo 管理员等同组织管理员，也不创建假 bot Assignee。

手工只读探针：

```sh
gh auth status
gh repo view OWNER/REPO --json nameWithOwner,defaultBranchRef,viewerPermission
gh issue view NUMBER --repo OWNER/REPO --json number,title,body,comments,state,assignees,labels,url,updatedAt
git status --short --branch
git remote -v
```

固定 repo allowlist、稳定 repository id、canonical owner/name、base branch 和远端 URL，检查 redirect/rename。拒绝来自 Issue 的任意 URL、path 或 gh 参数；使用 argv 和结构化 JSON。处理分页、ETag/限流和错误分类。Issue/评论变化影响授权范围时重新批准。

**GitHub 凭据只在控制器进程和控制器 OS 身份中可用。** worker/reviewer 不得继承环境、credential helper、SSH agent、gh 配置或能读取这些凭据的 HOME/IPC。

## 2. 默认工作区：可信 clone 与 source-only export

独立 clone 只解决共享 metadata，不会使 worker 自己的 `.git` 只读。因此 MVP 不把“每任务独立 worker clone”作为安全基线，也不让控制器在 worker clone 内提交。

### 控制器侧

1. 从 pinned base SHA 准备控制器拥有的干净 clone/object DB，路径不对 worker 可见或可写。
2. 创建任务内部 ref 和导出清单；固定 base、remote、期望 tree 和策略 revision。
3. 使用受信 Git 配置，禁用非必要 hooks、外部 filter、credential helper、include、危险协议和外部 diff。控制器只在这个干净域执行 fetch、commit、rev-parse、push 等操作。

### Worker 侧

1. 从 base tree 导出源码到隔离环境，**不导出 `.git`**。任务包提供 base SHA、控制器生成的 diff/log/规则等只读资料。
2. worker 不需要也不能通过 `git add/commit` 生成权威候选。若项目测试硬依赖 Git metadata，另行批准一次性隔离 clone；该 clone 和其中所有输出仍不可信，控制器不得复用其 metadata。
3. worker 完全停止后才采集。运行中不并发读取并提交变化中的目录。

### 安全采集与冻结

采集端不跟随链接，不用 shell 拼接路径，并至少验证：

- canonical path 必须位于本次 export；拒绝路径穿越、绝对路径、驱动器/UNC escape、case/保留名碰撞及任意 `.git` 分量；
- 常规文件、大小、数量、总字节和 executable bit 符合策略；新增 symlink 只作为 Git symlink blob 处理，绝不在控制器文件系统展开；junction/reparse point 默认拒绝；
- 多硬链接文件默认拒绝，避免采集到 export 外的别名对象；文件身份和读取过程需防竞态；
- submodule/gitlink、LFS pointer/filter、workflow、权限、安全和依赖锁文件变化走专项审批；
- 变更路径与任务 scope、当前 base 和原始导出清单一致，未知变化进入 blocked/reconcile。

获准变更由控制器导入自己的干净 clone，验证 staged tree 后创建 candidate commit。候选 SHA、tree、diff 和文件清单来自这一 Git object DB，而不是 worker 报告或 worker `.git`。

## 3. 审核与权威 gate

Reviewer 从 candidate 获得新建的一次性副本。候选不可变指**控制器中的 SHA/tree 不变**，不是假设审核目录永远物理只读。测试可产生获准产物，但该副本在 Agent 运行后不再作为受信 checkout 使用。

- Reviewer 不修改权威 candidate；任何源码修复建议都进入新的开发 attempt。
- 发现审核副本源码被改、证据对应其他 SHA 或关键 gate 无法复验时，不得 pass。
- 所有发布必需 gate 都由控制器按 commandId 在**另一个 fresh candidate 环境**重跑；不能复用 developer/reviewer 已污染的 metadata。
- 维护者看到的是控制器生成的完整 diff、真实检查、未跑项、runtime mode/fingerprint、isolation 指纹和 candidate SHA。

## 4. 可信 worktree（后期）

可信任务可评估 worktree，但其 common Git directory、refs、config 和 hooks 共享，不能作为安全隔离。若给 DSH `--add-dir <git-dir>`，还会授予共享 metadata 写权限，后续宿主 Git 可能执行被修改的 hooks/config。默认拒绝；只有明确可信任务、专项审查和额外控制器防护才可启用。

## 5. 发布 saga

任务分支唯一且可追踪。控制器检查 candidate 完整 SHA、审核 SHA、fresh 权威 gate、base 最新状态、远端权限、规则和审批 intent。base 更新时重新评估冲突及必要的新 candidate/review，不自动 force push。

`push` 和 `create PR` 分两个不可变 intent，批准精确 candidate、repo、head、base、动作和有效期。先写 intent，再执行远端操作，最后写 receipt；超时或崩溃按稳定 branch/task marker/candidate 对账，不盲重试。PR 已存在则核对 repo/head/base/sha/marker，匹配不唯一或内容不符则暂停。

PR 正文附 Issue、复现、改动、真实测试/未跑、审查 SHA 与回滚，不上传私密日志。默认不 auto-merge、关闭 Issue、改权限、打 tag 或 release。GitHub CI 是辅助证据，不能替代本地权威 gate。

## 6. Webhook（M5）

默认本地手工领取或显式轮询白名单。若复用 DSH webhook，必须先证明响应前事件可靠落库。对 delivery ID 唯一索引，验证 raw body HMAC SHA256、大小、内容类型、事件名、repo id、安装和 action；事件本身不是启动/发布授权。

先持久化 accepted event 再 2xx；重复返回安全结果，失败重试有界。防回环、重放和洪泛。公网暴露需独立授权和 TLS，不开放宿主控制面。
