// Drill-only fake OpenAI-compatible chat completions server for T050.
// Never used outside the isolated drill; contains no real credentials.
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";

const LOG = process.env.T050_MODEL_LOG ?? "/tmp/t050-drill/logs/model-observations.jsonl";
const PORT = Number(process.env.T050_MODEL_PORT ?? "18866");

function log(entry) {
	appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
}

const server = createServer(async (req, res) => {
	const chunks = [];
	for await (const chunk of req) chunks.push(Buffer.from(chunk));
	const raw = Buffer.concat(chunks).toString("utf8");
	let input = {};
	try {
		input = raw ? JSON.parse(raw) : {};
	} catch {
		// keep raw for observation only
	}
	log({ kind: "request", path: req.url, body: input, rawLength: raw.length });

	const text = JSON.stringify(input.messages ?? []);
	const replies = (input.messages ?? []).filter((m) => m.role === "tool").length;
	// Hold scenarios keep a dispatcher slot busy without completing.
	if (/(t050-hold-\d+|t050-cancel)/.test(text) && replies === 0) {
		const holdMs = Number(/t050-cancel/.test(text) ? 120_000 : 90_000);
		await new Promise((resolve) => {
			const timer = setTimeout(resolve, holdMs);
			req.on("close", () => {
				clearTimeout(timer);
				log({ kind: "hold-aborted", marker: /t050-cancel/.test(text) ? "t050-cancel" : "t050-hold" });
				resolve();
			});
		});
		if (res.destroyed) return;
	}

	const tool = replies === 0 && text.includes("t050-mcp") ? "fixture_lookup" : null;
	const args = { query: "t050-mcp-marker" };
	const delta = tool
		? {
				role: "assistant",
				tool_calls: [
					{
						index: 0,
						id: `call_${replies}`,
						type: "function",
						function: { name: tool, arguments: JSON.stringify(args) },
					},
				],
			}
		: { role: "assistant", content: "fixture t050 final answer" };
	log({ kind: "response", tool, model: "fake-model", toolResultSeen: replies > 0 });
	res.writeHead(200, { "content-type": "text/event-stream" });
	for (const data of [
		{
			id: "fixture",
			object: "chat.completion.chunk",
			created: 1,
			model: "fake-model",
			choices: [{ index: 0, delta, finish_reason: null }],
		},
		{
			id: "fixture",
			object: "chat.completion.chunk",
			created: 1,
			model: "fake-model",
			choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		},
	])
		res.write(`data: ${JSON.stringify(data)}\n\n`);
	res.end("data: [DONE]\n\n");
});
server.listen(PORT, "127.0.0.1", () => log({ kind: "listening", port: PORT }));
