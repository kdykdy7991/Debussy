/**
 * T050: immutable-column snapshot of the pre-migration fixture rows.
 *
 * The snapshot deliberately keeps only columns that the migration (0031) and the
 * drill runtime must never rewrite. Runtime lifecycle columns (state / timestamps /
 * report / error) are tracked separately as observed state transitions, because a
 * deployed Dispatcher is expected to keep processing in-flight legacy Runs after
 * restart — that is execution semantics, not migration rewriting.
 *
 * `snapshot()` only uses SQL through the passed client, so it can run with either the
 * HEAD client (pre-migration capture) or the current client (post-migration check).
 */
import type { DrillState } from "./common.ts";
import { sha } from "./common.ts";

type Client = {
	run(query: string, ...params: unknown[]): Promise<Record<string, unknown>[]>;
};

const WORK_IMMUTABLE = [
	"id",
	"tenant_id",
	"integration_id",
	"alarm_id",
	"configuration_revision",
	"published_app_version_id",
	"settings",
	"principal_id",
	"conversation_id",
	"created_at",
	"origin",
	"task_prompt",
	"configuration_id",
	"orchestration_version_id",
	"request_contract",
	"request_hash_version",
	"external_ref_type",
	"external_ref_id",
	"metadata",
] as const;
const ASSIGNMENT_IMMUTABLE = ["id", "tenant_id", "integration_id", "work_item_id", "event_id", "credential_id", "turn_id", "created_at"] as const;

/** Columns that exist both before and after 0031, so the checksums stay comparable. */
export async function snapshot(client: Client, tenantId: string, state: DrillState, runIds: readonly string[]) {
	// Scope to the pre-migration fixture Integration: the drill intentionally adds a
	// new-Key internal carrier later, which must not change the old-row checksum.
	const integrations = await client.run(
		"select id,tenant_id,published_app_id,published_app_version_id,name,enabled,secret_hash,revision,settings,created_at,configuration_id,orchestration_version_id from orchestration_integrations where tenant_id=$1 and id=$2 order by id",
		tenantId,
		state.integrationId,
	);
	const workItems = await client.run(
		`select ${WORK_IMMUTABLE.join(",")} from orchestration_work_items where tenant_id=$1 and id=any($2::uuid[]) order by id`,
		tenantId,
		runIds,
	);
	const events = await client.run(
		"select id,tenant_id,integration_id,event_id,alarm_id,input,request_hash,work_item_id,request_hash_version,created_at from orchestration_events where tenant_id=$1 and work_item_id=any($2::uuid[]) order by id",
		tenantId,
		runIds,
	);
	const credentials = await client.run(
		"select id,tenant_id,integration_id,work_item_id,sealed,expires_at from orchestration_credentials where tenant_id=$1 and work_item_id=any($2::uuid[]) order by id",
		tenantId,
		runIds,
	);
	const assignments = await client.run(
		`select ${ASSIGNMENT_IMMUTABLE.join(",")} from orchestration_assignments where tenant_id=$1 and work_item_id=any($2::uuid[]) order by id`,
		tenantId,
		runIds,
	);
	const principals = await client.run(
		"select p.id,p.tenant_id,p.published_app_id,p.principal_type,p.subject_hash,p.status,p.integration_id from principals p join orchestration_work_items w on w.principal_id=p.id where w.tenant_id=$1 and w.id=any($2::uuid[]) order by p.id",
		tenantId,
		runIds,
	);
	const conversations = await client.run(
		"select c.id,c.tenant_id,c.published_app_id,c.published_app_version_id,c.owner_principal_id,c.title,c.status,c.source,c.integration_id,c.configuration_id,c.orchestration_version_id from conversations c join orchestration_work_items w on w.conversation_id=c.id where w.tenant_id=$1 and w.id=any($2::uuid[]) order by c.id",
		tenantId,
		runIds,
	);
	const mcpServers = await client.run(
		"select id,tenant_id,name,status,current_revision from mcp_servers where tenant_id=$1 order by id",
		tenantId,
	);
	const mcpRevisions = await client.run(
		"select mcp_server_id,revision,tenant_id,transport,endpoint,authentication from mcp_server_revisions where tenant_id=$1 order by mcp_server_id,revision",
		tenantId,
	);
	const mcpSecrets = await client.run(
		"select id,tenant_id,mcp_server_id,encode(ciphertext,'hex') as ciphertext,encode(nonce,'hex') as nonce,encode(auth_tag,'hex') as auth_tag,key_version from mcp_secrets where tenant_id=$1 order by id",
		tenantId,
	);
	const appVersions = await client.run(
		"select id,tenant_id,published_app_id,version_number,source_agent_revision,runtime_spec,runtime_spec_hash,status from published_app_versions where tenant_id=$1 order by id",
		tenantId,
	);
	const orchestrationVersions = await client.run(
		"select id,tenant_id,configuration_id,snapshot,source_draft_revision,runtime_spec,runtime_spec_hash from orchestration_versions where tenant_id=$1 order by id",
		tenantId,
	);
	const usageEvents = await client.run(
		"select id,tenant_id,published_app_id,conversation_id,sequence,event_type,payload from conversation_events where tenant_id=$1 and id=$2",
		tenantId,
		state.usageEventId,
	);
	const usageConversation = await client.run(
		"select id,tenant_id,published_app_id,published_app_version_id,owner_principal_id,title,status,source,integration_id from conversations where tenant_id=$1 and id=$2",
		tenantId,
		state.usageConversationId,
	);
	const states = await client.run(
		"select id,state from orchestration_work_items where tenant_id=$1 and id=any($2::uuid[]) order by id",
		tenantId,
		runIds,
	);
	const rows = {
		integrations,
		workItems,
		events,
		credentials,
		assignments,
		principals,
		conversations,
		mcpServers,
		mcpRevisions,
		mcpSecrets,
		appVersions,
		orchestrationVersions,
		usageEvents,
		usageConversation,
	};
	return {
		checksum: sha(rows),
		rows,
		runStates: states.map((row) => ({ id: String(row.id), state: String(row.state) })),
	};
}

/** Snapshot 0031-specific invariants: old rows stay legacy / key_id NULL / no 0031 rewrite. */
export async function postMigrationRowChecks(client: Client, tenantId: string, runIds: readonly string[]) {
	const integrationKinds = await client.run(
		"select id,kind from orchestration_integrations where tenant_id=$1 order by id",
		tenantId,
	);
	const keyIds = await client.run(
		"select id,key_id,task_id,capability_snapshot from orchestration_work_items where tenant_id=$1 and id=any($2::uuid[]) order by id",
		tenantId,
		runIds,
	);
	const migrations = await client.run("select version from _migrations order by version");
	const newTables = await client.run(
		"select table_name from information_schema.tables where table_schema=current_schema() and table_name like 'aaas_%' order by table_name",
	);
	return {
		integrationKinds,
		keyIds,
		migrations: migrations.map((row) => String(row.version)),
		newTables: newTables.map((row) => String(row.table_name)),
	};
}
