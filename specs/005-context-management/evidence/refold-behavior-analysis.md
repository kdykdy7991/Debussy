# ReFold V1 真实 Qwen 协议行为专项分析

核查日期为 2026-11-23（北京时间）。本轮读取节点 8 归档、LAN 开发实例保存的合成任务 Trace、内部事件和管理员 Trajectory。补测使用同一台本地 vLLM，回放只产生模型响应。未执行模型返回的工具，也未修改平台 Prompt、Folding、Handoff 或恢复实现。

## 结论

- **本批次最常见的直接阻塞是没有可用的 STALE 标记。** `source_paired` 管理组的 25 个已完成原子 Step 中，23 步没有 STALE 行，1 步合法接受 Step 0，1 步的 3 个引用项全部越窗。唯一合法标记后来实际折叠。该批次没有证据表明 Folding 在收到合规且达到边界的标记后漏执行。
- **普通文本有两种实测形态，STALE 还有独立的选择问题。** 16 步在 Pi Trace 摘要中有已配对的工具调用、无非空普通文本。用同一份 LAN Context 直连 vLLM 重放，观察到 SSE 有时只含 reasoning 和工具调用，有时还包含普通文本。Pi 对四个可对账的重放都保留了相应内容。旧归档中 9 步有有效 PROGRESS，其中 7 步仍缺 STALE。历史滚动复测的 11 步全部有 PROGRESS、全部缺 STALE。LAN 的另一个用例则连续 9 步明确写了 `STALE: none`。
- **LAN 样本可排除协议整体未注入。** 复核所选 26 个 Pi 请求的有效 System Prompt 与工具定义，在各 Operation 内和不同结果的 Bash 样本间均相同。用同样的已保存 Context 在当前 Pi 适配器重发至 vLLM 时，实际 HTTP 请求也携带完整协议及原生工具 Schema。节点 8 的归档没有逐请求保存 System Prompt 原文或指纹，注入结论的证据强度见下文。
- **用例语义、执行轨迹和采样都需要单独控制。** 两次历史滚动走了相同的十页并正停，一次折叠六步，另一次零折叠。两次都未在 HTTP body 指定采样字段。出站形状接近，但完整 Prompt 与 Schema 字节不可逐次复核，运行所用 Pi 构建方式也有区别。随机性或模型对旧页是否仍有用的判断可以解释差异，现有证据不足以确定各自贡献。

数据来源为节点 8 的 [原始证据](./runs.json)、[实测结果](./results.md)、[环境记录](./environment.md)、[场景定义](./scenarios.md)，以及 LAN 合成任务的管理员 API、受限 PostgreSQL Trace 和本轮 wire 形态补测。

## 1. 口径和证据覆盖

**一个 Step 是一条 assistant 工具回复及全部有匹配 `toolCallId` 的结果。** 同组多个工具调用只计一步，普通终稿单独计 LLM Call。Step 0-based，调用序号 1-based。归档用下一条请求中全部结果完成配对的 `completedStep` 标志。LAN 重新按 Trace 配对，再与 `requests.viewSamples[].stale` 对账。继承的工具轨迹和引用仍归前序 Operation。下表 boundary 指**生成该 Step 回复前所见请求的边界**。实际生效的调用另列。 `W(n)=[max(0,n-3),n-1]`，Step 0 的窗口为空。接受后还需满足 `step < b(t)`，其中 `b(t)=max(0,3×floor((t−3)/3))`，`t` 是连续完整原子 Step 数量。 [解析器](../../../runtimes/pi/packages/server/src/orchestration/context-folding/fold-protocol.ts) · [Step 与边界](../../../runtimes/pi/packages/server/src/orchestration/context-folding/folding-state.ts)

| 数据集 | Step 与诊断覆盖 | 原始内容覆盖 |
|---|---|---|
| 节点 8 `source_paired` 管理组 | 5 个 Operation。25/25 可按 Operation、Step、生成调用和 STALE 诊断关联。五个报告均为 `observed`，检查到的未关联/省略均为 0 | 0/25 有逐次 assistant 原文、thinking 原文或工具参数全文可供重放。留存 Pi 解析分类、工具名、合法/保护编号、拒绝计数、请求视图和 Usage 摘要 |
| 节点 8 两次滚动压力 | 每次 11 步，分支分别为 `first_rolling` 和 `source_rolling`。每组 11/11 可关联 | 同样只有派生摘要与内部事件。没有历史入站 SSE 内容流或完整 System Prompt |
| 当前 LAN V1.1 四个 Operation | 16 个有请求/回复的调用，总计 12 个已完成 Step。12/12 可对齐保存的诊断 | 16/16 可受限读取 Pi 请求/回复。原始 HTTP body（含采样字段）与历史 vLLM SSE 未留存于该 Trace |
| LAN 更新前的补充零折叠用例 | 10 个调用，9 步。可在发送请求中查原始结果是否仍可见 | 10/10 Pi Trace 存在，无逐次 `context.fold` 事件。不能补算并冒充当时已记录的估算 |
| 本轮 wire 形态补测 | 仅请求与回复样本，无 Operation / Step 成功数计入 | Pi 现行转换将合成 Trace 的 Context 发送给同一本地 vLLM。采集请求元数据及 SSE 分类，不保留文本正文 |

节点 8 集成夹具的临时数据库已经清理。三个典型归档 Operation 不存在于 LAN 开发库。归档的 `completedStep`、`assistantHasText` 和 `validProgress` 来自当时读出的 Pi Trace，`adminContext` 来自当时管理员查询。 `assistantHasText=false` 仅说明没有非空 `text` 块，无法区分无 thinking 与含 thinking，也无法复核 vLLM 到 Pi 中间的文本。 [归档采集位置](../../../runtimes/pi/packages/server/test/orchestration/router-runtime.test.ts#L2651) · [摘要函数](../../../runtimes/pi/packages/server/test/orchestration/context-qwen.fixture.ts#L99)

## 2. 节点 8 原始 25 Step

以下短码指向完整 Operation ID。A 为自然故障调查，B 是同一故障 Task 的三个连续 Operation，C 为按页审计。

| 标记 | Operation |
|---|---|
| A | `56f57b20-c880-406c-854d-77d8a68775e3` |
| B1 | `dbd79804-ed54-413c-8b03-70e8547dc67f` |
| B2 | `1f8a172c-e874-40d3-811d-2e81cba3bdb7` |
| B3 | `f1173590-2f31-4702-8203-70a079d5ec02` |
| C | `23930cb8-6cd4-4a44-8e81-fb412fc5e915` |

“可用候选”是归档视图中窗口内扣除已折叠及报告列出的保护编号后的候选，不能据此认定输出对后续任务已经无用。“自身折叠”指本行 Step 自己在后续何时被移除，和该行所标记的目标不同。所有 25 步的 thinking、控制行原文及被拒的原始数字均未归档。

| 案例 | Step | 源调用 | Pi 回复摘要 | PROGRESS | STALE 判定 | 窗口／可用候选 | boundary | 自身折叠 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | 0 | #1 | 有 text · 8 lookup | 有效 | 缺行 | 空／∅ | 0 | 未折叠 |
| A | 1 | #2 | 有 text · 3 lookup | 有效 | 缺行 | 0／0 | 0 | 未折叠 |
| A | 2 | #3 | 有 text · 4 lookup | 有效 | 缺行 | 0–1／0,1 | 0 | 未折叠 |
| A | 3 | #4 | 有 text · 4 lookup | 有效 | 缺行 | 0–2／0,1,2 | 0 | 未折叠 |
| A | 4 | #5 | 有 text · restore | 有效 | 缺行 | 1–3／1,2,3 | 0 | 未折叠 |
| A | 5 | #6 | 有 text · 4 lookup | 有效 | 缺行 | 2–4／2,3 | 0 | 未折叠 |
| A | 6 | #7 | 有 text · 5 lookup | 有效 | 缺行 | 3–5／3,5 | 3 | 未折叠 |
| B1 | 0 | #1 | 无 text · 4 lookup | 缺 | 缺行 | 空／∅ | 0 | 未折叠 |
| B1 | 1 | #2 | 无 text · 4 lookup | 缺 | 缺行 | 0／0 | 0 | 未折叠 |
| B1 | 2 | #3 | 无 text · 4 lookup | 缺 | 缺行 | 0–1／0,1 | 0 | 未折叠 |
| B1 | 3 | #4 | 无 text · 4 lookup | 缺 | 缺行 | 0–2／0,1,2 | 0 | 未折叠 |
| B2 | 0 | #1 | 无 text · 2 lookup | 缺 | 缺行 | 空／∅ | 0 | 未折叠 |
| B3 | 0 | #1 | 无 text · 1 lookup + restore | 缺 | 缺行 | 空／∅ | 0 | 未折叠 |
| B3 | 1 | #2 | 无 text · restore | 缺 | 缺行 | 0／∅ | 0 | 未折叠 |
| C | 0 | #1 | 无 text · 1 lookup | 缺 | 缺行 | 空／∅ | 0 | #7 |
| C | 1 | #2 | 有 text · 1 lookup | 有效 | 接受 0 | 0／0 | 0 | 未折叠 |
| C | 2 | #3 | 无 text · 1 lookup | 缺 | 缺行 | 0–1／0,1 | 0 | 未折叠 |
| C | 3 | #4 | 无 text · 1 lookup | 缺 | 缺行 | 0–2／0,1,2 | 0 | 未折叠 |
| C | 4 | #5 | 无 text · 1 lookup | 缺 | 缺行 | 1–3／1,2,3 | 0 | 未折叠 |
| C | 5 | #6 | 无 text · 1 lookup | 缺 | 缺行 | 2–4／2,3,4 | 0 | 未折叠 |
| C | 6 | #7 | 无 text · 1 lookup | 缺 | 缺行 | 3–5／3,4,5 | 3 | 未折叠 |
| C | 7 | #8 | 无 text · 1 lookup | 缺 | 缺行 | 4–6／4,5,6 | 3 | 未折叠 |
| C | 8 | #9 | 无 text · 1 lookup | 缺 | 缺行 | 5–7／5,6,7 | 3 | 未折叠 |
| C | 9 | #10 | 无 text · 1 lookup | 缺 | 缺行 | 6–8／6,7,8 | 6 | 未折叠 |
| C | 10 | #11 | 有 text · restore | 有效 | 拒绝 3 个窗外项 | 7–9／7,8,9 | 6 | 未折叠 |

**复核结果**　有效 PROGRESS 9/25（36%），无普通文本而含已配对工具调用 16/25（64%），已记录的 PROGRESS 语法异常 0。STALE 有 2/25（8%），其中 1 次合法接受、1 次全部越窗。23 步缺行，0 步显示显式空值。9 步有效 PROGRESS 中，有 8 步存在至少一个可用窗口候选。其中 A 的 6 步均缺行，C 的 2 步分别接受与越窗。另有 11 个无普通文本的 Step 也有可用候选。这些候选是否值得折叠取决于后续业务需要，归档无法读取模型当时的判断。

A 的 7 步包含 29 个工具调用，其中包括一次恢复调用。B 的三个 Operation 共 7 步、21 个工具调用。按原版“每工具一 Step”重算会改变窗口与边界，本报告始终按 Pi 原子组。B2/B3 前序 Handoff 中的历史不属于本轮 Step 窗口，B3 已完成的前一组包含恢复工具，也受保护。

## 3. LAN 实际请求、逐 Step 与回灌

### V1.1 样本

- 长任务 `64c5de6d-7ae1-4eea-a066-69785b72a572` 的 Task 为 `8aa82b55-d4fd-4ccb-9f1e-daf9d6ab95fc`。管理员 `kind=model` 首屏复核了 12 个调用及 `operation.handoff #68`、`context.fold #71`、`context.restore #72`，无未关联或省略的请求样本。 [长任务诊断](http://10.113.114.88:5176/#/conversations/router/7a4a1a23-948d-4666-b739-d8510431c505/8aa82b55-d4fd-4ccb-9f1e-daf9d6ab95fc/64c5de6d-7ae1-4eea-a066-69785b72a572)
- 追问 `570f05a2-6d97-4c24-8836-e879a63a7a4a` 首包继承完整的 `#68`，无前序 Bash 原始结果。调用 #1 的一次恢复尝试确认交付 10 个前序历史单位、2,294 字节并达到 cap，`context.restore #82`。合成审计哨兵不能对齐证据，结果生成 `fallback #78`。第三次 Operation `5764c14c-b64e-425c-9741-9288b4903afe` 继续采用 `#68`，对 `#78` 回退原轨迹。 [追问诊断](http://10.113.114.88:5176/#/conversations/router/7a4a1a23-948d-4666-b739-d8510431c505/8aa82b55-d4fd-4ccb-9f1e-daf9d6ab95fc/570f05a2-6d97-4c24-8836-e879a63a7a4a)
- 空载 `8ab32f59-4ddd-4f05-8412-c8d3c88e6235` 的 `context.fold #10` 有完整报告，1 次调用是 thinking + text 的正常终稿，0 步。上面的第三次 Operation 同样只有 1 次 thinking + text 的正常终稿，0 步。两者均无可标记的工具 Step，不进入协议分母。 [空载诊断](http://10.113.114.88:5176/#/conversations/router/7a4a1a23-948d-4666-b739-d8510431c505/f9b03250-548e-4720-a961-226e60077f5e/8ab32f59-4ddd-4f05-8412-c8d3c88e6235)

下表的“标记文本”指 Pi 有 `text` 块，剥离协议行后无业务正文。“生成时估算”是**当前调用所见**的 Folding 前后估算。该调用产生的控制行由下一条匹配请求纳入诊断。表中所有工具 Step 的 Trace 均为 `stopReason=toolUse`，保留的原始停止原因为 `tool_calls`。两份诊断的窗外、受保护和语法错误拒绝数均为 0。

| Op | Step | 源调用 | Pi 回复 | PROGRESS | 原始 STALE 值 | 窗口 | 接受项 | boundary | 生成时估算 | 自身折叠 | 恢复关联 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 64c5 | 0 | #1 | 标记文本 + thinking + Bash | 有效 | `none` | 空 | ∅ | 0 | 224→224 | #7 | 由 #11 回读 |
| 64c5 | 1 | #2 | 标记文本 + thinking + Bash | 有效 | `none` | 0 | ∅ | 0 | 435→437 | #7 | 未发生对应回读 |
| 64c5 | 2 | #3 | 标记文本 + thinking + Bash | 有效 | `0` | 0–1 | 0 | 0 | 781→785 | #7 | 未发生对应回读 |
| 64c5 | 3 | #4 | 标记文本 + thinking + Bash | 有效 | `0,1` | 0–2 | 0,1 | 0 | 839→845 | #10 | 未发生对应回读 |
| 64c5 | 4 | #5 | 标记文本 + thinking + Bash | 有效 | `1,2,3` | 1–3 | 1,2,3 | 0 | 1,132→1,140 | #10 | 未发生对应回读 |
| 64c5 | 5 | #6 | 标记文本 + thinking + Bash | 有效 | `2,3,4` | 2–4 | 2,3,4 | 0 | 1,237→1,247 | #10 | 未发生对应回读 |
| 64c5 | 6 | #7 | 标记文本 + thinking + Bash | 有效 | `3,4,5` | 3–5 | 3,4,5 | 3 | 1,350→804 | 未折叠 | 未发生对应回读 |
| 64c5 | 7 | #8 | 标记文本 + thinking + Bash | 有效 | `4,5,6` | 4–6 | 4,5,6 | 3 | 1,469→925 | 未折叠 | 未发生对应回读 |
| 64c5 | 8 | #9 | 标记文本 + thinking + Bash | 有效 | `5,6,7` | 5–7 | 5,6,7 | 3 | 1,556→1,014 | 未折叠 | 未发生对应回读 |
| 64c5 | 9 | #10 | 标记文本 + thinking + Bash | 有效 | `6,7,8` | 6–8 | 6,7,8 | 6 | 1,656→662 | 未折叠 | 未发生对应回读 |
| 64c5 | 10 | #11 | 标记文本 + thinking + restore | 有效 | `7,8,9` | 7–9 | 7,8,9 | 6 | 1,820→828 | 未折叠 | 发起当前 Step 0 回读 |
| 570f | 0 | #1 | thinking + restore，无 text | 缺 | 缺行 | 空 | ∅ | 0 | 531→531 | 未折叠 | 发起前序历史回读 |

长任务中，`STALE: 0` 由 Step 2／调用 #3 返回，合法窗口为 Step 0–1，调用 #4 观察到它合法入集，边界仍为 0。直到调用 #7 已有 6 个完整 Step，boundary 推进到 3，Step 0–2 才实际折叠。调用 #10 已有 9 步，boundary 6，追加 Step 3–5。11 步的 24 次接受项计入重复引用，去重后为 Step 0–9 共 10 个，4 个（6–9）在结束时仍未越过边界。调用 #11 另外发出 `restore_history(step=0)`，Pi 确认交付 372 字节。#12 有对应原生结果，同次仍保留折叠视图。长任务和追问合计 12 步，有效 PROGRESS 11 步，普通文本缺失 1 步。两者的 Step 分母不含空载任务。 [Folding 诊断来源](../../../runtimes/pi/packages/server/src/orchestration/context-folding/diagnostics.ts#L145)

| 折叠视图调用 | 同次消息数 | 同次估算 Token | Provider 实报非缓存输入 / 输出 / 缓存读取 |
|---|---:|---:|---:|
| 长任务 #7 | 13 → 8 | 1,350 → 804 | 2,041 / 176 / 0 |
| 长任务 #10 | 19 → 9 | 1,656 → 662 | 1,949 / 174 / 0 |
| 长任务 #12，含回灌 | 23 → 13 | 1,990 → 1,000 | 2,413 / 272 / 0 |

### LAN 补充对照，明确选择空 STALE

更新前的留存合成任务 `957aa5e8-b23a-4ff3-9738-b268aa37a362` 有 9 个独立 Bash Step。普通文本逐条都是有效 PROGRESS 加 `STALE: none`，并带有 thinking。**8 步已经有可见的前序窗口候选，仍主动给出空值。** 任务把最早的回执列为最终核对目标。原文一直留在请求中，终稿正常停，无恢复调用。该样本证明了“有文本、懂空值表示、选择保留”，但无法确定其全部旧结果都应保留。没有旧实例的逐次诊断，表中 boundary 只依据已完整配对步数代入算法，估算留空。 [留存零折叠记录](http://10.113.114.88:5176/#/conversations/router/1d8a57ed-95dd-40b0-90e6-e30aa03da86f/58667de7-b15d-437c-805f-7404a1a42101/957aa5e8-b23a-4ff3-9738-b268aa37a362)

| Step | 源调用 | 窗口 | 可见候选 | 推导 boundary | 实际视图 |
| --- | --- | --- | --- | --- | --- |
| 0 | #1 | 空 | ∅ | 0 | 未折叠 |
| 1 | #2 | 0 | 0 | 0 | 未折叠 |
| 2 | #3 | 0–1 | 0,1 | 0 | 未折叠 |
| 3 | #4 | 0–2 | 0,1,2 | 0 | 未折叠 |
| 4 | #5 | 1–3 | 1,2,3 | 0 | 未折叠 |
| 5 | #6 | 2–4 | 2,3,4 | 0 | 未折叠 |
| 6 | #7 | 3–5 | 3,4,5 | 3 | 未折叠 |
| 7 | #8 | 4–6 | 4,5,6 | 3 | 未折叠 |
| 8 | #9 | 5–7 | 5,6,7 | 3 | 未折叠 |

## 4. 五个行为问题

### 4.1 模型是否收到现行协议

**直接观察。** V1.1 四个 Operation 的 16/16 个请求，以及上述补充样本的 10/10 个请求，均携带现行完整协议块。有效 System Prompt SHA-256 前 12 位均为 `578ce7064599`，与源码协议块加前导换行的指纹一致，核查范围内无额外 System Prompt 内容。工具 Schema 在这些 Pi 请求中同指纹 `aaa33bf06fd4`，包含 `bash`、`restore_history`。跨 Operation 的历史投影会改变消息内容，协议块和 Schema 仍保持一致。长任务的用户指令要求每页给出极简进展和识别过期资料。补充零折叠任务强调最终回核首条内容。已核查的这些夹具没有要求工具回复只可输出 JSON 或禁止文本。 [实际注入路径](../../../runtimes/pi/packages/server/src/runtime/pi-runtime-adapter.ts#L115)

**直接观察，范围限新重放。** 从已保存合成 Context 取原样 Prompt 和工具 Schema，由当前 OpenAI 兼容适配器序列化，请求实际送到 `vLLM 0.27.1` 并获 HTTP 200。系统指令作为 `developer` 消息进入 body，包含完整协议。消息和工具同时存在，`tool_choice` 未显式指定。记录到的 `maxOutput` 为 16,384，HTTP body 没有 `temperature`、`top_p`、`top_k` 或 `enable_thinking`。这证明当前转换可在工具调用中保留协议。历史 LAN Trace 只保存 Pi Context 与回复，无法核对当时网关出站是否逐字一致。节点 8 归档只保存采样字段和 Usage 摘要，不保存当时每个请求的完整提示词，也无法证明两个滚动批次的 System Prompt 或 Schema 完全相同。 [出站转换](../../../runtimes/pi/packages/ai/src/api/openai-completions.ts#L700) · [System／developer 角色选择](../../../runtimes/pi/packages/ai/src/api/openai-completions.ts#L1081)

**机制判断。** 现行协议用 “may” 允许在工具回复前写控制行，并允许旧内容仍有用时不标记。普通终稿明确不需要控制行。忘记 STALE 与故意不折叠在普通业务任务里都可能符合当前规则，不能把非空 STALE 产出率直接当作协议合规率。 [协议与解析](../../../runtimes/pi/packages/server/src/orchestration/context-folding/fold-protocol.ts#L7)

### 4.2 为什么归档有 16 个“只有 Tool Calling”

- **归档直接观察**　16 步有原生工具调用且配对已完成，`assistantHasText=false`。归档对 thinking、工具参数中的控制行、SDK 前的 `delta.content`、网关是否改写均无记录。没有把这些 Step 当作工具失败，也没有将 16 步全部认定为 vLLM 未生成普通文本。
- **LAN Trace 直接观察**　`570f05a2… #1` 的块类型仅有 thinking 和 toolCall。看了 thinking 及解析后的工具参数是否含前导控制标签，均未发现。其恢复结果已交付并由 #2 使用。长任务的 11 个 Step 则均同时包含 thinking、承载协议的 text 和 toolCall，未在 thinking 或工具参数开头发现控制行。
- **机制判断**　OpenAI 适配器独立累加 `delta.content` 到 text、reasoning 字段到 thinking、`delta.tool_calls` 到工具块。Folding 只读 text。业务结果剥离发生在投影侧。这个代码路径允许三种块并存。本轮重放进一步逐字符对账了可采集到的 SSE 文本和 thinking 与 Pi 输出，结果见下表。历史网关响应无原始流，仍无法判定 16 步中每一步的上游形态。 [SSE 分流](../../../runtimes/pi/packages/ai/src/api/openai-completions.ts#L483) · [只读取助手文本](../../../runtimes/pi/packages/server/src/orchestration/context-folding/fold-protocol.ts#L24)

| 回放输入 | SSE 普通文本 | SSE reasoning | Pi PROGRESS | Pi STALE | vLLM 总 Token |
| --- | --- | --- | --- | --- | --- |
| 570f… #1，重放 1 | 有 | 有 | 有效 | 非空（Step 0 无合法窗口） | 2092 |
| 64c5… #3，重放 1 | 有 | 有 | 有效 | 非空 | 2126 |
| 570f… #1，重放 2 | 无 | 有 | 缺 | 缺行 | 3162 |
| 570f… #1，重放 3 | 有 | 有 | 有效 | 空值 | 4313 |

三个 `570f… #1` 重放使用同一份已保存 Context、相同的适配器和选项。前游 SSE 实际出现有 text 和无 text 两种形态，四个有效样本的 text 与 thinking 均逐字符对账一致。其中没有普通文本的一轮仍正常返回单个工具调用。这个现象可以发生在 Pi 接收之前。历史样本的网关路径仍没有逐次 SSE 证据。

补测直接请求本地 vLLM，跳过 LAN OneAPI 网关。工具未执行，也未写入 Router History。最初两次试投递在补齐本地探针模型元数据前没有可用的 Pi 完成响应，未计入形态对照。

### 4.3 为什么有 PROGRESS 仍不提供 STALE

**直接观察。** `source_paired` 中 9 个有效 PROGRESS 只有两次带 STALE。A 有 6 个带 PROGRESS 的 Step 有可用窗口候选，仍全部缺行。滚动复测 `source_rolling` 中，Step 0 没有前序窗口，其余 10 步有候选，11 步均有 PROGRESS、都缺少 STALE，未出现显式空行。反过来，LAN 临时告警任务的 11 步都有 PROGRESS 和 STALE，而且前两步明确为 `none`。这三个系列分别体现了缺行、显式空值、非空判定，不能并成单一的“模型不遵循”。

**待验证的解释。** 自然故障调查要对照日志与工单，审计任务要回核早期结果，模型在这些任务里可能更保守。滚动夹具已经明确旧页过期，同条件的复测仍漏写整行，单用任务语义不足以解释差异。另一个解释是模型只执行了提示词中的一项可选要求。历史原文和内部推理因果不可复核，需拆分“是否写行”和“是否选择可折叠候选”两项指标。

### 4.4 为什么接受或拒绝，何时才实际折叠

- **接受后延迟。** 归档 C 的 Step 1／生成调用 #2 在 `[0,0]` 内合法标记 Step 0。此时 boundary 为 0。等到 #7 的 boundary 变为 3，才把 Step 0 变成卡片，同次估算 3,182→2,630 Token。#11 发起回读，#12 收到交付的 2,182 字节。LAN 正例同样是 mark 先写入，再在后续请求生效。
- **窗口外拒绝。** 归档 C 的 Step 10／生成调用 #11 窗口为 Step 7–9，boundary 已为 6。诊断的 3 个窗外项，没有接受、保护或语法错误项。计数单位是输入项，一个范围也可计一次。归档未保留被拒的原始编号或范围，无法判断模型引用的是哪些具体旧 Step，也不能判断是不是从恢复查找目标误抄而来。
- **窗口与边界各自约束。** 对 Step 0，生成 Step 1–3 的回复都有机会标记。到 Step 4 起，Step 0 离开窗口。边界则到第六个完整 Step 后才首次前进。模型即使稍晚才判断“这个旧结果没用”，也不能用当前 STALE 追认它。扩大窗口可能改变已发出折叠视图的稳定性和恢复行为，本轮不据一个越窗样本建议调整 k。 [本版窗口与边界](../plan.md#33-stale-窗口与延迟折叠)

### 4.5 相似任务为何有时折叠、有时不折叠

| 对照项 | `first_rolling` · `d2a3f8a6…` | `source_rolling` · `a0dc282b…` |
|---|---|---|
| 模型、业务数据 | 本地 Qwen，按相同顺序读完相同的 10 页，再请求恢复 | 同左。查询键序列和工具停止序列逐条相同 |
| 有效 Step 和终止 | 11 步，十次 lookup 加一次恢复，最终正常 `stop` | 同左。未观测到 overflow 或 `length` |
| 实际采样字段 | 12 次 wire 均有输出上限 2,048，未送 `temperature/top_p/top_k/enable_thinking` | 同左。冻结的 `temperature: 0` 没传上 wire |
| Prompt 与工具 Schema | 隔离夹具管理组，复用同一任务定义和协议路径。保留了工具名类别 | 同一任务定义和工具名类别。完整 Prompt、Schema 字节未归档。资源工具名中的服务 ID 随夹具变化 |
| 逐步 text、STALE | 11/11 有有效 PROGRESS。11/11 有 STALE，首步另有一个无效项，后十步各接受前一步 | 11/11 有有效 PROGRESS。11/11 缺 STALE 行。十个有窗口的 Step 都没标记候选 |
| 实际 Folding 与恢复 | 边界 3、6，折叠 6 步。#11 恢复 Step 0，#12 回灌 2,319 字节 | 边界 3、6，折叠 0 步。#11 请求回读，#12 含 `shown` 状态，无原文交付 |
| 总 Token | 53,301 | 75,556 |

**采样证据。** vLLM 当前部署的启动日志确认模型 `generation_config.json` 覆盖默认值为 temperature 1.0、top_p 0.95、top_k 20，模型文件一致。此值描述没有请求覆盖时的服务默认值。节点 8 代理记录证实两个滚动批次的 body 无覆盖。本轮直连探针也无覆盖。LAN 历史 body 缺失，所以不能给历史每次调用填写实际采样值。LAN 冻结出现的 `maxTokens: 2048` 也不能代替发包数据。开发注册模型为 16,384，本轮按现行适配器重发所观测的 body 为 16,384。共享运行参数解析目前只构造 reasoning 设置，通用 provider 转换仅在收到 temperature 选项时才传送。 [节点 8 环境](./environment.md) · [共享选项解析](../../../runtimes/pi/packages/server/src/model-parameters.ts#L48) · [provider 参数构造](../../../runtimes/pi/packages/ai/src/api/openai-completions.ts#L728)

**因果边界。** 两个滚动批次还存在已构建 Pi 产物和工作区源码的执行差异，共享缓存热度未控制。任务相同、Step 同数、终止相同、无截断，已经弱化了“没到边界”和“截断丢行”的解释。采样与生成差异是候选解释，现有两次运行不足以分离其影响。V1.1 长任务和补充零折叠任务虽然 System Prompt/工具 Schema 一样，用户要求和历史内容不同，也只能作机制对照。节点 8 A/B 的整 Task 总 Token 受工具批次、恢复调用、终稿长度、协议和 Handoff 同时影响。同一次请求的估算下降可以对账，不能直接换算整 Task 计费收益。

## 5. 与原版 ReFold Harness 的差异

| 项 | 原版执行位置 | 当前项目与针对本次现象的判断 | 若借鉴，对协议的影响 |
|---|---|---|---|
| 回复格式约束 | `ReFoldAgent.__init__ → inject_prompts`。对 mini-swe-agent 替换任务模板的 THOUGHT 起始要求或追加协议。模板要求两行都在回复开头，没候选时显式填空 | Pi 已有版本化协议、文本前导区解析和工具原生回传。提示目前为可选。明确空值可把“遗漏行”与“明确不标”分开。新老样本证明 Qwen 已能生成两行，要求非空 STALE 缺少证据 | 若改为两行必填，需修改提示语义。现有标签和空值语法可复用 |
| PROGRESS 缺失提醒 | 命令执行及观察加入历史后，`engine.observe()` 在 PROGRESS 解析为 `None` 时，对末条工具观察的索引存提醒。`render()` 把提醒附到该观察的模型可见投影并保留 | Pi 未实现。可能处理缺文本/缺 PROGRESS 的分支，无法覆盖 11 步均有 PROGRESS 却缺 STALE 的滚动复测。若试验，提醒应作为平台元数据隔离，避免混入 MCP 返回、原始历史或公开日志 | 现有语法可复用。运行时新增提醒行为需纳入版本与验收 |
| 连续缺失增强提醒 | `engine._reminder()` 计算连续无 PROGRESS 的记录数，首次温和提示，连续缺失后切换强提示。对应索引的提醒在恢复合规后仍保留 | Pi 未实现。B1 有四步连续无普通文本，适合作为对照样本，必要性尚未验证。原版按命令对应的记录累计，同一回复的多个命令共享 PROGRESS。先验证有界轻提醒是否带来净收益 | 现有语法可复用。提醒阈值应按 Pi 原子 Step 定义 |
| Bash 参数兜底解析 | `execute_actions()` 在 shell 执行前调 `_split_labels()`，由 `parse.split_labels()` 拆前导大写标记，若剩余命令非空则执行拆除后的命令。`engine.observe()` 以文本为主，必要时使用拆出的标签 | Pi 明确忽略工具参数。选定 LAN Step 没有参数前导控制行，历史 16 步参数未存全文。推广到 MCP 会改写业务 Schema 内的数据。即使仅限 Bash，也会改变交给 Sandbox 的原指令，需单独评审执行与审计语义 | 会扩展允许的协议输入位置及执行语义。当前缺少实施依据 |
| Tool Calling 输出结构 | mini-swe-agent 适配器接收结构化 `actions`，为命令生成工具观察。`render()` 按保留的工具调用 ID 裁剪同一回复 | Pi 已原生分流 text、thinking、toolCall，并在请求投影中保护整组。两种形态均已实测，原版也依赖有可解析标记的输出渠道。优先观察 SSE 和 Pi 的落点 | 诊断对账可保持现行协议。无需将 thinking 或业务工具参数纳入解析 |
| Step 粒度与窗口 | `engine.observe()` 为每个 command/result 分配一 Step，窗口从同一回复的第一个 Step 向前数。`fold.py` 按 `boundary - 1` 截断 | Pi 一条回复及全部配对结果是原子组。k=3 与原版数值相同，实际覆盖的工具数量不同。先核对合法候选与标记时机，再判断窗口是否限制收益 | 拆组会改变 Step、卡片及恢复引用语义。当前案例支持保留既有粒度 |

上游位置按核查时的仓库版本标注。比较限于实现机制。原文的端到端收益不能代替本项目 Qwen 和 MCP 工具实验。 [原版适配器](https://github.com/YupengSu/ReFold/blob/main/src/refold/strategies/refold/agent.py#L30-L128) · [注入、观察、提醒与渲染](https://github.com/YupengSu/ReFold/blob/main/src/refold/core/engine.py#L79-L152) · [提醒阈值](https://github.com/YupengSu/ReFold/blob/main/src/refold/core/engine.py#L296-L301) · [原版提示模板](https://github.com/YupengSu/ReFold/blob/main/src/refold/core/prompts.json#L4-L12) · [拆标记](https://github.com/YupengSu/ReFold/blob/main/src/refold/core/parse.py#L338-L371) · [边界折叠](https://github.com/YupengSu/ReFold/blob/main/src/refold/core/fold.py#L32-L53) · [论文](https://arxiv.org/abs/2610.07863)

## 6. 原因排序与最小候选

| 优先级 | 当前判断 | 后续最小候选 | 验证方法与预期观察 |
|---|---|---|---|
| 1 | **高置信事实**。25 步中 23 步缺 STALE，且 16 步无普通文本。缺行是首要直接阻塞。8 个有 P 且有窗口候选的 Step 里还有 6 步缺 STALE | 先把两类缺失分开计量。隔离验收按调用保存非敏感 SSE/Pi 块分类、标记出现/空值/非空、窗口和拒绝类别。做同一任务的多次小样本重复 | 对账 raw SSE、Pi、Folding 三层。报告仅工具/含 thinking/含 text 比例、空值与缺行率、每步合法候选数，记录采样字段是否实际出站。预期能定位缺口产生在入站 SSE、转换或决策哪一层。该候选不要求折叠率变化 |
| 2 | **有机制支持、因果未证实**。“may” 的可选提示允许遗漏。显式空值与缺行的差异在真实样本已出现 | 在隔离对照中仅测试更明确的“两行，没候选才空”格式。普通终稿继续无协议行 | 保持任务、数据、工具、采样与输出上限一致并检查发包。比较普通文本覆盖、STALE 缺行/空值率、有效 PROGRESS、工具配对、终稿质量和输出 Token。预期缺行率下降。非空合法引用和实际 Folding 另计 |
| 3 | **有机制支持**。一次三项越窗，LAN 则有多次及时合法标记。同样达到边界的滚动复测零折叠 | 在格式因素受控后，单独试验“结束使用即在仍在窗口内标记”的明确指导。分离滚动过期和持续审计任务 | 度量有候选的 Step 中接受率、窗外项、达到边界后的真实折叠数、错误折叠与恢复率。预期提高及时接受。业务正确性下降或恢复增量抵消收益时保留现行规则 |
| 4 | **待验证**。确有连续无 PROGRESS 样本。原版提醒只覆盖这一分支 | 先在隔离样本试一次有界轻提醒。只有轻提醒有效且连续缺失仍高时再比较增强提醒 | 看连续缺失长度、后续两步 text/PROGRESS 恢复率、同时写出 STALE 的比率、提醒新增 Token 和实际 Provider 总量。已有 PROGRESS 但缺 STALE 的步骤单列 |
| 5 | **低优先**。未发现当前样本把协议控制行放进 Bash 或 MCP 参数，无证据显示解析器拒绝了合规 text | 先做只读检测，积累普通文本和参数位置的匿名分类。若发现高频 Bash 前导污染，再单独评审 | 按工具类型记录位置污染率、验证/执行错误与影响。当前以零业务参数重写为验收边界。不改变 k、历史恢复或 MCP 语义 |

在受控对照中，建议同时记录**同一次请求估算收益**、**真实 Provider 输入/输出/缓存**、**完整 Task 成本**和**业务质量**。合法 STALE、实际被折叠的唯一 Step、以及尚未到边界的标记应分别计数。固定随机参数不能代替重复样本，还要验证请求真的携带期望的参数。

## 7. 未知项与可追溯范围

- **已采集但管理员页面未展示。** LAN Pi Trace 的有效 System Prompt、回复 text/thinking 形态和解析后的工具参数可以受限读取。管理员页面只提供已采集的逐次诊断和用量，未展示这些原文。报告只留块类型、布尔分类、短指纹、合成 STALE 编号和事件/调用位置。
- **原始 Trace 可取得，但诊断未归档。** 更新前的 LAN 9 步有可读回复和请求，没有 Folding 事件及同次估算。可验证缺非空标记和实际无卡片，不补造诊断。
- **原始数据未保存。** 节点 8 的 25 步逐次原文、thinking 形态、三个越窗项的原始编号、两次历史滚动的完整 Prompt/Schema，以及 LAN 历史 HTTP 上游请求/响应流均缺失。现行直连探针可验证转换链，无法补回这些历史证据。
- **实际未发生。** LAN 的空载任务没有 Step，跨 Operation 恢复调用无本轮可标记前序 Step。两次历史滚动和所核查的 V1.1 样本均未观测到 Pi overflow。节点 8 A 与部分 B 的 `length` 是终稿触及输出上限，不能用它解释滚动复测。
- **因果未证实。** 尚不能把旧 16 步全部归于模型原生响应，也不能从运行差异中归因到温度、缓存、适配器版本或“模型仍需要旧信息”某一项。已证实的是缺行、显式空值和越窗分别存在，且当前链路能在合法标记达到边界后正确折叠并恢复。
