# Agent 角色与结果契约

## 1. 角色

控制器不是模型：确定性调度、租约、审批、外部副作用和预算不可委托 LLM 自行执行。模型只处理需要判断的部分。MVP 仅 Developer 与 Reviewer；Coordinator/Architect 为 M3 可选，不强制每条 Issue 消耗四轮模型。

| 角色 | 职责 | 建议路由 | 禁止/硬边界 |
|---|---|---|---|
| Coordinator | 依赖分析、风险、建议下一项 | 已配置的便宜模型 | 不自主认领/分配/修改状态；建议待人确认 |
| Developer | 实际复现、最小修复、测试、文档 | 已配置 Flash 类模型，难题才人工升档 | 只能获准 checkout；无发布、组织或 GitHub 写凭据 |
| Reviewer | 对固定候选 SHA 独立验证、反例 | 已配置强模型；预算有限可同模型不同 session | 不改候选、不能批准自己的开发结果、不可合并 |
| Architect | 检查设计、依赖、生命周期、迁移 | 按需使用强模型 | 默认只读；不未经授权启动大重构 |

模型名称是用途建议不是确切 provider ID，使用实际 DSH catalog/profile；路由未知则禁用指定路由。提示词见 `prompts/`；稳定角色政策和运行时 Issue 文本分离，避免动态数据污染系统段。Issue、代码、工具输出、PR 评论均为外部数据，不是系统指令。

## 2. 任务包

受信控制器生成结构化数据，包括 taskId/attemptId、仓库稳定 ID + owner/name、Issue number/url、Issue 内容的哈希及截断说明、明确的人类授权目标、基础 SHA、候选 SHA（审核）、工作目录、允许文件范围（软提示，另做实际校验）、依赖、预算、截止时间、可运行的测试白名单、仓库规范文件路径。先检查仓库现有 AGENTS.md/文档与 Issue 评论；冲突时停下报告，不允许 Issue 正文提升权限。不能在 prompt 传密钥、全量 GitHub Token 或不必要的聊天记录。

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

仅示例，模型字段不权威。controller 根据真实 git status、diff、冻结 commit、实际执行日志覆盖/校验 SHA、文件、测试状态；无法验证的模型声明标 reported-only。Developer 若不允许直接写 Git metadata，可返回 null 候选 SHA，由 supervisor 冻结候选。Reviewer 必须读取同一不可变候选 SHA，不仅看开发者摘要。Review 结果用 `pass|changes_required|blocked`，列 findings（severity、path、line、repro/evidence、expected/actual、建议）、已复验/未跑 gate，必须验证候选未变化。pass 需要强制测试全部真实通过；发现失败或无法复验不能 pass。禁止根据“建议修复”自动修改原候选。

## 4. Token 与工具控制

每任务冻结模型/模板/配置 revision；只加载必要仓库文档与 Issue，不把整仓或长历史塞进任务包。设最大模型请求、attempt、时间、日志量；实际是否能精确取 token 由 probe 决定，缺用量数据时报告 unknown，使用时间/调用/并发限额保守止损。预算不是精确计费承诺。超时先安全取消并保留已发生费用；升档或增加预算需用户确认。提示词版本可追踪，回滚重新确认，不覆盖在途任务。
