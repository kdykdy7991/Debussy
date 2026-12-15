# Feature Specification: Router V1

**Created**: 2026-11-18
**状态**：领域模型与执行语义已冻结。五阶段实现和隔离定点验收已完成，覆盖六条业务路由、共享执行内核、Key 直接能力、管理端及旧入口切换回退。证据见 [Tasks](./tasks.md)，生产切换另行验收。

**入口**：[实施设计](./implementation-design.md)、[方案](./plan.md)、[契约](./contracts.md)、[任务](./tasks.md)。旧 AaaS V1 的现行入口仍是 `specs/001-aaas-task-api-v1/`，本规格不替代、不改写旧接口契约。

## 目标

业务系统使用同一独立 API Key 创建持续 Task，并按序追加 User 输入；平台以 Operation 为单位串行执行，保存完整 History、冻结能力快照、独立 Usage 与稳定游标事件。调用方只操作 Task 与 Operation。

## 范围（目标行为）

创建请求体仅含 prompt、可选 mcp_servers 和 credentials；追加请求体以 input 替代 prompt。受理时使用 Key 当前能力并冻结快照，工具凭据有效期由平台控制。

Router MCP 连接认证使用管理中心当前平台凭据，业务敏感参数使用请求凭据，省略时使用管理员绑定到 Key 和 Server Revision 的加密业务凭据。创建和追加均支持该行为，禁用 MCP 时不使用业务凭据。管理端只返回配置状态，支持替换及清除。改造前受理的排队 Operation 继续执行时忽略旧连接凭据，工具凭据仍按原有效期和快照校验。

- **FR-R01 身份与归属**：Task 与 Operation 均带租户和 Key 归属；跨租户、跨 Task 引用由数据库拒绝。Task 取消为永久状态。
- **FR-R02 输入与历史**：创建 Task 的 `prompt` 与追加的 `input` 都是普通 User 输入；正文只存于 `user.message` History 事件的 `payload.text`，Operation 以 `input_event_sequence` 引用该事件，Task 不保留副本。History 只有一个递增 sequence，可保存 User/Assistant/工具往返原始事实；公开 Events 是按类型绑定严格 payload 的投影，不暴露模型思考、工具原始参数或原始返回。按 Operation 顺序继承所有已受理输入，包括失败与排队后取消的输入；当前输入只注入一次，后序输入不可提前可见。失败的部分输出和工具结果不自动进入后续 Context。平台安全指令与执行权限独立于用户输入。
- **FR-R03 Operation**：一次输入对应一个持久化 Operation，含序号、输入事件引用、冻结快照、queued/running/completed/failed/canceled、结果、错误、Usage、取消原因和可选进度。终态不可回到 queued；前序失败时后续 queued 全部 `canceled / PREDECESSOR_FAILED`，但调用方仍可提交新输入。
- **FR-R04 Task 状态**：`active`＝有排队/运行 Operation 或未解除执行占用；`idle`＝无排队/运行且无占用；`canceled`＝永久终止（物理清理可仍在进行）。状态从取消标记、队列和占用推导。
- **FR-R05 幂等与归属隔离**：两个写入入口要求 `Idempotency-Key`，作用域 `(tenant_id, key_id, request_scope, scope_id, idempotency_key)`。创建的 `scope_id` 是 Key ID，追加的 `scope_id` 是 Task ID。同键同请求返回原资源且 `duplicate: true`，内容变化 409。其他 Key 与不存在的资源返回相同不可访问响应。
- **FR-R06 游标与事件**：事件按 Task 内单调递增 sequence 暴露，以不透明游标读取；每个执行事件带 Operation ID，Task 级事件可为空；进度事件只允许安全字段白名单。
- **FR-R07 凭据与有效期**：MCP 连接使用管理中心平台凭据；平台按 Server 解析请求或 Key 配置中的业务凭据，Operation 保存其密封引用和有效期。V1 每 Task 最多等待 4 个 Operation，排队默认 1 小时，业务凭据有效期上限 30 分钟；受理时按前序剩余预算、本次执行预算和余量保守检查凭据窗口，领取及工具调用前复验；无续期接口。
- **FR-R08 能力**：Router 路径使用 Key 直接能力；发现与受理共用有效能力解析。双入口 Key 必须显式选择 Router 能力范围，旧客户端无选择参数时保留旧行为；Router-only Key 默认读取直接能力。每个 Operation 保存独立可审计快照。
- **FR-R09 MCP 发现兼容**：保留概要列表与按 Server ID 详情两条路径及现有字段语义；列表与详情共用有效能力解析。
- **FR-R10 追踪归属**：LLM 调用追踪与 MCP 审计的新旧归属互斥；纯 Router 调用无需构造 Conversation、Assignment 或 Turn 即可写入，Router 侧 `(operation_id, call_index)` 唯一，旧 `ON CONFLICT (turn_id, call_index)` 与旧查询继续有效。
- **FR-R11 串行执行约束**：有效占用事实只来自 Operation，包括「已领取未开始」、运行中及终态待清理；同一 Task 最多一个占用。记录 worker 实例与排队截止供恢复使用；fence 只做并发控制，旧执行实例退出的可操作证明属于后续阶段门槛。

Router Operation 在首次调用某个 MCP Server 时建立会话，同一轮对该 Server 的并发和后续工具调用共享会话。每次调用复验执行授权和当前连接凭据，凭据变化后关闭旧会话再建连。完成、失败、取消或超时均释放会话。后续 Operation 独立建连。

## 验收标准（按阶段）

- **MCP 会话复用**：同轮对同一 Server 连续或并发调用只握手一次，调用仍分别审计。验证跨轮隔离、凭据轮换、授权拒绝和终止清理。

- **第一阶段（本轮）**：六条核心接口与 MCP 发现的 Schema/OpenAPI/错误码静态一致；旧库升级后旧 `/runs`、Conversation、Integration、历史 Version、审计与 Usage 读取路径不变；数据库拒绝跨租户/跨 Task 引用、重复 Operation 序号与 History 序号；同一 Task 不能有多个有效执行占用；旧 LLM 唯一键与真实写入语句仍可用，新归属不混入旧归属。Router 业务运行时验收不在本轮。
- **后续门槛**：共享执行内核的执行、取消传播、凭据保护、Usage 采集须由实际调用链证明同源；第二阶段先验证 worker 退出证据，第四阶段做双 worker 故障注入与清理验收。

## 开发者文档

`/api/aaas-docs/` 提供中文快速开始、Router 六个接口和两个 MCP 发现接口。API 参考的字段、示例和错误说明从公开 OpenAPI 渲染。验收覆盖异步接入、两类 MCP 凭据决策、浏览器导航与复制，以及旧 Integration、Key 管理文档和执行行为的兼容性。

## 非范围

第五阶段交付管理端及旧入口收口。Router 使用 Task 与 Operation 持久化身份，旧 AaaS `/runs` 保留其原有 Prompt 语义。本期保持轮询契约，ReFold、Spine、Sandbox、SSE 和凭据续期 API 不在范围内。

## 现状与依据

[现状核查报告](../../docs/README.md)所引用的旧链路仍为运行事实：旧 `run_id` 是 Work Item ID，`task_id` 不是幂等键或持续任务主键，Conversation 与 Work Item 一对一，新 AaaS 拒绝向已有 Run 追加输入。迁移前的版本映射必须区分“未登记”与“明确为空”。本轮只交付契约与存储基础，不将静态通过写成运行时验收。

## 管理端职责收敛

MCP 管理在测试连接后展示本次工具同步结果。Revision 历史按相邻版本展示新增、删除、描述及输入参数变化，区分初始版本、缺失前版和工具无变化。仅比较已有工具快照，不改变接入授权。
API Key 列表提供搜索、状态筛选与创建。每行突出配置和执行记录，密钥及生命周期操作从更多菜单进入。配置抽屉分为模型、MCP 工具、Skills 与运行策略，常用模型参数以表单编辑，JSON 作为高级方式。无修改时禁用保存，冲突时保留本地修改并提示重新加载。

API Key 配置支持一次添加多个 MCP 服务，以及按所选 Revision 的工具名称筛选、全选或取消筛选结果。添加服务时工具白名单为空，保存时只授权明确选中的工具，继续执行现有数量限制与敏感规则校验。

MCP 管理的 Tools 页可逐工具展开当前 Revision 的输入参数和完整 JSON Schema。参数摘要列出 Schema 声明的顶层字段、显式类型、必填状态和描述，未声明顶层字段时仍可查看原始 Schema。该页也支持按当前 Revision 的顶层字符串参数筛选工具并批量添加映射。管理员可搜索、全选匹配工具或逐项调整，已有同一工具与参数的映射保留原凭据标识且不重复添加。选定工具只在发布时冻结到新 Revision；空规则仍需明确审核确认。

Agent 管理 Chat Agent 定义、配置和发布。接入管理以 API Key 为默认页，并保留旧 Integration 的创建、凭据、分析配置、迁移和调试；旧 AaaS 配置从兼容入口访问。执行记录提供 Chat、旧 AaaS Run、Integration Run 和 Router 四类来源，各自显示原生状态和适用操作。用量统计按同一时间范围查询四类来源，分别展示完整用量、已知部分用量和上报覆盖率。旧页面链接及执行 API 继续可用。Router 仍使用现有 Task、Operation 和安全 History 读模型。

旧 API Key 创建入口已批准退役。新任务从 Router 提交。管理端常规导航收起旧 AaaS Run 和旧 AaaS 配置入口，旧历史可通过已有链接读取，已有 Run 仍可按归属查询和取消。旧 Integration 的运行契约继续使用。

「完整执行记录」仅将同一 Operation 中序号连续、时间未倒退的 `accepted → queued → started` 合并为「执行准备」，耗时取受理与开始事件的时间差。缺失、乱序或中间有其他事件时保留独立节点。终态显示执行结论及已记录的错误或取消原因，能与最终回答对应的完成事件随最终回答展开。展开可查看各原始事件的完整北京时间（含毫秒）和管理员接口已脱敏的 payload。验收覆盖跨日排序、三种终态、原文可追溯和三栏事件联动。

Router 执行记录的详情链接打开独立全宽页面，与 Session 详情共用信息卡、时间概览和轨迹表。保留 Task/Operation 信息、Operation 切换、用量和 Task 时间线；「执行详情」主体采用三栏：左栏按真实时间与操作顺序展示用户输入、LLM Call、Assistant 消息、工具调用与结果、ReFold、Restore、Handoff 和最终回答，每条记录显示统一时区的完整日期、时分秒与毫秒并可展开实际留存原文；中栏展示折叠组边界、折叠前后估算、真实折叠卡片、恢复来源与结果，以及按 Operation 顺序的 Handoff 节点、提交状态、replace/fallback 原因和继承关系；右栏按 LLM Call 切换，展示已保存的请求 Context 原文并标识 Folding Card、Handoff、Restore Result。三栏联动：选择 LLM Call 切换 Context，选择 Folding / Handoff / Restore 事件定位中栏节点。Operation 用量卡从现存 LLM 响应记录汇总缓存读取 Token，保留已确认的零值和部分上报，缺少可信记录时显示未知。全局用量报表也从 Router 的逐次模型响应读取缓存分项，沿用完整用量筛选，在运行记录、接入和模型分组及趋势中汇总命中、非命中和调用覆盖率。Router Operation 的用量详情按调用分页展示已上报 Token 分项。Chat 与旧 Run 的报表沿用相同的缓存读取归一规则，单会话区分明确零值、已确认部分和未知。任务信息卡显示 Task 累计执行耗时，汇总全部已启动 Operation 的开始至结束时间，运行中的 Operation 计至查询时刻，排除排队与轮次间空闲，不受分页影响。Task 时间线按事件序号展示跨轮次记录，支持搜索和分页。公开 Events 仍不返回原始模型请求、工具参数或工具结果及模型思考；管理员详情沿用鉴权与租户、Key 归属检查，按需读取经脱敏的 History 事件原文、跨 Operation Handoff 节点及逐次 LLM 请求 Context，不新增敏感数据持久化，不将诊断投影或缺失数据伪装为真实请求。Chat 与 Integration 继续使用已有会话执行轨迹。

### MCP 自动更新

- 启用的 Server 默认每 6 小时检查，保留启动、工具变更通知和手动同步。管理员可按 Server 关闭自动检查、开启敏感参数继承。仅复用同一连接下经审核、映射一致的顶层字符串参数规则。无法确认时保留未审核状态。
- 每把 Router Key 按 Server 选择固定（存量默认）、跟随指定工具或跟随全部工具。全部模式明确授权未来新增工具，包括写入和删除。指定模式只保留仍存在的已选工具。授权为空、不兼容、凭据无法安全迁移或并发冲突时保留旧绑定。已受理 Operation 使用原快照。
- 验收覆盖同步一次生成含规则的版本、Key 自动跟随与固定隔离、失败重试、凭据作用域和历史兼容。
