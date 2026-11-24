import type { UserMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { ContextDiagnostics, REQUEST_SAMPLE_LIMIT } from "../../src/orchestration/context-folding/diagnostics.ts";

const user: UserMessage = { role: "user", content: "fixture input", timestamp: 1 };
const state = {
	stepCount: 6,
	boundary: 3,
	foldedCount: 1,
	recentFolded: [0],
	protectedSteps: [],
	protectedStepsOmitted: 0,
	stale: [],
	staleOmitted: 0,
};

test("requires the observed conversion and cards before attributing a Fold to a dispatch", () => {
	const diagnostics = new ContextDiagnostics();
	const before = [user, user];
	const card: UserMessage = { ...user, content: "fixture card" };
	const view = [card];
	diagnostics.capture(before, view, state, [card], () => false);
	diagnostics.observeConversion(view, [user]);
	diagnostics.dispatch(1, view);
	diagnostics.capture(before, view, state, [card], () => false);
	diagnostics.observeConversion(view, view);
	diagnostics.dispatch(2, [...view]);
	diagnostics.capture(before, view, state, [card], () => false);
	diagnostics.observeConversion(view, view);
	diagnostics.dispatch(3, view);
	expect(diagnostics.report()).toMatchObject({
		providerStreamInvocations: 3,
		foldingRequests: 1,
		confirmedFoldedCount: 1,
		unmatchedCalls: 2,
		viewSamples: [{ callIndex: 3, newFoldedSteps: [0], before: { messages: 2 }, after: { messages: 1 } }],
	});
});

test("keeps cumulative counters and bounded recent samples across many requests", () => {
	const diagnostics = new ContextDiagnostics();
	const before = [user];
	const calls = REQUEST_SAMPLE_LIMIT + 17;
	for (let i = 1; i <= calls; i++) {
		diagnostics.capture(before, before, { ...state, foldedCount: 0, recentFolded: [] }, [], () => false);
		diagnostics.observeConversion(before, before);
		diagnostics.dispatch(i, before);
	}
	expect(diagnostics.report()).toMatchObject({ providerStreamInvocations: calls, omittedViewSamples: 17 });
	expect(diagnostics.report().viewSamples).toHaveLength(REQUEST_SAMPLE_LIMIT);
	expect(diagnostics.report().viewSamples.at(0)?.callIndex).toBe(18);
	const report = diagnostics.report();
	diagnostics.close();
	diagnostics.dispatch(calls + 1, before);
	expect(report.viewSamples).toHaveLength(REQUEST_SAMPLE_LIMIT);
	expect(diagnostics.report().providerStreamInvocations).toBe(calls);
});
