/**
 * T050 phase 60: restore normal mode on the SAME build + SAME database.
 *
 * Verifies: the migration is a no-op on restart; the queued Key Run retained through
 * the rollback window is claimed and executes successfully; historical old Runs keep
 * their results; old entry still works; retained data is intact.
 */
import { writeFileSync } from "node:fs";
import { PostgresClient } from "/tmp/t050-build/packages/server/src/persistence/postgres/client.ts";
import { ADMIN_TOKEN_FILE, LOG_DIR, Results, httpCall, loadState, pgUrl, poll, readSecret } from "./common.ts";
import { postMigrationRowChecks, snapshot } from "./snapshot.ts";

const state = loadState();
const results = new Results("60-restore");
const port = 18865;
const adminToken = readSecret(ADMIN_TOKEN_FILE);
const db = new PostgresClient({ url: pgUrl(state.database) });

const ready = await poll(
	"restored normal service ready",
	async () => (await httpCall(port, "/api/control/v1/usage?from=2026-11-01&to=2026-11-14", { token: adminToken })).status === 200,
	30_000,
);
results.check("60.0", "normal-mode complete HTTP service ready again", ready, `port=${port}`);

// ---- migration restart is a no-op ----
const ledger = (await db.run("select version from _migrations order by version")).map((row) => String(row.version));
results.check(
	"60.1",
	"restart re-runs the migration ledger as a no-op (still exactly 31 rows, 0031 last)",
	ledger.length === 31 && ledger.at(-1) === "0031_aaas_api_key_v1.sql",
	`rows=${ledger.length} last=${ledger.at(-1)}`,
);

// ---- retained queued Key Run is claimed and executes ----
const retained = await poll(
	"retained Key Run completes after restore",
	async () => {
		const response = await httpCall(port, `/api/aaas/v1/runs/${state.keyRetainedRunId}`, { token: state.keyToken });
		return (response.body as { data?: { status?: string } })?.data?.status === "completed";
	},
	35_000,
);
const retainedView = await httpCall(port, `/api/aaas/v1/runs/${state.keyRetainedRunId}`, { token: state.keyToken });
const retainedData = (retainedView.body as { data?: { status?: string; result?: string } })?.data;
results.check(
	"60.2",
	"queued Key Run retained through rollback is claimed and completed after restore",
	retained && retainedData?.status === "completed" && String(retainedData?.result ?? "") === "fixture t050 final answer",
	`status=${retainedData?.status} result=${retainedData?.result}`,
);
const retainedUsage = await httpCall(port, "/api/aaas/v1/usage", { token: state.keyToken });
results.check(
	"60.3",
	"new-Key usage projection counts the executed retained Run",
	retainedUsage.status === 200 && Number((retainedUsage.body as { data?: { runs?: number } })?.data?.runs) >= 3,
	`status=${retainedUsage.status} runs=${(retainedUsage.body as { data?: { runs?: number } })?.data?.runs}`,
);

const runningKeyCheck = await db.run(
	"select w.state, a.error from orchestration_work_items w join orchestration_assignments a on a.work_item_id=w.id and a.tenant_id=w.tenant_id where w.tenant_id=$1 and w.id=$2",
	state.tenantId,
	state.keyRetainedRunningRunId,
);
results.check(
	"60.9b",
	"running Key task retained through rollback is settled fail-closed (EXECUTION_INTERRUPTED) after restore",
	String(runningKeyCheck[0]?.state) === "failed" && String(runningKeyCheck[0]?.error ?? "") === "EXECUTION_INTERRUPTED",
	`state=${runningKeyCheck[0]?.state} error=${runningKeyCheck[0]?.error}`,
);

// ---- historical old Runs keep their results ----
const historical: Record<string, unknown> = {};
for (const [label, runId] of Object.entries({
	completedPrompt: state.completedPromptRunId as string,
	completedInput: state.completedInputRunId as string,
	cancelled: state.cancelledRunId as string,
	failed: state.failedRunId as string,
})) {
	const response = await httpCall(port, `/api/aaas/v1/runs/${runId}`, { token: state.integrationToken });
	historical[label] = { status: response.status, view: (response.body as { data?: Record<string, unknown> })?.data };
}
const baseline = state.preBaselineObservations as { historical: Record<string, { shape: { status: string } }> };
results.check(
	"60.4",
	"historical old Runs keep the pre-migration status and results after rollback + restore",
	Object.entries(historical).every(([label, entry]) => {
		const current = entry as { status: number; view?: { status?: string; result?: string | null } };
		return current.status === 200 && current.view?.status === baseline.historical[label]?.shape.status;
	}),
	JSON.stringify(Object.fromEntries(Object.entries(historical).map(([label, entry]) => [label, (entry as { view?: { status?: string; result?: string | null } }).view?.status]))),
);
const completedResult = (historical.completedPrompt as { view?: { result?: string } }).view?.result;
results.check(
	"60.5",
	"historical completed Run result is unchanged",
	completedResult === "t050 historical completed result",
	`result=${completedResult}`,
);

// ---- data invariants ----
const snapshotRunIds = state.preMigrationSnapshotRunIds as string[];
const postSnapshot = await snapshot(db as never, state.tenantId, state, snapshotRunIds);
const preSnapshot = state.preMigrationSnapshot as { checksum: string };
results.check(
	"60.6",
	"old fixture immutable rows are unchanged across rollback + restore",
	postSnapshot.checksum === preSnapshot.checksum,
	`pre=${preSnapshot.checksum.slice(0, 24)}… final=${postSnapshot.checksum.slice(0, 24)}…`,
);
const invariants = await postMigrationRowChecks(db as never, state.tenantId, snapshotRunIds);
results.check(
	"60.7",
	"0031 schema and retained Key data survived the whole drill",
	invariants.newTables.length === 5 && invariants.migrations.length === 31,
	`tables=${invariants.newTables.join(",")} migrations=${invariants.migrations.length}`,
);
const keyData = await db.run(
	"select (select count(*)::int from aaas_api_keys where tenant_id=$1) as keys, (select count(*)::int from aaas_key_carriers where tenant_id=$1) as carriers, (select count(*)::int from aaas_key_idempotency where tenant_id=$1 and key_id=$2) as idempotency",
	state.tenantId,
	state.keyId,
);
results.check(
	"60.8",
	"new-Key rows are still present after the full cycle",
	Number(keyData[0]?.keys) >= 1 && Number(keyData[0]?.carriers) >= 1 && Number(keyData[0]?.idempotency) >= 3,
	`keys=${keyData[0]?.keys} carriers=${keyData[0]?.carriers} idempotency=${keyData[0]?.idempotency}`,
);
const carrier = await db.run(
	"select e.id,e.kind from orchestration_integrations e where e.tenant_id=$1 and e.id=$2",
	state.tenantId,
	state.carrierId,
);
const oldAdminList = await httpCall(port, "/api/admin/v1/orchestration/integrations", { token: adminToken });
results.check(
	"60.9",
	"carrier stays internal and hidden from old admin surface after restore",
	String(carrier[0]?.kind) === "internal_key_carrier" &&
		((oldAdminList.body as { data?: { id: string }[] })?.data ?? []).every((row) => row.id !== state.carrierId),
	`kind=${carrier[0]?.kind}`,
);
writeFileSync(`${LOG_DIR}/restore-check.json`, `${JSON.stringify({ historical, retained: retainedData, keyData: keyData[0], invariants }, null, 2)}\n`);
results.finish();
