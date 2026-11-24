/**
 * T050 phase 15: create the pre-migration in-flight legacy Runs (queued + running)
 * with the HEAD code paths, then capture the pre-migration immutable snapshot.
 *
 * Runs while no service process is up: the queued Run stays queued and the running
 * Run stays running until the migrated (current) service starts and its Dispatcher
 * continues processing. That transition is recorded as execution semantics, not as
 * migration rewriting.
 */
import { PostgresClient } from "/tmp/t050-head2/packages/server/src/persistence/postgres/client.ts";
import { WorkCredentialBox } from "/tmp/t050-head2/packages/server/src/orchestration/credentials.ts";
import { createRun } from "/tmp/t050-head2/packages/server/src/orchestration/aaas.ts";
import { OrchestrationStore } from "/tmp/t050-head2/packages/server/src/orchestration/store.ts";
import { LOG_DIR, MASTER_KEY_FILE, Results, loadState, pgUrl, readSecret, saveState } from "./common.ts";
import { snapshot } from "./snapshot.ts";

const state = loadState();
const client = new PostgresClient({ url: pgUrl(state.database) });
const masterKey = Uint8Array.from(Buffer.from(readSecret(MASTER_KEY_FILE), "base64"));
const store = new OrchestrationStore(client, state.tenantId, new WorkCredentialBox(masterKey));
const results = new Results("15-inflight-fixtures");

const integrationRecord = await store.getIntegration(state.integrationId);
const credentials = { fixture_token: "t050-legacy-credential-0001" };

const running = await createRun(store, integrationRecord, "evt-t050-running", {
	prompt: "t050 running history",
	credentials,
});
const runningClaim = await store.claim();
if (String(runningClaim?.workItemId) !== running.run_id) throw new Error("claim picked the wrong queued fixture");

const queued = await createRun(store, integrationRecord, "evt-t050-queued", {
	prompt: "t050 queued history",
	credentials,
});

const next = {
	...state,
	runningRunId: running.run_id,
	runningAssignmentId: runningClaim?.id,
	queuedRunId: queued.run_id,
};
const runIds = [
	state.completedPromptRunId,
	state.completedInputRunId,
	state.cancelledRunId,
	state.failedRunId,
	running.run_id,
	queued.run_id,
	...(Array.isArray(state.preBaselineRunIds) ? (state.preBaselineRunIds as string[]) : []),
];
next.preMigrationSnapshotRunIds = runIds;
next.preMigrationSnapshot = await snapshot(client, state.tenantId, next as never, runIds);
const snapshotStates = (next.preMigrationSnapshot as { runStates: { id: string; state: string }[] }).runStates;
const stateMap = Object.fromEntries(snapshotStates.map((row) => [row.id, row.state]));
results.check("15.1", "pre-migration queued Run is queued", stateMap[queued.run_id] === "queued", `id=${queued.run_id} state=${stateMap[queued.run_id]}`);
results.check("15.2", "pre-migration running Run is running", stateMap[running.run_id] === "running", `id=${running.run_id} state=${stateMap[running.run_id]}`);
results.check(
	"15.3",
	"pre-migration immutable snapshot captured for every fixture Run",
	runIds.every((id) => typeof stateMap[id] === "string"),
	`runs=${runIds.length} checksum=${(next.preMigrationSnapshot as { checksum: string }).checksum.slice(0, 16)}…`,
);
saveState(next as never);
const { writeFileSync } = await import("node:fs");
writeFileSync(`${LOG_DIR}/pre-migration-snapshot.json`, `${JSON.stringify(next.preMigrationSnapshot, null, 2)}\n`);
results.finish();
