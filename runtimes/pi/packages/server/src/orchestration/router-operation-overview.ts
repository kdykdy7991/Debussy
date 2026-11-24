function object(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function count(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function inheritanceCount(report: Record<string, unknown>): number | null {
	if (report.budgetRejection || report.path === "legacy") return 0;
	const saved = count(report.inheritedHandoffs);
	if (saved !== null) return saved;
	if (report.omittedInheritance !== 0 || !Array.isArray(report.inheritance)) return null;
	let inherited = 0;
	for (const choice of report.inheritance) {
		const mode = object(choice).mode;
		if (mode === "full" || mode === "index") inherited++;
		else if (mode !== "original") return null;
	}
	return inherited;
}

export function operationOverview(
	events: readonly Record<string, unknown>[],
	snapshot: unknown,
	totalTokens: number | null,
) {
	const payload = (type: string) =>
		object(events.find((event) => event.type === type && object(event.payload).schemaVersion === 1)?.payload);
	const fold = payload("context.fold");
	const decision = payload("context.inheritance");
	const budget = object(fold.budget);
	const projection = object(budget.projection);
	const last = object(Array.isArray(projection.attempts) ? projection.attempts.at(-1) : undefined);
	const full = count(last.full);
	const index = count(last.index);
	const projected =
		budget.failedStage === "projection" || last.reason
			? 0
			: full !== null && index !== null
				? full + index
				: inheritanceCount(projection);
	return {
		folded_steps: count(object(fold.requests).confirmedFoldedCount) ?? count(object(snapshot).folded_steps),
		confirmed_restores:
			count(payload("context.restore").confirmedCalls) ??
			count(fold.confirmedRestoreCalls) ??
			count(object(snapshot).confirmed_restores),
		inherited_handoffs: inheritanceCount(decision) ?? projected ?? count(object(snapshot).inherited_handoffs),
		total_tokens: totalTokens,
	};
}
