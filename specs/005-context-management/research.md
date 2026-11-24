# 上下文管理源码核查报告（节点 1）

- 范围：只做源码、测试、文档核查，不修改业务代码，不实现 ReFold / Spine。
- 路径基准：以下路径相对仓库根；`$PI` = `runtimes/pi`。行号来自当前工作树。
- 证据口径：以代码为准；参考实现无本地源码时明确标注「未验证」，不以过去设计文档推断现状。

## A. 当前执行链

### A.1 Router Operation → Pi 模型调用 → 工具结果 → History 持久化

```
HTTP POST /api/aaas/v1/tasks[/.../inputs]
  → accept() 事务内建 Task/Operation、写 user.message、插入 queued operation、冻结能力快照、密封凭据
      $PI/packages/server/src/orchestration/router-runtime.ts:388-521（入口 :1643-1677）
  → start() 250ms 时钟 → tick() 单飞 → poll() → claim()（DB 事务 + for update skip locked，单 Task 并发上限 1）
      router-runtime.ts:307-312, :323-330, :734-769, :771-842
  → execute(op) → contextFor(op) 从 Postgres 重建 RestoredContext
      router-runtime.ts:998-1055；contextFor 见 :918-996
  → scope.sessionId = operationId；adapter.open()
      $PI/packages/server/src/orchestration/router-operation-execution.ts:129-143
  → web/start.ts:218-232 传 ephemeral:true → backend.ts:219-221 SessionManager.inMemory(cwd,{id})
  → backend.ts:253-255 设运行时 compactionMode="overflow-only"
  → pi-execution.ts:527-532 runtime.prompt(context.history)
  → conversation-runtime.ts:118-130, :153-158 hydrate；runtime.ts:121-134 injectTranscript() 注入 Pi session
  → agent.prompt() → runLoop 内层循环
      $PI/packages/agent/src/agent.ts:348-358, :409-423；agent-loop.ts:174-193
  → 每次模型调用：agent-loop.ts:281-372（详见 A.2）
  → 工具结果回灌 currentContext.messages：agent-loop.ts:218-221（构造见 :773-787）
  → message_end → sessionManager.appendMessage()：$PI/packages/coding-agent/src/core/agent-session.ts:685-711
  → 进度期间 assistant/tool 事件即时写 router_task_events（internal，public_visible=false）
      router-runtime.ts:1106-1166, :889-905
  → endOperation() 终态落库：router-runtime.ts:1278-1323
```

### A.2 每次模型调用真正读取什么（请求构造链）

`streamAssistantResponse()` 是唯一请求构造点，以下每行都在请求路径上：

- `agent-loop.ts:289` `let messages = context.messages`
- `agent-loop.ts:290-292` `config.transformContext(messages, signal)`（可整数组替换）
- `agent-loop.ts:295` `config.convertToLlm(messages)`
- `agent-loop.ts:298-302` `llmContext = { systemPrompt, messages: llmMessages, tools }`
- `agent-loop.ts:308-312` `streamFunction(config.model, llmContext, {...})` → provider

消息角色来源：

- System Prompt：独立字段 `AgentContext.systemPrompt`（`$PI/packages/agent/src/types.ts:406-412`），在 `agent-loop.ts:299` 直接写入，**不在 messages 数组**。
- 用户输入：`agent.ts:390-407` 造 `{role:"user"}`；Router 前序输入由 `router-runtime.ts:944-946` 重建。
- 模型回复：`agent-loop.ts:317-359` 生成 `AssistantMessage` 并回写 `context.messages`。
- 工具结果：`agent-loop.ts:773-787` 造 `role:"toolResult"`。
- 自定义角色 → LLM user 的转换表：`$PI/packages/agent/src/harness/messages.ts:120-164`（`compactionSummary` :147-154、`branchSummary` :141-146、`bashExecution` :124-132）。

**结论（完成标准 1）**：上下文在 `agent-loop.ts:298-302` 构造，直接来源是 `:289-295` 的 `context.messages` 经 `transformContext`、`convertToLlm` 处理。能影响下一次请求的位置见 E 章。

### A.3 模型可见 Context 与原始 History 是否分离

结构性分离，但不是 `readonly history / mutable context` 的显式类型设计：

- 原始历史：append-only 树，`getEntries()` 返回浅拷贝且明确不可增删改（`$PI/packages/coding-agent/src/core/session-manager.ts:1296-1303`），`getBranch()` 走 parentId 链（`:1260-1270`）。
- 派生 context：`buildContextEntries` / `buildSessionContext`（`session-manager.ts:418-470`）。compaction 的历史裁剪在这一层发生。
- 运行时可变副本：`Agent.state.messages` getter/setter 赋值时 `slice()`（`$PI/packages/agent/src/agent.ts:84-89`）；`createContextSnapshot()` `:437-443`。
- 原始 entry 从不被改写；模型看到的是从 leaf 路径派生的 messages 数组，可被整体替换。

### A.4 持久化与内存差异

- Pi 本地会话：JSONL append-only 树，默认 `~/.pi/agent/sessions/<encoded-cwd>/`（`session-manager.ts:476-481, :951-954`），写入 `:1015-1042`；L1 等价 `$PI/packages/agent/src/harness/session/jsonl-repo.ts:209, :275-295`。
- 内存 Session：`SessionManager.inMemory()` → `persist=false`（`session-manager.ts:1567-1570`）；**唯一差别是 `_persist` 首行空返回**（`:1015-1016`），entry 树 / buildContext / appendCompaction 完全共用。L1 的 `InMemorySessionBackend` 见 `memory-repo.ts:27-44`。
- Router 走 ephemeral 内存路径，不写/读 Pi JSONL（`$PI/packages/server/src/web/start.ts:218-232`、`backend.ts:219-221`）；权威历史在 Postgres `router_task_events`（`0035_router_v1.sql:119-136`）。

### A.5 现成扩展点（是否在请求链上）

| 扩展点 | 定义 | 调用位置 | 是否在请求链上 |
|---|---|---|---|
| `AgentLoopConfig.transformContext` | `$PI/packages/agent/src/types.ts:175-195`（注释即 "pruning old messages"） | `agent-loop.ts:290-292` | **是，每次 LLM 调用** |
| `Agent.transformContext` | `agent.ts:181-182, :473-474` | 同上 | 是 |
| extension `context` hook | `$PI/packages/coding-agent/src/core/extensions/types.ts:669-673`；runner `runner.ts:984-1013` | `sdk.ts:361-365` 接成 transformContext | **是，每次 LLM 调用** |
| `before_provider_request` / `onPayload` | `extensions/types.ts:675-679`；`runner.ts:1016-1042`；`sdk.ts:342-348` | payload 层，晚于 convertToLlm | 在链上但层级过低 |
| `SessionContextBuildOptions.entryTransforms` | `$PI/packages/agent/src/harness/session/session.ts:34-39, :209-217` | 仅 `buildContext()` 时 | **否**（非每次调用） |
| `prepareNextTurn` | `$PI/packages/agent/src/types.ts:217, :224-226` | `agent-loop.ts:226-245` | 是（轮级） |

注意：`transformContext` 契约要求不得 throw，失败应返回原 messages（`types.ts:182-184`）。

## B. 现有压缩机制

存在两套独立机制，必须区分：Pi 内置 Compaction（L2）与 Debussy 大压缩（L3 server）。

### B.1 Pi 内置 Compaction

- 预算：`DEFAULT_COMPACTION_SETTINGS = { enabled:true, reserveTokens:16384, keepRecentTokens:20000 }`（`$PI/packages/coding-agent/src/core/compaction/compaction.ts:132-136`）。
- Token 计算：`calculateContextTokens` `compaction.ts:146-148`；`estimateContextTokens`（末条有效 assistant usage + 尾部估算）`:202-230`。
- 依赖模型配置：`contextWindow` 用于阈值（`$PI/packages/coding-agent/src/core/agent-session.ts:2188`）；`maxTokens` 用于溢出可恢复判定（`:2212`）与摘要预算（`compaction.ts:637-640`）。
- 触发：`_checkCompaction` `agent-session.ts:2176-2275`；调用点为 run 结束后 `:1216` 与新 prompt 前 `:1327`。
  - Case 1 溢出：`sameModel && (isContextOverflow || recoverableLength)` → `_runAutoCompaction("overflow", willRetry)`（`:2213-2240`），一次重试上限 `:2220-2233`。
  - Case 2 阈值：`shouldCompact(contextTokens, contextWindow, settings)`（`:2271`），公式为 `contextTokens > contextWindow - reserveTokens`（`compaction.ts:235-238`）。
  - 防重复：比较 assistant 时间戳与最新 compaction entry（`:2200-2205, :2260-2266`）。
- 切点：`prepareCompaction` `compaction.ts:710-789`、`findCutPoint` `:403-460`；`toolResult` 永远不是切点以免与 toolCall 分离（`:308-321`）。
- 模型与 Prompt：用当前会话模型（`agent-session.ts:2355-2367`），`SUMMARIZATION_PROMPT` `compaction.ts:467-498`、增量 `:500-537`；摘要请求 `cacheRetention:"none"` + 新 sessionId（`:571-575`），带重试 `:555-581`。
- 替换 context：`appendCompaction(...)`（`agent-session.ts:2386`）→ `buildSessionContext()` → **`agent.state.messages = sessionContext.messages`（`:2388-2389`）**，这一步直接影响下一次请求。
- 原始消息保留：`appendCompaction` 只新增 entry（`session-manager.ts:1097-1119`），从不删除；可通过 `branch()` / `createBranchedSession()` 回到指定 leaf（`:1360-1365, :1412-1512`）恢复。
- 事件与失败：`compaction_start` `:2305`、成功 `compaction_end` `:2407-2415`、失败带 `errorMessage` `:2433-2447`、abort `:2375-2384`；摘要调用失败抛错 `compaction.ts:679-681`。
- 扩展钩子：`session_before_compact` 可取消或自定义结果（`agent-session.ts:2312-2338`）、`session_compact`（`:2397-2405`）。

### B.2 Debussy 大压缩（server / Working Context）

- ephemeral session 关闭 Pi 阈值压缩：`backend.ts:253-255` → `setRuntimeCompactionMode("overflow-only")`（只改运行时、不落盘；`settings-manager.ts:814-822`）；`_checkCompaction` 在 `:2246` 直接返回 false，仅保留 overflow 兜底。
- 设计意图：每 Turn 从 Postgres 重新 seed in-memory Pi session，Debussy 是 Working Context 唯一 owner（`$PI/packages/server/src/embed/conversations/service.ts:110-117`）。
- 预算 `workingContextBudget = min(contextWindow, policyMax) - (maxTokens ?? 8192) - overhead - nextInputReserve - safety`（`$PI/packages/server/src/runtime/compaction-drive.ts:71-90`）；触发 `estimated > budget`（`:168-171`）；按完整 Turn 边界选择（`:190-248`）。
- 摘要用纯函数 `buildSummary` 从 event 文本抽取，无 LLM 调用（`$PI/packages/server/src/runtime/summary-builder.ts:79-141`）；写入 Postgres summary store（`debussy-compaction-stores.ts:25-72`），**不写 Pi JSONL**。
- 恢复：`buildSummaryRestoredMessage`（`context-restore.ts:352-384`）+ `mergeRestored`（`:387-391`）合成 user+assistant 对注入 Working Context。

### B.3 关键回答（完成标准 2）

- Pi 内置阈值压缩在 Router 使用的 ephemeral 内存 session 上被**显式关闭**（`backend.ts:253-255`、`agent-session.ts:2246`）；内存 session 本身机制上支持 compaction（仅 `_persist` 差异，`session-manager.ts:1015-1016`），但 Router 不走该路径。
- Debussy 大压缩的调用点集中在 `$PI/packages/server/src/embed/conversations/service.ts:459,790,1151` 与 `$PI/packages/server/src/publishing/debug/service.ts:672,937`（Published/Debug 平面）；**未在 Router 编排路径发现调用，Router 的自动大压缩真实生效性未验证**。
- `contextFor()` 不做 token 预算裁剪，诊断字段直接置零（`router-runtime.ts:986-995`）；只有 policy 上限 `maxContextTokens`（`:1046-1052`）与 LLM 调用 usage。
- 因此：Router 当前可确认的是「overflow 兜底 + 跨 Operation 全量重建 Context」，未确认存在周期性/阈值压缩。**新加入 ReFold Folding 后，Pi 阈值压缩在 Router 路径仍保持关闭，不会与 Folding 争用同一入口；但 overflow 恢复与 Folding 的叠加行为需补验。**不设计替代方案。

## C. Router 历史机制

### C.1 生命周期与对应关系（完成标准 3）

- **Task ≠ Pi Session**：`router_tasks` 无 session_id 字段（`0035_router_v1.sql:8-26`）；状态由取消标记、pending/running Operation 与 occupancy 推导（`router-runtime.ts:1458-1471`）。
- **Operation ≠ Pi Run**：Operation 是 `router_operations` 中的持久工作单元（`0035_router_v1.sql:31-92`）；Router 执行身份为 `router_operation`（`router-operation-execution.ts:144-146`、`pi-execution.ts:397-400`）；DB 约束要求 Router 调用的 `conversation_id`/`turn_id` 为空（`0035_router_v1.sql:273-296`）。
- **Pi Session 生命周期 = 单次 Operation 执行**：`sessionId = operationId`（`router-operation-execution.ts:129-141`）、`adapter.open()` → ephemeral in-memory session（`web/start.ts:218-232`、`backend.ts:219-221`），在 `finally` 中 close 并从 active map 删除（`:164-173`）。不跨 Operation 复用。
- 实际关系：一个 Task 包含多个持久 Operation；每个真正执行的 Operation 创建并关闭一个独立 Pi Session；Task 不绑定 Pi Session。

### C.2 跨 Operation 继承

- 有实际代码：`contextFor(op)` SQL 只取 `o.operation_sequence < 当前`；所有前序 `user.message`、`operation.failed`、`operation.canceled` 均读取；`assistant.message`/`tool.call`/`tool.result` 仅当该 Operation `state='completed'` 且 `e.sequence <= context_committed_sequence` 时读取（`router-runtime.ts:918-930`）。
- 结构化重建与 toolCall/toolResult 配对 flush：`:931-966`；前序失败/取消注入提示文本：`:968-981`。
- 传入执行：`:1037-1055`（`context: { history }`）→ `pi-execution.ts:527-532` → hydrate → `injectTranscript()`。
- 提交边界：`endOperation()` 仅 `completed` 设置 `context_committed_sequence` 并写 `context.committed`（`router-runtime.ts:1296-1320`）；failed/canceled 置 null，部分输出留在 History 但不进入后续 Context。

### C.3 工具结果与异常路径

- `tool.call` 存 `input`，`tool.result` 存 `content`（text/image）与 `isError`（`router-runtime.ts:1127-1140`）；经 `writeProgress()` 以 internal 事件落库（`:1144-1166`）。
- MCP 边界会拒绝超过 `maxBytes` 或不可安全检查的返回，**不是截断后保存**（`$PI/packages/server/src/orchestration/api-key-boundary.ts:102-129`、`router-operation-credentials.ts:173-182`）。
- 取消：`cancelTask()` 写 `task.canceled` 并 abort 当前 controller（`:1576-1610`）；取消前 partial text/thinking 与已确认 usage 保留（`pi-execution.ts:484-497`），不提交 context。
- 超时：poll 检测 `executionDeadline` abort（`router-runtime.ts:734-748`），`finish()` 按 `timedOut` 判 failed（`EXECUTION_TIMEOUT`，`:1212-1239`），不设置 `context_committed_sequence`。
- 失败：后续 queued Operation 被取消（`PREDECESSOR_FAILED`，`:1321-1354`）。
- 重启恢复：每次执行重新从 Postgres History 构造 Context，不依赖 Pi JSONL；`poll()` 清理 `lease_expires_at <= now` 的遗留 occupancy（`router-runtime.ts:749-754`），`cleanup()` 校验 fence/lease 与 worker 退出证据后结束或释放（`:1357-1390`、`router-worker-identity.ts:18-44`）。**未验证**是否存在启动时主动批量恢复的独立端点。

### C.4 Token 与 Prefix Cache 数据

- Router 自身 usage 只有 `total_tokens / input_tokens / output_tokens`（`router-runtime.ts:131-139`、`0035_router_v1.sql:60-61`）；Task 聚合同样只累计这三项（`:1417-1434`）。`router_tasks.accumulated_usage` 字段存在（`:20`）但**未验证有生产写入路径**。
- 逐次调用 trace 记录 `cacheRead/cacheWrite/cacheReadReported/totalTokens`（`pi-execution.ts:28-57, :244-273`），写入 `orchestration_llm_calls.response_payload`（`router-runtime.ts:1169-1196`）；管理端由此派生 `cache_read_tokens/cache_write_tokens`（`router-call-usage.ts:1-36`）。
- **未验证**存在 prefix cache key/hash/prefix-id 字段；Router 代码中 `prefix` 仅命中 API Key 前缀（`api-key-contracts.ts:3-4`）。

### C.5 现有执行日志与 Usage（完成标准 6、7 相关）

- 原始请求/响应：有 provider 边界级结构化记录（`Context` 含 systemPrompt/messages/tools，`AssistantMessage` 完整），存 `orchestration_llm_calls.request_payload/response_payload`（`0030_orchestration_llm_calls.sql:2-15`、`server/src/types.ts:145-159`、`router-runtime.ts:1078,1169-1196`），不向公开 Router Events 暴露；HTTP/SSE 原始字节未验证保存。
- 工具结果：保存模型实际可见内容块，带 `truncated` 标记；无独立未截断规范返回通道（`$PI/packages/server/src/runtime/tool-event-payload.ts:4-20, :39-53, :94-108`）。
- Usage：按 `(router_operation_id, call_index)` 逐次建账（`pi-execution.ts:121-163, :244-307`），只对 `usageReported=true` 求和，`usageReported:false` 保留未知语义；`usage_complete` 标记覆盖度（`router-runtime.ts:1296-1305`）。可区分每次调用 input/output（管理端 `router-admin.ts:340-348`）。
- Compaction 事件：Pi/Session 层有（`session-format.md:229-248`）；`router_task_events.event_type` 白名单**没有** compaction/handoff 类型（`0035_router_v1.sql:127-132`）。
- 可复用的轨迹：Postgres `router_task_events`、`router_operations`、`orchestration_llm_calls`，前端已有 Operation 轨迹页（`$PI/packages/web/src/admin/pages/router-operation-trajectory.tsx:233-243`）。支持 Folding 效果统计的现成字段：`operation_sequence`、`event_type/sequence`、`call_index`、`usage.*`、`created_at/ended_at`；缺显式 message_count 与折叠/压缩事件类型，需从事件序列派生或补采集。

## D. ReFold / Spine 可复用机制

### D.1 本地参考实现可访问性（重要限定）

- **无 ReFold / Spine 源码级参考，也无论文副本或专门设计文档。**全仓唯一提及是「不在 V1 范围」的声明：`specs/002-router-v1/spec.md:41`、`specs/002-router-v1/implementation-design.md:44`。全仓 `*.pdf` 仅 matplotlib 图标样例，与论文无关。
- **无 DeepSeek Harness 源码副本**：仅有外部路径引用 `/home/hello/workspace/deepseek-harness`（`docs/development/session-trajectory-dsh-comparison.md:1-15, :31-45`，明确「未将 dsh 插件依赖搬入项目」）及思路借鉴（`specs/004-sandbox-runtime/implementation-brief.md:18, :129`）。
- 检索噪声已排除：`Spine` 命中 matplotlib `spines.py`；`PROGRESS` 命中 Router `operation.progress`；`STALE` 命中缓存/UI 语义；`folding` 命中前端折叠交互，均与目标算法无关。
- 因此，任务 4、5 中 PROGRESS/STALE 的产生方式、折叠触发条件、卡片字段、原文引用格式、按需恢复实现、消息顺序/tool 配对/prefix cache 影响、与更大压缩共存方式，**全部标记为未验证**，需下一阶段提供参考源码或论文后逐项核查；本报告不把设计设想写成已证实事实。

### D.2 Pi 现有可复用能力（工程事实，非 ReFold/Spine）

- 摘要消息投影：`compactionSummary` / `branchSummary` 被转换为带前缀的 user 消息（`$PI/packages/agent/src/harness/messages.ts:4-17, :141-154`）——可作为折叠卡片的消息形态参照。
- 摘要条目结构：`CompactionEntry { summary, tokensBefore, firstKeptEntryId, retainedTail, usage, ... }`（`session-manager.ts:69-80`）；`session-format.md:229-248`。
- 历史裁剪与分支恢复：`findCutPoint`（`compaction.ts:403-460`）、`branch()` / `createBranchedSession()`（`session-manager.ts:1360-1365, :1412-1512`）。
- Router 侧可复用的单一事实源：`router_task_events` 的单调 `sequence` + `operation_id` + `context_committed_sequence`，`contextFor()` 已实现按 Operation 序号重建与配对（`router-runtime.ts:918-996`）。
- 既定边界：只采用 ReFold Folding，不采用 ReFold Deduplication；不引入 DeepSeek Harness 规则式局部压缩作为替代；Spine 不用于 Operation 内逐步压缩。

## E. 差异与接入点

| 目标能力 | 现有可复用能力 | 当前缺口 | 推荐接入位置 | 主要风险 | 相关源码路径 |
|---|---|---|---|---|---|
| Operation 内渐进 Folding，改变模型可见 Context | `transformContext` 每次 LLM 调用在链上；extension `context` hook 已接线，无需改核心 | 无 folding 实现；无 PROGRESS/STALE 的可信来源 | `transformContext`（`agent-loop.ts:290-292`）或 extension `context` handler（`sdk.ts:361-365`） | 破坏 toolCall/toolResult 配对；契约要求不得 throw，失败须返回原 messages | `agent-loop.ts:289-312`；`types.ts:175-195`；`runner.ts:984-1013` |
| 原始 History 与模型 Context 分离 | append-only 树 + 派生 view + 可变运行时副本已结构性分离 | 没有「折叠卡片 + 原文引用」的视图类型 | 在请求视图层折叠，不写回 session entries / History | 误把折叠结果写回 `state.messages` 或 History，导致原文丢失、影响授权与审计 | `session-manager.ts:1296-1303, :418-470`；`agent.ts:84-89` |
| 折叠原文按需恢复 | 原文唯一权威源是 Postgres `router_task_events`；`contextFor()` 已能按 sequence 重建 | 无按引用恢复单段原文的机制 | 从事件 `operation_id` + `sequence` 区间恢复；卡片只存引用 | 内存 session 执行后即销毁，无法从 Pi session 恢复；错误引用导致上下文缺失 | `router-runtime.ts:918-996`；`0035_router_v1.sql:119-136` |
| Operation 结束生成 Spine Handoff | `endOperation()` 已在成功时提交 context 并写 `context.committed`；`addEvents()` 可写 internal 事件 | 无 handoff 事件类型/结构；Router 事件白名单未含 handoff | `endOperation()` 成功分支，与 `context.committed` 同一事务 | 生成时机早于/晚于提交边界会导致后续 Operation 读到未提交内容 | `router-runtime.ts:1278-1323, :889-916`；`0035_router_v1.sql:127-132` |
| 同 Task 多 Operation 继承与 Handoff 累积 | `contextFor(op)` 已有前序重建与提交边界过滤 | 无 Handoff 注入点；无累积上限控制 | `contextFor()` 在构造 transcript 时消费 Handoff | 累积无界增长；把失败/取消 Operation 的部分输出带入 Context | `router-runtime.ts:918-996, :1037-1055` |
| 与现有 Compaction 共存 | Router 路径阈值压缩已关闭、overflow 兜底保留；Pi 内置压缩机制完整 | 大压缩在 Router 路径是否生效未验证；无 folding 与 overflow 叠加验证 | 保持 `overflow-only`，Folding 只在请求视图层；不改压缩入口 | Folding 改变 token 估算口径；overflow 恢复移除末条 assistant 时可能与折叠视图冲突 | `backend.ts:253-255`；`agent-session.ts:2176-2246, :2234-2239`；`compaction-drive.ts:71-90` |
| 不破坏授权/取消/恢复/Usage | 凭据密封、fence/lease、取消保留 partial、usage 与 context 解耦 | Folding 若读写 History 或改动消息角色会触碰上述边界 | 仅做视图变换；Usage 继续走 llm trace 不动 | 把折叠/恢复做成新的落盘状态会引入权限与恢复复杂度 | `router-operation-credentials.ts:173-182`；`pi-execution.ts:484-497, :244-307`；`router-runtime.ts:1576-1610` |

补充（完成标准 4、5）：Folding 改变的是 `agent-loop.ts:289-292` 返回给 `:295` 的数组，不改变 append-only history；Spine Handoff 最合适接入 `endOperation()` 的成功分支（`router-runtime.ts:1311-1320`），因为它正是「执行结束且 Context 已提交」的唯一节点。

## F. 待决策问题

### F.1 Folding 放在哪一层

- 已确认事实：Router 每次 Operation 新建 ephemeral session，Context 由 `contextFor()` 从 Postgres 重建（`router-runtime.ts:918-996`、`router-operation-execution.ts:129-173`）；`transformContext` 每次 LLM 调用触发（`agent-loop.ts:290-292`），且 extension `context` 已有官方接线（`sdk.ts:361-365`）。
- 可选方向：(a) L1 `transformContext` / L2 `context` extension；(b) Router `contextFor()` 出口；(c) server `context-restore.ts` 的 Working Context 构造处（`:352-391`）。
- 推荐：(a) 为主，(b) 用于消费 Handoff。原因：(a) 是唯一「每次模型调用都在请求链上、且位于 AgentMessage 层」的位置，不触碰 History 与授权；(b) 每次 Operation 只执行一次，无法覆盖 Operation 内渐进折叠；(c) 属于 Published/Debug 平面，未见 Router 调用。

### F.2 Handoff 的落库形态

- 已确认事实：`router_task_events.event_type` 白名单没有 handoff/compaction（`0035_router_v1.sql:127-132`）；已有 `context_baseline_sequence`、`context_committed_sequence`、`context_snapshot`、`context_snapshot_hash` 字段（`:56-59`）；`addEvents()` 支持 internal 事件（`router-runtime.ts:889-905`）。
- 可选方向：(a) 新增 internal event_type；(b) 塞入 `context.committed` 的 payload；(c) 扩展 `router_operations` 字段。
- 推荐：(a)，在 `endOperation()` 成功分支与 `context.committed` 同事务写入。原因：沿用 append-only 单一事实源，不改公开契约，且天然与提交边界一致；(c) 会引入新状态字段与迁移。

### F.3 与 Compaction 的共存策略

- 已确认事实：ephemeral session 被设为 `overflow-only`（`backend.ts:253-255`、`agent-session.ts:2246`）；Debussy 大压缩调用点未见 Router（`embed/conversations/service.ts:459,790,1151`）；`contextFor()` 无 token 预算裁剪（`router-runtime.ts:986-995`）。
- 可选方向：(a) 保持现状，Folding 独立作用于请求视图；(b) 重新启用 Pi 阈值压缩并让 Folding 先于阈值；(c) 将 Debussy 大压缩接入 Router。
- 推荐：(a)。原因：最小侵入，不与 overflow 恢复争用入口；(b) 会让 Debussy 与 Pi 双重 owner 冲突（注释见 `embed/conversations/service.ts:110-117`）；(c) 超出本节点范围。需在下一阶段补验 overflow 恢复（`agent-session.ts:2234-2239` 移除末条 assistant）与折叠视图叠加时的行为。

### F.4 折叠原文的恢复源

- 已确认事实：Router Pi Session 执行后即销毁（`router-operation-execution.ts:164-173`）；原文唯一持久源是 `router_task_events`，且 `public_visible=false`（`0035_router_v1.sql:140-145, :186-189`）；`contextFor()` 已按 `operation_sequence` + `sequence` 重建（`router-runtime.ts:918-930`）。
- 可选方向：(a) 按事件引用从 `router_task_events` 恢复；(b) 把原文片段内嵌进 Handoff；(c) 新建折叠卡片/映射表。
- 推荐：(a)，折叠卡片只保留 `operation_id` + `sequence` 区间等引用。原因：单一事实源、重启后自然可用、无需新存储；(b) 会重复存储并放大 payload，(c) 引入新状态系统。

### F.5 授权/取消/恢复/Usage 的保护边界

- 已确认事实：`transformContext` 不得 throw（`types.ts:182-184`）；`contextFor()` 只读取已提交消息（`:924-925`）；取消保留 partial 与 usage 但不提交 context（`pi-execution.ts:484-497`、`router-runtime.ts:1213-1244`）；Usage 来自 provider trace、与 Context 构造解耦（`pi-execution.ts:244-307`）；MCP 大返回被整条拒绝（`api-key-boundary.ts:102-129`）。
- 可选方向：(a) Folding 仅做请求视图变换、失败降级返回原 messages，Usage 路径不动；(b) 让 Folding 参与 History 落盘与状态变更。
- 推荐：(a)，并明确禁止折叠操作改写 systemPrompt/tools、拆散 toolCall/toolResult 对、写回 `state.messages`。原因：保持现有授权、取消、重启恢复与 Usage 统计语义不变。

### 仍需参考材料才能确认的事项

PROGRESS/STALE 状态机、折叠触发条件、卡片必留字段、按需恢复细节、对顺序/配对/prefix cache 的影响、ReFold 与更大压缩的共存方式——本地无源码与论文，需在下一阶段提供 ReFold / Spine 参考实现后源码级核查，当前不得据论文摘要或旧设计文档视为已验证。
