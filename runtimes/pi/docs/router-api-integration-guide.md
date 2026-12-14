# Router API 接入指南

适用对象为监控平台的后端开发与联调人员。本文以 2026-11-24 实测的 Router V1 开发环境为准。示例 ID、输入和凭据占位符仅供演示。

## 1. 联调地址与认证

| 项目 | 地址或约定 |
| --- | --- |
| Base URL | `http://10.113.114.88:8768` |
| API 前缀 | `/api/aaas/v1` |
| 在线接口文档 | `http://10.113.114.88:8768/api/aaas-docs/` |
| 公开 OpenAPI JSON | `http://10.113.114.88:8768/api/aaas-docs/v1/public/openapi.json` |
| 认证 | 所有 API 请求使用 `Authorization: Bearer <Router API Key>` |
| JSON | 写入使用 `Content-Type: application/json`，响应采用 JSON。单次 JSON 请求体上限 96 KiB |

监控平台的调用进程需要能路由到上述私网地址并连接 TCP 8768。入口不设来源 IP 白名单。当前使用 HTTP，真实凭据仅通过受信任的局域网传输。Bash 示例应在监控平台实际调用节点上运行，以检查该节点的路由和防火墙。建议从后端调用，以便在服务端保管密钥。

Key 由 Agent 平台方签发，建议为监控平台独立签发并启用 Router 专用 Key。调用方保管 Key，创建、追加、查询、发现和取消均使用原 Key。旧 Integration Token 不能替代 Router API Key。双入口 Key 进行创建或追加时必须发送 `X-Router-Capability-Scope: router`，查询 Router 的 MCP 授权时也发送该头。Router 专用 Key 可省略该头。Task、Operation、事件查询和取消按原 Key 校验归属。

响应成功时为 `{"data":{...},"requestId":"..."}`，MCP 列表的 `data` 为数组。失败时为 `{"error":{"code":"...","message":"...","requestId":"...","retryable":false}}`。可传 `X-Request-Id` 关联日志。发生异常时保留响应的 `requestId` 及已返回的业务 ID，凭据不应进入日志。

## 2. 执行模型与状态

Task 表示一组连续输入。创建 Task 受理首个 Operation，追加输入受理下一轮 Operation。同一 Task 的 Operation 串行执行，每轮使用该轮受理的输入和能力。

| 对象 | 状态 | 含义 |
| --- | --- | --- |
| Task | `active` | 有排队、执行或仍占用的轮次 |
| Task | `idle` | 当前没有待执行或占用的轮次，可以追加 |
| Task | `canceled` | 已永久关闭，可继续查询。取消后可能仍在清理 |
| Operation | `queued` | 已受理，等待执行 |
| Operation | `running` | 正在执行 |
| Operation | `completed` | 已成功结束，从 `result` 读取业务文本 |
| Operation | `failed` | 已失败，读取 `error.code` |
| Operation | `canceled` | 已取消，读取 `cancel_reason` |

HTTP 201/202 表示受理。保存响应中的 `operation_id`，按约 2 秒起步轮询 Operation GET。HTTP 200 表示查询成功，实际执行结果以 `data.status` 为准。终态为 `completed`、`failed`、`canceled`。客户端停止轮询不等于取消。需要放弃整个 Task 时调用取消接口。

## 3. 六个核心接口

### 3.1 创建 Task

**POST `/api/aaas/v1/tasks` · HTTP 201**

必传 `Idempotency-Key`。正文的 `prompt` 为首轮普通用户输入，含至少一个非空白字符，长度 1–48,000 个 UTF-16 代码单元。`mcp_servers` 和 `credentials` 可选，规则见第 5 节。

```json
{"prompt":"记住接入验收代号 ROUTER-47，仅回复 OK。","mcp_servers":[]}
```

```json
{
  "data": {
    "task_id": "10000000-0000-4000-8000-000000000001",
    "status": "active",
    "operation_id": "20000000-0000-4000-8000-000000000001",
    "operation_status": "queued",
    "ordinal": 1,
    "duplicate": false
  },
  "requestId": "example-create"
}
```

`task_id` 用于追加、查询和取消。`operation_id` 用于轮询。`ordinal` 为该轮在 Task 内从 1 开始的序号。`status` 和 `operation_status` 是受理响应里的初始值，`duplicate` 表示复用了先前受理记录。

### 3.2 追加输入

**POST `/api/aaas/v1/tasks/{task_id}/inputs` · HTTP 202**

必传此轮的 `Idempotency-Key`。正文的 `input` 限制与 `prompt` 相同。可按轮指定 `mcp_servers` 与 `credentials`。返回新的 `operation_id`，轮询该 ID。

```json
{"input":"请只回复先前的接入验收代号。","mcp_servers":[]}
```

```json
{
  "data": {
    "task_id": "10000000-0000-4000-8000-000000000001",
    "operation_id": "20000000-0000-4000-8000-000000000002",
    "operation_status": "queued",
    "ordinal": 2,
    "duplicate": false
  },
  "requestId": "example-append"
}
```

### 3.3 查询 Task

**GET `/api/aaas/v1/tasks/{task_id}?limit=1` · HTTP 200**

无请求正文。`limit` 范围 1–200，默认 50。`after` 使用上页返回的 `next_cursor`，请原样传回。Operation 列表按序号升序，`next_cursor` 为字符串或 null，`has_more` 为当前是否有下一页。

```json
{
  "data": {
    "id": "10000000-0000-4000-8000-000000000001",
    "status": "idle",
    "cleanup_status": "none",
    "cleanup_reason": null,
    "latest_result": {
      "operation_id": "20000000-0000-4000-8000-000000000002",
      "result": "\n\nROUTER-47"
    },
    "latest_operation": {
      "id": "20000000-0000-4000-8000-000000000002",
      "status": "completed",
      "error": null
    },
    "operations": [
      {
        "id": "20000000-0000-4000-8000-000000000001",
        "sequence": 1,
        "status": "completed",
        "duplicate": false
      }
    ],
    "usage": {
      "complete": true,
      "known_totals": {
        "total_tokens": 1710,
        "input_tokens": 1591,
        "output_tokens": 119
      },
      "unknown_operations": 0
    },
    "next_cursor": "1",
    "has_more": true
  },
  "requestId": "example-task"
}
```

`latest_operation` 指最近受理的一轮，`latest_result` 指最近成功的一轮，无对应记录时为 null。二者及 `usage` 独立于当前分页。列表项的 `duplicate` 固定为 false。未永久取消时 `cleanup_status` 为 `none`。已取消且仍在清理时为 `pending`，清理结束为 `completed`。`cleanup_reason` 仅在取消后等候释放时提供，其余为 null。

### 3.4 查询 Operation

**GET `/api/aaas/v1/operations/{operation_id}` · HTTP 200**

无请求正文，使用创建或追加返回的 ID。

```json
{
  "data": {
    "id": "20000000-0000-4000-8000-000000000001",
    "task_id": "10000000-0000-4000-8000-000000000001",
    "sequence": 1,
    "status": "completed",
    "input": "记住接入验收代号 ROUTER-47，仅回复 OK。",
    "result": "\n\nOK",
    "error": null,
    "cancel_reason": null,
    "progress": null,
    "usage": {
      "complete": true,
      "total_tokens": 780,
      "input_tokens": 741,
      "output_tokens": 39
    },
    "queued_at": "2026-11-24T06:50:10.151Z",
    "started_at": "2026-11-24T06:50:10.181Z",
    "ended_at": "2026-11-24T06:50:10.923Z"
  },
  "requestId": "example-operation"
}
```

`input` 是该轮输入，`sequence` 是该轮序号。`result`、`error`、`cancel_reason`、`progress` 可为 null。失败的 `error` 为 `{"code":"..."}`。进度对象固定包含 `stage` 和 `updated_at`，还可能包含 `stage_at`、`tools_completed`、`tools_total`。时间使用 ISO 8601，尚未开始或结束时相应时间可为 null。只有成功终态的 `result` 应作为最终业务结果。

### 3.5 查询公开事件

**GET `/api/aaas/v1/tasks/{task_id}/events?limit=2` · HTTP 200**

无请求正文。分页参数同 Task，但游标属于事件流，不与 Task 分页游标混用。按 `sequence` 升序返回。序号及游标用十进制字符串表示，可能跳号，勿转换为 JavaScript Number。翻页使用返回的 `next_cursor`。持续拉新时，即使当页 `has_more:false`，也应保存最后已消费事件的 `sequence`，下一次用它作为 `after`。

```json
{
  "data": {
    "events": [
      {
        "sequence": "1",
        "operation_id": null,
        "schema_version": 1,
        "created_at": "2026-11-24T06:50:10.151Z",
        "type": "task.created",
        "payload": {}
      },
      {
        "sequence": "3",
        "operation_id": "20000000-0000-4000-8000-000000000001",
        "schema_version": 1,
        "created_at": "2026-11-24T06:50:10.151Z",
        "type": "operation.accepted",
        "payload": {}
      }
    ],
    "next_cursor": "3",
    "has_more": true
  },
  "requestId": "example-events"
}
```

`operation_id` 对 Task 级事件可为 null。`schema_version` 是事件数据版本。`payload` 随类型变化。

| 事件类型 | payload |
| --- | --- |
| `task.created`、`operation.accepted`、`operation.queued`、`operation.started`、`task.cleanup_completed` | `{}` |
| `operation.progress` | 与 Operation 进度对象字段相同 |
| `operation.completed` | 可含 `result` |
| `operation.failed` | `{"error":{"code":"..."}}` |
| `operation.canceled`、`task.canceled` | 可含 `reason` |
| `context.committed` | `{"sequence":"..."}` |

公开事件不包含模型思考、原始工具输入、原始工具结果或凭据。业务结果请以 Operation GET 为准。

### 3.6 取消 Task

**POST `/api/aaas/v1/tasks/{task_id}/cancel` · HTTP 200**

正文可省略，或传 `{}`。可选 `reason` 长度 1–2,000 字符，无需 `Idempotency-Key`。

```json
{"reason":"接入文档验收完成"}
```

```json
{
  "data": {
    "task_id": "10000000-0000-4000-8000-000000000001",
    "status": "canceled",
    "canceled_at": "2026-11-24T06:50:12.732Z",
    "cleanup_pending": false
  },
  "requestId": "example-cancel"
}
```

取消永久关闭 Task，已经完成的 Operation 保留。`cleanup_pending:true` 表示执行资源尚未释放，可继续查询 Task 的 `cleanup_status`。重复取消返回原 `canceled_at` 和当前清理状态。公开取消事件使用 `USER_CANCELED`，不回显自定义说明。对已取消 Task 提交新的追加请求返回 `409 TASK_CANCELED`。

## 4. 幂等、失败和超时

创建和追加的 `Idempotency-Key` 去除首尾空白后长度为 1–200。创建按 Key 隔离，追加按 Key 与 Task 隔离。两种写入各有独立作用域。

- 网络超时、连接中断或 5xx 后，如果需要重试同一次写入，保留原请求正文及原幂等键。正文包括本轮的凭据及 MCP 选择。重复受理返回原 ID 和 `duplicate:true`，创建仍为 201，追加仍为 202。受理包络仍显示初始状态，应 GET 查询实际状态。
- 同一作用域内用同键发送不同内容，返回 `409 IDEMPOTENCY_CONFLICT`。新业务动作使用新键。补发一轮已失败的执行属于新动作，先确认 Task 未取消。
- 排队默认预算 1 小时，常规执行预算最多 300 秒，凭据窗口可更早到期。凭据窗口由平台配置，最高 30 分钟，无续期接口。HTTP 请求超时和 Operation 执行超时分别处理。
- 前序失败会取消当时已排队的后续轮次，取消原因为 `PREDECESSOR_FAILED`。未永久取消的 Task 仍可接收新输入。避免一次排入过多依赖前序结果的轮次。

| HTTP | error.code | 调用方处理 |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | 检查 JSON、UUID、分页、正文和必填头 |
| 400 | `MISSING_CREDENTIAL`、`INVALID_CREDENTIAL` | 对照本轮选中 Server 的凭据要求。删除多传或无效的条目 |
| 401 | `UNAUTHORIZED` | 检查 Bearer Key 是否匹配、启用和有效 |
| 403 | `CAPABILITY_SCOPE_REQUIRED`、`CAPABILITY_UNAVAILABLE` | 检查范围头、Key 授权和所选 Server。配置失效时联系平台方 |
| 404 | `TASK_NOT_ACCESSIBLE`、`OPERATION_NOT_ACCESSIBLE` | 检查原 Key 与 ID |
| 404 | `NOT_FOUND` | 检查路径。MCP 详情还需核对 Server 是否在当前 Key 范围内 |
| 409 | `IDEMPOTENCY_CONFLICT`、`TASK_CANCELED` | 按上面的幂等和取消规则处理 |
| 409 | `CONFLICT` | 发现查询出现并发冲突，可退避后重查 |
| 413 | `PAYLOAD_TOO_LARGE` | 缩短 JSON。若网关先拒绝，响应可能为非 JSON |
| 422 | `CREDENTIAL_WINDOW_EXPIRED` | 等待前序结束，确认本轮凭据窗口后再提交 |
| 429 | `QUEUE_FULL` | 追加等待队列已满，等有空位后继续 |
| 500 | `INTERNAL` | 退避重试并保留 `requestId`。同一次写入复用原幂等键 |

```json
{
  "error": {
    "code": "TASK_CANCELED",
    "message": "Task 已永久取消",
    "requestId": "example-after_cancel",
    "retryable": false
  }
}
```

HTTP 200 查询到 Operation 失败时，按执行错误码处置。常见执行错误包括 `QUEUE_TIMEOUT`、`EXECUTION_TIMEOUT`、`CREDENTIAL_EXPIRED`、`MCP_AUTH_FAILED`、`MCP_RESULT_BLOCKED`、`CONTEXT_BUDGET_EXCEEDED`、`EXECUTION_NOT_AUTHORIZED`、`INVALID_CAPABILITY_SNAPSHOT`、`EXECUTION_INTERRUPTED`、`EXECUTION_CLEANUP_UNCONFIRMED`、`EXECUTION_FAILED`、`SANDBOX_UNAVAILABLE` 和 `SANDBOX_START_FAILED`。超时先查原轮状态，凭据错误先更新凭据，授权或执行环境错误交平台方排查。公开错误包络中的 `retryable` 主要标示 5xx。429 即使为 false，也可按排队规则稍后重试。

## 5. MCP 选择和业务凭据

同一 Key 先调用 **GET `/api/aaas/v1/mcp-servers`**，再调用 **GET `/api/aaas/v1/mcp-servers/{server_id}`**。两条均返回 HTTP 200，使用与写入一致的能力范围。

- 列表的 `data` 为数组，元素含 `server_id`、`name`、`description`、`revision`、`tool_count`、`authentication`、`credential_requirements.tool_credential`。
- 详情还含 `tools`（工具名、描述及公开 `input_schema`）和 `required_credentials`（凭据 ID、范围、是否必须，部分条目有工具名和参数名）。`authentication` 描述平台如何连接 Server。连接凭据由平台配置。
- `mcp_servers` 省略时选该 Key 有效范围内全部 Server，`[]` 禁用本轮 MCP，非空数组只选列出的已授权 Server，最多 8 项。选择 Server 后，模型根据输入决定是否调用其中的授权工具。想做纯模型验收，请同时确认 Key 未授权本地工具。
- 对所有已选且要求业务凭据的 Server，可由管理员在 Key 的 MCP 配置中预先填写工具业务凭据。调用方此时可以省略 `mcp_servers` 和 `credentials`。如需为本轮指定身份，通过 `credentials.servers[server_id].tool_credential` 传值并优先使用。未配置托管凭据时，每轮仍需传值。Server Revision 变更后需要重新配置托管凭据。每个值长 4–4,096 字符，无需凭据的 Server 不传条目。不要把凭据写入 `prompt`、`input`、工具公开参数、幂等键或日志。
- Router 单次 MCP 返回按序列化 JSON 的 UTF-8 字节数检查，上限为 256 KiB。超限返回 `MCP_RESULT_BLOCKED`。历史恢复单次预算为 64 KiB。

列表成功示例（当前 Key 无 MCP 授权）。

```json
{"data":[],"requestId":"example-mcp-list"}
```

详情成功示例（虚构 Server 与工具）。

```json
{
  "data": {
    "server_id": "mcp_00000000-0000-4000-8000-000000000001",
    "name": "监控告警查询",
    "description": null,
    "revision": 1,
    "tool_count": 1,
    "authentication": "bearer",
    "credential_requirements": {"tool_credential": true},
    "tools": [
      {
        "name": "get_alert",
        "description": "查询告警详情",
        "input_schema": {
          "type": "object",
          "required": ["alert_id"],
          "properties": {"alert_id": {"type": "string"}}
        }
      }
    ],
    "required_credentials": [
      {"credential_id": "alert_token", "scope": "tool", "tool_name": "get_alert", "parameter": "authToken", "required": true}
    ]
  },
  "requestId": "example-mcp-detail"
}
```

创建带凭据的请求正文示例。追加输入时将 `prompt` 改为 `input`。

```json
{
  "prompt": "查询示例告警 AL-2048 的状态，并给出下一步建议。",
  "mcp_servers": ["mcp_00000000-0000-4000-8000-000000000001"],
  "credentials": {
    "servers": {
      "mcp_00000000-0000-4000-8000-000000000001": {
        "tool_credential": "<从监控业务系统安全获取的凭据>"
      }
    }
  }
}
```

## 6. Usage 口径

Operation 的 `usage` 汇总该轮服务端已归集的模型调用用量。`complete:false` 表示尚未完整归集，已知的部分计数仍可能返回。值为 null 表示未知，0 表示已知零值。`input_tokens`、`output_tokens` 和 `total_tokens` 取 Provider 适配后的计数。缓存分项不在公开 Usage 中单列，部分 Provider 的 `total_tokens` 会包含已从 `input_tokens` 单列处理的缓存用量，因此请直接消费 `total_tokens`，不要用输入加输出重算。

Task 的 `usage.known_totals` 累加该 Task 各轮已知的计数，独立于分页。无已知统计的维度可缺省。`unknown_operations` 是未完整采集用量的轮数，为零时 `complete:true`。失败和取消的 Operation 也可能已消耗模型用量。Usage 是统计数据，不代表价目或账单金额。

## 7. 可直接运行的 curl 接入示例

使用 Bash、支持 `--fail-with-body` 的 curl、jq 和 uuidgen。脚本默认访问本指南的局域网地址。运行时按提示输入 Key，也可由密钥管理系统注入 `ROUTER_API_KEY`。示例会新建一个测试 Task，完成两轮后取消它。若中途网络失败，请使用脚本输出的原幂等键和原正文重试同一次写入。重新运行整个脚本会创建另一个测试 Task。

```bash
#!/usr/bin/env bash
set -euo pipefail

BASE_URL=${ROUTER_BASE_URL:-http://10.113.114.88:8768}
BASE_URL=${BASE_URL%/}
API="$BASE_URL/api/aaas/v1"
if [[ -z "${ROUTER_API_KEY:-}" ]]; then
  read -rsp 'Router API Key: ' ROUTER_API_KEY
  printf '\n' >&2
fi
[[ -n "$ROUTER_API_KEY" ]] || { printf 'Router API Key 不能为空\n' >&2; exit 1; }

request() {
  local method=$1 url=$2 json=${3:-} idempotency=${4:-}
  local -a args=(--silent --show-error --fail-with-body --connect-timeout 5 --max-time 20 --noproxy 10.113.114.88
    --request "$method" --header @- --header 'Accept: application/json'
    --header 'X-Router-Capability-Scope: router')
  if [[ -n "$json" ]]; then
    args+=(--header 'Content-Type: application/json' --data-binary "$json")
  fi
  if [[ -n "$idempotency" ]]; then
    args+=(--header "Idempotency-Key: $idempotency")
  fi
  local body
  if ! body=$(curl "${args[@]}" "$url" <<< "Authorization: Bearer $ROUTER_API_KEY"); then
    printf '%s\n' "$body" >&2
    return 1
  fi
  printf '%s\n' "$body"
}

poll_operation() {
  local id=$1 body status i
  for ((i=0; i<90; i++)); do
    body=$(request GET "$API/operations/$id") || return 1
    status=$(jq -er '.data.status' <<< "$body") || return 1
    case "$status" in
      queued|running) sleep 2 ;;
      completed) jq '.data | {status,result,usage}' <<< "$body"; return ;;
      failed|canceled) jq '.data | {status,error,cancel_reason,usage}' <<< "$body" >&2; return 1 ;;
      *) printf '未知 Operation 状态 %s\n' "$status" >&2; return 1 ;;
    esac
  done
  printf '停止本地轮询，可继续查询 Operation %s\n' "$id" >&2
  return 1
}

CREATE_KEY="router-create-$(uuidgen)"
CREATE_BODY='{"prompt":"请记住接入测试代号 ROUTER-47，然后只回复 OK。","mcp_servers":[]}'
printf '创建幂等键 %s\n' "$CREATE_KEY" >&2
created=$(request POST "$API/tasks" "$CREATE_BODY" "$CREATE_KEY")
TASK_ID=$(jq -er '.data.task_id' <<< "$created")
FIRST_OP=$(jq -er '.data.operation_id' <<< "$created")
printf 'Task %s，首轮 Operation %s\n' "$TASK_ID" "$FIRST_OP" >&2
poll_operation "$FIRST_OP"

APPEND_KEY="router-append-$(uuidgen)"
APPEND_BODY='{"input":"请只回复首轮的接入测试代号。","mcp_servers":[]}'
printf '追加幂等键 %s\n' "$APPEND_KEY" >&2
appended=$(request POST "$API/tasks/$TASK_ID/inputs" "$APPEND_BODY" "$APPEND_KEY")
SECOND_OP=$(jq -er '.data.operation_id' <<< "$appended")
printf '追加 Operation %s\n' "$SECOND_OP" >&2
poll_operation "$SECOND_OP"

request GET "$API/tasks/$TASK_ID?limit=10" | jq .
request GET "$API/tasks/$TASK_ID/events?limit=10" | jq .
request POST "$API/tasks/$TASK_ID/cancel" '{"reason":"接入测试完成"}' | jq .
```

## 8. 交接所需信息

纯模型接入需要 Base URL、Router API Key、本文及监控平台对 TCP 8768 的可达性。无需另发模型 ID、Task ID 或 Operation ID，后二者由受理接口返回。若业务需要 MCP，平台方还需明确授权哪些 Server 和工具，并说明业务凭据向哪个系统获取、适用范围和有效期。Server ID、工具公开 Schema 和凭据要求可通过发现接口读取。真实业务凭据用独立安全渠道处理。

平台签发监控平台专用 Key 时需启用 Router 直接能力，选择一款可用模型，按需授权 MCP Server、修订和最小工具白名单，核对敏感参数映射及平台侧连接凭据，并确认排队与凭据窗口。只读监控场景默认不授权本地工具或写入型工具。Key 经安全渠道交付。
