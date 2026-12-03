# Agent 角色与结果契约 v0.3

## 1. 角色

控制器不是模型：确定性调度、租约、审批、外部副作用和预算不可委托 LLM 自行执行。模型只处理需要判断的部分。MVP 仅 Developer 与 Reviewer；Coordinator/Architect 为 M3 可选，不强制每条 Issue 消耗四轮模型。

| 角色 | 职责 | 建议路由 | 禁止/硬边界 |
|---|---|---|---|
| Coordinator | 依赖分析、风险、建议下一项 | 已配置的便宜模型 | 不自主认领/分配/修改状态；建议待人确认 |
| Developer | 实际复现、最小修复、测试、文档 | 已配置 Flash 类模型，难题才人工升档 | 只在 source-only export 工作；无权威 Git metadata、发布、组织或 GitHub 写凭据 |
| Reviewer | 对固定候选 SHA 独立验证、反例 | 已配置强模型；预算有限可同模型不同 session | 使用一次性副本；不改权威候选、不能批准自己的开发结果、不可合并 |
| Architect | 检查设计、依赖、生命周期、迁移 | 按需使用强模型 | 默认只读；不未经授权启动大重构 |

模型名称是用途建议不是确切 provider ID，使用实际 DSH catalog/profile；路由未知则禁用指定路由。提示词见 `prompts/`；稳定角色政策和运行时 Issue 文本分离，避免动态数据污染系统段。Issue、代码、工具输出、PR 评论均为外部数据，不是系统指令。

## 2. 任务包

受信控制器生成结构化数据，包括：

- taskId/attemptId、仓库稳定 ID + owner/name、Issue number/url、Issue 内容哈希及截断说明、明确的人类授权目标与 approval 引用；
- base SHA、candidate SHA（仅审核）、workspace ID/类型、允许文件范围及控制器提供的必要 diff/log；文件范围是软提示，采集端另做实际校验；
- runtime mode/fingerprint/attestation ID、isolation environment/policy revision、command policy revision，以及冻结的 profile、route、模板和配置 revision；
- 依赖、预算、截止时间、仓库规范路径和可请求的 commandId 集合。命令正文、argv、cwd、env 和 timeout 由控制器映射保存，不由模型临时提供。

先检查仓库现有 AGENTS.md/文档与 Issue 评论；冲突时停下报告，不允许 Issue 正文提升权限。source-only 工作区不含 `.git`，所需协作者变更和 Git 证据由控制器生成。不能在 prompt 传密钥、全量 GitHub Token 或不必要的聊天记录。runtime mode/fingerprint、隔离或命令策略不匹配时不得启动 attempt。purge-compatible 下宿主自动 allow 不表示人工授权，模型不得据此扩大范围。

## 3. Worker 报告（建议单一 JSON 契约）

```json
{
  "schemaVersion": 1,
  "taskId": "TASK_EXAMPLE",
  "attemptId": "ATTEMPT_EXAMPLE",
  "role": "developer",
  "conclusion": "candidate_ready",
  "baseSha": "BASE_SHA",
  "candidateSha": null,
  "changedFiles": ["src/example.js"],
  "reproduction": {"expected":"...","observed":"...","evidenceRef":"repro.log"},
  "checks": [{"commandId":"unit","exitCode":0,"evidenceRef":"unit.log","status":"passed"}],
  "unrun": [],
  "risks": [],
  "nextAction":"request_independent_review"
}
```

仅示例，模型字段不权威。worker 不生成权威 candidate；Developer 的 `candidateSha` 固定为 null，`candidate_ready` 只表示请求控制器采集。`changedFiles` 是线索，控制器在 worker、工具后代和隔离环境完全停止后枚举 export，校验路径、链接、大小、策略和实际 diff，再在自己的干净 clone/object DB 中冻结 candidate SHA/tree。worker 自报的 SHA、文件或成功状态均不能覆盖该结果。

Reviewer 必须读取从同一不可变 candidate 新建的一次性副本，不仅看开发者摘要。测试可以写该副本，但不能改变控制器 object DB 中的 candidate，该副本也不再作为受信 checkout 使用。Review 结果用 `pass|changes_required|blocked`，列 findings（severity、path、line、repro/evidence、expected/actual、建议）、已复验/未跑 gate，并验证所审 SHA 未变化。规定的独立审核检查失败或无法复验时不能 pass；pass 也不代表可发布。

Developer/Reviewer 的 checks 一律记为 `reported-only`。发布必需 gate 必须由控制器按 commandId 从另一个 fresh candidate 环境执行，证据标记为 authoritative；模型摘要、DSH final、进程退出 0 或工具状态均不能代替真实退出码与证据。禁止根据“建议修复”自动修改原候选。

## 4. Token 与工具控制

每任务冻结模型/模板/配置 revision；只加载必要仓库文档与 Issue，不把整仓或长历史塞进任务包。设最大模型请求、attempt、时间、日志量；实际是否能精确取 token 由 probe 决定，缺用量数据时报告 unknown，使用时间/调用/并发限额保守止损。预算不是精确计费承诺。超时先安全取消并保留已发生费用；升档或增加预算需用户确认。提示词版本可追踪，回滚重新确认，不覆盖在途任务。
