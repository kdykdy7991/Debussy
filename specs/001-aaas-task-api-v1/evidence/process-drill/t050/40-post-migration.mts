/**
 * T050 phase 40: post-migration verification on the SAME migrated database with the
 * current complete HTTP service.
 *
 *  1. the full legacy HTTP suite is replayed and compared with the pre-migration HEAD
 *     baseline;
 *  2. a new API Key is created through the new admin surface, and the new entry
 *     (submit / query / cancel / usage / MCP task credentials) is exercised;
 *  3. the legacy admin/entry surfaces cannot see or operate the internal carrier, also
 *     for a known carrier id;
 *  4. a queued Key Run and equivalent queued/running legacy Runs are created here so
 *     the rollback phase can prove they are neither claimed nor cleaned up.
 */
import { writeFileSync } from "node:fs";
import { PostgresClient } from "/tmp/t050-head2/packages/server/src/persistence/postgres/client.ts";
import { WorkCredentialBox } from "/tmp/t050-head2/packages/server/src/orchestration/credentials.ts";
import { createRun } from "/tmp/t050-head2/packages/server/src/orchestration/aaas.ts";
import { OrchestrationStore } from "/tmp/t050-head2/packages/server/src/orchestration/store.ts";
import {
	ADMIN_TOKEN_FILE,
	LOG_DIR,
	MASTER_KEY_FILE,
	MCP_LOG,
	MODEL_LOG,
	Results,
	httpCall,
	loadState,
	maskToken,
	pgUrl,
	poll,
	readSecret,
	saveState,
} from "./common.ts";
import { runLegacySuite } from "./legacy-suite.ts";

const state = loadState();
const results = new Results("40-post-migration");
const port = 18865;
const adminToken = readSecret(ADMIN_TOKEN_FILE);
const masterKey = Uint8Array.from(Buffer.from(readSecret(MASTER_KEY_FILE), "base64"));
const keyCredential = "t050-key-connection-secret";

const healthy = await poll(
	"post-migration service ready",
	async () => (await httpCall(port, "/api/control/v1/usage?from=2026-11-01&to=2026-11-14", { token: adminToken })).status === 200,
	30_000,
);
results.check("40.0", "current complete HTTP service ready after migration", healthy, `port=${port}`);

// ---------------------------------------------------------------------------
// 1) replay the legacy suite and compare with the pre-migration baseline
// ---------------------------------------------------------------------------
const observations = await runLegacySuite(
	{
		phase: "post",
		port,
		adminToken,
		integrationId: state.integrationId,
		integrationToken: state.integrationToken,
		fixtureRunIds: {
			completedPrompt: state.completedPromptRunId as string,
			completedInput: state.completedInputRunId as string,
			cancelled: state.cancelledRunId as string,
			failed: state.failedRunId as string,
		},
		modelLog: MODEL_LOG,
		mcpLog: MCP_LOG,
		mcpSecret: state.mcpSecret as string,
	},
	results,
);
const baseline = state.preBaselineObservations as Record<string, unknown>;
const baselineHistorical = (baseline.historical ?? {}) as Record<string, { status: number; shape: { keys: string[]; status: string } }>;
const postHistorical = (observations.historical ?? {}) as Record<string, { status: number; shape: { keys: string[]; status: string } }>;
results.check(
	"40.1",
	"historical Run projection matches the pre-migration baseline (status + field set)",
	Object.keys(baselineHistorical).every(
		(key) =>
			postHistorical[key]?.status === baselineHistorical[key]!.status &&
			postHistorical[key]?.shape.status === baselineHistorical[key]!.shape.status &&
			JSON.stringify(postHistorical[key]?.shape.keys) === JSON.stringify(baselineHistorical[key]!.shape.keys),
	),
	JSON.stringify(Object.fromEntries(Object.keys(baselineHistorical).map((key) => [key, `${baselineHistorical[key]?.shape.status}→${postHistorical[key]?.shape.status}`]))),
);
const baselineConfig = baseline.adminConfig as { keys?: string[] };
const postConfig = observations.adminConfig as { keys?: string[] };
results.check(
	"40.2",
	"admin configuration projection field set is unchanged",
	JSON.stringify(baselineConfig?.keys) === JSON.stringify(postConfig?.keys),
	`pre=${JSON.stringify(baselineConfig?.keys)} post=${JSON.stringify(postConfig?.keys)}`,
);
const baselineUsage = (baseline.usage as { totals?: unknown } | undefined)?.totals;
const postUsage = (observations.usage as { totals?: unknown } | undefined)?.totals;
results.check(
	"40.3",
	"embed usage totals are unchanged by the migration",
	JSON.stringify(baselineUsage) === JSON.stringify(postUsage),
	`pre=${JSON.stringify(baselineUsage)} post=${JSON.stringify(postUsage)}`,
);
writeFileSync(`${LOG_DIR}/post-migration-legacy-suite.json`, `${JSON.stringify(observations, null, 2)}\n`);

// ---------------------------------------------------------------------------
// 2) create a new API Key and exercise the new entry through HTTP
// ---------------------------------------------------------------------------
const platformConfig = await httpCall(port, "/api/admin/v1/aaas/keys/platform-configuration", {
	method: "PUT",
	token: adminToken,
	body: {
		configuration_id: state.configId,
		orchestration_version_id: state.orchestrationVersionId,
		credential_bindings: [
			{
				mcpServerId: state.mcpServerId,
				toolName: "fixture_lookup",
				parameter: "token",
				credentialId: "fixture_token",
			},
		],
	},
});
results.check(
	"40.5",
	"admin binds the platform configuration + tool credential mapping",
	platformConfig.status === 200 && (platformConfig.body as { data?: { configured?: boolean } })?.data?.configured === true,
	`status=${platformConfig.status}`,
);

const keyCreate = await httpCall(port, "/api/admin/v1/aaas/keys", {
	method: "POST",
	token: adminToken,
	body: { name: "t050-key" },
});
const keyRecord = (keyCreate.body as { data?: { keyId?: string; token?: string } })?.data;
const keyId = String(keyRecord?.keyId ?? "");
const keyToken = String(keyRecord?.token ?? "");
results.check(
	"40.4",
	"admin creates a new API Key (201, ak_ token returned once)",
	keyCreate.status === 201 && keyId.length > 0 && keyToken.startsWith("ak_"),
	`status=${keyCreate.status} key_id=${keyId} token=${maskToken(keyToken)}`,
);
const grants = await httpCall(port, `/api/admin/v1/aaas/keys/${keyId}/grants`, {
	method: "PUT",
	token: adminToken,
	body: { mcp_server_ids: [state.mcpServerId] },
});
results.check(
	"40.6",
	"admin grants the MCP Server to the Key",
	grants.status === 200 && JSON.stringify((grants.body as { data?: { mcp_server_ids?: string[] } })?.data?.mcp_server_ids) === JSON.stringify([state.mcpServerId]),
	`status=${grants.status}`,
);
const mcpServers = await httpCall(port, "/api/aaas/v1/mcp-servers", { token: keyToken });
results.check(
	"40.7",
	"new entry exposes granted MCP Server metadata (credential parameters hidden)",
	mcpServers.status === 200 && JSON.stringify(mcpServers.body).includes(String(state.mcpServerId)),
	`status=${mcpServers.status}`,
);
const keyRunBody = (marker: string) => ({
	prompt: `${marker} t050-mcp ask the fixture tool`,
	mcp_servers: [state.mcpServerId],
	credentials: {
		servers: { [String(state.mcpServerId)]: { connection: { credential_id: "connection", value: keyCredential } } },
		tools: { [String(state.mcpServerId)]: { fixture_lookup: { fixture_token: "t050-key-tool-secret" } } },
	},
});
const keySubmit = await httpCall(port, "/api/aaas/v1/runs", {
	method: "POST",
	token: keyToken,
	idempotencyKey: "t050-key-ok-1",
	body: keyRunBody("t050-key-ok"),
});
const keyRunId = String((keySubmit.body as { data?: { run_id?: string } })?.data?.run_id ?? "");
const keyCompleted = await poll(
	"key run completed",
	async () => {
		const response = await httpCall(port, `/api/aaas/v1/runs/${keyRunId}`, { token: keyToken });
		return (response.body as { data?: { status?: string } })?.data?.status === "completed";
	},
	25_000,
);
const keyRun = await httpCall(port, `/api/aaas/v1/runs/${keyRunId}`, { token: keyToken });
results.check(
	"40.8",
	"new entry submits and executes a Key Run to completed",
	keySubmit.status === 202 && keyCompleted,
	`submit=${keySubmit.status} run=${keyRunId} final=${(keyRun.body as { data?: { status?: string } })?.data?.status}`,
);
const replay = await httpCall(port, "/api/aaas/v1/runs", {
	method: "POST",
	token: keyToken,
	idempotencyKey: "t050-key-ok-1",
	body: keyRunBody("t050-key-ok"),
});
results.check(
	"40.9",
	"new entry idempotent replay returns the same completed Run",
	replay.status === 202 &&
		(replay.body as { data?: { run_id?: string; duplicate?: boolean } })?.data?.run_id === keyRunId &&
		(replay.body as { data?: { duplicate?: boolean } })?.data?.duplicate === true,
	`status=${replay.status} duplicate=${(replay.body as { data?: { duplicate?: boolean } })?.data?.duplicate}`,
);
const cancelSubmit = await httpCall(port, "/api/aaas/v1/runs", {
	method: "POST",
	token: keyToken,
	idempotencyKey: "t050-key-cancel-1",
	body: { prompt: "t050-key-cancel t050-cancel hold then cancel", mcp_servers: [], credentials: { servers: {}, tools: {} } },
});
const keyCancelRunId = String((cancelSubmit.body as { data?: { run_id?: string } })?.data?.run_id ?? "");
const keyRunning = await poll(
	"key run running",
	async () => {
		const response = await httpCall(port, `/api/aaas/v1/runs/${keyCancelRunId}`, { token: keyToken });
		return (response.body as { data?: { status?: string } })?.data?.status === "running";
	},
	20_000,
);
const keyCancel = await httpCall(port, `/api/aaas/v1/runs/${keyCancelRunId}/cancel`, { method: "POST", token: keyToken });
const keyCancelled = await poll(
	"key run cancelled",
	async () => {
		const response = await httpCall(port, `/api/aaas/v1/runs/${keyCancelRunId}`, { token: keyToken });
		return (response.body as { data?: { status?: string } })?.data?.status === "cancelled";
	},
	20_000,
);
results.check(
	"40.10",
	"new entry queries and cancels a running Key Run",
	keyRunning && keyCancel.status === 200 && keyCancelled,
	`cancel_status=${keyCancel.status} final=${keyCancelled}`,
);
const usage = await httpCall(port, "/api/aaas/v1/usage", { token: keyToken });
results.check(
	"40.11",
	"new entry usage projection is readable",
	usage.status === 200 && (usage.body as { data?: { runs?: number } })?.data?.runs !== undefined,
	`status=${usage.status} runs=${(usage.body as { data?: { runs?: number } })?.data?.runs}`,
);
const keyMcp = await httpCall(port, "/api/admin/v1/aaas/keys", { token: adminToken });
const listed = (keyMcp.body as { data?: { keyId?: string }[] })?.data ?? [];
results.check(
	"40.12",
	"admin key list contains the created Key",
	keyMcp.status === 200 && listed.some((row) => row.keyId === keyId),
	`status=${keyMcp.status} keys=${listed.length}`,
);
writeFileSync(`${LOG_DIR}/post-key-entry.json`, `${JSON.stringify({ keyId, mcpServers: mcpServers.body, keyRun: keyRun.body, usage: usage.body }, null, 2)}\n`);

// ---------------------------------------------------------------------------
// 3) carrier isolation: old entries/admin cannot see or operate the carrier
// ---------------------------------------------------------------------------
const db = new PostgresClient({ url: pgUrl(state.database) });
let carrierId = "";
if (keyId.length > 0) {
	const [carrierRow] = await db.run("select carrier_integration_id from aaas_key_carriers where tenant_id=$1 and key_id=$2", state.tenantId, keyId);
	carrierId = String(carrierRow?.carrier_integration_id ?? "");
}
if (carrierId.length === 0) {
	results.fail("40.13", "old admin integration list hides the internal Key carrier", "carrier id unavailable because Phase 40 Key creation failed earlier");
}
const oldList = await httpCall(port, "/api/admin/v1/orchestration/integrations", { token: adminToken });
const oldListed = (oldList.body as { data?: { id: string }[] })?.data ?? [];
results.check(
	"40.13",
	"old admin integration list hides the internal Key carrier",
	oldList.status === 200 && !oldListed.some((row) => row.id === carrierId),
	`status=${oldList.status} carrier=${carrierId} listed=${oldListed.length}`,
);
const oldWorkItems = await httpCall(port, `/api/admin/v1/orchestration/work-items?integrationId=${carrierId}`, { token: adminToken });
results.check(
	"40.14",
	"old admin work-item list hides Key Runs (carrier-scoped query returns none)",
	oldWorkItems.status === 200 && ((oldWorkItems.body as { data?: unknown[] })?.data ?? []).length === 0,
	`status=${oldWorkItems.status}`,
);
const oldKnownCarrierConfig = await httpCall(port, `/api/admin/v1/orchestration/integrations/${carrierId}/configuration`, {
	token: adminToken,
});
results.check(
	"40.15",
	"old admin configuration entry rejects a known carrier id",
	oldKnownCarrierConfig.status === 404,
	`status=${oldKnownCarrierConfig.status}`,
);
const oldKnownCarrierRotate = await httpCall(port, `/api/admin/v1/orchestration/integrations/${carrierId}`, {
	method: "PATCH",
	token: adminToken,
	body: { action: "rotate" },
});
results.check(
	"40.16",
	"old admin write entry rejects a known carrier id",
	oldKnownCarrierRotate.status === 404,
	`status=${oldKnownCarrierRotate.status}`,
);
const oldKnownCarrierDebug = await httpCall(port, `/api/admin/v1/orchestration/integrations/${carrierId}/debug-runs`, {
	method: "POST",
	token: adminToken,
	body: { requestId: "t050-carrier-debug", prompt: "x", credentials: {} },
});
results.check(
	"40.17",
	"old admin debug-runs entry rejects a known carrier id",
	oldKnownCarrierDebug.status === 404,
	`status=${oldKnownCarrierDebug.status}`,
);
const oldReadKeyRun = await httpCall(port, `/api/aaas/v1/runs/${keyRunId}`, { token: state.integrationToken });
const oldCancelKeyRun = await httpCall(port, `/api/aaas/v1/runs/${keyRunId}/cancel`, { method: "POST", token: state.integrationToken });
results.check(
	"40.18",
	"old entry cannot read or cancel a Key Run",
	oldReadKeyRun.status === 404 && oldCancelKeyRun.status === 404,
	`read=${oldReadKeyRun.status} cancel=${oldCancelKeyRun.status}`,
);
const [keyRow] = await db.run("select key_id,capability_snapshot,capability_snapshot_hash from orchestration_work_items where tenant_id=$1 and id=$2", state.tenantId, keyRunId);
const [carrierIntegration] = await db.run("select kind from orchestration_integrations where tenant_id=$1 and id=$2", state.tenantId, carrierId);
results.check(
	"40.19",
	"Key Run is internally key-owned with a frozen capability snapshot; carrier is internal",
	String(keyRow?.key_id) === keyId && keyRow?.capability_snapshot !== null && String(carrierIntegration?.kind) === "internal_key_carrier",
	`key_id=${keyRow?.key_id} carrier_kind=${carrierIntegration?.kind} snapshot_hash_len=${String(keyRow?.capability_snapshot_hash ?? "").length}`,
);
results.check(
	"40.20",
	"new-Key Run MCP call used the task credential, not the platform secret",
	(() => {
		const lines = readSecret(MCP_LOG).split("\n").filter((line) => line.trim() !== "");
		const parsed = lines.map((line) => JSON.parse(line) as { kind?: string; auth?: string });
		return parsed.some((line) => line.kind === "http" && line.auth === `Bearer ${keyCredential}`);
	})(),
	`expected auth=Bearer <drill-key-connection-secret>`,
);

// ---------------------------------------------------------------------------
// 4) create rollback fixtures: queued Key Run + queued/running legacy Runs
// ---------------------------------------------------------------------------
const holdRuns: string[] = [];
for (let index = 1; index <= 3; index++) {
	const hold = await httpCall(port, `/api/aaas/v1/integrations/${state.integrationId}/runs`, {
		method: "POST",
		token: state.integrationToken,
		idempotencyKey: `t050-hold-${index}-${Date.now()}`,
		body: { prompt: `t050-hold-${index} hold dispatcher slot`, credentials: { fixture_token: "t050-legacy-credential-0001" } },
	});
	holdRuns.push(String((hold.body as { data?: { run_id?: string } })?.data?.run_id ?? ""));
}
const holdsRunning = await poll(
	"three legacy hold Runs occupy dispatcher slots",
	async () => {
		const states = await Promise.all(
			holdRuns.map(async (runId) => {
				const response = await httpCall(port, `/api/aaas/v1/runs/${runId}`, { token: state.integrationToken });
				return (response.body as { data?: { status?: string } })?.data?.status;
			}),
		);
		return states.every((value) => value === "running");
	},
	25_000,
);
results.check("40.21", "three legacy hold Runs occupy the Dispatcher (queue retained)", holdsRunning, JSON.stringify(holdRuns));

// a second Key Run retained as in-flight (running) for the rollback window
const retainedRunningSubmit = await httpCall(port, "/api/aaas/v1/runs", {
	method: "POST",
	token: keyToken,
	idempotencyKey: "t050-key-retained-running-1",
	body: {
		prompt: "t050-key-retained-running execute after rollback",
		mcp_servers: [],
		credentials: { servers: {}, tools: {} },
	},
});
const retainedRunningRunId = String((retainedRunningSubmit.body as { data?: { run_id?: string } })?.data?.run_id ?? "");
if (retainedRunningRunId.length > 0) {
	// model the deployment-stop case: the acceptance row exists and its first
	// assignment is in-flight when the service is stopped for rollback.
	await db.run(
		"update orchestration_assignments set state='running',started_at=now() where tenant_id=$1 and work_item_id=$2",
		state.tenantId,
		retainedRunningRunId,
	);
	await db.run("update orchestration_work_items set state='running',updated_at=now() where tenant_id=$1 and id=$2", state.tenantId, retainedRunningRunId);
}
results.check(
	"40.24",
	"a second Key Run is retained as running for the rollback window",
	retainedRunningSubmit.status === 202 && retainedRunningRunId.length > 0,
	`run=${retainedRunningRunId} submit=${retainedRunningSubmit.status}`,
);

// equivalent post-migration legacy running fixture through the HEAD data path
const headClient = new PostgresClient({ url: pgUrl(state.database) });
const headStore = new OrchestrationStore(headClient, state.tenantId, new WorkCredentialBox(masterKey));
const headIntegration = await headStore.getIntegration(state.integrationId);
const postRunning = await createRun(headStore, headIntegration, `evt-t050-post-running-${Date.now()}`, {
	prompt: "t050-post-running history",
	credentials: { fixture_token: "t050-legacy-credential-0001" },
});
const postRunningClaim = await headStore.claim();
if (String(postRunningClaim?.workItemId) !== postRunning.run_id) throw new Error("HEAD claim picked the wrong post-migration fixture");

const retainedSubmit = await httpCall(port, "/api/aaas/v1/runs", {
	method: "POST",
	token: keyToken,
	idempotencyKey: "t050-key-retained-1",
	body: { prompt: "t050-key-retained execute after rollback", mcp_servers: [], credentials: { servers: {}, tools: {} } },
});
const retainedRunId = String((retainedSubmit.body as { data?: { run_id?: string } })?.data?.run_id ?? "");
const retainedQueued = await poll(
	"retained Key Run stays queued while the Dispatcher is busy",
	async () => {
		const response = await httpCall(port, `/api/aaas/v1/runs/${retainedRunId}`, { token: keyToken });
		return (response.body as { data?: { status?: string } })?.data?.status === "queued";
	},
	8_000,
);
results.check(
	"40.22",
	"new Key Run accepted via HTTP and retained as queued for the rollback phase",
	retainedSubmit.status === 202 && retainedQueued,
	`run=${retainedRunId} status=${(retainedSubmit.body as { data?: { status?: string } })?.data?.status}`,
);

const postQueued = await createRun(headStore, headIntegration, `evt-t050-post-queued-${Date.now()}`, {
	prompt: "t050-post-queued history",
	credentials: { fixture_token: "t050-legacy-credential-0001" },
});
const postQueuedView = await httpCall(port, `/api/aaas/v1/runs/${postQueued.run_id}`, { token: state.integrationToken });
const postRunningView = await httpCall(port, `/api/aaas/v1/runs/${postRunning.run_id}`, { token: state.integrationToken });
results.check(
	"40.23",
	"old entry projects legacy queued/running states after migration",
	(postQueuedView.body as { data?: { status?: string } })?.data?.status === "queued" &&
		(postRunningView.body as { data?: { status?: string } })?.data?.status === "running",
	`queued=${(postQueuedView.body as { data?: { status?: string } })?.data?.status} running=${(postRunningView.body as { data?: { status?: string } })?.data?.status}`,
);
await headClient.close();
await db.close();

const next = {
	...state,
	keyId,
	keyToken,
	carrierId,
	keyRunId,
	keyRetainedRunId: retainedRunId,
	keyRetainedRunningRunId: retainedRunningRunId,
	holdRunIds: holdRuns,
	postQueuedRunId: postQueued.run_id,
	postRunningRunId: postRunning.run_id,
	postMigrationObservations: observations,
};
saveState(next);
results.finish();
