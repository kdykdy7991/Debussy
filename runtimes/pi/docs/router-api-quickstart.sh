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
