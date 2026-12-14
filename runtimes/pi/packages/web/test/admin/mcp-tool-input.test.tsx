import type { McpToolRef } from "@earendil-works/pi-protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { McpToolInputDetails } from "../../src/admin/pages/mcp-page.tsx";

test("shows the tool's declared parameters and preserves the full input schema in a collapsed panel", () => {
	const tool: McpToolRef = {
		id: "tool-fixture",
		name: "findInmSatellites",
		description: null,
		inputSchemaHash: "fixture",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "卫星名称或编号" },
				limit: { type: ["integer", "null"], minimum: 1 },
			},
			required: ["query"],
			additionalProperties: false,
		},
	};
	const html = renderToStaticMarkup(<McpToolInputDetails tool={tool} />);
	expect(html).toContain('aria-label="findInmSatellites 的输入参数与 Schema"');
	expect(html).not.toMatch(/<details[^>]*\bopen\b/);
	expect(html).toContain("<code>query</code> <span>必填</span>");
	expect(html).toContain("<code>limit</code> <span>可选</span>");
	expect(html).toContain("integer | null");
	expect(html).toContain("卫星名称或编号");
	expect(html).toContain("&quot;minimum&quot;: 1");
	expect(html).toContain("&quot;additionalProperties&quot;: false");

	const empty = renderToStaticMarkup(
		<McpToolInputDetails tool={{ ...tool, inputSchema: { type: "object", additionalProperties: false } }} />,
	);
	expect(empty).toContain("Schema 未声明顶层参数");
	expect(empty).toContain("&quot;additionalProperties&quot;: false");
});
