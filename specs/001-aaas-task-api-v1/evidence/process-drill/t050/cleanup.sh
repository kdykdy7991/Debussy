#!/bin/bash
# T050 final resource cleanup: stop every drill process, delete the dedicated Redis
# container, drop scratch databases. The main drill database is intentionally kept
# for independent review (name is recorded in the evidence document).
set -uo pipefail
DRILL=/tmp/t050-drill
PG_ADMIN_URL="${PG_ADMIN_URL:?export PG_ADMIN_URL='postgresql://<user>:<password>@127.0.0.1:5433/skdy_agent_test'}"
LOG="$DRILL/logs/cleanup.log"
: > "$LOG"
exec >> "$LOG" 2>&1

echo "cleanup_at=$(date -Is)"

# stop drill-managed service PIDs if any are still alive
for pidfile in "$DRILL"/logs/*.pid; do
	[ -f "$pidfile" ] || continue
	pid=$(cat "$pidfile")
	if kill -0 "$pid" 2>/dev/null; then
		kill -INT "$pid" 2>/dev/null
		for _ in $(seq 1 40); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
		kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null
	fi
	echo "stopped pid from $pidfile"
done

# stop fake model / MCP servers
for pidfile in "$DRILL/logs/fake-model.pid" "$DRILL/logs/fake-mcp.pid"; do
	[ -f "$pidfile" ] || continue
	pid=$(cat "$pidfile")
	kill -TERM "$pid" 2>/dev/null || true
	kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null
	echo "stopped fake server pid=$pid"
done

# delete the dedicated Redis container
CONTAINER=$(cat "$DRILL/redis-container.txt" 2>/dev/null || true)
if [ -n "$CONTAINER" ]; then
	docker rm -f "$CONTAINER" 2>&1 || true
	echo "redis container removed: $CONTAINER"
fi

# drop scratch databases (dry-run probes); keep the main drill database
for db in aaas_t050_dryrun aaas_t050_probe; do
	psql "$PG_ADMIN_URL" -Atc "drop database if exists $db with (force);" 2>&1 || true
	echo "dropped scratch db: $db"
done

echo "remaining drill db: $(node -e 'console.log(require("/tmp/t050-drill/state.json").database)')"
echo "remaining drill containers: $(docker ps -a --format '{{.Names}}' | grep -c 'aaas-t050' || true)"
echo "remaining drill processes: $(ps aux | grep -E 't050-(build|head2)|fake-(model|mcp)' | grep -v grep | wc -l)"
