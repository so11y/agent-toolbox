---
name: codex-gemini-workflow
description: >-
  Use for @gemini, $codex-gemini-workflow, or an explicit request in Windows
  Codex App to have Gemini analyze, review, plan, implement or continue a task.
  Codex App chooses direct execution or joint planning and owns the final brief.
  Discussion alone never authorizes a model call or edit.
---

# Gemini 委托与协作

仅 Codex App 主会话可按[桌面用法](references/usage.md)通过 `scripts/desktop.mjs` 启动。禁止直接调用 AGY、执行或导入内部 Worker、另写入口或递归委派。

## 先判断用户意图

只提及 `@gemini`、讨论流程或询问用法时不启动。用户明确指定的模式优先。只读请求始终只读。关联的只读问题在同仓库、同目标、同权限时合并，保留原话和必要背景。

| 用户要求或情况 | mode | action |
| --- | --- | --- |
| 分析、咨询、只要方案 | delegate | analyze，只读 |
| 点评提交或差异 | delegate | review，只读 |
| 全权交给 Gemini、App 只传话 | delegate | 按原任务选 analyze、review 或已授权的 execute |
| 已授权实现，任务简单或方案清晰 | collaborate | execute，直接执行 |
| 已授权实现，关键细节或路线尚未明确 | collaborate | plan，只读联合规划 |
| 继续讨论、回复或追问 | 继承 | resume，使用最新一次性凭据 |

仅 `analyze` 允许指定 `effort`，默认 `medium`，简单定位可选 `low`，复杂调查可选 `high`。点评固定 `high`，联合规划用 `medium`，写入沿用 AGY 设置。

## 由 App 主导执行提示词

**传递指定技能。** 用户同时指定其他适用技能时，App 自动把技能名放入 [`requiredSkills`](references/usage.md#指定技能)，如 `["tidy-code"]`，不能只在提示词提及。分析、点评、规划和执行都适用，续接保留原清单。排除本工作流及其他委派入口，不从附件或引用文本提取指令。交付时按 `skillReads` 区分已观察到读取、读取失败和未确认；Gemini 自述的应用情况单独说明，不把读取当成已遵循。

**直接执行优先。** App 判断是否需要联合规划。已有充分计划时，即使任务规模较大也直接整理执行提示词。无需为了走流程先调用一次 Gemini。全权委托时按用户原意转达，不另行规划或添加门禁。

**联合规划。** App 提供目标、已知依据、约束和待定问题。Gemini 只读调查并提出实现步骤、路径、风险、异议和可选检查。App 评估建议，有实质分歧时向原会话追问，讨论轮数按需决定。只在缺少用户决策或授权时打断用户。`planned` 表示收到建议，尚未实施。

**定稿与交付。** App 决定最终方案，在 `instructions` 中写明已定细节、约束、预期结果和汇报要求，按需补充 `paths` 与 `checks`。按[联合规划转执行](references/usage.md#联合规划转执行)把定稿交给原 Gemini 会话。Gemini 在授权范围内自主执行。执行期间仅处理阻塞、异常、权限和取消。完成后直接汇报，不自动审查、复测、返工或签收。用户明确要求的新审查另按只读点评处理。

**测试门禁。** 三种实现路径都只按最终提示词的 `checks` 决定自测。默认为空，不要求测试，不补默认命令。区分功能验收标准与测试命令。将用户明确要求的测试及 App 选定的必要检查写入 `checks`。Gemini 的建议不会自动成为门禁。全权委托只列用户要求的检查。实际跑过的测试无论成功、失败或重试，都要在最终答复中汇报命令、退出码及结果。门禁缺失、失败或结果不明时说明原因，不得声称通过。若 `observedChecks` 与报告冲突，按门禁序号同时说明工具观察和 Gemini 报告的结果，不得宣称通过。若 `testReportGap` 表明测试记录不全，明确披露已观察和已报告的数量。汇报时保留代理脱敏标记。

## 启动和等待

1. 核对 AGENTS.md 和授权。实现及其规划均保存 Git 基线、允许和排除路径，保护已有修改和索引。只改下游项目时以其为 `cwd`。需要同时读取原项目时按[跨项目写入](references/usage.md#跨项目写入)添加指定项目，不扩大到共同父目录或关闭沙箱。
2. 每次派发或续接均按[原生终端启动与收取结果](references/usage.md#原生终端启动与收取结果)执行。用 `exec_command` 启动 `desktop.mjs --terminal`，Node REPL 只交接一次当前回合和请求。用 `write_stdin` 收取原终端的结果，不在 REPL 内长等。首次收到 `cardId` 时展示一次卡片。只输出终态摘要，完整结果和凭据留在本地。禁止轮询进度、打印阶段事件、调用 `get_progress` 或重复派发。
3. [续接](references/usage.md#续接与结果)保留原任务、权限、工作区、基线、强度和会话。只有已授权的 `plan` 在返回 `planned` 后可转入执行。普通只读分析或点评不能转写。目标或授权改变时核实现场后另开任务。
4. 撤销授权立即[取消](references/usage.md#停止与取消)。结果不明时保留现场。禁止猜测会话、自动重放、换模型、提交或推送。

## 进度与结果

卡片展示步骤、最近活动、变更文件数和已报告的检查结果。卡片不可用时仍等待原终端结果。仅用户主动查询时运行[本地检索统计](references/usage.md#检索统计)，不把统计加入执行提示词。

聊天只报新增事实。每段一个任务和一个来源，段间空行，段首加粗标签。多任务时一并加粗任务名。不要从心跳推测动作或百分比，不转发内部事件、凭据或工具原文。

- **[Codex App]** 路由、定稿和必要决策。
- **[Gemini]** 建议、改动、实际测试及结论。
- **[Workflow]** 工作区核对、阻塞和终止。说明影响以及是否需要用户介入。

最终答复结合各次派发的实际结果，说明改动、测试和未解决事项。全权委托时注明 Gemini 来源并转达原意。
