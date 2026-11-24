# Agent 任务 API 接入说明

Router V1 中文开发者文档位于 `/api/aaas-docs/`，包含快速开始、六个核心接口和两个 MCP 发现接口。本次联调地址为 `http://10.113.114.88:8768/api/aaas-docs/`。监控平台接入请使用 [Router API 接入指南](./router-api-integration-guide.md)。

OpenAPI JSON 位于 `/api/aaas-docs/v1/public/openapi.json`，Key 管理文档位于 `/api/aaas-docs/v1/openapi.json`。

## API Key 与 Router V1

新任务使用 [Router V1](../../../specs/002-router-v1/contracts.md)。在「接入管理 → API Key」签发 Key 并设置直接能力，调用时使用 `Authorization: Bearer <API Key>`。Key 创建或轮换时返回明文，请妥善保管。

Router Key 的上下文管理默认使用 `refold-pi/v2`（ReFold + Handoff）。可改为 `handoff-only/v1`。每次 Operation 受理时冻结配置，历史已冻结的 V1 仍可查看。

| 调用 | 方法与路径 |
| --- | --- |
| 创建 Task | `POST /api/aaas/v1/tasks` |
| 追加输入 | `POST /api/aaas/v1/tasks/{task_id}/inputs` |
| 查询 Task、Operation 与事件 | 见 [Router 契约](../../../specs/002-router-v1/contracts.md) |
| 查询 MCP Server 概要 | `GET /api/aaas/v1/mcp-servers` |
| 查询 MCP Server 的工具与凭据要求 | `GET /api/aaas/v1/mcp-servers/{server_id}` |

发现接口按 Key 的有效能力筛选 Server 与工具。双入口 Key 通过 `X-Router-Capability-Scope: router` 查看 Router 能力。详情返回公开工具 Schema 和凭据要求，实际凭据每次随 Router 请求提交。

## Integration Token 接入

Integration 的 OpenAPI JSON 位于 `/api/aaas-docs/openapi.json`。

### 接入信息

平台方提供可达的 `BASE_URL`、`INTEGRATION_ID` 和 `INTEGRATION_TOKEN`。Token 仅存放在接入方后端，单独安全交付；局域网跨机器时使用平台局域网地址，不能使用 127.0.0.1。

### 1. 下发任务

```http
POST {BASE_URL}/api/aaas/v1/integrations/{INTEGRATION_ID}/runs
Authorization: Bearer {INTEGRATION_TOKEN}
Idempotency-Key: <本次任务唯一标识>
Content-Type: application/json
```

```json
{
  "prompt": "你是告警研判 Agent，只使用平台已配置的 MCP 工具核对本次工单相关证据。\n工单 TK001：设备持续连接超时，请分析原因。\n请给出事件核验、影响范围、原因分析和数据说明，输出本次研判结论；不要编造工具结果。",
  "credentials": {"authToken": "<本次工具调用的业务密钥>"}
}
```

- `prompt`：本次任务的完整 Prompt，包含分析要求、任务内容和输出要求；必须为非空白字符串，最长 48000 字符。它覆盖编排配置的默认系统提示词，只对本次 Run 生效，不会修改平台配置，也不能扩大模型或工具权限。是否查询和调用哪些工具由 Prompt 与模型决定，平台不自动按业务 ID 查询。总请求体不超过 96 KiB。
- `credentials.authToken`：独立提供工具业务密钥，可按任务变化，不提供用户名映射。无需传有效期，平台内部默认授权 30 分钟；这不会延长下游密钥本身的有效期。未配置任务凭据映射时可省略 credentials。
- 可选 `external_ref: {"type":"ticket","id":"TK001"}` 仅作业务关联，不会自动拼入任务消息。
- 可选 `metadata` 是平台追踪用 JSON 对象，序列化后最多 8 KiB，不进入模型上下文；不得包含敏感凭据。系统会拒绝常见敏感字段名和与本次 credentials 相同的值，调用方仍须保证其他字段不含凭据。
- 网络重试使用相同幂等键和完全相同的请求；主动重新执行使用新键。不同内容重复用键返回 409。

平台同时保留 `input` 作为可选的任务数据形式：通用 JSON 对象，作为当前任务消息交给 Agent，与编排配置的默认系统提示词配合，不覆盖系统提示词。`input` 与 `prompt` 必须二选一，同时提供返回 400。一个幂等键不能在不同契约之间复用；历史 Run 保持接受时冻结的语义，不因文档更新而改写。

成功返回 HTTP 202：

```json
{"data":{"run_id":"<任务ID>","status":"queued","duplicate":false},"requestId":"<请求ID>"}
```

### 2. 查询结果

```http
GET {BASE_URL}/api/aaas/v1/runs/{run_id}
Authorization: Bearer {INTEGRATION_TOKEN}
```

建议每隔 2～5 秒查询。状态为 queued（排队）、running（执行）、completed（完成）、failed（失败）、cancelled（取消），后三者停止轮询。

完成响应的关键字段：

```json
{"data":{"run_id":"<任务ID>","status":"completed","result":"LLM最终原文输出","error":null},"requestId":"<请求ID>"}
```

`result` 为字符串，保留 Markdown、换行和空白，不限制报告字段；即使模型输出 JSON，也作为文本返回，由接入方按需解析。未成功时 result 为 null；失败读取 `data.error.code`。当前使用轮询，无 Webhook。

`agent_version` 对新编排版本返回 `orv_<UUID>`，历史 Run 的 `pav_<UUID>` 保持不变。Run 固定接受时的版本，后续发布不改变它的执行配置或结果。

查询结果包含 `external_ref` 和 `metadata`；未提供时为 null。历史记录不会从旧 alarm ID 推断业务关联。同一业务对象可以关联多个独立 Run，不自动继承历史上下文。

### 3. 请求取消

```http
POST {BASE_URL}/api/aaas/v1/runs/{run_id}/cancel
Authorization: Bearer {INTEGRATION_TOKEN}
Content-Type: application/json

{}
```

返回当前 Run，`cancelled` 表示数据库已记录取消且不会接受迟到结果，不表示 Runtime 或外部工具已经停止。平台会向执行进程持续请求中断；已经发生的外部副作用无法撤销。重复取消和取消终态 Run 均返回当前状态，终态不会改变。

联调报错时提供 HTTP 状态码、error.code、requestId、run_id，不发送密钥明文。

## 维护检查

维护者修改 Agent 任务接口后，应核对 `packages/server/src/orchestration/api-documentation.ts`、本说明和实际行为，再运行 `npm run check:aaas-api`。`npm run check` 也包含该检查。检查会比较 `scripts/aaas-contract-hashes.json` 中受关注文件的 SHA-256，并运行契约测试；修改受关注文件时，检查会输出实际哈希，完成复核和相应文档更新后将其填回该文件。该门禁促使每次改动都经过复核，并验证部分关键行为，不能自动证明文字说明或所有间接依赖的语义正确；新增相关实现文件时也应将其加入清单。
