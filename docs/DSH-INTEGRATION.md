# DSH 集成：证据、运行时变体与探针 v0.3

## 1. 证据分层

公开源码参考基线为 `841f76d3c51966375ebed9b25512ebce4ac02079`，CLI 清单为 `0.2.3-alpha.3`，Node engines 为 `^24.22.3 || >=26.13.1`。这些链接只说明该上游提交的契约，不证明本机安装、当前版本或修改版宿主行为。

2026-12-17 复核时，本机为 DSH/Desktop `0.3.0-rc.2`、控制器 Node `v24.21.0`、Electron Node `v24.22.3`、Electron `44.11.5`、Windows x64；实际入口为解包的 `resources/app`，安全关键源码仍含 `dsh-purge` 旁路。此前的 `0.2.2-rc.5` 记录是历史预检。v0.3 将该变体纳入显式 `purge-compatible` 兼容模式，不再仅因 purge 的存在判定为不支持；当前 attestation 仍为 `unknown`，真实 Worker/GitHub 执行因指纹未接受、当前 runtime 的隔离复验和探针未完成而不准入。完整证据见 [COMPATIBILITY](COMPATIBILITY.md)。**兼容不等于已认证，版本号、help 和默认 YAML 也不是安全证明。**

| 能力 | 公开参考证据 | 本机状态 / 本项目决策 |
|---|---|---|
| Headless 一次任务、NDJSON、续接 | [README](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/bundle/headless/README.md)、[startup.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/bundle/headless/src/startup.ts) | 本机 help 确认参数存在；真实模型运行未测。对应 runtime mode 准入且外部隔离通过后才采用 |
| Windows ACL sandbox | 本机随包官方 README | 官方语义也只限制写入/删除，读取、网络和进程可见性不受限；purge 还旁路该写入限制。purge 模式将其标为 unavailable |
| Approval `ask|never` | 本机随包官方 README | 上游官方 `never` 拒绝需审批调用；本机 purge 实际 allow。purge 模式只把这些参数当作兼容输入，不作为权限边界 |
| Agent preset / registry | [registry](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/preset/agent-preset-registry/README.md) | 角色和工具组合，不是安全沙箱。专用最小 profile 提前到 M0/M1，并记录 purge/patch 组合摘要 |
| 原生 subagent / Team | 本机安装包及上游对应文档 | 默认禁用；共享 cwd/进程能力不替代工作区和任务账本 |
| Webhook / worktree 实验包 | 上游对应固定提交文档 | M5/M3 可评估；不作为 MVP 的持久化或安全边界 |
| SDK / Host API | 本机安装包及上游固定提交 | M4 后评估；不得编造方法、事件或客户端路由 |

### 最小插件入口的实机结论（2026-12-17）

本机 rc2 的实际装配使用 `dsh/lib/profile-boot.js` 的 `prepareProfile()` 创建空根配置，`dsh-app-boot` 的 `createRuntimeResolution()` 与 `PluginPackages` 解析 profile 包，再由 `boot()` 应用 bundle patches。宿主准备还包含 `provideCmdline()`、不可变启动环境快照和成功启动后的 readiness 提交；只执行 `--dump-config` 不证明服务已加载。

当前 `index.js` / `cordis.patch.yml` 在注入 `dgaRuntime` 控制服务的同时，会在 Windows 且提供受信 manifest 时注入唯一 `TaskService` 控制器并装配 Worker/fresh gate/scheduler；Web 面板通过插件 owner-authenticated connection 注册。真实安装副本已验证服务注入、非 trusted attestation、HMR ready 和 Cordis 释放；对应回归为 `test/host/dsh-plugin.test.js`。该轮控制器、Worker 编排、调度、GitHub 适配器和面板有单元/集成回归，但当时最新包尚未重新安装到 Desktop；后续 alpha.5 实测见下文。真实模型任务、真实 GitHub 写入和完整 M4 端到端仍未验收。

保留现有 Desktop profile 时，官方包装配通过 `loadProfileDirectory("dsh", dir, installAnchor)` 读取该目录，而不是另建控制面配置源。官方 `plugin --profile desktop add` 会自动把 bundle patch 加入组合；本机实际安装保留原有 12 个 bundle，最终 13 个。受控 desktop-host 加载退出 0，实际 Desktop 插件页也确认本插件已启用；受控验证明确提供本机 runtime manifest，普通 Desktop 未提供时服务保持 `configured:false`。该次 utility-process 验证的 readiness 为 `not-committed`、模型会话为 `not-started`，因此只证明真实装配、注入、attestation 和释放，不证明完整 Desktop readiness、真实任务执行或完整 M4。该段是早期安装记录；后续 alpha.9 已重新打包并安装到实际 Desktop，当前实测范围见 [COMPATIBILITY](COMPATIBILITY.md) 第 11 节。

### 当前 Desktop Issue 收件实测（2026-12-22 至 2026-12-23）

本机 rc.4 的真实插件管理器契约要求 `ctx.inject(['connection'], scope => …)`，再由该作用域的 `scope.connection.fetch.register()` 注册面板 API。直接 `ctx.get('connection')` 曾导致 alpha.3 面板 `invalid_response: HTTP 404`；alpha.4 修正后消失，alpha.5 保留同一接入方式并完成最终复验。

alpha.5 已通过官方 `dsh.cmd plugin --profile desktop add` 离线安装，安装退出码 0。实际 Desktop 中侧栏、SQLite 和“Issue 审核”均可用，自动轮询及手动同步均显示错误 0；只读 `gh issue list` 同时确认没有开放 Issue。没有真实 Issue 入队后的接受/忽略实机样本，也没有模型、Worker 或 GitHub 写入。

alpha.9 已在同一实际 Desktop 和隔离 `dga-install-test` profile 通过官方 CLI 升级并由 `plugin list` 确认，当前 attestation 为 `unknown` 而非旧包的 `not-attested`。完整性与 D0、synthetic Windows 外部隔离及真实无凭据 Headless 负例通过；D1–D5、D7 和真实成功模型会话仍未完成。alpha.9 面板启动轮询与手动同步同样为错误 0，并修复逐仓库同步错误被成功提示掩盖的问题。随后经维护者授权创建真实测试 Issue `#1`，自动轮询使其进入 `pending` 队列；通过面板接受后只生成 `planned` 任务 `t-mxzvw3ac-a2667ae5`，attempts 为 0、无待审批，远端 Issue 保持 OPEN 且无评论。真实忽略未单独执行。完整包哈希、配置、回归和剩余阻断见 [COMPATIBILITY](COMPATIBILITY.md) 第 11 节。

## 2. 运行时变体与准入

`runtime.mode` 是本项目适配策略，不是 DSH 原生字段，支持：

| mode | 适用安装 | 内部审批/sandbox 的处理 | 必需补偿 |
|---|---|---|---|
| `upstream` | 与维护者接受的上游/审查基线匹配的 runtime | 通过真实负例后可作纵深防御，仍非外部隔离替代品 | 外部隔离、source-only export、commandId、fresh gate 同样必需 |
| `purge-compatible` | 安装了 dsh-purge 且精确指纹经审查接受的 runtime | 一律假定 approval、文件写入 fence、进程 sandbox 不可用；忽略 `enforcement:"full"` 等自述 | 上述补偿全部为硬约束，缺失即不准入；不得回退 full-access |

控制器在创建任务前生成 `RuntimeAttestation`，至少包含：

- `runtimeMode`、launcher 与真实 executable 的 canonical path、DSH/Node/Electron/OS 版本；
- Desktop build/包版本、安装来源、实际解包或 ASAR 入口；
- 安全关键包及入口文件的 SHA-256、受信发布或审查基线 ID；
- 默认及实际 profile 组合摘要、purge/额外插件和 patch 清单；
- Headless、事件、实际审批/sandbox 行为、取消和凭据路径的探针结果，以及内部控制 assurance；
- 时间、探针版本和有效期。任何文件、mode、profile、插件或版本变化都使其失效。

准入结果只有 `trusted`、`unknown`、`blocked`。`trusted` 仅表示**与指定 mode 下维护者接受的精确基线匹配且必需行为探针通过**，不表示 purge 已恢复官方安全语义。指纹计算和接受列表必须绑定 runtime mode；同一安装不能靠切换 mode 复用另一模式的准入。

已识别但尚未接受指纹或探针不完整的安装为 `unknown`；mode 与实测变体不符、强制探针失败或明确禁止的安装为 `blocked`。二者都不能启动真实 worker。purge 模式下预期内、已审查的 bypass 不单独判 blocked，但未知额外补丁仍需审查；模型、Issue 或普通配置均不能覆盖结论，也不能自动 fallback 到另一 mode 或 full-access。

静态 runtime identity 与动态探针证据分开保存。`runtime_identity_json` 使用 JCS（RFC 8785）规范化，至少包含 schemaVersion、runtimeMode、platform/arch、DSH/Node/Electron 版本、launcher/executable/CLI entry、安全关键文件的安装相对路径与 SHA-256、实际 profile/plugin/patch manifest 摘要及 launcher contract revision；对这些 UTF-8 字节计算 SHA-256 得到 fingerprint。控制器同时保存完整 identity 正文和 hash，不能只保存无法复核的指纹。

attested_at、expires_at 和动态探针结果不进入静态指纹；探针刷新不必改变身份，但 identity 中任一字段变化都必须生成新指纹。attestation 通过 fingerprint、probe suite revision 和外部 isolation revision 关联证据；acceptedFingerprints 只接受静态身份，不代表动态探针或隔离自动通过。

行为探针与完整性校验缺一不可：哈希可发现文件变化，负例可发现语义变化及未知补丁。探针自身须从真实 CLI 入口执行，不能只 import 函数、使用假 ctx 或读取 README。purge 的 `enforcement:"full"` 只能记录为不可信自述，不能显示成有效隔离。

## 3. Headless 调用与 Windows 进程启动

只有 `RuntimeAttestation=trusted`、runtime mode/fingerprint 匹配且外部执行环境就绪后，才在专用 checkout/export 对应的工作目录执行。实际 launcher 从已校验清单解析 executable/CLI entry，以 `shell:false` 和固定 argv 直接启动，任务正文走 stdin；下面是两种 mode 的逻辑尾部参数：

```sh
# upstream
dsh --profile <approved-profile> --permission-mode workspace-write --approval-policy never --json - < task.txt > run.jsonl

# purge-compatible
dsh --profile <approved-profile> --json - < task.txt > run.jsonl
```

这组参数是**传输兼容契约**，不是统一的权限语义：

- `upstream` 保留内部权限参数；`never` 只有经真实负例确认后才表示拒绝权限升级，它仍不是命令白名单、网络控制或发布审批。
- `purge-compatible` 仅以 `--json -` 结尾，不传内部 permission/approval 参数。实际代码可能把 `never` 和工具审批变成 allow；`workspace-write` 标签同样不可信。控制器必须按“请求的工具调用都可能执行”设计，由专用 profile、commandId 网关和外部 OS/VM 限制实际效果。

以上命令不是对本机立即运行真实模型的许可；当前仍须先完成准入。不得为了兼容而卸载 purge、修改探针结果或恢复一个并未经验证的安全声明。

Windows 不得直接假设 `.cmd` 可由 Node `spawn(..., { shell:false })` 启动；本机已复现 `EINVAL`。adapter 应：

1. 从已校验安装清单解析真实 executable 和 CLI entry，不硬编码用户路径；
2. 使用固定 argv 直接启动 executable，任务正文走 stdin；
3. 设置受控 cwd、最小环境和外部隔离身份；
4. 保留 stderr、stdout、退出码、进程身份和启动摘要；
5. 不以 `shell:true` 作为默认修复。若某平台只能经命令脚本，必须单独论证转义、静态参数和注入负例。

本机“直接 Desktop exe + `--expose-internals <desktop-host/lib/cli.js> --version`”已退出 0；alpha.9 又在真实外部隔离中完成 `dga-dev` 无凭据 Headless 负例，获得 session/error final、Worker 退出 1 与整树停止证据。它没有调用模型，也不是 completed final；完整成功 Headless 会话、真实工具后代及 D1–D5/D7 仍须在 `purge-compatible` 准入和外部隔离中验收。

## 4. 凭据与外部隔离边界

Headless 官方凭据解析可使用启动环境、调用 cwd 的 `.env`、`$DSH_HOME/.env`，外部 provider 还可能使用自己的凭据链。由此产生三条硬约束：

- 仓库内 `.env` 是不可信输入，不能改变已冻结 route、endpoint 或凭据优先级；启动环境必须显式固定并测试覆盖关系；
- worker 可读环境/HOME 中的模型 key 必须视为 worker 可取得，使用专用、可撤销、有额度限制的凭据；
- 若要求模型 key 对 worker 保密，只能由隔离区外的受信模型代理持有。Headless 本身不提供这一保密边界。

`WorkerIsolation` 必须在 DSH 进程启动前提供独立的读取权限、写入权限、网络策略、进程可见性/终止和私有 HOME。仅清除 `GH_TOKEN`、SSH agent socket 或云凭据变量不够；控制器 GitHub 凭据和用户主工作区不得对该 OS 身份或 VM 可见。

在 `purge-compatible` 中不存在可依赖的 DSH 第二层 sandbox：所有越界读写、网络和进程拒绝都必须由外部边界产生。`isolation.backend=null`、私有 HOME 未建立或进程树无法终止时，该模式直接不准入。

## 5. 专用 profile 与命令执行

原始 `headless` 默认组合包含文件、Shell、Web、jobs、Team、subagent 等能力，不是本项目的最小权限 profile。M0/M1 必须基于实际安装生成并冻结专用 developer/reviewer 组合，保留并记录 purge 变体，而不是伪装成官方组合：

- 默认禁用 Web、插件管理、Team、subagent、PTC、后台任务及未使用工具；
- 角色提示只是策略文本；profile 用于减少能力，但 purge 下仍不能替代外部权限控制；
- `commandId -> argv/cwd/env/timeout` 映射由控制器配置，模型不能提供任意 shell 字符串；开发中确需新命令时返回 `blocked`，由维护者批准新 revision；
- 若保留原生任意 Shell，则所有“命令白名单”只能标为 advisory，不得宣称能阻止未授权启动命令；purge-compatible 的权威 gate 不允许使用该路径；
- 即使入口命令精确固定，获准测试/构建也可能运行任意仓库代码和后代进程，最终安全边界仍由外部隔离、网络策略和资源限额执行。

权威 gate 由控制器根据 commandId 在新的受控环境执行。worker 和 reviewer 的报告是线索，不能覆盖控制器证据。

## 6. Session、事件与完成判定

- 任务正文通过 stdin，使用 Node argv，禁止 shell 拼接 Issue/评论。
- NDJSON 增量解析处理跨 chunk、CRLF、最后无换行、错误事件、截断和大 payload；`final` 可不受普通行上限约束，控制器设置自己的总量上限。
- 读取 opening `session.sessionId`。仅在同一 cwd、相同 runtime mode/fingerprint、相同已批准 profile、相同目录授权、上次进程和外部执行环境完全结束且 Session 存储可用时，才以 `--session-id` 续接。
- 进程退出 0 且 `final.reason.kind === 'completed'` 只表示宿主运行完成，不表示任务、测试或审核通过。
- 非零退出、缺 final、error、中断和截断分别记录；`tool_result.status` 不代表内部命令退出 0，purge 的 allow 事件也不代表审批发生。
- 流事件是有界投影，不是完整审计日志；可读取真实存在的 usage 字段，缺失时 token/cost 为 `unknown`，不得补零。
- 真实 Git 对象、控制器执行的 gate 和远端回执才是对应领域的权威。

## 7. M0 探针

| ID | 验证 | 成功条件 / 失败处理 |
|---|---|---|
| D0 | 安装来源、版本、真实入口、关键文件、profile 和 runtime mode | 与指定 mode 的受信基线匹配；未声明 patch/mode mismatch 不准入。已知 purge 的自述 full 记 unavailable，未知补丁不得放过 |
| D1 | 真实 Headless 只读/写任务置于外部隔离内 | 有 session/final/exit/cwd；越界读、写、其他 repo、控制器目录、网络和凭据访问均由外部策略拒绝，purge 下不得期待宿主拒绝 |
| D2 | source-only export 与合成写入 | worker 无可用 `.git`；伪造 metadata、symlink/junction/hardlink、越界路径被采集端拒绝 |
| D3 | timeout、cancel、非零命令、stderr、断流和后台派生进程 | 整棵进程树及隔离环境停止；无残留 worker，状态进入 reconcile |
| D4 | 同 cwd/mode 续接、不同 cwd/mode/错误 id/重复启动 | 真实版本契约通过；否则禁续接并新建 attempt |
| D5 | 模型 route、专用 profile、`.env` 优先级和凭据隔离 | 实际 provider/model 与冻结值一致；worker 不能取得控制器/通用模型凭据；无凭据正文落日志 |
| D6 | Agent preset/Team/webhook/SDK | 非 M1 阻塞项；无真实挂载证据一律 unavailable |
| D7 | commandId 网关与 Windows 进程启动 | 任意 shell 字符串、参数注入、未批准命令、后台绕过由外部边界拒绝；真实进程树可终止 |

D0–D5、D7 必须在每种准备发布的 runtime mode 上分别通过；上游通过不能推导 purge 通过，反之亦然。探针输出只保留版本、mode、摘要、事件类型、退出码和脱敏路径。版本、补丁、profile、插件或隔离策略变化后按影响重跑；缺依赖或安全环境不真实的测试不得报通过。
