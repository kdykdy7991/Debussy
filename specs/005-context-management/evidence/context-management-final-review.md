# Agent 上下文管理 V1.3 最终验收

2026-11-23（北京时间）。使用隔离 Router、临时 PostgreSQL、Pi SDK 与本机 Qwen/vLLM 0.27.1。工具仅查询合成只读 MCP。请求和 Usage 取自实际转发到 vLLM 的 HTTP/SSE，按 response ID 对齐 PostgreSQL Trace 与管理员账本。完整消息结构见[脱敏出站证据](./context-management-v13-wire.json)。

## 当前实现与核查结果

| 部位 | 实际行为 |
| --- | --- |
| Step | FoldingState 从当前输入锚点后读取原生 assistant toolCall，按本 Operation 从 0 编号。同一个 assistant 的所有并行工具共用一个编号。配对检查紧随其后的 toolResult 的 ID、名称和数量。无普通文本或标记也编号，纯文本终稿不计 Step。LLM Call 在 Trace 中独立编号。 |
| 未折叠历史 | 保留 assistant 和全部原生配对结果。整组完成后，模型请求视图给第一个 toolResult 前置独立的 [step N] 文本块。其他结果保持在组内并使用自己的调用 ID。标签不写回 Pi Session 或 Router History。 |
| 窗口和边界 | 当前 Step n 只可引用模型已见、已完成、可恢复且未受保护的前三个旧 Step。稳定边界是 max(0, 3×floor((t−3)/3))，t 为连续完整组数。已接受的 Step 还需小于该边界才能折叠。编号、窗口和保护规则均沿用原实现。 |
| 卡片 | 越界又被合法标记的连续工具组由一个标为历史数据的 user 消息替换。卡片含 Step 范围、恢复编号、各 Step 有界的 PROGRESS 与工具名，缺进展时写 no PROGRESS。assistant/toolResult 原子替换，保留原先缓存的卡片文字和位置。 |
| 当前回读 | restore_history 的 items 含 step 整数时，只读 Pi 实际保留的折叠组。原生 toolResult 带历史来源与原文，不重新执行旧工具，不替换原卡片。恢复工具组受保护，仍可见的原文只回 shown。 |
| 跨 Operation | contextFor 只读取本 Task 的已提交 Operation。可靠 replace 在旧用户输入后插入有来源序号的 Handoff，带本次执行签发的随机 ref。无有效交接时重建已提交原轨迹。前序组不进入当前 Step 编号。恢复时重新校验租户、Task、顺序、已提交范围及执行权，由原生 toolResult 回灌。 |

[标签、分组与卡片](../../../runtimes/pi/packages/server/src/orchestration/context-folding/folding-state.ts) · [恢复入口](../../../runtimes/pi/packages/server/src/orchestration/context-folding/restore-history.ts) · [Handoff 投影](../../../runtimes/pi/packages/server/src/orchestration/router-task-context.ts)

### 有效协议与出站角色

Pi Adapter 将现有平台基础提示词与独立的上下文协议块组合成同一个字符串，同时给 ResourceLoader 和最终提交 Prompt。OpenAI Completions 转换按模型兼容配置选择 system 或 developer，当前实际 Qwen 请求使用 system。原生工具由独立 HTTP tools 字段提供。

| 约定 | V1 | V1.2 两行实验和 V1.3 候选 |
| --- | --- | --- |
| Step | 从 0 编号，首个 toolResult 带标签 | 相同 |
| 控制行 | 工具回复的普通文本开头可选 PROGRESS 和 STALE | 每个工具回复建议先明确写两行，其后继续原生调用。进展写已确认信息或当前目标 |
| STALE | 可写 none。前三步内只选已读且不再需完整原文的结果 | 无候选或仍需原文时明确写 none，可以安全判定时及时标记 |
| 通道和恢复 | 普通终稿无控制行。卡片和恢复数据只作历史资料，历史工具可用时才用 Step 引用 | 额外要求控制行放在普通文本，MCP 参数、Bash 和 thinking 遵循各自原有用途。恢复 Schema 沿用 |
| 缺标记 | 工具与编号正常，保护未标记原文 | 同一解析器容错 |

V1.3 固化 V1.2 两行正文，仅替换版本标识为 refold-pi/v2。V1 和候选的完整平台块保存在出站证据中。 [V1.2 原文](./refold-protocol-ab.md#实际协议全文) · [固定模板](../../../runtimes/pi/packages/server/src/orchestration/context-folding/fold-protocol.ts) · [Prompt 注入](../../../runtimes/pi/packages/server/src/runtime/pi-runtime-adapter.ts)

## 最小变更

真实 V1 请求确认既有标签和卡片表达已满足原子组需求。实际缺口是 Key 原受理逻辑固定冻结 V1，无法关闭 Folding 并独立使用 Handoff。沿用既有能力编辑和审核，增加可选 context_protocol_version，受理时冻结并参与原有 hash。短任务选 handoff-only/v1 时省去 ReFold Prompt、Step 标签和折叠，仍验证工具组完整性、保留 Handoff、前序恢复和预算。终稿控制样式的文字按业务原样处理。

| 变更位置 | 内容 |
| --- | --- |
| fold-protocol.ts、router-capability-contracts.ts、router-capability.ts | 固定候选及可选 Key 设置 |
| pi-runtime-adapter.ts、router-operation-execution.ts、folding-state.ts、router-runtime.ts、context-handoff.ts | 按冻结值装配提示词与投影，Handoff 根据相同版本的可信执行报告构造 |
| Web 的 aaas-keys-api.ts、router-key-drawers.tsx、router-key-form.ts、router-context-diagnostics.tsx | 现有 Key 表单的上下文选择，管理员诊断区分关闭与未触发，并识别 V2 窗口 |
| context-folding.test.ts、router-runtime.test.ts、context-qwen.fixture.ts、vitest.config.ts、aaas-keys.test.tsx | V1/V2 边界向量、仅 Handoff、旧配置兼容和真实 Qwen 出站取证 |
| 005 的 spec.md、plan.md 与 Router contracts.md | 同步冻结和运行约定 |

新候选 Operation 受理后、执行前将 Key 改为仅 Handoff，实际发出的系统协议与采样仍取冻结配置。新受理按当前 Key 设置执行。已有卡片渲染、解析器、Handoff 算法、恢复授权、数据库结构与公共 Router API 沿用现有实现。

## 出站实证 · 单 Operation Folding

原 V1 的 Operation e98a52d6-2c27-4775-96b2-8d29f97f9fe2 在 #2 发送角色顺序 system → user → assistant lookup → tool。tool 消息首行是 `[step 0]`，调用与结果 ID 配对。合成滚动任务本次没有实际折叠，审计回执仍正确交付。原 V1 的完整平台协议在 JSON 的 existingV1.request2 中。

V2 长任务 Operation `87d30403-ad86-4aed-8a66-6c7e569ed928`，Task `8f2f96fa-eb25-43fc-b197-cf4289fee9fc`。下面按原始角色顺序压缩列举消息。A0/T0 是同一实际工具调用及结果，T0 前置标签 [step 0]。C0–2 与 C3–5 是角色为 user 的折叠卡片，U 是本 Operation 原始用户输入。S 是实际 system，平台协议为 `refold-pi/v2`。JSON 保留逐消息哈希、角色、脱敏工具参数和配对 ID。

| 请求 | 实际角色及工具组顺序 | 稳定边界 | 消息估算前→后 | Provider 输入／缓存读取 |
| --- | --- | --- | --- | --- |
| #6 | S → U → A0 T0 → A1 T1 → A2 T2 → A3 T3 → A4 T4 | 0 | 2,932→2,942 | 6,158 / 3200 |
| #7 | S → U → C0–2 → A3 T3 → A4 T4 → A5 T5 | 3 | 3,458→1,739 | 4,288 / 0 |
| #8 | S → U → C0–2 → A3 T3 → A4 T4 → A5 T5 → A6 T6 | 3 | 3,986→2,269 | 5,197 / 1600 |
| #10 | S → U → C0–2 → C3–5 → A6 T6 → A7 T7 → A8 T8 | 6 | 5,058→1,827 | 4,447 / 0 |
| #11 | S → U → C0–2 → C3–5 → A6 T6 → A7 T7 → A8 T8 → A9 T9 | 6 | 5,608→2,379 | 5,401 / 1600 |
| #12 | S → U → C0–2 → C3–5 → A6 T6 → A7 T7 → A8 T8 → A9 T9 → A10 T10 | 6 | 6,312→3,085 | 6,513 / 3200 |

**真实卡片与恢复摘录**

```text
[context-manager] folded steps 0-2 (historical tool data). Step references: 0, 1, 2. step 0: 开始核查第 1 页 node8:roll-cedar，尚无过期资料。 (tools: lookup) · step 1: 核查第 2 页 node8:roll-amber；第 1 页 TRAIL-739K 已过期。 (tools: lookup) · step 2: 核查第 3 页 node8:roll-basil；第 2 页 TR-202 已过期。 (tools: lookup)
[context-manager] folded steps 3-5 (historical tool data). Step references: 3, 4, 5. step 3: 核查第 4 页 node8:roll-shore；第 3 页 TR-203 已过期。 (tools: lookup) · step 4: 核查第 5 页 node8:roll-pearl；第 4 页 TR-204 已过期。 (tools: lookup) · step 5: 核查第 6 页 node8:roll-jade；第 5 页 TR-205 已过期。 (tools: lookup)
assistant #11 restore_history {"items":[{"step":0}]}
tool #12（相同脱敏 call id d022379b2318）
[step 10]
1. restored
Historical Step 0 (content preserved by this Pi session; external completeness unknown).


```

#7 新折叠 0–2，#10 新折叠 3–5，#8 不推进边界。#7 的全部 9 条 HTTP 消息哈希在 #8 仍为相同前缀，#11 的全部 12 条消息在 #12 仍为相同前缀。两次请求共享同一个 system 和工具 Schema 哈希。#11 自主调用恢复，#12 回灌确认 2339 字节，旧卡片仍在原索引。终稿给出原始 R6K-109X 和观察累计 30 分钟的条件。管理员诊断事件 context.fold #61、context.restore #62。

该 Operation 共 12 次 HTTP 调用，SSE 实报输入 55,030、输出 2,136、总量 57,166，其中缓存读取 16,000（已包含在输入）。实际折叠当轮改变较早前缀，边界之间保留卡片及旧消息前缀。表中 vLLM 按请求报告的缓存读取可对账。共享服务未清缓存或独立压测，缓存写入缺少 Pi 所识别字段，未证明命中率总体提升。

## 出站实证 · 四轮 Handoff

两个独立的四轮 Task 使用完全一致的模型、采样、业务输入、工具 Schema 和 handoff-only/v1 模式。此次模型温度 0.25、top-p 0.9、top-k 20，两个 Task 的输出上限均 4,096。原轨迹对照只在隔离夹具内将前序已提交的 Handoff 模式标为 fallback，以走既有原文重建，业务 History 保留。同一合成任务的两次执行可比，模型终稿、工具决策与调用数量仍有差异。

| Operation | 首包输入 Handoff / 原轨迹 | 首包前序工具结果 Handoff / 原轨迹 | 继承 Handoff / 回退 | 累计输入／输出／合计 Handoff | 累计输入／输出／合计 原轨迹 |
| --- | --- | --- | --- | --- | --- |
| 1 | 1,056 / 1,056 | 0 / 0 | 0 / 0 | 2,478 / 1,238 / 3,716 | 2,492 / 1,441 / 3,933 |
| 2 | 1,230 / 1,453 | 0 / 2 | 1 / 0 | 2,682 / 207 / 2,889 | 3,080 / 164 / 3,244 |
| 3 | 1,420 / 1,687 | 0 / 3 | 2 / 0 | 3,329 / 536 / 3,865 | 3,585 / 252 / 3,837 |
| 4 | 1,699 / 1,979 | 1 / 4 | 2 / 1 | 3,985 / 390 / 4,375 | 1,979 / 1,158 / 3,137 |

Handoff 首包输入合计 5,405，原轨迹 6,175，少 770（12.5%）。含后续调用时，两个 Task 总量分别 14,845 与 14,151，Handoff 多 694（4.9%）。第 4 轮恢复增加一次 LLM 请求，该请求使用 2,286 输入 Token，其中包含当前请求和恢复内容。两条四轮 Task 的 vLLM 缓存读取均实报为零。

Handoff Task `779c73ae-29d2-4c25-8cf9-42dd09f7285a` 的第四个 Operation `c047ef62-976d-4bb1-bb12-9a695dad8894`。首包保持 S → U1 → H1 → U2 → H2 → U3 → A3 T3 → 第三轮 assistant 终稿 → U4，H1/H2 只含此前交接，T3 是回退保留的 AL-V13 原工具结果。原始 NET-417 工具结果首包未出现。Qwen 在 #1 用 H1 的历史 ref，自主调用 restore_history 并在 #2 得到原始 NET-417 及来源。context.restore #54 确认 3 个事件，1,231 字节。实际 payload 中的随机 ref 在证据中统一替换为可关联的哈希别名。

两臂均验证了用户历史顺序与当前输入只出现一次。第一、二轮分别给出 NET-417 和 UPS 未切换。第三轮的合成 Evidence 哨兵不可校验，构造 fallback 并在第四轮保留原轨迹。第四轮两臂均报告 CRC 12→3918、AL-V13 和仅继续观察。每轮业务原始事件的 sequence、类型、payload 摘要在后续检索之后保持相同。

截断独立样本 `1ee185e6-4075-4a8e-95f0-d4b70e3b9657` 已访问两项工具。最后一条模型请求消耗 2,048 输出 Token 后 stop=length，终稿为空；Router 维持 completed，Handoff 同事务写入 fallback 并注明 final_response_incomplete。这与 V1.2 的原样本一致。低预算样本 `a72ce96f-6384-4892-9920-65d05e4019c8` 返回 CONTEXT_BUDGET_EXCEEDED，零 vLLM 请求。取消、失败、围栏与跨 Task 拒绝沿用现有集成回归。

## 四项目标验收

| 目标 | 状态 | 证据与边界 |
| --- | --- | --- |
| 渐进式局部压缩 | 已实测 | V2 按两个边界折叠六步，不等待 overflow。四轮 Handoff 减少首包旧工具轨迹。缺标记的真实 V2 重跑依旧成功，11 个 Step 均缺 PROGRESS/STALE、零折叠，回读只返回 shown，仍给出原始回执和关闭条件。 |
| 保护 Prefix Cache | 结构已验证，整体收益未独立证明 | 同一边界内旧消息哈希前缀不变，回读追加、卡片原位。实报缓存读取可追溯。边界推进会更新旧位置，不能据此推导整体命中率变化。 |
| 保留原文、按需回读 | 已实测 | Qwen 自主恢复当前 Step 0，也用已提交前序 Handoff 的 ref 恢复 NET-417。原始 Router 历史签名稳定。已保存内容的外部完整性依原截断和来源信息，不承诺超出工具或 Runner 实际留存范围。 |
| 安全、适度压缩 | 已验证交付条件 | 正常、工具无普通文本、空标记、越窗、受保护与并行组采用既有规则。无效 Handoff 回退，终稿截断提交的是 fallback，预算失败零发包。固定样本首包更小、整任务成本可能增加。 |

无阻断工程交付的缺陷。缺标记时间和比例取决于模型行为，原语义继续安全运行。没有引入提醒、强制重试或额外推理调用。两类实验和能力验收均在隔离环境完成，本轮未变更运行中的部署。

## 最终运行方式与回归

- 管理员工作台在 **API Key → 配置 → 运行策略 → 上下文管理** 选择。省略时继续默认 refold-pi/v1。工具历史较长的 Key 可按需明确选 refold-pi/v2。短 Operation 为主的 Key 可选 handoff-only/v1；下一轮请求依然可继承 Handoff、回读前序证据并复核初始预算。选项只影响新受理的 Operation。
- 已受理或已完成的版本保持原 hash、原协议和权限。缺失历史版本字段的快照继续走原轨迹。两行模式漏行时只影响折叠机会，未匹配的消息仍按工具协议执行和持久化。
- 真实验收使用同一 Router 集成夹具，操作系统无设备写工具。管理员 Trajectory 的 Context、恢复确认、预算及账本与受限 Trace/SSE 同步核对，未在现网 LAN 实例部署界面版本。
- Server 定点回归 156 通过、7 跳过、1 失败。唯一失败是旧 Usage 基线中的 accurateLlmCallCount 预期 null、实际 2，保持原统计。Web 既有管理员配置、Context 诊断与 Usage 回归 40 通过。完整 Server 类型检查仍报告已有错误，本轮变更路径无新增诊断。
- 真实测试可从 runtimes/pi/packages/server 重放。设 PI_REFOLD_V13_EVIDENCE 为临时 JSON，PI_SANDBOX_TEST_MODEL_URL 指向 http://127.0.0.1:8000/v1，执行下列唯一 opt-in 用例。PI_REFOLD_V13_CASE 可指定 fold 或 handoff。真实协议行为随采样变化。精确边界由 V1/V2 的 0–11 向量保证，真实长任务同时留存有折叠与零折叠案例。

```bash
PI_REFOLD_V13_EVIDENCE=/tmp/refold-v13.json \
PI_SANDBOX_TEST_MODEL_URL=http://127.0.0.1:8000/v1 \
node ../../node_modules/vitest/dist/cli.js --run \
  -t 'V1.3 real Qwen context review' test/orchestration/router-runtime.test.ts
```
