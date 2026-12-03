# GitHub / Git 集成

## 1. 认证与能力

建议 MVP 使用控制器已有 `gh` 认证（`gh auth status`，检查实际账号、组织、仓库权限；不输出 token）。GitHub REST API 作为替代 adapter，后期可采用组织安装的 GitHub App 和短期 installation token。仅读取 Issue/PR 时最小 read 权限；发 Issue 评论需要对应写权限，推分支需要 contents write，创建 PR 需要 pull requests write，组织仓库创建需组织许可及相应 administration write。不要把 repo 管理员等同组织管理员。GitHub App/Assignee 名称、GitHub Actions runner 与 DSH Agent 是不同概念，MVP 不创建假 bot 账号。认证参考 [REST authentication](https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api)、[repo API](https://docs.github.com/en/rest/repos/repos#create-an-organization-repository)。

示例只用于手工探针（无需交给模型）：

```sh
gh auth status
gh repo view OWNER/REPO --json nameWithOwner,defaultBranchRef,viewerPermission
gh issue view NUMBER --repo OWNER/REPO --json number,title,body,comments,state,assignees,labels,url,updatedAt
git status --short --branch
git remote -v
```

固定 repo allowlist、稳定 repository id、canonical owner/name、基线 branch、远端 URL，检查 redirect/renamed repo。拒绝来自 Issue 的任意 URL、path 或 gh 参数。使用 argv、结构化 JSON，不把 markdown 注入 shell。分页、ETag/限流、API 错误分类；Issue 变化影响授权范围时要求重新批准，不直接使用旧任务包。gh CLI 支持的 JSON 字段以实际 `gh ... --help` 为准。

## 2. 工作区与 Git 安全

优先单独 clone（每任务物理目录、独立 `.git`，远端使用受信 fetch）；从 pinned base SHA 创建唯一 branch，不在用户 checkout 执行重置或清理。审核另起只读 checkout 到冻结 SHA。目录在专用 data root 下，以本地生成 task id 命名，拒绝 symlink escape、路径穿越、未知/用户目录、UNC/Windows junction（实际 canonicalize）。任务终止后只清理本项目拥有且确认无活进程的目录，脏数据先保存 diff/备份；不使用 `git clean -fdx` 或强制删用户目录。

可信任务可选 worktree（[Git worktree 官方文档](https://git-scm.com/docs/git-worktree)）：

```sh
# 受信控制器示例；变量来自已验证本地记录而非 Issue
 git fetch origin dev
 git worktree add -b dga/issue-70/task-EXAMPLE /ABS/OWNED/worktree BASE_SHA
 git worktree list --porcelain
```

worktree 共享 common Git directory、refs、config、hooks，不能作为安全隔离；若 DSH 要 `--add-dir` 才可写 Git metadata，则默认拒绝此授权，改独立 clone 或由 supervisor 提交。禁止用不可信 repo hooks/config/filters 在高权限进程执行 Git；受信 Git 环境禁用非必要 hooks、外部 filter、credential helper、include、危险协议/外部 diff driver，验证 staged 内容、symlink、子模块、LFS、路径与远端。独立 clone 仍有恶意代码风险，沙箱必须单独验证。

## 3. 发布 saga

任务分支唯一且可追踪，例如 `dga/issue-70/<task-id>`；真实 base branch 来自配置（鱼塘为 dev，通用项目不硬编码）。控制器检查 `git status`、候选完整 SHA、审核 SHA、基线最新状态、远端权限、规则及批准 token；如果远端 base 更新，重新评估冲突与必要的 rebase/review，不让模型自动 force push。发布前扫描敏感内容、workflow/权限/依赖/锁文件变更（此类需要显式专项审批）。

`push` 和 `create PR` 分两个 intent，批准精确 candidate SHA、repo、head、base、动作及有效期。查询远端 head 和 PR 结果，不以文本输出认定成功。PR 已存在则核对 repo/head/base/sha/idempotency marker；重复或未知暂停。PR 正文附 Issue、复现、改动、真实测试/未跑、审查 SHA 与回滚；不上传私密日志。默认不 auto-merge、关闭 Issue、改组织权限、打 tag、发 release。GitHub CI 仅辅助证据，非必然绿色。

## 4. Webhook（M5）

默认本地手工领取或显式轮询白名单。官方 DSH webhook 适配器能验签，但其 dispatch 非持久；若使用它，必须证明响应前事件已可靠落库，否则另建受控 ingress/轮询对账。对 GitHub delivery ID 唯一索引，验证 raw body HMAC SHA256、大小、内容类型、事件名、repo id、安装及 action；Webhook 事件本身不是启动/发布授权。HTTP 先持久化 accepted event 再 2xx；重复返回安全结果，失败重试有界。防回环（自己发的评论/PR 不再次触发任务）、重放与洪泛，所有公网暴露需单独维护者授权和 TLS；不开放宿主控制面到公网。
