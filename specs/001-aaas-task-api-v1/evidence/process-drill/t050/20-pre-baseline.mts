/**
 * T050 phase 20 (pre-migration baseline): exercise the OLD (HEAD) complete HTTP
 * service on the 0001-0030 database and save the baseline observations.
 */
import { writeFileSync } from "node:fs";
import {
	ADMIN_TOKEN_FILE,
	LOG_DIR,
	MCP_LOG,
	MODEL_LOG,
	Results,
	httpCall,
	loadState,
	poll,
	readSecret,
	saveState,
} from "./common.ts";
import { runLegacySuite } from "./legacy-suite.ts";

const state = loadState();
const results = new Results("20-pre-baseline");
const port = 18865;
const adminToken = readSecret(ADMIN_TOKEN_FILE);

const healthy = await poll("pre-migration HEAD service ready", async () => {
	const response = await httpCall(port, "/api/control/v1/usage?from=2026-11-01&to=2026-11-14", { token: adminToken });
	return response.status === 200;
}, 30_000);
results.check("20.0", "pre-migration HEAD complete HTTP service is ready", healthy, `port=${port} pid-log=logs/pre-baseline-head.log`);

const observations = await runLegacySuite(
	{
		phase: "pre",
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

const created = (observations.created ?? {}) as Record<string, string>;
writeFileSync(`${LOG_DIR}/pre-migration-http-baseline.json`, `${JSON.stringify(observations, null, 2)}\n`);
saveState({
	...state,
	preBaselineRunIds: [created.promptRunId, created.inputRunId, created.cancelRunId, created.debugRunId, created.eventWorkItemId].filter(
		(value) => typeof value === "string" && value.length > 0,
	),
	preBaselineCreated: created,
	preBaselineObservations: observations,
});
results.note(`pre-migration HTTP baseline saved to logs/pre-migration-http-baseline.json`);
results.finish();
