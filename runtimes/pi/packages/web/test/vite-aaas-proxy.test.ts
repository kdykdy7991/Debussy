import { describe, expect, it } from "vitest";
import { buildProxyConfig, isPublicEmbedDevPath } from "../vite.config.ts";

const target = process.env.PI_WEB_TARGET;
const backend = "http://127.0.0.1:8765";

describe("Agent task API documentation proxy", () => {
	it.runIf(target !== "admin" && target !== "embed")("routes same-origin documentation and task API to the backend without an admin token", () => {
		expect(buildProxyConfig(backend, backend)?.["/api/aaas"]).toEqual({ target: backend, changeOrigin: false });
	});
	it.runIf(target !== "embed")("routes documentation when only the admin backend is configured", () => {
		expect(buildProxyConfig(undefined, backend)?.["/api/aaas-docs"]).toEqual({ target: backend, changeOrigin: false });
	});
	it("keeps the development documentation and API restricted to local visitors", () => {
		expect(isPublicEmbedDevPath("/api/aaas-docs/")).toBe(false);
		expect(isPublicEmbedDevPath("/api/aaas/v1/runs/example")).toBe(false);
	});
});
