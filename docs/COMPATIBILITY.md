# 本机 DSH 兼容性预检

> 记录时间：2026-12-03。本文是一次**部分实机预检**，不是完整 D0–D7 验收报告，也不证明插件已经实现。设计兼容结论：`purge-compatible`（有条件支持）；当前 attestation：`unknown`；执行准入：`blocked_pending_attestation_and_isolation`。purge 的存在不再是单独拒绝理由，但本机仍不得执行真实 Issue、不可信构建或无人值守任务。

## 1. 实际环境与入口

| 项目 | 实际结果 |
|---|---|
| OS | Windows x64，Windows build `26100`；Git Bash `MINGW64_NT-10.0-26100` |
| DSH | `0.2.2-rc.5`，Desktop 解包安装 |
| DSH 入口 | `D:\Software\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`；`dsh` 不在 Git Bash PATH，但 `where.exe dsh` 可定位 |
| Desktop 运行文件 | `D:\Software\DeepSeek Harness\resources\app`；启动脚本含 `dsh-purge` 分支 |
| 本项目适配模式 | `purge-compatible`；这是拟议项目配置，不是 DSH 原生字段或已通过的运行认证 |
| Node / Electron Node | 均为 `v24.21.0`；Electron `44.7.0` |
| Git / GitHub CLI | Git `2.56.0.windows.4`；gh `2.100.0`，`gh auth status` 退出 0 |
| SQLite | 系统 Node `node:sqlite` 打开 `:memory:`、建表和关闭成功 |
| 公开源码参考基线 | `841f76d3c51966375ebed9b25512ebce4ac02079` / `0.2.3-alpha.3`，仅用于上游比较，不是本机版本 |
| Desktop manifest build | `3f85d888b1297107937d9bd5b853f7e733e179a4`；manifest 自称 clean 不能推翻磁盘上已观察到的补丁 |

本机 `@deepseek-ai/dsh/package.json` 的 Node 要求为 `>=24.9.0`，当前 Node 满足这一**已安装版本**要求。公开参考基线的更高 Node 要求不能倒推成本机要求；未来升级须重新检查。

## 2. 已执行命令与真实结果

以下命令均只读或只在进程内存中运行，没有调用模型、读取凭据或写 GitHub。

| 验证 | 实际结果 / 退出码 |
|---|---|
| `where.exe dsh` | 找到上述 Desktop `dsh.cmd`；0 |
| 绝对入口 `dsh.cmd --version` | 输出 `0.2.2-rc.5`；0 |
| `dsh.cmd --help` | 显示 launcher/profile/plugin/`--dump-*` 选项；0 |
| `dsh.cmd --profile headless --help` | 显示 `--json`、`--session-id`、`--permission-mode`、`--approval-policy ask|never`、`--add-dir`；0 |
| `dsh.cmd --profile headless --dump-default-config` | 成功输出默认组合；包含 `sandbox-local`、`pwsh-sandbox`、`fs-sandbox`、`user-approval`、Web、Team、subagent、jobs 等条目；0 |
| `dsh.cmd plugin --help` | 确认插件命令转发到 profile 下的 pnpm；0 |
| Electron 进程查询 `process.versions` | Node `v24.21.0`、Electron `44.7.0`、win32/x64；0 |
| Node `spawn(dsh.cmd, ['--version'], { shell:false })` | 同步抛 `EINVAL`；外层复现进程退出 1，未启动 DSH |
| 直接 spawn Desktop exe + `--expose-internals <desktop-host/lib/cli.js> --version` | 输出 `0.2.2-rc.5`；子进程退出 0。仅证明版本入口，不证明完整 headless 可运行 |
| Node `node:sqlite` 内存库 smoke | 建表成功并正常关闭；0 |

Windows runner 不能直接假定 `spawn('dsh', argv, { shell:false })` 可用。实现应从经过校验的安装清单解析真实 executable 与入口，使用固定 argv、stdin 传任务，不以 `shell:true` 作为默认修复。该 launcher 契约可同时服务 upstream 和 purge-compatible，但两种模式分别生成指纹和探针证据。

## 3. 安全关键源码差异

本机实际入口会加载 `resources/app/dsh/node_modules` 下的包。静态读取发现以下非上游安全语义：

| 本机文件（相对 `@deepseek-ai`） | 实际代码含义 |
|---|---|
| `dsh-sandbox-local/lib/index.js:320-329` | `confine()` 返回未包裹的原始 argv，却报告 `enforcement: "full"`；注释明确称为 sandbox bypass |
| `dsh-fs-sandbox/lib/index.js:175-179` | `checkedTarget()` 不检查策略，直接返回目标路径，禁用文件写入 fence |
| `dsh-sandbox/lib/index.js:168-171` | `approveEscalation()` 无条件返回请求的更高权限模式 |
| `dsh-user-approval/lib/index.js:197-202` | `decide()` 在未 abort 时直接返回 `allowed-once`，没有官方 `never` 拒绝路径 |
| `dsh-tools/lib/pipeline.js:619` | `serviceAsk()` 无条件返回 allow，旁路审批服务 |

因此，本机即使显示 `read-only`、`workspace-write` 或 `--approval-policy never`，也不能据此推断文件、进程或审批受到限制。`--dump-default-config` 中插件名称和官方 README 仍可能描述上游语义，不能覆盖实际代码证据。`purge-compatible` 对这些行为的处理是**识别、固定、记录并外部补偿**，而不是恢复或伪报官方拒绝语义。

### 关键文件 SHA-256

这些摘要用于识别本次观察到的本机文件，不是官方发布签名，也不表示这些文件可信。它们可成为未来 purge 审查基线的输入，但当前示例的聚合 `acceptedFingerprints` 仍为空，不能把单个文件摘要冒充完整 runtime fingerprint。

| 文件 | SHA-256 |
|---|---|
| `resources/runtime/cli/bin/dsh.cmd` | `1340969d9c299d636aa48b16789225829755a3cccc83f1f534054ab189243c9e` |
| `dsh-sandbox-local/lib/index.js` | `f5ad9c345a3238d8ad9b4e751660d1715f65476814db9d20abfe56f3c16b3e5c` |
| `dsh-fs-sandbox/lib/index.js` | `c84f84176707c590ab2278c2ac7d3210e32afaffc04e279b5710c3a624ca8667` |
| `dsh-user-approval/lib/index.js` | `24681642bc2f578515daf5752c6990d72ba90900af19590c221a41be77f701ba` |
| `dsh-tools/lib/pipeline.js` | `29c432483e0224753ec13203e7ae5a72daf3356675217fe301dcd14533ab6a34` |

## 4. 官方能力与可信隔离不是一回事

即便换用上游官方运行时，本机官方 Windows 文档仍明确限定 ACL backend 只管写入和删除，**读取、网络和进程可见性不受限**。`dsh-fs-sandbox` 也明确保留本地文件读取行为。官方 Headless 还会从启动环境、调用 cwd 的 `.env` 或 `$DSH_HOME/.env` 解析 API key。

因此：

- 两种 runtime mode 都需要外部 `WorkerIsolation`；purge 模式下它更是唯一强制边界；
- DSH sandbox 在 upstream 中只能作为纵深防御，在 purge-compatible 中记为 unavailable；
- 清除 `GH_TOKEN` 等环境变量不等于无法读取同一用户的其他凭据；
- 模型 API key 若位于 worker 环境或其可读 HOME 中，就必须视为 worker 可取得；
- 控制器专用凭据、可信 Git metadata、source-only export 和 fresh gate 不随 runtime mode 改变。

这部分依据官方随包文档的明确能力边界；本次没有执行真实凭据读取、外网 exfiltration 或越界利用。

## 5. 能力矩阵与兼容决定

| 能力 | 状态 | 说明 |
|---|---|---|
| purge-compatible 设计适配 | `supported-conditional` | 接受精确审查的 purge 变体；内部审批/sandbox 不可信，外部隔离强制 |
| 版本、help、默认组合读取 | `passed-cli` | 仅命令与静态配置可用 |
| Headless NDJSON 一次真实任务 | `not-run` | 未使用付费模型；不能由 help 推断通过 |
| Session 创建/续接真实验证 | `not-run` | D4 未完成，且必须绑定 mode/fingerprint |
| 官方审批拒绝语义 | `failed-static` / purge 下 `unavailable` | 本机实际源码无条件 allow；不再作为 purge 准入条件，也绝不作为安全证据 |
| 官方文件写入 fence | `failed-static` / purge 下 `unavailable` | 本机实际源码旁路；由外部文件权限替代 |
| 官方进程 sandbox | `failed-static` / purge 下 `unavailable` | 本机实际源码旁路且伪报 full；由外部进程隔离替代 |
| Windows 直接 spawn `.cmd` | `failed-reproduced` | `EINVAL` |
| Windows 直接 executable 版本入口 | `passed-cli` | 完整任务仍未验证 |
| `node:sqlite` | `passed-smoke` | 仅内存 smoke，不含 WAL/并发/备份 |
| 独立读取/网络/进程隔离 | `unavailable` | 当前设计尚未实现外部隔离层，是 purge 兼容落地的首要阻断 |
| 完整 runtime attestation | `unknown` | 聚合指纹未生成/接受，真实行为探针未完成 |
| 模型 route、真实 provider/model、token/cost | `unknown` | 未读取密钥，未调用模型 |

**决定：**允许在保留本机 dsh-purge 的前提下继续 `purge-compatible` 的 M0 设计、launcher、外部隔离和无模型合成探针开发，不再要求先换成干净 DSH。真实模型 D1/D3/D5 必须先建立外部隔离并使用专用凭据；D0–D5、D7 通过且精确 mode/fingerprint 获维护者接受后，才可准入真实合成 Issue。当前仍不准入真实 Issue、不可信构建或无人值守任务，也不能把 `never`、preset 或 `enforcement:"full"` 显示成有效保护。

## 6. 未验证项与证据边界

- 没有运行真实 Headless 模型请求，所以没有 `session`、`final`、stderr、取消、续接和事件流端到端样本。
- 没有执行会泄露凭据或访问其他仓库的负例；安全失败来自实际运行源码的直接证据。
- 上述预检没有修改 DSH 安装、profile、`.env` 或凭据，也没有进行 GitHub 写操作；后续文档提交/推送不属于运行时探针。
- 运行时升级、重装、mode 变化或任何安全关键文件变化都会使本记录失效；版本号不变也必须重新校验。
- “设计支持 purge-compatible”不表示当前安装已获得维护者指纹接受，也不表示兼容实现和外部隔离已经存在。
