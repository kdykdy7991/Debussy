import { expect, test } from "vitest";
import { operationOverview } from "../../src/orchestration/router-operation-overview.ts";

const event = (type: string, payload: Record<string, unknown>) => ({ type, payload: { schemaVersion: 1, ...payload } });
test("missing evidence, explicit zero and legacy projections are distinct", () => {
	expect(operationOverview([], null, null)).toEqual({
		folded_steps: null,
		confirmed_restores: null,
		inherited_handoffs: null,
		total_tokens: null,
	});
	const fold = event("context.fold", {
		requests: { confirmedFoldedCount: 0 },
		budget: { projection: { omittedInheritance: 0, inheritance: [{ mode: "index" }, { mode: "original" }] } },
	});
	expect(operationOverview([fold], null, 2178)).toEqual({
		folded_steps: 0,
		confirmed_restores: null,
		inherited_handoffs: 1,
		total_tokens: 2178,
	});
	const rejected = event("context.inheritance", {
		budgetRejection: "tokens",
		inheritance: [{ mode: "full" }],
		omittedInheritance: 0,
	});
	expect(operationOverview([fold, rejected], null, 2178).inherited_handoffs).toBe(0);
	expect(
		operationOverview(
			[event("context.inheritance", { inheritance: [{ mode: "full" }], omittedInheritance: 2 })],
			null,
			0,
		).inherited_handoffs,
	).toBeNull();
});
