# AaaS V1 技术契约草案

本文件是 Plan 的设计草案，字段和路径供实施细化；既有接口以原契约为准，不被本草案替换。所有示例均为占位符，不含真实密钥。

**旧 API Key 创建入口已退役。** 有效 Key 调用 `POST /api/aaas/v1/runs` 返回 `410 LEGACY_RUN_CREATION_RETIRED`，含原幂等键的重投。新任务使用 [Router V1](../002-router-v1/contracts.md)。下文关于创建的旧语义作为历史记录，已有 Run 的查询、取消与 Usage 继续可用。

> **实施状态（2026-11-12）**：本草案已按此表落地，落地过程的实现差异记录如下，供独立复审。本文档仍是设计依据，不代表验收结论。
>
> - 新增 `PUT /api/admin/v1/aaas/keys/platform-configuration`：绑定已发布的平台配置版本并登记 Tool 参数凭据映射。Plan 要求"提供平台侧默认执行配置的绑定"，草案表格只列了 Key 管理，未列该动作，故按 Plan 补一个管理员动作；它不扩大业务接入方的接口面。
> - 2026-11-17 调整：取消 Key 侧 MCP Server 授权（原 `/{key_id}/grants` 接口与授权表已移除）。Server 范围只由执行配置定义，实际使用由任务的 `mcp_servers` 选择在配置范围内确定；此前授权过的 Key 不再有每 Key 白名单。
> - 2026-11-18 调整：MCP 查询拆为列表与详情。列表不再返回 `tools`/`input_schema`/逐工具凭据明细，改为返回概要与 `tool_count`；完整工具快照按 `server_id` 单独查询。两条路径共用有效配置解析与隔离；仓库内无生产调用方依赖旧列表的 `tools` 字段，故不设兼容开关，调用方改用详情接口。
> - 平台注册的 Tool 参数映射存放在 `aaas_platform_configuration.credential_bindings`（`mcpServerId`/`toolName`/`parameter`/`credentialId`），而不是复用 `orchestration_integrations.settings.bindings`；原因是 Key 载体是内部对象，业务的扁平凭据名不应成为平台映射的来源。
> - 连接凭据的 `credential_id` 固定为 `connection`，由平台约定，不接受调用方自定义。
> - 请求体不接受 `input`；`task_id` 只做业务关联，不作为幂等键，也不参与任务内容。
> - 新入口 OpenAPI 单独发布在 `/api/aaas-docs/v1/openapi.json`，旧 `/api/aaas-docs/openapi.json` 的三条 Integration Token 路径保持不变。

| 调用 | 建议路径 | 主要行为 |
| --- | --- | --- |
| 已退役的创建入口 | POST /api/aaas/v1/runs | 有效 Key 返回 410，新任务使用 POST /api/aaas/v1/tasks |
| 查询 Run | GET /api/aaas/v1/runs/{run_id} | 按逻辑 Key ID 过滤，返回状态、结果、错误及 task_id；其他 Key 与不存在的 Run 使用相同不可访问响应 |
| 取消 Run | POST /api/aaas/v1/runs/{run_id}/cancel | 相同归属检查；终态不被改写 |
| 查询 MCP Server 列表 | GET /api/aaas/v1/mcp-servers | 返回执行配置中可用的 Server 概要及实际允许工具数，不含工具明细 |
| 查询 MCP Server 详情 | GET /api/aaas/v1/mcp-servers/{server_id} | 按 ID 返回单个 Server 的冻结工具白名单、公开参数 Schema 和凭据需求 |
| 查询统计 | GET /api/aaas/v1/usage | 仅本 Key 的 Run 状态计数及可用 Usage，明确缺失值；Token 合计为已确认消耗（见下） |
| Key 管理 | /api/admin/v1/aaas/keys | 管理员创建、列出、启用、禁用、撤销、轮换及绑定运行配置；POST `/{key_id}/secret` 供管理员读取可恢复密钥，列表不返回明文 |

管理页面增量（2026-11-17）：管理员可读取平台默认配置的非敏感标识和凭据映射元数据，并通过独立页面管理 Key 及其运行配置。未知或其他租户 Key 返回 404；配置读取接口不返回密钥或凭据值。管理员可按需查看可恢复密钥，危险操作须确认。既有 Key、Run 语义不变；MCP Server 范围仅由执行配置定义，不在 Key 页面设置。

管理页面设计稿增量：列表支持按名称/Key ID 搜索及状态筛选，展示可由接口证实的状态和创建时间；默认执行配置独立于 Key。创建仅调用创建接口并选择可选运行配置，不再设置 Server 授权。缺少最近使用时间等数据时不虚构，配置目录失败不得阻塞 Key 创建。

2026-11-17 调整：Key 创建和认证不依赖平台默认配置或内部载体；仅首次受理新 Run 时校验平台配置及凭据并在事务中按需创建独占载体。已有幂等重投先于当前配置校验。

Key 配置关联（2026-11-17 定稿）：Key 有三种关联模式，管理员按配置名称而非历史版本 ID 操作。`platform`＝跟随平台默认配置的生效版本；`configuration`＝跟随指定编排配置的生效版本（管理员通过 `GET /api/admin/v1/aaas/keys/configurations` 按名称选择）；`version`＝固定历史版本，仅用于兼容已有绑定，不再向普通用户暴露。每份编排配置持有显式的 `active_version_id` 生效指针，与"最新发布版本"区分，可切换/回退；`PUT /configurations/current` 保存时原子更新该指针（若该配置为平台默认则同步平台绑定），只影响跟随该配置的 Key 的新 Run。版本解析优先级为：固定版本 > Key 指定配置的生效版本 > 平台默认配置的生效版本；已受理 Run 仍用冻结快照。已有固定版本 Key 不静默清除，管理页显示其当前模式/配置名/生效版本/工具数，并提供显式转换为 platform 或 configuration 的操作。`GET /api/admin/v1/aaas/keys/platform-configuration/versions` 与旧的仅传 `orchestration_version_id` 的关联接口保留兼容。

独立配置管理：管理员使用 `/api/admin/v1/orchestration/configurations` 创建、列出、读取配置，用 `/{id}/draft` 写入编辑内容并按草稿修订检查并发，用 `/{id}/versions` 发布和读取版本。发布复用编排版本编译及不可变存储，不创建 Integration。新增 `PUT /configurations/current`：在一个事务内写入草稿（或新建配置）、发布新版本、按该版本校验并登记工具凭据映射、把平台默认指向新版本；失败整体回滚，不产生"已发布未生效"中间态。AaaS 页面使用请求 Prompt，不要求输入固定任务 Prompt；已受理 Run 保持冻结版本与能力快照。前端交互（2026-11-17 初版）：不暴露独立的"保存草稿"步骤；新建配置时一次提交完成创建与首次发布，编辑已有配置时先写入当前编辑内容再发布新版本，草稿接口作为发布前的内部写入机制保留。

保存即生效调整（2026-11-17）：管理界面只呈现一份「当前执行配置」，编辑后点击保存即通过上述 `apply` 接口原子生效；不对用户暴露版本列表、发布动作与切换默认动作。版本仍在内部生成且不可变，凭据映射按新版本登记，Key 不逐 Key 选择版本，统一使用平台当前配置。在途 Run 仍按受理时冻结的能力快照执行，新保存只影响之后受理的 Run。原分步接口（`/{id}/draft`、`/{id}/versions`、`platform-configuration`、`versions/{id}/credential-bindings`）保留供兼容，不在主管理界面暴露。

平台上下文预算上限（2026-11-17）：RuntimeSpec `contextPolicy.maxContextTokens` 的平台上限由 100000 调整为 256000，默认值仍为 100000；`toolResultMaxBytes` 上限保持 65536。上限提高向后兼容：已发布版本存储的是具体预算数值，仍满足新上限；实际生效窗口为 `min(模型窗口, maxContextTokens)`。

管理界面（2026-11-17）：「AaaS API Key」与「AaaS 执行配置」为侧栏同组下的两个独立入口，执行配置不再作为 Key 列表 Tab，也不显示 Key 统计。执行配置页只展示一份「当前配置」的真实标识与能力信息（未配置时为空状态），不呈现配置列表、版本列表或发布/切换默认动作；版本对用户隐藏。编辑界面仅提供后端实际支持且纳入版本快照的字段（名称、模型与推理参数、MCP 工具白名单、Skills、上下文策略）；不提供描述、Temperature/Token 上限、执行超时或固定 System Prompt 等无契约字段。MCP 能力按 Server 勾选，不再逐工具展开：选中 Server 时把该 Server 当前修订的全部工具名写入白名单；历史草稿或发布版本中按工具粒度保存的白名单仍按原样读取与发布，不被静默改写。点击保存即对当前配置生效并生成不可变内部版本，明确仅影响之后受理的新 Run；已受理任务保留其冻结快照。展示字段由配置详情或版本快照按需派生，读取失败时省略而非伪造。

统计口径补充：Token 合计为 provider 已确认消耗，包含失败、取消及不完整 Turn 中已有可靠 Usage 的调用；未上报的 Token 保持未知、不填 0，合计不等于全部实际消耗。`covered_runs`、`status` 仍按原有完整覆盖规则判定，与合计互相独立。逐次 `promptTokens`、`callIndex`、`status`、`usageReported`、`partial` 的定义与口径以 `runtimes/pi/packages/protocol/src/admin-workbench-conversations.ts` 及 Session Usage 接口 notes 为准，本表不复制字段说明。逐次 `timing`、`generationMs`、`observedOutputTps` 是 Runtime 客户端观察指标，不是模型内部纯推理 TTFT/TPS；不可得时保持未知。

提交体示意（具体上限沿用现有校验，字段草案供设计审阅）：

```json
{
  "prompt": "本次完整任务要求",
  "task_id": "business-reference",
  "mcp_servers": ["mcp_12345678-1234-1234-1234-123456789abc"],
  "credentials": {
    "servers": {"mcp_12345678-1234-1234-1234-123456789abc": {"connection": {"credential_id": "connection", "value": "<secret>"}}},
    "tools": {"mcp_12345678-1234-1234-1234-123456789abc": {"lookup": {"account_token": "<secret>"}}}
  }
}
```

`prompt` 为非空完整任务要求，仅覆盖本 Run 的系统提示词，不修改共享配置或扩大权限；新接口 V1 只使用此输入方式。所有权限和安全约束由服务端强制，不依赖被覆盖的系统提示词；旧入口的 `prompt`/`input` 语义保持不变。`task_id` 可选，仅用于业务关联；`mcp_servers` 可选，在平台执行配置范围内选择本次 Server，省略表示使用配置中全部已配置且可用的 Server，空数组表示不启用 MCP。省略时配置后续新增的 Server 可能影响新请求并增加必需凭据；固定列表或空数组避免自动纳入新增 Server，但列表中的 Server 未在配置中或不可用会被拒绝。有效集合为平台执行配置 Server ∩ registry 可用 ∩ 本次选择，不按 Key 授权。查询返回的平台凭据要求确定 credential ID；工具映射只能由平台配置，调用方不能指定敏感参数名或认证方式。对于有效 Server 及其全部有效工具，配置为必需的凭据均需提交；未使用的有效工具也不例外。无效、缺失、重复或超出配置范围的凭据与映射均在创建 Run 前拒绝。连接认证失败标记 Run 失败；新接口不读取平台 MCP secret。公开 Schema 不包含敏感参数，凭据要求单独返回。

规范化比较覆盖请求所有业务内容及凭据，按逻辑 Key ID 隔离；同键同请求返回原 Run，不同请求 409。摘要版本化，旧密钥可用于重投验证；同请求重投在当前 Key 鉴权后优先匹配原记录，不重新验证当前配置。本阶段不设记录自动失效期。输入持久化前检查 prompt、task_id 等字段是否含已知凭据原文及支持的编码，命中即拒绝且不创建 Run；不能保证识别任意变形。平台不主动向模型或无关工具提供凭据，不在日志、错误或公开事件中记录凭据；对 MCP 返回内容中的已知凭据原文及支持的编码进行检查，不保证识别任意变形。V1 面向内部可信项目，不新增人工审核流程。

共享查询和取消路径根据互斥凭据前缀分流，认证失败不得回退；Key 和 Integration 使用各自强制的归属方法，事务锁与更新均携带对应所有者。新 Key 不能访问旧任务或其他 Key 任务，旧 Token 不能访问新任务；无权与不存在使用相同响应。旧 Integration Token、路径、历史数据和输入行为不变。
