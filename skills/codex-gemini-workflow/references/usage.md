# 桌面启动方法

安装和登录要求见 [README](../../../README.md#gemini-委托与协作)。桌面主会话按 [Skill](../SKILL.md#先判断用户意图) 选择模式和推理强度。以下为桌面请求，勿传内部 Worker 的 `readOnly`、`progress` 等字段。

Windows 代理默认优先使用已有环境变量。需要跟随系统代理端口变化时，在启动 Codex App 的环境中设置 `AGENT_TOOLBOX_PROXY_MODE=system`。设置为 `inherit` 可跳过查询。委托、规划和续接使用同一套[代理规则](../../../README.md#windows-worker-代理)。

## 准备任务

在持久 Node REPL 中从真实路径导入 `desktop.mjs`。下例使用默认技能目录。若设置了 `CODEX_HOME`，将 `home` 的输入换成当前技能清单中 `codex-gemini-workflow/SKILL.md` 所在目录。每次启动传当前 `nodeRepl.requestMeta`，由入口读取 App 的 `thread_id` 和 `turn_id`。若当前 REPL 在升级前已加载旧入口，给导入地址加 `?terminal` 重新导入，保留现有任务句柄。

```js
const fs = await import("node:fs")
const { pathToFileURL } = await import("node:url")
const home = fs.realpathSync(nodeRepl.homeDir + "/.codex/skills/codex-gemini-workflow")
const workflow = await import(pathToFileURL(home + "/scripts/desktop.mjs").href)
const cwd = "D:/code/example"
```

以下示例按需选用，保留每个阶段的原始请求供续接。`cwd` 为 Git 工作区绝对路径。分析和点评自动采集只读基线。点评默认检查暂存和未暂存差异，`review` 可指定 `commit`、`base` 或 `uncommitted: true` 之一，另可附 `title`。

```js
const task = { mode: "delegate", action: "review", cwd,
  goal: "点评最近一次提交", review: { commit: "HEAD" } }
// 简单分析可用 { mode: "delegate", action: "analyze", cwd, goal: "定位 CLI 入口", effort: "low" }
```

### 指定技能

例如用户要求 `@gemini` 按 `$tidy-code` 分析代码，App 在首次派发时提取明确点名的非委派技能：

```js
const task = { mode: "delegate", action: "analyze", cwd,
  goal: "检查会话列表中重复的事件绑定", requiredSkills: ["tidy-code"] }
```

`requiredSkills` 仅接受已安装的技能名，不传 `$` 前缀、目录或文件路径。工作流按项目、已配置的技能目录解析，和适用的 `AGENTS.md` 引用合并去重。找不到指定技能或指定委派入口时不启动 Gemini。只读任务从项目根查找，规划与执行还检查授权路径。工作流把解析后的 `SKILL.md` 绝对路径和读取要求交给 Gemini，不添加写入目录、不关闭沙箱。原样保留字段用于续接和规划转执行。

每轮摘要的 `skillReads` 仅列出名称和状态。只有本轮 `read_file` 或 `view_file` 成功读取匹配路径时才记为 `observed`；读失败为 `failed`，没有可核实的终态为 `unverified`。仅凭搜索、大纲、命令行或模型声明不算读取。它不证明已读全文或遵守了规则。显式指定的技能未确认时，原可完成的任务改为 `needs_review / skill_read_unverified`，保留现有修改，不自动重试。仅由项目规则发现的技能也报告读取状态，但不新增结果门禁。

### 直接执行与全权委托

所有实现任务和联合规划都要求用户已授权实现，提供 Git 基线及至少一处允许写入的路径。`decisions`、`excludedPaths`、`acceptance` 缺省为空数组。`acceptance` 描述交付效果，只有执行请求的 `checks` 设置测试门禁。默认不测试。

```js
const task = {
  mode: "collaborate", action: "execute", authorized: true, cwd,
  goal: "保留查询参数的空值和重复键",
  instructions: "保留现有 API 和输入顺序，a=&a=2 应得到两个值。",
  allowedPaths: ["src/parser.ts"], checks: [], baseline: workflow.snapshot(cwd)
}
```

全权委托使用 `mode: "delegate", action: "execute"`，只转达用户要求，省略 `instructions` 和 `paths`。用户指定的测试命令放入 `checks`。旧版未填模式的完整实现请求按直接执行处理，新请求显式填写模式和操作。

### 联合规划转执行

App 判断方案存在关键不确定性时，先派发已获实现授权的 `plan`。单纯咨询或只要方案使用 `delegate/analyze`，没有转写入口。规划请求不传 `checks`、`instructions` 或 `paths`。已知必须满足的约束写入 `goal`、`decisions` 或 `acceptance`。

```js
const task = {
  mode: "collaborate", action: "plan", authorized: true, cwd,
  goal: "保留查询参数的空值和重复键，调查哪一层丢失了数据",
  decisions: ["维持现有公开 API"], acceptance: ["a=&a=2 保留两个值"],
  allowedPaths: ["src/parser.ts", "tests/parser.test.ts"], baseline: workflow.snapshot(cwd)
}
```

每次按下文的[原生终端操作](#原生终端启动与收取结果)派发一次，取得 `const { result } = await run.finished`。`planned` 的 `message` 是 Gemini 建议。需要追问时按[续接与结果](#续接与结果)发送 `message`，保持只读。多轮讨论始终使用最新一次的结果。只有 `planned` 可交给 App 定稿转执行。

```js
// result 必须是最近一次只读规划的结果。保留 execution，执行后追问使用它。
const execution = {
  ...task, action: "execute",
  instructions: "在解析层按输入顺序保留空值和重复键，补充该输入的用例，汇报实际变更。",
  paths: ["src/parser.ts", "tests/parser.test.ts"],
  checks: ["node --test tests/parser.test.ts"]
}
const handoff = { ...execution, resume: { ...result.continuation, action: "execute" } }
```

将下一次 `connect` 的第三个参数换成 `handoff`。工作流核对原任务、授权、工作区和最新凭据。新的 AGY 进程用原会话 ID 恢复上下文并启用已授权的写入。`instructions` 必填，`paths` 用于核对范围和发现子目录技能，缺省为空，不改变授权。`checks` 可以省略或传空数组。用户已指定的测试必须带入定稿。遇到缺失或失败的门禁如实报告，不自动重发。

路径相对 `cwd`，使用正斜杠，不带尾斜杠或通配符。`.` 表示整个目录，排除项优先。初始已改文件整文件受保护。冲突和脏子模块会阻止运行。指纹覆盖 Git 可见的未跟踪文件，不含忽略文件及仓库外路径。异常时保留现场，不自动回滚。

### 跨项目写入

聊天打开在 A 时也可以直接修改用户指定的 B。只需 B 的文件时，以 B 为任务的 `cwd` 并在 B 采集基线。如果 A 和 B 在同一个 Git 仓库，使用仓库根目录作为 `cwd`，用相对路径分别授权。两个独立仓库需要一起处理时，用 `workflow.workspace(绝对目录, 允许路径, 排除路径)` 采集真实目录和基线。以下示例允许读取 A，仅授权修改 B 的调色板。

```js
const task = {
  mode: "delegate", action: "execute", authorized: true,
  goal: "读取 A 的主题色，同步到 B 的调色板",
  ...workflow.workspace("D:/code/A", []),
  additionalWorkspaces: [workflow.workspace("D:/code/B", ["src/palette.ts"])]
}
```

直接执行与联合规划均支持相同的 `additionalWorkspaces`。要同时修改 A 和 B，将 A 的空数组替换为获准修改的相对路径。每个附加项目都用独立的 Git 根目录，目录不可重叠，各自的允许和排除路径只作用于本项目。无需手动传入 `addDir`。只读分析和点评不接受附加写入范围。

工作流通过 AGY 的 `--add-dir` 传入附加仓库。规划阶段所有仓库都只读。沙箱以工作区为边界，文件级范围由规划检查、执行指令和写后 Git 核对共同约束。越界修改会阻止交付，保留现场。主项目的 `changedFiles` 用相对路径，附加项目用带正斜杠的绝对路径。讨论与执行均沿用首次任务的完整授权与基线。

## 原生终端启动与收取结果

每次派发都执行下面两段 `functions.exec`。在同一持久 REPL 里准备好上文的 `workflow`、`task`。示例中的 `slot`、`run` 和 `task` 分别是本次终端记录、REPL 句柄和请求变量。并行任务分别命名。不要把任务正文、凭据或回合标识放进命令行。

第一段启动一个空的原生 Node 进程。它只接受一次任务，十分钟内没有收到任务会自行退出。短暂调用 Node REPL，将当前回合和请求通过 Windows 本地命名管道交给它。交接后任务运行不限时。

```js
const slot = "gemini-main"
const dir = await tools.mcp__node_repl__js({ title: "定位已加载的技能", code: "nodeRepl.write(home)" })
if (dir.isError) throw new Error("请先在 REPL 中准备任务。")
const host = await tools.exec_command({
  shell: "C:\\Windows\\System32\\cmd.exe",
  workdir: dir.content[0].text,
  cmd: "node scripts\\desktop.mjs --terminal", yield_time_ms: 1000
})
if (!host.session_id) throw new Error("终端未启动，请检查入口和环境。")
const { id } = JSON.parse(host.output)
store(slot, { id, session_id: host.session_id })
const handoff = await tools.mcp__node_repl__js({
  title: "交接 Gemini 任务",
  code: `const run = await workflow.connect(nodeRepl.requestMeta, ${JSON.stringify(id)}, task)`
})
if (handoff.isError) throw new Error("交接状态不明，核查原终端，禁止重发。")
text("任务已交给原生终端。")
```

第二段只收取原终端的输出。终端会话仍在时，`write_stdin` 用空输入继续接收。单次读取返回空值不会影响任务，也无需调用模型。首次启动时展开卡片一次。若外层让出执行，用 `functions.wait` 继续原 cell。

```js
// @exec: {"yield_time_ms": 3600000}
const { session_id } = load("gemini-main")
let pending = "", started = false, result
for (;;) {
  const part = await tools.write_stdin({
    session_id, chars: "", yield_time_ms: started ? 300000 : 5000, max_output_tokens: 64000
  })
  const lines = (pending + part.output).split("\n")
  pending = lines.pop()
  for (const line of lines) {
    if (!line.trim()) continue
    const event = JSON.parse(line)
    if (event.type !== "workflow_started") { result = event; continue }
    started = true
    if (event.cardId && tools.mcp__gemini_progress__show_progress) {
      try {
        const card = await tools.mcp__gemini_progress__show_progress({ id: event.cardId })
        text(card.isError ? "卡片不可用，任务继续。" : card.content[0].text)
      } catch {
        text("卡片不可用，任务继续。")
      }
      await yield_control()
    }
  }
  if (!part.session_id) break
}
if (!result || pending.trim()) throw new Error("终端未交回完整结果，请核实现场。")
text(result)
```

- 终端只展示启动信息和最终摘要。收到摘要且没有 `localResultLost` 后，在原 REPL 用 `const { result } = await run.finished` 读取本地结果供复核或续接。不要打印完整结果。摘要的 `moreDetails` 表示可按需查阅 `result.unresolved` 或 `result.worker`。`connect` 的第四参数 `{ card: false }` 可关闭进度文件。
- **重连**。REPL 断开不会取消任务。若原终端仍在运行，重新导入模块，用 `load("gemini-main").id` 取回原编号，按第一段的短调用执行 `const run = await workflow.connect(nodeRepl.requestMeta, id)`，省略任务参数。用 `run.task` 取回原请求。保持原终端读取，禁止另开任务或再次传入请求。重连沿用首次派发的取消绑定。
- **异常**。管道交接报错、终端丢失、结果不完整或 `localResultLost` 时核查原进程和工作区。原终端结束时若接收端已断开，完整结果和凭据无法取回，禁止猜测凭据、重发或自动续跑。对话结束后不会自动唤醒 Codex。
- 以 `result.status` 为准。仅 `completed` 和 `planned` 返回退出码 0。决策请求对应 `blocked` 和 `reason: "decision_required"`。

## 进度卡片

Windows 上[安装或更新](../../../README.md#gemini-委托与协作)时，`node install.mjs codex` 自动安装卡片依赖并注册本机 stdio 服务，无需另装全局 Codex CLI 或开放端口。新注册指向当前用户的技能链接。移动仓库后重新运行同一命令即可更新链接。

安装输出中，`configured` 表示本次新增注册。重复运行不会重复写入。若 `skipped` 中出现 `disabled` 或 `name_conflict`，表示同名服务已禁用或指向其他入口，安装器保留原配置。可在 Codex 设置中核对该服务。希望长期关闭卡片时，禁用 `gemini_progress` 即可。删除注册后，下次安装会重新添加。

`show_progress` 只返回简短确认，卡片从 `_meta.progressId` 或原始工具参数取得编号。首次加载和后续刷新均由卡片调用仅应用可见的 `get_progress`。桌面端不转发快照，不向模型发送刷新通知。

卡片默认展开。顶部按任务模式列出已完成、当前和待办步骤。执行期间优先使用 `update_steps` 中经过筛选的简短标题。标题含路径、敏感字段或过长时，使用可识别的操作类别或进度计数。缺少计划或状态时，按实际工作流阶段展示。需要用户决定时，卡片会提示回到对话确认。联合规划显示只读调查和 App 定稿。执行请求含测试门禁时才列出指定测试步骤。

最近活动最多显示四条，优先展示具体改动、计划进展和已知结果。单次工具失败、无匹配的搜索和无法识别用途的命令不会占用活动列表。检查数由 Gemini 报告，文件数来自工作流的 Git 检查。“已运行测试”只说明执行过测试，是否通过以检查结果为准。若任务暂停或停止，卡片会显示已知原因，并区分等待 Codex 复核和需要用户决定的情况。

工具调用次数、脱敏记录和异常详情留在本地供排查使用。快照不保存完整命令、搜索词、原始输出或对话。卡片展开时每两秒读取一次，等待 App 定稿时每五秒读取一次，收起或隐藏时暂停，结束后停止。显式续接后可重新展开原卡片或点刷新。

每次协作只发一个 Gemini 请求，交回桌面后释放进程。卡片显示“等待 Gemini 退出”时，继续接收原终端的输出，或按用户要求[取消](#停止与取消)。正常收尾不限时。只有收到最终结果后才能使用其中的续接凭据。

## 停止与取消

运行中撤销授权，在原 REPL 调用 `run.cancel()`，通过原终端确认进程退出，检查已写文件。若管道已断，先按上文重连原任务。强制结束可能没有最终 JSON，结果不明时告知用户，禁止自动续跑或按进程名批量结束任务。已暂停时按下文消费凭据取消。

Windows PowerShell 宿主按[共享中断配置](../../../README.md#windows-停止联动)检查命令和信任状态。临时会话需要可信的 [Interrupt Hook](../../claude-consult/hooks.example.json)，持久会话另有[中断检测](../../../docs/codex-gemini-workflow-plan.md#中断和退出)。

## 续接与结果

同一 App 线程内使用当前回合元数据。保留原任务，原样展开最新 `continuation`，每次只消费一次。下例中 `original` 是当前阶段的原请求，规划中用 `task`，转执行后用 `execution`。不要把上次的 `resume` 留在原请求中。

```js
const followup = { ...original, action: "resume", resume: { ...result.continuation, message: reply } }
const cancelled = { ...original, action: "resume", resume: { ...result.continuation, action: "cancel" } }
```

选择其中一个替换下一次 `connect` 的第三个参数。普通回复始终沿用原阶段。全权委托仅转达用户原话。续接时不能修改范围、目标、既定决策或已交付的测试门禁。

| 状态 | App 处理 |
| --- | --- |
| `planned` | 读取建议。按需继续讨论或[转执行](#联合规划转执行)。 |
| `completed` | 汇报 `message`、实际改动和各轮实际测试。没有自动签收步骤。保留凭据供明确追问。 |
| `blocked/decision_required` | 根据 `questions` 解决授权内问题，必要时询问用户。有凭据时才能回复。 |
| `needs_review` | 说明进程错误或权限拒绝，核实 `worker.errors` 和 `worker.deniedActions`。确认可继续后才回复。 |
| 其他 `blocked` | 检查工作区、权限或凭据。`workspace_busy` 表示已有写任务，`superseded_write` 表示有后续写入尝试。 |
| `failed`、`model_at_capacity`、`cancelled` | 保留现场并报告原因。`checks_not_passed` 的 `unresolved` 按定稿中的序号列出缺失、未通过或与工具记录冲突的门禁。禁止猜测会话、自动重放或换模型。 |

即使任务失败或中断，也要汇报已有的 `checks`，按顺序列出命令和退出码，包括失败后的重试。若 Git 检查失败或报告格式有误，仍会保留已经收到、格式正确的测试记录。保留代理地址的 `[proxy]` 标记，勿从原提示词恢复凭据。

门禁按原命令逐条匹配，以最后一次尝试为准。`observedChecks` 记录工具活动中可精确匹配的执行结果，`gate` 从 1 开始，对应定稿中 `checks` 的顺序。若观察到失败而 Gemini 报告通过，或双方退出码不一致，要同时说明两者并报告门禁未通过。没有可匹配的工具记录时，依据 Gemini 的报告判断，注明结果来源。工作流不会自行复测。

若摘要包含 `testReportGap`，一并说明观察到的测试步骤数和报告条数，明确缺失的结果无法确认，不推断命令或退出码。没有测试结果时不得宣称通过。

### 检索统计

仅在用户主动查询时，从技能目录运行以下命令之一。省略筛选条件时查询最近 10 个任务。加 `--json` 可查看各轮次、工作区和检索类别的明细，输出不含指纹。

```cmd
node scripts\retrieval-report.mjs --last 10
node scripts\retrieval-report.mjs --days 7
node scripts\retrieval-report.mjs --workflow-id 00000000-0000-4000-8000-000000000000 --json
```

第三条命令使用实际的 `result.workflowId`。同一任务的只读讨论、执行和追问合并统计。新记录分别列出 Gemini 联合规划和执行中的可比检索、失败、未确认、版本变化后重读及自身重复次数。自身重复指同一任务中再次检索同版本和同范围的内容。历史记录保留当时的来源和计算口径，不与新样本混算 SDK 重合率。

默认仅采集协作开发。启动时可给 `connect` 传第四参数 `{ retrieval: false }` 关闭本次采集，或给工作流进程设置环境变量 `GEMINI_RETRIEVAL_STATS=0`。如需整个任务关闭，续接时沿用该配置。关闭后不补采以前的记录。文件位于当前用户系统临时目录的 `gemini-retrieval-*` 子目录，超过 30 天不参与查询，在后续写入时清理。统计不可用不阻止执行。

支持常见单文件读取、明确的行范围、简单的 `rg`、`grep` 和原生检索。未确认退出码的命令、复合命令和不支持的参数不判为重复。目录搜索只采用前后既有 Git 检查一致且未观察到写入风险的区间。不同工具的默认参数不确定时不合并。统计不会额外查询 Git、读取文件内容或调用模型。

重复检索可能来自必要的核对，不能据此估算实际节省的 Token。

### 运行统计

`durationMs`、`metrics`、`usage.gemini` 只覆盖本次启动。按 `workflowId` 归组，`roundsUsed` 是累计派发次数，不能相加。`metrics.stages` 给出阶段、来源、序号、耗时和可用工具计数。`planningCalls` 与 `executionCalls` 分别统计联合规划请求和其他 Gemini 请求。中断时只计已观测数据，缺失或 `null` 表示不可用。每次续接新启进程，同一 `sessionId` 保留上下文。

## 从旧版升级

- 安装器仅清理指向本仓库旧 `skills/gemini-worker` 的链接，含失效链接。保留个人目录和其他仓库的链接。Worker 现位于技能内的 `worker/`。
- 专用验收 Hook 和 `guardActive` 已移除，结束回合不再提醒补签。旧版检查点不能继续或签收。升级前结束进行中的任务，遇到旧凭据先核实现场，禁止重放。
- 安装器不改 Hook 或信任状态。经授权后仅移除 `$CODEX_HOME/hooks.json` 中指向 `gemini-worker/scripts/codex-guard-hook.mjs` 的命令，检查 `UserPromptSubmit`、`Stop`、`Interrupt`、`PreToolUse` 和 `SessionEnd`，保留其他命令。
- `claude-consult/scripts/interrupt.ps1` 属于共享停止机制。经授权按[共享中断配置](../../../README.md#windows-停止联动)更新 `Interrupt` 和 `SessionEnd` 命令，避免重复，重新确认信任和启用状态。
