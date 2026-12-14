import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import type { AdminSandboxEgressPolicy } from "@earendil-works/pi-protocol";
import { z } from "zod";
import type { PostgresClient } from "../persistence/postgres/client.ts";
import { txRows } from "../persistence/postgres/repositories/tx.ts";
import { sandboxEgressAllowlist } from "../runtime/sandbox-egress.ts";
import { OrchestrationError } from "./contracts.ts";

const entriesSchema = z.array(
	z
		.string()
		.regex(/^[0-9.]+(?::[0-9]+)?$/)
		.max(21),
);
const editSchema = z
	.object({
		entries: entriesSchema.max(128),
		expected_revision: z.number().int().min(0).max(2_147_483_646),
	})
	.strict();

export async function readSandboxEgressPolicy(
	client: PostgresClient,
	tenantId: string,
	fallback?: ReadonlySet<string>,
): Promise<AdminSandboxEgressPolicy> {
	const [row] = await client.run(
		"select sandbox_egress_allowlist, sandbox_egress_revision from tenants where id=$1",
		tenantId,
	);
	if (!row) throw new OrchestrationError(404, "TENANT_NOT_FOUND", "租户不存在");
	return {
		entries:
			row.sandbox_egress_allowlist === null
				? [...(fallback ?? [])]
				: [...sandboxEgressAllowlist(entriesSchema.parse(row.sandbox_egress_allowlist).join(","))],
		revision: Number(row.sandbox_egress_revision),
	};
}

export async function saveSandboxEgressPolicy(
	client: PostgresClient,
	tenantId: string,
	body: unknown,
	requestId: string,
): Promise<AdminSandboxEgressPolicy> {
	const input = editSchema.parse(body);
	if (!input.entries.every(isIPv4)) throw new OrchestrationError(400, "INVALID_REQUEST", "每项只填写有效的 IPv4 地址");
	const entries = [...new Set(input.entries)];
	return client.transaction(async (tx) => {
		const [row] = await txRows(
			tx,
			`update tenants set sandbox_egress_allowlist=$2::text::jsonb, sandbox_egress_revision=sandbox_egress_revision+1
			where id=$1 and sandbox_egress_revision=$3 returning sandbox_egress_revision`,
			tenantId,
			JSON.stringify(entries),
			input.expected_revision,
		);
		if (!row) throw new OrchestrationError(409, "SANDBOX_EGRESS_REVISION_CONFLICT", "白名单已被更新，请刷新后再编辑");
		const revision = Number(row.sandbox_egress_revision);
		await txRows(
			tx,
			`insert into audit_events(id,tenant_id,actor_type,actor_id,action,resource_type,resource_id,request_id,metadata)
			values ($1,$2,'platform_admin',$2::uuid::text,'sandbox.egress.update','tenant',$2::uuid::text,$3,$4::text::jsonb)`,
			randomUUID(),
			tenantId,
			requestId,
			JSON.stringify({ revision, entry_count: entries.length }),
		);
		return { entries, revision };
	});
}
