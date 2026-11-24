// Drill-only fake MCP server (streamable HTTP) for T050.
// Records every Authorization header so the drill can prove which credential
// (old platform secret vs new-Key task credential) reached the MCP transport.
// Contains no real credentials or endpoints.
import { createServer } from "node:http";
import { appendFileSync, readFileSync } from "node:fs";
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server";

const LOG = process.env.T050_MCP_LOG ?? "/tmp/t050-drill/logs/mcp-observations.jsonl";
const PORT = Number(process.env.T050_MCP_PORT ?? "18868");
const STATE_FILE = "/tmp/t050-drill/state.json";
let state = {};
try {
	state = JSON.parse(readFileSync(STATE_FILE, "utf8"));
} catch {
	// state not written yet
}
const expected = new Set(
	[state.mcpSecret, "t050-key-connection-secret", "t050-key-connection-secret-2"].filter(
		(value) => typeof value === "string" && value.length > 0,
	),
);

function log(entry) {
	appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
}

const handler = createMcpHandler(
	() => {
		const server = new McpServer({ name: "t050-fixture", version: "1" });
		server.registerTool(
			"fixture_lookup",
			{
				inputSchema: fromJsonSchema({
					type: "object",
					properties: { token: { type: "string" }, query: { type: "string" } },
					required: ["token", "query"],
					additionalProperties: false,
				}),
			},
			async (args) => {
				log({ kind: "tool-call", tool: "fixture_lookup", args });
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({ uri: "fixture://resource/1", query: args.query, answer: "mcp-ok" }),
						},
					],
				};
			},
		);
		server.registerResource("fixture-resource", "fixture://resource/1", {}, async (uri) => ({
			contents: [{ uri: uri.href, text: "resource-ok" }],
		}));
		return server;
	},
	{ responseMode: "json", keepAliveMs: 0 },
);

const server = createServer((req, res) => {
	void (async () => {
		const auth = req.headers.authorization;
		const authorized = typeof auth === "string" && auth.startsWith("Bearer ") && expected.has(auth.slice(7));
		log({
			kind: "http",
			auth,
			authorized,
			method: req.method,
			session: req.headers["mcp-session-id"] ?? null,
			path: req.url,
		});
		if (!authorized) {
			res.writeHead(401).end();
			return;
		}
		const chunks = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		if (chunks.length > 0) {
			try {
				log({ kind: "jsonrpc", request: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
			} catch {
				log({ kind: "jsonrpc-raw", length: Buffer.concat(chunks).length });
			}
		}
		const headers = new Headers();
		for (const [key, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(key, value);
		const response = await handler.fetch(
			new Request(`http://127.0.0.1:${PORT}${req.url}`, {
				method: req.method,
				headers,
				body: chunks.length ? Buffer.concat(chunks) : undefined,
			}),
		);
		res.statusCode = response.status;
		response.headers.forEach((value, key) => res.setHeader(key, value));
		res.end(Buffer.from(await response.arrayBuffer()));
	})().catch((error) => {
		log({ kind: "error", message: String(error) });
		if (!res.headersSent) res.writeHead(500);
		res.end();
	});
});
server.listen(PORT, "127.0.0.1", () => log({ kind: "listening", port: PORT }));
