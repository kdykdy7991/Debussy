# 功能规格：Agent 上下文管理（ReFold Folding + Spine-inspired Handoff）

**状态**　节点 1–8 已完成验收。节点 8 受理的 Router Operation 使用冻结的 `refold-pi/v1`，支持 Folding、恢复、Handoff 继承和首包预算。真实 Qwen 证据验证功能链路。两轮配对样本均未观测到整 Task Token 下降。日期 2026-11-23。 [最终验收及 AC-01～AC-10](./evidence/results.md)

**适用入口**　Router V1（AaaS Task / Operation）。技术契约见 [plan.md](./plan.md)，当前实现证据见 [research.md](./research.md)。

**2026-11-24 性能专项**　真实 Qwen/vLLM 对照显示，大返回量滚动样本中 V2 三组的总 Token 下降 65.6%–67.7%，未命中输入增加，整 Task 延迟未一致改善。Handoff-only 从本次夹具第 2 轮开始降低累计 Token。实测适用范围、质量失败、Prefix Cache 与回读成本见 [性能与成本评测](./evidence/context-management-performance-review.md)。

**现行协议**　新配置仅接受 `refold-pi/v2` 与 `handoff-only/v1`，省略时新受理 Operation 冻结 V2。已保存的显式 V1 Key 配置迁移为 V2，已受理 Operation 继续读取原冻结协议和 hash。缺协议字段的历史快照沿用原路径。验收覆盖新配置、存量迁移、历史执行和管理端查看。[协议原文与差异](./evidence/refold-protocol-version-review.md)

## 1. 业务目标

- 长 Operation 中，将模型明确标记且越过稳定边界的已完成工具组折叠为短卡片。原始事件保留，模型可按权限读取实际保留的证据。
- Operation 成功完成后，从已有结果生成 Handoff，供同一 Task 的后续 Operation 继承。交接不足时回退到已提交的原始轨迹。
- 在开始执行前检查跨 Operation 的初始 Context 预算。执行中使用增量 Folding 缓解增长，并保留已有的 overflow 恢复。

## 2. 功能范围

- Router 请求视图 Folding、PROGRESS / STALE 解析、按需恢复、已提交 Handoff、初始 Context 估算、现有事件与调用轨迹诊断。
- 排除内容去重、DeepSeek Harness 规则压缩、Pi 阈值压缩或新的 Compaction 框架、完整 SpineTree / work scope / Spawn、额外摘要模型调用、独立历史或状态服务、新业务表和对外授权接口。沿用 Chat 现有行为及 Router 公开响应结构。

## 3. 用户与执行场景

| 场景 | 期望行为 |
|---|---|
| 长 Operation 含多轮原生 Tool Calling | 已完成且可恢复的组按窗口接受 STALE，越过 boundary 后整体折叠。普通日志、告警和设备查询可按相同条件折叠。 |
| 无文本、标记缺失或不合规 | 合法旧标记仍生效，新增标记逐项验证。无法执行 Folding 时使用当前输入视图。 |
| 恢复当前或前序证据 | 当前 Step 和服务端发布的同 Task 历史句柄通过原生工具结果回灌。重复请求只返回简短状态。 |
| 后续 Operation 继承 | 有效 Handoff 可替代相应已提交轨迹。空、截断、降级或缺失的 Handoff 回退到已有重建。失败、取消、超时的部分输出不提交。 |
| 初始 Context 超预算 | 有界裁剪旧 Handoff，仍超出时明确失败。执行期间继续遵循现有工具限额和 overflow 路径。 |
| 服务重启或 Pi overflow | 重启后可读已提交事件。Pi 改写上下文时失效当前 Step 映射，停止 Folding 并保留诊断。 |

## 4. 关键术语

- **Step**：当前 Operation 内按发起顺序从 0 编号的一条 assistant 工具回复及其全部配对 toolResult。多工具调用只占一号，纯文本与继承消息不计数。
- **PROGRESS / STALE**：assistant 前导控制行。PROGRESS 是模型对执行意图或进展的自述。STALE 声明不再需要指定的旧 Step，不能代替工具完成状态。
- **Boundary**：以连续完成的原子组数 (t) 计算的排他边界 `b(t)=max(0,k×floor((t-k)/k))`。STALE 的引用窗口以当前 Step 编号计算，两者独立。
- **Handoff**：Operation 成功后提交的内部交接记录。只有满足有效性门槛的 `replace` 模式可替代已提交轨迹。
- **已提交**：Operation 处于 completed，且源事件 sequence 不超过 `context_committed_sequence`。证据事件还必须早于引用它的 Handoff。

## 5. 功能需求

### 5.1 Folding 接入与状态（FR-01 ～ FR-05）

- **FR-01**　Folding 仅修改 `transformContext` 链上的模型请求视图。保留现存 Session entries、`agent.state.messages` 和 Router 原始事件。
- **FR-02**　Executor 按 Operation 持有 FoldingState，关闭 Pi Session 前提取独立、有界的 PROGRESS 和诊断报告，经 Router 执行结果交给 `finish()`。成功、失败、取消、超时和关闭异常均清理内存状态。
- **FR-03**　沿用 Pi Agent Loop、`convertToLlm` 及 `Context` 字段契约。协议和工具仅经 Router 已有会话构造边界注入。
- **FR-04**　hook 出错或继承上下文不一致时返回当前输入视图，并记录降级原因。映射失效后停用本 Operation 的 Folding 和 Step 恢复。
- **FR-05**　保留用户输入、system prompt、tools、未完成或无法安全配对的组。渲染中最近 `k` 个 Step 保持原文，仍允许成为合法 STALE 标记目标。

### 5.2 PROGRESS / STALE（FR-06 ～ FR-11）

- **FR-06**　控制行来源限 assistant 前导文本，沿用原生 Tool Calling。
- **FR-07**　业务 Prompt 原文冻结。平台以固定、可审计版本的独立协议片段组合有效 System Prompt，同一快照可解释并复用同一模板。
- **FR-08**　宽容处理标签大小写、支持的分隔符、空值、序号和区间。无文本时视为无标记，非法引用不妨碍其它合法项。
- **FR-09**　当前编号为 `n` 时，STALE 只接受 `[max(0,n-k),n-1]` 内的可见、已完成、可恢复且未受保护的前序组。受保护组占原序号，窗口不向前补位。
- **FR-10**　Folding、恢复和 Handoff 的确定性处理无需额外摘要 LLM 请求。
- **FR-11**　业务终态文本仅剥离协议识别器确认的控制行。正常正文保留，公开结果、事件与流不输出内部控制行或卡片。原始内容继续用于受限内部诊断。

### 5.3 卡片、恢复与授权（FR-12 ～ FR-18）

- **FR-12**　卡片保留稳定 Step、可用 PROGRESS 和恢复引用，可省略机械细节。选取细节时单文件骨架最多 200 字符，搜索最多 4 行且每行 70 字符，合计最多 12 行。
- **FR-13**　初始固定 `k=3`。仅折叠已 STALE 且 `step < b(t)` 的可恢复组。正常运行时边界之间此前缀稳定，恢复保持原卡片位置和文字。
- **FR-14**　重复内容不触发自动去重。普通日志、告警和设备结果可按通用规则折叠。明确截断、错误、不可恢复、需要继续处理的结果保留，并准确说明已保存内容的限制。
- **FR-15**　当前 Operation 的已折叠原组从本 Session 读取，用 `restore_history` 的标准 toolResult 返回。保持原 History 和工具配对。
- **FR-16**　跨 Operation 恢复只接受服务端签发的当前执行句柄。服务端用当前 tenant / Task 边界解析目标前序 Operation，并验证归属、completed、sequence 区间和允许读取的事件类型。
- **FR-17**　`restore_history` 仅在符合上下文策略并具备作用域校验的 Router 会话注册。平台定义独立加入有效工具集合。冻结业务工具授权不变，业务名单和调用方参数不能新增或覆盖保留工具。无 bash 授权也可在同 Task 合法恢复。
- **FR-18**　恢复原文只经 Pi 原生 toolResult 追加一次。按当前 Step 或已提交事件身份去重，保护包含恢复结果的组。单次至多 10 个原文单位，受响应字节上限约束。重复、拒绝或超限用简短状态说明。

### 5.4 Handoff（FR-19 ～ FR-24）

- **FR-19**　只为 Router 最终判定 completed 的启用 Operation 构造和提交 Handoff。失败、取消、超时或关闭未确认时不提交。
- **FR-20**　用业务最终回复、Executor 的交接报告及已存在的事件本地构造。
- **FR-21**　必要的最终源事件、Handoff、终态和 `context.committed` 按既有事务顺序写入。SQL 写入失败整体回滚，构造降级保留既有终态语义。
- **FR-22**　交接记录包含版本、模式、结论、适用的回读区间及限制。仅提取可以从结构化事件、明确标记或原文可靠确定的证据、未完成项与约束，无法确定时字段为空并标明限制。
- **FR-23**　证据和回读范围只指向当前 Operation 内已写入且早于 Handoff 的有效源事件。提交后同时受 committed sequence 约束。禁止复制完整轨迹、写入凭据或指向跨 Task 数据。
- **FR-24**　最终文本为空、截断、终稿不明或缺少必要信息时，使用有原因的 `fallback` 或省略 Handoff，保留已有提交及后续重建。可选字段或 PROGRESS 缺失本身不否定完整终稿。

### 5.5 继承与预算（FR-25 ～ FR-31）

- **FR-25**　后续 Operation 仅以已提交、版本和内容有效且可恢复的 `replace` Handoff 替代对应 assistant / tool 轨迹，保留用户原文。其余按已有提交边界重建。
- **FR-26**　保留 `context_committed_sequence` 的隔离行为。未提交的部分输出不进入后续 Context。
- **FR-27**　Handoff 与索引呈现为有明确标注的历史资料。
- **FR-28**　保留最近最多 3 个完整有效 Handoff，更早的以最多 32 项的可读回索引呈现。索引越界或预算仍不足时明确失败。
- **FR-29**　首个模型请求前检查初始 Context 的估算预算，计入当前输入、继承内容、模型窗口、有效 System Prompt、工具 Schema、输出与安全预留。记录估算时保持 provider 实际 Usage 独立。
- **FR-30**　依次使用有效替换和旧 Handoff 索引裁剪，仍超限返回 `CONTEXT_BUDGET_EXCEEDED`。保留当前输入、前序用户原文及必须回退的已提交轨迹。
- **FR-31**　执行期间 Folding 只缓解增长，`overflow-only` 保留为紧急处理。本版无逐轮硬预算保障，也不保证峰值、溢出恢复成功率。overflow 导致映射失效时安全降级。

### 5.6 安全、持久性与可观测（FR-32 ～ FR-38）

- **FR-32**　保留原业务 Prompt、业务授权、MCP / Sandbox 策略、凭据映射。工具 Schema、用于注册的权限及实际执行校验一致，拒绝保留名称冲突。
- **FR-33**　恢复仅可读取当前授权 Task 已保留的内容，遵守执行状态和权限边界。恢复读取无法兑换 MCP 或 Sandbox 执行权限。
- **FR-34**　插件降级、取消、超时和关闭失败沿用 Router 终态与占用语义，保持未提交结果隔离。
- **FR-35**　复用已有快照和内部事件存储。重启只依赖已提交事件恢复交接，进程内状态随 Operation 释放。
- **FR-36**　Usage 继续取真实 provider trace，Context 估算独立记录。OpenAI 兼容流缺少 Usage frame 时排除占位计数并标记上报不完整，显式报告的零仍有效。
- **FR-37**　记录 Folding 前后规模、边界、折叠与恢复引用、Handoff 提交与继承、预算检查及 Pi 实报 overflow。诊断有界，无法关联、缺失或已省略的信息明确标示。通过现有受审计的管理员轨迹读取。诊断 SQL 失败与业务终态和 Context 提交隔离。
- **FR-37a**　初始 Context 选定或被投影预算拒绝时，写入独立的内部 `context.inheritance` 诊断。记录当前 Operation、冻结配置版本与指纹、Worker 实例指纹、候选来源与提交边界、实际投影模式以及触发回退或降级的判断。只保存有界元数据和事件序号。旧 Operation 可读取已有投影报告，两个来源均缺失时显示「未记录」。
- **FR-38**　Prefix Cache 只按 provider 实际报告的 `cacheRead` / `cacheWrite` 观测。

**V1.1 管理员诊断**　现有 Router Operation「执行轨迹」使用管理员 Trajectory 首屏的 `context`，按模型调用序号关联请求视图、协议判断和回读，展示交接与初始预算。翻页保留首屏诊断，切换 Operation 或 Key 隔离数据。区分未记录、未触发和覆盖不完整。仅显示诊断与账本现有事实，逐调用助手原文、未保留的拒绝编号和未记录的逐 Step PROGRESS 分类不从摘要推断。

**管理员执行详情**　执行详情主体按三栏组织：完整执行记录按统一时区显示毫秒级时间并可展开留存原文；ReFold 与 Handoff 栏按折叠组、Restore 样本和 Operation 顺序展示已记录事实，未折叠时给出具体原因；实际 Context 栏按 LLM Call 切换，标识请求中的 Folding Card、Handoff、Restore Result。完整 Handoff 正文从 Trajectory 顶层独立 `handoffs` 读取，逐次请求 Context 从按需只读接口读取，均经管理员鉴权和脱敏；原 `context` 诊断字段保持最小投影。页面明确区分真实请求 Trace、执行报告投影与未记录数据，不修改折叠、恢复或交接算法，不新增敏感数据持久化。

**V1.2 参数与隔离实验**　Router 将现有冻结的显式采样选项和输出上限传递到支持该参数的 provider。未配置项沿用注册模型及 provider 默认值。依据实际 HTTP 内容对账并保留旧快照结构。实验两行协议仅在隔离夹具指定，业务默认协议继续使用 `refold-pi/v1`。 [参数核查](./evidence/model-parameter-audit.md) · [真实 Qwen 协议对照](./evidence/refold-protocol-ab.md)

**V1.3 显式选择**　Router Key 能力配置可选 `context_protocol_version`。省略时继续使用 `refold-pi/v1`，长任务可显式选择两行候选 `refold-pi/v2`，短任务可使用 `handoff-only/v1`，省去 Folding 提示词和视图改写，仍保留 Handoff、前序历史恢复和首包预算。每个 Operation 在受理时冻结选项，旧快照缺字段时沿用原行为。两行候选继续按原解析器容错，不增加字段、重试或提醒。真实出站验收覆盖标签、卡片稳定、两类恢复和四次连续 Operation。 [V1.3 最终验收](./evidence/context-management-final-review.md)

## 6. 验收标准

- **AC-01**　按 plan 的 0-based 向量验证合法标记先累计，随后在 `t=6,9,12` 依次出现新卡片。多 tool call 的原子组不会部分折叠。证据同时包含实际模型请求、原 Session 内容与 Router 原始轨迹。
- **AC-02**　非法、受保护或窗外引用只记诊断，旧合法标记继续生效。合规 STALE 能折叠已完成且可恢复的普通日志、告警或设备结果。错误、截断、待继续或不可恢复的组按约定保留。
- **AC-03**　仅 tool call 的轮次保持正确编号且不伪造 PROGRESS。实际 System Prompt 与冻结版本可对账，业务文本、公开进度和终态事件均无内部协议标记，内部文本增量未被转发。
- **AC-04**　当前 Step 和不同前序 Operation 的合法句柄通过工具结果恢复，卡片稳定，重复及重叠恢复不重复回灌。拒绝跨 Task、未提交、失效、越界与额外参数。无 bash 权限可恢复且不得调用未获授权的本地或 MCP 工具。
- **AC-05**　Handoff 引用限于先前已写入的同 Operation 源事件。Handoff 与 `context.committed` 原子可见，回滚无部分提交。失败、取消、超时或关闭未确认时无 Handoff。
- **AC-06**　有效 Handoff 可替代前序已提交工具轨迹并可显式读回。空、不可靠、严重截断、fallback、未知版本和无 Handoff 的 Operation 按既有提交边界保留可用轨迹。未提交部分仍隔离。
- **AC-07**　多 Handoff 累积时顺序、索引上限和超预算失败可预测。初始 Context 超预算时首个模型调用不发生，诊断可查询，输入不被截断。持续工具增长和 overflow 单独验证，不将初始检查视为运行期硬保障。
- **AC-08**　关闭前获得可在关闭后读取的有界报告，成功及各失败路径均释放状态。Folding / 恢复 / 构造异常按约定降级，授权、终态、Usage 与占用处理可回归。
- **AC-08a**　隔离 Router 用已提交 Handoff 验证同配置跨 Worker 的继承决策、校验及预算降级原因、管理端可读性以及与公开 Events 的隔离。继承诊断在模型请求前可读，结束诊断失败时仍可追溯，历史缺失明确展示。
- **AC-09**　重启后从已提交事件恢复有效 Handoff，后续执行重新签发合法句柄。overflow 改写映射后安全降级。
- **AC-10**　逐次 provider input / output / cache Usage 与现有管理端可对账，估算独立，缓存效果只采用实测。

## 7. 参考与验证状态

节点 3–7 的隔离集成证据覆盖原生 Pi overflow、诊断回滚、并发和权限拒绝。节点 8 使用本机 Qwen 和隔离 Router/Pi/PostgreSQL 验证实际 Folding、当前与前序历史自主恢复、Handoff 与 fallback、预算零发包及 Usage。真实模型未触发上下文 overflow，该项沿用 Pi 故障注入证据。各用例真实用量和范围见 [实测报告](./evidence/results.md)，复现入口见 [scenarios.md](./evidence/scenarios.md)。

### Router 执行详情呈现
桌面详情以约 36:27:37 展示毫秒时间线、折叠与交接节点、实际请求卡片。各栏独立滚动，保留搜索、分页和调用联动。按真实 Operation 和有 Folding/Restore 的历史任务验收，未记录指标明确展示缺失情况。

左栏以 Task 为范围，按 Operation 序号分组。顶部选择只定位分组，组内选择只更新分析对象；滚动不触发切换。分组独立分页并保留展开状态，按需加载 Operation，历史只读接口允许在同一 Task 内按 operation_id 分页。

Router 工作台使用局部中性浅色外观。诊断字段随 ReFold、Restore、Handoff 与 LLM Call 详情展示；有记录但未匹配调用账本的样本保留在其来源详情中。独立诊断面板移除。

核心概览由受审计的管理员 Operation 详情提供，与 Task 历史分页无关。终态使用实际确认折叠数、恢复报告中确认交付的调用数、选定投影中 full/index 的合计及 Operation Usage。零值需有执行报告支持；旧数据回读已有投影，证据不足返回 null。运行中读取最近调用的计数快照及已报告 Usage。
