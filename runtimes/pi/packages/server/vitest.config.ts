import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import workspaceVitest from "../../vitest.base.ts";

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		reporters: process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["dot"],
	},
	resolve: {
		alias: [
			// The opt-in acceptance uses the workspace provider, including protocol fixes under test.
			...(process.env.PI_NODE8_EVIDENCE || process.env.PI_REFOLD_V12_STAGE || process.env.PI_REFOLD_V13_EVIDENCE || process.env.PI_CONTEXT_PERFORMANCE
				? workspaceVitest.resolve?.alias ?? [] : []),
			{
				find: /^@earendil-works\/pi-coding-agent\/skills$/,
				replacement: fileURLToPath(new URL("../coding-agent/src/skills.ts", import.meta.url)),
			},
			{
				find: /^@earendil-works\/pi-coding-agent$/,
				replacement: fileURLToPath(new URL("../coding-agent/src/index.ts", import.meta.url)),
			},
			{
				find: /^@earendil-works\/pi-protocol$/,
				replacement: fileURLToPath(new URL("../protocol/src/index.ts", import.meta.url)),
			},
		],
	},
});
