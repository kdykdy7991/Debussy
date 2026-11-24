import type { TransactionSql } from "postgres";
import { txRows } from "../../persistence/postgres/repositories/tx.ts";
import { validateCommittedHandoff } from "../context-handoff.ts";
import { MAX_RESTORE_BYTES, MAX_RESTORE_ITEMS } from "./recovery-content.ts";

export interface HistoryRef {
	readonly kind: "evidence" | "history" | "handoff";
	readonly operationId: string;
	readonly sequenceStart: string;
	readonly sequenceEnd: string;
}

export interface HistoryRow {
	readonly sequence: string;
	readonly event_type: "assistant.message" | "tool.result" | "operation.handoff";
	readonly valid: boolean;
	/** Null means the saved payload exceeded the bounded read size. */
	readonly payload: unknown;
	readonly links?: { readonly history: HistoryRef; readonly evidence: readonly HistoryRef[] };
}
export type HistoryReader = (
	ref: HistoryRef,
	after: string | null,
	maxBytes: number,
) => Promise<HistoryRow[] | undefined>;
export type WithHistoryAccess = <T>(
	signal: AbortSignal,
	work: (read: HistoryReader) => Promise<T>,
) => Promise<T | undefined>;

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const INT64_MAX = 9_223_372_036_854_775_807n;

export function validRef(ref: HistoryRef): boolean {
	return (
		(ref.kind === "evidence" || ref.kind === "history" || ref.kind === "handoff") &&
		UUID.test(ref.operationId) &&
		/^[1-9]\d{0,18}$/.test(ref.sequenceStart) &&
		/^[1-9]\d{0,18}$/.test(ref.sequenceEnd) &&
		BigInt(ref.sequenceStart) <= BigInt(ref.sequenceEnd) &&
		BigInt(ref.sequenceEnd) <= INT64_MAX &&
		(ref.kind === "history" || ref.sequenceStart === ref.sequenceEnd)
	);
}

/** Reads only within the caller's existing authorized Task transaction. */
export async function readCommittedHistory(
	tx: TransactionSql,
	scope: { tenantId: string; taskId: string; operationSequence: number },
	ref: HistoryRef,
	after: string | null,
	maxBytes: number,
): Promise<HistoryRow[] | undefined> {
	if (!validRef(ref)) return;
	if (ref.kind === "handoff") {
		const [row] = await txRows(tx,
			`select case when octet_length(e.payload::text)<=$6::integer then e.payload end as payload,
			        o.result, o.context_committed_sequence::text as committed
			 from router_task_events e join router_operations o
			   on o.tenant_id=e.tenant_id and o.task_id=e.task_id and o.id=e.operation_id
			 where e.tenant_id=$1 and e.task_id=$2 and e.operation_id=$3 and e.sequence=$4::bigint
			   and e.event_type='operation.handoff' and not e.public_visible and e.schema_version=1
			   and o.operation_sequence<$5 and o.state='completed' and e.sequence<=o.context_committed_sequence`,
			scope.tenantId, scope.taskId, ref.operationId, ref.sequenceStart, scope.operationSequence, MAX_RESTORE_BYTES);
		if (!row) return;
		const handoff = await validateCommittedHandoff(tx, {
			...scope, operationId: ref.operationId, sequence: ref.sequenceStart,
			committed: String(row.committed), result: row.result, payload: row.payload,
		});
		if (!handoff) return;
		const { readBackRange, evidenceRefs, ...payload } = handoff;
		return after === null ? [{
			sequence: ref.sequenceStart,
			event_type: "operation.handoff",
			valid: true,
			payload,
			links: {
				history: { kind: "history", operationId: ref.operationId, ...readBackRange },
				evidence: evidenceRefs.map(({ sequence }) =>
					({ kind: "evidence", operationId: ref.operationId, sequenceStart: sequence, sequenceEnd: sequence })),
			},
		}] : [];
	}
	const values = [
		scope.tenantId,
		scope.taskId,
		ref.operationId,
		ref.sequenceStart,
		ref.sequenceEnd,
		after,
		maxBytes,
		scope.operationSequence,
	] as const;
	const query = (endpoints: boolean) =>
		txRows(
			tx,
			`with target as (
			select context_committed_sequence from router_operations
			where tenant_id=$1 and task_id=$2 and id=$3 and operation_sequence < $8
			  and state='completed' and context_committed_sequence >= $5::bigint
		), page as materialized (
			select e.sequence,e.event_type,e.payload,t.context_committed_sequence
			from router_task_events e cross join target t
			where e.tenant_id=$1 and e.task_id=$2 and e.operation_id=$3
			  and e.event_type in ('assistant.message','tool.result') and not e.public_visible
			  and e.sequence between $4::bigint and $5::bigint
			  and (($9::boolean and e.sequence in ($4::bigint,$5::bigint))
			    or (not $9::boolean and ($6::bigint is null or e.sequence > $6::bigint)))
			order by e.sequence limit $10
		)
		select e.sequence::text,e.event_type,
			case when e.event_type='assistant.message' then coalesce(jsonb_typeof(e.payload->'text')='string',false)
			     else coalesce(jsonb_typeof(e.payload->'content')='array',false)
			       and nullif(e.payload->>'toolCallId','') is not null
			       and (
					select count(*)=1 and coalesce(bool_and(m.sequence < e.sequence
					  and m.payload->>'tool_name'=e.payload->>'tool_name'
					  and (m.payload->>'server_id') is not distinct from (e.payload->>'server_id')
					  and (m.payload->>'provider') is not distinct from (e.payload->>'provider')),false)
					from (select sequence,payload from router_task_events
					  where tenant_id=$1 and task_id=$2 and operation_id=$3 and event_type='tool.call'
					    and not public_visible and sequence<=e.context_committed_sequence
					    and payload->>'toolCallId'=e.payload->>'toolCallId' limit 2) m
			       ) and (
					select count(*)=1 from (select 1 from router_task_events
					  where tenant_id=$1 and task_id=$2 and operation_id=$3 and event_type='tool.result'
					    and not public_visible and sequence<=e.context_committed_sequence
					    and payload->>'toolCallId'=e.payload->>'toolCallId' limit 2) m
			       )
			end as valid,
			case when not $9::boolean and octet_length(e.payload::text) <= $7::integer
			  then e.payload else null end as payload
		from page e order by e.sequence`,
			...values,
			endpoints,
			endpoints ? 2 : MAX_RESTORE_ITEMS + 1,
		);
	const endpoints = await query(true);
	if (
		endpoints.length !== (ref.sequenceStart === ref.sequenceEnd ? 1 : 2) ||
		endpoints.some((row) => row.valid !== true)
	)
		return;
	return (await query(false)).map((row) => ({
		sequence: String(row.sequence),
		event_type: row.event_type === "assistant.message" ? "assistant.message" : "tool.result",
		valid: row.valid === true,
		payload: row.payload,
	}));
}
