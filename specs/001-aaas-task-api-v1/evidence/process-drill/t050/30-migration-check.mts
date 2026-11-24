/**
 * T050 phase 30: verify the 0031 migration that the CURRENT complete HTTP service
 * applied on startup — additive only, no rewrite/backfill of old rows, and the
 * expected continuation of pre-migration in-flight Runs by the Dispatcher.
 */
import { writeFileSync } from "node:fs";
import { PostgresClient } from "/tmp/t050-build/packages/server/src/persistence/postgres/client.ts";
import { LOG_DIR, Results, httpCall, loadState, pgUrl, poll, readSecret } from "./common.ts";
import { ADMIN_TOKEN_FILE } from "./common.ts";
import { postMigrationRowChecks, snapshot } from "./snapshot.ts";

const state = loadState();
const results = new Results("30-migration-check");
const client = new PostgresClient({ url: pgUrl(state.database) });
const adminToken = readSecret(ADMIN_TOKEN_FILE);
const port = 18865;

const ready = await poll(
	"current service ready",
	async () => (await httpCall(port, "/api/control/v1/usage?from=2026-11-01&to=2026-11-14", { token: adminToken })).status === 200,
	30_000,
);

const preSnapshot = state.preMigrationSnapshot as { checksum: string; runStates: { id: string; state: string }[] };
const snapshotRunIds = state.preMigrationSnapshotRunIds as string[];
const preStates = Object.fromEntries(preSnapshot.runStates.map((row) => [row.id, row.state]));

// ---- migration ledger / schema ----
const ledger = (await client.run("select version from _migrations order by version")).map((row) => String(row.version));
results.check(
	"30.1",
	"0031 applied exactly once by the current service startup",
	ledger.length === 31 && ledger.at(-1) === "0031_aaas_api_key_v1.sql",
	`rows=${ledger.length} last=${ledger.at(-1)} pre_rows=${(state.preMigrationMigrations as { count: number }).count}`,
);
results.check(
	"30.2",
	"pre-existing migration ledger rows are unchanged (0001-0030)",
	ledger.slice(0, 30).every((version, index) => index === 0 || version > ledger[index - 1]!) && ledger[29] === "0030_orchestration_llm_calls.sql",
	`first=${ledger[0]} last_pre=${ledger[29]}`,
);
const tables = (
	await client.run("select table_name from information_schema.tables where table_schema=current_schema() and table_name like 'aaas_%' order by table_name")
).map((row) => String(row.table_name));
results.check(
	"30.3",
	"0031 created exactly the five additive tables",
	tables.join(",") === "aaas_api_keys,aaas_key_carriers,aaas_key_idempotency,aaas_key_mcp_grants,aaas_platform_configuration",
	`tables=${tables.join(",")}`,
);
const columns = (
	await client.run(
		"select column_name from information_schema.columns where table_schema=current_schema() and table_name='orchestration_work_items'",
	)
).map((row) => String(row.column_name));
const integrationColumns = (
	await client.run(
		"select column_name from information_schema.columns where table_schema=current_schema() and table_name='orchestration_integrations'",
	)
).map((row) => String(row.column_name));
results.check(
	"30.4",
	"0031 added work-item key columns and integration kind",
	["key_id", "task_id", "capability_snapshot", "capability_snapshot_hash"].every((column) => columns.includes(column)) &&
		integrationColumns.includes("kind"),
	`work_item_columns=${["key_id", "task_id", "capability_snapshot", "capability_snapshot_hash"].filter((c) => columns.includes(c)).join(",")} kind=${integrationColumns.includes("kind")}`,
);

// ---- old rows untouched: immutable checksum and 0031 invariants ----
const postSnapshot = await snapshot(client as never, state.tenantId, state, snapshotRunIds);
results.check(
	"30.5",
	"old fixture rows are byte-identical on shared columns across the migration",
	postSnapshot.checksum === preSnapshot.checksum,
	`pre=${preSnapshot.checksum.slice(0, 24)}… post=${postSnapshot.checksum.slice(0, 24)}…`,
);
const invariants = await postMigrationRowChecks(client as never, state.tenantId, snapshotRunIds);
const fixtureIntegration = invariants.integrationKinds.find((row) => row.id === state.integrationId);
results.check(
	"30.6",
	"old Integration stays kind='legacy' (no backfill)",
	fixtureIntegration?.kind === "legacy" && invariants.integrationKinds.every((row) => row.kind === "legacy"),
	`fixture_kind=${fixtureIntegration?.kind} integrations=${invariants.integrationKinds.length}`,
);
results.check(
	"30.7",
	"old Work Items keep key_id NULL / no capability snapshot backfill",
	invariants.keyIds.every((row) => row.key_id === null && row.task_id === null && row.capability_snapshot === null),
	`runs=${invariants.keyIds.length} non_null_key_id=${invariants.keyIds.filter((row) => row.key_id !== null).length}`,
);

// ---- expected execution continuation of pre-migration in-flight Runs ----
const postStates = Object.fromEntries(postSnapshot.runStates.map((row) => [row.id, row.state]));
const queuedBefore = String(preStates[state.queuedRunId as string]);
const runningBefore = String(preStates[state.runningRunId as string]);
results.check(
	"30.8",
	"pre-migration queued Run was claimed and completed by the migrated Dispatcher (execution semantics)",
	queuedBefore === "queued" && String(postStates[state.queuedRunId as string]) === "succeeded",
	`before=${queuedBefore} after=${postStates[state.queuedRunId as string]} run=${state.queuedRunId}`,
);
results.check(
	"30.9",
	"pre-migration running Run was recovered fail-closed after restart (EXECUTION_INTERRUPTED)",
	runningBefore === "running" && String(postStates[state.runningRunId as string]) === "failed",
	`before=${runningBefore} after=${postStates[state.runningRunId as string]} run=${state.runningRunId}`,
);
const runningRow = await client.run(
	"select a.error from orchestration_assignments a join orchestration_work_items w on w.id=a.work_item_id where w.tenant_id=$1 and w.id=$2",
	state.tenantId,
	state.runningRunId,
);
results.check(
	"30.10",
	"recovered running Run failed with EXECUTION_INTERRUPTED (no fabricated success)",
	String(runningRow[0]?.error ?? "") === "EXECUTION_INTERRUPTED",
	`error=${runningRow[0]?.error}`,
);
results.check(
	"30.11",
	"migrated service ready after startup",
	ready,
	`port=${port}`,
);

const evidence = {
	at: new Date().toISOString(),
	ledger,
	tables,
	checksum: { pre: preSnapshot.checksum, post: postSnapshot.checksum },
	invariants,
	states: { pre: preStates, post: postStates },
	ready,
};
writeFileSync(`${LOG_DIR}/migration-check.json`, `${JSON.stringify(evidence, null, 2)}\n`);
results.finish();
