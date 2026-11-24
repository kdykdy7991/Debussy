// Shared helpers for the R011 worker-exit-evidence experiments.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const HARNESS_DIR = fileURLToPath(new URL(".", import.meta.url)).replace(/\/$/, "");

export const REPO = "/home/hello/workspace/skdy-agent-acceptance/runtimes/pi/packages/server/src";

/** Same advisory-lock key the production dispatcher uses. */
export const lockKey = (tenantId) => `debussy:orchestration:${tenantId}`;

/** Linux /proc start time (clock ticks since boot) — reuse-safe OS process identity. */
export function osStartTicks(pid) {
	const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	// overall field 22 (starttime) == index 19 after the comm split
	return Number(after[19]);
}

/** Identity of the PostgreSQL backend currently holding the tenant dispatcher lock. */
export const LOCK_QUERY = `
select l.pid as pid, l.granted as granted, s.backend_start as backend_start, s.state as state,
       s.application_name as application_name, s.client_addr as client_addr
from pg_locks l
join pg_stat_activity s on s.pid = l.pid
where l.locktype = 'advisory' and l.objsubid = 1
  and l.classid::bigint = ((hashtextextended($1,0) >> 32) & 4294967295)
  and l.objid::bigint   = (hashtextextended($1,0) & 4294967295)
`;

export async function lockHolders(client, tenantId) {
	return client.run(LOCK_QUERY, lockKey(tenantId));
}
