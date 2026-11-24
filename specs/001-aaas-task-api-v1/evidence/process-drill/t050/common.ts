/**
 * Shared helpers for the T050 drill (isolated environment only; every secret is a
 * throw-away drill value, never a production credential).
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

export const PG_ADMIN_URL = process.env.PG_ADMIN_URL ?? "";
export const PG_HOST = "127.0.0.1";
export const PG_PORT = "5433";
export const DRILL_DIR = "/tmp/t050-drill";
export const LOG_DIR = `${DRILL_DIR}/logs`;
export const KEYS_DIR = `${DRILL_DIR}/keys`;
export const MIGRATIONS_DIR = "/tmp/t050-build/packages/server/src/persistence/postgres/migrations";
export const PRE_0030_DIR = `${DRILL_DIR}/migrations-0030`;
export const CURRENT_BUILD = "/tmp/t050-build";
export const HEAD_BUILD = "/tmp/t050-head2";
export const HEAD_SRC = `${HEAD_BUILD}/packages/server/src`;
export const CURRENT_SRC = `${CURRENT_BUILD}/packages/server/src`;
export const STATE_FILE = `${DRILL_DIR}/state.json`;
export const MASTER_KEY_FILE = `${KEYS_DIR}/master-key.b64`;
export const ADMIN_TOKEN_FILE = `${KEYS_DIR}/admin-token`;
export const MODEL_PORT = 18866;
export const MCP_PORT = 18868;
export const APP_PORT = 18865;
export const ROLLBACK_PORT = 18869;
export const SECOND_PORT = 18870;
export const MODEL_LOG = `${LOG_DIR}/model-observations.jsonl`;
export const MCP_LOG = `${LOG_DIR}/mcp-observations.jsonl`;
export const MODEL_URL = `http://127.0.0.1:${MODEL_PORT}/v1`;
export const MCP_ENDPOINT = `http://127.0.0.1:${MCP_PORT}/mcp`;

/** Admin URL of the local throwaway PostgreSQL instance; never hard-code a password here. */
export function requirePgAdminUrl(): string {
	if (PG_ADMIN_URL === "") {
		throw new Error(
			"PG_ADMIN_URL is not set. Export the local throwaway test database URL first, e.g. " +
				"export PG_ADMIN_URL='postgresql://<user>:<password>@127.0.0.1:5433/skdy_agent_test'",
		);
	}
	return PG_ADMIN_URL;
}

/** Same instance/credentials as PG_ADMIN_URL, pointing at one drill database. */
export function pgUrl(database: string): string {
	const url = new URL(requirePgAdminUrl());
	url.pathname = `/${database}`;
	return url.toString();
}

export function readSecret(path: string): string {
	return readFileSync(path, "utf8").trim();
}

export interface DrillState {
	database: string;
	tenantId: string;
	agentId: string;
	appId: string;
	versionId: string;
	configId: string;
	orchestrationVersionId: string;
	mcpServerId: string;
	mcpServerUuid: string;
	mcpSecret: string;
	integrationId: string;
	integrationToken: string;
	usageConversationId: string;
	usageEventId: string;
	[key: string]: unknown;
}

export function loadState(): DrillState {
	return JSON.parse(readFileSync(STATE_FILE, "utf8")) as DrillState;
}

export function saveState(state: DrillState): void {
	writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

/** Deterministic JSON: object keys sorted, arrays kept in order. */
export function stable(value: unknown): string {
	if (value === null || value === undefined) return "null";
	if (value instanceof Date) return `"${value.toISOString()}"`;
	if (Array.isArray(value)) return `[${value.map((item) => stable(item)).join(",")}]`;
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

export function sha(value: unknown): string {
	return createHash("sha256").update(stable(value)).digest("hex");
}

export class Results {
	readonly lines: string[] = [];
	passed = 0;
	failed = 0;
	readonly name: string;
	constructor(name: string) {
		this.name = name;
	}
	pass(id: string, what: string, detail: string): void {
		this.passed++;
		this.lines.push(`[PASS] ${id} ${what} | ${detail}`);
		console.log(`[PASS] ${id} ${what} | ${detail}`);
	}
	fail(id: string, what: string, detail: string): void {
		this.failed++;
		this.lines.push(`[FAIL] ${id} ${what} | ${detail}`);
		console.log(`[FAIL] ${id} ${what} | ${detail}`);
	}
	check(id: string, what: string, ok: boolean, detail: string): boolean {
		if (ok) this.pass(id, what, detail);
		else this.fail(id, what, detail);
		return ok;
	}
	note(text: string): void {
		this.lines.push(`[NOTE] ${text}`);
		console.log(`[NOTE] ${text}`);
	}
	finish(): never {
		writeFileSync(`${LOG_DIR}/${this.name}-results.log`, `${this.lines.join("\n")}\n`, "utf8");
		console.log(`\n==== ${this.name}: ${this.passed} passed, ${this.failed} failed ====`);
		process.exit(this.failed === 0 ? 0 : 2);
	}
}

export interface HttpResult {
	status: number;
	body: unknown;
	raw: string;
}

export async function httpCall(
	port: number,
	path: string,
	options: {
		method?: string;
		token?: string;
		body?: unknown;
		idempotencyKey?: string;
		extraHeaders?: Record<string, string>;
	} = {},
): Promise<HttpResult> {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
	if (options.idempotencyKey !== undefined) headers["idempotency-key"] = options.idempotencyKey;
	Object.assign(headers, options.extraHeaders ?? {});
	const response = await fetch(`http://127.0.0.1:${port}${path}`, {
		method: options.method ?? "GET",
		headers,
		...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
	});
	const raw = await response.text();
	let body: unknown = raw;
	try {
		body = JSON.parse(raw);
	} catch {
		// leave raw text
	}
	return { status: response.status, body, raw };
}

export function maskToken(token: string | undefined): string {
	if (token === undefined) return "<none>";
	const [prefix, secret] = token.split(".");
	return `${prefix}.<secret:${secret?.length ?? 0} chars>`;
}

/** Wait until a predicate on a polled HTTP response holds, or time out. */
export async function poll(
	description: string,
	probe: () => Promise<boolean>,
	timeoutMs = 20_000,
	intervalMs = 250,
): Promise<boolean> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		try {
			if (await probe()) return true;
		} catch {
			// service not accepting connections yet; retry until the timeout
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	console.log(`[TIMEOUT] ${description}`);
	return false;
}
