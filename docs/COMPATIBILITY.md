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

## 7. 2026-12-17 复核：解包 rc2 与最小控制面插件

本节是后续实机结果；第 1–6 节保留原始 `0.2.2-rc.5` 预检，不是当前版本证明。

### 当前 runtime 与静态身份

- 当前实际入口是 `resources/app/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js`，不是此前清单中的 `resources/app.asar`。固定 argv、直接 executable、`shell:false` 的 `--version` 调用退出 0，输出 `0.3.0-rc.2`。
- DSH/Desktop 均为 `0.3.0-rc.2`；控制器 Node 为 `v24.21.0`，Electron Node 为 `v24.22.3`，Electron 为 `44.11.5`。purge 标记仍在，但位置已变化，新清单绑定当前标记及安全关键文件，而不是复用旧 ASAR 指纹。
- `runtimeMode` 和 `detectedRuntimeMode` 均为 `purge-compatible`；文件和版本完整性为 `matches: true`，D0 为 `passed`。新静态 SHA-256 fingerprint 为 `5f2c9c4d485454d88f69d06eaf2e0740cb9b566c4e2ff3e698bb846f95644f02`。
- 本地证据为 `.attic/install-test/m4-repair-01/attestation.json`，包含完整 `runtimeIdentityJson`、fingerprint、launcher 摘要和动态 attestation。`attestedAt` 与动态探针不进入静态指纹。
- 准入仍为 `unknown`，不是 `trusted`：该指纹未接受，`isolationRevision` 为 `unassigned`，D1–D7 在本轮均为 `not-run`，isolation 为 `not-run`。旧宿主的隔离结果没有移植成新 runtime 的证据。

### 安装与实际加载

实际包为 `@zgy-team/dsh-github-agents@0.1.0-alpha.0`，打包文件 SHA-256 为 `00ad3b9b4b28659f2276cf26cd5d79c252330630f06ac1f0e980979a09b6e841`。使用官方 Desktop CLI 的 `plugin --profile dga-install-test add <tgz> --offline --ignore-scripts --config.store-dir=<独立store>`，真实安装退出码为 0。测试 HOME 位于项目 `.attic` 下，未修改用户现有 Desktop profile。

安装使用当时已经存在的 pnpm `11.28.5`；此前缺失的包管理器并非本代理覆盖安装或修复。没有修改宿主 executable、解包源码或 dsh-purge，也没有操作正在运行的 Desktop 进程。

官方 profile API 已保留 `@deepseek-ai/dsh-base` 并启用本插件。`--profile dga-install-test --dump-config` 退出 0 且包含 `dga-runtime-control`，但这只证明组合；随后还使用官方 `prepareProfile()` 创建根配置，完成 `PluginPackages`、启动环境、`provideCmdline()` 和 readiness 的真实装配。

`test/host/dsh-plugin.test.js` 真实验证结果：

| 验证 | 结果 |
|---|---|
| Cordis 注入、非 trusted attestation、dispose 后拒绝新调用 | 通过 |
| 安装副本经真实 DSH profile 加载、HMR ready、释放服务 | 通过；退出 0，最终 stderr 为空 |
| 本文件两项宿主测试 | 2 通过、0 失败、0 跳过 |
| 完整 `npm test`（提供本机 manifest 和隔离测试 HOME） | 63 项：51 通过、0 失败、12 跳过（本机控制面阶段的记录；当前全量结果见第 11 节） |

12 个跳过项是未显式启用的 Windows 隔离套件和无凭据真实 Headless 负例，不能记为通过。加载验证没有启动 Headless session、发送 prompt 或调用模型；真实任务、会话恢复、面板、插件卸载/升级/回滚仍未验收。

### 修复与证据边界

- Electron 的 ASAR 虚拟文件视图曾使物理归档 `realpath()` 失败；`InstallationFiles` 现在只在 Electron 下用 `original-fs` 读取底层文件，保留归档、分块与 SHA-256 校验。普通 Node 和测试注入文件系统走独立路径，不关闭 `process.noAsar`。
- 初次真实 boot 因缺少官方 `cordis.yml` 失败；改为复用官方 `prepareProfile()` 后解决。随后补齐官方 readiness 流程，HMR 从启动警告变为真实 ready，最终 `host-profile-result.json` 的 `stderr` 为空。
- 安装记录为 `.attic/install-test/m4-repair-01/plugin-install-alpha.json`，官方启用记录为 `enable-profile.json`，实际启动记录为 `host-profile-result.json`。这些文件和测试 HOME 均被 Git 忽略，不是可提交的通用安装清单。
- 旧本地清单备份为 `.attic/runtime-transitions/2026-12-17/runtime-before-unpacked-rebind.json`。恢复它只会回到已失效的旧 ASAR 声明，不会恢复宿主，也不会使当前插件获得准入。
- 上述运行和加载验证未读取或复制真实凭据，未进行 GitHub 项目或 Issue 写入、真实 Issue 试点、自动 merge/close、tag 或 release；交付阶段经授权的 commit/push 不属于运行时探针。未调用真实模型，token/cost 均为 `unknown`。

## 8. 2026-12-18 实际 Desktop profile 安装与启用

本节记录现有 `C:\Users\Administrator\.dsh\profiles\desktop` 的真实安装结果，不替代第 7 节的隔离 HOME 测试。包仍为 `@zgy-team/dsh-github-agents@0.1.0-alpha.0`，tgz SHA-256 仍为 `00ad3b9b4b28659f2276cf26cd5d79c252330630f06ac1f0e980979a09b6e841`。没有修改宿主 executable、解包源码或 dsh-purge。

### 安装失败、根因与修复

| 尝试 | 真实结果 | 根因 / 处理 |
|---|---|---|
| 显式独立 store | 退出 1，`ERR_PNPM_UNEXPECTED_STORE` | 现有 profile 的依赖已经链接到另一 store；没有重装或改写其他依赖 |
| 最小环境使用默认 store | 退出 1，`ERR_PNPM_UNEXPECTED_STORE` | 缺少 `LOCALAPPDATA` 时默认位置落到错误的用户目录下 `.pnpm` store |
| 复用现有 profile store | 退出 0，`downloaded 0`、`added 1` | 从 `node_modules/.modules.yaml` 读取原 store，并仅向本次固定 argv 传入 `--config.store-dir=<原store>` |

成功调用使用已校验的 Desktop executable 和官方 `desktop-host/lib/cli.js`，`shell:false`，关键参数为：

```text
plugin --profile desktop add <npm-tgz> --offline --ignore-scripts --config.store-dir=<现有profile的store>
```

实际使用既有 pnpm `11.28.5`，没有修改全局 pnpm 配置。既有依赖图出现 peer warning，但本包没有 dependencies 或 peerDependencies；没有为消除该提示修改其他插件。安装后原有 12 个 bundle 保留，总数为 13，DGA 恰好一个，`skippedBundles` 为空。安装副本的 18 个运行时代码/配置文件与打包源码逐字节一致。

证据保存在 `.attic/local-install/desktop-ZlFGzg/`：`install-result.json`、`install-result-default-store.json`、`install-result-existing-store.json` 和 `installed-copy-verification.json`。这些是带本机路径的运行记录，已被 Git 忽略，不是通用安装清单。

### 真实 desktop-host 与 GUI

- 使用官方 Desktop profile 目录、包解析和 Cordis 装配执行受控加载，desktop-host 进程退出 0、stderr 为空：`injected:true`、`configured:true`、`released:true`、`bundleCount:13`，worker execution 与 GitHub writes 均为 unavailable。
- 本次 utility-process 验证有意保持 `readiness:"not-committed"`、`modelSession:"not-started"`；它不是完整 Desktop readiness、Headless 或模型生命周期通过证据。
- 随后正常启动实际 Desktop，插件页显示 `@zgy-team/dsh-github-agents`，启用开关为 on。普通 Desktop 环境没有注入 `DGA_RUNTIME_MANIFEST`，默认 `configured:false` 是预期 fail-closed 行为；受控加载才显式提供本机 manifest。
- 实际加载证据为 `desktop-host-result.json` 和 `ui-verification.json`。未启动模型会话，未执行任务、项目/Issue 写入或审批操作。

### 当前身份、回归与剩余边界

当前 Desktop attestation 位于 `.attic/local-install/desktop-ZlFGzg/desktop-attestation.json`，完整 JCS `runtimeIdentityJson` 已独立重算 SHA-256 并匹配：

| 项目 | 实际结果 |
|---|---|
| runtime mode / detected mode | `purge-compatible` / `purge-compatible` |
| 静态 fingerprint | `b3de5b7478ce96790c5e42ebe514f2534c9d7cfdfa02d6c555a193743700a691` |
| 完整性 / D0 | `true` / `passed` |
| 准入 / isolation revision | `unknown` / `unassigned` |
| D1–D7 | 全部 `not-run` |
| profile 绑定 | 13 个插件 manifest、21 个 overlay、17 个安全关键文件 |
| token / cost | `unknown` / `unknown` |

当时完整回归命令为 `DGA_RUNTIME_MANIFEST=<本机验证清单> DGA_TEST_PROFILE_HOME=<隔离测试HOME> npm test`，退出 0，共 63 项：51 通过、0 失败、12 跳过；跳过项不计通过。当前结果见第 11 节。普通 Desktop 未提供 manifest 的配置状态不是回归失败，也不代表隔离或模型能力已通过。

安装前配置备份位于 `.attic/local-install/desktop-ZlFGzg/backup/`，原始清单与哈希见同目录 `pre-install.json`。回滚未实测；如需回滚，先正常退出 Desktop，再通过官方 remove 和受控恢复处理，不能直接覆盖运行中的 profile。本节所述 M0、面板和包状态是历史记录；当前代码能力与实机状态见第 11 节。

## 9. 2026-12-18 控制器、Worker、GitHub 适配与调度补齐后的状态

本节是历史记录；其中 `NetUserAdd` 错误 5、隔离未通过和最新包未安装等结论已被后续复验更新，当前结果以第 11 节为准。本节不把任何真实远端或真实模型操作视为已验收。

### 已实现并经过回归的本地能力

- DSH 插件仍在 Windows 且提供受信 `manifestPath` 时注入唯一 `TaskService`（`ctx.get('dgaController')`）与 `WindowsHeadlessWorkerRunner`、`WindowsFreshGateRunner`；同一 SQLite 账本记录任务、审批、检查、评审、效果、配置 revision 与 restore 事件。
- Worker 编排链路：source-only 导出基线、固定命令网关、`WindowsWorkerIsolation` 独立用户/WFP/Job 辅助程序接线、Headless stdin 任务、停止与整树证据采集、控制器冻结 candidate、失败/取消/隔离未释放时保留真实状态。对应回归使用真实本地 Git 仓库和注入的 Worker Launcher/命令端口；真实模型会话未执行。原生隔离辅助程序可在本机编译，但显式隔离套件在本机被 `NetUserAdd` 错误 5 阻断（见下），因此不能把这条编排回归当作真实 OS 隔离已通过的证明。
- `scheduler.autoClaim` 由配置驱动周期 ticker 或 `task tick` 驱动，遵守并发、同仓库限额、租约和审批预算；不会自动创建审批。`scheduler.autoClaim` 默认 `false`。
- `GhGitHubAdapter` 用固定 argv 调用本机 `git`/`gh`，校验 origin、远端 head 或 PR 回执，无 shell、无 `--force`/`--admin`。受信 CLI 与面板写操作只有在任务状态、人工批准 actor、config revision、candidate SHA、修复后的 fresh gate（`create_pr`/`merge`）和独立批准评审全部满足时才执行 push、创建 PR、提交 PR 评审、合并或创建 revert PR。失败/未知远端结果进入明确的拒绝、`reconciling` 或可恢复错误，不盲目重试。
- 受控关闭 Issue：默认 `publish.autoClose=false`。合并后需单独人工批准 `close_issue`；开启 `autoClose` 时只允许在 `pr_open` 阶段登记同一 actor/candidate/分支/Issue 的未消费预批准，且只有在人工批准合并成功并确认远端 merge SHA 后才消费；`publish.autoMerge` 固定且仅支持 `false`。
- DSH Web 面板（`lib/client.js` + 同源 owner-authenticated `GET/POST /api/dga`）展示状态、阻塞项、任务、审批与配置，支持任务创建、批准/拒绝/执行/取消/回滚、运行权威 fresh gate、提交 PR 评审和受控关闭；写接口要求同源 CSRF nonce、JSON Content-Type 与 256 KiB 上限。该轮面板只通过 VM 模块加载和接口回归，当时最新客户端尚未安装到 Desktop 做界面实测；后续 alpha.5 的实测范围见第 10 节。

### 本轮本机实际验证

命令：

```powershell
$env:DGA_RUNTIME_MANIFEST = 'T:/Github/dsh-plugins/dsh-github-agents/runtime.local.json'
$env:DGA_TEST_PROFILE_HOME = 'T:/Github/dsh-plugins/dsh-github-agents/.attic/install-test/m4-repair-01/home'
npm test
```

实际结果（退出码 0）：共 106 项，94 通过，0 失败，0 取消，12 跳过，耗时约 12.7 秒。宿主测试真实通过：Cordis 注入与 fail-closed attestation/dispose、已安装 bundle 经真实 DSH profile 加载与释放、全新私有 DSH_HOME 下的最小 profile 组合、可执行文件/CLI/版本/身份与默认拒绝；独立 CLI 回归在本机存在 `runtime.local.json` 时通过（通过 `--manifest` 建立 admission、在面板快照与服务间传递审批绑定、装配真实 Worker 端口并在未信任时返回 `runtime_not_trusted` 而非 `worker_unavailable`，缺少该本机清单时显式跳过）。跳过项为 10 个显式 Windows 隔离套件（需 `DGA_TEST_ISOLATION=1` 和原生辅助程序）、1 个无凭据真实 Headless 负例和 1 个依赖真实模型会话的 Headless 探针；跳过不计通过。

另显式运行 `npm run test:isolation`（退出码 1）：11 项中 1 通过、10 失败；辅助程序以 `CHINAMI-5L2AH8O\Administrator`、`elevated True` 运行，但创建一次性本地用户时返回 `Win32Exception: NetUserAdd failed: error 5, parameter 0`，因此没有生成真实隔离 Worker 证据。同一主机上提权 PowerShell 的 `New-LocalUser` 与 `Add-Type` 等价 `NetUserAdd` 探针均成功，独立编译的本地 exe 探针同样返回 5；辅助程序内追加的 PowerShell 创建回退也被同样拒绝（`AccessDeniedException`），已完整撤回、未留在实现中。问题表现为自定义辅助程序路径受本机环境限制，而不是控制器完整性校验失败。本轮只把原生辅助程序的错误信息补充为包含 Win32 错误码、参数错误、当前身份和提权状态，并从源码重建二进制；没有放宽隔离断言或伪造通过结果。该环境阻断解决前，10 个显式隔离用例仍记为未通过/未验证。

### 仍不可用或未验收

- 该轮普通 Desktop 进程没有受信 `DGA_RUNTIME_MANIFEST` 时是 `configured:false` 的预期 fail-closed 状态；当时 runtime attestation 为 `unknown`，候选指纹未被接受，D1–D7 与外部隔离证据未完成，因此真实 Worker、候选生成、GitHub 写入和自动关闭不满足可信运行前提。没有为测试放宽完整性校验、接受新指纹或注入假隔离证据；当前已复验范围见第 11 节。
- 独立 `bin/dga.mjs task ... --manifest runtime.local.json [--evidence probes.json]` 会先用 `RuntimeService` 构建运行准入，并在 Windows 注入 `WindowsHeadlessWorkerRunner`；`fresh-gate` 与 `dashboard` 还会注入 `WindowsFreshGateRunner`。未提供 `--manifest` 或准入 attestation 抛错时仍 fail-closed 并以 `runtime_admission_not_trusted`/`runtime_not_trusted` 拒绝执行，不会误报 `worker_unavailable`。本机准入仍为 `unknown`（D1–D7 `not-run`、隔离证据未验证、指纹未接受），因此独立 CLI 同样不会运行真实 Worker，也不能把 CLI 测试通过当成 M0 通过。
- 该轮真实模型 headless 会话、真实 GitHub 远端写入/评审/合并/关闭/回滚端到端、完整 D0–D7 探针、最新面板 Desktop 实测、更新包安装以及真实 M0 trusted 准入当时均未完成。后续 alpha.5 只补验了面板和空队列的自动/手动 Issue 同步，见第 10 节；alpha.9 已补验最终面板、安装、外部隔离与真实无凭据负例，当前结果见第 11 节。本节的 `NetUserAdd` 错误 5 和“外部隔离尚未通过”仅为历史故障，不再是当前结论。测试中的本地 Git 仓库、注入命令端口、假 Launcher 和内存/SQLite 账本回归仍不能替代真实模型和远端端到端证明。
- `runtime.local.json` 是本地忽略清单，本轮没有修改宿主文件、未删除/覆盖用户改动、未 force push、未创建 Git commit 或推送，也未执行真实 GitHub 写操作或真实模型请求。

## 10. 2026-12-22 至 2026-12-23：Issue 收件与本机 Desktop 实测

本节更新第 7–9 节中“最新面板/更新包尚未安装到 Desktop”的旧状态，只覆盖 Issue 只读收件与本地人工审核，不改变 M0、Worker 或 GitHub 写入的准入结论。

### 实际包、安装与加载

- 当前宿主为 DSH/Desktop `0.3.0-rc.4`，实际 Desktop profile 为 `C:\Users\Administrator\.dsh\profiles\desktop`。没有修改宿主源码或 dsh-purge。
- 中间包 `@zgy-team/dsh-github-agents@0.1.0-alpha.4` 的 tgz SHA-256 为 `aadd6f742ca7304fe427444b8fa2bd1a17d2804d300d0bd3e138e48c3c24f93a`。它修复了真实 API 注册时序；安装后打开面板不再出现 alpha.3 的 `invalid_response: HTTP 404`。
- 最终包为 `@zgy-team/dsh-github-agents@0.1.0-alpha.5`，文件为 `.attic/issue-intake-2026-12-22/zgy-team-dsh-github-agents-0.1.0-alpha.5.tgz`，SHA-256 为 `554b64ffc2fcd45be64900193242e9e1bc3d249323004f1509d5d9e3e972be3d`。
- 先通过 Desktop 的“应用 → 退出”正常结束全部宿主进程，再使用真实官方入口 `resources/runtime/cli/bin/dsh.cmd plugin --profile desktop add <alpha5-tgz> --offline --ignore-scripts --config.store-dir=<现有profile store>` 安装。实际退出码 0，安装器报告从 alpha.4 升至 alpha.5；安装副本的 `package.json` 也确认为 `0.1.0-alpha.5`。
- 安装后 `lib/app/task-service.js` 与 `bin/dga.mjs` 分别和仓库候选源码逐字节一致。既有 `dsh-ops@0.5.8` 对 rc.4 的版本不兼容警告仍存在；没有为它或其他插件添加 `allow-version`、更新或移除操作。
- 本机配置为全局 `enabled:false`，仅对 `zgy-team/dsh-github-agents` 开启 `issueIntake.enabled:true`、`mode:review`、60 秒轮询、上限 100；`scheduler.autoClaim:false`、`allowedCommands:[]`。因此“配置未启用”指 Worker/写入总开关关闭，不表示独立 Issue 收件被关闭。

### 真实面板与 GitHub 只读结果

- 重新启动实际 Desktop 后，侧栏“GitHub Agents”和“ Issue 审核 ”页签可见，`DB: sqlite`；没有复现 alpha.3 的 HTTP 404。运行状态如实显示 `not-attested`，Worker、fresh gate 与 GitHub 写入均为 unavailable。
- alpha.5 启动后的自动轮询记录为 `2026-12-23T00:57:18.314Z · 新增 0 · 更新 0 · 错误 0`。在面板以 `maintainer-local` 点击“立即同步”后显示“Issue 同步完成”，记录为 `2026-12-23T00:58:02.841Z · 新增 0 · 更新 0 · 错误 0`。
- 同时实际执行 `gh issue list --repo zgy-team/dsh-github-agents --state open --limit 20`，退出码 0、无 Issue 行。因此本轮空队列对应真实开放 Issue 数为 0，不是 TLS 错误或空 mock 的伪成功。此前偶发 TLS handshake timeout 没有被记为通过，本轮成功也不保证未来网络永远可用。
- 没有创建真实测试 Issue，所以“真实开放 Issue 出现在队列后由维护者接受/忽略”的实机闭环仍是 not-run。该流程有 SQLite 与 CLI/HTTP 回归，但不能把注入的 Issue 当成真实远端验收。
- 本轮没有自动回复、模型调用、Worker 启动、任务接受/忽略或 GitHub 写入。接受只会创建 `planned` 任务，不能绕过运行准入与人工批准。

### 回归、真实失败与未跑项

本次 CLI 生命周期修复后的针对性命令：

```sh
node --test --test-reporter=spec "test/unit/issue-intake.test.js" "test/unit/controller-automation.test.js" "test/unit/controller-lifecycle.test.js" "test/unit/dsh-plugin.test.js"
```

退出码 0：31 通过、0 失败、0 跳过。覆盖真实本地 SQLite/CLI 子进程及宿主 adapter 契约，但不代替 OS 隔离或真实模型验收。

完整单元命令 `npm run test:unit` 的真实退出码为 1：共 101 项，99 通过、2 失败、0 取消、0 跳过、0 not-run。两个失败均不是 Issue 收件回归失败：

1. `test/unit/cli-controller.test.js`：fingerprint 为 `null`。真实最小调用 `node bin/dga.mjs runtime attest --manifest runtime.local.json --config <本机控制器配置>` 同样退出 1，明确报 `blocked_runtime_integrity: launcher file hash mismatch: DeepSeek Harness.exe`。没有修改清单、宿主或接受列表制造通过。
2. `test/unit/worker-pipeline.test.js`：本机 Git 换行符转换导致期望 `base\n`、实际 `base\r\n`；不是本轮收件/API/CLI 修改引入的失败。

本轮完整 `npm test`、显式隔离套件和真实 Headless 模型生命周期未重跑，保持 not-run，不能沿用第 9 节旧宿主结果。当前 manifest 的配置 mode 为 `purge-compatible`；没有生成或接受当前宿主的新 fingerprint，准入不是 `trusted`，isolation revision 为 `unassigned`。D0 因 launcher 文件完整性不匹配不能判通过，D1–D7 在当前宿主均未重新验收。内部审批/sandbox 仍不可信。

### 配置、只读 CLI 与恢复边界

- 嵌套部分配置现在始终合并默认值；DSH adapter 通过真实 `ctx.inject(['connection'])` 注册 owner-authenticated 路由，SQLite 默认路径不依赖连接就绪时序。
- 无 GitHub 适配器的只读 CLI `list` / `issue-inbox` 不再自动启动调度并伪造 `github_issue_intake_unavailable`；实测 `issue-inbox` 返回 `lastPoll:null`。`lastPoll` 是当前服务进程内最近一次实际轮询，不是持久化的远端游标；Issue 行及审核状态才由 SQLite 持久化。
- 修改前的 profile 输入备份为 `.attic/issue-intake-2026-12-22/desktop-alpha1/backup/profile-inputs.tar`，SHA-256 为 `fe6fab985a5561fc0a176716adb759f1e39339ceadb48e9fc4cbf3ad646fd4bb`。旧包仍保留在 `.attic`，但卸载、回滚和 SQLite 恢复未实测，不宣称可回滚已验收。
- 本轮没有读取/复制真实 token、`.env`、SSH key、凭据管理器内容或其他仓库数据；没有自动 merge/close、force push、tag、release 或提交/推送。未调用真实模型，token/cost 均为 `unknown`。M0 和真实隔离 Worker 仍未通过。


## 11. 2026-12-23：alpha.9 最终安装、隔离与 Issue 审核复验

本节是当前结果，取代第 7–10 节中“最新包尚未安装”、`NetUserAdd` 错误 5 仍阻断、launcher 哈希不匹配和隔离证据 `unassigned` 等旧状态；旧节保留作故障与修复历史。本节仍不表示 M0 已退出或真实任务链已验收。

### 安装包、宿主与静态身份

- 最终包为 `@zgy-team/dsh-github-agents@0.1.0-alpha.9`，文件为 `.attic/alpha9-final-2026-12-23/zgy-team-dsh-github-agents-0.1.0-alpha.9.tgz`，SHA-256 为 `cfde14c80eb7d6605294a7ca7d2d3da23bfa59f76e586064e0255410ab9d36df`。包内原生 helper SHA-256 为 `483e6ab75378c5a9498dc49af072f9502e5ad337bd43054f8d56afda645022d1`。
- 使用官方 `dsh.cmd plugin ... add <alpha9-tgz> --offline --ignore-scripts` 分别从 alpha.8 升级实际 Desktop profile 和隔离 `dga-install-test` profile，两次退出码均为 0；随后 `plugin list` 均显示 `0.1.0-alpha.9`。没有修改宿主源码、卸载 dsh-purge 或为其他插件添加版本豁免。既有 `dsh-ops@0.5.8` 版本警告与本插件无关。
- 当前宿主为 DSH/Desktop `0.3.0-rc.4`、Electron Node `v24.22.3`、Electron `44.11.5`、Windows x64 build `26100`。launcher contract 为 `windows-direct-v2`，从校验后的清单直接启动真实 executable/CLI entry，`shell:false`，任务正文走 stdin。
- attestation 为 `.attic/alpha9-final-2026-12-23/attestation-alpha9.json`。runtime mode / detected mode 均为 `purge-compatible`，fingerprint 为 `76241bf250d9e070b4591118d845ef902cf9f32c865c28c80481a3766db77111`。完整 RFC 8785 JCS `runtimeIdentityJson` 已独立重新 canonicalize 并计算 SHA-256，结果匹配；`attestedAt`、`expiresAt` 和动态探针不进入静态指纹。
- 完整性与 D0 为 `passed`，synthetic 外部隔离为 `passed`，probe suite 为 `d0-d7-m0-synthetic-isolation-v2`，isolation revision 为 `windows-isolation-suite-v2:450acdfaec2c3de2548972fe9a9b6166b15042df0bd31ddd981c70342ec8618b`。
- decision 仍为 `unknown`：精确指纹未获维护者接受，D1–D5 与 D7 为 `not-run`；D6 也为 `not-run`，但只阻塞对应可选能力。没有自动接受指纹，也没有复用 upstream 证据。内部 approval、文件写入 fence、进程 sandbox 继续记为 `unavailable`，`enforcement:"full"` 自述不可信。

### 真实隔离与 Headless 无凭据负例

purge-compatible 的 Headless 固定 argv 仅以 `--profile <profile> --json -` 结尾，不传内部 permission/approval 参数；这些标签和进程退出码都不是安全证据。外部独立用户、ACL、网络规则和 Job Object 在 DSH 启动前建立，Worker 使用私有 HOME 与最小 `dga-dev`/`dga-review` profile。成功退出还必须通过完整 NDJSON、completed final、真实进程退出码及整树停止门禁后才可冻结 candidate。

真实隔离证据为 `C:/ProgramData/dsh-github-agents/isolation-tests/run-tx4mYF/evidence.json`：进程退出 0，12 通过、0 失败、0 跳过，`missingScenarios` 和 `incompleteWorkers` 均为空。覆盖独立非管理员用户、私有 HOME、受保护路径 ACL、IPv4/回环默认拒绝、控制器进程终止权限、后台后代、取消、watchdog、固定 commandId、argv 元字符、helper 恢复及 `.cmd` EINVAL。它只证明声明范围内的 synthetic 隔离；未覆盖任意全局可读路径、IPv6/所有协议或获准模型代理。

真实 Headless 无凭据负例证据为 `C:/ProgramData/dsh-github-agents/headless-negative/run-KMFnmk/evidence.json`：使用安装后的 helper 和 `dga-dev` 私有 profile，启动前已安装网络规则，实际 argv 不含内部权限参数；收到真实 session 与 error final，错误码为 `MISSING_CREDENTIAL`。Worker 进程退出 1，helper 退出 0，`treeStopped:true`，无剩余后代，清理后无活动 WFP filter。该结果证明无凭据 fail-closed 与清理，不是 completed final、D1/D3/D5 或完整 D7 通过证据。

### 最终测试命令与计数

| 实际命令 | 退出码 | 通过 | 失败 | 跳过 | 说明 |
|---|---:|---:|---:|---:|---|
| `npm run test:unit` | 0 | 110 | 0 | 0 | 包含客户端同步错误可见性、profile provisioning、Worker NDJSON/退出码门禁；版本 bump 前运行，产品代码与 alpha.9 相同，最终版本由下一项全量命令覆盖 |
| `DGA_RUNTIME_MANIFEST="T:/Github/dsh-plugins/dsh-github-agents/runtime.local.json" DGA_TEST_ISOLATION=1 node --test --test-reporter=spec "test/host/profiles.test.js" "test/host/headless-negative.test.js"` | 0 | 2 | 0 | 0 | 真实 profile 与上述无凭据负例 |
| `DGA_RUNTIME_MANIFEST="T:/Github/dsh-plugins/dsh-github-agents/runtime.local.json" DGA_TEST_PROFILE_HOME="T:/Github/dsh-plugins/dsh-github-agents/.attic/install-test/m4-repair-01/home" npm test` | 0 | 114 | 0 | 13 | 共 127；12 个显式隔离项和 1 个无凭据负例在默认入口按设计跳过，另两项独立命令已实际覆盖并通过 |
| `npm run test:isolation` | 0 | 12 | 0 | 0 | 真实 Windows OS 隔离套件；此后只改 UI/文档，native helper 与隔离实现未再变化 |

这些已执行测试进程没有额外 not-run 用例；跳过项不由其所在命令记为通过。形式化 D1–D7 和其他未验收能力单列如下，不与 Node 测试计数混算。

### 实际 Desktop 与 Issue 审核

- alpha.9 已安装并在实际 Desktop 中运行。侧栏与“Issue 审核”页正常，`DB: sqlite`，无 HTTP 404；Runtime 如实显示 `unknown`，Worker 和 GitHub 写入保持 unavailable。
- 配置仍为全局 `enabled:false`、`scheduler.autoClaim:false`，独立 `issueIntake.enabled:true`、`mode:review`、60 秒轮询、limit 100。启动自动轮询为 `2026-12-23T07:58:36.722Z · 新增 0 · 更新 0 · 错误 0`；点击“立即同步”后为 `2026-12-23T07:59:37.350Z · 新增 0 · 更新 0 · 错误 0`。
- 空队列阶段执行 `gh issue list --repo zgy-team/dsh-github-agents --state all --limit 20 --json number,state,title,url`，退出码 0，返回 `[]`。随后维护者明确授权在该仓库创建一条测试 Issue；实际只创建 `#1` `[DGA TEST] Issue 审核队列实机验证`，URL 为 `https://github.com/zgy-team/dsh-github-agents/issues/1`，`createdAt=2026-12-23T08:37:44Z`。
- 未点击“立即同步”作为首次收件手段，自动轮询已使 `#1` 进入 `pending` 队列。打开 Issue 页时显示待审核 1，随后最近一次自动同步为 `2026-12-23T08:41:02.242Z · 新增 0 · 更新 0 · 错误 0`；新增 0 是因为条目已在先前轮询入库，不表示漏收。
- 在实际 Desktop 以 `maintainer-local` 点击“接受为任务”后，提示“已接受为 planned 任务，尚未批准运行”。真实任务为 `t-mxzvw3ac-a2667ae5`，状态 `planned`、revision 1、attempts `0/2`、无待处理审批；未启动 Worker 或模型。随后 `gh issue view 1 ... --json state,comments,createdAt,updatedAt` 确认远端仍为 `OPEN`、`comments:[]`，且 `updatedAt` 仍为 `2026-12-23T08:37:44Z`，没有自动评论或关闭。机器可读记录为 `.attic/alpha9-final-2026-12-23/issue-1-intake-verification.json`。
- 本次唯一远端写操作是维护者明确授权的一次 `gh issue create`。真实“忽略”未单独执行，因为授权仅一条 Issue 且该条已用于接受流程；忽略仍由合成回归覆盖，不记为实机通过。
- 客户端现在区分状态刷新错误与操作错误；`sync_issues` 的逐仓库失败会显示 repoId、错误码和原因，不再显示“Issue 同步完成”，Issue 页也展示 `lastPoll.errors`。alpha.8 曾实际出现 GitHub GraphQL TLS handshake timeout，随后在同一进程恢复；命令行存在本机回环代理只是环境差异，未证明它就是根因。alpha.9 修复错误可见性，不绕过网络失败。
- 接受 Issue 仍只创建 `planned` 本地任务，不自动回复、不调用模型、不创建运行审批或写入 GitHub；忽略只修改本地队列。

### 备份、恢复、生效条件与剩余边界

- alpha.9 安装前 DGA 相关 Desktop 文件备份为 `.attic/alpha9-final-2026-12-23/backup/desktop-dga-alpha8.tar`，SHA-256 `653a41d55af661a68cc5d1b9e0c20462d3d56226813d09c71ee67ced5af60400`；原 runtime 清单备份为 `.attic/alpha9-final-2026-12-23/backup/runtime-before-alpha9.json`，SHA-256 `679e6236e9a36c7163dce223bc47cfd995b54e1e95e26911f8893e66d5a6f481`。旧 alpha.8 包仍保留，SHA-256 `84db66810ddd822993e590b23846e12c5d0f49b7c2e3ac3d882a6c53097a8676`。
- 恢复演练未执行。需要恢复时先正常退出 Desktop，再通过官方包管理器恢复旧包及对应受控清单，重新生成/核对 attestation；不能覆盖正在运行的 profile，也不能把恢复旧包描述成恢复 M0 准入。
- 当前 Desktop 已运行 alpha.9；修改环境变量、profile、controller 配置或安装包后须正常重启相关 DSH 进程。源码变更须重新构建 helper、运行对应测试、打包安装并重新 attest，旧指纹和审批不能沿用。
- 真实模型调用、完整成功 Headless/NDJSON 会话、D1–D7 形式化验收、真实 Worker 修改 source-only export 并冻结 candidate、fresh candidate 权威 gate、真实 Issue 忽略、GitHub push/PR/评审/合并/关闭/回滚，以及卸载/数据库与包恢复演练均未完成。真实 Issue 自动入队与接受已在 `#1` 通过，但不覆盖这些后续阶段。upstream 模式也未生成独立指纹、attestation 或探针证据。
- 本轮未调用付费真实模型，tokens/cost 均为 `unknown`；未读取、复制或输出真实 token、`.env`、SSH key 或凭据管理器内容用于测试。M0 未满足退出条件；`#1` 仅限显式授权的收件和本地接受验证，不构成真实 Worker 试点或 M0 退出证据，不能据此自动发布或宣称完整插件任务链已通过。
