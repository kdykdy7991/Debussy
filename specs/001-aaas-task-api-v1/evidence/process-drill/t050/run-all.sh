#!/bin/bash
# T050 full drill driver: one clean sequence from 0001-0030 fixtures through
# pre-migration HEAD baseline, 0031 migration with the current build, post-migration
# HTTP compatibility, rollback mode, restore, and the approved single-instance lock probe.
#
# All services are started from BUILT entries: HEAD = /tmp/t050-head2, current = /tmp/t050-build.
set -uo pipefail
DRILL=/tmp/t050-drill
cd "$DRILL"
DB=aaas_t050_20261112_1916
# Local throwaway PostgreSQL admin URL; credentials are supplied by the operator, never stored here.
PG_ADMIN_URL="${PG_ADMIN_URL:?export PG_ADMIN_URL='postgresql://<user>:<password>@127.0.0.1:5433/skdy_agent_test'}"
export PG_ADMIN_URL
PG_TEST_PREFIX="${PG_ADMIN_URL%/*}"
CHILD_PIDS=()

log() { echo "[driver $(date +%H:%M:%S)] $*" | tee -a logs/driver.log; }
record() { echo "$*" >> logs/process-lifecycle.log; }

reset_logs() {
	rm -f logs/*.json logs/*-results.log logs/model-observations.jsonl logs/mcp-observations.jsonl \
		logs/process-lifecycle.log logs/driver.log logs/cleanup.log \
		logs/pre-baseline-head.log logs/current-post.log logs/rollback.log logs/restore.log logs/second-instance.log
	rm -rf sessions-* agent-18865 agent-18869 agent-18870
	mkdir -p logs
}

export_env() {
	export PI_PUBLISHING_ENABLED=true
	export PI_DATABASE_URL="$PG_TEST_PREFIX/$DB"
	export PI_REDIS_URL="redis://127.0.0.1:18867"
	export PI_BOOTSTRAP_TENANT_ID="$(node -e 'console.log(require("/tmp/t050-drill/state.json").tenantId)')"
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
	export PI_AAAS_LEGACY_ONLY=0
}

# start_service <name> <head|current> <port> <logfile> [legacy]
start_service() {
	local name="$1" kind="$2" port="$3" logfile="$4" mode="${5:-normal}"
	local build="/tmp/t050-build"
	[ "$kind" = "head" ] && build="/tmp/t050-head2"
	local agent="$DRILL/agent-$port"
	mkdir -p "$agent" "$DRILL/sessions-$port"
	cp "$DRILL/agent/models.json" "$agent/models.json"
	printf '{}' > "$agent/auth.json"
	printf '{}' > "$agent/models-store.json"
	export_env
	[ "$mode" = "legacy" ] && export PI_AAAS_LEGACY_ONLY=1
	( cd "$build/packages/server" && exec node dist/web/cli.js --host 127.0.0.1 --port "$port" \
		--agent-dir "$agent" --session-dir "$DRILL/sessions-$port" --cwd "$DRILL" ) > "$logfile" 2>&1 &
	SERVICE_PID=$!
	echo "$SERVICE_PID" > "logs/$name.pid"
	record "start name=$name build=$kind mode=$mode port=$port pid=$SERVICE_PID at=$(date -Is)"
	log "started $name (pid=$SERVICE_PID, port=$port, mode=$mode)"
}

# stop_service <name>
stop_service() {
	local name="$1" pid
	pid=$(cat "logs/$name.pid")
	kill -INT "$pid" 2>/dev/null
	wait "$pid"
	local code=$?
	record "stop name=$name pid=$pid exit=$code at=$(date -Is)"
	log "stopped $name exit=$code"
}

run_phase() {
	local label="$1" script="$2"
	log "run $label"
	( cd "$DRILL" && node --experimental-strip-types --no-warnings "$script" ) >> "logs/driver-$label.log" 2>&1
	local code=$?
	record "phase $label exit=$code at=$(date -Is)"
	log "phase $label exit=$code"
	tail -3 "logs/driver-$label.log" | sed 's/^/    /'
	return $code
}

reset_logs
: > logs/process-lifecycle.log
echo "{\"database\":\"$DB\"}" > state.json
export_env
TENANT_ID=$(node -e 'console.log(crypto.randomUUID())')
sed -i "s|\"database\":\"$DB\"|\"database\":\"$DB\",\"tenantId\":\"$TENANT_ID\"|" state.json

# ---- isolated Redis (dedicated container) ----
REDIS_NAME="aaas-t050-redis-$(date +%m%d%H%M)"
docker rm -f "$REDIS_NAME" >/dev/null 2>&1 || true
if ! docker run -d --name "$REDIS_NAME" -p 127.0.0.1:18867:6379 redis:7-alpine >/dev/null 2>&1; then
	log "BLOCKED: cannot start dedicated Redis container"
	exit 1
fi
echo "$REDIS_NAME" > redis-container.txt
record "redis name=$REDIS_NAME port=18867"

# ---- fake model + fake MCP ----
rm -f logs/model-observations.jsonl logs/mcp-observations.jsonl
nohup node fake-model.mjs > logs/fake-model.log 2>&1 &
echo $! > logs/fake-model.pid
# fake MCP reads state.json for the platform secret, so start it after fixtures are seeded below.

# ---- database + pre-migration fixtures ----
psql "$PG_ADMIN_URL" -Atc "drop database if exists $DB with (force);" >/dev/null 2>&1
node --experimental-strip-types --no-warnings prepare-db-0030.mts "$DB" > logs/prepare-db.log 2>&1 || { log "BLOCKED: prepare-db failed"; exit 1; }
run_phase base-fixtures 10-create-base-fixtures.mts
# now that state.json holds the platform secret, start the fake MCP
nohup node --experimental-strip-types --no-warnings fake-mcp.mts > logs/fake-mcp.log 2>&1 &
echo $! > logs/fake-mcp.pid
sleep 0.8

# ---- pre-migration HEAD complete HTTP baseline ----
start_service pre-baseline-head head 18865 logs/pre-baseline-head.log normal
run_phase pre-baseline 20-pre-baseline.mts
stop_service pre-baseline-head

# ---- pre-migration in-flight fixtures + immutable snapshot ----
run_phase inflight-fixtures 15-create-inflight.mts

# ---- migrate with the current build (service startup applies 0031) ----
start_service current-post current 18865 logs/current-post.log normal
run_phase migration-check 30-migration-check.mts
run_phase post-migration 40-post-migration.mts
stop_service current-post

# ---- rollback mode on the same build + same database ----
start_service rollback current 18869 logs/rollback.log legacy
run_phase rollback 50-rollback.mts
stop_service rollback

# ---- restore normal mode ----
start_service restore current 18865 logs/restore.log normal
run_phase restore 60-restore.mts

# ---- approved single-instance lock probe (no HA) ----
log "run second-instance lock probe"
( cd "$DRILL" && ./70-multi-instance.sh ) >> logs/driver-second-instance.log 2>&1
SECOND_CODE=$?
record "phase second-instance exit=$SECOND_CODE at=$(date -Is)"
log "second-instance probe exit=$SECOND_CODE"
tail -2 logs/driver-second-instance.log | sed 's/^/    /'

stop_service restore

# ---- summary + cleanup ----
PASS=$(grep -h '^\[PASS\]' logs/*-results.log 2>/dev/null | wc -l)
FAIL=$(grep -h '^\[FAIL\]' logs/*-results.log 2>/dev/null | wc -l)
record "assertions pass=$PASS fail=$FAIL at=$(date -Is)"
log "assertions pass=$PASS fail=$FAIL"
bash cleanup.sh >> logs/cleanup.log 2>&1
log "cleanup done"
echo "DRILL_SEQUENCE_DONE"
