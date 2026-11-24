#!/bin/bash
# T050 phase 70: start a SECOND normal-mode instance on port 18870 while the first
# holds the per-tenant Dispatcher lock. This only proves single-instance mutual
# exclusion; it does NOT prove failover or high availability.
set -uo pipefail
DRILL=/tmp/t050-drill
BUILD=/tmp/t050-build
PG_ADMIN_URL="${PG_ADMIN_URL:?export PG_ADMIN_URL='postgresql://<user>:<password>@127.0.0.1:5433/skdy_agent_test'}"
LOG="$DRILL/logs/second-instance.log"
TENANT_ID=$(node -e 'const s=require("/tmp/t050-drill/state.json");console.log(s.tenantId)')
PORT=18870
AGENT_DIR="$DRILL/agent-$PORT"
mkdir -p "$AGENT_DIR" "$DRILL/sessions-$PORT"
cp "$DRILL/agent/models.json" "$AGENT_DIR/models.json"
printf '{}' > "$AGENT_DIR/auth.json"
printf '{}' > "$AGENT_DIR/models-store.json"

export PI_PUBLISHING_ENABLED=true
export PI_DATABASE_URL="${PG_ADMIN_URL%/*}/$(node -e 'console.log(require("/tmp/t050-drill/state.json").database)')"
export PI_REDIS_URL="redis://127.0.0.1:18867"
export PI_BOOTSTRAP_TENANT_ID="$TENANT_ID"
export PI_BOOTSTRAP_TENANT_NAME="t050-drill"
export PI_CONTROL_ADMIN_TOKEN_FILE="$DRILL/keys/admin-token"
export PI_MCP_SECRET_MASTER_KEY="$(cat "$DRILL/keys/master-key.b64")"
export PI_EMBED_SUBJECT_PEPPER="t050-drill-pepper"
export PI_EMBED_ACCESS_TOKEN_PRIVATE_KEY_FILE="$DRILL/keys/private.pem"
export PI_EMBED_ACCESS_TOKEN_PUBLIC_KEY_FILE="$DRILL/keys/public.pem"
export PI_EMBED_ACCESS_TOKEN_KEY_ID="t050-drill-key"
export PI_MCP_ALLOW_HTTP=true
export PI_MCP_ALLOW_PRIVATE_NETWORK=true
export PI_MCP_ALLOWED_PORTS=18868

cd "$BUILD/packages/server"
node dist/web/cli.js --host 127.0.0.1 --port "$PORT" --agent-dir "$AGENT_DIR" \
	--session-dir "$DRILL/sessions-$PORT" --cwd "$DRILL" > "$LOG" 2>&1
code=$?
echo "SECOND_INSTANCE_EXIT=$code" >> "$LOG"
if grep -q "Another orchestration dispatcher already owns this tenant" "$LOG" && [ "$code" -ne 0 ]; then
	echo "[PASS] 70.1 second normal instance fails startup on the tenant Dispatcher lock | exit=$code"
	exit 0
fi
echo "[FAIL] 70.1 second normal instance was not rejected by the Dispatcher lock | exit=$code"
exit 1
