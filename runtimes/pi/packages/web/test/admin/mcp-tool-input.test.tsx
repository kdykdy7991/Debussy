import type { McpToolRef } from "@earendil-works/pi-protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { McpToolInputDetails, RevisionChanges } from "../../src/admin/pages/mcp-page.tsx";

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

test("compares tools by name across revisions and counts a combined edit once", () => {
	const tool = { name: "lookup", id: "1", description: "旧说明", inputSchemaHash: "a", inputSchema: { minimum: 1 } };
	const previous = {
		revision: 1,
		createdAt: "",
		config: { transport: "streamable_http", authentication: "none", endpoint: "https://example.org" },
		tools: [tool, { ...tool, name: "removed" }],
	} as const;
	const current = {
		...previous,
		revision: 2,
		tools: [
			{ ...tool, id: "2", description: "新说明", inputSchemaHash: "b", inputSchema: { minimum: 3 } },
			{ ...tool, name: "added" },
		],
	};
	const html = renderToStaticMarkup(<RevisionChanges current={current} previous={previous} />);
	for (const text of ["新增 1 · 删除 1 · 修改 1", "新增 · added", "删除 · removed", "旧说明", "新说明", "minimum&quot;: 1", "minimum&quot;: 3"]) {
		expect(html).toContain(text);
	}
	expect(renderToStaticMarkup(<RevisionChanges current={current} />)).toContain("缺少上一版本");
	expect(renderToStaticMarkup(<RevisionChanges current={previous} />)).toContain("初始版本");
	expect(renderToStaticMarkup(<RevisionChanges current={{ ...previous, revision: 2 }} previous={previous} />)).toContain("工具无变化");
});
