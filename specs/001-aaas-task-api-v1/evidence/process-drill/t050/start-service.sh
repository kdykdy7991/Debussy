#!/bin/bash
# T050 drill: start one complete HTTP service process (built dist entry) against the
# isolated drill DB. Usage:
#   start-service.sh <head|current> <database> <port> <logfile> <pidfile> [legacy]
# Environment secrets come from /tmp/t050-drill/keys (drill-only fake values).
set -euo pipefail
BUILD_KIND="$1"; DB="$2"; PORT="$3"; LOG="$4"; PIDFILE="$5"; MODE="${6:-normal}"
DRILL=/tmp/t050-drill
PG_ADMIN_URL="${PG_ADMIN_URL:?export PG_ADMIN_URL='postgresql://<user>:<password>@127.0.0.1:5433/skdy_agent_test'}"
case "$LOG" in /*) ;; *) LOG="$DRILL/$LOG" ;; esac
case "$PIDFILE" in /*) ;; *) PIDFILE="$DRILL/$PIDFILE" ;; esac
case "$BUILD_KIND" in
  head) BUILD=/tmp/t050-head2 ;;
  current) BUILD=/tmp/t050-build ;;
  *) echo "bad build kind: $BUILD_KIND" >&2; exit 64 ;;
esac
TENANT_ID=$(node -e 'const s=require("/tmp/t050-drill/state.json");console.log(s.tenantId)')
AGENT_DIR="$DRILL/agent-$PORT"
rm -rf "$AGENT_DIR"
mkdir -p "$AGENT_DIR" "$DRILL/sessions-$PORT"
cp "$DRILL/agent/models.json" "$AGENT_DIR/models.json"
printf '{}' > "$AGENT_DIR/auth.json"
printf '{}' > "$AGENT_DIR/models-store.json"

export PI_PUBLISHING_ENABLED=true
export PI_DATABASE_URL="${PG_ADMIN_URL%/*}/$DB"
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
if [ "$MODE" = "legacy" ]; then export PI_AAAS_LEGACY_ONLY=1; fi

cd "$BUILD/packages/server"
node dist/web/cli.js --host 127.0.0.1 --port "$PORT" --agent-dir "$AGENT_DIR" \
  --session-dir "$DRILL/sessions-$PORT" --cwd "$DRILL" > "$LOG" 2>&1 &
echo $! > "$PIDFILE"
