import { expect, test } from "vitest";
import type { ContextReport } from "../../src/orchestration/context-folding/folding-state.ts";
import { projectBusinessText, REFOLD_PROTOCOL_VERSION } from "../../src/orchestration/context-folding/fold-protocol.ts";
import {
	completeOperationHandoff,
	type HandoffSources,
	prepareOperationHandoff,
} from "../../src/orchestration/context-handoff.ts";

const final = { status: "matched", id: "assistant-1", callIndex: 2, stopReason: "stop", hasToolCalls: false } as const;
const report: ContextReport = {
	protocolVersion: REFOLD_PROTOCOL_VERSION,
	finalAssistant: final,
	finalContainsKnownSecret: false,
	toolHistory: "complete",
	progress: [],
	progressClipped: false,
	folding: {
		stepCount: 1,
		boundary: 0,
		foldingPasses: 0,
		foldedCount: 0,
		foldedSteps: [],
		missingProgress: 0,
		invalidStale: 0,
		outOfWindow: 0,
		protectedStale: 0,
	},
};
const sources: HandoffSources = {
	range: { sequenceStart: "5", sequenceEnd: "13" },
	matchesFinal: true,
	hasUnpairedTools: false,
	unreadable: false,
	limited: false,
	evidenceRefs: [],
	missingEvidence: false,
};

test("keeps the complete projected conclusion and can replace without PROGRESS or inferred evidence", () => {
	const projected = projectBusinessText("PROGRESS: scan results\nSTALE: 1\n\nInventory confirmed.\n");
	const draft = prepareOperationHandoff(projected, report, false);
	expect(completeOperationHandoff(draft, sources)).toEqual({
		schemaVersion: 1,
		mode: "replace",
		conclusion: "\nInventory confirmed.\n",
		progress: [],
		evidenceRefs: [],
		openItems: [],
		constraints: [],
		readBackRange: sources.range,
		limitations: ["open_items_not_identified", "constraints_not_identified", "evidence_not_identified"],
	});
});

test("reads explicit fields outside fences and uses only verified references", () => {
	const draft = prepareOperationHandoff(
		"Confirmed\nEvidence: retained fact\n未完成事项：Review next batch\n约束：Read only\n~~~txt\nEvidence: invented\nConstraint: ignored\n~~~",
		{ ...report, progress: [{ step: 0, text: "read device" }] },
		false,
	);
	expect(draft.evidence).toEqual(["retained fact"]);
	expect(
		completeOperationHandoff(draft, {
			...sources,
			evidenceRefs: [{ kind: "tool.result", sequence: "7" }],
		}),
	).toMatchObject({
		mode: "replace",
		progress: [{ step: 0, text: "read device" }],
		openItems: ["Review next batch"],
		constraints: ["Read only"],
		evidenceRefs: [{ kind: "tool.result", sequence: "7" }],
		limitations: [],
	});
});

test.each([
	{ text: "", report, pending: false, reason: "empty_conclusion" },
	{ text: projectBusinessText("PROGRESS: scan\nSTALE: 1"), report, pending: false, reason: "empty_conclusion" },
	{ text: "answer", report: undefined, pending: false, reason: "final_assistant_unconfirmed" },
	{
		text: "answer",
		report: { ...report, finalAssistant: { status: "unknown" } },
		pending: false,
		reason: "final_assistant_unconfirmed",
	},
	{
		text: "answer",
		report: { ...report, finalAssistant: { ...final, stopReason: "length" } },
		pending: false,
		reason: "final_response_incomplete",
	},
	{
		text: "answer",
		report: { ...report, finalAssistant: { ...final, hasToolCalls: true } },
		pending: false,
		reason: "unfinished_tool_calls",
	},
	{ text: "answer", report, pending: true, reason: "unfinished_tool_calls" },
	{
		text: "answer",
		report: { ...report, toolHistory: "unknown" },
		pending: false,
		reason: "tool_history_unconfirmed",
	},
	{ text: "🟦".repeat(2001), report, pending: false, reason: "conclusion_over_limit" },
	{
		text: "answer with secret",
		report: { ...report, finalContainsKnownSecret: true },
		pending: false,
		reason: "sensitive_conclusion",
	},
] satisfies { text: string; report?: ContextReport; pending: boolean; reason: string }[])(
	"uses fallback for $reason",
	({ text, report, pending, reason }) => {
		const result = completeOperationHandoff(prepareOperationHandoff(text, report, pending), sources);
		expect(result.mode).toBe("fallback");
		expect(result.limitations).toContain(reason);
		if (reason === "sensitive_conclusion" || reason === "conclusion_over_limit") expect(result.conclusion).toBe("");
	},
);

test("bounds optional progress and falls back for excess required fields", () => {
	const progress = Array.from({ length: 22 }, (_, i) => ({ step: i, text: "🟦".repeat(245) }));
	const text = [
		...Array.from({ length: 51 }, (_, n) => `Evidence: ${n}`),
		...Array.from({ length: 11 }, (_, n) => `Open item: ${n}`),
		...Array.from({ length: 11 }, (_, n) => `Constraint: ${n}`),
		`Constraint: ${"x".repeat(241)}`,
	].join("\n");
	const draft = prepareOperationHandoff(text, { ...report, progress }, false);
	const result = completeOperationHandoff(draft, sources);
	expect(draft.evidence).toHaveLength(50);
	expect(result).toMatchObject({ mode: "fallback", flags: { progressClipped: true }, conclusion: text });
	expect(result.openItems).toHaveLength(10);
	expect(result.constraints).toHaveLength(10);
	expect(result.progress).toHaveLength(20);
	expect(result.progress[0]).toEqual({ step: 2, text: "🟦".repeat(240) });
	expect(result.limitations).toEqual(expect.arrayContaining(["progress_clipped", "explicit_fields_incomplete"]));
	expect(prepareOperationHandoff("complete", { ...report, progress }, false).data.mode).toBe("replace");
});

test("degrades unreadable sources, unresolved required evidence and a local construction exception", () => {
	const draft = prepareOperationHandoff("complete", report, false);
	expect(completeOperationHandoff(draft, { ...sources, unreadable: true })).toMatchObject({
		mode: "fallback",
		readBackRange: null,
		limitations: expect.arrayContaining(["source_history_unavailable"]),
	});
	expect(completeOperationHandoff(draft, { ...sources, missingEvidence: true })).toMatchObject({
		mode: "fallback",
		limitations: expect.arrayContaining(["explicit_evidence_unverified"]),
		evidenceRefs: [],
	});
	const invalid = {
		...report,
		get progress(): ContextReport["progress"] {
			throw new Error("invalid report");
		},
	};
	expect(prepareOperationHandoff("complete", invalid, false).data).toMatchObject({
		mode: "fallback",
		limitations: ["construction_failed"],
		conclusion: "",
	});
	expect(completeOperationHandoff(draft, undefined)).toMatchObject({
		mode: "fallback",
		limitations: ["construction_failed"],
		readBackRange: null,
	});
});
