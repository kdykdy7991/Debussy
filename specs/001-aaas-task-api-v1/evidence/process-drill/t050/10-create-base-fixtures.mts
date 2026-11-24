/**
 * T050 phase 10: create the pre-migration (0030 schema) legacy fixture set with the
 * PRE-UPGRADE (git HEAD d0b847f) code paths.
 *
 * Creates: tenant, agent/app/version, platform MCP server + sealed platform secret,
 * independent orchestration configuration/version (target of the platform config),
 * a legacy oi_ Integration with settings + tool bindings, six historical Runs
 * (completed-prompt / completed-input / cancelled / failed / queued / running) with
 * their principal/conversation/event/sealed credential/assignment rows, and an old
 * embed usage event.
 *
 * Writes /tmp/t050-drill/state.json and logs/pre-migration-snapshot.json.
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { PostgresClient } from "/tmp/t050-head2/packages/server/src/persistence/postgres/client.ts";
import { settingsSchema } from "/tmp/t050-head2/packages/server/src/orchestration/contracts.ts";
import { WorkCredentialBox } from "/tmp/t050-head2/packages/server/src/orchestration/credentials.ts";
import { createRun } from "/tmp/t050-head2/packages/server/src/orchestration/aaas.ts";
import { OrchestrationStore } from "/tmp/t050-head2/packages/server/src/orchestration/store.ts";
import { McpSecretBox } from "/tmp/t050-head2/packages/server/src/publishing/mcp/secret-box.ts";
import { canonicalJson, sha256Hex } from "/tmp/t050-head2/packages/server/src/publishing/runtime-spec/hash.ts";
import { parseRuntimeSpec } from "/tmp/t050-head2/packages/server/src/publishing/runtime-spec/schema.ts";
import {
	MASTER_KEY_FILE,
	MCP_ENDPOINT,
	Results,
	type DrillState,
	loadState,
	pgUrl,
	readSecret,
	saveState,
	stable,
} from "./common.ts";

const state = loadState();
const database = state.database;
const masterKey = Uint8Array.from(Buffer.from(readSecret(MASTER_KEY_FILE), "base64"));
if (masterKey.byteLength !== 32) throw new Error("drill master key must be 32 bytes");
const box = new WorkCredentialBox(masterKey);
const client = new PostgresClient({ url: pgUrl(database) });
const results = new Results("10-base-fixtures");
const tenantId = randomUUID();

const TOOL_SCHEMA = {
	type: "object",
	properties: { token: { type: "string" }, query: { type: "string" } },
	required: ["token", "query"],
	additionalProperties: false,
} as const;
const TOOL_SCHEMA_HASH = sha256Hex(canonicalJson(TOOL_SCHEMA));

function mcpCapability(mcpServerId: string) {
	return [
		{
			mcpServerId,
			revision: 1,
			transport: "streamable_http",
			endpoint: MCP_ENDPOINT,
			authentication: "bearer",
			tools: [
				{
					name: "fixture_lookup",
					description: null,
					inputSchema: TOOL_SCHEMA,
					inputSchemaHash: TOOL_SCHEMA_HASH,
				},
			],
		},
	];
}

function parseSpec(input: unknown) {
	const parsed = parseRuntimeSpec(input);
	if (!parsed.ok) throw new Error(`runtime spec invalid: ${parsed.errors.join("; ")}`);
	return parsed.spec;
}

async function main(): Promise<void> {
	const agentId = randomUUID();
	const appId = randomUUID();
	const versionId = randomUUID();
	const configId = randomUUID();
	const orchestrationVersionId = randomUUID();
	const mcpServerId = `mcp_${randomUUID()}`;
	const mcpServerUuid = mcpServerId.slice(4);
	const mcpSecret = `t050-platform-secret-${randomUUID().slice(0, 8)}`;

	// ---- tenant / published app / published version (legacy oracle for old Runs) ----
	await client.run("insert into tenants(id,name,status) values ($1,'t050-drill','active')", tenantId);
	await client.run(
		"insert into agent_definitions(id,tenant_id,name,revision,draft_config,created_by) values ($1,$2,'t050-agent',1,$3::jsonb,$2)",
		agentId,
		tenantId,
		{ prompt: "t050 legacy prompt", model: { provider: "fake", modelId: "fake-model" }, tools: [] },
	);
	await client.run(
		`insert into published_apps(id,tenant_id,agent_definition_id,public_app_id,name,status,access_mode,created_by)
		 values ($1,$2,$3,$4,'t050-chat','active','anonymous',$2)`,
		appId,
		tenantId,
		agentId,
		`pub_${appId}`,
	);
	const chatSpec = parseSpec({
		schemaVersion: 1,
		publishedAppVersionId: `pav_${versionId}`,
		agent: { systemPrompt: "t050 legacy history oracle", model: { provider: "fake", modelId: "fake-model" } },
		capabilities: { mcpServers: mcpCapability(mcpServerId) },
		contextPolicy: {},
		runtimePolicy: { profile: "chat-only" },
		securityPolicyVersion: "sp_001",
	});
	await client.run(
		`insert into published_app_versions(id,tenant_id,published_app_id,version_number,source_agent_revision,snapshot,runtime_spec,runtime_spec_hash,status,created_by)
		 values ($1,$2,$3,1,1,'{}',$4::jsonb,$5,'ready',$2)`,
		versionId,
		tenantId,
		appId,
		chatSpec,
		sha256Hex(canonicalJson(chatSpec)),
	);
	await client.run("update published_apps set current_version_id=$1 where id=$2", versionId, appId);

	// ---- independent orchestration configuration/version (platform config for new Keys) ----
	const platformSnapshot = {
		modelId: "fake-model",
		systemPrompt: "t050 platform execution",
		parameters: {},
		mcpServers: [{ mcpServerId, revision: 1, toolNames: ["fixture_lookup"] }],
		skills: [],
	};
	const platformSpec = parseSpec({
		schemaVersion: 1,
		publishedAppVersionId: `orv_${orchestrationVersionId}`,
		agent: { systemPrompt: "t050 platform execution", model: { provider: "fake", modelId: "fake-model" } },
		capabilities: { mcpServers: mcpCapability(mcpServerId) },
		contextPolicy: {},
		runtimePolicy: { profile: "chat-only" },
		securityPolicyVersion: "sp_001",
	});
	await client.run(
		"insert into orchestration_configurations(id,tenant_id,name,draft,draft_revision) values ($1,$2,'t050-platform',$3::jsonb,1)",
		configId,
		tenantId,
		platformSnapshot,
	);
	await client.run(
		`insert into orchestration_versions(id,tenant_id,configuration_id,snapshot,source_draft_revision,runtime_spec,runtime_spec_hash)
		 values ($1,$2,$3,$4::jsonb,1,$5::jsonb,$6)`,
		orchestrationVersionId,
		tenantId,
		configId,
		platformSnapshot,
		platformSpec,
		sha256Hex(canonicalJson(platformSpec)),
	);

	// ---- platform MCP server + revision + tool + sealed platform secret (old code path shapes) ----
	await client.run(
		`insert into mcp_servers(id,tenant_id,name,status,current_revision,created_by)
		 values ($1,$2,'t050-fixture','enabled',1,$2)`,
		mcpServerUuid,
		tenantId,
	);
	await client.run(
		`insert into mcp_server_revisions(mcp_server_id,tenant_id,revision,transport,endpoint,authentication,created_by)
		 values ($1,$2,1,'streamable_http',$3,'bearer',$2)`,
		mcpServerUuid,
		tenantId,
		MCP_ENDPOINT,
	);
	await client.run(
		`insert into mcp_tools(id,tenant_id,mcp_server_id,mcp_revision,name,description,input_schema,input_schema_hash)
		 values ($1,$2,$3,1,'fixture_lookup',null,$4::jsonb,$5)`,
		randomUUID(),
		tenantId,
		mcpServerUuid,
		TOOL_SCHEMA,
		TOOL_SCHEMA_HASH,
	);
	const sealed = new McpSecretBox(masterKey).seal(tenantId, mcpServerUuid, mcpSecret);
	await client.run(
		`insert into mcp_secrets(id,tenant_id,mcp_server_id,ciphertext,nonce,auth_tag,key_version)
		 values ($1,$2,$3,$4,$5,$6,1)`,
		randomUUID(),
		tenantId,
		mcpServerUuid,
		Buffer.from(sealed.ciphertext),
		Buffer.from(sealed.nonce),
		Buffer.from(sealed.authTag),
	);

	// ---- legacy oi_ Integration created through the old store path ----
	const store = new OrchestrationStore(client, tenantId, box);
	const settings = settingsSchema.parse({
		allowedModels: ["fake-model"],
		bindings: [
			{
				mcpServerId,
				toolName: "fixture_lookup",
				parameter: "token",
				credential: "fixture_token",
			},
		],
		queueTimeoutMs: 3_600_000,
	});
	const integration = await store.createIntegration(appId, versionId, "t050-legacy", settings);
	const integrationRecord = await store.getIntegration(integration.id);
	results.pass("10.1", "legacy integration created through HEAD store", `id=${integration.id} name=${integrationRecord.name}`);

	// ---- historical Runs through the HEAD run-creation path ----
	const credentials = { fixture_token: "t050-legacy-credential-0001" };
	const completedPrompt = await createRun(store, integrationRecord, "evt-t050-completed-prompt", {
		prompt: "t050 completed prompt history",
		credentials,
	});
	await store.complete((await store.claim())!.id, "t050 historical completed result", null);

	const completedInput = await createRun(store, integrationRecord, "evt-t050-completed-input", {
		input: { alarm: "T050", ticket: { id: "T050-INPUT-1", summary: "historical input run" } },
		credentials,
	});
	await store.complete((await store.claim())!.id, "t050 historical input result", null);

	const cancelled = await createRun(store, integrationRecord, "evt-t050-cancelled", {
		prompt: "t050 cancelled history",
		credentials,
	});
	await store.cancel(cancelled.run_id, integration.id);

	const failed = await createRun(store, integrationRecord, "evt-t050-failed", {
		prompt: "t050 failed history",
		credentials,
	});
	const failedClaim = await store.claim();
	await store.complete(failedClaim!.id, null, "EXECUTION_FAILED");

	results.pass("10.2", "four stable historical Runs created (completed-prompt/completed-input/cancelled/failed)", JSON.stringify({ completedPrompt, completedInput, cancelled, failed }));

	// ---- an old embed usage event (chat source, usage view aggregation input) ----
	const principalId = randomUUID();
	const usageConversationId = randomUUID();
	const usageEventId = randomUUID();
	const subjectHash = sha256Hex(`t050-usage-subject-${principalId}`);
	await client.run(
		`insert into principals(id,tenant_id,published_app_id,principal_type,subject_hash,status)
		 values ($1,$2,$3,'anonymous_visitor',$4,'active')`,
		principalId,
		tenantId,
		appId,
		subjectHash,
	);
	await client.run(
		`insert into conversations(id,tenant_id,published_app_id,published_app_version_id,owner_principal_id,title,status,last_event_sequence)
		 values ($1,$2,$3,$4,$5,'t050 usage history','active',1)`,
		usageConversationId,
		tenantId,
		appId,
		versionId,
		principalId,
	);
	await client.run(
		`insert into conversation_events(id,tenant_id,published_app_id,conversation_id,sequence,event_type,turn_id,payload)
		 values ($1,$2,$3,$4,1,'turn/end',$5,$6::jsonb)`,
		usageEventId,
		tenantId,
		appId,
		usageConversationId,
		randomUUID(),
		{ usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30 } },
	);

	// ---- record state ----
	const next: DrillState = {
		...state,
		tenantId,
		agentId,
		appId,
		versionId,
		configId,
		orchestrationVersionId,
		mcpServerId,
		mcpServerUuid,
		mcpSecret,
		integrationId: integration.id,
		integrationToken: integration.token,
		usageConversationId,
		usageEventId,
		completedPromptRunId: completedPrompt.run_id,
		completedInputRunId: completedInput.run_id,
		cancelledRunId: cancelled.run_id,
		failedRunId: failed.run_id,
	};
	const migrationRows = (await client.run("select version from _migrations order by version")).map((row) => String(row.version));
	next.preMigrationMigrations = { count: migrationRows.length, last: migrationRows.at(-1), has0031: migrationRows.some((v) => v.startsWith("0031")) };

	// pre-migration immutable snapshot (shared pre-0031 columns only)
	const runIds = [completedPrompt.run_id, completedInput.run_id, cancelled.run_id, failed.run_id];
	saveState(next);
	results.check("10.3", "pre-migration schema is 0001-0030 only", migrationRows.length === 30 && !next.preMigrationMigrations.has0031, `rows=${migrationRows.length} last=${migrationRows.at(-1)}`);
	results.finish();
}

await main();
