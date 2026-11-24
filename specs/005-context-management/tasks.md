# 实施任务分解：上下文管理（节点 3–8）

依据 [spec.md](./spec.md) 与 [plan.md](./plan.md)。节点 3–8 已实现并完成专项验收。各节点保持原始 History、冻结业务能力、真实 Usage 和 Router 提交/占用语义。

## 节点 3：Operation 内 ReFold Folding

**交付**

- 在 Router 会话工厂透传 Operation 级状态，由 `buildOverriddenServices` 注入 `context` hook，派生请求视图。识别当前输入后的原子工具组，按 plan 的 0-based 编号、保护规则、STALE 窗口和 boundary 渲染，记录稳定卡片与恢复引用。
- 实现版本化平台协议、内部快照兼容和业务文本投影。同一协议按有效 System Prompt 路径传入，现有业务输入以原样保存。恢复前置能力尚未接通时只在测试夹具启用 Folding 与协议。
- 在 `RouterOperationExecutor.execute()` 返回结果上建立 `contextReport` 通道。执行器关闭之前提取 PROGRESS、末次响应事实和诊断；清空状态与引用，Router 构造 `finish()` 输入时保留报告。处理 hook 错误、overflow 映射失效和异常关闭。

**定点验收**

- 用 plan §3.3 的 0–11 示例验证窗口两端、`t=6,9,12` 延迟折叠、越界或受保护引用，以及无有效新标记时既有卡片稳定。验证多 tool call、部分配对、纯 tool call 无文本、错误/截断/普通日志和告警。
- 对比原生 Session、Router 原始事件与送往模型的视图。卡片不能切断 toolCall/toolResult 配对；overflow 或历史前缀变化后按约定退回。
- 在 runtime close 之前可提取报告，close 后 `finish()` 仍可读独立副本。验证执行失败、打开失败、取消、超时、关闭拒绝和报告提取异常的释放与现有占用处理。
- 检查 Prompt 版本/hash 兼容、只组合一次；业务结果保留正常正文，公开进度、分页事件和终态无协议控制行或卡片。确认内部 assistant 文本增量不转发。用相关自动化测试及实际调用链的请求截面覆盖 AC-01～03、AC-08 的工程边界。

**实施证据与状态**

- [Folding 单测](../../runtimes/pi/packages/server/test/orchestration/context-folding.test.ts) 验证 Step 0–11 和保护/降级规则。[执行器测试](../../runtimes/pi/packages/server/test/orchestration/router-operation-execution.test.ts) 验证并发隔离及完成、执行失败、取消、超时、打开失败、关闭拒绝和报告异常的清理顺序。
- [Router 端到端夹具](../../runtimes/pi/packages/server/test/orchestration/router-runtime.test.ts) 用隔离 PostgreSQL、真实 Pi Session、faux provider 和本地 MCP。第 6 个请求有 16 条消息，保有 Step 0 的两条工具结果。第 7 个请求有 15 条消息，Step 0、2 已成卡片，原工具结果仍在 Session entries 和 Router 事件中。第 10、13 个请求分别增加 Step 3–5、6–8 的卡片。模拟模型溢出触发了 Pi 的实际 compact/retry，Folding 因前缀重建而停用。
- 夹具验证旧快照和原 hash、冻结版本参与 hash、拒绝未知版本、有效 System Prompt 和工具 Schema、公开结果投影、History 去重以及 Usage 对账。节点 3 交付时生产默认关闭，节点 4 接通恢复后按冻结版本启用。
- 15 个相关测试文件共 167 个通过、1 个失败、3 个因 Sandbox 环境条件未运行。`router-migration.test.ts` 的既有管理端 Usage 断言在修改前的隔离副本同样失败（`accurateLlmCallCount` 预期 `null`，实际 `2`）。服务端 `tsgo --noEmit -p tsconfig.test.json` 的诊断与修改前一致。

## 节点 4：原文恢复

**依赖**　节点 3 的 Step、请求视图及报告。

**交付**

- 通过 Router adapter / backend 注册保留工具 `restore_history`，实现严格 Schema、live scope / fence 校验和与冻结业务定义的合并。能力接通后启用新快照的冻结协议及 Folding。
- 当前已折叠 Step 读本 Session。前序历史按服务端句柄查已提交事件。节点 4 完成解析和查询，并用服务端注入的真实事件夹具验证；节点 6 在 Handoff 投影中正式签发前序句柄。
- 通过正常 toolResult 回灌一次。实现重复、重叠、并发去重，受限数量和字节预算，保留来源及截断说明。恢复诊断进节点 3 的报告，数据库事件由节点 7 消费。

**定点验收**

- 验证当前 Step、同 Task 两个不同前序 Operation 的合法引用和范围校验。拒绝跨 tenant / Task、未提交、未来序号、失效句柄、越界及来源无法核验的请求。一并检查拒绝路径不揭示其他对象是否存在。
- 同一 Step、重叠历史和并行 tool call 只回灌一次，原卡片和事件不改写，恢复结果不被再次折叠。错误、截断和 MCP 拒绝返回保留真实限制。
- 无 bash 授权可调用恢复，Schema 仅含可执行能力。调用者额外字段、业务 Allowed Tools、MCP / extension / Sandbox 同名与失效执行权限均不能扩大权限。覆盖 AC-04。

**实施证据与状态**

- [Router 集成测试](../../runtimes/pi/packages/server/test/orchestration/router-runtime.test.ts) 使用隔离 PostgreSQL、实际 Pi Session、faux provider 和本地 MCP。第 7 个模型请求已包含 Step 0、2 的卡片，第 8 个请求包含两个原生恢复 toolResult。Step 0 的两条结果和前序 Operation A、B 的三条事件各回灌一次。后续重复调用返回 `shown`，卡片保持原位，原 Session 记录和已提交事件仍可查询。Pi overflow 重建后，旧 Step 返回 `mapping_invalid`。
- [恢复单测](../../runtimes/pi/packages/server/test/orchestration/restore-history.test.ts) 验证严格 Schema、并发及重叠去重、10 单位与字节限制、游标推进、单个超大单位、图片、可信截断和上游拒绝。集成测试验证跨租户与 Task、提交水位、配对、交错序号、保留名称和执行中 fence、lease、截止及取消失效。已有关闭前报告通道传递恢复计数及最小引用。
- 新受理 Operation 的冻结协议和恢复同时启用。旧快照继续沿用原 hash 和工具能力。节点 5 消费现有报告和已保存源事件。前序句柄的业务签发在节点 6 接入，节点 4 的前序引用由服务端测试夹具生成。
- 17 个相关测试文件共 207 个通过、1 个失败、2 个跳过。真实 Bubblewrap 的 Bash 授权冻结、撤权、并行隔离和清理回归通过。失败为节点 3 已确认的管理端 Usage 断言。现有 Sandbox 夹具缺固定 Python 依赖清单，未运行该依赖用例。真实 Qwen 用例留待节点 8。服务端类型检查的既有诊断无新增。

## 节点 5：Spine-inspired Handoff

**依赖**　节点 3 已产出报告，节点 4 已定义可读回的事件范围。

**交付**

- 在 Router 完成事务中消费业务最终回复、ContextReport 和已写入的源事件，按 plan §5 生成 `replace` / `fallback` 或省略 Handoff。可靠提取证据、未完成项与约束，保留来源限制。仅使用本地构造。
- 按“必要的最终历史 → Handoff → operation.completed → context.committed”写入。已提交水位仍取 `operation.completed`。新增迁移 `0038_context_management.sql` 扩充现有 CHECK，保留 `sandbox.execution` 及公开白名单。

**定点验收**

- 断言证据和回读范围指向同 Operation 实有源事件，严格早于 Handoff，且 Handoff 不越过 committed sequence。用交错的 Task 序号验证分配和过滤，验证任一写入失败时原子回滚。
- 空、纯标记、`length`、终稿无法确认、已知必要内容缺失和构造失败只产生降级或无 Handoff，成功终态与重建所需 History 可用。成功且无 PROGRESS 的完整终稿仍可形成有效交接。无法核实的证据、未完成项与约束为空并有相应说明，构造过程无额外模型请求。
- failed、canceled、timeout 和关闭未确认无 Handoff。测试迁移与现有事件兼容、内部事件不进公开视图。覆盖 AC-05 与 AC-06 的生产侧契约。

**实施证据与状态**

- [构造测试](../../runtimes/pi/packages/server/test/orchestration/context-handoff.test.ts) 验证终稿真实性、空结果和截断降级、明确条目与证据、字段上限、回读条件、凭据标志及构造异常。
- [Router 集成测试](../../runtimes/pi/packages/server/test/orchestration/router-runtime.test.ts) 验证实际 Pi 报告和投影终稿。插入 Handoff 后暂停事务，另一连接仍看到 running 和空提交水位。完成后证据与范围均早于 Handoff，Handoff 早于作为提交水位的 `operation.completed`。同 Task 的其他 Operation 插入事件及越过水位的伪造源均被排除。Handoff 或 `context.committed` 写入被拒绝时，事务内最终历史、交接和终态一并回滚。重复、并发及过期 fence 的完成调用不会制造重复 Handoff。
- [迁移测试](../../runtimes/pi/packages/server/test/orchestration/router-migration.test.ts) 验证存量库升级和幂等性、`sandbox.execution` 兼容、公共视图隔离及 Handoff 唯一性。失败、取消、超时、关闭未确认和租约过期均无 Handoff。降级保持业务成功。重新构造 Router 后仍可读提交记录。
- 18 个相关服务端测试文件共 225 个通过、1 个失败、2 个跳过。唯一失败为既有管理端 Usage 计数断言。Sandbox Python 固定依赖和真实 Qwen 用例未运行。服务端类型检查无新增诊断。迁移只应用于隔离 PostgreSQL，业务环境未部署节点 5。

## 节点 6：Task 级 Context 继承与初始预算

**依赖**　节点 4 的恢复工具、节点 5 的提交和有效性契约。

**交付**

- 由 `contextFor()` 为前序 Operation 选择有效 Handoff 或现有提交轨迹，保留用户输入和未提交隔离。替换前确认恢复能力可用，按节点 4 契约签发证据、原文与索引句柄。
- 由 Router 会话接线在模型调用前估算合成后的初始 Context，采用有界 Handoff 投影及裁剪。超限通过 `finish()` 端到端落为 `CONTEXT_BUDGET_EXCEEDED`；估算经诊断记录。
- 不扩展执行期 Compaction。保留工具限额及 `overflow-only`，沿用节点 3 的映射降级。

**定点验收**

- 多 Operation 集成验证有效 Handoff 替代和实际工具读回。对空、降级、严重截断、未知版本、存量和恢复不可用的记录验证逐 Operation 回退，历史不静默丢失，配对不拆散。未提交内容仍不可见。
- 验证多 Handoff 累积、3 个完整条目、索引 32 项上限、最旧优先裁剪、输入或降级轨迹过大、预算失败时无首个模型调用。校验估算计入当前输入与有效协议/工具开销，provider Usage 独立。
- 重启后读取已提交 Handoff 和签发新句柄。覆盖 AC-06、AC-07 与 AC-09，明确初始预算与执行中增长的区别。

**实施证据与状态**

- PostgreSQL 中的已提交源通过 Handoff 内容、Task、Operation 和提交水位复核。三次连续 Operation 的实际 Pi 请求保留前序和当前用户输入及各自顺序。恢复后续请求中的前序证据时，重叠句柄只回灌同一原事件一次。重建 Router 后重新签发句柄，旧句柄失效。旧索引能通过原生工具结果返回 Handoff 和可继续回读的句柄。无 bash 或 MCP 授权时 Schema 仍仅包含恢复工具。原始事件保持一致。另验了缺失、空结论、降级、未知版本和非法引用回退，以及已提交工具配对和残缺配对。 [Router 集成测试](../../runtimes/pi/packages/server/test/orchestration/router-runtime.test.ts)
- 最近最多 3 个完整投影，32 项索引可用，第 33 项触发失败。较旧条目优先缩减，必要原轨迹仍参与预算。两条真实 Router 预算路径都以 `operation.failed` 和 `CONTEXT_BUDGET_EXCEEDED` 结束，保留输入、提交水位为空、provider 与 LLM Trace 均为零条。单测覆盖模型与 policy 上限、输出、Schema、Prompt、图片和模型元数据缺失。 [投影与预算测试](../../runtimes/pi/packages/server/test/orchestration/router-task-context.test.ts)
- 19 个相关服务端测试文件共 240 个通过、1 个既有 Usage 计数断言失败、2 个跳过。未运行 Sandbox 固定 Python 依赖和真实模型用例。服务端 TypeScript 诊断与节点 5 基线一致。预算只约束首包估算，执行期仍使用 Folding、恢复上限及 Pi `overflow-only`。

## 节点 7：日志与可观测性

**依赖**　节点 3–6 已有报告、事件生产点与预算诊断。

**交付与验收**

- 消费既有 Operation 报告，追加内部 `context.fold` / `context.restore` 事件。记录边界、Step、范围与可确认的事件映射、消息数和估算 token、协议版本、降级原因。验证 Pi `compaction_end` overflow 回调进入同一报告通道。
- 用多轮模拟 Operation 对照对应请求和事件，检查终态诊断、审计访问、实际 Usage 分项与管理端一致。Prefix Cache 只读 provider 实报字段。保持现有轨迹入口，覆盖 AC-08、AC-10 的诊断及对账部分。

**实施证据与状态**

- 隔离 PostgreSQL 中多轮 Tool Calling 的第 7、10、13 个实际请求分别确认新增折叠 Step `0,2`、`3–5`、`6–8`。第 7 次同一请求的 Folding 前后分别为 18 和 15 条消息。恢复的请求、准备及已确认交付分开记录，重叠恢复去重，状态及确认来源可按 Operation、`callIndex` 和 Step 查看。成功执行按源事件、Handoff、completed、committed、fold、restore 的顺序持久化。后续 Operation 选择的投影和首包预算可关联前序 Handoff 的 sequence。管理员可取诊断及逐次 Usage，公开 Events 保持隔离。 [Router 集成测试](../../runtimes/pi/packages/server/test/orchestration/router-runtime.test.ts)
- 实测 Pi overflow 成功序列为触发调用 7、摘要调用 8、重试调用 9，重试看到 Folding 映射失效。真实 Pi 路径还覆盖摘要失败、中止、重试耗尽，以及缺少 preparation 时不发出压缩事件。普通 Folding 不计作 overflow。
- PostgreSQL CHECK 拒绝 `context.restore` 时，同时回滚 savepoint 中已写的 `context.fold`，保留 Handoff、成功终态、水位和 Usage。已验重复完成、过期 fence、取消、超时、清理未确认、报告缺失、进程被终止及重建 Router 后读取。两种超预算路径都保存失败阶段和零 stream 调用。
- 20 个相关服务端测试文件共 244 个通过、1 个既有 Usage 断言失败、2 个跳过。唯一失败为 `accurateLlmCallCount` 预期 `null`、实际 `2`，与节点 6 一致。跳过 Sandbox 固定 Python 依赖和真实模型用例。TypeScript 诊断与节点 6 基线一致。真实 Qwen、计费 Token 和 Prefix Cache 效果待节点 8 评估。

## 节点 8：真实 Qwen 长任务验收

**依赖**　节点 3–7 完成。

**交付与验收**

- 在隔离环境以真实 Qwen 原生 Tool Calling 运行多工具轮次、多 Operation 任务。包括普通日志、告警和设备结果，显式恢复、授权/取消/超时、有效和降级 Handoff。记录 PROGRESS / STALE 遵循、配对、恢复与交接质量。
- 比较实际模型请求大小、provider Usage / cache、执行期增长和 overflow，并单独验证初始预算失败。记录样本及限制，论文效果与模拟测试不计为真实验收证据。
- 按仓库惯例归档当前实现与执行证据，更新 spec 验收状态。AC-01～AC-10 的未通过或未验证项明确列出。

**实施证据与状态**

- 两轮各完成三组实际 Qwen A/B。源码批次含真实 Qwen 的 13 个 Task 和 18 个有模型请求的 Operation，另有 3 个预算拦截。原始模型、采样、Provider Usage、任务质量和矩阵见 [节点 8 实测报告](./evidence/results.md)。
- 滚动压力首轮折叠 6 个 Step 并回读原始 Step 0，源码配对复测另一次真实折叠并恢复 Step 0。真实 B 首轮验证有效交接、已提交原轨迹 fallback 与自主回读。精确证据补测验证同源恢复去重。源码批次共 77 个已报告 Usage 的调用完成 SSE、Trace 与管理轨迹对账。
- 真模型取消及超时发现无 Usage frame 被计作零，已修正占位标志和账本消费并重跑。三组两轮均未观察到整 Task Token 降低。真实上下文 overflow 未触发。21 份服务端测试中 275 通过、1 个已知 Usage 基线失败、3 跳过。AI 适配器 53 通过。两项被常规回归跳过的真模型入口单独通过。Sandbox 固定 Python 依赖用例缺本地环境。 [结构化证据](./evidence/runs.json)

节点按 3 → 4 → 5 → 6 → 7 → 8 推进。各节点在现有文档更新适用证据，采用与变更范围匹配的定点测试。

## 协议收口

- 更新新配置校验、受理默认值和管理端选项，迁移显式 V1 Key 配置。
- 验证冻结 V1 的执行与审计、V2 与仅 Handoff 受理，归档实际 Prompt 原文及差异。
