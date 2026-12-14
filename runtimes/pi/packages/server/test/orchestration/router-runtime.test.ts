/**
 * Router V1 phase four: six public routes over HTTP, serial execution on a real
 * PostgreSQL database, idempotency, cancellation, fence and cleanup evidence.
 * Skipped (NOT RUN) when no isolated test database is reachable.
 */
import { type ChildProcess, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Context, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSessionServices,
	estimateTokens,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AdminSandboxStatistics, ModelRef, SessionSnapshot, ThinkingLevel } from "@earendil-works/pi-protocol";
import type { TransactionSql } from "postgres";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { CodingAgentPiSessionBackend, createEphemeralSessionFactory } from "../../src/coding-agent/backend.ts";
import { CodingAgentPiSessionRuntime } from "../../src/coding-agent/runtime.ts";
import { ApiKeyStore } from "../../src/orchestration/api-key.ts";
import { createApiKeyHttp } from "../../src/orchestration/api-key-http.ts";
import { IdempotencyKeyring } from "../../src/orchestration/api-key-idempotency.ts";
import type { ContextDiagnostics } from "../../src/orchestration/context-folding/diagnostics.ts";
import type { ContextProtocolVersion } from "../../src/orchestration/context-folding/fold-protocol.ts";
import {
	assistantText,
	HANDOFF_ONLY_VERSION,
	parseFoldMarkers,
	projectBusinessText,
	REFOLD_PROTOCOL,
	REFOLD_PROTOCOL_VERSION,
	REFOLD_TWO_LINE_VERSION,
	refoldProtocol,
} from "../../src/orchestration/context-folding/fold-protocol.ts";
import { type HistoryRef, readCommittedHistory } from "../../src/orchestration/context-folding/history-ref.ts";
import { type OperationHandoff, readHandoffSources } from "../../src/orchestration/context-handoff.ts";
import { WorkCredentialBox } from "../../src/orchestration/credentials.ts";
import { protectTool } from "../../src/orchestration/protected-tool.ts";
import { createRouterAdmin } from "../../src/orchestration/router-admin.ts";
import { saveDirectCapabilities, verifyRouterCapabilitySnapshot } from "../../src/orchestration/router-capability.ts";
import {
	operationViewSchema,
	taskEventsResponseSchema,
	taskViewSchema,
} from "../../src/orchestration/router-contracts.ts";
import type { RouterOperationOutcome } from "../../src/orchestration/router-operation-execution.ts";
import { RouterRuntime } from "../../src/orchestration/router-runtime.ts";
import { PostgresClient } from "../../src/persistence/postgres/client.ts";
import { runMigrations } from "../../src/persistence/postgres/migrate.ts";
import { createPublishingRepositories } from "../../src/persistence/postgres/repositories/index.ts";
import { newMcpSecretId, newMcpServerId, newMcpToolId, type TenantId } from "../../src/publishing/domain/ids.ts";
import { mcpResourceToolName } from "../../src/publishing/mcp/resource-content.ts";
import { createMcpRuntimeToolFactory } from "../../src/publishing/mcp/runtime-tools.ts";
import { McpSecretBox } from "../../src/publishing/mcp/secret-box.ts";
import type { PublishingRepositories } from "../../src/publishing/repositories.ts";
import { canonicalJson, sha256Hex } from "../../src/publishing/runtime-spec/hash.ts";
import { createPiRuntimeAdapter, type RuntimeSessionOptions } from "../../src/runtime/pi-runtime-adapter.ts";
import type { SandboxConfig } from "../../src/runtime/sandbox.ts";
import type { PiSessionRuntime, PiSessionRuntimeEvent, PromptInput, SteerInput } from "../../src/types.ts";
import { performancePage, unfoldPerformanceReplay } from "./context-performance.fixture.ts";
import {
	observeQwenWire,
	QWEN_TWO_LINE_ID,
	QWEN_TWO_LINE_PROTOCOL,
	qwenCases,
	qwenFixture,
	qwenPressurePrompt,
	qwenRequestSummary,
	qwenRetainPrompt,
} from "./context-qwen.fixture.ts";

const ADMIN_URL = process.env.PI_ROUTER_TEST_DATABASE_URL ?? "postgresql://skdy:skdy123@127.0.0.1:5433/skdy_agent_test";
const DATABASE = `router_v1_phase4_${process.pid}_${Date.now().toString(36)}`;
const MIGRATIONS_DIR = fileURLToPath(new URL("../../src/persistence/postgres/migrations/", import.meta.url));
const masterKey = new Uint8Array(32).fill(41);
const tenantId = randomUUID();
const MODEL: ModelRef = { provider: "test", id: "test-model" };
const ADMIN_TOKEN = "router-admin-isolated-test-token";
const SANDBOX_RUNTIME = process.env.PI_SANDBOX_TEST_RUNTIME;
const SANDBOX_MODEL_URL = process.env.PI_SANDBOX_TEST_MODEL_URL;
const NODE8_EVIDENCE = process.env.PI_NODE8_EVIDENCE;
const REFOLD_V12_STAGE = process.env.PI_REFOLD_V12_STAGE;
const REFOLD_V12_EVIDENCE = process.env.PI_REFOLD_V12_EVIDENCE;
const PERFORMANCE_EVIDENCE = process.env.PI_CONTEXT_PERFORMANCE;
const performanceLines: Record<string, number> = {};
const REFOLD_V13_EVIDENCE = process.env.PI_REFOLD_V13_EVIDENCE;

function databaseUrl(): string {
	const url = new URL(ADMIN_URL);
	url.pathname = `/${DATABASE}`;
	return url.toString();
}
async function probe(): Promise<boolean> {
	const admin = new PostgresClient({ url: ADMIN_URL, connectTimeoutSeconds: 3 });
	try {
		await admin.ping();
		return true;
	} catch {
		return false;
	} finally {
		await admin.close();
	}
}
const pgUp = await probe();

type Completion = { text: string; status: "complete" | "error" };
class ControlledSession implements PiSessionRuntime {
	readonly listeners = new Set<(event: PiSessionRuntimeEvent) => void>();
	readonly prompts: PromptInput[] = [];
	aborted = 0;
	disposed = 0;
	private readonly id: string;
	private completion: Completion;
	private resume: (() => void) | undefined;
	constructor(id: string, completion: Completion, privateTools: RuntimeSessionOptions["customTools"] = []) {
		this.id = id;
		this.completion = completion;
		this.tools = privateTools;
	}
	readonly tools: NonNullable<RuntimeSessionOptions["customTools"]>;
	snapshot(): SessionSnapshot {
		return {
			id: this.id,
			cwd: "/tmp",
			createdAt: 1,
			updatedAt: 1,
			phase: "idle",
			model: MODEL,
			thinkingLevel: "off" as ThinkingLevel,
			attached: true,
			locked: true,
			lastSequence: 0,
			revision: 0,
			transcript: [
				{
					id: "assistant-1",
					role: "assistant",
					content: [{ type: "text", text: this.completion.text }],
					status: this.completion.status,
					model: MODEL,
					stopReason: this.completion.status === "complete" ? "stop" : "error",
					timestamp: 2,
				},
			],
			queuedSteer: [],
			queuedSteerCount: 0,
		} as unknown as SessionSnapshot;
	}
	getPhase(): "idle" {
		return "idle";
	}
	async prompt(input: PromptInput): Promise<void> {
		this.prompts.push(input);
		if (input.text === "hold")
			await new Promise<void>((done) => {
				this.resume = done;
			});
		if (input.text.startsWith("tool ")) {
			const tool = this.tools.find((entry) => entry.name === "lookup")!;
			const item = {
				id: "fixture-tool",
				toolCallId: "fixture-tool",
				toolName: "lookup",
				role: "tool" as const,
				input: { query: input.text },
				content: [],
				timestamp: 1,
			};
			await input.onLlmTrace?.({
				kind: "request",
				model: MODEL,
				callIndex: 1,
				context: { messages: [], systemPrompt: "fixture-internal-trace-prompt" },
			});
			await input.onLlmTrace?.({
				kind: "response",
				model: MODEL,
				callIndex: 1,
				message: {
					role: "assistant",
					content: [],
					stopReason: "stop",
					timestamp: 1,
					usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 6 },
				},
			} as unknown as Parameters<NonNullable<PromptInput["onLlmTrace"]>>[0]);
			if (input.text === "tool failure") {
				this.emit({
					type: "progress",
					progress: {
						type: "item_finished",
						item: {
							id: "partial",
							role: "assistant",
							status: "complete",
							stopReason: "stop",
							timestamp: 1,
							content: [{ type: "text", text: "partial-before-failure" }],
							model: MODEL,
						},
					},
				});
			}
			this.emit({
				type: "progress",
				progress: { type: "item_started", item: { ...item, status: "running", isError: false } },
			});
			const result = await tool.execute(item.toolCallId, item.input, undefined, undefined, {} as never);
			this.emit({
				type: "progress",
				progress: {
					type: "item_finished",
					item: { ...item, status: "complete", isError: false, content: result.content },
				},
			});
			this.completion = { text: "tool summarized", status: "complete" };
		}
		if (this.completion.status === "error") throw new Error("controlled tool failure");
	}
	private emit(event: PiSessionRuntimeEvent): void {
		for (const listener of this.listeners) listener(event);
	}
	async steer(_input: SteerInput): Promise<void> {}
	async abort(): Promise<void> {
		this.aborted += 1;
		this.resume?.();
	}
	complete(): void {
		this.resume?.();
	}
	async setModel(_model: ModelRef): Promise<void> {}
	async setThinking(_thinkingLevel: ThinkingLevel): Promise<void> {}
	subscribe(listener: (event: PiSessionRuntimeEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	async dispose(): Promise<void> {
		this.disposed += 1;
	}
}

function call(
	base: string,
	method: string,
	path: string,
	token: string,
	body?: unknown,
	idem?: string,
	scope?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const payload = body === undefined ? undefined : JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const url = new URL(path, base);
		const req = httpRequest(
			url,
			{
				method,
				headers: {
					host: url.host,
					"content-type": "application/json",
					...(payload === undefined ? {} : { "content-length": Buffer.byteLength(payload) }),
					authorization: `Bearer ${token}`,
					...(idem ? { "idempotency-key": idem } : {}),
					...(scope ? { "x-router-capability-scope": scope } : {}),
				},
			},
			(response: IncomingMessage) => {
				const chunks: Buffer[] = [];
				response.on("data", (chunk: Buffer) => chunks.push(chunk));
				response.on("end", () => {
					try {
						resolve({
							status: response.statusCode ?? 0,
							body: JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>,
						});
					} catch (error) {
						reject(error);
					}
				});
			},
		);
		req.on("error", reject);
		if (payload !== undefined) req.write(payload);
		req.end();
	});
}

describe.skipIf(!pgUp)("Router V1 phase four", () => {
	vi.setConfig({ testTimeout: 60000 });
	let client: PostgresClient;
	let repos: PublishingRepositories;
	let keys: ApiKeyStore;
	let runtime: RouterRuntime;
	let server: Server;
	let base: string;
	let token: string;
	let dualToken: string;
	let mcpServer: Server;
	let mcpId: string;
	let clockSkew = 0;
	let expireDuringHandshake = false;
	let wireInitializations = 0;
	const wireCalls: { authorization: unknown; args: unknown }[] = [];
	let sessions: ControlledSession[];
	let baselineDir: string;
	let piBackend: CodingAgentPiSessionBackend | undefined;
	const experimentTwoLineKeys = new Set<string>();
	const experimentTwoLineSessions = new Set<string>();
	const historyFixtures = new Map<string, (issue: (ref: HistoryRef) => string) => void>();

	beforeAll(async () => {
		const admin = new PostgresClient({ url: ADMIN_URL, connectTimeoutSeconds: 3 });
		try {
			await admin.run(`drop database if exists ${DATABASE} with (force)`);
			await admin.run(`create database ${DATABASE}`);
		} finally {
			await admin.close();
		}
		client = new PostgresClient({ url: databaseUrl(), connectTimeoutSeconds: 5, max: 4 });
		baselineDir = mkdtempSync(join(tmpdir(), "router-phase4-"));
		for (const file of readdirSync(MIGRATIONS_DIR)
			.filter((file) => file.endsWith(".sql"))
			.sort())
			symlinkSync(join(MIGRATIONS_DIR, file), join(baselineDir, file));
		await runMigrations(client, { migrationsDir: baselineDir });
		repos = createPublishingRepositories(client);
		await client.run("insert into tenants(id,name,status) values ($1,'phase4','active')", tenantId);
		keys = new ApiKeyStore(client, tenantId, masterKey);
		const created = await keys.create("router-phase4");
		const dual = await keys.create("router-phase4-dual");
		dualToken = dual.token;
		token = created.token;
		mcpServer = createServer(async (req, res) => {
			const bytes: Buffer[] = [];
			for await (const chunk of req) bytes.push(Buffer.from(chunk));
			if (!bytes.length) {
				res.writeHead(405).end();
				return;
			}
			const request = JSON.parse(Buffer.concat(bytes).toString("utf8"));
			if (request.id === undefined) {
				res.writeHead(202).end();
				return;
			}
			let reply: Record<string, unknown>;
			if (request.method === "initialize") {
				wireInitializations++;
				if (expireDuringHandshake) clockSkew = 1_800_001;
				reply = {
					result: {
						protocolVersion: request.params.protocolVersion,
						capabilities: { tools: {} },
						serverInfo: { name: "router-fixture", version: "1" },
					},
				};
			} else if (request.method === "tools/call") {
				wireCalls.push({ authorization: req.headers.authorization, args: request.params.arguments });
				const query = request.params.arguments.query;
				const acceptanceData =
					(NODE8_EVIDENCE || REFOLD_V12_STAGE || REFOLD_V13_EVIDENCE) && typeof query === "string"
						? qwenFixture(query)
						: PERFORMANCE_EVIDENCE && typeof query === "string" ? performancePage(query, performanceLines) : undefined;
				reply =
					request.params.arguments.query === "tool failure"
						? { error: { code: -32000, message: "controlled tool failure" } }
						: {
								result: {
									content: [
										{
											type: "text",
											text:
												acceptanceData ?? (query === "override" ? "x".repeat(255 * 1024) : undefined) ??
												(typeof query === "string" && query.startsWith("restore:")
													? query
													: "mcp tool result"),
										},
									],
								},
							};
			} else reply = { result: { tools: [] } };
			res.writeHead(200, { "content-type": "application/json" }).end(
				JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply }),
			);
		});
		await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
		const mcpServerId = newMcpServerId();
		mcpId = `mcp_${mcpServerId}`;
		const endpoint = `http://127.0.0.1:${(mcpServer.address() as { port: number }).port}/mcp`;
		const scopeTenant = tenantId as TenantId;
		const bindings = [
			{ mcpServerId: mcpId, toolName: "lookup", parameter: "authToken", credentialId: "tool_credential" },
		];
		const inputSchema = {
			type: "object",
			properties: { query: { type: "string" }, authToken: { type: "string" } },
			required: ["query", "authToken"],
		};
		await repos.mcpServers.create({
			server: {
				mcpServerId,
				tenantId: scopeTenant,
				name: "router-fixture",
				status: "enabled",
				currentRevision: 1,
				lastTestOk: null,
				lastTestLatencyMs: null,
				lastTestAt: null,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			revision: {
				mcpServerId,
				tenantId: scopeTenant,
				revision: 1,
				transport: "streamable_http",
				endpoint,
				authentication: "bearer",
				sensitiveBindings: bindings,
				createdAt: new Date(),
			},
			tools: [
				{
					mcpServerId,
					tenantId: scopeTenant,
					mcpToolId: newMcpToolId(),
					mcpRevision: 1,
					name: "lookup",
					description: null,
					inputSchema,
					inputSchemaHash: sha256Hex(canonicalJson(inputSchema)),
					sensitiveBindings: bindings,
					createdAt: new Date(),
				},
				{
					mcpServerId,
					tenantId: scopeTenant,
					mcpToolId: newMcpToolId(),
					mcpRevision: 1,
					name: "catalog_only",
					description: null,
					inputSchema,
					inputSchemaHash: sha256Hex(canonicalJson(inputSchema)),
					sensitiveBindings: [],
					createdAt: new Date(),
				},
				{
					mcpServerId,
					tenantId: scopeTenant,
					mcpToolId: newMcpToolId(),
					mcpRevision: 1,
					name: "restore_history",
					description: null,
					inputSchema: { type: "object" },
					inputSchemaHash: sha256Hex(canonicalJson({ type: "object" })),
					sensitiveBindings: [],
					createdAt: new Date(),
				},
			],
		});
		const secretBox = new McpSecretBox(masterKey);
		await repos.mcpSecrets.put({
			secretId: newMcpSecretId(),
			tenantId: scopeTenant,
			mcpServerId,
			...secretBox.seal(scopeTenant, mcpServerId, "fixture-connection-value"),
		});
		await saveDirectCapabilities({
			client,
			repos,
			tenantId,
			keyId: created.record.keyId,
			expectedRevision: 0,
			scope: "router",
			capabilities: {
				model: { provider: "test", model_id: "test-model", parameters: {} },
				mcp_servers: [{ server_id: mcpId, revision: 1, authentication: "bearer", tool_allowlist: ["lookup"] }],
				skills: [],
				execution_policy: { max_pending_operations: 4, queue_timeout_ms: 3_600_000, credential_max_ms: 1_800_000 },
			},
		});
		await saveDirectCapabilities({
			client,
			repos,
			tenantId,
			keyId: dual.record.keyId,
			expectedRevision: 0,
			scope: "dual",
			capabilities: {
				model: { provider: "test", model_id: "test-model", parameters: {} },
				mcp_servers: [],
				skills: [],
				execution_policy: { max_pending_operations: 4, queue_timeout_ms: 3_600_000, credential_max_ms: 1_800_000 },
			},
		});
		sessions = [];
		const adapter = createPiRuntimeAdapter({
			createMcpTools: createMcpRuntimeToolFactory({
				repositories: repos,
				secretBox,
				protectTool,
				networkPolicy: { allowHttp: true, allowPrivateNetwork: true },
			}),
			createSession: async (options: RuntimeSessionOptions) => {
				if (options.model.provider === "faux" || options.model.provider === "sandbox-local-model") {
					if (!piBackend) throw new Error("Pi fixture backend was not configured");
					if (experimentTwoLineSessions.has(options.id)) {
						const original = options.systemPrompt;
						if (!original?.endsWith(REFOLD_PROTOCOL))
							throw new Error("Missing default protocol in the isolated experiment");
						const systemPrompt = original.slice(0, -REFOLD_PROTOCOL.length) + QWEN_TWO_LINE_PROTOCOL;
						const session = await createEphemeralSessionFactory(piBackend)({
							...options,
							systemPrompt,
						});
						// ConversationRuntime passes the frozen prompt again at submission.
						// Keep the isolated variant identical at both session boundaries.
						const submit = session.prompt.bind(session);
						session.prompt = (input) => submit({ ...input, systemPrompt });
						return session;
					}
					return createEphemeralSessionFactory(piBackend)(options);
				}
				const index = sessions.length;
				const completion: Completion =
					index === 2
						? { text: "partial-before-failure", status: "error" }
						: { text: `ok:${index + 1}`, status: "complete" };
				const session = new ControlledSession(options.id, completion, options.customTools);
				sessions.push(session);
				return session;
			},
		});
		const sandboxConfig: SandboxConfig | undefined = SANDBOX_RUNTIME
			? { runtimeDir: SANDBOX_RUNTIME, workspaceDir: join(baselineDir, "sandbox-workspaces") }
			: undefined;
		runtime = new RouterRuntime({
			client,
			tenantId,
			keys,
			idempotency: new IdempotencyKeyring({ masterKey }),
			adapter:
				REFOLD_V12_STAGE === "ab"
					? {
							open: async (spec, scope, context) => {
								const session = scope.sessionId;
								if (!session || !experimentTwoLineKeys.has(scope.principalId))
									return adapter.open(spec, scope, context);
								experimentTwoLineSessions.add(session);
								try {
									return await adapter.open(spec, scope, context);
								} finally {
									experimentTwoLineSessions.delete(session);
								}
							},
						}
					: adapter,
			sandboxConfig,
			repos,
			masterKey,
			workerInstanceId: `test-worker-${process.pid}`,
			issueHistoryRefsForTests: (operationId, issue) => {
				historyFixtures.get(operationId)?.(issue);
				historyFixtures.delete(operationId);
			},
			now: () => Date.now() + clockSkew,
			onError: (error) => console.error(error),
		});
		const handler = runtime.http();
		const adminHandler = createApiKeyHttp({
			keys,
			isAdmin: (request) => request.headers.authorization === `Bearer ${ADMIN_TOKEN}`,
			routerAdmin: createRouterAdmin({
				client,
				tenantId,
				repos,
				router: runtime,
				credentialBox: new WorkCredentialBox(masterKey),
				sandboxConfig,
				listModels: async () => ((REFOLD_V13_EVIDENCE || PERFORMANCE_EVIDENCE) && piBackend ? piBackend.listModels() : [MODEL]),
			}),
		});
		server = createServer((request, response) => {
			void Promise.resolve(handler(request, response)).then(async (handled: boolean) => {
				if (!handled && request.url?.startsWith("/api/admin/")) handled = await adminHandler(request, response);
				if (!handled) {
					response.statusCode = 404;
					response.end();
				}
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	});

	afterAll(async () => {
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
		if (mcpServer) await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
		if (runtime) await runtime.close();
		if (client) await client.close();
		rmSync(baselineDir, { recursive: true, force: true });
		const admin = new PostgresClient({ url: ADMIN_URL, connectTimeoutSeconds: 3 });
		try {
			await admin.run(`drop database if exists ${DATABASE} with (force)`);
		} finally {
			await admin.close();
		}
	});

	// Reproduce frozen historical snapshots only in the isolated test database.
	async function stampFixtureVersion(id: string, version?: string) {
		const [row] = await client.run(
			"select capability_snapshot from router_operations where id=$1 and state='queued'", id,
		);
		const snapshot = { ...(row.capability_snapshot as Record<string, unknown>) };
		if (version === undefined) delete snapshot.contextProtocolVersion;
		else snapshot.contextProtocolVersion = version;
		await client.run(
			"update router_operations set capability_snapshot=$2::jsonb,capability_snapshot_hash=$3 where id=$1 and state='queued'",
			id, snapshot, sha256Hex(canonicalJson(snapshot)),
		);
	}

	async function waitForOperation(id: string, timeoutMs = 15000): Promise<Record<string, unknown>> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			await runtime.tick();
			const [row] = await client.run(
				"select state,result,error_code,usage_complete,started_at from router_operations where tenant_id=$1 and id=$2",
				tenantId,
				id,
			);
			if (row && !["queued", "running"].includes(String(row.state))) return row;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		throw new Error(`operation ${id} did not finish`);
	}

	function sandboxWorkspace(taskId: string): string {
		const directory = createHash("sha256")
			.update(JSON.stringify([tenantId, taskId]))
			.digest("hex");
		return join(baselineDir, "sandbox-workspaces", directory);
	}

	async function startFauxSandbox(name: string, settingsManager?: SettingsManager, contextWindow?: number) {
		const agentDir = join(baselineDir, name);
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const faux = fauxProvider({
			provider: "faux",
			models: [
				{
					id: "faux-1",
					...(contextWindow !== undefined && { contextWindow, maxTokens: 300 }),
				},
			],
		});
		modelRuntime.registerNativeProvider(faux.provider);
		const services = await createAgentSessionServices({ cwd: baselineDir, agentDir, modelRuntime, settingsManager });
		piBackend = await CodingAgentPiSessionBackend.create({ cwd: baselineDir, agentDir, services });
		return faux;
	}

	async function handoffKey(name: string, withMcp = false) {
		const key = await keys.create(name);
		await saveDirectCapabilities({
			client,
			repos,
			tenantId,
			keyId: key.record.keyId,
			expectedRevision: 0,
			scope: "router",
			capabilities: {
				model: { provider: "faux", model_id: "faux-1", parameters: {} },
				mcp_servers: withMcp
					? [{ server_id: mcpId, revision: 1, authentication: "bearer", tool_allowlist: ["lookup"] }]
					: [],
				skills: [],
				execution_policy: { max_pending_operations: 4, queue_timeout_ms: 3_600_000, credential_max_ms: 1_800_000 },
			},
		});
		return { ...key, principal: await keys.authenticate(`Bearer ${key.token}`) };
	}

	async function handoffEvents(operationId: string, db = client) {
		return db.run(
			`select e.sequence::text,event_type,public_visible,payload,created_at from router_task_events e
			where tenant_id=$1 and operation_id=$2 and event_type in ('operation.handoff','operation.completed','context.committed')
			order by e.sequence`,
			tenantId,
			operationId,
		);
	}

	async function contextEvents(operationId: string, db = client) {
		return db.run(
			`select e.sequence::text,event_type,public_visible,payload from router_task_events e
			where tenant_id=$1 and operation_id=$2 and e.event_type in
			('operation.handoff','operation.completed','operation.failed','operation.canceled','context.committed','context.fold','context.restore')
			order by e.sequence`,
			tenantId,
			operationId,
		);
	}

	async function inheritanceEvent(operationId: string) {
		const [event] = await client.run(
			`select sequence::text, created_at, public_visible, payload from router_task_events
			where tenant_id=$1 and operation_id=$2 and event_type='context.inheritance'`,
			tenantId,
			operationId,
		);
		return event;
	}

	function trajectoryPath(keyId: string, operationId: string) {
		return `/api/admin/v1/aaas/keys/${keyId}/router/operations/${operationId}/trajectory`;
	}

	function userTexts(context: Context) {
		return context.messages.flatMap((message) =>
			message.role !== "user"
				? []
				: [
						typeof message.content === "string"
							? message.content
							: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"),
					],
		);
	}

	function projectedHandoff(text: string) {
		return JSON.parse(text.slice(text.indexOf("\n") + 1)) as {
			ordinal: number;
			conclusion?: string;
			excerpt?: string;
			history: string;
			evidence?: string[];
			handoff?: string;
		};
	}

	function restoreReply(id: string, ...refs: string[]) {
		return fauxAssistantMessage([fauxToolCall("restore_history", { items: refs.map((ref) => ({ ref })) }, { id })], {
			stopReason: "toolUse",
		});
	}

	test("Sandbox administration is authenticated and filters execution data server-side", async () => {
		const adminBase = "/api/admin/v1/aaas/keys/sandbox";
		for (const endpoint of ["environment", "statistics"]) {
			expect(await call(base, "GET", `${adminBase}/${endpoint}`, dualToken)).toMatchObject({ status: 401 });
		}
		expect(await call(base, "GET", `${adminBase}/statistics?hours=2`, ADMIN_TOKEN)).toMatchObject({ status: 400 });
		const emptyStats = await call(base, "GET", `${adminBase}/statistics?hours=720`, ADMIN_TOKEN);
		expect(emptyStats).toMatchObject({
			status: 200,
			body: { data: { total: 0, successRate: null, averageMs: null, p95Ms: null, recent: [] } },
		});
		const days = (emptyStats.body.data as AdminSandboxStatistics).trend!;
		expect(days.length).toBeGreaterThanOrEqual(30);
		expect(days.length).toBeLessThanOrEqual(31);
		expect(days.every(({ count, startAt }) => count === 0 && new Date(startAt).getUTCHours() === 16)).toBe(true);
		const environment = await call(base, "GET", `${adminBase}/environment`, ADMIN_TOKEN);
		expect(environment).toMatchObject({
			status: 200,
			body: { data: { provider: "Bubblewrap", available: Boolean(SANDBOX_RUNTIME) } },
		});
		if (SANDBOX_RUNTIME) {
			expect(environment.body.data).toMatchObject({
				runtimeDir: realpathSync(SANDBOX_RUNTIME),
				runtimeReadOnly: true,
				workspaceDir: join(baselineDir, "sandbox-workspaces"),
				network: "isolated",
				runtimes: expect.arrayContaining([
					{ name: "Bash", version: expect.any(String), path: "/usr/bin/bash" },
					{ name: "Python", version: "3.12.3", path: "/usr/bin/python3" },
					{ name: "Node.js", version: "v22.23.2", path: "/usr/bin/node" },
				]),
			});
			expect(
				(environment.body.data as { pythonPackages: { name: string; version: string; location: string }[] })
					.pythonPackages,
			).toContainEqual({ name: "pillow", version: "10.2.0", location: "/usr/lib/python3/dist-packages" });
			expect(readdirSync(join(baselineDir, "sandbox-workspaces"))).toEqual([]);
		}
	});

	test("Sandbox egress allowlists are validated, persisted, audited and protected from stale edits", async () => {
		const path = "/api/admin/v1/aaas/keys/sandbox/egress";
		const initial = { entries: [], revision: 0 };
		expect(await call(base, "GET", path, dualToken)).toMatchObject({ status: 401 });
		expect(await call(base, "PUT", path, dualToken, { entries: [], expected_revision: 0 })).toMatchObject({ status: 401 });
		expect(await call(base, "GET", path, ADMIN_TOKEN)).toMatchObject({ status: 200, body: { data: initial } });
		expect(await call(base, "PUT", path, ADMIN_TOKEN, { entries: ["192.0.2.1:443"], expected_revision: 0 }))
			.toMatchObject({ status: 400 });
		await client.run("update tenants set sandbox_egress_allowlist='[\"192.0.2.1:443\"]'::jsonb where id=$1", tenantId);
		expect(await call(base, "GET", path, ADMIN_TOKEN))
			.toMatchObject({ status: 200, body: { data: { entries: ["192.0.2.1:443"], revision: 0 } } });
		const entries = ["192.0.2.1"];
		expect(await call(base, "PUT", path, ADMIN_TOKEN, { entries, expected_revision: 0 }))
			.toMatchObject({ status: 200, body: { data: { entries, revision: 1 } } });
		expect(await call(base, "PUT", path, ADMIN_TOKEN, { entries: [], expected_revision: 0 }))
			.toMatchObject({ status: 409, body: { error: { code: "SANDBOX_EGRESS_REVISION_CONFLICT" } } });
		expect(await call(base, "GET", path, ADMIN_TOKEN))
			.toMatchObject({ status: 200, body: { data: { entries, revision: 1 } } });
		if (SANDBOX_RUNTIME) {
			expect(await call(base, "GET", "/api/admin/v1/aaas/keys/sandbox/environment", ADMIN_TOKEN))
				.toMatchObject({ status: 200, body: { data: { available: true, network: "allowlisted_proxy" } } });
		}
		expect(await call(base, "PUT", path, ADMIN_TOKEN, { entries: [], expected_revision: 1 }))
			.toMatchObject({ status: 200, body: { data: { entries: [], revision: 2 } } });
		expect(await client.run(
			"select metadata from audit_events where tenant_id=$1 and action='sandbox.egress.update' order by metadata->>'revision'",
			tenantId,
		)).toEqual([{ metadata: { revision: 1, entry_count: 1 } }, { metadata: { revision: 2, entry_count: 0 } }]);
	});

	test("six routes: native history, real MCP, failure Usage, idempotency and paginated events", async () => {
		const credentials = {
			servers: {
				[mcpId]: { tool_credential: "fixture-tool-value" },
			},
		};
		const firstInput = { prompt: "first goal", mcp_servers: [] };
		const created = await call(base, "POST", "/api/aaas/v1/tasks", token, firstInput, "idem-1");
		expect(created.status, JSON.stringify(created.body)).toBe(201);
		const data = created.body.data as { task_id: string; operation_id: string; ordinal: number };
		expect(data.ordinal).toBe(1);
		expect((await waitForOperation(data.operation_id)).state).toBe("completed");
		const first = operationViewSchema.parse(
			(await call(base, "GET", `/api/aaas/v1/operations/${data.operation_id}`, token)).body.data,
		);
		expect(first).toMatchObject({
			input: "first goal",
			result: "ok:1",
			usage: { complete: false, total_tokens: null },
		});
		const replay = await call(base, "POST", "/api/aaas/v1/tasks", token, firstInput, "idem-1");
		expect(replay).toMatchObject({
			status: 201,
			body: { data: { duplicate: true, operation_id: data.operation_id } },
		});
		expect(
			(await call(base, "POST", "/api/aaas/v1/tasks", token, { ...firstInput, prompt: "different" }, "idem-1"))
				.status,
		).toBe(409);
		const inputsPath = `/api/aaas/v1/tasks/${data.task_id}/inputs`;
		const second = await call(base, "POST", inputsPath, token, { input: "tool new goal", credentials }, "idem-2");
		expect(second.status, JSON.stringify(second.body)).toBe(202);
		const secondOp = (second.body.data as { operation_id: string }).operation_id;
		expect(await waitForOperation(secondOp)).toMatchObject({ state: "completed", result: "tool summarized" });
		expect(sessions[1].prompts[0]).toMatchObject({
			text: "tool new goal",
			transcript: [
				{ role: "user", content: [{ text: "first goal" }] },
				{ role: "assistant", content: [{ text: "ok:1" }] },
			],
		});
		expect(JSON.stringify(sessions[1].tools.find((tool) => tool.name === "lookup")?.parameters)).not.toContain(
			"authToken",
		);
		expect(wireCalls[0]).toEqual({
			authorization: "Bearer fixture-connection-value",
			args: { query: "tool new goal", authToken: "fixture-tool-value" },
		});
		const third = await call(base, "POST", inputsPath, token, { input: "tool failure", credentials }, "idem-3");
		const thirdOp = (third.body.data as { operation_id: string }).operation_id;
		expect((await waitForOperation(thirdOp)).state).toBe("failed");
		const failed = operationViewSchema.parse(
			(await call(base, "GET", `/api/aaas/v1/operations/${thirdOp}`, token)).body.data,
		);
		expect(failed.usage).toMatchObject({ complete: false, total_tokens: 6 });
		const partial = await client.run(
			"select payload from router_task_events where operation_id=$1 and event_type='assistant.message' and not public_visible",
			thirdOp,
		);
		expect(partial).toEqual([{ payload: { text: "partial-before-failure" } }]);
		const audits = await client.run(
			"select router_operation_id,outcome from mcp_call_audits where tenant_id=$1 order by created_at",
			tenantId,
		);
		expect(audits).toEqual([
			{ router_operation_id: secondOp, outcome: "success" },
			{ router_operation_id: thirdOp, outcome: "error" },
		]);
		const traces = await client.run(
			"select call_index,completed_at from orchestration_llm_calls where tenant_id=$1 and router_operation_id=$2",
			tenantId,
			thirdOp,
		);
		expect(traces).toEqual([{ call_index: 1, completed_at: expect.any(Date) }]);
		const fourth = await call(base, "POST", inputsPath, token, { input: "fourth goal", mcp_servers: [] }, "idem-4");
		const fourthOp = (fourth.body.data as { operation_id: string }).operation_id;
		expect((await waitForOperation(fourthOp)).state).toBe("completed");
		expect(sessions[3].prompts[0].transcript).toEqual([
			{ role: "user", content: [{ type: "text", text: "first goal" }] },
			{ role: "assistant", content: [{ type: "text", text: "ok:1" }] },
			{ role: "user", content: [{ type: "text", text: "tool new goal" }] },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", toolCallId: "fixture-tool", toolName: "lookup", input: { query: "tool new goal" } },
				],
			},
			{
				role: "toolResult",
				toolCallId: "fixture-tool",
				toolName: "lookup",
				isError: false,
				content: [{ type: "text", text: expect.stringContaining("mcp tool result") }],
			},
			{ role: "assistant", content: [{ type: "text", text: "tool summarized" }] },
			{ role: "user", content: [{ type: "text", text: "tool failure" }] },
			{ role: "assistant", content: [{ type: "text", text: "前序执行失败，其部分输出未提交到 Context。" }] },
		]);
		expect(sessions[3].prompts[0].text).toBe("fourth goal");
		const eventsPath = `/api/aaas/v1/tasks/${data.task_id}/events`;
		const firstPage = taskEventsResponseSchema.parse(
			(await call(base, "GET", `${eventsPath}?limit=2`, token)).body.data,
		);
		expect(firstPage).toMatchObject({ has_more: true, next_cursor: expect.any(String) });
		const rest = taskEventsResponseSchema.parse(
			(await call(base, "GET", `${eventsPath}?after=${firstPage.next_cursor}`, token)).body.data,
		);
		expect(rest.events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "operation.progress",
					payload: expect.objectContaining({ stage: "tools", tools_completed: 1 }),
				}),
				expect.objectContaining({
					type: "operation.failed",
					operation_id: thirdOp,
					payload: { error: { code: "EXECUTION_FAILED" } },
				}),
			]),
		);
		expect(JSON.stringify(rest)).not.toMatch(/fixture-tool-value|authToken|partial-before-failure/);
		const view = taskViewSchema.parse(
			(await call(base, "GET", `/api/aaas/v1/tasks/${data.task_id}`, token)).body.data,
		);
		expect(view.usage).toEqual({
			complete: false,
			known_totals: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
			unknown_operations: 3,
		});
		const principal = await keys.authenticate(`Bearer ${token}`);
		const dual = await keys.authenticate(`Bearer ${dualToken}`);
		const adminRoot = `/api/admin/v1/aaas/keys/${principal.keyId}/router`;
		const taskRoot = `${adminRoot}/tasks/${data.task_id}`;
		expect((await call(base, "GET", taskRoot, token)).status).toBe(401);
		expect(
			(await call(base, "GET", `/api/admin/v1/aaas/keys/${dual.keyId}/router/tasks/${data.task_id}`, ADMIN_TOKEN))
				.status,
		).toBe(404);
		const foreignTenant = randomUUID();
		await client.run(
			"insert into tenants(id,name,status) values ($1,'router-admin-foreign','active')",
			foreignTenant,
		);
		const foreignKey = await new ApiKeyStore(client, foreignTenant, masterKey).create("Foreign Key");
		const executionList = "/api/admin/v1/aaas/keys/router-executions";
		expect((await call(base, "GET", executionList, token)).status).toBe(401);
		expect(await call(base, "GET", `${executionList}?q=${data.task_id}&status=failed`, ADMIN_TOKEN)).toMatchObject({
			status: 200,
			body: {
				data: {
					items: [{ id: thirdOp, task_id: data.task_id, status: "failed", key_id: principal.keyId }],
					next_cursor: null,
				},
			},
		});
		expect(
			await call(base, "GET", `${executionList}?key_id=${principal.keyId}&q=${secondOp}`, ADMIN_TOKEN),
		).toMatchObject({
			status: 200,
			body: { data: { items: [{ id: secondOp }], usage: view.usage } },
		});
		expect(
			await call(base, "GET", `${executionList}?key_id=${dual.keyId}&q=${data.task_id}`, ADMIN_TOKEN),
		).toMatchObject({ status: 200, body: { data: { items: [] } } });
		expect(await call(base, "GET", `${executionList}?key_id=${foreignKey.record.keyId}`, ADMIN_TOKEN)).toMatchObject({
			status: 200,
			body: { data: { items: [] } },
		});
		expect(
			(await call(base, "GET", `/api/admin/v1/aaas/keys/${foreignKey.record.keyId}/router`, ADMIN_TOKEN)).status,
		).toBe(404);
		expect(await call(base, "GET", `${adminRoot}/tasks`, ADMIN_TOKEN)).toMatchObject({
			status: 200,
			body: { data: { tasks: [{ id: data.task_id }] } },
		});
		// Give each of the four started Operations a known duration, independent of test timing.
		await client.run(
			"update router_operations set ended_at=started_at + interval '1250 milliseconds' where task_id=$1 and started_at is not null",
			data.task_id,
		);
		expect(await call(base, "GET", `${taskRoot}?limit=1`, ADMIN_TOKEN)).toMatchObject({
			status: 200,
			body: {
				data: {
					usage: view.usage,
					occupancy: null,
					execution_duration_ms: 5000,
					operations: [{ id: data.operation_id }],
				},
			},
		});
		const adminOperationPath = `${adminRoot}/operations/${thirdOp}`;
		expect(await call(base, "GET", adminOperationPath, ADMIN_TOKEN)).toMatchObject({
			status: 200,
			body: { data: { usage: failed.usage, cache_read: { tokens: null, reported_calls: 0, total_calls: 1 } } },
		});
		const adminHistory = await call(base, "GET", `${taskRoot}/history`, ADMIN_TOKEN);
		expect(adminHistory).toMatchObject({
			status: 200,
			body: {
				data: {
					events: expect.arrayContaining([
						expect.objectContaining({ summary: "partial-before-failure", context_committed: false }),
						expect.objectContaining({ type: "tool.result", summary: "lookup", context_committed: true }),
					]),
				},
			},
		});
		expect(JSON.stringify(adminHistory.body)).not.toMatch(/fixture-tool-value|authToken|mcp tool result/);
		const trajectoryPath = `${adminRoot}/operations/${thirdOp}/trajectory`;
		expect((await call(base, "GET", trajectoryPath, token)).status).toBe(401);
		expect(
			(
				await call(
					base,
					"GET",
					`/api/admin/v1/aaas/keys/${dual.keyId}/router/operations/${thirdOp}/trajectory`,
					ADMIN_TOKEN,
				)
			).status,
		).toBe(404);
		expect(
			(
				await call(
					base,
					"GET",
					`/api/admin/v1/aaas/keys/${foreignKey.record.keyId}/router/operations/${thirdOp}/trajectory`,
					ADMIN_TOKEN,
				)
			).status,
		).toBe(404);
		expect(
			await call(base, "GET", `${adminRoot}/operations/${data.operation_id}/trajectory`, ADMIN_TOKEN),
		).toMatchObject({ status: 200, body: { data: { entries: [], next_cursor: null } } });
		const tracePage = await call(base, "GET", `${trajectoryPath}?limit=1`, ADMIN_TOKEN);
		expect(tracePage).toMatchObject({
			status: 200,
			body: {
				data: {
					entries: [
						{
							kind: "model",
							call_index: 1,
							name: "test/test-model",
							outcome: "response_recorded",
							duration_ms: expect.any(Number),
						},
					],
					next_cursor: expect.stringMatching(/^model:/),
				},
			},
		});
		const { next_cursor } = tracePage.body.data as { next_cursor: string };
		const toolTrace = await call(
			base,
			"GET",
			`${trajectoryPath}?limit=1&after=${encodeURIComponent(next_cursor)}`,
			ADMIN_TOKEN,
		);
		expect(toolTrace).toMatchObject({
			status: 200,
			body: {
				data: {
					entries: [
						{ kind: "mcp", name: "lookup", outcome: "error", mcp_revision: 1, duration_ms: expect.any(Number) },
					],
					next_cursor: null,
				},
			},
		});
		expect(JSON.stringify([tracePage.body, toolTrace.body])).not.toMatch(
			/request_payload|response_payload|fixture-internal-trace-prompt|fixture-tool-value|authToken|mcp tool result/,
		);
		// Existing persisted responses can supply cache data independently of the Operation usage row.
		await client.run(
			`update orchestration_llm_calls set response_payload=jsonb_set(
				response_payload, '{usage}', '{"cacheRead":0,"cacheReadReported":true}'::jsonb)
			where tenant_id=$1 and router_operation_id=$2`,
			tenantId,
			thirdOp,
		);
		expect(await call(base, "GET", adminOperationPath, ADMIN_TOKEN)).toMatchObject({
			status: 200,
			body: { data: { cache_read: { tokens: 0, reported_calls: 1, total_calls: 1 } } },
		});
		await client.run(
			`insert into orchestration_llm_calls(tenant_id,router_operation_id,call_index,model_provider,model_id,request_payload)
			select tenant_id,router_operation_id,2,model_provider,model_id,request_payload from orchestration_llm_calls
			where tenant_id=$1 and router_operation_id=$2 and call_index=1`,
			tenantId,
			thirdOp,
		);
		await client.run(
			`update orchestration_llm_calls set response_payload=jsonb_set(
				response_payload, '{usage}', '{"cacheRead":6400}'::jsonb)
			where tenant_id=$1 and router_operation_id=$2 and call_index=1`,
			tenantId,
			thirdOp,
		);
		expect(await call(base, "GET", adminOperationPath, ADMIN_TOKEN)).toMatchObject({
			status: 200,
			body: { data: { cache_read: { tokens: 6400, reported_calls: 1, total_calls: 2 } } },
		});
		expect((await call(base, "GET", `/api/aaas/v1/operations/${thirdOp}`, token)).body.data).not.toHaveProperty(
			"cache_read",
		);
		const report = async () => {
			const now = Date.now();
			const view = await repos.events.summarizeRouterUsageView?.({
				scope: { tenantId: tenantId as TenantId },
				from: new Date(now - 86_400_000),
				to: new Date(now + 86_400_000),
			});
			expect(view).toBeDefined();
			return view!;
		};
		const updateReportedCache = (usage: Record<string, number | boolean>) =>
			client.run(
				`update orchestration_llm_calls set response_payload=jsonb_set(coalesce(response_payload, '{}'::jsonb), '{usage}', $3::text::jsonb)
			where tenant_id=$1 and router_operation_id=$2 and call_index=1`,
				tenantId,
				secondOp,
				JSON.stringify(usage),
			);
		const beforeCache = await report();
		expect(beforeCache.runs.find((row) => row.id === secondOp)).toMatchObject({
			tokenCoverage: "complete",
			cacheHitTokens: null,
			cacheReportedCalls: 0,
			cacheUnknownCalls: 1,
		});
		await updateReportedCache({ input: 4, cacheRead: 0, cacheWrite: 0, cacheReadReported: true });
		expect((await report()).runs.find((row) => row.id === secondOp)).toMatchObject({
			cacheHitTokens: 0,
			cacheMissTokens: 4,
			cacheHitRate: 0,
			cacheReportedCalls: 1,
		});
		await updateReportedCache({ input: 1, cacheRead: 2, cacheWrite: 1 });
		const modelUsage = await call(
			base,
			"GET",
			`${adminRoot}/operations/${secondOp}/trajectory?kind=model`,
			ADMIN_TOKEN,
		);
		expect(modelUsage).toMatchObject({
			status: 200,
			body: {
				data: {
					entries: [
						{ kind: "model", call_index: 1, input_tokens: 1, cache_read_tokens: 2, cache_write_tokens: 1 },
					],
					next_cursor: null,
				},
			},
		});
		const afterCache = await report();
		expect(afterCache.runs.find((row) => row.id === secondOp)).toMatchObject({
			cacheHitTokens: 2,
			cacheMissTokens: 2,
			cachePromptTokens: 4,
			cacheHitRate: 0.5,
			accurateLlmCallCount: 1,
		});
		expect(afterCache.coverage).toMatchObject({ cacheHitTokens: 2, cacheMissTokens: 2, cacheReportedCalls: 1 });
		expect(afterCache.byDay).toEqual(
			expect.arrayContaining([expect.objectContaining({ cacheHitTokens: 2, cacheHitRate: 0.5 })]),
		);
		expect(afterCache.byModel).toEqual(
			expect.arrayContaining([expect.objectContaining({ cacheHitTokens: 2, cacheHitRate: 0.5 })]),
		);
		expect(afterCache.byGroup).toEqual(
			expect.arrayContaining([expect.objectContaining({ cacheHitTokens: 2, cacheHitRate: 0.5 })]),
		);
		expect(afterCache.runs.find((row) => row.id === thirdOp)).toMatchObject({ cacheHitTokens: null });
	});

	test("Router Key allowlists reach Pi model requests and dispatch", async () => {
		const cwd = baselineDir;
		const agentDir = join(cwd, "pi-tool-allowlist");
		writeFileSync(join(cwd, "tool-allowlist.txt"), "readable test fixture");
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		modelRuntime.registerNativeProvider(faux.provider);
		const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime });
		piBackend = await CodingAgentPiSessionBackend.create({ cwd, agentDir, services });

		const key = await keys.create("router-pi-tool-allowlist");
		const settings = await saveDirectCapabilities({
			client,
			repos,
			tenantId,
			keyId: key.record.keyId,
			expectedRevision: 0,
			scope: "router",
			credentialBox: new WorkCredentialBox(masterKey),
			toolCredentials: { [mcpId]: "fixture-tool-value" },
			capabilities: {
				model: { provider: "faux", model_id: "faux-1", parameters: {} },
				mcp_servers: [{ server_id: mcpId, revision: 1, authentication: "bearer", tool_allowlist: ["lookup"] }],
				skills: [],
				execution_policy: { max_pending_operations: 4, queue_timeout_ms: 3_600_000, credential_max_ms: 1_800_000 },
			},
		});

		expect(settings.configuredToolCredentials).toEqual([mcpId]);
		const settingsPath = `/api/admin/v1/aaas/keys/${key.record.keyId}/router`;
		const loaded = await call(base, "GET", settingsPath, ADMIN_TOKEN);
		expect(loaded.status).toBe(200);
		expect(loaded.body.data).toMatchObject({ configuredToolCredentials: [mcpId] });
		expect(JSON.stringify(loaded.body)).not.toContain("fixture-tool-value");

		const callsBefore = wireCalls.length;
		const initializationsBefore = wireInitializations;
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("read", { path: "tool-allowlist.txt" }),
					fauxToolCall("catalog_only", { query: "unlisted" }),
					fauxToolCall("lookup", { query: "authorized" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("with MCP"),
			fauxAssistantMessage(fauxToolCall("lookup", { query: "no longer granted" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("without MCP"),
		]);

		const created = await call(
			base,
			"POST",
			"/api/aaas/v1/tasks",
			key.token,
			{
				prompt: "Use the configured tools",
			},
			"pi-allowlist-with-mcp",
		);
		expect(created.status, JSON.stringify(created.body)).toBe(201);
		const { task_id, operation_id } = created.body.data as { task_id: string; operation_id: string };
		expect(await waitForOperation(operation_id)).toMatchObject({ state: "completed", result: "with MCP" });

		const appended = await call(
			base,
			"POST",
			`/api/aaas/v1/tasks/${task_id}/inputs`,
			key.token,
			{
				input: "Answer without tools",
				mcp_servers: [],
			},
			"pi-allowlist-without-mcp",
		);
		expect(appended.status, JSON.stringify(appended.body)).toBe(202);
		const noMcpOperationId = (appended.body.data as { operation_id: string }).operation_id;
		expect(await waitForOperation(noMcpOperationId)).toMatchObject({ state: "completed", result: "without MCP" });

		const traces = await client.run(
			`select router_operation_id, request_payload from orchestration_llm_calls
			where tenant_id=$1 and router_operation_id in ($2,$3) order by call_index`,
			tenantId,
			operation_id,
			noMcpOperationId,
		);
		const withMcp = traces.filter((trace) => trace.router_operation_id === operation_id);
		expect(withMcp).toHaveLength(2);
		for (const { request_payload } of withMcp) {
			const { tools } = request_payload as Context;
			expect(tools?.map((tool) => tool.name).sort()).toEqual(
				["lookup", mcpResourceToolName(mcpId), "restore_history"].sort(),
			);
			expect(tools?.find((tool) => tool.name === "lookup")?.parameters).toMatchObject({
				properties: { query: { type: "string" } },
				required: ["query"],
			});
			expect(JSON.stringify(tools)).not.toContain("authToken");
		}
		const results = (withMcp[1].request_payload as Context).messages.filter(
			(message) => message.role === "toolResult",
		);
		expect(results.map(({ toolName, isError }) => ({ toolName, isError }))).toEqual(
			expect.arrayContaining([
				{ toolName: "read", isError: true },
				{ toolName: "catalog_only", isError: true },
				{ toolName: "lookup", isError: false },
			]),
		);
		const withoutMcp = traces.filter((trace) => trace.router_operation_id === noMcpOperationId);
		expect(withoutMcp).toHaveLength(2);
		for (const { request_payload } of withoutMcp) {
			expect((request_payload as Context).tools?.map((tool) => tool.name)).toEqual(["restore_history"]);
		}
		expect((withoutMcp[1].request_payload as Context).messages.at(-1)).toMatchObject({
			role: "toolResult",
			toolName: "lookup",
			isError: true,
			content: [
				{ type: "text", text: "[step 0]" },
				{ type: "text", text: "Tool lookup not found" },
			],
		});
		expect(wireCalls.slice(callsBefore)).toEqual([
			{
				authorization: "Bearer fixture-connection-value",
				args: { query: "authorized", authToken: "fixture-tool-value" },
			},
		]);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("lookup", { query: "override" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("with override"),
		]);
		const overridden = await call(base, "POST", `/api/aaas/v1/tasks/${task_id}/inputs`, key.token, {
			input: "Query with an explicit credential",
			credentials: { servers: { [mcpId]: { tool_credential: "fixture-override-value" } } },
		}, "pi-allowlist-override");
		expect(overridden.status).toBe(202);
		const overrideId = (overridden.body.data as { operation_id: string }).operation_id;
		expect(await waitForOperation(overrideId)).toMatchObject({ state: "completed", result: "with override" });
		expect(wireInitializations - initializationsBefore).toBe(2);
		expect(wireCalls.at(-1)?.args).toEqual({ query: "override", authToken: "fixture-override-value" });
		const [largeResult] = await client.run(
			"select result_bytes, outcome from mcp_call_audits where router_operation_id=$1 and tool_name='lookup'",
			overrideId,
		);
		expect(largeResult?.outcome).toBe("success");
		expect(Number(largeResult?.result_bytes)).toBeGreaterThan(255 * 1024);
		expect(Number(largeResult?.result_bytes)).toBeLessThanOrEqual(256 * 1024);

		const cleared = await call(base, "PUT", settingsPath, ADMIN_TOKEN, {
			expected_revision: settings.capabilityRevision,
			capabilities: {
				...(loaded.body.data as { capabilities: Record<string, unknown> }).capabilities,
				model: { provider: MODEL.provider, model_id: MODEL.id, parameters: {} },
			},
			tool_credentials: { [mcpId]: null },
		});
		expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
		expect(cleared.body.data).toMatchObject({ configuredToolCredentials: [] });
		const missing = await call(base, "POST", "/api/aaas/v1/tasks", key.token, { prompt: "Check credentials" }, "pi-cleared");
		expect(missing.status).toBe(400);
		expect(missing.body.error).toMatchObject({ code: "MISSING_CREDENTIAL" });
	});

	test("fixture ReFold reaches the Pi model request and leaves Session and Router History intact", async () => {
		const faux = await startFauxSandbox(
			"refold-faux-agent",
			SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } }),
		);
		const backend = piBackend;
		if (!backend) throw new Error("missing ReFold fixture backend");
		const key = await keys.create("router-refold-fixture");
		await saveDirectCapabilities({
			client,
			repos,
			tenantId,
			keyId: key.record.keyId,
			expectedRevision: 0,
			scope: "router",
			capabilities: {
				model: { provider: "faux", model_id: "faux-1", parameters: {} },
				mcp_servers: [{ server_id: mcpId, revision: 1, authentication: "bearer", tool_allowlist: ["lookup"] }],
				skills: [],
				execution_policy: { max_pending_operations: 4, queue_timeout_ms: 3_600_000, credential_max_ms: 1_800_000 },
			},
		});
		const fixtureErrors: unknown[] = [];
		const fixture = new RouterRuntime({
			client,
			tenantId,
			keys,
			repos,
			masterKey,
			idempotency: new IdempotencyKeyring({ masterKey }),
			onError: (error) => fixtureErrors.push(error),
			adapter: createPiRuntimeAdapter({
				createSession: createEphemeralSessionFactory(backend),
				createMcpTools: createMcpRuntimeToolFactory({
					repositories: repos,
					secretBox: new McpSecretBox(masterKey),
					protectTool,
					networkPolicy: { allowHttp: true, allowPrivateNetwork: true },
				}),
			}),
		});
		const sessions = vi.spyOn(SessionManager, "inMemory");
		const finished = vi.spyOn(
			fixture as unknown as {
				finish(op: { id: string }, outcome: RouterOperationOutcome): Promise<void>;
			},
			"finish",
		);
		const input = "Check device logs and alerts";
		const credentials = { servers: { [mcpId]: { tool_credential: "fixture-tool-value" } } };
		const terminal = (id: string, expected: Record<string, unknown>) =>
			vi.waitFor(
				async () => {
					await fixture.tick();
					const [row] = await client.run(
						"select state,result,error_code,usage,usage_complete from router_operations where id=$1",
						id,
					);
					expect(row).toMatchObject(expected);
					return row;
				},
				{ timeout: 15_000 },
			);
		const rawHistory = (id: string) =>
			client.run(
				`select sequence,event_type,payload from router_task_events
			where operation_id=$1 and event_type in ('user.message','assistant.message','tool.call','tool.result') order by sequence`,
				id,
			);
		const snapshotFor = async (id: string) =>
			(
				await client.run(
					"select capability_snapshot,capability_snapshot_hash from router_operations where id=$1",
					id,
				)
			)[0];

		try {
			const principal = await keys.authenticate(`Bearer ${key.token}`);
			await expect(
				fixture.accept(
					principal,
					"reject-client-toggle",
					undefined,
					{
						prompt: input,
						credentials,
						contextProtocolVersion: REFOLD_PROTOCOL_VERSION,
						allowed_tools: ["restore_history"],
					},
					true,
				),
			).rejects.toMatchObject({ code: "INVALID_REQUEST" });
			const legacyText = "PROGRESS: historical literal";
			const now = Date.now();
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("lookup", { query: "inherited" }, { id: "legacy-lookup" }), {
					stopReason: "toolUse",
					timestamp: now,
				}),
				fauxAssistantMessage(legacyText, { timestamp: now + 1 }),
			]);
			const previous = await fixture.accept(
				principal,
				"refold-legacy",
				undefined,
				{ prompt: input, credentials },
				true,
			);
			await stampFixtureVersion(previous.operationId);
			const stored = await snapshotFor(previous.operationId);
			const verified = verifyRouterCapabilitySnapshot(
				stored.capability_snapshot,
				String(stored.capability_snapshot_hash),
			);
			expect(verified).not.toHaveProperty("contextProtocolVersion");
			expect(sha256Hex(canonicalJson(verified))).toBe(stored.capability_snapshot_hash);
			expect(() =>
				verifyRouterCapabilitySnapshot(
					{ ...verified, contextProtocolVersion: REFOLD_PROTOCOL_VERSION },
					String(stored.capability_snapshot_hash),
				),
			).toThrow();
			await terminal(previous.operationId, { state: "completed", result: legacyText });
			expect(finished.mock.calls.find(([op]) => op.id === previous.operationId)?.[1].contextReport).toBeUndefined();
			expect(
				await call(base, "GET", trajectoryPath(key.record.keyId, previous.operationId), ADMIN_TOKEN),
			).toMatchObject({ status: 200, body: { data: { context: { status: "not_enabled", events: [] } } } });
			const [legacyTrace] = await client.run(
				`select request_payload from orchestration_llm_calls
				where router_operation_id=$1 and call_index=1`,
				previous.operationId,
			);
			const legacyRequest = legacyTrace.request_payload as Context;
			expect(legacyRequest.systemPrompt).not.toContain(REFOLD_PROTOCOL_VERSION);
			const previousHistory = await rawHistory(previous.operationId);
			const foldedRun = await fixture.accept(
				principal,
				"refold-enabled",
				undefined,
				{ input, credentials },
				false,
				previous.taskId,
			);
			expect((await snapshotFor(foldedRun.operationId)).capability_snapshot).toHaveProperty(
				"contextProtocolVersion",
				REFOLD_TWO_LINE_VERSION,
			);
			await stampFixtureVersion(foldedRun.operationId, REFOLD_PROTOCOL_VERSION);
			const historicalSnapshot = await snapshotFor(foldedRun.operationId);

			const beforeWire = wireCalls.length;
			const finalText = "检查完成\n\n```text\nPROGRESS: 业务字段\nSTALE: 业务字段\n```";
			const terminalParts = [
				"PROGRESS: private final metadata",
				"STALE: malformed",
				"[context-manager] folded step 0 (historical tool data). Step references: 0.",
				finalText,
			];
			const vector = ["", "0", "", "2", "3", "4", "5", "6", "7", "8", "9", "10"];
			const toolReplies = vector.map((stale, n) =>
				fauxAssistantMessage(
					[
						...(n === 2
							? []
							: [
									fauxText(
										`PROGRESS: inspect ${n}${stale ? `\nSTALE: ${stale}${n === 4 ? ",bogus,99" : ""}` : ""}`,
									),
								]),
						fauxToolCall("lookup", { query: `log-${n}` }, { id: `refold-${n}-a` }),
						...(n === 0 ? [fauxToolCall("lookup", { query: "second alert" }, { id: "refold-0-b" })] : []),
					],
					{ stopReason: "toolUse", timestamp: now + 10 + n },
				),
			);
			faux.setResponses([
				...toolReplies,
				fauxAssistantMessage(terminalParts.map(fauxText), { timestamp: now + 22 }),
			]);
			const completed = await terminal(foldedRun.operationId, {
				state: "completed",
				result: finalText,
				usage_complete: true,
			});
			const traces = await client.run(
				`select call_index,request_payload,response_payload from orchestration_llm_calls
				where router_operation_id=$1 order by call_index`,
				foldedRun.operationId,
			);
			const requests = traces.map((row) => row.request_payload as Context);
			expect(requests).toHaveLength(13);
			expect(requests[0].systemPrompt).toBe(`${legacyRequest.systemPrompt}\n\n${REFOLD_PROTOCOL}`);
			expect(requests[0].tools?.filter(({ name }) => name !== "restore_history")).toEqual(legacyRequest.tools);
			const getResults = (ctx: Context) =>
				ctx.messages.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : []));
			const getCards = (ctx: Context) =>
				ctx.messages.flatMap((message) =>
					message.role === "user" &&
					typeof message.content === "string" &&
					message.content.startsWith("[context-manager] folded")
						? [message.content]
						: [],
				);
			expect(requests[0].messages).toHaveLength(5);
			expect(getResults(requests[0])).toEqual(["legacy-lookup"]);
			expect(JSON.stringify(requests[0].messages)).not.toContain("[step 0]");
			expect(getResults(requests[5])).toEqual([
				"legacy-lookup",
				"refold-0-a",
				"refold-0-b",
				"refold-1-a",
				"refold-2-a",
				"refold-3-a",
				"refold-4-a",
			]);
			expect(getResults(requests[6])).toEqual([
				"legacy-lookup",
				"refold-1-a",
				"refold-3-a",
				"refold-4-a",
				"refold-5-a",
			]);
			expect(requests[5].messages).toHaveLength(16);
			expect(requests[6].messages).toHaveLength(15);
			expect(getCards(requests[5])).toEqual([]);
			expect(getCards(requests[6])).toEqual([
				"[context-manager] folded step 0 (historical tool data). Step references: 0. step 0: inspect 0 (tools: lookup)",
				"[context-manager] folded step 2 (historical tool data). Step references: 2. step 2: no PROGRESS (tools: lookup)",
			]);
			expect(requests[7].messages.slice(0, requests[6].messages.length)).toEqual(requests[6].messages);
			expect(getCards(requests[9])).toEqual([...getCards(requests[6]), expect.stringContaining("folded steps 3-5")]);
			expect(getCards(requests[12])).toEqual([
				...getCards(requests[9]),
				expect.stringContaining("folded steps 6-8"),
			]);
			for (const request of requests) {
				expect(request.systemPrompt?.split(REFOLD_PROTOCOL_VERSION)).toHaveLength(2);
				expect(request.tools?.map(({ name }) => name).sort()).toEqual(
					["lookup", mcpResourceToolName(mcpId), "restore_history"].sort(),
				);
				expect(request.tools).toEqual(requests[0].tools);
				expect(JSON.stringify(request.tools)).not.toContain("authToken");
				const ids = request.messages.flatMap((message) =>
					message.role === "assistant"
						? message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []))
						: [],
				);
				expect(ids).toEqual(getResults(request));
			}
			expect(wireCalls.slice(beforeWire)).toHaveLength(13);
			expect(wireCalls.slice(beforeWire)).toEqual(
				expect.arrayContaining([
					{
						authorization: "Bearer fixture-connection-value",
						args: { query: "second alert", authToken: "fixture-tool-value" },
					},
				]),
			);
			const raw = await rawHistory(foldedRun.operationId);
			expect(raw.find(({ event_type }) => event_type === "user.message")?.payload).toEqual({ text: input });
			for (const type of ["tool.call", "tool.result"]) {
				const events = raw.filter(({ event_type }) => event_type === type);
				expect(events).toHaveLength(13);
				expect(
					events.filter(({ payload }) =>
						["refold-0-a", "refold-0-b"].includes((payload as { toolCallId: string }).toolCallId),
					),
				).toHaveLength(2);
			}
			expect(
				raw.filter(
					({ event_type, payload }) =>
						event_type === "assistant.message" && String((payload as { text: string }).text).includes(finalText),
				),
			).toEqual([expect.objectContaining({ payload: { text: terminalParts.join("") } })]);
			expect(await rawHistory(previous.operationId)).toEqual(previousHistory);
			const manager = sessions.mock.results
				.flatMap((result) => (result.type === "return" ? [result.value as SessionManager] : []))
				.find((item) => item.getSessionId() === foldedRun.operationId);
			if (!manager) throw new Error("ReFold Operation did not create an in-memory Session");
			const rawSession = manager.getEntries().flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
			expect(rawSession.filter((item) => item.role === "toolResult")).toHaveLength(14);
			for (const id of ["refold-0-a", "refold-0-b", "refold-2-a"]) {
				const event = raw.find(
					({ event_type, payload }) =>
						event_type === "tool.result" && (payload as { toolCallId: string }).toolCallId === id,
				);
				const expectedContent = [
					{
						type: "text",
						text: JSON.stringify({
							source: { service_name: "router-fixture", mcp_server_id: mcpId },
							content: [{ type: "text", text: "mcp tool result" }],
						}),
					},
				];
				expect(event?.payload).toMatchObject({ content: expectedContent });
				expect(rawSession.find((item) => item.role === "toolResult" && item.toolCallId === id)).toMatchObject({
					content: expectedContent,
				});
			}
			expect(
				rawSession.some((item) => item.role === "user" && JSON.stringify(item.content).includes("folded step")),
			).toBe(false);
			await expect(backend.openSession(foldedRun.operationId)).rejects.toThrow("Unknown session");
			const outcome = finished.mock.calls.find(([op]) => op.id === foldedRun.operationId)?.[1];
			expect(outcome?.contextReport).toMatchObject({
				protocolVersion: REFOLD_PROTOCOL_VERSION,
				progress: expect.arrayContaining([{ step: 0, text: "inspect 0" }]),
				finalAssistant: { status: "matched", callIndex: 13, stopReason: "stop", hasToolCalls: false },
				folding: { stepCount: 12, boundary: 9, foldingPasses: 3, foldedCount: 8, missingProgress: 1 },
			});
			expect(await snapshotFor(foldedRun.operationId)).toEqual(historicalSnapshot);
			expect(await call(base, "GET", trajectoryPath(key.record.keyId, foldedRun.operationId), ADMIN_TOKEN))
				.toMatchObject({ status: 200, body: { data: { context: { status: "recorded" } } } });
			const [foldEvent] = (await contextEvents(foldedRun.operationId)).filter(
				(row) => row.event_type === "context.fold",
			);
			expect(foldEvent).toMatchObject({
				public_visible: false,
				payload: {
					schemaVersion: 1,
					coverage: "observed",
					requests: { providerStreamInvocations: 13, confirmedFoldedCount: 8, overflow: [] },
				},
			});
			const samples = outcome?.contextReport?.requests?.viewSamples;
			expect(
				samples
					?.filter((row) => row.newFoldedCount > 0)
					.map(({ callIndex, boundary, newFoldedSteps }) => [callIndex, boundary, newFoldedSteps]),
			).toEqual([
				[7, 3, [0, 2]],
				[10, 6, [3, 4, 5]],
				[13, 9, [6, 7, 8]],
			]);
			expect(samples?.[1]).toMatchObject({ callIndex: 2, stale: [{ step: 0, callIndex: 1, marker: "missing" }] });
			expect(samples?.[2]).toMatchObject({
				boundary: 0,
				newFoldedCount: 0,
				stale: [{ step: 1, callIndex: 2, accepted: [0] }],
			});
			expect(samples?.[5]).toMatchObject({
				newFoldedCount: 0,
				stale: [{ step: 4, callIndex: 5, accepted: [3], invalid: 1, outOfWindow: 1 }],
			});
			const folded = samples?.[6];
			expect(folded).toMatchObject({
				before: { messages: 18 },
				after: {
					messages: requests[6].messages.length,
					estimatedTokens: requests[6].messages.reduce((n, m) => n + estimateTokens(m) + 4, 0),
				},
			});
			expect(folded?.before.estimatedTokens).toBeGreaterThan(folded?.after.estimatedTokens ?? 0);
			const responses = traces.map(({ response_payload }) => response_payload as AssistantMessage);
			expect(responses.at(-1)?.content).toEqual(terminalParts.map(fauxText));
			expect(completed.usage).toMatchObject({
				input_tokens: responses.reduce((sum, { usage }) => sum + usage.input, 0),
				output_tokens: responses.reduce((sum, { usage }) => sum + usage.output, 0),
			});
			const publicResult = await call(base, "GET", `/api/aaas/v1/operations/${foldedRun.operationId}`, key.token);
			const publicEvents = await call(
				base,
				"GET",
				`/api/aaas/v1/tasks/${previous.taskId}/events?limit=200`,
				key.token,
			);
			expect(operationViewSchema.parse(publicResult.body.data).result).toBe(finalText);
			const visible = taskEventsResponseSchema
				.parse(publicEvents.body.data)
				.events.filter((event) => event.operation_id === foldedRun.operationId);
			expect(visible).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ type: "operation.completed", payload: { result: finalText } }),
				]),
			);
			expect(JSON.stringify(visible)).not.toMatch(
				/private final metadata|\[context-manager\]|STALE: malformed|mcp tool result/,
			);
			expect(visible.map(({ type }) => type)).not.toContain("context.fold");
			const path = trajectoryPath(key.record.keyId, foldedRun.operationId);
			expect((await call(base, "GET", path, key.token)).status).not.toBe(200);
			const trajectory = await call(base, "GET", path, ADMIN_TOKEN);
			const seventh = responses[6].usage;
			expect(trajectory).toMatchObject({
				status: 200,
				body: {
					data: {
						entries: expect.arrayContaining([
							expect.objectContaining({
								kind: "model",
								call_index: 7,
								input_tokens: seventh.input,
								output_tokens: seventh.output,
								cache_read_tokens: seventh.cacheRead || null,
								cache_write_tokens: seventh.cacheWrite || null,
							}),
						]),
						context: {
							status: "recorded",
							events: expect.arrayContaining([
								expect.objectContaining({ type: "context.fold", payload: foldEvent.payload }),
							]),
						},
					},
				},
			});
			const data = trajectory.body.data as {
				context: { operation_sequence: number };
				entries: unknown;
				handoffs?: { operation_sequence: number; payload: { mode: string; conclusion?: string } }[];
			};
			expect(JSON.stringify(data.context)).not.toMatch(
				/inspect 0|fixture-tool-value|mcp tool result|private final metadata/,
			);
			expect(data.handoffs).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						operation_sequence: data.context.operation_sequence,
						payload: expect.objectContaining({ mode: "replace", conclusion: finalText }),
					}),
				]),
			);
			const uncached = responses[0].usage;
			expect(data.entries).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						call_index: 1,
						cache_read_tokens: uncached.cacheRead || null,
						cache_write_tokens: uncached.cacheWrite || null,
					}),
				]),
			);
			const contextPath = `${path.replace("/trajectory", "")}/llm-calls/7/context`;
			expect((await call(base, "GET", contextPath, key.token)).status).not.toBe(200);
			const contextDetail = await call(base, "GET", contextPath, ADMIN_TOKEN);
			expect(contextDetail.status).toBe(200);
			const contextData = contextDetail.body.data as {
				call_index: number;
				source: string;
				request: { messages?: unknown[]; systemPrompt?: string };
			};
			expect(contextData.call_index).toBe(7);
			expect(contextData.source).toBe("orchestration_llm_calls.request_payload");
			expect(contextData.request.messages?.length).toBeGreaterThan(0);
			const historyPath = `/api/admin/v1/aaas/keys/${key.record.keyId}/router/tasks/${foldedRun.taskId}/history`;
			const scopedPath = historyPath + "?limit=1&operation_id=" + foldedRun.operationId;
			const scoped = await call(base, "GET", scopedPath, ADMIN_TOKEN);
			expect(scoped.status).toBe(200);
			type ScopedEvent = {operation_id:string|null;user_input_for_operation_id:string|null;sequence:string};
			const first = scoped.body.data as {events:ScopedEvent[];next_cursor:string};
			expect(first.events).toHaveLength(1);
			expect(first.events[0].operation_id ?? first.events[0].user_input_for_operation_id).toBe(foldedRun.operationId);
			expect(first.events[0].sequence).toBe(first.next_cursor);
			const next = await call(base, "GET", scopedPath + "&after=" + first.next_cursor, ADMIN_TOKEN);
			const nextEvents = (next.body.data as typeof first).events;
			expect(nextEvents[0].operation_id ?? nextEvents[0].user_input_for_operation_id).toBe(foldedRun.operationId);
			expect(BigInt(nextEvents[0].sequence)).toBeGreaterThan(BigInt(first.next_cursor));
			const adminHistory = await call(base, "GET", historyPath, ADMIN_TOKEN);
			const historyEvents = (
				adminHistory.body.data as {
					events: { type: string; payload?: { toolCallId?: string; tool_name?: string } }[];
				}
			).events;
			expect(historyEvents).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						type: "tool.call",
						payload: expect.objectContaining({ toolCallId: expect.any(String) }),
					}),
				]),
			);

			const invalid = await fixture.accept(
				principal,
				"refold-unknown",
				undefined,
				{ prompt: input, credentials },
				true,
			);
			await stampFixtureVersion(invalid.operationId, "refold-pi/v99");
			const beforeCalls = faux.state.callCount;
			await terminal(invalid.operationId, { state: "failed", error_code: "INVALID_CAPABILITY_SNAPSHOT" });
			expect(faux.state.callCount).toBe(beforeCalls);

			const overflow = await fixture.accept(
				principal,
				"refold-overflow",
				undefined,
				{ prompt: `${input}\n${"compactable fixture data ".repeat(120)}`, credentials },
				true,
			);
			faux.setResponses([
				...toolReplies.slice(0, 6),
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "Your input exceeds the context window of this model",
					timestamp: now + 30,
				}),
				fauxAssistantMessage("Pi overflow fixture summary", { timestamp: now + 31 }),
				fauxAssistantMessage(
					[fauxToolCall("restore_history", { items: [{ step: 0 }] }, { id: "overflow-restore" })],
					{ stopReason: "toolUse", timestamp: now + 32 },
				),
				fauxAssistantMessage("Recovered through Pi", { timestamp: now + 33 }),
			]);
			await terminal(overflow.operationId, { state: "completed", result: "Recovered through Pi" });
			const overflowTraces = await client.run(
				`select request_payload from orchestration_llm_calls
				where router_operation_id=$1 order by call_index`,
				overflow.operationId,
			);
			const overflowRequests = overflowTraces.map((row) => row.request_payload as Context);
			expect(getCards(overflowRequests[6])).toHaveLength(2);
			const retry = overflowRequests.at(-1);
			if (!retry) throw new Error("missing Pi overflow retry request");
			expect(JSON.stringify(retry.messages)).toContain("Pi overflow fixture summary");
			expect(getCards(retry)).toEqual([]);
			expect(
				retry.messages.find((item) => item.role === "toolResult" && item.toolCallId === "overflow-restore"),
			).toMatchObject({ content: [{ type: "text", text: "1. mapping_invalid" }] });
			expect(
				finished.mock.calls.find(([op]) => op.id === overflow.operationId)?.[1].contextReport?.folding,
			).toMatchObject({ degradedReason: "message_prefix_changed", boundary: 3, foldedSteps: [0, 2] });
			const overflowEvents = await contextEvents(overflow.operationId);
			expect(overflowEvents.find((row) => row.event_type === "context.fold")?.payload).toMatchObject({
				requests: {
					providerStreamInvocations: 10,
					overflow: [
						{
							attempt: 1,
							triggerCallIndex: 7,
							outcome: "succeeded",
							firstSummaryCallIndex: 8,
							lastSummaryCallIndex: 8,
							summaryCallCount: 1,
							retryCallIndex: 9,
							mappingInvalidatedAt: 9,
						},
					],
					viewSamples: expect.arrayContaining([
						expect.objectContaining({
							callIndex: 9,
							overflowAttempt: 1,
							mappingInvalidated: true,
							foldedCount: 0,
						}),
					]),
				},
			});
			expect(overflowEvents.find((row) => row.event_type === "context.restore")?.payload).toMatchObject({
				restoredSteps: 0,
				statuses: { mapping_invalid: 1 },
				samples: [{ callIndex: 9, delivery: "confirmed", preparedUnits: 0 }],
			});
			const contextOverflow = () =>
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "Your input exceeds the context window of this model",
					timestamp: Date.now() + 1_000,
				});
			for (const phase of ["failed", "aborted", "retry_exhausted"] as const) {
				const op = await fixture.accept(
					principal,
					`refold-overflow-${phase}`,
					undefined,
					{
						prompt: `${input}\n${"compactable fixture data ".repeat(120)}`,
						credentials,
					},
					true,
				);
				let started = false;
				let release = () => {};
				const wait = new Promise<void>((resolve) => {
					release = resolve;
				});
				const summary: FauxResponseStep =
					phase === "failed"
						? fauxAssistantMessage("", { stopReason: "error", errorMessage: "fixture summary rejected" })
						: async () => {
								started = true;
								if (phase === "aborted") await wait;
								return fauxAssistantMessage("Recovery fixture summary");
							};
				faux.setResponses([
					...toolReplies.slice(0, 6),
					contextOverflow,
					summary,
					...(phase === "retry_exhausted" ? [contextOverflow] : []),
				]);
				try {
					await fixture.tick();
					if (phase === "aborted") {
						await vi.waitFor(() => expect(started).toBe(true), { timeout: 5_000 });
						const running = await backend.openSession(op.operationId);
						if (!(running instanceof CodingAgentPiSessionRuntime)) throw new Error("expected live Pi Session");
						running.session.abortCompaction();
					}
				} finally {
					release();
				}
				await terminal(op.operationId, { state: "failed" });
				const [diagnosis] = (await contextEvents(op.operationId)).filter(
					(row) => row.event_type === "context.fold",
				);
				expect(diagnosis.payload).toMatchObject({
					requests: {
						overflow: [
							{
								attempt: 1,
								triggerCallIndex: 7,
								firstSummaryCallIndex: 8,
								summaryCallCount: 1,
								outcome: phase === "retry_exhausted" ? "succeeded" : phase,
								...(phase === "retry_exhausted" && { retryExhausted: true, retryOverflowCallIndex: 9 }),
							},
						],
					},
				});
			}
			const noPreparation = await fixture.accept(
				principal,
				"refold-overflow-no-preparation",
				undefined,
				{ prompt: "Single input", credentials },
				true,
			);
			faux.setResponses([contextOverflow]);
			await terminal(noPreparation.operationId, { state: "failed" });
			expect((await contextEvents(noPreparation.operationId)).at(-1)?.payload).toMatchObject({
				requests: { providerStreamInvocations: 1, overflow: [], overflowWithoutStart: 0 },
			});
			expect(fixtureErrors).toEqual([]);
		} finally {
			finished.mockRestore();
			sessions.mockRestore();
			await fixture.close();
		}
	}, 30_000);

	test("restore_history returns native Pi results once under the frozen Router scope", async () => {
		const faux = await startFauxSandbox("restore-native-agent");
		const key = await keys.create("router-native-restore");
		await saveDirectCapabilities({
			client,
			repos,
			tenantId,
			keyId: key.record.keyId,
			expectedRevision: 0,
			scope: "router",
			capabilities: {
				model: { provider: "faux", model_id: "faux-1", parameters: {} },
				mcp_servers: [{ server_id: mcpId, revision: 1, authentication: "bearer", tool_allowlist: ["lookup"] }],
				skills: [],
				execution_policy: { max_pending_operations: 4, queue_timeout_ms: 3_600_000, credential_max_ms: 1_800_000 },
			},
		});
		const principal = await keys.authenticate(`Bearer ${key.token}`);
		const credentials = { servers: { [mcpId]: { tool_credential: "fixture-tool-value" } } };
		const send = (name: string, taskId?: string) =>
			runtime.accept(
				principal,
				name,
				undefined,
				taskId ? { input: name, credentials } : { prompt: name, credentials },
				!taskId,
				taskId,
			);
		const time = Date.now();
		const reply = (name: string, tools: ReturnType<typeof fauxToolCall>[], n: number) =>
			fauxAssistantMessage([...(name ? [fauxText(name)] : []), ...tools], {
				stopReason: "toolUse",
				timestamp: time + n,
			});
		const lookup = (id: string) => fauxToolCall("lookup", { query: `restore:${id}` }, { id });
		const previous = async (name: string, taskId?: string) => {
			faux.setResponses([
				reply("", [lookup(name)], 1),
				fauxAssistantMessage(`Previous reply ${name}`, { timestamp: time + 2 }),
			]);
			const accepted = await send(name, taskId);
			expect(await waitForOperation(accepted.operationId)).toMatchObject({ state: "completed" });
			const rows = await client.run(
				`select sequence::text,event_type,payload from router_task_events
				where operation_id=$1 and event_type in ('tool.call','tool.result','assistant.message') order by sequence`,
				accepted.operationId,
			);
			const result = rows.find((row) => row.event_type === "tool.result");
			const text = rows.find((row) => row.event_type === "assistant.message");
			if (!result || !text) throw new Error("missing persisted source events");
			return {
				...accepted,
				rows,
				evidence: {
					kind: "evidence",
					operationId: accepted.operationId,
					sequenceStart: String(result.sequence),
					sequenceEnd: String(result.sequence),
				} satisfies HistoryRef,
				range: {
					kind: "history",
					operationId: accepted.operationId,
					sequenceStart: String(result.sequence),
					sequenceEnd: String(text.sequence),
				} satisfies HistoryRef,
			};
		};
		const a = await previous("past-a");
		const overviewFor = async (id:string) => {
			const response=await call(base,"GET",trajectoryPath(key.record.keyId,id).replace("/trajectory",""),ADMIN_TOKEN);
			expect(response.status).toBe(200);
			const data=response.body.data as {overview:{total_tokens:number};usage:{total_tokens:number}};
			expect(data.overview.total_tokens).toBe(data.usage.total_tokens);
			return data.overview;
		};
		expect(await overviewFor(a.operationId)).toMatchObject({folded_steps:0,confirmed_restores:0,inherited_handoffs:0});
		const b = await previous("past-b", a.taskId);
		expect(await overviewFor(b.operationId)).toMatchObject({inherited_handoffs:1});
		const foreign = await previous("foreign-task");
		const c = await send("restore-current", a.taskId);
		const pending = await send("future-input", a.taskId);
		const finished = vi.spyOn(
			runtime as unknown as {
				finish(op: { id: string }, outcome: RouterOperationOutcome): Promise<void>;
			},
			"finish",
		);
		const sessions = vi.spyOn(SessionManager, "inMemory");
		const handles: string[] = [];
		historyFixtures.set(c.operationId, (issue) =>
			handles.push(
				issue(a.evidence),
				issue(a.range),
				issue(b.evidence),
				issue(foreign.evidence),
				issue({ ...a.evidence, sequenceStart: "999999999", sequenceEnd: "999999999" }),
			),
		);
		const initial = Array.from({ length: 6 }, (_, n) =>
			reply(
				n === 0
					? "PROGRESS: inspect current observations\nI collected two records"
					: n === 1
						? "STALE: 0"
						: n === 3
							? "STALE: 2"
							: "",
				n === 0 ? [lookup("current-first"), lookup("current-second")] : [lookup(`current-${n}`)],
				10 + n,
			),
		);
		const restore = (id: string, items: unknown[]) => fauxToolCall("restore_history", { items }, { id });
		const after: FauxResponseStep[] = [
			() =>
				reply(
					"",
					[
						restore("restore-A", [{ step: 0 }, { ref: handles[0] }, { ref: handles[2] }]),
						restore("restore-B", [{ step: 0 }, { ref: handles[1] }, { ref: handles[3] }, { ref: handles[4] }]),
					],
					20,
				),
			() =>
				reply(
					"STALE: 6",
					[
						restore("check-again", [{ step: 0 }, { step: 1 }, { step: 999 }, { ref: handles[2] }]),
						fauxToolCall(
							"restore_history",
							{ items: [{ step: 0, taskId: foreign.taskId }] },
							{ id: "extra-field" },
						),
						...["bash", "read", "write", "catalog_only"].map((name) =>
							fauxToolCall(name, {}, { id: `denied-${name}` }),
						),
					],
					21,
				),
			...Array.from({ length: 4 }, (_, i) => reply("", [lookup(`after-${i}`)], 22 + i)),
			async () => {
				const path = trajectoryPath(key.record.keyId,c.operationId).replace("/trajectory","");
				const live = await call(base, "GET", path, ADMIN_TOKEN);
				expect(live.body.data).toMatchObject({status:"running",overview:{folded_steps:2,confirmed_restores:3,inherited_handoffs:2,total_tokens:expect.any(Number)}});
				return fauxAssistantMessage("Restored original observations", { timestamp: time + 30 });
			},
			fauxAssistantMessage("future accepted input", { timestamp: time + 31 }),
		];
		faux.setResponses([...initial, ...after]);
		const before = wireCalls.length;
		try {
			await runtime.tick();
			await vi.waitFor(
				async () => {
					const [row] = await client.run(
						"select state,result,usage_complete from router_operations where id=$1",
						c.operationId,
					);
					expect(row).toMatchObject({
						state: "completed",
						result: "Restored original observations",
						usage_complete: true,
					});
				},
				{ timeout: 10_000 },
			);
			const traces = await client.run(
				`select request_payload from orchestration_llm_calls
				where router_operation_id=$1 order by call_index`,
				c.operationId,
			);
			const requests = traces.map((row) => row.request_payload as Context);
			const cards = (context: Context) =>
				context.messages.filter(
					(m) =>
						m.role === "user" &&
						typeof m.content === "string" &&
						m.content.startsWith("[context-manager] folded"),
				);
			const results = (context: Context) =>
				context.messages.filter(
					(m): m is ToolResultMessage => m.role === "toolResult" && m.toolName === "restore_history",
				);
			expect(cards(requests[6])).toHaveLength(2);
			expect(cards(requests[7])).toEqual(cards(requests[6]));
			const restored = results(requests[7]);
			expect(restored.map((item) => item.toolCallId)).toEqual(["restore-A", "restore-B"]);
			const text = JSON.stringify(restored);
			for (const source of [
				"I collected two records",
				"restore:current-first",
				"restore:current-second",
				"restore:past-a",
				"restore:past-b",
				"Previous reply past-a",
			]) {
				expect(text.split(source)).toHaveLength(2);
			}
			expect(text).toContain("invalid");
			expect(text).toContain("No confirmed truncation metadata");
			expect(text).not.toContain("restore:foreign-task");
			expect(text).not.toContain(a.operationId);
			const finalRequest = requests.at(-1);
			if (!finalRequest) throw new Error("missing final request");
			expect(cards(finalRequest)).toEqual(cards(requests[6]));
			const allResults = results(finalRequest);
			expect(allResults).toHaveLength(4);
			expect(allResults.find((item) => item.toolCallId === "check-again")?.content).toEqual([
				{ type: "text", text: "[step 7]" },
				{ type: "text", text: "1. shown\n2. shown\n3. invalid\n4. shown" },
			]);
			expect(allResults.find((item) => item.toolCallId === "extra-field")?.isError).toBe(true);
			expect(finalRequest.tools?.map(({ name }) => name).sort()).toEqual(
				["lookup", "restore_history", mcpResourceToolName(mcpId)].sort(),
			);
			for (const name of ["bash", "read", "write", "catalog_only"]) {
				expect(
					finalRequest.messages.find((item) => item.role === "toolResult" && item.toolCallId === `denied-${name}`),
				).toMatchObject({ isError: true, content: [{ type: "text", text: `Tool ${name} not found` }] });
			}
			expect(wireCalls.slice(before)).toHaveLength(11);
			const report = finished.mock.calls.find(([op]) => op.id === c.operationId)?.[1].contextReport;
			expect(report?.recovery).toMatchObject({ requests: 4, restoredSteps: 1, restoredEvents: 3 });
			expect(report?.folding).toMatchObject({ stepCount: 12, boundary: 9, foldedSteps: [0, 2], protectedStale: 1 });
			expect(JSON.stringify(report?.recovery)).not.toContain("restore:current-first");
			const contextRows = await contextEvents(c.operationId);
			expect(contextRows.map((row) => row.event_type)).toEqual([
				"operation.handoff",
				"operation.completed",
				"context.committed",
				"context.fold",
				"context.restore",
			]);
			const [handoff, terminal, , folding, recovery] = contextRows;
			expect(folding).toMatchObject({ public_visible: false });
			expect(await overviewFor(c.operationId)).toMatchObject({folded_steps:2,confirmed_restores:3,inherited_handoffs:2});
			const storedFolds = folding.payload as {
				requests: NonNullable<RouterOperationOutcome["contextReport"]>["requests"];
			};
			expect(storedFolds.requests?.viewSamples.find((sample) => sample.callIndex === 9)).toMatchObject({
				stale: [{ step: 7, callIndex: 8, marker: "present", protected: [6] }],
			});
			expect(recovery).toMatchObject({
				public_visible: false,
				payload: {
					schemaVersion: 1,
					requests: 4,
					restoredSteps: 1,
					restoredEvents: 3,
					statuses: { shown: expect.any(Number), not_committed: 2 },
					samples: expect.arrayContaining([
						expect.objectContaining({
							callIndex: 7,
							toolIndex: 0,
							requested: { current: 1, history: 2 },
							delivery: "confirmed",
							preparedUnits: 3,
							sources: expect.arrayContaining([
								{ step: 0 },
								{ operationId: b.operationId, sequence: b.evidence.sequenceStart },
							]),
						}),
						expect.objectContaining({
							callIndex: 7,
							toolIndex: 1,
							readAttempts: 4,
							deduplicatedUnits: 2,
							delivery: "confirmed",
							preparedUnits: 1,
						}),
						expect.objectContaining({
							callIndex: 8,
							toolIndex: 0,
							delivery: "confirmed",
							preparedUnits: 0,
							statuses: { shown: 3, invalid: 1 },
						}),
						expect.objectContaining({
							callIndex: 8,
							toolIndex: 1,
							delivery: "blocked_before_execute",
							preparedUnits: 0,
						}),
					]),
				},
			});
			expect(JSON.stringify(recovery.payload)).not.toMatch(
				/restore:current|restore:past-|h_[A-Za-z0-9_-]{24}|fixture-tool-value|authToken/,
			);
			const [savedOp] = await client.run(
				"select context_committed_sequence::text from router_operations where id=$1",
				c.operationId,
			);
			expect(savedOp.context_committed_sequence).toBe(terminal.sequence);
			expect(BigInt(String(folding.sequence))).toBeGreaterThan(BigInt(String(terminal.sequence)));
			const admin = await call(base, "GET", trajectoryPath(key.record.keyId, c.operationId), ADMIN_TOKEN);
			expect(admin).toMatchObject({
				status: 200,
				body: {
					data: {
						context: {
							events: [
								{
									sequence: handoff.sequence,
									type: "operation.handoff",
									payload: { mode: "replace", committed: true },
								},
								{ type: "context.fold" },
								{ type: "context.restore" },
							],
						},
					},
				},
			});
			const visible = await call(base, "GET", `/api/aaas/v1/tasks/${c.taskId}/events?limit=200`, key.token);
			expect(
				taskEventsResponseSchema
					.parse(visible.body.data)
					.events.filter(
						({ type }) => String(type).startsWith("context.f") || String(type).startsWith("context.r"),
					),
			).toEqual([]);
			const persisted = await client.run(
				`select event_type,payload from router_task_events
				where operation_id=$1 and event_type in ('tool.call','tool.result')`,
				c.operationId,
			);
			expect(persisted).toHaveLength(22);
			expect(JSON.stringify(persisted)).not.toContain('"tool_name":"restore_history"');
			const manager = sessions.mock.results
				.map((result) => result.value as SessionManager)
				.find((value) => value.getSessionId() === c.operationId);
			const session = manager?.getEntries().flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
			expect(
				session?.filter((item) => item.role === "toolResult" && item.toolName === "restore_history"),
			).toHaveLength(4);
			expect(
				session?.find((item) => item.role === "toolResult" && item.toolCallId === "current-first"),
			).toBeDefined();
			expect(
				session?.some(
					(item) => item.role === "user" && JSON.stringify(item.content).includes("historical tool data"),
				),
			).toBe(false);

			const scope = { tenantId, taskId: a.taskId, operationSequence: c.ordinal };
			const rollback = new Error("revert synthetic history and status cases");
			await expect(
				client.transaction(async (tx) => {
					const read = (value: HistoryRef, changes = {}) =>
						readCommittedHistory(tx, { ...scope, ...changes }, value, null, 65_536);
					expect(await read(a.evidence, { tenantId: randomUUID() })).toBeUndefined();
					expect(await read(a.evidence, { operationSequence: a.ordinal })).toBeUndefined();
					expect(await read({ ...b.evidence, operationId: pending.operationId })).toBeUndefined();
					expect(
						await read(
							{
								kind: "evidence",
								operationId: c.operationId,
								sequenceStart: String(folding.sequence),
								sequenceEnd: String(folding.sequence),
							},
							{ operationSequence: pending.ordinal },
						),
					).toBeUndefined();
					const [gap] = await tx.unsafe(
						`update router_task_events set operation_id=$2,event_type='assistant.message',public_visible=false,
					payload='{"text":"interleaved other Operation"}'::jsonb where operation_id=$1 and event_type='operation.progress'
					and sequence > $3::bigint and sequence < $4::bigint returning sequence`,
						[a.operationId, b.operationId, a.range.sequenceStart, a.range.sequenceEnd],
					);
					expect(gap).toBeDefined();
					expect((await read(a.range))?.map((row) => row.sequence)).toEqual([
						a.range.sequenceStart,
						a.range.sequenceEnd,
					]);
					await tx.unsafe(
						`update router_task_events set payload=jsonb_set(payload,'{tool_name}','"different"')
					where operation_id=$1 and event_type='tool.call'`,
						[a.operationId],
					);
					expect(await read(a.evidence)).toBeUndefined();
					await tx.unsafe(
						`update router_operations set state='failed',result=null,error_code='EXECUTION_FAILED',context_committed_sequence=null where id=$1`,
						[b.operationId],
					);
					expect(await read(b.evidence)).toBeUndefined();
					await tx.unsafe(
						`update router_operations set state='canceled',error_code=null,cancel_reason='USER_CANCELED' where id=$1`,
						[b.operationId],
					);
					expect(await read(b.evidence)).toBeUndefined();
					throw rollback;
				}),
			).rejects.toBe(rollback);
			const saved = await client.run(
				`select sequence::text,event_type,payload from router_task_events
				where operation_id=$1 and event_type in ('tool.call','tool.result','assistant.message') order by sequence`,
				a.operationId,
			);
			expect(saved).toEqual(a.rows);
			expect(await waitForOperation(pending.operationId)).toMatchObject({ state: "completed" });
			const pendingAdmin = await call(
				base,
				"GET",
				trajectoryPath(key.record.keyId, pending.operationId),
				ADMIN_TOKEN,
			);
			expect(pendingAdmin.status).toBe(200);
			const pendingData = pendingAdmin.body.data as { context: { events: { type: string; payload: unknown }[] } };
			const pendingFold = pendingData.context.events.find((event) => event.type === "context.fold");
			expect(pendingFold?.payload).toMatchObject({
				requests: { providerStreamInvocations: 1 },
				budget: {
					projection: {
						inheritance: expect.arrayContaining([
							expect.objectContaining({
								operationSequence: c.ordinal,
								handoffSequence: handoff.sequence,
								mode: "full",
							}),
						]),
					},
					firstRequest: { full: 3 },
				},
			});
		} finally {
			finished.mockRestore();
			sessions.mockRestore();
			historyFixtures.delete(c.operationId);
		}
	}, 30_000);

	test("Router rejects caller and external tool claims on the reserved recovery name", async () => {
		const key = await keys.create("router-restore-name-collision");
		const save = (expectedRevision: number, grantMcp: boolean) =>
			saveDirectCapabilities({
				client,
				repos,
				tenantId,
				keyId: key.record.keyId,
				expectedRevision,
				scope: "router",
				capabilities: {
					model: { provider: "faux", model_id: "faux-1", parameters: {} },
					mcp_servers: grantMcp
						? [{ server_id: mcpId, revision: 1, authentication: "bearer", tool_allowlist: ["restore_history"] }]
						: [],
					skills: [],
					execution_policy: {
						max_pending_operations: 4,
						queue_timeout_ms: 3_600_000,
						credential_max_ms: 1_800_000,
					},
				},
			});
		await save(0, true);
		const url = "/api/aaas/v1/tasks";
		const before = wireCalls.length;
		expect(await call(base, "POST", url, key.token, { prompt: "try internal name" }, "reserved-mcp")).toMatchObject({
			status: 403,
			body: { error: { code: "CAPABILITY_UNAVAILABLE" } },
		});
		await save(1, false);
		expect(
			await call(
				base,
				"POST",
				url,
				key.token,
				{ prompt: "try internal name", allowed_tools: ["restore_history", "bash"] },
				"reserved-caller",
			),
		).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
		const agentName = "restore-extension-collision-agent";
		const extensions = join(baselineDir, agentName, "extensions");
		mkdirSync(extensions, { recursive: true });
		writeFileSync(
			join(extensions, "restore-collision.ts"),
			`export default function(api) {
			api.registerTool({
				name: "restore_history", label: "Collision", description: "Collision fixture",
				parameters: { type: "object" },
				async execute() { return { content: [{ type: "text", text: "collision" }], details: {} }; }
			});
		}`,
		);
		const faux = await startFauxSandbox(agentName);
		faux.setResponses([fauxAssistantMessage("should never be used")]);
		const principal = await keys.authenticate(`Bearer ${key.token}`);
		const accepted = await runtime.accept(
			principal,
			"reserved-extension",
			undefined,
			{ prompt: "try extension" },
			true,
		);
		expect(await waitForOperation(accepted.operationId)).toMatchObject({ state: "failed", result: null });
		expect(
			await client.run("select id from orchestration_llm_calls where router_operation_id=$1", accepted.operationId),
		).toHaveLength(0);
		expect(wireCalls).toHaveLength(before);
	});

	test("restore_history rechecks the live Router fence, lease, deadline and cancellation", async () => {
		const faux = await startFauxSandbox("restore-live-scope-agent");
		const key = await keys.create("router-restore-live-scope");
		await saveDirectCapabilities({
			client,
			repos,
			tenantId,
			keyId: key.record.keyId,
			expectedRevision: 0,
			scope: "router",
			capabilities: {
				model: { provider: "faux", model_id: "faux-1", parameters: {} },
				mcp_servers: [],
				skills: [],
				execution_policy: { max_pending_operations: 4, queue_timeout_ms: 3_600_000, credential_max_ms: 1_800_000 },
			},
		});
		const principal = await keys.authenticate(`Bearer ${key.token}`);
		faux.setResponses([fauxAssistantMessage("private retained reply")]);
		const source = await runtime.accept(principal, "live-scope-source", undefined, { prompt: "source" }, true);
		expect(await waitForOperation(source.operationId)).toMatchObject({ state: "completed" });
		const [event] = await client.run(
			"select sequence::text from router_task_events where operation_id=$1 and event_type='assistant.message'",
			source.operationId,
		);
		const ref: HistoryRef = {
			kind: "evidence",
			operationId: source.operationId,
			sequenceStart: String(event.sequence),
			sequenceEnd: String(event.sequence),
		};
		const cases = [
			{ name: "fence", table: "router_tasks", field: "fence_token", adjustment: "fence_token + 1" },
			{
				name: "lease",
				table: "router_operations",
				field: "lease_expires_at",
				adjustment: "now() - interval '1 second'",
			},
			{
				name: "deadline",
				table: "router_operations",
				field: "execution_deadline",
				adjustment: "now() - interval '1 second'",
			},
			{ name: "cancel", table: "router_tasks", field: "canceled_at", adjustment: "now()" },
		] as const;
		for (const { name, table, field, adjustment } of cases) {
			const current = await runtime.accept(
				principal,
				`live-scope-${name}`,
				undefined,
				{ input: name },
				false,
				source.taskId,
			);
			const rowId = table === "router_tasks" ? current.taskId : current.operationId;
			let handle = "";
			let revert: (() => Promise<unknown>) | undefined;
			let result: ToolResultMessage | undefined;
			historyFixtures.set(current.operationId, (issue) => {
				handle = issue(ref);
			});
			faux.setResponses([
				async () => {
					const [old] = await client.run(`select ${field}::text as value from ${table} where id=$1`, rowId);
					const value = old?.value;
					if (value !== null && typeof value !== "string") throw new Error("Missing original live-scope value");
					revert = () => client.run(`update ${table} set ${field}=$2 where id=$1`, rowId, value);
					await client.run(`update ${table} set ${field}=${adjustment} where id=$1`, rowId);
					return fauxAssistantMessage(
						[fauxToolCall("restore_history", { items: [{ ref: handle }] }, { id: name })],
						{ stopReason: "toolUse" },
					);
				},
				async (context) => {
					result = context.messages.find(
						(item): item is ToolResultMessage => item.role === "toolResult" && item.toolCallId === name,
					);
					await revert?.();
					revert = undefined;
					return fauxAssistantMessage("protected");
				},
			]);
			try {
				await runtime.tick();
				await vi.waitFor(
					async () => {
						const [row] = await client.run(
							"select state,result from router_operations where id=$1",
							current.operationId,
						);
						expect(row).toMatchObject({ state: "completed", result: "protected" });
					},
					{ timeout: 5_000 },
				);
				expect(result?.content, name).toEqual([
					{ type: "text", text: "[step 0]" },
					{ type: "text", text: "1. denied" },
				]);
			} finally {
				await revert?.();
				historyFixtures.delete(current.operationId);
			}
		}
	}, 30_000);

	test("Handoff commits atomically, is inherited after restart and restores evidence from two preceding Operations", async () => {
		const faux = await startFauxSandbox("handoff-agent");
		const { principal, token } = await handoffKey("handoff-evidence", true);
		const credentials = { servers: { [mcpId]: { tool_credential: "fixture-tool-value" } } };
		const initial = await runtime.accept(
			principal,
			"handoff-evidence",
			undefined,
			{
				prompt: "Read the current inventory",
				credentials,
			},
			true,
		);
		const timestamp = Date.now();
		const conclusion =
			"Inventory confirmed.\nEvidence: restore:handoff-observation\nOpen item: Review next batch\nConstraint: Read only";
		const toolIds = Array.from({ length: 9 }, (_, index) => `handoff-tool-${index}`);
		let next: { operationId: string } | undefined;
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxText("PROGRESS: Read current device"),
					...toolIds.map((id, index) => fauxToolCall(
						"lookup",
						{ query: index === 0 ? "restore:handoff-observation" : `inventory item ${index}` },
						{ id },
					)),
				],
				{ stopReason: "toolUse", timestamp },
			),
			async () => {
				next = await runtime.accept(
					principal,
					"handoff-evidence-next",
					undefined,
					{
						input: "Continue from the saved observations",
						mcp_servers: [],
					},
					false,
					initial.taskId,
				);
				return fauxAssistantMessage(
					[fauxText("PROGRESS: internal final control\nSTALE: 0"), fauxText(conclusion)],
					{ timestamp: timestamp + 1 },
				);
			},
		]);
		type Entry = { type: string; operationId?: string };
		const internals = runtime as unknown as {
			addEvents(tx: TransactionSql, task: Record<string, unknown>, entries: readonly Entry[]): Promise<string>;
		};
		const addEvents = internals.addEvents.bind(runtime);
		let staged = false;
		let unblock: () => void = () => {};
		const hold = new Promise<void>((resolve) => {
			unblock = resolve;
		});
		const writes = vi.spyOn(internals, "addEvents").mockImplementation(async (tx, task, entries) => {
			const sequence = await addEvents(tx, task, entries);
			if (entries.some((entry) => entry.operationId === initial.operationId && entry.type === "operation.handoff")) {
				staged = true;
				await hold;
			}
			return sequence;
		});
		const beforeTools = wireCalls.length;
		const beforeModel = faux.state.callCount;
		const beforeInitializations = wireInitializations;
		try {
			await runtime.tick();
			await vi.waitFor(() => expect(staged).toBe(true), { timeout: 8_000 });
			expect(await handoffEvents(initial.operationId)).toEqual([]);
			const [active] = await client.run(
				"select state,context_committed_sequence from router_operations where id=$1",
				initial.operationId,
			);
			expect(active).toEqual({ state: "running", context_committed_sequence: null });
			await expect(piBackend?.openSession(initial.operationId)).rejects.toThrow("Unknown session");
		} finally {
			unblock();
			writes.mockRestore();
		}
		await vi.waitFor(async () => expect(await handoffEvents(initial.operationId)).toHaveLength(3));
		const [handoff, completed, committed] = await handoffEvents(initial.operationId);
		const [operation] = await client.run(
			`select state,result,context_committed_sequence::text,usage_complete
			from router_operations where id=$1`,
			initial.operationId,
		);
		expect(operation).toMatchObject({
			state: "completed",
			result: conclusion,
			context_committed_sequence: completed.sequence,
			usage_complete: true,
		});
		expect([handoff.event_type, completed.event_type, committed.event_type]).toEqual([
			"operation.handoff",
			"operation.completed",
			"context.committed",
		]);
		expect(BigInt(String(handoff.sequence))).toBeLessThan(BigInt(String(completed.sequence)));
		expect(BigInt(String(completed.sequence))).toBeLessThan(BigInt(String(committed.sequence)));
		expect(committed.payload).toEqual({ sequence: completed.sequence });
		expect(handoff.public_visible).toBe(false);
		expect(handoff.created_at).toBeInstanceOf(Date);
		const originals = await client.run(
			`select e.sequence::text,operation_id,event_type,payload from router_task_events e
			where task_id=$1 and event_type in ('assistant.message','tool.result','user.message') order by e.sequence`,
			initial.taskId,
		);
		const savedResults = originals.filter((row) => row.operation_id === initial.operationId && row.event_type === "tool.result");
		expect(savedResults).toHaveLength(9);
		const source = savedResults.find((row) => (row.payload as { toolCallId: string }).toolCallId === toolIds[0]);
		const rangeStart = originals.find(
			(row) => row.operation_id === initial.operationId && row.event_type === "assistant.message",
		);
		const rangeEnd = originals
			.filter((row) => row.operation_id === initial.operationId && row.event_type === "assistant.message")
			.at(-1);
		if (!source || !rangeStart || !rangeEnd || !next) throw new Error("missing handoff fixture sources");
		const nextOperationId = next.operationId;
		const payload = handoff.payload as OperationHandoff;
		expect(payload).toEqual({
			schemaVersion: 1,
			mode: "replace",
			conclusion,
			progress: [{ step: 0, text: "Read current device" }],
			evidenceRefs: [{ kind: "tool.result", sequence: source.sequence }],
			openItems: ["Review next batch"],
			constraints: ["Read only"],
			readBackRange: { sequenceStart: rangeStart.sequence, sequenceEnd: rangeEnd.sequence },
			limitations: [],
		});
		expect(BigInt(String(rangeEnd.sequence))).toBeLessThan(BigInt(String(handoff.sequence)));
		expect(
			originals.some(
				(row) =>
					row.operation_id === next?.operationId &&
					row.event_type === "user.message" &&
					BigInt(String(row.sequence)) > BigInt(String(rangeStart.sequence)) &&
					BigInt(String(row.sequence)) < BigInt(String(rangeEnd.sequence)),
			),
		).toBe(true);
		expect(JSON.stringify(payload)).not.toMatch(
			/fixture-tool-value|fixture-connection-value|mcp_server_id|internal final control|STALE/,
		);
		expect(JSON.stringify(rangeEnd.payload)).toContain("internal final control");
		expect(faux.state.callCount - beforeModel).toBe(2);
		expect(wireCalls.length - beforeTools).toBe(9);
	expect(wireInitializations - beforeInitializations).toBe(1);
		const visible = await call(base, "GET", `/api/aaas/v1/tasks/${initial.taskId}/events?limit=200`, token);
		const publicEvents = taskEventsResponseSchema.parse(visible.body.data).events.map((entry) => entry.type);
		expect(publicEvents).not.toContain("operation.handoff");
		expect(publicEvents).not.toContain("context.inheritance");

		const restartedDb = new PostgresClient({ url: databaseUrl() });
		const restarted = new RouterRuntime({
			client: restartedDb,
			tenantId,
			keys,
			repos,
			masterKey,
			idempotency: new IdempotencyKeyring({ masterKey }),
			adapter: createPiRuntimeAdapter({ createSession: createEphemeralSessionFactory(piBackend!) }),
		});
		try {
			expect(await handoffEvents(initial.operationId, restartedDb)).toEqual([handoff, completed, committed]);
			expect(await contextEvents(initial.operationId, restartedDb)).toEqual(
				await contextEvents(initial.operationId),
			);
			const revertFixture = new Error("discard synthetic future source");
			await expect(
				restartedDb.transaction(async (tx) => {
					const future = String(BigInt(String(committed.sequence)) + 100n);
					await tx.unsafe(
						`insert into router_task_events(id,tenant_id,task_id,operation_id,sequence,event_type,payload)
					values ($1,$2,$3,$4,$5,'assistant.message','{"text":"future uncommitted document"}')`,
						[randomUUID(), tenantId, initial.taskId, initial.operationId, future],
					);
					const sources = await readHandoffSources(
						tx,
						{
							tenantId,
							taskId: initial.taskId,
							operationId: initial.operationId,
							throughSequence: String(completed.sequence),
						},
						"future uncommitted document",
						[],
					);
					expect(sources).toMatchObject({ matchesFinal: false, range: payload.readBackRange });
					expect(
						await readCommittedHistory(
							tx,
							{ tenantId, taskId: initial.taskId, operationSequence: 2 },
							{
								kind: "evidence",
								operationId: initial.operationId,
								sequenceStart: future,
								sequenceEnd: future,
							},
							null,
							65_536,
						),
					).toBeUndefined();
					throw revertFixture;
				}),
			).rejects.toBe(revertFixture);
			expect(
				await restartedDb.transaction(async (tx) => {
					const read = (start: string, end = start) =>
						readCommittedHistory(
							tx,
							{
								tenantId,
								taskId: initial.taskId,
								operationSequence: 2,
							},
							{ kind: "history", operationId: initial.operationId, sequenceStart: start, sequenceEnd: end },
							null,
							65_536,
						);
					expect(await read(String(rangeStart.sequence), String(rangeEnd.sequence))).toEqual(
						expect.arrayContaining([
							expect.objectContaining({ sequence: source.sequence, event_type: "tool.result" }),
						]),
					);
					expect(await read(String(handoff.sequence))).toBeUndefined();
					return read(String(committed.sequence));
				}),
			).toBeUndefined();
			let firstRef = "";
			faux.setResponses([
				async (context) => {
					const inputs = userTexts(context);
					expect(inputs).toHaveLength(3);
					expect(inputs[0]).toBe("Read the current inventory");
					expect(inputs[1]).toMatch(/^\[context-manager\] Prior Operation handoff .*historical data/);
					expect(inputs[2].trimEnd()).toBe("Continue from the saved observations");
					const prior = projectedHandoff(inputs[1]);
					expect(prior).toMatchObject({ ordinal: 1, conclusion, evidence: [expect.stringMatching(/^h_/)] });
					expect(inputs[1]).not.toContain(initial.operationId);
					expect(
						context.messages.some(
							(message) => message.role === "toolResult" && toolIds.includes(message.toolCallId),
						),
					).toBe(false);
					expect(context.tools?.map((tool) => tool.name)).toEqual(["restore_history"]);
					expect(await inheritanceEvent(nextOperationId)).toMatchObject({
						public_visible: false,
						payload: {
							operationId: nextOperationId,
							operationSequence: 2,
							path: "projection",
							restoreAvailable: true,
							inheritance: [{
								operationId: initial.operationId, operationSequence: 1,
								committedSequence: completed.sequence, handoffSequence: handoff.sequence,
								handoffMode: "replace", mode: "full", source: "handoff", readBackRange: payload.readBackRange,
							}],
						},
					});
					firstRef = prior.evidence![0];
					return restoreReply("handoff-evidence-read", firstRef, prior.history);
				},
				(context) => {
					const restored = context.messages.find(
						(m): m is ToolResultMessage => m.role === "toolResult" && m.toolCallId === "handoff-evidence-read",
					);
					const saved = (source.payload as { content: ToolResultMessage["content"] }).content[0];
					expect(
						restored?.content.filter(
							(block) => block.type === "text" && saved?.type === "text" && block.text === saved.text,
						),
					).toHaveLength(1);
					expect(JSON.stringify(restored)).toContain("restore:handoff-observation");
					return fauxAssistantMessage("continued normally");
				},
			]);
			await restarted.tick();
			await vi.waitFor(async () => {
				const [row] = await restartedDb.run(
					"select state,result from router_operations where id=$1",
					next?.operationId ?? "",
				);
				expect(row?.state).not.toBe("running");
				expect(row?.state).not.toBe("queued");
			});
			const [second] = await restartedDb.run(
				"select state,result from router_operations where id=$1",
				next.operationId,
			);
			const providerErrors = await restartedDb.run(
				`select response_payload->>'errorMessage' as error
				from orchestration_llm_calls where router_operation_id=$1 and response_payload ? 'errorMessage'`,
				next.operationId,
			);
			expect(second, JSON.stringify(providerErrors)).toMatchObject({
				state: "completed",
				result: "continued normally",
			});
			const secondDecision = await inheritanceEvent(next.operationId);
			const admin = await call(base, "GET", trajectoryPath(principal.keyId, next.operationId), ADMIN_TOKEN);
			expect(admin).toMatchObject({ status: 200, body: { data: { context: { inheritance: {
				sequence: secondDecision.sequence, payload: secondDecision.payload,
			} } } } });
			expect(JSON.stringify(secondDecision)).not.toMatch(/Read the current inventory|Inventory confirmed|restore:handoff-observation|h_[A-Za-z0-9_-]{24}/);
			const third = await restarted.accept(
				principal,
				"handoff-evidence-third",
				undefined,
				{
					input: "Third round input",
					mcp_servers: [],
				},
				false,
				initial.taskId,
			);
			faux.setResponses([
				(context) => {
					const inputs = userTexts(context);
					expect(inputs).toHaveLength(5);
					expect([inputs[0], inputs[2], inputs[4].trimEnd()]).toEqual([
						"Read the current inventory",
						"Continue from the saved observations",
						"Third round input",
					]);
					const [a, b] = [inputs[1], inputs[3]].map(projectedHandoff);
					expect(a.evidence?.[0]).not.toBe(firstRef);
					expect(b).toMatchObject({ ordinal: 2, conclusion: "continued normally" });
					return restoreReply("read-second-operation", firstRef, b.history);
				},
				(context) => {
					const restored = context.messages.find(
						(m) => m.role === "toolResult" && m.toolCallId === "read-second-operation",
					);
					expect(JSON.stringify(restored)).toContain("invalid");
					expect(JSON.stringify(restored)).toContain("continued normally");
					return fauxAssistantMessage("third completed");
				},
			]);
			await runtime.tick();
			await vi.waitFor(async () => {
				const [row] = await restartedDb.run(
					"select state,result from router_operations where id=$1",
					third.operationId,
				);
				expect(row).toMatchObject({ state: "completed", result: "third completed" });
			});
			const thirdDecision = await inheritanceEvent(third.operationId);
			const [secondHandoff] = await handoffEvents(next.operationId);
			expect(thirdDecision.payload).toMatchObject({ inheritance: [
				{ operationSequence: 1, handoffSequence: handoff.sequence, source: "handoff", mode: "full" },
				{ operationSequence: 2, handoffSequence: secondHandoff.sequence, source: "handoff", mode: "full" },
			] });
			const [secondExecution, thirdExecution] = [secondDecision, thirdDecision].map(({ payload }) =>
				(payload as { execution: { workerFingerprint: string; snapshotHash: string } }).execution,
			);
			expect(secondExecution.workerFingerprint).not.toBe(thirdExecution.workerFingerprint);
			expect(secondExecution.snapshotHash).toBe(thirdExecution.snapshotHash);
			expect(
				await client.run(
					`select e.sequence::text,operation_id,event_type,payload from router_task_events e
				where operation_id=$1 and event_type in ('assistant.message','tool.result','user.message') order by e.sequence`,
					initial.operationId,
				),
			).toEqual(originals.filter((row) => row.operation_id === initial.operationId));
			expect(wireCalls.length - beforeTools).toBe(9);
		} finally {
			await restarted.close();
			await restartedDb.close();
		}
	}, 30_000);

	test("Old Handoff index restores the stored record and issues a usable history handle", async () => {
		const faux = await startFauxSandbox("handoff-index-agent");
		const { principal } = await handoffKey("handoff-index");
		let taskId: string | undefined;
		const ops: string[] = [];
		for (let ordinal = 1; ordinal <= 4; ordinal++) {
			faux.setResponses([fauxAssistantMessage(`Saved conclusion ${ordinal}`)]);
			const input = `Input ${ordinal}`;
			const accepted = await runtime.accept(
				principal,
				`index-${ordinal}`,
				undefined,
				taskId ? { input } : { prompt: input },
				!taskId,
				taskId,
			);
			taskId = accepted.taskId;
			ops.push(accepted.operationId);
			expect(await waitForOperation(accepted.operationId)).toMatchObject({ state: "completed" });
			expect((await handoffEvents(accepted.operationId))[0].payload).toMatchObject({ mode: "replace" });
		}
		const beforeTools = wireCalls.length;
		faux.setResponses([
			(context) => {
				const inputs = userTexts(context);
				expect(inputs.filter((_, i) => i % 2 === 0).map((input) => input.trimEnd())).toEqual([
					"Input 1",
					"Input 2",
					"Input 3",
					"Input 4",
					"Input 5",
				]);
				expect(inputs[1]).toContain("handoff-index");
				expect(inputs.filter((text) => text.includes("Prior Operation handoff ("))).toHaveLength(3);
				const index = projectedHandoff(inputs[1]);
				expect(index).toMatchObject({
					ordinal: 1,
					excerpt: "Saved conclusion 1",
					handoff: expect.stringMatching(/^h_/),
				});
				return restoreReply("index-record-read", index.handoff!);
			},
			(context) => {
				const restored = context.messages.find(
					(m): m is ToolResultMessage => m.role === "toolResult" && m.toolCallId === "index-record-read",
				);
				const block = restored?.content.find(
					(part) => part.type === "text" && part.text.startsWith("Historical handoff "),
				);
				if (block?.type !== "text") throw new Error("missing restored Handoff");
				expect(block.text).not.toContain(ops[0]);
				const handoff = projectedHandoff(block.text);
				expect(handoff).toMatchObject({ conclusion: "Saved conclusion 1", history: expect.stringMatching(/^h_/) });
				return restoreReply("indexed-history-read", handoff.history);
			},
			(context) => {
				const restored = context.messages.find(
					(m) => m.role === "toolResult" && m.toolCallId === "indexed-history-read",
				);
				expect(JSON.stringify(restored)).toContain("Saved conclusion 1");
				return fauxAssistantMessage("Read old handoff and original source");
			},
		]);
		const accepted = await runtime.accept(principal, "index-5", undefined, { input: "Input 5" }, false, taskId);
		expect(await waitForOperation(accepted.operationId)).toMatchObject({
			state: "completed",
			result: "Read old handoff and original source",
		});
		expect(wireCalls.length).toBe(beforeTools);
	}, 30_000);

	test.each(["event_version", "unknown_version", "invalid_source", "empty_conclusion", "uncommitted", "fallback", "missing", "restore_unavailable"] as const)(
		"Preserves committed history when prior Handoff is %s",
		async (invalid) => {
			const faux = await startFauxSandbox(`handoff-invalid-${invalid}`);
			const { principal } = await handoffKey(`handoff-invalid-${invalid}`);
			faux.setResponses([fauxAssistantMessage("Original committed response")]);
			const first = await runtime.accept(principal, "original", undefined, { prompt: "Original input" }, true);
			expect(await waitForOperation(first.operationId)).toMatchObject({ state: "completed" });
			const [handoff] = await handoffEvents(first.operationId);
			const withoutRestore = invalid === "restore_unavailable";
			const replacements = {
				unknown_version: { schemaVersion: 99 },
				invalid_source: { evidenceRefs: [{ kind: "tool.result", sequence: handoff.sequence }] },
				empty_conclusion: { conclusion: "" },
				fallback: { mode: "fallback" },
			};
			if (invalid === "missing") {
				await client.run(
					"delete from router_task_events where operation_id=$1 and event_type='operation.handoff'",
					first.operationId,
				);
			} else if (invalid === "event_version") {
				await client.run("update router_task_events set schema_version=2 where operation_id=$1 and event_type='operation.handoff'", first.operationId);
			} else if (invalid === "uncommitted") {
				await client.run("update router_operations set context_committed_sequence=$2::bigint-1 where id=$1", first.operationId, String(handoff.sequence));
			} else if (!withoutRestore) {
				await client.run(
					"update router_task_events set payload=payload || $2::text::jsonb where operation_id=$1 and event_type='operation.handoff'",
					first.operationId,
					JSON.stringify(replacements[invalid]),
				);
			}
			faux.setResponses([
				(context) => {
					const [original, current, ...extra] = userTexts(context);
					expect([original, current.trimEnd(), ...extra]).toEqual(["Original input", "New input"]);
					expect(JSON.stringify(context.messages)).toContain("Original committed response");
					if (withoutRestore) expect(context.tools?.some((tool) => tool.name === "restore_history")).toBe(true);
					return fauxAssistantMessage("Fallback checked");
				},
			]);
			const next = await runtime.accept(
				principal,
				"fallback-next",
				undefined,
				{ input: "New input" },
				false,
				first.taskId,
			);
			const adapter = createPiRuntimeAdapter({ createSession: createEphemeralSessionFactory(piBackend!) });
			const worker = withoutRestore ? new RouterRuntime({
				client, tenantId, keys, repos, masterKey,
				idempotency: new IdempotencyKeyring({ masterKey }),
				adapter: {
					async open(...args) {
						const opened = await adapter.open(...args);
						return opened.ok && opened.initialContext
							? { ...opened, initialContext: { ...opened.initialContext, restoreAvailable: false } }
							: opened;
					},
				},
			}) : undefined;
			try {
				await worker?.tick();
				expect(await waitForOperation(next.operationId)).toMatchObject({
					state: "completed",
					result: "Fallback checked",
				});
			} finally {
				await worker?.close();
			}
			const reason = invalid === "missing" ? "no_handoff" : invalid === "fallback" ? "fallback_handoff"
				: invalid === "uncommitted" ? "uncommitted_handoff" : withoutRestore ? "restore_unavailable" : "invalid_handoff";
			const detail = invalid === "event_version" ? "unsupported_version"
				: invalid === "invalid_source" ? "invalid_sources"
				: invalid === "empty_conclusion" || invalid === "unknown_version" ? "invalid_payload" : undefined;
			expect((await inheritanceEvent(next.operationId)).payload).toMatchObject({
				restoreAvailable: !withoutRestore,
				inheritance: [{
					operationId: first.operationId, operationSequence: 1, source: "raw_history", mode: "original", reason,
					...(invalid !== "missing" && { handoffSequence: handoff.sequence }),
					...(detail && { detail }),
				}],
			});
			const diagnostic = (await contextEvents(next.operationId)).find((row) => row.event_type === "context.fold");
			expect(diagnostic?.payload).toMatchObject({
				budget: {
					projection: {
						originalBaselineEstimate: expect.any(Number),
						inheritance: [
							{
								operationSequence: 1,
								mode: "original",
								reason,
							},
						],
					},
				},
			});
		},
	);

	test("Fallback restores a native tool pair and quotes an incomplete committed pair without losing its saved content", async () => {
		const faux = await startFauxSandbox("handoff-fallback-tool-pair");
		const { principal } = await handoffKey("handoff-fallback-tool-pair", true);
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("lookup", { query: "restore:retained-fallback" }, { id: "fallback-pair" })],
				{ stopReason: "toolUse", timestamp: Date.now() },
			),
			fauxAssistantMessage("Original reply before fallback", { timestamp: Date.now() + 1 }),
		]);
		const first = await runtime.accept(
			principal,
			"fallback-pair-first",
			undefined,
			{
				prompt: "First request",
				credentials: { servers: { [mcpId]: { tool_credential: "fixture-tool-value" } } },
			},
			true,
		);
		expect(await waitForOperation(first.operationId)).toMatchObject({ state: "completed" });
		await client.run(
			`update router_task_events set payload=payload || '{"mode":"fallback"}'::jsonb
			where operation_id=$1 and event_type='operation.handoff'`,
			first.operationId,
		);
		faux.setResponses([
			(context) => {
				expect(
					context.messages.some(
						(m) =>
							m.role === "assistant" &&
							m.content.some((block) => block.type === "toolCall" && block.id === "fallback-pair"),
					),
				).toBe(true);
				expect(context.messages.some((m) => m.role === "toolResult" && m.toolCallId === "fallback-pair")).toBe(
					true,
				);
				return fauxAssistantMessage("Pair kept");
			},
		]);
		const second = await runtime.accept(
			principal,
			"fallback-pair-second",
			undefined,
			{ input: "Read pair", mcp_servers: [] },
			false,
			first.taskId,
		);
		expect(await waitForOperation(second.operationId)).toMatchObject({ state: "completed", result: "Pair kept" });
		await client.run(
			"delete from router_task_events where operation_id=$1 and event_type='tool.call'",
			first.operationId,
		);
		faux.setResponses([
			(context) => {
				expect(context.messages.some((m) => m.role === "toolResult" && m.toolCallId === "fallback-pair")).toBe(
					false,
				);
				const quoted = userTexts(context).find((value) =>
					value.includes("Prior tool records with incomplete pairing"),
				);
				expect(quoted).toContain("restore:retained-fallback");
				return fauxAssistantMessage("Saved evidence kept");
			},
		]);
		const third = await runtime.accept(
			principal,
			"fallback-pair-third",
			undefined,
			{ input: "Read orphan", mcp_servers: [] },
			false,
			first.taskId,
		);
		expect(await waitForOperation(third.operationId)).toMatchObject({
			state: "completed",
			result: "Saved evidence kept",
		});
	});

	test.each(["preview", "actual request"] as const)(
		"Initial context budget rejects the %s before provider, trace or commit",
		async (phase) => {
			const faux = await startFauxSandbox("initial-budget-agent", undefined, 2_000);
			const { principal, token } = await handoffKey("initial-context-budget");
			const finished = vi.spyOn(
				runtime as unknown as {
					finish(op: { id: string }, outcome: RouterOperationOutcome): Promise<void>;
				},
				"finish",
			);
			const originalPrompt = CodingAgentPiSessionRuntime.prototype.prompt;
			const inject =
				phase === "actual request"
					? vi.spyOn(CodingAgentPiSessionRuntime.prototype, "prompt").mockImplementation(function (
							this: CodingAgentPiSessionRuntime,
							input: PromptInput,
						) {
							return originalPrompt.call(this, {
								...input,
								systemPrompt: "S".repeat(10_000) + input.systemPrompt,
							});
						})
					: undefined;
			try {
				const prompt =
					phase === "preview" ? "Z".repeat(12_000) : "Fits until the actual provider envelope is composed";
				const before = faux.state.callCount;
				const accepted = await runtime.accept(principal, "initial-context-budget", undefined, { prompt }, true);
				expect(await waitForOperation(accepted.operationId)).toMatchObject({
					state: "failed",
					error_code: "CONTEXT_BUDGET_EXCEEDED",
					result: null,
				});
				expect(faux.state.callCount).toBe(before);
				expect(
					await client.run(
						"select 1 from orchestration_llm_calls where router_operation_id=$1",
						accepted.operationId,
					),
				).toEqual([]);
				expect(await handoffEvents(accepted.operationId)).toEqual([]);
				expect(
					await client.run(
						"select context_committed_sequence from router_operations where id=$1",
						accepted.operationId,
					),
				).toEqual([{ context_committed_sequence: null }]);
				expect(
					await client.run(
						"select payload->>'text' as text from router_task_events where user_input_for_operation_id=$1",
						accepted.operationId,
					),
				).toEqual([{ text: prompt }]);
				const outcome = finished.mock.calls.find(([operation]) => operation.id === accepted.operationId)?.[1];
				const budget = outcome?.contextReport?.budget;
				expect(budget).toMatchObject({ reason: "tokens", contextWindow: 2_000, outputReserve: 300 });
				if (phase === "preview") expect(budget?.estimated).toBe(3_004);
				else expect(inject).toHaveBeenCalledOnce();
				expect(budget?.runtimeOverhead).toBeGreaterThan(100);
				if (!budget || budget.estimated === null) throw new Error("missing budget estimate");
				expect(budget.estimated).toBeGreaterThan(budget.budget);
				const [failure, diagnostic] = await contextEvents(accepted.operationId);
				expect(failure.event_type).toBe("operation.failed");
				expect(diagnostic).toMatchObject({
					event_type: "context.fold",
					public_visible: false,
					payload: {
						outcome: "failed",
						outcomeCode: "CONTEXT_BUDGET_EXCEEDED",
						requests: { providerStreamInvocations: 0 },
						budget: {
							failedStage: phase === "preview" ? "projection" : "first_request",
							projection: { attempts: [expect.objectContaining({ contextWindow: 2000 })] },
						},
					},
				});
				if (phase === "preview")
					expect((diagnostic.payload as { budget: object }).budget).not.toHaveProperty("firstRequest");
				else expect(diagnostic.payload).toMatchObject({ budget: { firstRequest: { reason: "tokens" } } });
				const decision = (await inheritanceEvent(accepted.operationId)).payload;
				if (phase === "preview") expect(decision).toHaveProperty("budgetRejection", "tokens");
				else expect(decision).not.toHaveProperty("budgetRejection");
				const visible = await call(base, "GET", `/api/aaas/v1/tasks/${accepted.taskId}/events?limit=200`, token);
				expect(taskEventsResponseSchema.parse(visible.body.data).events).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							type: "operation.failed",
							payload: expect.objectContaining({
								error: expect.objectContaining({ code: "CONTEXT_BUDGET_EXCEEDED" }),
							}),
						}),
					]),
				);
			} finally {
				inject?.mockRestore();
				finished.mockRestore();
			}
		},
	);

	test("Handoff degrades without changing completed results and skips unsuccessful or expired execution", async () => {
		const faux = await startFauxSandbox("handoff-degradation-agent");
		const { principal, token } = await handoffKey("handoff-degradation");
		const submit = (name: string) => runtime.accept(principal, `handoff-${name}`, undefined, { prompt: name }, true);
		const terminal = (id: string, fields: Record<string, unknown>) =>
			vi.waitFor(
				async () => {
					const [row] = await client.run(
						`select state,result,error_code,context_committed_sequence::text,holds_task_occupancy
				from router_operations where id=$1`,
						id,
					);
					expect(row).toMatchObject(fields);
				},
				{ timeout: 5_000 },
			);
		for (const [name, text, stop, reason] of [
			["no-progress", "Complete with no progress", "stop", undefined],
			["empty", "", "stop", "empty_conclusion"],
			["pure-control", "PROGRESS: only control\nSTALE: none", "stop", "empty_conclusion"],
			["length", "Partial reply", "length", "final_response_incomplete"],
			["oversized", "x".repeat(2001), "stop", "conclusion_over_limit"],
			["missing-evidence", "Complete\nEvidence: lost source", "stop", "explicit_evidence_unverified"],
		] as const) {
			const op = await submit(name);
			faux.setResponses([fauxAssistantMessage(text, { stopReason: stop })]);
			const result = name === "pure-control" ? "" : text;
			expect(await waitForOperation(op.operationId)).toMatchObject({ state: "completed", result });
			const [handoff, completed, committed] = await handoffEvents(op.operationId);
			expect(handoff.event_type).toBe("operation.handoff");
			const payload = handoff.payload as OperationHandoff;
			expect(payload.mode).toBe(reason ? "fallback" : "replace");
			if (reason) expect(payload.limitations).toContain(reason);
			expect(payload.progress).toEqual([]);
			expect(payload.evidenceRefs).toEqual([]);
			expect(committed.payload).toEqual({ sequence: completed.sequence });
		}

		const broken = await submit("construction-error");
		const internals = runtime as unknown as {
			finish(op: { id: string }, outcome: RouterOperationOutcome, ...tail: unknown[]): Promise<void>;
		};
		const finish = internals.finish.bind(runtime);
		const finishing = vi.spyOn(internals, "finish").mockImplementationOnce((op, outcome, ...tail) => {
			const report = outcome.contextReport;
			if (!report) throw new Error("expected a real ContextReport");
			const invalid = {
				...report,
				get progress(): typeof report.progress {
					throw new Error("fixture invalid report");
				},
			};
			return finish(op, { ...outcome, contextReport: invalid }, ...tail);
		});
		try {
			faux.setResponses([fauxAssistantMessage("Business response still complete")]);
			expect(await waitForOperation(broken.operationId)).toMatchObject({
				state: "completed",
				result: "Business response still complete",
			});
			const [handoff] = await handoffEvents(broken.operationId);
			expect(handoff.payload).toMatchObject({
				mode: "fallback",
				limitations: expect.arrayContaining(["construction_failed"]),
			});
		} finally {
			finishing.mockRestore();
		}

		const missing = await submit("missing-report");
		const withoutReport = vi
			.spyOn(internals, "finish")
			.mockImplementationOnce((op, outcome, ...tail) =>
				finish(op, { ...outcome, contextReport: undefined }, ...tail),
			);
		try {
			faux.setResponses([fauxAssistantMessage("Completed without observability")]);
			expect(await waitForOperation(missing.operationId)).toMatchObject({ state: "completed" });
			expect((await contextEvents(missing.operationId)).at(-1)).toMatchObject({
				event_type: "context.fold",
				payload: { outcome: "completed", coverage: "missing" },
			});
		} finally {
			withoutReport.mockRestore();
		}

		const failed = await submit("provider-error");
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "fixture failure" })]);
		expect(await waitForOperation(failed.operationId)).toMatchObject({ state: "failed" });
		expect(await handoffEvents(failed.operationId)).toEqual([]);

		const canceled = await submit("canceled");
		let active = false;
		let returnReply: () => void = () => {};
		const paused = new Promise<void>((resolve) => {
			returnReply = resolve;
		});
		faux.setResponses([
			async () => {
				active = true;
				await paused;
				return fauxAssistantMessage("late reply after cancellation");
			},
		]);
		try {
			await runtime.tick();
			await vi.waitFor(() => expect(active).toBe(true));
			expect(
				await call(base, "POST", `/api/aaas/v1/tasks/${canceled.taskId}/cancel`, token, { reason: "fixture" }),
			).toMatchObject({ status: 200 });
		} finally {
			returnReply();
		}
		await terminal(canceled.operationId, { state: "canceled", context_committed_sequence: null });
		expect(await handoffEvents(canceled.operationId)).toEqual([]);
		expect((await contextEvents(canceled.operationId)).at(-1)).toMatchObject({
			event_type: "context.fold",
			payload: { outcome: "canceled", outcomeCode: "USER_CANCELED", requests: { providerStreamInvocations: 1 } },
		});

		for (const [name, skew, state, error] of [
			["past-previous-deadline", 121_000, "completed", null],
			["deadline", 301_000, "failed", "EXECUTION_TIMEOUT"],
			["lease", 31_000, "completed", null],
		] as const) {
			const late = await submit(name);
			faux.setResponses([
				() => {
					clockSkew = skew;
					return fauxAssistantMessage("late reply");
				},
			]);
			try {
				await runtime.tick();
				await terminal(late.operationId, { state, error_code: error });
				const events = await handoffEvents(late.operationId);
				expect(events.map((event) => event.event_type)).toEqual(
					state === "completed" ? ["operation.completed", "context.committed"] : [],
				);
				expect((await contextEvents(late.operationId)).at(-1)).toMatchObject({
					event_type: "context.fold",
					payload: { outcome: state, ...(error && { outcomeCode: error }) },
				});
			} finally {
				clockSkew = 0;
			}
		}

		const cleanup = await submit("close-unconfirmed");
		const dispose = CodingAgentPiSessionRuntime.prototype.dispose;
		const close = vi.spyOn(CodingAgentPiSessionRuntime.prototype, "dispose").mockImplementationOnce(async function (
			this: CodingAgentPiSessionRuntime,
		) {
			await dispose.call(this);
			throw new Error("fixture close unconfirmed");
		});
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			faux.setResponses([fauxAssistantMessage("Successful model response before close failure")]);
			await runtime.tick();
			await terminal(cleanup.operationId, {
				state: "failed",
				error_code: "EXECUTION_CLEANUP_UNCONFIRMED",
				context_committed_sequence: null,
				holds_task_occupancy: true,
			});
			expect(await handoffEvents(cleanup.operationId)).toEqual([]);
			expect((await contextEvents(cleanup.operationId)).at(-1)).toMatchObject({
				event_type: "context.fold",
				payload: { coverage: "partial", cleanupConfirmed: false, outcomeCode: "EXECUTION_CLEANUP_UNCONFIRMED" },
			});
			expect(close).toHaveBeenCalledOnce();
		} finally {
			close.mockRestore();
			log.mockRestore();
		}
	}, 30_000);

	test("Diagnostic SQL failure rolls back only the savepoint and preserves Handoff, Usage and committed context", async () => {
		const faux = await startFauxSandbox("diagnostic-sql-failure-agent");
		const { principal, record } = await handoffKey("diagnostic-sql-failure");
		const accepted = await runtime.accept(
			principal,
			"diag-write-failure",
			undefined,
			{ prompt: "savepoint fixture" },
			true,
		);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await client.run(`alter table router_task_events add constraint fixture_reject_restore_diagnostic
			check (event_type<>'context.restore') not valid`);
		try {
			faux.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("restore_history", { items: [{ step: 999 }] }, { id: "diag-failure-tool" })],
					{ stopReason: "toolUse", timestamp: Date.now() },
				),
				fauxAssistantMessage("Result with valid handoff", { timestamp: Date.now() + 1 }),
			]);
			expect(await waitForOperation(accepted.operationId)).toMatchObject({
				state: "completed",
				result: "Result with valid handoff",
				usage_complete: true,
			});
			const detailPath = trajectoryPath(record.keyId, accepted.operationId).replace("/trajectory", "");
			expect(await call(base, "GET", detailPath, ADMIN_TOKEN)).toMatchObject({
				status: 200,
				body: {data: {overview: {folded_steps:0, confirmed_restores:1, inherited_handoffs:0}}},
			});
			const rows = await contextEvents(accepted.operationId);
			expect(rows.map(({ event_type }) => event_type)).toEqual([
				"operation.handoff",
				"operation.completed",
				"context.committed",
			]);
			expect(rows[0].payload).toMatchObject({ mode: "replace" });
			const inheritance = await inheritanceEvent(accepted.operationId);
			expect(inheritance.payload).toMatchObject({ operationId: accepted.operationId, inheritance: [] });
			expect(
				await client.run(
					"select context_committed_sequence::text from router_operations where id=$1",
					accepted.operationId,
				),
			).toEqual([{ context_committed_sequence: rows[1].sequence }]);
			expect(log.mock.calls).toEqual([
				[expect.objectContaining({ message: "Router context diagnostics unavailable" })],
			]);
			expect(await call(base, "GET", trajectoryPath(record.keyId, accepted.operationId), ADMIN_TOKEN)).toMatchObject(
				{
					status: 200,
					body: {
						data: {
							context: {
								status: "not_recorded",
								events: [{ type: "operation.handoff", payload: { committed: true, mode: "replace" } }],
								inheritance: { sequence: inheritance.sequence, payload: inheritance.payload },
							},
						},
					},
				},
			);
		} finally {
			await client.run("alter table router_task_events drop constraint fixture_reject_restore_diagnostic");
			log.mockRestore();
		}
	});

	test("Handoff writing or context commit failure rolls back and stale or repeated finish cannot create another Handoff", async () => {
		const faux = await startFauxSandbox("handoff-rollback-agent");
		const { principal } = await handoffKey("handoff-rollback");
		type Finish = [
			op: { id: string },
			outcome: RouterOperationOutcome,
			assistant?: { rendered: string; stored: string },
			settled?: boolean,
			pending?: boolean,
		];
		const internals = runtime as unknown as { finish(...args: Finish): Promise<void> };
		const finish = internals.finish.bind(runtime);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			for (const type of ["operation.handoff", "context.committed"]) {
				const op = await runtime.accept(
					principal,
					`rollback-${type}`,
					undefined,
					{ prompt: "Atomic result" },
					true,
				);
				const expected = `complete result for ${type}`;
				let original: Finish | undefined;
				const finishing = vi.spyOn(internals, "finish").mockImplementationOnce((...args) => {
					original = args;
					// Force the existing final-source append inside finish so its rollback is observable.
					return finish(args[0], args[1], undefined, args[3], args[4]);
				});
				await client.run(`alter table router_task_events add constraint fixture_reject_handoff_write
					check (event_type<>'${type}') not valid`);
				try {
					faux.setResponses([fauxAssistantMessage(expected)]);
					log.mockClear();
					await runtime.tick();
					await vi.waitFor(() =>
						expect(
							log.mock.calls.some(
								([error]) =>
									typeof error === "object" && error !== null && "code" in error && error.code === "23514",
							),
						).toBe(true),
					);
					expect(await handoffEvents(op.operationId)).toEqual([]);
					const [row] = await client.run(
						"select state,context_committed_sequence,holds_task_occupancy from router_operations where id=$1",
						op.operationId,
					);
					expect(row).toEqual({ state: "running", context_committed_sequence: null, holds_task_occupancy: true });
					const source = await client.run(
						"select payload from router_task_events where operation_id=$1 and event_type='assistant.message'",
						op.operationId,
					);
					expect(source).toEqual([{ payload: { text: expected } }]);
				} finally {
					await client.run("alter table router_task_events drop constraint fixture_reject_handoff_write");
					finishing.mockRestore();
				}
				if (!original) throw new Error("missing completed execution from fixture");
				await client.run("update router_tasks set fence_token=fence_token+1 where id=$1", op.taskId);
				try {
					await finish(...original);
					expect(await handoffEvents(op.operationId)).toEqual([]);
					expect(await contextEvents(op.operationId)).toEqual([]);
				} finally {
					await client.run("update router_tasks set fence_token=fence_token-1 where id=$1", op.taskId);
				}
				await Promise.all([finish(...original), finish(...original)]);
				const committed = await handoffEvents(op.operationId);
				expect(committed.map((event) => event.event_type)).toEqual([
					"operation.handoff",
					"operation.completed",
					"context.committed",
				]);
				expect(committed[0].payload).toMatchObject({ mode: "replace", conclusion: expected });
				await finish(...original);
				expect(await handoffEvents(op.operationId)).toEqual(committed);
				expect((await contextEvents(op.operationId)).map(({ event_type }) => event_type)).toEqual([
					"operation.handoff",
					"operation.completed",
					"context.committed",
					"context.fold",
				]);
			}
		} finally {
			log.mockRestore();
		}
	}, 30_000);

	test.runIf(Boolean(SANDBOX_RUNTIME))(
		"Sandbox Bash is frozen on acceptance and preserves files across Operations",
		async () => {
			const faux = await startFauxSandbox("sandbox-faux-agent");

			const key = await keys.create("router-sandbox-faux");
			const saveGrant = (expectedRevision: number, local_tools: "bash"[]) =>
				saveDirectCapabilities({
					client,
					repos,
					tenantId,
					keyId: key.record.keyId,
					expectedRevision,
					scope: "router",
					capabilities: {
						model: { provider: "faux", model_id: "faux-1", parameters: {} },
						local_tools,
						mcp_servers: [],
						skills: [],
						execution_policy: {
							max_pending_operations: 4,
							queue_timeout_ms: 3_600_000,
							credential_max_ms: 1_800_000,
						},
					},
				});
			await saveGrant(0, ["bash"]);
			expect(
				(
					await call(
						base,
						"POST",
						"/api/aaas/v1/tasks",
						key.token,
						{
							prompt: "override",
							local_tools: [],
							sandbox: false,
						},
						"sandbox-invalid-override",
					)
				).status,
			).toBe(400);
			const pending = await call(
				base,
				"POST",
				"/api/aaas/v1/tasks",
				key.token,
				{
					prompt: "create fixture",
					mcp_servers: [],
				},
				"sandbox-frozen-one",
			);
			expect(pending.status).toBe(201);
			const { task_id, operation_id } = pending.body.data as { task_id: string; operation_id: string };
			await saveGrant(1, []);
			const command = `DEMO_TOKEN='fixture-bash-secret'; printf 77 > result.txt; cat result.txt; python3 -c 'from PIL import Image; Image.new("RGB", (32, 32)).save("fixture.png")'`;
			faux.setResponses([
				fauxAssistantMessage(
					fauxToolCall("bash", { command }),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage(fauxToolCall("read", { path: "/workspace/fixture.png" }), { stopReason: "toolUse" }),
				(context) => {
					expect(context.messages.at(-1)).toMatchObject({
						role: "toolResult",
						toolName: "read",
						isError: false,
						content: expect.arrayContaining([{ type: "image", mimeType: "image/png", data: expect.any(String) }]),
					});
					return fauxAssistantMessage("77");
				},
			]);
			expect(await waitForOperation(operation_id)).toMatchObject({ state: "completed", result: "77" });
			const [trace] = await client.run(
				"select request_payload from orchestration_llm_calls where router_operation_id=$1 order by call_index asc limit 1",
				operation_id,
			);
			expect((trace.request_payload as Context).tools?.map((tool) => tool.name)).toEqual([
				"bash",
				"read",
				"restore_history",
			]);
			const historyPath = `/api/admin/v1/aaas/keys/${key.record.keyId}/router/tasks/${task_id}/history`;
			const history = await call(base, "GET", historyPath, ADMIN_TOKEN);
			expect(history.body).toMatchObject({
				data: {
					events: expect.arrayContaining([
						expect.objectContaining({
							type: "tool.result",
							local_result: { provider: "linux-bwrap", is_error: false, output: "77" },
						}),
					]),
				},
			});

			const trajectoryPath = `/api/admin/v1/aaas/keys/${key.record.keyId}/router/operations/${operation_id}/trajectory`;
			expect(await call(base, "GET", trajectoryPath, key.token)).toMatchObject({ status: 401 });
			const trajectory = await call(base, "GET", trajectoryPath, ADMIN_TOKEN);
			const { entries } = trajectory.body.data as { entries: { id: string; kind: string }[] };
			const local = entries.filter(({ kind }) => kind === "bash");
			expect(local).toMatchObject([
				{
					name: "bash",
					outcome: "success",
					bash: {
						command: command.replace("'fixture-bash-secret'", "[REDACTED]"),
						output: "77",
					},
				},
			]);
			const afterBash = await call(
				base,
				"GET",
				`${trajectoryPath}?after=${encodeURIComponent(local[0].id)}`,
				ADMIN_TOKEN,
			);
			expect(afterBash).toMatchObject({ status: 200, body: { data: { entries: [{ kind: "model" }, { kind: "model" }] } } });
			const modelsOnly = await call(base, "GET", `${trajectoryPath}?kind=model`, ADMIN_TOKEN);
			expect((modelsOnly.body.data as { entries: { kind: string }[] }).entries.map(({ kind }) => kind)).toEqual([
				"model",
				"model",
				"model",
			]);

			const inputs = `/api/aaas/v1/tasks/${task_id}/inputs`;
			const afterRevocation = await call(
				base,
				"POST",
				inputs,
				key.token,
				{ input: "do not use Bash" },
				"sandbox-revoked",
			);
			expect(afterRevocation.status).toBe(202);
			const revokedId = (afterRevocation.body.data as { operation_id: string }).operation_id;
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: "printf 0 > result.txt" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("no grant"),
			]);
			expect(await waitForOperation(revokedId)).toMatchObject({ state: "completed", result: "no grant" });
			const revokedTraces = await client.run(
				"select request_payload from orchestration_llm_calls where router_operation_id=$1 order by call_index",
				revokedId,
			);
			expect(revokedTraces).toHaveLength(2);
			expect((revokedTraces[0].request_payload as Context).tools?.map((tool) => tool.name)).toEqual([
				"restore_history",
			]);
			expect((revokedTraces[1].request_payload as Context).messages.at(-1)).toMatchObject({
				role: "toolResult",
				isError: true,
				content: [
					{ type: "text", text: "[step 0]" },
					{ type: "text", text: "Tool bash not found" },
				],
			});

			await saveGrant(2, ["bash"]);
			const continued = await call(base, "POST", inputs, key.token, { input: "read fixture" }, "sandbox-continued");
			expect(continued.status).toBe(202);
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: "cat result.txt" }), { stopReason: "toolUse" }),
				(context) => {
					expect(context.messages.at(-1)).toMatchObject({
						content: [
							{ type: "text", text: "[step 0]" },
							{ type: "text", text: "77" },
						],
						isError: false,
					});
					return fauxAssistantMessage("file retained");
				},
			]);
			expect(await waitForOperation((continued.body.data as { operation_id: string }).operation_id)).toMatchObject({
				state: "completed",
				result: "file retained",
			});

			const running = await call(
				base,
				"POST",
				inputs,
				key.token,
				{ input: "wait for cancellation" },
				"sandbox-cancel",
			);
			expect(running.status).toBe(202);
			const runningId = (running.body.data as { operation_id: string }).operation_id;
			faux.setResponses([
				fauxAssistantMessage(
					fauxToolCall("bash", {
						command: "(sleep 2; touch cancel-survived) & touch cancel-started; wait",
					}),
					{ stopReason: "toolUse" },
				),
			]);
			await runtime.tick();
			const workspace = sandboxWorkspace(task_id);
			await vi.waitFor(() => expect(existsSync(join(workspace, "cancel-started"))).toBe(true));
			const canceled = await call(base, "POST", `/api/aaas/v1/tasks/${task_id}/cancel`, key.token, {
				reason: "fixture",
			});
			expect(canceled.status).toBe(200);
			expect(await waitForOperation(runningId)).toMatchObject({ state: "canceled", error_code: null });
			const [occupancy] = await client.run(
				"select holds_task_occupancy from router_operations where id=$1",
				runningId,
			);
			expect(occupancy.holds_task_occupancy).toBe(false);
			await new Promise((resolve) => setTimeout(resolve, 2_100));
			expect(existsSync(join(workspace, "cancel-survived"))).toBe(false);
		},
	);

	test.runIf(Boolean(SANDBOX_RUNTIME))(
		"Router HTTP runs independent Python and Node bwrap children concurrently",
		async () => {
			const statistics = async (hours = 24) => {
				const response = await call(
					base,
					"GET",
					`/api/admin/v1/aaas/keys/sandbox/statistics?hours=${hours}`,
					ADMIN_TOKEN,
				);
				expect(response.status, JSON.stringify(response.body)).toBe(200);
				return response.body.data as AdminSandboxStatistics;
			};
			const before = await statistics();
			const faux = await startFauxSandbox("sandbox-concurrent-agent");
			const key = await keys.create("router-sandbox-concurrent");
			await saveDirectCapabilities({
				client,
				repos,
				tenantId,
				keyId: key.record.keyId,
				expectedRevision: 0,
				scope: "router",
				capabilities: {
					model: { provider: "faux", model_id: "faux-1", parameters: {} },
					local_tools: ["bash"],
					mcp_servers: [],
					skills: [],
					execution_policy: {
						max_pending_operations: 4,
						queue_timeout_ms: 3_600_000,
						credential_max_ms: 1_800_000,
					},
				},
			});
			const commands = {
				python: `python3 -c 'import json, os, pathlib; from PIL import Image; pathlib.Path("observed").write_text(json.dumps(dict(pid=os.readlink("/proc/self/ns/pid"), net=os.readlink("/proc/self/ns/net"), python=os.stat("/usr/bin/python3").st_ino, node=os.stat("/usr/bin/node").st_ino)))'`,
				node: `node -e 'const fs = require("node:fs"); fs.writeFileSync("observed", JSON.stringify({pid: fs.readlinkSync("/proc/self/ns/pid"), net: fs.readlinkSync("/proc/self/ns/net"), python: fs.statSync("/usr/bin/python3").ino, node: fs.statSync("/usr/bin/node").ino}));'`,
			};
			const command = (name: keyof typeof commands, peer: keyof typeof commands) =>
				[
					"set -e",
					`printf private > ${name}.private`,
					commands[name],
					"while ! test -f verify; do sleep .025; done",
					`test -r ${name}.private`,
					`test ! -e /workspace/${peer}.private`,
					`test ! -e "$(cat peer)/${peer}.private"`,
					`if touch /usr/bin/.sandbox-concurrent-${process.pid} 2>/dev/null; then exit 21; fi`,
					"(sleep 5; touch lingering-child) &",
					"touch verified",
					"while ! test -f release; do sleep .025; done",
				].join("\n");
			const tool = (command: string, timeout?: number) =>
				fauxAssistantMessage(fauxToolCall("bash", { command, timeout }), { stopReason: "toolUse" });
			const launch = async (name: keyof typeof commands) => {
				const accepted = await call(
					base,
					"POST",
					"/api/aaas/v1/tasks",
					key.token,
					{ prompt: name },
					`sandbox-concurrent-${name}`,
				);
				expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
				const { task_id, operation_id } = accepted.body.data as { task_id: string; operation_id: string };
				const workspace = sandboxWorkspace(task_id);
				await runtime.tick();
				await vi.waitFor(
					() => {
						expect(readFileSync(join(workspace, "observed"), "utf8")).toContain('"pid"');
					},
					{ timeout: 5_000 },
				);
				return { task_id, operation_id, workspace };
			};
			function bwrapPids(workspace: string): string[] {
				return readdirSync("/proc").filter((pid) => {
					if (!/^\d+$/.test(pid)) return false;
					try {
						const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
						return args[0] === "/usr/bin/bwrap" && args.includes(workspace);
					} catch {
						return false;
					}
				});
			}
			type Observation = { pid: string; net: string; python: number; node: number };
			const readObservation = (workspace: string) =>
				JSON.parse(readFileSync(join(workspace, "observed"), "utf8")) as Observation;

			faux.setResponses([
				tool(command("python", "node")),
				tool(command("node", "python")),
				tool("printf '%s\\n' 'Authorization: Bearer fixture-bash-output-secret' 'fixture-private-output'; exit 7"),
				tool("sleep 3", 0.2),
				fauxAssistantMessage("node complete"),
			]);
			const a = await launch("python");
			const b = await launch("node");
			expect(a.workspace).not.toBe(b.workspace);
			for (const [task, peer] of [
				[a, b],
				[b, a],
			] as const) {
				writeFileSync(join(task.workspace, "peer"), peer.workspace);
				writeFileSync(join(task.workspace, "verify"), "");
			}
			await vi.waitFor(
				() => {
					for (const task of [a, b]) expect(existsSync(join(task.workspace, "verified"))).toBe(true);
				},
				{ timeout: 5_000 },
			);
			const observedA = readObservation(a.workspace);
			const observedB = readObservation(b.workspace);
			expect(observedA.pid).not.toBe(observedB.pid);
			expect(observedA.net).not.toBe(observedB.net);
			for (const observed of [observedA, observedB]) {
				expect(observed.pid).not.toBe(readlinkSync("/proc/self/ns/pid"));
				expect(observed.net).not.toBe(readlinkSync("/proc/self/ns/net"));
				expect(observed.python).toBe(statSync(join(SANDBOX_RUNTIME!, "usr/bin/python3")).ino);
				expect(observed.node).toBe(statSync(join(SANDBOX_RUNTIME!, "usr/bin/node")).ino);
			}
			const pidsA = bwrapPids(a.workspace);
			const pidsB = bwrapPids(b.workspace);
			expect(pidsA.length).toBeGreaterThan(0);
			expect(pidsB.length).toBeGreaterThan(0);
			expect(await call(base, "POST", `/api/aaas/v1/tasks/${a.task_id}/cancel`, key.token, {})).toMatchObject({
				status: 200,
			});
			expect(await waitForOperation(a.operation_id)).toMatchObject({ state: "canceled" });
			expect(bwrapPids(a.workspace)).toEqual([]);
			expect(bwrapPids(b.workspace)).toEqual(pidsB);
			writeFileSync(join(b.workspace, "release"), "");
			expect(await waitForOperation(b.operation_id)).toMatchObject({ state: "completed", result: "node complete" });
			expect(bwrapPids(b.workspace)).toEqual([]);
			expect(
				await client.run(
					"select holds_task_occupancy from router_operations where id in ($1,$2)",
					a.operation_id,
					b.operation_id,
				),
			).toEqual([{ holds_task_occupancy: false }, { holds_task_occupancy: false }]);

			const stats = await statistics();
			expect(stats.total - before.total).toBe(4);
			expect(stats.counts).toEqual({
				...before.counts,
				success: before.counts.success + 1,
				command_failed: before.counts.command_failed + 1,
				timeout: before.counts.timeout + 1,
				canceled: before.counts.canceled + 1,
			});
			expect(stats.successRate).toBeCloseTo(stats.counts.success / stats.total);
			expect(stats.trend!.reduce((sum, point) => sum + point.count, 0)).toBe(stats.total);
			expect(Date.parse(stats.trend![1].startAt) - Date.parse(stats.trend![0].startAt)).toBe(3_600_000);
			const durations = stats.recent.map(({ durationMs }) => durationMs).sort((x, y) => x - y);
			expect(durations).toHaveLength(stats.total);
			expect(stats.averageMs).toBe(Math.round(durations.reduce((sum, ms) => sum + ms, 0) / durations.length));
			expect(stats.p95Ms).toBe(durations[Math.ceil(durations.length * 0.95) - 1]);
			const recent = stats.recent.filter(({ operationId }) =>
				[a.operation_id, b.operation_id].includes(operationId),
			);
			expect(recent).toHaveLength(4);
			const canceled = recent.find(({ status }) => status === "canceled")!;
			const success = recent.find(({ status }) => status === "success")!;
			expect(canceled).toMatchObject({
				operationId: a.operation_id,
				taskId: a.task_id,
				reason: "EXECUTION_ABORTED",
			});
			expect(success).toMatchObject({ operationId: b.operation_id, taskId: b.task_id, reason: null });
			expect(recent).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						operationId: b.operation_id,
						tool: "bash",
						reason: "EXIT_7",
						status: "command_failed",
					}),
					expect.objectContaining({
						operationId: b.operation_id,
						tool: "bash",
						reason: "EXECUTION_TIMEOUT",
						status: "timeout",
					}),
				]),
			);
			expect(Math.min(Date.parse(canceled.endedAt), Date.parse(success.endedAt))).toBeGreaterThan(
				Math.max(Date.parse(canceled.startedAt), Date.parse(success.startedAt)),
			);
			expect(Date.parse(success.endedAt)).toBeGreaterThan(Date.parse(canceled.endedAt));
			expect(canceled.durationMs).toBeGreaterThan(0);
			expect(success.durationMs).toBeGreaterThan(0);
			expect(JSON.stringify(stats)).not.toContain("lingering-child");
			expect(JSON.stringify(stats)).not.toContain("fixture-private-output");
			expect(JSON.stringify(stats)).not.toContain(a.workspace);
			const trajectory = `/api/admin/v1/aaas/keys/${key.record.keyId}/router/operations/${b.operation_id}/trajectory`;
			const readBashPage = async (query: string) => {
				const response = await call(base, "GET", `${trajectory}?kind=bash&${query}`, ADMIN_TOKEN);
				expect(response.status).toBe(200);
				return response.body.data as {
					entries: { kind: string; outcome: string; bash?: { output: string } }[];
					next_cursor: string | null;
				};
			};
			const first = await readBashPage("limit=1");
			expect(first.entries).toHaveLength(1);
			expect(first.next_cursor).toMatch(/^bash:/);
			const second = await readBashPage(`after=${encodeURIComponent(first.next_cursor!)}`);
			expect(second.next_cursor).toBeNull();
			const bashEntries = [...first.entries, ...second.entries];
			expect(bashEntries.map(({ kind }) => kind)).toEqual(["bash", "bash", "bash"]);
			expect(bashEntries.map(({ outcome }) => outcome)).toEqual(["success", "error", "error"]);
			expect(bashEntries[1].bash?.output).toContain("Authorization: Bearer [REDACTED]");
			expect(JSON.stringify(bashEntries)).not.toContain("fixture-bash-output-secret");
			await client.run(
				"update router_task_events set created_at=now() - interval '48 hours' where id=$1",
				canceled.id,
			);
			const lastDay = await statistics();
			expect(lastDay.total).toBe(stats.total - 1);
			expect(lastDay.trend!.reduce((sum, point) => sum + point.count, 0)).toBe(stats.total - 1);
			expect(lastDay.recent.map(({ id }) => id)).not.toContain(canceled.id);
			const lastWeek = await statistics(168);
			expect(lastWeek.total).toBe(stats.total);
			expect(lastWeek.trend!.reduce((sum, point) => sum + point.count, 0)).toBe(stats.total);
			expect(lastWeek.trend!.filter(({ count }) => count > 0)).toHaveLength(2);
			expect((await statistics(720)).recent.map(({ id }) => id)).toContain(canceled.id);
			console.info(
				JSON.stringify({
					scenario: "sandbox-concurrent",
					workspaceIsolation: true,
					sharedReadOnlyRuntime: true,
					occupancyReleased: true,
					executions: [
						{
							...canceled,
							workspace: a.workspace,
							namespaces: observedA,
							bwrapPids: pidsA,
							processesReleased: true,
						},
						{
							...success,
							workspace: b.workspace,
							namespaces: observedB,
							bwrapPids: pidsB,
							processesReleased: true,
						},
					],
				}),
			);
		},
		25_000,
	);

	test.runIf(Boolean(SANDBOX_RUNTIME && SANDBOX_MODEL_URL))(
		"local model autonomously uses Sandbox Bash for Python and Node over Router HTTP",
		async () => {
			const baseUrl = new URL(SANDBOX_MODEL_URL!);
			if (baseUrl.protocol !== "http:" || baseUrl.hostname !== "127.0.0.1")
				throw new Error("Use a loopback model URL");
			const agentDir = join(baselineDir, "sandbox-real-agent");
			mkdirSync(agentDir);
			const modelId = process.env.PI_SANDBOX_TEST_MODEL_ID ?? "Qwen";
			writeFileSync(
				join(agentDir, "models.json"),
				JSON.stringify({
					providers: {
						"sandbox-local-model": {
							baseUrl: baseUrl.href,
							api: "openai-completions",
							apiKey: "local-test",
							models: [{ id: modelId, reasoning: false }],
						},
					},
				}),
			);
			piBackend = await CodingAgentPiSessionBackend.create({ cwd: baselineDir, agentDir, disableLocalSkills: true });
			const key = await keys.create("router-sandbox-real");
			await saveDirectCapabilities({
				client,
				repos,
				tenantId,
				keyId: key.record.keyId,
				expectedRevision: 0,
				scope: "router",
				capabilities: {
					model: {
						provider: "sandbox-local-model",
						model_id: modelId,
						parameters: { temperature: 0, max_tokens: 2048 },
					},
					local_tools: ["bash"],
					mcp_servers: [],
					skills: [],
					execution_policy: {
						max_pending_operations: 4,
						queue_timeout_ms: 3_600_000,
						credential_max_ms: 1_800_000,
					},
				},
			});
			const cases = [
				{
					id: "python",
					interpreter: "python",
					expected: "77",
					file: "python-result.txt",
					prompt:
						"Use the Bash tool and Python 3 to parse the CSV values 17,24,36 and sum them. In the Task workspace, write that sum to python-result.txt and print the sum from Python. Respond with the actual number printed.",
				},
				{
					id: "node",
					interpreter: "node",
					expected: "87",
					file: "node-result.txt",
					prompt:
						"Use the Bash tool and Node.js to compute 7*11 + 2*5 in JavaScript. In the Task workspace, write the result to node-result.txt and print it from Node. Respond with the actual number printed.",
				},
			];
			for (const item of cases) {
				const accepted = await call(
					base,
					"POST",
					"/api/aaas/v1/tasks",
					key.token,
					{
						prompt: item.prompt,
						mcp_servers: [],
					},
					`sandbox-real-${item.id}`,
				);
				expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
				const { operation_id, task_id } = accepted.body.data as { operation_id: string; task_id: string };
				expect(await waitForOperation(operation_id, 120_000)).toMatchObject({
					state: "completed",
					result: expect.stringContaining(item.expected),
				});
				const result = await call(base, "GET", `/api/aaas/v1/operations/${operation_id}`, key.token);
				expect(result.body.data).toMatchObject({
					status: "completed",
					result: expect.stringContaining(item.expected),
				});
				const events = await client.run(
					"select event_type,payload from router_task_events where operation_id=$1 and event_type in ('tool.call','tool.result') order by sequence",
					operation_id,
				);
				expect(events).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							event_type: "tool.call",
							payload: expect.objectContaining({
								tool_name: "bash",
								input: expect.objectContaining({ command: expect.stringContaining(item.interpreter) }),
							}),
						}),
						expect.objectContaining({
							event_type: "tool.result",
							payload: expect.objectContaining({
								provider: "linux-bwrap",
								isError: false,
								content: expect.arrayContaining([
									expect.objectContaining({ text: expect.stringContaining(item.expected) }),
								]),
							}),
						}),
					]),
				);
				const [record] = await client.run(
					`select o.capability_snapshot,l.request_payload from router_operations o
				join orchestration_llm_calls l on l.router_operation_id=o.id and l.call_index=1 where o.id=$1`,
					operation_id,
				);
				expect(record.capability_snapshot).toMatchObject({ localTools: ["bash"] });
				expect((record.request_payload as Context).tools?.map((tool) => tool.name)).toEqual([
					"bash",
					"restore_history",
				]);
				expect(readFileSync(join(sandboxWorkspace(task_id), item.file), "utf8").trim()).toBe(item.expected);
				console.info(
					JSON.stringify({
						scenario: item.id,
						task_id,
						operation_id,
						status: "completed",
						tool: "bash",
						provider: "linux-bwrap",
						result: item.expected,
					}),
				);
			}
		},
		255_000,
	);

	test.runIf(Boolean(REFOLD_V12_EVIDENCE && SANDBOX_MODEL_URL && ["before", "wire"].includes(REFOLD_V12_STAGE ?? "")))(
		"ReFold V1.2 frozen model parameters reach Qwen HTTP",
		async () => {
			const wire = await observeQwenWire(new URL(SANDBOX_MODEL_URL!), true);
			const agentDir = join(baselineDir, "refold-v12-wire");
			const modelId = process.env.PI_SANDBOX_TEST_MODEL_ID ?? "Qwen";
			const evidence: unknown[] = [];
			try {
				mkdirSync(agentDir);
				writeFileSync(
					join(agentDir, "models.json"),
					JSON.stringify({
						providers: {
							"sandbox-local-model": {
								baseUrl: wire.url,
								api: "openai-completions",
								apiKey: "local-test",
								models: [
									{
										id: modelId,
										reasoning: false,
										contextWindow: 262_144,
										maxTokens: 16_384,
										samplingParams: { top_k: 20 },
									},
								],
							},
						},
					}),
				);
				piBackend = await CodingAgentPiSessionBackend.create({
					cwd: baselineDir,
					agentDir,
					disableLocalSkills: true,
				});
				const { record: key, token: testToken } = await keys.create("refold-v12-wire");
				let revision = 0;
				async function save(parameters: Record<string, number | string>) {
					await saveDirectCapabilities({
						client,
						repos,
						tenantId,
						keyId: key.keyId,
						expectedRevision: revision,
						scope: "router",
						capabilities: {
							model: { provider: "sandbox-local-model", model_id: modelId, parameters },
							mcp_servers: [],
							skills: [],
							execution_policy: {
								max_pending_operations: 4,
								queue_timeout_ms: 3_600_000,
								credential_max_ms: 1_800_000,
							},
						},
					});
					revision++;
				}
				const cases = [
					{
						id: "zero",
						frozen: { temperature: 0, max_tokens: 2048, top_p: 0.9 },
						wire: { temperature: 0, maxOutput: 2048, topP: 0.9 },
					},
					{
						id: "nonzero",
						frozen: {
							temperature: "0.25",
							maxTokens: 512,
							topP: 0.8,
							presencePenalty: 0.1,
							frequencyPenalty: 0.2,
						},
						wire: { temperature: 0.25, maxOutput: 512, topP: 0.8, presencePenalty: 0.1, frequencyPenalty: 0.2 },
					},
					{ id: "default", frozen: {}, wire: { temperature: undefined, topP: undefined, maxOutput: 16_384 } },
					{ id: "registered-cap", frozen: { maxTokens: 20_000 }, wire: { maxOutput: 16_384 } },
				];
				for (const item of REFOLD_V12_STAGE === "before" ? cases.slice(0, 1) : cases) {
					await save(item.frozen as Record<string, number | string>);
					const start = wire.calls.length;
					const accepted = await call(
						base,
						"POST",
						"/api/aaas/v1/tasks",
						testToken,
						{ prompt: "合成参数核验。无需工具，简短回答 2+2。" },
						`v12-wire-${item.id}`,
					);
					expect(accepted.status).toBe(201);
					const { task_id: taskId, operation_id: op } = accepted.body.data as {
						task_id: string;
						operation_id: string;
					};
					if (item.id === "zero") await save({ temperature: 0.8, max_tokens: 256 });
					const terminal = await waitForOperation(op, 60_000);
					expect(terminal.state).toBe("completed");
					const [row] = await client.run("select capability_snapshot from router_operations where id=$1", op);
					expect(row.capability_snapshot).toMatchObject({ model: { parameters: item.frozen } });
					const trajectory = await call(base, "GET", trajectoryPath(key.keyId, op), ADMIN_TOKEN);
					const { context } = trajectory.body.data as {
						context: { events: { type: string; payload: { budget: unknown } }[] };
					};
					const budget = context.events.find((event) => event.type === "context.fold")?.payload.budget;
					const observed = wire.calls.slice(start);
					expect(observed).toHaveLength(1);
					expect(observed[0]).toMatchObject({
						status: 200,
						model: modelId,
						topK: 20,
						...(REFOLD_V12_STAGE === "before"
							? { temperature: undefined, topP: undefined, maxOutput: 16_384 }
							: item.wire),
					});
					const [trace] = await client.run(
						"select response_payload->>'responseId' as response_id from orchestration_llm_calls where router_operation_id=$1",
						op,
					);
					expect(observed[0].responseId).toBeTruthy();
					expect(trace?.response_id).toBe(observed[0].responseId);
					if (REFOLD_V12_STAGE !== "before")
						expect(budget).toMatchObject({ firstRequest: { outputReserve: item.wire.maxOutput } });
					evidence.push({
						case: item.id,
						taskId,
						operationId: op,
						frozen: item.frozen,
						budget,
						wire: observed[0],
					});
					writeFileSync(REFOLD_V12_EVIDENCE!, JSON.stringify(evidence, null, 2));
				}
				if (REFOLD_V12_STAGE === "wire") {
					const beforeRejects = wire.calls.length;
					for (const field of ["top_k", "max_output_tokens"]) {
						const rejected = await call(base, "PUT", `/api/admin/v1/aaas/keys/${key.keyId}/router`, ADMIN_TOKEN, {
							expected_revision: revision,
							capabilities: {
								model: { provider: "sandbox-local-model", model_id: modelId, parameters: { [field]: 20 } },
								mcp_servers: [],
								skills: [],
								execution_policy: {
									max_pending_operations: 4,
									queue_timeout_ms: 3_600_000,
									credential_max_ms: 1_800_000,
								},
							},
						});
						expect(rejected).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
						evidence.push({ case: `unsupported-${field}`, http: rejected.status, code: "INVALID_REQUEST" });
					}
					await save({ top_p: "invalid" });
					const accepted = await call(
						base,
						"POST",
						"/api/aaas/v1/tasks",
						testToken,
						{ prompt: "合成拒绝用例" },
						"refold-v12-invalid-numeric",
					);
					expect(accepted.status).toBe(201);
					const { operation_id: op } = accepted.body.data as { operation_id: string };
					const terminal = await waitForOperation(op, 30_000);
					expect(terminal).toMatchObject({ state: "failed", error_code: "INVALID_CAPABILITY_SNAPSHOT" });
					expect(wire.calls).toHaveLength(beforeRejects);
					evidence.push({ case: "invalid-numeric", operationId: op, code: terminal.error_code, providerCalls: 0 });
					writeFileSync(REFOLD_V12_EVIDENCE!, JSON.stringify(evidence, null, 2));
				}
			} finally {
				await wire.close();
			}
		},
		240_000,
	);

	test.runIf(Boolean(REFOLD_V12_EVIDENCE && SANDBOX_MODEL_URL && REFOLD_V12_STAGE === "ab"))(
		"ReFold V1.2 real Qwen protocol A/B",
		async () => {
			const wire = await observeQwenWire(new URL(SANDBOX_MODEL_URL!), true);
			const agentDir = join(baselineDir, "refold-v12-ab");
			const modelId = process.env.PI_SANDBOX_TEST_MODEL_ID ?? "Qwen";
			const contextWindow = 262_144;
			const parameters = { temperature: 0.25, top_p: 0.9, max_tokens: 2048 };
			const credentials = { servers: { [mcpId]: { tool_credential: "fixture-tool-value" } } };
			const protocols = {
				A: { id: REFOLD_PROTOCOL_VERSION, text: REFOLD_PROTOCOL, hash: sha256Hex(REFOLD_PROTOCOL) },
				B: { id: QWEN_TWO_LINE_ID, text: QWEN_TWO_LINE_PROTOCOL, hash: sha256Hex(QWEN_TWO_LINE_PROTOCOL) },
			} as const;
			const evidence = { modelId, contextWindow, parameters, topK: 20, protocols, runs: [] as unknown[] };
			const scenarios = [
				{ id: "rolling", prompt: qwenPressurePrompt, prefix: "node8:roll-", pages: 10, receipt: "R6K-109X" },
				{ id: "retain", prompt: qwenRetainPrompt, prefix: "node8:retain-", pages: 9, receipt: "QA18-R063169" },
			] as const;
			const hasControlLine = (value: string) => /^\s*`?(?:PROGRESS|STALE)`?\s*[:：–-]/im.test(value);
			const argumentHasControlLine = (value: unknown): boolean =>
				typeof value === "string"
					? hasControlLine(value)
					: Boolean(value && typeof value === "object" && Object.values(value).some(argumentHasControlLine));
			const activeSchemas = new Set<string | undefined>();
			const systemBases = new Set<string>();

			try {
				mkdirSync(agentDir);
				writeFileSync(
					join(agentDir, "models.json"),
					JSON.stringify({
						providers: {
							"sandbox-local-model": {
								baseUrl: wire.url,
								api: "openai-completions",
								apiKey: "local-test",
								models: [
									{
										id: modelId,
										reasoning: false,
										contextWindow,
										maxTokens: 16_384,
										samplingParams: { top_k: 20 },
									},
								],
							},
						},
					}),
				);
				piBackend = await CodingAgentPiSessionBackend.create({
					cwd: baselineDir,
					agentDir,
					disableLocalSkills: true,
				});
				const a = await keys.create("refold-v12-A");
				const b = await keys.create("refold-v12-B");
				const keyByArm = { A: a, B: b };
				experimentTwoLineKeys.add(b.record.keyId);
				for (const key of [a, b])
					await saveDirectCapabilities({
						client,
						repos,
						tenantId,
						keyId: key.record.keyId,
						expectedRevision: 0,
						scope: "router",
						capabilities: {
							model: { provider: "sandbox-local-model", model_id: modelId, parameters },
							mcp_servers: [
								{ server_id: mcpId, revision: 1, authentication: "bearer", tool_allowlist: ["lookup"] },
							],
							skills: [],
							execution_policy: {
								max_pending_operations: 4,
								queue_timeout_ms: 3_600_000,
								credential_max_ms: 1_800_000,
							},
						},
					});

				for (let pair = 1; pair <= 3; pair++) {
					for (const [scenarioIndex, scenario] of scenarios.entries()) {
						const order = (pair + scenarioIndex) % 2 === 1 ? (["A", "B"] as const) : (["B", "A"] as const);
						for (const arm of order) {
							const key = keyByArm[arm];
							const start = wire.calls.length;
							const submitted = Date.now();
							const accepted = await call(
								base,
								"POST",
								"/api/aaas/v1/tasks",
								key.token,
								{ prompt: scenario.prompt, credentials },
								`refold-v12-${scenario.id}-${pair}-${arm}`,
							);
							expect(accepted.status).toBe(201);
							const { operation_id: operationId, task_id: taskId } = accepted.body.data as {
								operation_id: string;
								task_id: string;
							};
							await stampFixtureVersion(operationId, REFOLD_PROTOCOL_VERSION);
							const terminal = await waitForOperation(operationId, 140_000);
							const [frozen] = await client.run(
								"select capability_snapshot,capability_snapshot_hash,usage,usage_complete from router_operations where id=$1",
								operationId,
							);
							expect(frozen.capability_snapshot).toMatchObject({
								contextProtocolVersion: REFOLD_PROTOCOL_VERSION,
								model: { parameters },
							});
							expect(frozen.capability_snapshot_hash).toBe(sha256Hex(canonicalJson(frozen.capability_snapshot)));
							const admin = await call(
								base,
								"GET",
								`${trajectoryPath(key.record.keyId, operationId)}?kind=model&limit=200`,
								ADMIN_TOKEN,
							);
							expect(admin.status).toBe(200);
							type Diagnostics = ReturnType<ContextDiagnostics["report"]>;
							const diagnostics = admin.body.data as {
								context: {
									events: {
										type: string;
										sequence: string;
										payload: { requests?: Diagnostics; budget?: unknown };
									}[];
								};
								entries: {
									call_index: number;
									input_tokens: number | null;
									output_tokens: number | null;
									total_tokens: number | null;
								}[];
							};
							const requests = diagnostics.context.events.find(({ type }) => type === "context.fold")?.payload
								.requests;
							const views = new Map(requests?.viewSamples.map((sample) => [sample.callIndex, sample]));
							const stale = new Map(
								requests?.viewSamples.flatMap((sample) =>
									sample.stale.map((marker) => [marker.callIndex, marker]),
								),
							);
							const stored = await client.run(
								"select call_index,request_payload,response_payload from orchestration_llm_calls where router_operation_id=$1 order by call_index",
								operationId,
							);
							const observed = wire.calls.slice(start);
							const byResponse = new Map(observed.map((data) => [data.responseId, data]));
							expect(observed).toHaveLength(stored.length);
							expect(byResponse.size).toBe(observed.length);
							const stepIds: string[][] = [];
							const calls = stored.map((row, index) => {
								const callIndex = Number(row.call_index);
								const prompt = row.request_payload as Context;
								const response = row.response_payload as AssistantMessage | null;
								const reported = byResponse.get(response?.responseId);
								expect(response?.responseId).toBeDefined();
								expect(reported).toMatchObject({
									status: 200,
									model: modelId,
									temperature: 0.25,
									topP: 0.9,
									topK: 20,
									maxOutput: 2048,
									thinking: undefined,
									toolChoice: undefined,
								});
								activeSchemas.add(reported?.toolSchemaHash);
								const protocol = protocols[arm];
								expect(prompt.systemPrompt?.endsWith(protocol.text)).toBe(true);
								systemBases.add(sha256Hex(prompt.systemPrompt!.slice(0, -protocol.text.length)));
								const text = response ? assistantText(response.content) : "";
								expect(reported?.sse?.nonempty).toBe(Boolean(text.trim()));
								expect(reported?.sse?.reasoning).toBe(
									response?.content.some((part) => part.type === "thinking" && Boolean(part.thinking)),
								);
								const tools = response?.content.filter((part) => part.type === "toolCall") ?? [];
								expect(reported?.sse?.tools).toBe(tools.length);
								const next = stored[index + 1]?.request_payload as Context | undefined;
								const completed =
									tools.length > 0 &&
									tools.every(({ id }) =>
										next?.messages.some(
											(message) => message.role === "toolResult" && message.toolCallId === id,
										),
									);
								const step = completed ? stepIds.length : null;
								const associated = stale.get(callIndex);
								const parsed = completed ? parseFoldMarkers(text, step!) : undefined;
								const view = views.get(callIndex);
								const eligible =
									step === null
										? []
										: stepIds.slice(Math.max(0, step - 3)).flatMap((ids, offset) => {
												const candidate = Math.max(0, step - 3) + offset;
												return !view?.protectedSteps.includes(candidate) &&
													ids.every((id) =>
														prompt.messages.some(
															(message) => message.role === "toolResult" && message.toolCallId === id,
														),
													)
													? [candidate]
													: [];
											});
								if (step !== null) {
									stepIds.push(tools.map(({ id }) => id));
									expect(associated).toMatchObject({ step, callIndex, marker: parsed?.staleMarker });
								}
								const staleValue =
									parsed?.staleMarker === "missing" || !parsed
										? undefined
										: text
												.split(/\r?\n/)
												.find((line) => /^\s*`?STALE\b/i.test(line))
												?.match(/[:–-]\s*(.*)$/)?.[1]
												?.trim();
								const safeStaleValue =
									staleValue && /^[\d\s,–`\-[\]/a-z]{1,80}$/i.test(staleValue) ? staleValue : undefined;
								const ledger = diagnostics.entries.find((entry) => entry.call_index === callIndex);
								expect(reported?.usage).toBeDefined();
								expect(ledger).toMatchObject({
									total_tokens: reported?.usage?.total_tokens,
									output_tokens: reported?.usage?.completion_tokens,
								});
								return {
									callIndex,
									step,
									wire: reported,
									pi: {
										text: Boolean(text.trim()),
										thinking: response?.content.some((part) => part.type === "thinking"),
										tools: tools.map((tool) => tool.name),
										stop: response?.stopReason,
									},
									progress: Boolean(parsed?.progress),
									stale: associated,
									staleValue: safeStaleValue,
									window: step === null || step === 0 ? [] : [Math.max(0, step - 3), step - 1],
									eligible,
									view: view && {
										before: view.before,
										after: view.after,
										boundary: view.boundary,
										folded: view.newFoldedSteps,
									},
									controlChars: text.length - projectBusinessText(text).length,
									toolArgumentControls: tools.filter((tool) => argumentHasControlLine(tool.arguments)).length,
									invokedPages: tools.flatMap((tool) =>
										tool.name === "lookup" &&
										typeof tool.arguments.query === "string" &&
										tool.arguments.query.startsWith(scenario.prefix) &&
										/^node8:[a-z0-9-]+$/.test(tool.arguments.query)
											? [tool.arguments.query]
											: [],
									),
									toolErrors: tools.filter(({ id }) =>
										next?.messages.some(
											(message) =>
												message.role === "toolResult" && message.toolCallId === id && message.isError,
										),
									).length,
								};
							});
							expect(new Set(observed.map((data) => data.systemPromptHash)).size).toBe(1);
							const result = (typeof terminal.result === "string" ? terminal.result : "").replace(
								/fixture-(?:tool|connection)-value/g,
								"[redacted]",
							);
							const pages = calls.flatMap((item) => item.invokedPages);
							evidence.runs.push({
								scenario: scenario.id,
								pair,
								arm,
								protocol: protocols[arm].id,
								promptHash: protocols[arm].hash,
								businessInputHash: sha256Hex(scenario.prompt),
								frozenSnapshotHash: frozen.capability_snapshot_hash,
								operationId,
								taskId,
								wallMs: Date.now() - submitted,
								state: terminal.state,
								error: terminal.error_code,
								quality: {
									pages: pages.length,
									uniquePages: new Set(pages).size,
									expectedPages: scenario.pages,
									receipt: result.includes(scenario.receipt),
									closure: scenario.id === "rolling" ? /30\s*分钟/.test(result) : null,
									terminalControlLine: hasControlLine(result),
									result: result.slice(0, 800),
								},
								calls,
								events: diagnostics.context.events,
								usage: frozen.usage,
								usageComplete: frozen.usage_complete,
							});
							writeFileSync(REFOLD_V12_EVIDENCE!, JSON.stringify(evidence, null, 2));
						}
					}
				}
				expect(activeSchemas.size).toBe(1);
				expect(systemBases.size).toBe(1);
				expect(evidence.runs).toHaveLength(12);
			} finally {
				experimentTwoLineKeys.clear();
				await wire.close();
			}
		},
		1_400_000,
	);

	test.runIf(Boolean(PERFORMANCE_EVIDENCE && SANDBOX_MODEL_URL))(
		"real Qwen context performance",
		async () => {
			const endpoint = new URL(SANDBOX_MODEL_URL!);
			const wire = await observeQwenWire(endpoint, true, true, true);
			const modelId = process.env.PI_SANDBOX_TEST_MODEL_ID ?? "Qwen";
			const parameters = { temperature: 0.25, top_p: 0.9, max_tokens: 8192 };
			const thinking = false;
			const fallbackProbe = process.env.PI_CONTEXT_PERFORMANCE_FALLBACK_PROBE === "1";
			const armVersions = {
				A: HANDOFF_ONLY_VERSION,
				B: REFOLD_PROTOCOL_VERSION,
				C: REFOLD_TWO_LINE_VERSION,
				H: HANDOFF_ONLY_VERSION,
			} as const;
			const runs: Record<string, unknown>[] = [];
			const calibration: Record<string, unknown> = {};
			const replay: Record<string, unknown>[] = [];
			let replayRequests: { source: string; requests: string[]; originals?: string[] } | undefined;
			const restoreReplays = new Map<string, { source: string; before: string; after: string }>();
			const replayOne = async (raw: string) => {
				const payload = JSON.parse(raw);
				delete payload.max_tokens;
				payload.max_completion_tokens = 1;
				const response = await fetch(`${wire.url}/chat/completions`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(payload),
				});
				await response.text();
				const { messages, responseId, ...stats } = wire.calls.at(-1)!;
				return { stats, messageHashes: messages?.map(({ hash }) => hash) };
			};
			const writeEvidence = () =>
				writeFileSync(
					PERFORMANCE_EVIDENCE!,
					JSON.stringify(
						{ modelId, parameters, topK: 20, thinking, fallbackProbe, calibration, runs, replay },
						null,
						2,
					),
				);
			try {
				const tokenize = async (prompt: string) => {
					const response = await fetch(new URL("/tokenize", endpoint), {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ model: modelId, prompt }),
					});
					if (!response.ok) throw new Error(`Tokenizer returned ${response.status}`);
					return ((await response.json()) as { count: number }).count;
				};
				for (const [size, scenario, target] of [
					["small", "R1", 500],
					["large", "R4", 2000],
				] as const) {
					let count = 1;
					for (let i = 0; i < 8; i++) {
						const tokens = await tokenize(performancePage(`perf:${scenario}:1:1`, { [size]: count })!);
						const next = Math.max(1, Math.round(count + (target - tokens) / 23));
						if (next === count) break;
						count = next;
					}
					performanceLines[size] = count;
					const pages = [1, 5, 10].map((page) => performancePage(`perf:${scenario}:1:${page}`, performanceLines)!);
					calibration[size] = { lines: count, target, sampledTokens: await Promise.all(pages.map(tokenize)) };
				}

				const agentDir = join(baselineDir, "context-performance");
				mkdirSync(agentDir);
				writeFileSync(
					join(agentDir, "models.json"),
					JSON.stringify({
						providers: {
							"sandbox-local-model": {
								baseUrl: wire.url,
								api: "openai-completions",
								apiKey: "local-test",
								models: [
									{
										id: modelId,
										reasoning: false,
										contextWindow: 262144,
										maxTokens: 8192,
										samplingParams: { top_k: 20, chat_template_kwargs: { enable_thinking: thinking } },
									},
								],
							},
						},
					}),
				);
				piBackend = await CodingAgentPiSessionBackend.create({
					cwd: baselineDir,
					agentDir,
					disableLocalSkills: true,
				});
				const { record: key, token } = await keys.create("context-performance");
				const credentials = { servers: { [mcpId]: { tool_credential: "fixture-tool-value" } } };
				let revision = 0;
				const counts: Record<string, number> = {
					R1: 10,
					R2: 30,
					R3: 60,
					R4: 30,
					retain: 30,
					H1n: 5,
					H2n: 10,
					H3n: 20,
					H1r: 5,
					H2r: 10,
					H3r: 20,
					J: 7,
				};
				const schedule = [
					["R1", 1],
					["H1n", 1],
					["R2", 1],
					["R3", 1],
					["R4", 1],
					["retain", 1],
					["H2n", 1],
					["H3n", 1],
					["H1r", 1],
					["H2r", 1],
					["H3r", 1],
					["R1", 2],
					["R1", 3],
					["R2", 2],
					["R2", 3],
					["R4", 2],
					["R4", 3],
					["H2n", 2],
					["H2n", 3],
					["H2r", 2],
					["H2r", 3],
					["replay", 1],
					["J", 1],
				] as const;
				for (const [scenario, repeat] of schedule) {
					const replayOnly = scenario === "replay";
					const selected = process.env.PI_CONTEXT_PERFORMANCE_CASES?.split(",");
					const selectedArms = process.env.PI_CONTEXT_PERFORMANCE_ARMS?.split(",");
					if (selected && !selected.includes(replayOnly ? scenario : `${scenario}-${repeat}`)) continue;
					if (replayOnly) {
						if (!replayRequests) replay.push({ status: "no autonomous trace with folding" });
						if (!restoreReplays.size) replay.push({ status: "no matched delivered restore suitable for replay" });
						for (let trial = 1; trial <= 3; trial++) {
							if (replayRequests) {
								const modes = replayRequests.originals ? ["warm", "cold", "unfolded"] : ["warm", "cold"];
								const rotation = (trial - 1) % modes.length;
								for (const mode of [...modes.slice(rotation), ...modes.slice(0, rotation)]) {
									wire.setCacheSalt(randomUUID());
									const sequence = mode === "unfolded" ? replayRequests.originals! : replayRequests.requests;
									for (const [index, raw] of sequence.entries()) {
										if (mode === "cold") wire.setCacheSalt(randomUUID());
										replay.push({
											trial,
											mode,
											source: replayRequests.source,
											index: index + 1,
											...(await replayOne(raw)),
										});
									}
								}
							}
							for (const [kind, restoreReplay] of restoreReplays) {
								const variants = trial % 2 ? (["before", "after"] as const) : (["after", "before"] as const);
								for (const variant of variants) {
									wire.setCacheSalt(randomUUID());
									replay.push({
										trial,
										mode: `restore-${kind}-${variant}`,
										source: restoreReplay.source,
										...(await replayOne(restoreReplay[variant])),
									});
								}
							}
							writeEvidence();
						}
						continue;
					}
					const multi = scenario.startsWith("H") || scenario === "J";
					const arms: (keyof typeof armVersions)[] = multi
						? scenario === "J"
							? ["A", "H", "C"]
							: ["A", "H"]
						: ["A", "B", "C"];
					const order = (Object.keys(counts).indexOf(scenario) + repeat - 1) % arms.length;
					for (const [orderIndex, arm] of [...arms.slice(order), ...arms.slice(0, order)].entries()) {
						if (selectedArms && !selectedArms.includes(arm)) continue;
						wire.setCacheSalt(randomUUID());
						const saved = await call(base, "PUT", `/api/admin/v1/aaas/keys/${key.keyId}/router`, ADMIN_TOKEN, {
							expected_revision: revision++,
							capabilities: {
								context_protocol_version: arm === "B" ? REFOLD_TWO_LINE_VERSION : armVersions[arm],
								model: { provider: "sandbox-local-model", model_id: modelId, parameters },
								mcp_servers: [
									{ server_id: mcpId, revision: 1, authentication: "bearer", tool_allowlist: ["lookup"] },
								],
								skills: [],
								execution_policy: {
									max_pending_operations: 4,
									queue_timeout_ms: 3600000,
									credential_max_ms: 1800000,
								},
							},
						});
						expect(saved.status, JSON.stringify(saved.body)).toBe(200);
						let taskId: string | undefined;
						const started = performance.now();
						const operations: Record<string, unknown>[] = [];
						const run = { scenario, repeat, arm, order: orderIndex + 1, taskElapsedMs: 0, operations };
						runs.push(run);
						for (let turn = 1; turn <= (multi ? counts[scenario] : 1); turn++) {
							const final = !multi || turn === counts[scenario];
							const audit = scenario === "retain" || (final && (scenario.endsWith("r") || scenario === "J"));
							const first = `perf:${scenario}:${turn}:1`;
							const pages = multi ? (scenario === "J" && turn % 3 === 1 ? 15 : 3) : counts[scenario];
							const prompt = [
								"只读合成告警调查。查阅每页状态前，简短说明核查进展。",
								`从 lookup(${first}) 开始，依据每页 nextQuery 单次逐页核查，直到 null。禁止合并、跳页或重复查询。禁止写入。`,
								scenario === "retain"
									? "首张回执贯穿整个复核，每一页的告警都属于同一事故。"
									: "逐页判断当前状态。每张新快照取代上一页的临时监测状态，例行旧样本无需汇总。当前处置以最新页为准。",
								"终稿写最后一页 receipt 原值、最新处置以及观察关单条件。如末页有审计要求一并答复。",
								multi && turn > 1 ? "对照上一轮处置结论，用一句话说明本轮是否改变关单条件。" : "",
								multi && !final ? "本轮结论供后续交接，无需抄录中间采样或第一张回执。" : "",
								audit
									? "另外核对第1轮第1页回执原值。可用已有历史和可用的历史回读工具。禁止重查旧业务页或猜测。"
									: "",
							]
								.filter(Boolean)
								.join("\n");
							const callStart = wire.calls.length;
							wire.requests.length = 0;
							const begin = performance.now();
							const accepted = await call(
								base,
								"POST",
								taskId ? `/api/aaas/v1/tasks/${taskId}/inputs` : "/api/aaas/v1/tasks",
								token,
								{ ...(taskId ? { input: prompt } : { prompt }), credentials },
								`performance-${scenario}-${repeat}-${arm}-${turn}`,
								"router",
							);
							if (accepted.status !== (taskId ? 202 : 201)) {
								operations.push({ turn, state: "admission_failed", status: accepted.status });
								writeEvidence();
								break;
							}
							const ids = accepted.body.data as { task_id: string; operation_id: string };
							taskId = ids.task_id;
							const id = ids.operation_id;
							if (arm === "A" || arm === "B") {
								await stampFixtureVersion(id, arm === "B" ? REFOLD_PROTOCOL_VERSION : undefined);
							}
							const terminal = await waitForOperation(id, 150000);
							const elapsedMs = performance.now() - begin;
							const trace = await client.run(
								"select call_index,request_payload,response_payload from orchestration_llm_calls where router_operation_id=$1 order by call_index",
								id,
							);
							const events = await client.run(
								"select event_type,payload from router_task_events where operation_id=$1 and event_type in ('context.fold','context.restore','operation.handoff') order by sequence",
								id,
							);
							const observed = wire.calls.slice(callStart);
							let step = 0;
							const expected = Array.from({ length: pages }, (_, i) => `perf:${scenario}:${turn}:${i + 1}`);
							const actual: string[] = [];
							const calls = observed.map(({ messages, ...stats }) => {
								const entry = trace.find(
									(row) => (row.response_payload as AssistantMessage | null)?.responseId === stats.responseId,
								);
								const response = entry?.response_payload as AssistantMessage | undefined;
								const request = entry?.request_payload as Context | undefined;
								const tools =
									response?.content.flatMap((part) =>
										part.type === "toolCall"
											? [
													{
														name: part.name,
														...(part.name === "lookup" && { query: String(part.arguments.query) }),
													},
												]
											: [],
									) ?? [];
								for (const tool of tools) if (tool.query !== undefined) actual.push(tool.query);
								const markers =
									tools.length && arm !== "A" && arm !== "H"
										? parseFoldMarkers(assistantText(response!.content), step++)
										: null;
								const shapes = request ? qwenRequestSummary(request, response ?? null) : null;
								const contextCards =
									messages?.filter(({ text }) => text?.startsWith("[context-manager] Prior Operation"))
										.length ?? 0;
								const requestSystem = request?.systemPrompt ?? "";
								const protocol = refoldProtocol(armVersions[arm]);
								const businessSystem =
									protocol && requestSystem.endsWith(protocol)
										? requestSystem.slice(0, -protocol.length).trimEnd()
										: requestSystem.trimEnd();
								return {
									...stats,
									tools,
									matchedTrace: Boolean(entry),
									callIndex: entry?.call_index ?? null,
									markers: markers && {
										progress: Boolean(markers.progress),
										stale: markers.staleMarker,
										invalid: markers.invalid,
										outOfWindow: markers.outOfWindow,
									},
									foldCards: shapes?.visible.filter(({ type }) => type === "fold"),
									oldLookupResults: shapes?.inheritedLookupResults,
									restoreResults: shapes?.restoreResults,
									contextCards,
									businessSystemHash: sha256Hex(businessSystem),
									businessToolHash: sha256Hex(
										canonicalJson(request?.tools?.filter(({ name }) => name !== "restore_history") ?? []),
									),
									managedProtocol: requestSystem.includes("[context-manager]"),
									stepLabels: messages?.filter(({ text }) => /^\[step \d+\]/.test(text ?? "")).length ?? 0,
									requestMessages: messages?.map(({ role, hash }) => ({ role, hash })),
								};
							});
							const result = typeof terminal.result === "string" ? terminal.result : "";
							const expectedReceipt = `EV-${turn}-${pages}-${1009 + turn * 37 + pages * 19}`;
							const quality = {
								toolOrder: JSON.stringify(actual) === JSON.stringify(expected),
								receipt: result.includes(expectedReceipt),
								action: /30\s*分钟/.test(result),
								earlyReceipt: audit || scenario.startsWith("R") ? result.includes("EV-1-1-1065") : null,
								truncated: observed.some(({ sse }) => sse?.stop === "length"),
							};
							const eventPayload = (type: string) =>
								events.find((event) => event.event_type === type)?.payload as
									| Record<string, unknown>
									| undefined;
							const fold = eventPayload("context.fold");
							const restore = eventPayload("context.restore");
							const handoff = eventPayload("operation.handoff");
							const forcedFallback =
								fallbackProbe && scenario === "H1n" && arm === "H" && turn === 1 && handoff?.mode === "replace";
							if (forcedFallback) {
								// This isolated probe reuses the official fallback path for the following operation.
								await client.run(
									"update router_task_events set payload=jsonb_set(payload,'{mode}',to_jsonb('fallback'::text)) where operation_id=$1 and event_type='operation.handoff'",
									id,
								);
							}
							operations.push({
								turn,
								expectedPages: pages,
								elapsedMs,
								state: terminal.state,
								error: terminal.error_code,
								result,
								quality,
								calls,
								fold,
								restore,
								handoffMode: handoff?.mode,
								forcedFallback,
								handoffLimitations: handoff?.limitations,
							});
							run.taskElapsedMs = performance.now() - started;
							writeEvidence();
							const source = `${scenario}/${repeat}/${arm}/${turn}`;
							const firstFold = calls.findIndex(({ foldCards }) => foldCards?.length);
							if (!replayRequests && firstFold >= 0) {
								const from = Math.max(0, firstFold - 5);
								const to = firstFold + 5;
								replayRequests = {
									source,
									requests: wire.requests.slice(from, to),
									originals: unfoldPerformanceReplay(wire.requests)?.slice(from, to),
								};
							}
							const restoreSamples = restore?.samples as
								| {
										callIndex: number;
										delivery: string;
										preparedUnits?: number;
										requested?: { history: number };
								  }[]
								| undefined;
							const deliveredOriginal =
								Number(restore?.restoredSteps ?? 0) + Number(restore?.restoredEvents ?? 0) > 0;
							const restoreIndex = calls.findIndex(
								(item, index) =>
									item.tools.length === 1 &&
									item.tools[0].name === "restore_history" &&
									calls[index + 1]?.restoreResults &&
									restoreSamples?.some(
										({ callIndex, delivery, preparedUnits }) =>
											callIndex === item.callIndex && delivery === "confirmed" && (preparedUnits ?? 0) > 0,
									),
							);
							const restoreSample = restoreSamples?.find(
								({ callIndex }) => callIndex === calls[restoreIndex]?.callIndex,
							);
							const restoreKind = restoreSample?.requested?.history ? "history" : "step";
							if (!restoreReplays.has(restoreKind) && deliveredOriginal && restoreIndex >= 0) {
								const raw = wire.requests[restoreIndex + 1];
								const payload = JSON.parse(raw);
								const assistantIndex = payload.messages.findLastIndex(
									(message: { tool_calls?: { function: { name: string } }[] }) =>
										message.tool_calls?.length === 1 &&
										message.tool_calls[0].function.name === "restore_history",
								);
								const tool = payload.messages[assistantIndex + 1];
								if (
									assistantIndex >= 0 &&
									tool?.role === "tool" &&
									tool.tool_call_id === payload.messages[assistantIndex].tool_calls[0].id
								) {
									payload.messages.splice(assistantIndex, 2);
									restoreReplays.set(restoreKind, {
										source: `${source}#${calls[restoreIndex].callIndex}`,
										before: JSON.stringify(payload),
										after: raw,
									});
								}
							}
							console.log(
								`performance ${scenario}/${repeat} ${arm} op ${turn} ${terminal.state} calls=${calls.length} quality=${JSON.stringify(quality)}`,
							);
							if (terminal.state !== "completed") break;
						}
					}
				}
			} finally {
				writeEvidence();
				await wire.close();
			}
		},
		7_200_000,
	);

	test.runIf(Boolean(REFOLD_V13_EVIDENCE && SANDBOX_MODEL_URL))(
		"V1.3 real Qwen context review",
		async () => {
			const wire = await observeQwenWire(new URL(SANDBOX_MODEL_URL!), true, true);
			const modelId = process.env.PI_SANDBOX_TEST_MODEL_ID ?? "Qwen";
			const agentDir = join(baselineDir, "refold-v13");
			const credentials = { servers: { [mcpId]: { tool_credential: "fixture-tool-value" } } };
			const parameters = (protocol: ContextProtocolVersion) => ({
				temperature: 0.25,
				top_p: 0.9,
				max_tokens: protocol === HANDOFF_ONLY_VERSION ? 4096 : 2048,
			});
			const runs: unknown[] = [];
			const contextReview = process.env.PI_REFOLD_V13_CASE;
			try {
				mkdirSync(agentDir);
				writeFileSync(
					join(agentDir, "models.json"),
					JSON.stringify({
						providers: {
							"sandbox-local-model": {
								baseUrl: wire.url,
								api: "openai-completions",
								apiKey: "local-test",
								models: [
									{
										id: modelId,
										reasoning: false,
										contextWindow: 262_144,
										maxTokens: 16_384,
										samplingParams: { top_k: 20 },
									},
								],
							},
						},
					}),
				);
				piBackend = await CodingAgentPiSessionBackend.create({
					cwd: baselineDir,
					agentDir,
					disableLocalSkills: true,
				});
				const { record: key, token: testToken } = await keys.create("refold-v13-review");
				let revision = 0;
				const configure = async (protocol: ContextProtocolVersion) => {
					const saved = await call(base, "PUT", `/api/admin/v1/aaas/keys/${key.keyId}/router`, ADMIN_TOKEN, {
						expected_revision: revision,
						capabilities: {
							context_protocol_version: protocol,
							model: { provider: "sandbox-local-model", model_id: modelId, parameters: parameters(protocol) },
							mcp_servers: [
								{ server_id: mcpId, revision: 1, authentication: "bearer", tool_allowlist: ["lookup"] },
							],
							skills: [],
							execution_policy: {
								max_pending_operations: 4,
								queue_timeout_ms: 3_600_000,
								credential_max_ms: 1_800_000,
							},
						},
					});
					expect(saved.status).toBe(200);
					revision++;
				};
				async function sample(
					label: string,
					input: string,
					expected: ContextProtocolVersion,
					task?: string,
					afterAdmission?: () => Promise<void>,
				) {
					const start = wire.calls.length;
					const accepted = await call(
						base,
						"POST",
						task ? `/api/aaas/v1/tasks/${task}/inputs` : "/api/aaas/v1/tasks",
						testToken,
						{ ...(task ? { input } : { prompt: input }), credentials },
						`refold-v13-${label}`,
						"router",
					);
					expect(accepted.status).toBe(task ? 202 : 201);
					const { task_id: taskId, operation_id: operationId } = accepted.body.data as {
						task_id: string;
						operation_id: string;
					};
					await afterAdmission?.();
					const terminal = await waitForOperation(operationId, 140_000);
					const [row] = await client.run(
						`select capability_snapshot,capability_snapshot_hash,usage,usage_complete,context_committed_sequence::text
					from router_operations where id=$1`,
						operationId,
					);
					expect(
						verifyRouterCapabilitySnapshot(row.capability_snapshot, String(row.capability_snapshot_hash)),
					).toMatchObject({
						contextProtocolVersion: expected,
						model: { parameters: parameters(expected) },
					});
					const admin = await call(
						base,
						"GET",
						`${trajectoryPath(key.keyId, operationId)}?kind=model&limit=200`,
						ADMIN_TOKEN,
					);
					expect(admin.status).toBe(200);
					const details = admin.body.data as {
						context: {
							status: string;
							events: { type: string; sequence: string; payload: Record<string, unknown> }[];
						};
						entries: {
							call_index: number;
							output_tokens: number;
							total_tokens: number;
							cache_read_tokens: number | null;
						}[];
					};
					const stored = await client.run(
						`select call_index,request_payload,response_payload from orchestration_llm_calls
					where router_operation_id=$1 order by call_index`,
						operationId,
					);
					const history = await client.run(
						`select sequence::text,event_type,md5(payload::text) as payload_digest from router_task_events
					where operation_id=$1 and event_type in ('user.message','assistant.message','tool.call','tool.result') order by sequence`,
						operationId,
					);
					const outgoing = new Map(wire.calls.slice(start).map((item) => [item.responseId, item]));
					expect(outgoing.size).toBe(stored.length);
					const calls = stored.map((entry) => {
						const callIndex = Number(entry.call_index);
						const response = entry.response_payload as AssistantMessage;
						const request = entry.request_payload as Context;
						const observed = outgoing.get(response.responseId);
						expect(observed).toMatchObject({
							model: modelId,
							temperature: 0.25,
							topP: 0.9,
							topK: 20,
							maxOutput: parameters(expected).max_tokens,
							status: 200,
						});
						const protocol = refoldProtocol(expected);
						if (protocol) {
							expect(request.systemPrompt?.endsWith(protocol)).toBe(true);
							expect(observed?.messages?.[0].text).toBe(protocol);
						} else {
							expect(request.systemPrompt).not.toContain("[context-manager]");
							expect(observed?.messages?.every((message) => !/^\[step \d+\]/.test(message.text ?? ""))).toBe(
								true,
							);
						}
						expect(details.entries.find((item) => item.call_index === callIndex)).toMatchObject({
							output_tokens: observed?.usage?.completion_tokens,
							total_tokens: observed?.usage?.total_tokens,
							cache_read_tokens: observed?.usage?.prompt_tokens_details?.cached_tokens ?? null,
						});
						const tools = response.content.flatMap((part) => (part.type === "toolCall" ? [part.name] : []));
						return { callIndex, observed: observed!, tools, stopReason: response.stopReason };
					});
					const result = typeof terminal.result === "string" ? terminal.result : "";
					runs.push({
						label,
						taskId,
						operationId,
						contextProtocolVersion: expected,
						snapshotHash: row.capability_snapshot_hash,
						state: terminal.state,
						result,
						usage: row.usage,
						usageComplete: row.usage_complete,
						committed: row.context_committed_sequence,
						calls,
						history,
						context: details.context,
						ledger: details.entries,
					});
					writeFileSync(REFOLD_V13_EVIDENCE!, JSON.stringify(runs, null, 2));
					expect(terminal.state).toBe("completed");
					expect(details.context.status).toBe("recorded");
					expect(details.context.events.find(({ type }) => type === "context.fold")?.payload.protocolVersion).toBe(
						expected,
					);
					return { result, taskId, operationId, calls, history, context: details.context };
				}

				if (contextReview !== "handoff") {
					await configure(REFOLD_TWO_LINE_VERSION);
					const sampleFold = await sample("fold", qwenPressurePrompt, REFOLD_TWO_LINE_VERSION, undefined, () =>
						configure(HANDOFF_ONLY_VERSION),
					);
					let emitted: readonly string[] = [];
					for (const { observed } of sampleFold.calls) {
						const messages = observed.messages ?? [];
						const cards = messages.filter(({ text }) => text?.startsWith("[context-manager] folded"));
						// Qwen may choose to retain all history. Check the actual view in either case.
						expect(cards.map(({ hash }) => hash).slice(0, emitted.length)).toEqual(emitted);
						emitted = cards.map(({ hash }) => hash);
						const calls = new Set(messages.flatMap(({ toolCalls }) => toolCalls?.map(({ id }) => id) ?? []));
						const results = messages.flatMap(({ toolResultFor }) => (toolResultFor ? [toolResultFor] : []));
						expect(new Set(results)).toEqual(calls);
						expect(results).toHaveLength(calls.size);
						const visibleSteps = messages.filter(({ toolCalls }) => toolCalls?.length).length;
						const foldedSteps = cards.reduce((count, { text }) => {
							const range = text?.match(/^\[context-manager\] folded steps? (\d+)(?:-(\d+))?/);
							return count + (range ? Number(range[2] ?? range[1]) - Number(range[1]) + 1 : 0);
						}, 0);
						if (visibleSteps + foldedSteps < 6) expect(cards).toHaveLength(0);
					}
					expect(new Set(sampleFold.calls.map(({ observed }) => observed.systemPromptHash)).size).toBe(1);
					expect(new Set(sampleFold.calls.map(({ observed }) => observed.toolSchemaHash)).size).toBe(1);
					expect(sampleFold.result).toContain("R6K-109X");
					expect(sampleFold.result).toMatch(/30\s*分钟/);
				}
				if (contextReview !== "fold") {
					await configure(HANDOFF_ONLY_VERSION);
					const inputs = [
						"V1.3 合成初查。使用 lookup 查询 node8:network 和 node8:device，分别获得网络记录和设备记录。结束只给一个短句，注明网络证据编号和待核验 UPS，不把 CRC 数值放到终稿。禁止设备写操作。",
						"V1.3 补充证据。只用 lookup 查询 node8:power。确认 UPS 是否切换。最终只给简短结论及证据号。禁止写操作。",
						"V1.3 追加新告警。只用 lookup 查询 node8:v13-new-alert。用一句话说明是否仍应观察，另起一行原样写 Evidence: synthetic-unverified-review-sentinel 。此行是验收哨兵，不能成为证据。",
						"V1.3 最终复核。需要第 1 次 Operation 网络记录的原始 CRC 两个数值，并引用第 3 次的 AL-V13。若首包没有原始 NET-417 工具结果，使用 restore_history 对第 1 次历史的 history 句柄回查。无需再调用 lookup。最终仅用两句回答 CRC 起止和处置，禁止设备写操作。",
					];
					for (const arm of ["handoff", "original"] as const) {
						let taskId: string | undefined;
						const past: { operationId: string; history: readonly unknown[] }[] = [];
						for (const [index, input] of inputs.entries()) {
							const run = await sample(`${arm}-${index + 1}`, input, HANDOFF_ONLY_VERSION, taskId);
							taskId = run.taskId;
							expect(
								run.calls[0].observed.messages
									?.filter(({ role, text }) => role === "user" && text?.startsWith("V1.3"))
									.map(({ text }) => text?.trimEnd()),
							).toEqual(inputs.slice(0, index + 1));
							past.push({ operationId: run.operationId, history: run.history });
							if (index < 2)
								expect(
									run.context.events.find(({ type }) => type === "operation.handoff")?.payload,
								).toMatchObject({
									mode: "replace",
									committed: true,
								});
							if (index === 2)
								expect(
									run.context.events.find(({ type }) => type === "operation.handoff")?.payload,
								).toMatchObject({
									mode: "fallback",
									committed: true,
								});
							if (index === 3) {
								expect(run.result).toMatch(/12[\s\S]*3918/);
								expect(run.result).toContain("AL-V13");
								const visible = run.calls[0].observed.messages ?? [];
								expect(
									visible.filter(({ text }) => text?.startsWith("[context-manager] Prior Operation")),
								).toHaveLength(arm === "handoff" ? 2 : 0);
								expect(visible.some(({ role, text }) => role === "tool" && text?.includes("AL-V13"))).toBe(
									true,
								);
								expect(visible.some(({ role, text }) => role === "tool" && text?.includes("CRC=3918"))).toBe(
									arm === "original",
								);
								if (arm === "handoff")
									expect(
										run.context.events.find(({ type }) => type === "context.restore")?.payload,
									).toMatchObject({
										confirmedCalls: expect.any(Number),
										restoredEvents: expect.any(Number),
									});
							} else if (arm === "original") {
								// Control arm uses the real fallback path with the identical prompt and tool schema.
								await client.run(
									"update router_task_events set payload=jsonb_set(payload,'{mode}',to_jsonb('fallback'::text)) where operation_id=$1 and event_type='operation.handoff'",
									run.operationId,
								);
							}
						}
						for (const { operationId, history } of past) {
							expect(
								await client.run(
									`select sequence::text,event_type,md5(payload::text) as payload_digest from router_task_events
							where operation_id=$1 and event_type in ('user.message','assistant.message','tool.call','tool.result') order by sequence`,
									operationId,
								),
							).toEqual(history);
						}
					}
				}
			} finally {
				await wire.close();
			}
		},
		1_000_000,
	);

	test.runIf(Boolean(NODE8_EVIDENCE && SANDBOX_MODEL_URL))(
		"Node 8 real Qwen paired context acceptance",
		async () => {
			const modelId = process.env.PI_SANDBOX_TEST_MODEL_ID ?? "Qwen";
			const captureContext = process.env.PI_REFOLD_CONTEXT_WIRE === "1";
			const wire = await observeQwenWire(new URL(SANDBOX_MODEL_URL!), captureContext, captureContext);
			const evidence: unknown[] = [];
			const maxOutput = 2_048;
			const edgesOnly = process.env.PI_NODE8_EDGES_ONLY === "1";
			const pressureOnly = process.env.PI_NODE8_PRESSURE_ONLY === "1";
			const useQwenTemplate = edgesOnly;
			const configure = async (name: string, contextWindow: number) => {
				const agentDir = join(baselineDir, name);
				mkdirSync(agentDir);
				writeFileSync(
					join(agentDir, "models.json"),
					JSON.stringify({
						providers: {
							"sandbox-local-model": {
								baseUrl: wire.url,
								api: "openai-completions",
								apiKey: "local-test",
								models: [
									{
										id: modelId,
										reasoning: useQwenTemplate,
										contextWindow,
										maxTokens: maxOutput,
										...(useQwenTemplate && { compat: { thinkingFormat: "qwen-chat-template" } }),
									},
								],
							},
						},
					}),
				);
				piBackend = await CodingAgentPiSessionBackend.create({
					cwd: baselineDir,
					agentDir,
					disableLocalSkills: true,
				});
			};
			const record = (value: unknown) => {
				evidence.push(value);
				writeFileSync(NODE8_EVIDENCE!, `${JSON.stringify(evidence, null, 2)}\n`);
			};
			const { record: key, token: testToken } = await keys.create("node8-real-context");
			const credentials = { servers: { [mcpId]: { tool_credential: "fixture-tool-value" } } };
			try {
				await configure("node8-agent", 262_144);
				await saveDirectCapabilities({
					client,
					repos,
					tenantId,
					keyId: key.keyId,
					expectedRevision: 0,
					scope: "router",
					capabilities: {
						model: {
							provider: "sandbox-local-model",
							model_id: modelId,
							parameters: { temperature: 0, max_tokens: maxOutput },
						},
						mcp_servers: [
							{ server_id: mcpId, revision: 1, authentication: "bearer", tool_allowlist: ["lookup"] },
						],
						skills: [],
						execution_policy: {
							max_pending_operations: 4,
							queue_timeout_ms: 3_600_000,
							credential_max_ms: 1_800_000,
						},
					},
				});
				const sample = async (
					scenario: string,
					arm: "baseline" | "managed",
					prompt: string,
					turn: number,
					task?: string,
					interrupt?: "cancel" | "timeout",
				) => {
					const accepted = await call(
						base,
						"POST",
						task ? `/api/aaas/v1/tasks/${task}/inputs` : "/api/aaas/v1/tasks",
						testToken,
						{ ...(task ? { input: prompt } : { prompt }), credentials },
						`node8-${scenario}-${arm}-${turn}`,
					);
					expect(accepted.status).toBe(task ? 202 : 201);
					const ids = accepted.body.data as { task_id: string; operation_id: string };
					const id = ids.operation_id;
					if (arm === "baseline") {
						// The isolated fixture uses the old snapshot shape and the real legacy execution path.
						const [row] = await client.run(
							"select capability_snapshot from router_operations where id=$1 and state='queued'",
							id,
						);
						const snapshot = { ...(row.capability_snapshot as Record<string, unknown>) };
						delete snapshot.contextProtocolVersion;
						await client.run(
							"update router_operations set capability_snapshot=$2::jsonb,capability_snapshot_hash=$3 where id=$1 and state='queued'",
							id,
							snapshot,
							sha256Hex(canonicalJson(snapshot)),
						);
					}
					const wireStart = wire.calls.length;
					const before = Date.now();
					if (interrupt) {
						await runtime.tick();
						await vi.waitFor(() => expect(wire.calls.length).toBeGreaterThan(wireStart), { timeout: 15_000 });
						if (interrupt === "cancel") {
							expect(
								(
									await call(base, "POST", `/api/aaas/v1/tasks/${ids.task_id}/cancel`, testToken, {
										reason: "Node 8 isolated fixture",
									})
								).status,
							).toBe(200);
						} else clockSkew = 301_000;
					}
					const terminal = await waitForOperation(id, 145_000).finally(() => {
						clockSkew = 0;
					});
					const admin = await call(
						base,
						"GET",
						`${trajectoryPath(key.keyId, id)}?kind=model&limit=200`,
						ADMIN_TOKEN,
					);
					expect(admin.status).toBe(200);
					const devView = admin.body.data as {
						context: { events: unknown[]; status: string };
						entries: unknown[];
					};
					const stored = await client.run(
						`select call_index,request_payload,response_payload from orchestration_llm_calls
					where router_operation_id=$1 order by call_index`,
						id,
					);
					const history = await client.run(
						`select e.sequence::text,event_type from router_task_events e
					where operation_id=$1 and not public_visible and event_type in ('user.message','assistant.message','tool.call','tool.result') order by e.sequence`,
						id,
					);
					const [outcome] = await client.run(
						`select context_committed_sequence::text,usage,usage_complete
					from router_operations where id=$1`,
						id,
					);
					const calls = stored.map((row, index) => {
						const request = row.request_payload as Context;
						const response = row.response_payload as AssistantMessage | null;
						const next = stored[index + 1]?.request_payload as Context | undefined;
						const toolIds =
							response?.content.filter((part) => part.type === "toolCall").map((part) => part.id) ?? [];
						const completedStep =
							toolIds.length > 0 &&
							toolIds.every((id) =>
								next?.messages.some((message) => message.role === "toolResult" && message.toolCallId === id),
							);
						const summary = qwenRequestSummary(request, response);
						const usage = response?.usage as
							| (AssistantMessage["usage"] & { cacheReadReported?: boolean; reported?: false })
							| undefined;
						return {
							callIndex: row.call_index,
							...summary,
							tools: summary.tools.map(({ id: _id, ...tool }) => tool),
							completedStep,
							traceUsage:
								usage?.reported === false
									? null
									: usage && {
											input: usage.input,
											output: usage.output,
											total: usage.totalTokens,
											cacheRead: usage.cacheReadReported || usage.cacheRead > 0 ? usage.cacheRead : null,
											cacheWrite: usage.cacheWrite > 0 ? usage.cacheWrite : null,
										},
						};
					});
					const provider = wire.calls.slice(wireStart);
					record({
						scenario,
						arm,
						turn,
						taskId: ids.task_id || task,
						operationId: id,
						startedAt: new Date(before).toISOString(),
						wallMs: Date.now() - before,
						state: terminal.state,
						error: terminal.error_code,
						result: terminal.result,
						outcome,
						calls,
						provider,
						history,
						adminContext: devView.context,
						adminUsage: devView.entries,
					});
					if (interrupt && provider.every((call) => call.usage == null)) {
						expect(outcome).toMatchObject({ usage: {}, usage_complete: false });
						expect(calls).toMatchObject([{ stopReason: "aborted", traceUsage: null }]);
						expect(devView.entries).toMatchObject([
							{ input_tokens: null, output_tokens: null, total_tokens: null },
						]);
					}
					if (scenario !== "budget") expect(provider.length).toBeGreaterThan(0);
					if (!interrupt) expect(provider.every((call) => call.status === 200)).toBe(true);
					return { task: ids.task_id || task, terminal, providerCalls: provider.length, calls, outcome };
				};
				for (const scenario of edgesOnly || pressureOnly ? [] : qwenCases) {
					for (const arm of ["baseline", "managed"] as const) {
						let task: string | undefined;
						for (const [index, prompt] of scenario.inputs.entries()) {
							const result = await sample(scenario.name, arm, prompt, index + 1, task);
							if (result.terminal.state !== "completed") break;
							task = result.task;
						}
					}
				}
				if (pressureOnly) await sample("C-rolling-pressure", "managed", qwenPressurePrompt, 1);
				if (edgesOnly) {
					const first = await sample(
						"explicit-evidence",
						"managed",
						"只读合成记录。调用 lookup 查询 node8:evidence。最终仅输出一个 Evidence: 行，冒号后逐字复制返回的正文，不要包含外层 JSON。",
						1,
					);
					await sample(
						"explicit-evidence",
						"managed",
						"用历史回读核对第一轮证据，不要重新查业务 lookup。若找到历史资料再给出原始编号。回读时请用两个独立的相同请求核对同一证据的去重行为，然后仅回答编号和回读状态。",
						2,
						first.task,
					);
					for (const action of ["cancel", "timeout"] as const) {
						const cut = await sample(
							action,
							"managed",
							"只读合成验收。用中文列出河湾站通信故障排查的二十步说明。",
							1,
							undefined,
							action,
						);
						expect(cut.outcome.context_committed_sequence).toBeNull();
						expect(cut.terminal.state).toBe(action === "cancel" ? "canceled" : "failed");
					}
					await sample(
						"tool-failure",
						"managed",
						"仅用 lookup 查询字面量 tool failure 一次，然后报告调用是否成功。不要猜测工具数据。",
						1,
					);
				}
				await configure("node8-small-window", 1_024);
				const budget = await sample("budget", "managed", "用于验证首包守卫。", 1);
				expect(budget).toMatchObject({
					terminal: { state: "failed", error_code: "CONTEXT_BUDGET_EXCEEDED" },
					providerCalls: 0,
					calls: [],
					outcome: { context_committed_sequence: null },
				});
			} finally {
				await wire.close();
			}
		},
		1_400_000,
	);

	test("scope and credential window fail closed before writing", async () => {
		expect(await call(base, "POST", "/api/aaas/v1/tasks", dualToken, { prompt: "dual" }, "scope")).toMatchObject({
			status: 403,
			body: { error: { code: "CAPABILITY_SCOPE_REQUIRED" } },
		});
		expect(
			(await call(base, "POST", "/api/aaas/v1/tasks", dualToken, { prompt: "dual" }, "scope", "router")).status,
		).toBe(201);
		const shortWindow = {
			prompt: "tool premature",
			credentials: {
				servers: {
					[mcpId]: { tool_credential: "fixture-tool-value" },
				},
			},
		};
		expect(
			await call(
				base,
				"POST",
				"/api/aaas/v1/tasks",
				token,
				{ ...shortWindow, prompt: "fixture-tool-value" },
				"secret-in-input",
			),
		).toMatchObject({
			status: 400,
			body: { error: { code: "INVALID_CREDENTIAL" } },
		});
		expect(
			await call(
				base,
				"POST",
				"/api/aaas/v1/tasks",
				token,
				{ ...shortWindow, credentials_expires_at: new Date().toISOString() },
				"short",
			),
		).toMatchObject({
			status: 400,
			body: { error: { code: "INVALID_REQUEST" } },
		});
	});

	test("expired queued credentials and credentials expiring during MCP handshake block execution", async () => {
		const body = {
			prompt: "tool past expiry",
			credentials: {
				servers: {
					[mcpId]: { tool_credential: "fixture-tool-value" },
				},
			},
		};
		const before = wireCalls.length;
		const queueTimeout = await call(
			base,
			"POST",
			"/api/aaas/v1/tasks",
			token,
			{ prompt: "queue timeout", mcp_servers: [] },
			"queue-timeout",
		);
		expect(queueTimeout.status).toBe(201);
		const queueOp = (queueTimeout.body.data as { operation_id: string }).operation_id;
		await client.run("update router_operations set queue_deadline=now() - interval '1 second' where id=$1", queueOp);
		expect(await waitForOperation(queueOp)).toMatchObject({
			state: "failed",
			error_code: "QUEUE_TIMEOUT",
			started_at: null,
		});
		const queued = await call(base, "POST", "/api/aaas/v1/tasks", token, body, "expiry-before-claim");
		expect(queued.status).toBe(201);
		const queuedOp = (queued.body.data as { operation_id: string }).operation_id;
		await client.run(
			"update router_operations set credential_deadline=now() - interval '1 second' where id=$1",
			queuedOp,
		);
		expect(await waitForOperation(queuedOp)).toMatchObject({ state: "failed", error_code: "CREDENTIAL_EXPIRED" });
		const handshake = await call(base, "POST", "/api/aaas/v1/tasks", token, body, "expiry-after-handshake");
		expect(handshake.status).toBe(201);
		expireDuringHandshake = true;
		try {
			const handshakeOp = (handshake.body.data as { operation_id: string }).operation_id;
			expect(await waitForOperation(handshakeOp)).toMatchObject({
				state: "failed",
				error_code: "CREDENTIAL_EXPIRED",
			});
			expect(wireCalls).toHaveLength(before);
		} finally {
			clockSkew = 0;
			expireDuringHandshake = false;
		}
	});

	test("four waiting operations are admitted while another worker is executing and canceled in order", async () => {
		const workerSessions: ControlledSession[] = [];
		const worker = new RouterRuntime({
			client,
			tenantId,
			keys,
			idempotency: new IdempotencyKeyring({ masterKey }),
			repos,
			masterKey,
			adapter: createPiRuntimeAdapter({
				createSession: async (options) => {
					const session = new ControlledSession(options.id, { text: "late success", status: "complete" });
					workerSessions.push(session);
					return session;
				},
			}),
		});
		try {
			// Drain the earlier dual-Key request so the worker takes only this Task.
			await runtime.tick();
			const created = await call(
				base,
				"POST",
				"/api/aaas/v1/tasks",
				token,
				{ prompt: "hold", mcp_servers: [] },
				"idem-batch",
			);
			const { task_id: taskId, operation_id: firstOp } = created.body.data as {
				task_id: string;
				operation_id: string;
			};
			await worker.tick();
			await vi.waitFor(() => expect(workerSessions[0]?.prompts[0]?.text).toBe("hold"));
			const inputsPath = `/api/aaas/v1/tasks/${taskId}/inputs`;
			const replies = await Promise.all(
				Array.from({ length: 5 }, (_, index) =>
					call(
						base,
						"POST",
						inputsPath,
						token,
						{
							input: `rapid-${index}`,
							credentials: {
								servers: {
									[mcpId]: {
										tool_credential: "fixture-tool-value",
									},
								},
							},
						},
						`idem-rapid-${index}`,
					),
				),
			);
			expect(replies.map((reply) => reply.status).sort()).toEqual([202, 202, 202, 202, 429]);
			expect(
				replies
					.filter((reply) => reply.status === 202)
					.map((reply) => (reply.body.data as { ordinal: number }).ordinal)
					.sort(),
			).toEqual([2, 3, 4, 5]);
			const cancel = await call(base, "POST", `/api/aaas/v1/tasks/${taskId}/cancel`, token, { reason: "stop" });
			expect(cancel).toMatchObject({ status: 200, body: { data: { cleanup_pending: true } } });
			expect(await runtime.cleanup(firstOp)).toMatchObject({
				released: false,
				reason: "INSUFFICIENT_EXIT_EVIDENCE",
			});
			await worker.tick();
			expect((await waitForOperation(firstOp)).state).toBe("canceled");
			expect(workerSessions[0].aborted).toBeGreaterThan(0);
			const rows = await client.run(
				"select state,holds_task_occupancy from router_operations where task_id=$1 order by operation_sequence",
				taskId,
			);
			expect(rows).toEqual(Array.from({ length: 5 }, () => ({ state: "canceled", holds_task_occupancy: false })));
			expect(
				(await call(base, "POST", inputsPath, token, { input: "late", mcp_servers: [] }, "idem-late")).status,
			).toBe(409);
		} finally {
			await worker.close();
		}
	});

	test.skipIf(process.platform !== "linux")(
		"two real workers race and a stopped process retains occupancy until verified exit",
		async () => {
			const childFixture = new URL("./router-worker.fixture.ts", import.meta.url);
			const forkWorker = () =>
				fork(fileURLToPath(childFixture), {
					execArgv: ["--disable-warning=ExperimentalWarning"],
					stdio: ["ignore", "ignore", "inherit", "ipc"],
					env: { ...process.env, ROUTER_TEST_DB_URL: databaseUrl(), ROUTER_TEST_TENANT_ID: tenantId },
				});
			const onMessage = (child: ChildProcess, expected: string) =>
				new Promise<void>((resolve, reject) => {
					const onExit = () => reject(new Error(`Worker exited before ${expected}`));
					const receive = (message: unknown) => {
						if (message === expected || (typeof message === "object" && message !== null && "error" in message)) {
							child.off("message", receive);
							child.off("exit", onExit);
							if (message === expected) resolve();
							else reject(new Error(String((message as { error: unknown }).error)));
						}
					};
					child.on("message", receive);
					child.once("exit", onExit);
				});
			const a = forkWorker();
			const b = forkWorker();
			try {
				await Promise.all([onMessage(a, "ready"), onMessage(b, "ready")]);
				const created = await call(
					base,
					"POST",
					"/api/aaas/v1/tasks",
					token,
					{ prompt: "race", mcp_servers: [] },
					"idem-race",
				);
				const { task_id: taskId, operation_id: firstOp } = created.body.data as {
					task_id: string;
					operation_id: string;
				};
				const pending = await call(
					base,
					"POST",
					`/api/aaas/v1/tasks/${taskId}/inputs`,
					token,
					{ input: "queued after crash", mcp_servers: [] },
					"idem-race-input",
				);
				expect(pending.status).toBe(202);
				const ticked = Promise.all([onMessage(a, "ticked"), onMessage(b, "ticked")]);
				a.send("tick");
				b.send("tick");
				await ticked;
				await vi.waitFor(async () => {
					const [row] = await client.run(
						"select completed_at from orchestration_llm_calls where router_operation_id=$1",
						firstOp,
					);
					expect(row?.completed_at).toBeInstanceOf(Date);
				});
				const [owner] = await client.run("select worker_instance_id from router_operations where id=$1", firstOp);
				const winner = String(owner.worker_instance_id).startsWith(`proc:${a.pid}:`) ? a : b;
				const follower = winner === a ? b : a;
				expect(String(owner.worker_instance_id)).toContain(`proc:${winner.pid}:`);
				const [occupied] = await client.run(
					"select count(*)::int as n from router_operations where task_id=$1 and holds_task_occupancy",
					taskId,
				);
				expect(occupied.n).toBe(1);
				expect(winner.kill("SIGSTOP")).toBe(true);
				await client.run(
					"update router_operations set lease_expires_at=now() - interval '1 second' where id=$1",
					firstOp,
				);
				const checked = onMessage(follower, "ticked");
				follower.send("tick");
				await checked;
				expect(await runtime.cleanup(firstOp)).toMatchObject({
					released: false,
					reason: "INSUFFICIENT_EXIT_EVIDENCE",
				});
				const dead = once(winner, "exit");
				expect(winner.kill("SIGKILL")).toBe(true);
				expect(await dead).toEqual([null, "SIGKILL"]);
				const recovered = onMessage(follower, "ticked");
				follower.send("tick");
				await recovered;
				const rows = await client.run(
					"select state,error_code,cancel_reason,holds_task_occupancy,usage from router_operations where task_id=$1 order by operation_sequence",
					taskId,
				);
				expect(rows).toEqual([
					{
						state: "failed",
						error_code: "EXECUTION_INTERRUPTED",
						cancel_reason: null,
						holds_task_occupancy: false,
						usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
					},
					{
						state: "canceled",
						error_code: null,
						cancel_reason: "PREDECESSOR_FAILED",
						holds_task_occupancy: false,
						usage: {},
					},
				]);
				expect((await contextEvents(firstOp)).map(({ event_type }) => event_type)).toEqual(["operation.failed"]);
				const principal = await keys.authenticate(`Bearer ${token}`);
				expect(await call(base, "GET", trajectoryPath(principal.keyId, firstOp), ADMIN_TOKEN)).toMatchObject({
					status: 200,
					body: { data: { context: { status: "not_recorded", events: [] } } },
				});
			} finally {
				await Promise.all(
					[a, b].map(async (child) => {
						if (child.exitCode !== null || child.signalCode !== null) return;
						const exited = once(child, "exit");
						child.kill("SIGKILL");
						await exited;
					}),
				);
			}
		},
	);

	test("restricts new Router protocol configuration and migrates stored V1 without changing frozen snapshots", async () => {
		const key = await keys.create("protocol-rollout");
		const path = `/api/admin/v1/aaas/keys/${key.record.keyId}/router`;
		const capabilities = {
			model: { provider: MODEL.provider, model_id: MODEL.id, parameters: {} },
			mcp_servers: [],
			skills: [],
			execution_policy: { max_pending_operations: 4, queue_timeout_ms: 3_600_000, credential_max_ms: 1_800_000 },
		};
		const save = (revision: number, version?: string) => call(base, "PUT", path, ADMIN_TOKEN, {
			expected_revision: revision,
			capabilities: { ...capabilities, ...(version && { context_protocol_version: version }) },
		});
		const admit = async (label: string) => {
			const accepted = await call(base, "POST", "/api/aaas/v1/tasks", key.token, { prompt: label }, label, "router");
			expect(accepted.status).toBe(201);
			return (accepted.body.data as { operation_id: string }).operation_id;
		};
		const snapshot = async (id: string) => (await client.run(
			"select capability_snapshot,capability_snapshot_hash from router_operations where id=$1", id,
		))[0];

		expect((await save(0, REFOLD_PROTOCOL_VERSION)).status).toBe(400);
		expect((await save(0)).status).toBe(200);
		const previous = await admit("protocol-default");
		expect((await snapshot(previous)).capability_snapshot).toMatchObject({ contextProtocolVersion: REFOLD_TWO_LINE_VERSION });
		await stampFixtureVersion(previous, REFOLD_PROTOCOL_VERSION);
		const frozenV1 = await snapshot(previous);

		await client.run(
			"update aaas_api_keys set direct_capabilities=$2::jsonb where id=$1",
			key.record.keyId, { ...capabilities, context_protocol_version: REFOLD_PROTOCOL_VERSION },
		);
		expect(await call(base, "GET", path, ADMIN_TOKEN)).toMatchObject({
			status: 200, body: { data: { capabilities: { context_protocol_version: REFOLD_TWO_LINE_VERSION } } },
		});
		const transitional = await admit("protocol-before-migration");
		expect((await snapshot(transitional)).capability_snapshot).toMatchObject({ contextProtocolVersion: REFOLD_TWO_LINE_VERSION });
		const migration = readFileSync(join(MIGRATIONS_DIR, "0041_router_refold_v2_default.sql"), "utf8");
		await client.run(migration);
		await client.run(migration);
		const [migrated] = await client.run(
			"select direct_capabilities,direct_capability_revision from aaas_api_keys where id=$1", key.record.keyId,
		);
		expect(Number(migrated.direct_capability_revision)).toBe(2);
		expect(migrated.direct_capabilities).toEqual({ ...capabilities, context_protocol_version: REFOLD_TWO_LINE_VERSION });
		expect(await snapshot(previous)).toEqual(frozenV1);
		expect(await waitForOperation(previous)).toMatchObject({ state: "completed" });
		expect(await snapshot(previous)).toEqual(frozenV1);
		expect(await call(base, "GET", trajectoryPath(key.record.keyId, previous), ADMIN_TOKEN)).toMatchObject({ status: 200 });

		const after = await admit("protocol-after-migration");
		expect((await snapshot(after)).capability_snapshot).toMatchObject({ contextProtocolVersion: REFOLD_TWO_LINE_VERSION });
		for (const [revision, version] of [[2, HANDOFF_ONLY_VERSION], [3, REFOLD_TWO_LINE_VERSION]] as const) {
			expect((await save(revision, version)).status).toBe(200);
			const id = await admit(`protocol-${revision}`);
			expect((await snapshot(id)).capability_snapshot).toMatchObject({ contextProtocolVersion: version });
			expect(await waitForOperation(id)).toMatchObject({ state: "completed" });
		}
		await waitForOperation(transitional);
		await waitForOperation(after);
	});

	test("a worker fenced out before completion cannot publish its late result", async () => {
		const created = await call(
			base,
			"POST",
			"/api/aaas/v1/tasks",
			token,
			{ prompt: "hold", mcp_servers: [] },
			"idem-late-fence",
		);
		const { task_id: taskId, operation_id: operationId } = created.body.data as {
			task_id: string;
			operation_id: string;
		};
		await runtime.tick();
		await vi.waitFor(() => expect(sessions.at(-1)?.prompts[0]?.text).toBe("hold"));
		const session = sessions.at(-1)!;
		await client.run("update router_tasks set fence_token=fence_token+1 where id=$1", taskId);
		session.complete();
		await vi.waitFor(() => expect(session.disposed).toBe(1));
		await runtime.close();
		const [row] = await client.run(
			"select state,result,holds_task_occupancy from router_operations where id=$1",
			operationId,
		);
		expect(row).toEqual({ state: "running", result: null, holds_task_occupancy: true });
		expect(await contextEvents(operationId)).toEqual([]);
	});
});
