/**
 * T050 phase 50: rollback mode (PI_AAAS_LEGACY_ONLY=1) on the SAME build and the
 * SAME migrated database.
 *
 * Verifies: old interface keeps working end to end; new-Key HTTP is rejected (401);
 * the retained queued Key Run is neither claimed nor has its credentials cleaned up;
 * retained new data and old data are unchanged.
 */
import { writeFileSync } from "node:fs";
import { PostgresClient } from "/tmp/t050-build/packages/server/src/persistence/postgres/client.ts";
import {
	ADMIN_TOKEN_FILE,
	LOG_DIR,
	MCP_LOG,
	MODEL_LOG,
	Results,
	httpCall,
	loadState,
	pgUrl,
	poll,
	readSecret,
} from "./common.ts";
import { runLegacySuite } from "./legacy-suite.ts";
import { postMigrationRowChecks, snapshot } from "./snapshot.ts";

const state = loadState();
const results = new Results("50-rollback");
const port = 18869;
const adminToken = readSecret(ADMIN_TOKEN_FILE);
const db = new PostgresClient({ url: pgUrl(state.database) });

const ready = await poll(
	"rollback service ready",
	async () => (await httpCall(port, "/api/control/v1/usage?from=2026-11-01&to=2026-11-14", { token: adminToken })).status === 200,
	30_000,
);
results.check("50.0", "rollback-mode complete HTTP service is ready", ready, `port=${port} PI_AAAS_LEGACY_ONLY=1`);

// The retained Key Run must be visible as queued right before the rollback service starts.
const retainedBefore = await db.run(
	"select w.state, a.state as assignment_state from orchestration_work_items w left join orchestration_assignments a on a.work_item_id=w.id and a.tenant_id=w.tenant_id where w.tenant_id=$1 and w.id=$2",
	state.tenantId,
	state.keyRetainedRunId,
);
results.check(
	"50.1",
	"retained Key Run is queued before rollback starts",
	String(retainedBefore[0]?.state) === "queued" && String(retainedBefore[0]?.assignment_state) === "queued",
	`state=${retainedBefore[0]?.state} assignment=${retainedBefore[0]?.assignment_state}`,
);

// ---- old interface still works in rollback mode ----
const legacy = await runLegacySuite(
	{
		phase: "rollback",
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

// ---- new-Key HTTP must be unavailable ----
const keyRunAttempt = await httpCall(port, "/api/aaas/v1/runs", {
	method: "POST",
	token: state.keyToken,
	idempotencyKey: "t050-rollback-key-submit",
	body: { prompt: "t050-rollback new key submit", mcp_servers: [], credentials: { servers: {}, tools: {} } },
});
results.check(
	"50.2",
	"new-Key submit is rejected in rollback mode",
	keyRunAttempt.status === 401,
	`status=${keyRunAttempt.status} code=${(keyRunAttempt.body as { error?: { code?: string } })?.error?.code}`,
);
const keyUsageAttempt = await httpCall(port, "/api/aaas/v1/usage", { token: state.keyToken });
const keyMcpAttempt = await httpCall(port, "/api/aaas/v1/mcp-servers", { token: state.keyToken });
const keyReadAttempt = await httpCall(port, `/api/aaas/v1/runs/${state.keyRunId}`, { token: state.keyToken });
const keyAdminAttempt = await httpCall(port, "/api/admin/v1/aaas/keys", { token: adminToken });
results.check(
	"50.3",
	"all new-Key HTTP surfaces are unavailable in rollback mode",
	[keyUsageAttempt, keyMcpAttempt, keyReadAttempt, keyAdminAttempt].every((response) => [401, 404].includes(response.status)),
	`usage=${keyUsageAttempt.status} mcp_servers=${keyMcpAttempt.status} run_read=${keyReadAttempt.status} admin_keys=${keyAdminAttempt.status}`,
);

// ---- retained Key work is not claimed, credentials are not cleaned ----
const waitMs = 3_000;
await new Promise((resolve) => setTimeout(resolve, waitMs));
const retainedAfter = await db.run(
	"select w.state, a.state as assignment_state from orchestration_work_items w left join orchestration_assignments a on a.work_item_id=w.id and a.tenant_id=w.tenant_id where w.tenant_id=$1 and w.id=$2",
	state.tenantId,
	state.keyRetainedRunId,
);
const credentialAfter = await db.run(
	"select c.sealed, c.expires_at from orchestration_credentials c join orchestration_assignments a on a.credential_id=c.id where a.tenant_id=$1 and a.work_item_id=$2",
	state.tenantId,
	state.keyRetainedRunId,
);
const sealedAfter = credentialAfter[0]?.sealed as Record<string, unknown> | undefined;
results.check(
	"50.4",
	"retained Key Run is not claimed by the rollback Dispatcher",
	String(retainedAfter[0]?.state) === "queued" && String(retainedAfter[0]?.assignment_state) === "queued",
	`waited=${waitMs}ms state=${retainedAfter[0]?.state} assignment=${retainedAfter[0]?.assignment_state}`,
);
results.check(
	"50.5",
	"retained Key Run credentials are not cleaned up",
	sealedAfter !== undefined && Object.keys(sealedAfter).length > 0,
	`sealed_entries=${Object.keys(sealedAfter ?? {}).length}`,
);
const retainedRunning = await db.run(
	"select w.state, a.state as assignment_state from orchestration_work_items w join orchestration_assignments a on a.work_item_id=w.id and a.tenant_id=w.tenant_id where w.tenant_id=$1 and w.id=$2",
	state.tenantId,
	state.keyRetainedRunningRunId,
);
const runningSealed = await db.run(
	"select c.sealed from orchestration_credentials c join orchestration_assignments a on a.credential_id=c.id where a.tenant_id=$1 and a.work_item_id=$2",
	state.tenantId,
	state.keyRetainedRunningRunId,
);
const runningSealedValue = runningSealed[0]?.sealed as Record<string, unknown> | undefined;
results.check(
	"50.4b",
	"retained running Key Run stays running (not claimed/reset) in rollback mode",
	String(retainedRunning[0]?.state) === "running" && String(retainedRunning[0]?.assignment_state) === "running",
	`state=${retainedRunning[0]?.state} assignment=${retainedRunning[0]?.assignment_state}`,
);
results.check(
	"50.4c",
	"retained running Key Run credentials are not cleaned up",
	runningSealedValue !== undefined && Object.keys(runningSealedValue).length > 0,
	`sealed_entries=${Object.keys(runningSealedValue ?? {}).length}`,
);
const idempotencyAfter = await db.run(
	"select count(*)::int as n from aaas_key_idempotency where tenant_id=$1 and key_id=$2",
	state.tenantId,
	state.keyId,
);
results.check(
	"50.6",
	"retained Key idempotency records are untouched",
	Number(idempotencyAfter[0]?.n) >= 2,
	`records=${idempotencyAfter[0]?.n}`,
);

// ---- data invariants: old fixture rows and retained Key data unchanged ----
const snapshotRunIds = state.preMigrationSnapshotRunIds as string[];
const postSnapshot = await snapshot(db as never, state.tenantId, state, snapshotRunIds);
const preSnapshot = state.preMigrationSnapshot as { checksum: string };
results.check(
	"50.7",
	"old fixture immutable rows are unchanged across the rollback window",
	postSnapshot.checksum === preSnapshot.checksum,
	`pre=${preSnapshot.checksum.slice(0, 24)}… rollback=${postSnapshot.checksum.slice(0, 24)}…`,
);
const invariants = await postMigrationRowChecks(db as never, state.tenantId, snapshotRunIds);
results.check(
	"50.8",
	"0031 schema and Key data are retained (no drop / no column removal)",
	invariants.newTables.length === 5 && invariants.migrations.length === 31 && invariants.integrationKinds.every((row) => row.kind === "legacy" || row.kind === "internal_key_carrier"),
	`tables=${invariants.newTables.length} migrations=${invariants.migrations.length}`,
);
const keyData = await db.run(
	"select (select count(*)::int from aaas_api_keys where tenant_id=$1) as keys, (select count(*)::int from aaas_key_carriers where tenant_id=$1) as carriers, (select count(*)::int from aaas_key_mcp_grants where tenant_id=$1) as grants",
	state.tenantId,
);
results.check(
	"50.9",
	"retained new-Key rows (key / carrier / grant) are not deleted",
	Number(keyData[0]?.keys) >= 1 && Number(keyData[0]?.carriers) >= 1 && Number(keyData[0]?.grants) >= 1,
	`keys=${keyData[0]?.keys} carriers=${keyData[0]?.carriers} grants=${keyData[0]?.grants}`,
);
const oldAdminList = await httpCall(port, "/api/admin/v1/orchestration/integrations", { token: adminToken });
const listed = (oldAdminList.body as { data?: { id: string }[] })?.data ?? [];
results.check(
	"50.10",
	"rollback-mode old admin list still hides the internal carrier (compat build protections retained)",
	oldAdminList.status === 200 && !listed.some((row) => row.id === state.carrierId),
	`status=${oldAdminList.status} carrier=${state.carrierId}`,
);
writeFileSync(`${LOG_DIR}/rollback-legacy-suite.json`, `${JSON.stringify(legacy, null, 2)}\n`);
results.finish();
