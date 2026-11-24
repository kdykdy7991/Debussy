# 技术方案：ReFold Folding + Spine-inspired Handoff

**状态**　节点 2 评审修订，节点 3–8 已实施并验收。现行需求和实施证据见 [spec.md](./spec.md)、[tasks.md)，源码核查见 [research.md](./research.md)。
**范围**　Router V1。复用 Pi 扩展点、现有执行结果和事件事务。文中 `$PI` 为 `runtimes/pi`。

## 1. 接入与执行快照

### 1.1 请求视图

- 复用 `agent-loop.ts:289-312` 的 `transformContext → convertToLlm → streamFunction`。沿 `router-operation-execution.ts → pi-runtime-adapter.ts → web/start.ts → coding-agent/backend.ts` 传入仅 Router 使用的会话选项，在 `buildOverriddenServices` 的 ResourceLoader 通过 `extensionFactories` 注册 inline `context` handler。Pi SDK 已在 `sdk.ts:361-365` 调用 `emitContext`，无需改 Agent Loop 或 `convertToLlm`。
- `contextFor()` 的 transcript 经 `ConversationRuntime.prompt` 初始化临时 Session。`history-mapper.ts` 对 Router 的三种 transcript 角色一对一建立原生消息，首个 context hook 在预期的前序消息数处校验当前用户输入锚点。对不上时保留输入视图并记诊断。只给当前输入之后的 assistant 工具组编号，前序消息、Handoff、用户输入和最终业务文本继续可见。
- hook 只派生本次模型请求数组。折叠卡片、Step 标签和恢复索引属于模型视图；Folding 不修改 `agent.state.messages`、Session entries 或 Router 业务历史。`emitContext` 本身会克隆数组内容，状态校验不能依赖对象地址（`extensions/runner.ts:984-1014`）。

### 1.2 业务 Prompt 与平台协议

| 层次 | 来源 |
|---|---|
| 冻结业务输入 | Router 创建请求的 `prompt` 或后续 `input` 作为 `user.message` 原文持久化。`specFromSnapshot()` 当前给 Router 构造的 `agent.systemPrompt` 是空串，冻结能力快照包含工具、Skill 与模型等配置。已有业务 System Prompt 的入口保持其原值。 |
| 平台运行时协议 | 未配置的 Key 继续用固定模板 `refold-pi/v1`。管理员可在同一 Router Key 配置显式选两行候选 `refold-pi/v2`，或选择 `handoff-only/v1` 保留 Handoff、前序恢复及预算并省去 Folding 提示词和请求改写。受理时解析并冻结 `contextProtocolVersion`，参与既有 hash 校验。旧快照缺字段时沿用原行为及原 hash，排队执行按冻结值。 |
| 有效 System Prompt | 由 adapter 将原有 System Prompt 组合结果（含现有 MCP/身份说明）与平台协议一次性拼接。同一字符串传给 ResourceLoader 和 `ConversationRuntime`，因为 `AgentSession.prompt()` 的显式 prompt 优先于扩展（`agent-session.ts:1366-1398`）。每次从原值组合，不以搜索业务正文中的同名标记去重。 |

实际发送的 System Prompt 与 tools 可从 `orchestration_llm_calls.request_payload` 对照快照及模板版本。冻结版本缺失时沿用现状，已冻结但当前进程不支持的版本按无效执行快照处理。节点 3 仅通过测试快照验证。节点 4 在新受理时冻结协议版本，并在同一次 Pi Session 构造中校验恢复工具、作用域和 Folding hook。

## 2. Folding 状态、渲染与交接

### 2.1 上游与 Pi 的计数差异

ReFold `observe()` 为同一 assistant 的每个命令和对应输出分配独立 Step，STALE 窗口从该回复的第一个 Step 往前数。`boundary()` 按已记录 Step 总数推进，`fold.py` 的实际末端是 `boundary - 1`。Pi 采用原生 Tool Calling 的最小安全粒度，一条 assistant 工具回复及其**全部** toolResult 构成一个原子组，按 `toolCallId` 一一配对。一次发出三个并行工具调用仍只占一个编号。`k=3` 是初始组数，论文的 token、缓存和 compaction 数据只描述原版实验。 [ReFold engine.py](https://github.com/YupengSu/ReFold/blob/main/src/refold/core/engine.py) · [fold.py](https://github.com/YupengSu/ReFold/blob/main/src/refold/core/fold.py) · [论文](https://arxiv.org/abs/2610.07863)

### 2.2 Step 编号与保护

- 一个 Operation 内按发起顺序从 0 编号。只有包含 tool call 的 assistant 才占一个编号，纯文本、继承的 transcript 和卡片不计数。尚未齐备的组先占位，齐备后保持原号。缺失、重复或位置无法安全界定的配对不折叠；连续已完成组的计数只推进到首个未完成组之前。
- STALE 与折叠均要求组已完成、本次模型已可见、可按 §4 回读，并无继续处理的明确标志。正在执行、等待配对、结构化返回标明仍需完成或正在重试、错误或被拒绝的结果、明确截断或无法可靠回读的组保留原位。截断识别采用运行时已知标记及来源，缺失信息时保守处理，禁止猜测缺失的上游数据。
- 普通日志、告警、故障或设备查询结果按相同规则处理。已完成且可恢复的组通过合法 STALE 和 boundary 后可以折叠，重复输出本身不触发处理。含 `restore_history` 的组受保护，组内恢复结果留在正常回灌位置。恢复工具组同样占编号，受保护不改变计数口径。

### 2.3 请求渲染

1. 每次 hook 增量观察原始当前 Operation 后缀。按组验证配对，保存 Step、位置、toolCallId、PROGRESS 和保护状态。可见 Step 的标签 `[step n]` 加在请求视图中该组首个配对 toolResult 的内容副本上，避免模型按调用数自行计数。
2. 每条 assistant 工具回复的 STALE 只在首次观察时入账，按 §3 确定来源 Step 的窗口。只有 tool call 的组参与计数。纯文本最终回复不增加 Step 或 STALE。由连续已完成组推进 boundary，提交一份确定的渲染计划。
3. 将相邻、可整体移除且中间无保留消息的组替换为一张卡片，卡片放在被替换区间起点，作为普通 `role:"user"` 的历史数据说明进入转换链。卡片保留 Step、PROGRESS（缺失时明示）和恢复引用，机械细节可省略，使用时沿用 spec 的上限。不得把卡片插到任何 assistant tool call 与其 toolResult 之间。
4. 边界不变时沿用已发出的卡片和组标签。边界推进可生成新卡片；既有卡片保持锚点、文字与引用，后续相邻组另成卡片。恢复不展开卡片。异常或 overflow 后返回输入视图并记录失效，不承诺该降级路径的前缀稳定性。命中率只用 provider 实报字段衡量。

### 2.4 Operation 级状态与交接

当前 `RouterOperationExecutor.execute()` 在返回给 Router **之前**执行 `finally`，中止并并行关闭 sandbox/runtime，随后删除现有 active entry；关闭失败通过 `onCleanupUnconfirmed` 报告。Router 排空 progress 和 sandbox 写入队列后才调用 `finish()`。参见 `router-operation-execution.ts:129-173`、`router-runtime.ts:1055-1103`。

| 时点 | 所有者与数据 |
|---|---|
| 执行中 | Executor 为每次 Operation 创建 `FoldingState`，经会话选项把同一对象交给 handler 与恢复工具闭包；状态对应该 Operation 的临时 session，不另建全局 Map。原文引用限本 Session，引用校验见 §4。 |
| Pi 执行返回、资源关闭前 | Executor 在既有返回类型上增加 Router 专用的 `RouterOperationOutcome = PiExecutionOutcome & { contextReport?: ContextReport }`。先拍独立快照，再进入 `finally`。借既有 `onLlmTrace` 从最后一次真实响应采集 `callIndex`、assistant 身份及 `stopReason`，用 `assistant-${timestamp}` 与本次已完成的进度条目对齐，并核对同一条目的终态文本。无法唯一匹配或缺少末次响应时标为 unknown。原 trace 与 Usage 正常透传。 |
| 进入 `finally` | 停止接受新的状态更新和恢复请求，清空 Step、对话引用、句柄表和去重集合并释放闭包引用。执行失败、取消、超时、打开异常和部分清理失败同样走释放逻辑；没有可用会话时允许无报告。`allSettled` 和关闭失败回调保持现有占用处理。 |
| Router 收到结果 | 局部持有 `contextReport` 至 `finish()` 结束，节点 5 用其构造 Handoff。Router 再按 fence、取消、deadline、关闭确认和真实 outcome 判定终态。失败时仅可用已拍好的诊断，不消费 PROGRESS 构造 Handoff。进程终止时由现有 lease/cleanup 收尾，内存状态不跨进程恢复。 |

`ContextReport` 包含协议版本、按 Step 的有界 PROGRESS（最近最多 20 条，每条最多 240 字符）、可信末次回复身份/停止原因/是否含工具调用，以及 Folding、恢复、首包预算和 overflow 诊断。报告不持有消息、工具数据、恢复权限或 Session 实例。生成报告异常记为缺失，执行结果照常传递。节点 5 消费末次回复和 PROGRESS，节点 7 按 §8 保存诊断字段。

## 3. PROGRESS / STALE

### 3.1 产生与解析

协议要求在 assistant 文本起始的连续控制行写 `PROGRESS: …`、`STALE: 3-5`。只读本次 assistant 文本块；忽略 thinking、工具参数、工具返回及引用的业务正文。前导区从首个非空行开始，最多识别 4 个非空控制行，遇首个正文行结束。标签大小写不敏感，可带反引号，分隔符接受 `:`、`-`、`–`（PROGRESS 另接受 `|`）。STALE 接受十进制非负编号、逗号列表和闭区间，`none`、`-`、`[]`、`n/a` 为空集。范围与窗口先求交，无需展开大区间；非法 token 记诊断，合法项仍可处理。缺 PROGRESS 不伪造事实，也不使合法 STALE 失效。仅 tool call 的回复等同缺标记。 [ReFold parse.py](https://github.com/YupengSu/ReFold/blob/main/src/refold/core/parse.py)

### 3.2 业务结果与公开流

同一版本识别器返回控制行的字符范围。它还识别前导区内独立的 `[context-manager]` 协议标记行及本版单行折叠卡片的固定格式。Router 仅对启用协议的 Operation 从完成或取消的业务文本中剥离这些前导控制行及其控制用换行，包括格式错误但标签可识别的 STALE 行。跨文本块识别时沿用 Pi 结果的换行分隔，保留正文的原有空白。正文中的同名术语、代码块、用户文本及工具数据保持原样。折叠/Handoff 的平台卡片从独立消息产生，内部专用消息不进入业务结果。原始 assistant 与 tool 事件和 LLM trace 保留在受限内部路径，后续模型投影按来源协议版本过滤前导控制行。

`historyFromProgress()` 的 assistant 写内部事件，公开 `operation.progress` 只含阶段与计数。Router 的 `/events` 当前分页返回 public events 视图的 JSON，未开放 assistant 流式文本，内部 progress/delta 不转发给调用方。终态业务投影在写 `result` 和 `operation.completed` 之前完成，Handoff 读取同一投影。已启用分支以 Pi 结果的换行分隔比较终稿和写入进度事件的同一条原始回复。现有 Router History 用无分隔拼接持久化进度文本，保留其原格式，避免多块文本仅因分隔符或控制行投影而产生重复事件。参见 `router-runtime.ts:1106-1166,1201-1257,1540-1573,1702-1716` 与 `pi-execution.ts:374-391`。

### 3.3 STALE 窗口与延迟折叠

- 设 `n` 为发出 STALE 的当前组（0-based），引用窗口是 `W(n) = [max(0,n-k), n-1]`（闭区间）。只接受窗口中符合 §2.2 的 Step。拒绝当前/未来、缺失、未完成及受保护引用；受保护的编号不从更早位置补位。这保持 ReFold 向前看最近 `k` 个编号的约束，越过 boundary 的旧 Step 不会被迟到的新标记改写。
- 标记累计 `S ← S ∪ (named ∩ W(n) ∩ eligible)`。无合法标记只表示本轮不增加 S，旧标记和既有卡片继续有效。校验 STALE 时不使用 boundary 作为上限。
- 设 `t` 为当前已配对完成的连续组数。在组 `n` 完成且前面连续时，`t=n+1`。渲染边界 `b(t)=max(0,k×floor((t-k)/k))`；真正折叠仅限 `i ∈ S ∧ i < b(t)` 且仍可恢复的 Step。最近 `k` 组在原位展示，但它们此前或此时可以被后续组标记。边界在 `t=6,9,12,…` 推进，推进时才把已就绪的组变成新卡片。

下例 `k=3`，各组均可标记，表中状态取当前组完成后的下一次渲染。`—` 表示空集。

| 当前 Step `n` | 合法引用窗口 | 新标记 | 累计已标记 | boundary | 实际已折叠（含本轮新增） |
|---:|---|---|---|---:|---|
| 0 | — | — | — | 0 | — |
| 1 | 0 | 0 | 0 | 0 | — |
| 2 | 0–1 | — | 0 | 0 | — |
| 3 | 0–2 | 2 | 0, 2 | 0 | — |
| 4 | 1–3 | 3 | 0, 2, 3 | 0 | — |
| 5 | 2–4 | 4 | 0, 2–4 | 3 | **0, 2** |
| 6 | 3–5 | 5 | 0, 2–5 | 3 | 0, 2 |
| 7 | 4–6 | 6 | 0, 2–6 | 3 | 0, 2 |
| 8 | 5–7 | 7 | 0, 2–7 | 6 | 0, 2, **3–5** |
| 9 | 6–8 | 8 | 0, 2–8 | 6 | 0, 2–5 |
| 10 | 7–9 | 9 | 0, 2–9 | 6 | 0, 2–5 |
| 11 | 8–10 | 10 | 0, 2–10 | 9 | 0, 2–5, **6–8** |

## 4. 历史恢复与授权

### 4.1 引用与服务端解析

`restore_history` 接受 `{ items: [{ step: 0 }, { ref: "h_…" }] }`。每项为严格互斥的 `step` 或 `ref`，任何层级均拒绝额外字段，最多 10 项。Step 是当前 Operation 的非负组号。历史句柄使用服务端生成的随机标识，只在本次执行的 Handoff、索引或读回结果中发布，模型不能提交 tenant、Task、Operation、sequence 或提交标志。定义如下。

```ts
type HistoryRef = {
  kind: "evidence" | "history" | "handoff"
  operationId: string             // 前序目标，由服务端解析
  sequenceStart: string           // 十进制 bigint，闭区间
  sequenceEnd: string
}
// Operation 局部的 Map<opaqueRef, HistoryRef>。
// tenantId、taskId、当前 Operation 和 fence 绑定在服务端工具闭包。
```

- **当前 Operation**：只认当前 Step 表。位于最后一次请求中已发出的折叠卡片才可取回，仍显示原文返回 `shown`，未完成、无效或映射失效返回简短状态。后端以同一 Pi Session 的原始 `agent.state.messages` 作只读输入，重新校验前缀指纹和整个组的配对。Pi 工具 API 的 `ReadonlySessionManager` 只提供 context entries，未直接提供构建后的消息数组。
- **前序 Operation**：服务端把句柄解析到表中条目，再按当前 tenant + Task 联结并校验目标 Operation 归属、`operation_sequence < 当前`、`state=completed`、提交边界存在且 `0 < start ≤ end ≤ context_committed_sequence`。范围端点必须是同一目标 Operation 实有且允许读取的行，查询按同一归属过滤，不要求 Task 全局序号在该区间连续。只取授权类型：证据和历史为 `assistant.message` 或具有效配对的 `tool.result`，只用 `tool.call` 验证归属与配对；`handoff` 只读该已提交事件，并重新发放其中合法的读取句柄。失败或未知句柄用通用拒绝状态，避免透露跨 Task 对象是否存在。节点 4 实现机制与服务端注入测试，节点 6 从实际 Handoff 消费路径签发句柄。
- 来源说明：恢复的是 Session 已见内容或 Router 实际保留的文本/图片及来源，包含原 Step 或服务端确定的事件来源。历史输出不重放原 tool call 或参数，诊断 trace 也不能作为恢复源。截断结果只返回可保留片段并标明 `truncated`，超限或被拒绝的上游响应只能返回已存的错误/限制信息，无法恢复的片段明确标注。当前 Router `historyFromProgress()` 保存内容和 `isError`，共享 `progress-adapter.ts` 的终止回调未透传结果 details。节点 4 对 Router 路径从已有可信运行时标志补记已确认的截断，不把存量缺失解释为完整。上游外部原始响应不在恢复保证内。

**跨 Operation 示例（服务端句柄映射，模型仅见句柄）**

| 当前上下文 | 模型调用 | 校验结果 |
|---|---|---|
| Task T 的 Operation C 接收前序 A 的 Handoff。A 的 tool.result 序号 14，已配对且已提交至 18。 | `{ items: [{ ref: "h_a7" }] }` | `h_a7 → {kind:"evidence", operationId:A, sequenceStart:"14", sequenceEnd:"14"}`。返回序号 14 的已保存工具结果及来源。 |
| C 的旧 Handoff 索引收录前序 B，B 的原文范围 23–27，提交边界 30。 | `{ items: [{ ref: "h_b5" }] }` | `h_b5 → {kind:"history", operationId:B, sequenceStart:"23", sequenceEnd:"27"}`。仅返回 B 在范围内的可读项；夹在范围内的其他 Operation 事件被过滤。把同一调用交给另一 Task 或另一执行时因句柄不属于该作用域而拒绝。 |

### 4.2 一次回灌

- 工具将恢复原文作为**自身 toolResult 的内容块**返回。Pi 正常执行、配对并追加该结果（`agent-loop.ts:218-221,773-787`）。恢复工具不调用 inject/append 或修改 Session History，不取消原卡片。旧内容作为引用数据呈现，不重新注入旧角色消息或伪造 toolCallId。
- 当前 Step 按组号去重，前序按归属 Operation 和事件 sequence 去重，覆盖同义句柄、重叠范围、单次多项和同轮并发。查询后原子预留。Pi 应用扩展结果钩子并追加原生 toolResult 后，由 `turn_end` 的最终结果确认交付和推进游标。失败或被替换的结果释放预留。重复请求只回短 `shown`。恢复原文所在的新工具组受保护，旧卡片持续折叠。overflow 可能改变并移除会话中的已交付上下文，旧卡片/Step 映射失效后拒绝再次按该映射恢复，历史去重仍按 Operation 生效。
- 每次最多交付 10 个原文单位（当前 Step 或前序可读事件），恢复内容块的序列化字节预算取 `min(toolResultMaxBytes, 64 KiB)`，优先完整单位。历史范围按 sequence 递增处理有界批次。超限时返回 `cap`，在原句柄保存服务端读取位置，模型可再用同一 `ref` 继续。范围查询的结果按句柄串行确认，并与跨句柄的事件去重同步；无剩余内容后重复调用只返回 `shown`。单个不可完整返回的单位标记为 `oversized` 并推进读取位置，不登记为已交付。折叠前按同一上限检查当前 Step 的整组可回读性。诊断只记 ID、状态与计数。

### 4.3 保留工具与冻结白名单

- `restore_history` 是平台保留工具。仅对已受理且使用该冻结协议版本、具备当前 Operation 状态及合法解析器、仍可按 Task 访问历史的 Router 会话注册。当前 Step 未来可能出现，因此注册不要求首个请求已有卡片。调用时用同一权限上下文再次校验状态：Router `withActive` 下检查 tenant/Task、fence、执行归属、运行与取消状态、lease/deadline，并检查 abort；历史查询在该授权边界内完成。对外无新增授权入口。
- 冻结业务名单仍由 Key 的 MCP 工具定义和受限本地工具能力得出。服务端把受控的内部定义与已授权业务定义并入实际注册表，再使用 `backend.ts:227-242` 的名称合并逻辑。保留显式空 built-in 列表，未授权 bash 时不会创建 bash 或其它本地工具。Schema 从同一工具定义产生，权限及参数校验在 handler 执行；关闭或策略不满足时不注册，执行中状态失效则拒绝。有权读取同 Task 已授权保存的证据，不获得调用原业务工具的能力。
- 启用协议的 Router 快照禁止业务配置或调用方使用保留名称。受理时检查冻结业务名单，组装时再按实际模型可见名称核对 MCP、Sandbox、内置工具以及 ResourceLoader 已加载扩展的定义，在 Pi 依名称合并前拒绝冲突。Router 的严格请求 Schema 继续拒绝额外 `allowed_tools` 参数，业务侧 Allowed Tools 配置也不能把平台名加入授权、注册实现或覆盖参数 Schema。旧快照继续走原能力路径，平台工具不占用其名称。
- `historyFromProgress()` 的业务工具写入仍只承认冻结的 MCP / bash，恢复回灌保留于 Pi Session 和实际模型请求 trace。恢复诊断另走内部 `context.restore`，避免持久化复制原证据或扩大公开业务进度。

## 5. Handoff 生成、有效性与事务

### 5.1 本地构造与有效性

沿用 Spine 的完成结果交接设计。Router 用 §2.4 的报告、剥离协议后的最终业务文本、以及已存在的结构化事件本地构造，无额外 LLM 调用。PROGRESS 只表达模型在执行中的陈述。 [Spine 论文](https://arxiv.org/abs/2610.37224)

`schemaVersion: 1` payload 含 `mode: "replace" | "fallback"`、`conclusion`、`progress`、`evidenceRefs: [{kind, sequence}]`、`openItems`、`constraints`、`readBackRange: {sequenceStart,sequenceEnd} | null`、`limitations`（原因码），可选 `flags` 记裁剪。归属、事件 sequence 和 createdAt 从 DB 行获取，payload 不预测自己的 sequence 或提交水位。

- **replace** 要求末次可信 assistant 是当前 Operation 正常停止的完整最终回复、无未完成调用且剥离后结论非空；结论完整装入 2,000 字符上限；已知的继续处理要求或显式证据依赖要有可用内容和来源，且被替换的已保存业务原文仍有合法回读路径。只有这些确定性检查可用，无法由代码承诺结论的语义完备性。缺少 PROGRESS 或可选提取字段本身不使有效结论失效。
- **fallback** 用于空/纯标签、`stopReason=length` 或无法确认终稿、结论超限、已知缺少必要信息、来源/配对不可安全回读、构造异常等。写有原因的降级记录，连最小记录也无法构造时省略 Handoff。两种情况都保持已成功的 Operation 终态与既有提交；后续对该 Operation 恢复既有已提交轨迹（§6）。
- 只有已落库且能可靠对应结论的事件才进入 `evidenceRefs`。读回范围可包含更多源事件，但不暗示它们验证了结论。`openItems`、`constraints` 只抄明确的结构化状态或原文确指内容，无法确定时用空数组并记录 `limitations`（如 `evidence_not_identified`），不推断未解决事项。已知省略的是替换所需内容时选择 fallback。附属字段设上限和限制说明（PROGRESS 20 条，证据引用 50 条，openItems / constraints 各 10 条、每条至多 240 字符）。不复制完整轨迹或凭据。
- 现有 Router 事件没有结论到工具结果的绑定。节点 5 仅识别终稿中独立的显式 `Evidence:` / `证据：` 行，其内容须精确对应一个可回读且未标记错误或截断的工具结果文本块。未完成项和约束使用同样的独立行（`Open item:` / `未完成事项：`、`Constraint:` / `约束：`），代码块内的文字不提取。这些是对已有业务文字的确定性读取，不修改模型协议。无法定位显式证据或保留显式必要项时降级，未找到显式条目只记限制。

### 5.2 写入顺序与原子性

`finish()` 在 progress 与 sandbox 写入排空后进入 `withActive` 事务，重新判断终态。仅对最终判定 completed 的启用操作，在写完必要的最终 `assistant.message` 后，查同 tenant/Task/Operation 已落库的允许源事件，计算证据与 readBackRange，先写 internal `operation.handoff`，再走 `endOperation()`。例如某一事务的序号实际分配如下。

```text
源事件（含必要的末条 assistant.message） ≤ 40
operation.handoff                           41
operation.completed                         42 → context_committed_sequence = 42
context.committed                           43 → payload.sequence = 42
```

`addEvents()` 在 Task 锁内递增实际序号，表中只是示例；同 Task 其他 Operation 已受理事件可能造成间隔。引用只取已有源行，`source sequence < handoff event sequence ≤ committed sequence`，不引用自身、终态事件或后写的 `context.committed`。readBackRange 的两个端点为本 Operation 的可读源事件。没有可引用的源时范围为空，若有将被隐藏的必要内容则 fallback。

Handoff、终态更新和 `context.committed` 在同一事务原子可见。构造降级和 SQL 写入失败分别处理，SQL 失败回滚整个完成事务，走现有 fence/lease/cleanup 处理，不能宣称会自动重新执行 `finish()`。failed、canceled、timeout、关闭未确认不提交 Handoff 或 Context。重启后只消费已提交事件。参见 `router-runtime.ts:889-916,1092-1103,1201-1257,1278-1323`。

`withActive()` 核对实际占用者和 fence，既有完成逻辑仍决定业务终态。若租约已过期但占用尚未被接管，仍沿用该终态逻辑，并跳过 Handoff。来源查询只检查 Task 锁内已分配的序号，先验证工具调用与结果的一对一配对，再按恢复工具的内容和大小规则核验可读性。数据库读写异常都按事务失败处理。

报告沿既有通道补充工具历史配对状态、PROGRESS 裁剪标志和终稿是否命中已知凭据，只传状态与原有有界字段。配对无法确认、明确还有工具工作待完成或终稿命中已知凭据时降级；命中已知凭据的终稿不写入 Handoff。

## 6. 跨 Operation 继承与累积

- 已启用协议的 Operation 由 `contextFor()` 按前序 Operation（`operation_sequence < 当前`）和事件序号组织 transcript，保持所有原 `user.message` 和既有失败/取消提示。读取 `operation.handoff` 沿用 tenant/Task、completed 和 `e.sequence <= context_committed_sequence` 约束；按 §5 验证 schema、mode、结论和读回边界，且本次运行具备其合法恢复路径时才允许替换该 Operation 的 assistant/tool 轨迹。未启用协议的旧快照继续使用既有重建路径。
- 有效 Handoff 在该 Operation 输入后呈现为带 `[context-manager]` 标记的历史数据消息，并签发可读句柄。无 Handoff、fallback、格式或版本不支持、Session 装配时恢复不可用的情况回退此 Operation 的已提交 transcript。按配对组保留必要原文，失败或取消的未提交输出继续隔离。无法按原角色安全重建的配对保留可读历史数据及限制说明，避免生成孤立调用或结果。若 Session 已确认恢复可用，首包却缺少该 Schema，则按冻结快照不一致结束执行。当前输入通过 prompt 单独传入一次。
- 以 Operation 序号保持顺序。最近最多 3 个有效 Handoff 保留完整投影，其余在各自历史位置呈现为总计最多 32 项的索引。每项包含最多 160 字符的结论摘录和受控的 Handoff/历史句柄。预算需要时从最旧的完整投影开始换成索引项。摘录无法保留明确的约束或未完成事项时，回退到对应已提交轨迹并计入预算。索引超过 32 项时直接按上限失败，诊断记录实际项数，估算为空。已按规则裁剪且仍超过 Token 预算也明确失败。前序用户原文、索引项和必要的降级轨迹参与同一预算。

## 7. 预算与 Pi overflow

- **初始 Context**：`contextFor()` 提供有来源校验的历史投影计划。实际启用工具由 Pi Session 装配决定，因此 Session 装配后、提交 prompt 前，Executor 用回传的有效 Prompt、模型元数据和工具 Schema 选定历史投影及句柄。首包进入 provider 和写入 LLM Trace 前，对实际模型可见请求再做一次校验。预算诊断进入 `contextReport`。复用 Pi 消息估算和 `workingContextBudget`，阈值为 `max(0, min(contextWindow, policyMax) - outputReserve - runtimeOverheadEstimate - safetyMargin)`。估算整份 transcript（含图片、工具参数和句柄）、当前输入各一次；固定开销包括有效 System Prompt、实际工具 Schema 和消息包装。输出预留使用解析出的模型/请求上限；缺模型元数据时采用现有 policy 和保守输出预留并记录限制。此检查按估算口径执行，Usage 仍来自 provider。
- **失败处理**：先采用有效 Handoff 替换既有轨迹，再按 §6 裁剪旧 Handoff。仍不满足预算或超出索引硬上限时，将 `CONTEXT_BUDGET_EXCEEDED` 作为失败 outcome 交给 `finish()` 的 `knownErrors`，按现有 failure 语义落库。这个值进入已有 `operation.failed.error.code` 字符串字段，保持受理接口的 HTTP 错误契约。此时不发送首个 LLM 请求、不提交 Context，保留当前或前序用户输入。
- **执行中**：初始检查不覆盖其后连续工具调用、单个大结果、恢复回灌和模型不遵循 STALE 的增长。Folding 有标记且边界满足时缓解增长，无法获得合法标记时保留原文或已有合法卡片，沿用现有工具结果限额和 Pi `overflow-only` 紧急处理。可用性、峰值 Context 大小和溢出恢复成功率没有硬保证；既有 overflow 恢复可能有额外摘要调用，Folding 与 Handoff 本身不请求摘要。保留 provider 原有失败路径，不接入阈值压缩或新的 Compaction 框架。
- **映射失效**：overflow 可移除末次 assistant、重建 `agent.state.messages`。每次 hook 校验已跟踪前缀的身份、顺序和内容指纹，检测替换或缩短即停止本 Operation 的 Folding 和 Step 恢复，返回 Pi 输入视图。跨 Operation 的 committed 引用仍按 §4 校验。节点 7 订阅 Pi 的原生 overflow 事件并记录与映射失效的关联，具体覆盖见 §8。

## 8. 持久化与兼容

- `0038_context_management.sql` 扩展隔离库核实的 `router_task_events_event_type_check`，加入 `operation.handoff`、`context.fold`、`context.restore`，保留 `sandbox.execution` 和既有事件约束。公开类型 CHECK 与 public events 视图维持原边界。三个新类型要求内部可见性及 Operation 归属，Handoff 另有每 Operation 唯一索引。无表或列新增，既有 `context_snapshot` 字段继续不使用。
- 节点 3–4 报告与句柄只在本次执行内存中流转。节点 5 写 Handoff。节点 7 在原受 fence 保护的完成事务中，完成 Handoff、终态和 Context 提交写入后，用 savepoint 追加至多两个内部诊断事件。可恢复的诊断 SQL 错误仅回滚 savepoint。事务或连接整体失败仍按原完成机制处理。内部诊断事件无恢复权限，也不读取为任务上下文。
- `0039_router_context_inheritance.sql` 在相同 History 流中加入每个 Operation 至多一条内部 `context.inheritance`。初始投影选定或被预算拒绝后，在首个请求之前通过占用与 fence 校验写入。独立的诊断事务失败时业务继续。管理员首屏通过 `context.inheritance` 读取，历史报告仍可从 `context.fold` 读取。事件只存有界决策条目及引用元数据。
- 既有冻结快照、无 Handoff 的 Operation 和公开 API 响应结构保持兼容。Usage 继续使用 `orchestration_llm_calls` provider trace；估算另记，Prefix Cache 仅按 `cacheRead`、`cacheWrite` 及报告标志观测。
- 节点 8 发现 OpenAI 兼容流被取消或超时时可能没有 Usage frame。适配器对占位计数标记 `usage.reported=false`，Trace 保留该事实。运行账本排除这些占位，兼容轨迹视图的未知 Token 返回 null，显式零按原口径统计。

### 8.1 节点 7 的诊断结构

- **`context.fold`** 每次受支持协议的完成事务最多一条，包含 `schemaVersion: 1`、协议版本、终态、清理确认和覆盖范围。调用样本记录 `callIndex`、0-based Step、boundary、STALE 接受/拒绝统计、受保护编号、实际新增及累计折叠、前后消息数和 Pi 估算、转换后的模型消息规模、降级与映射失效。通过 hook 返回数组、Pi 转换输出和 stream 输入的对象身份确认同一次请求，并检查卡片仍在且原工具组已移除。无法确认关联时计入 `unmatchedCalls`。用于 Handoff 的报告正文、工具结果和 Prompt 不写入诊断。
- **`context.restore`** 在恢复工具被调用或 Pi 返回恢复工具错误时最多一条，包含同一版本字段、汇总计数及调用样本。样本记录当前 Step / 前序历史请求项数、读尝试次数、准备单位数及字节、去重与拒绝原因、原生结果字节和交付状态。只有 Pi `turn_end` 中的结果经既有 hash 确认后才累计已交付单位并记录来源。来源限当前 Step 或已确认事件的 Operation 和 sequence。用原生 assistant 响应对象关联 `callIndex`，工具顺序为 0-based `toolIndex`，无法确认时为 null。句柄、参数、原文和凭据不进入诊断。
- **初始预算与继承** 在 `context.fold` 中记录实际执行的投影估算、裁剪前后上限与 Token、首包复核、失败阶段和是否到达 provider stream 边界。继承记录用前序 Operation 序号和已存 Handoff 序号关联 full/index/original 及回退原因。全原文基线仅在执行本就读取完整轨迹时可用，投影替换了原文时记 null，避免额外加载。Handoff 的模式、降级、来源范围和提交状态直接读取既有事件。
- **Pi overflow** 仅订阅标为 `overflow` 的 `compaction_start/end`。一次 start 开一个样本，end 更新成功、失败或中止；Pi 重试耗尽时发送无 start 的 end，有明确关联时附到同一次尝试。样本关联触发、摘要与重试的调用序号，以及首次看到的 Folding 映射失效。Pi 在未取得 compaction preparation 或启动前退出时不会发送这对事件，此时没有可确认的压缩尝试。普通 Folding 不产生 Pi compaction 计数。
- **上限与读取** 每个事件至多 64 KiB。Folding 保留最近 64 个已关联请求、20 个 overflow 样本和每请求最近 20 个保护/标记细节；恢复保留 32 次调用样本和 20 个汇总来源；继承保留最近 64 个 Operation。省略、缺失、未确认和异常退出可从计数、覆盖状态或无记录状态识别。现有受审计的管理员 `GET /api/admin/v1/aaas/keys/{keyId}/router/operations/{operationId}/trajectory` 在首个分页响应附 `context`，并用 `call_index` 和现有模型条目关联。缓存字段缺可靠报告时为 null，既有 Usage 聚合与原始 Trace 照常使用。

## 9. 后续验证重点

| 节点 | 证据 |
|---|---|
| 3–4 | 实际请求 hook、工具 Schema/执行一致性、原子配对、报告在关闭前提取、异常清理、协议标记的公开边界、恢复幂等与越权拒绝。 |
| 5–6 | Handoff 降级回退及序号/事务、迁移对 sandbox 事件的兼容、多 Operation 累积、预算边缘与实际首个请求不被发出。 |
| 7 | 用 `context.fold` / `context.restore` 关联 Operation 及调用序号、消息数及 token 估算、boundary、Step 到事件的可核实映射和原因。缺映射时记未知；验证 overflow 事件桥接与 Usage 对账。 |
| 8 | 真实 Qwen 原生 Tool Calling 下的协议遵循、日志/告警 Folding、恢复与交接质量、Context 峰值、溢出及实测 token/cache 效果。 |

节点 8 的两轮样本确认历史替换和原文恢复真实可用。合法 STALE 的产生随任务和执行轨迹变化，即使达到 boundary 仍可能无 Folding。模型终稿触及输出上限会让 Handoff 回到原轨迹。样本内的个别请求估算缩减已观测，整 Task 总 Token 仍高于对应基线。Prefix Cache 采用逐次实报值，真实模型上下文 overflow 未触发。 [实测与复核](./evidence/results.md)
