import { describe, expect, it } from "vitest";
import { buildProxyConfig, isPublicAaasDocsDevRequest, isPublicEmbedDevPath } from "../vite.config.ts";

const target = process.env.PI_WEB_TARGET;
const backend = "http://127.0.0.1:8765";

describe("Agent task API documentation proxy", () => {
	it.runIf(target !== "admin" && target !== "embed")("routes same-origin documentation and task API to the backend without an admin token", () => {
		expect(buildProxyConfig(backend, backend)?.["/api/aaas"]).toEqual({ target: backend, changeOrigin: false });
	});
	it.runIf(target !== "embed")("routes documentation when only the admin backend is configured", () => {
		expect(buildProxyConfig(undefined, backend)?.["/api/aaas-docs"]).toEqual({ target: backend, changeOrigin: false });
	});
	it.runIf(target !== "embed")("allows only the public reference and its assets from private networks", () => {
		const lan = "::ffff:10.113.114.42";
		for (const suffix of ["", "/?from=share", "/router.css", "/router.js", "/v1/public/openapi.json"]) {
			expect(isPublicAaasDocsDevRequest("GET", `/api/aaas-docs${suffix}`, lan)).toBe(true);
		}
		for (const path of ["/api/aaas-docs/v1/openapi.json", "/api/aaas-docs/openapi.json", "/api/aaas-docs-extra", "/api/admin/v1/aaas/keys", "/api/aaas/v1/runs/example"]) {
			expect(isPublicAaasDocsDevRequest("GET", path, lan)).toBe(false);
		}
		expect(isPublicAaasDocsDevRequest("POST", "/api/aaas-docs/", lan)).toBe(false);
		expect(isPublicAaasDocsDevRequest("GET", "/api/aaas-docs/", "203.0.113.42")).toBe(false);
	});
	it("keeps the task API restricted to local visitors", () => {
		expect(isPublicEmbedDevPath("/api/aaas/v1/runs/example")).toBe(false);
	});
});
