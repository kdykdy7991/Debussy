import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, request } from "node:http";
import { connect, isIPv4, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

function parseIpv4Endpoint(authority: string): { host: string; port: number } | undefined {
	const match = /^([^:]+):([1-9]\d{0,4})$/.exec(authority);
	if (!match || !isIPv4(match[1]) || Number(match[2]) > 65_535) return undefined;
	return { host: match[1], port: Number(match[2]) };
}

export function sandboxEgressAllowlist(value: string | undefined): ReadonlySet<string> {
	const entries = value?.trim() ? value.split(",").map((entry) => entry.trim()) : [];
	for (const entry of entries) {
		if (!isIPv4(entry) && !parseIpv4Endpoint(entry)) {
			throw new Error(
				"PI_SANDBOX_EGRESS_ALLOWLIST must contain comma-separated IPv4 addresses or legacy IPv4:port entries",
			);
		}
	}
	return new Set(entries);
}

const hopByHop = [
	"connection",
	"keep-alive",
	"proxy-authorization",
	"proxy-authenticate",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
];

function endToEndHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
	const result = { ...headers };
	for (const name of [...hopByHop, ...(headers.connection ?? "").toLowerCase().split(",")]) {
		delete result[name.trim()];
	}
	return result;
}

export async function openSandboxEgress(allowed: ReadonlySet<string>) {
	const directory = await mkdtemp(join(tmpdir(), "pi-egress-"));
	const path = join(directory, "proxy.sock");
	const sockets = new Set<Socket>();
	function track(socket: Socket) {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	}
	function allowedEndpoint(authority: string) {
		const target = parseIpv4Endpoint(authority);
		return target && (allowed.has(target.host) || allowed.has(authority)) ? target : undefined;
	}
	const server = createServer((incoming, outgoing) => {
		let target: URL;
		try {
			target = new URL(incoming.url ?? "");
		} catch {
			outgoing.writeHead(400).end();
			return;
		}
		const endpoint = allowedEndpoint(`${target.hostname}:${target.port || "80"}`);
		if (target.protocol !== "http:" || target.username || target.password || !endpoint) {
			outgoing.writeHead(403).end();
			return;
		}
		const headers = endToEndHeaders(incoming.headers);
		const upstream = request(
			{
				hostname: endpoint.host,
				port: endpoint.port,
				method: incoming.method,
				path: target.pathname + target.search,
				headers: { ...headers, host: target.host, connection: "close" },
				agent: false,
			},
			(response) => {
				outgoing.writeHead(response.statusCode ?? 502, endToEndHeaders(response.headers));
				response.on("error", () => outgoing.destroy());
				response.pipe(outgoing);
			},
		);
		upstream.on("socket", track);
		upstream.on("error", () => {
			if (outgoing.headersSent) outgoing.destroy();
			else outgoing.writeHead(502).end();
		});
		outgoing.once("close", () => upstream.destroy());
		incoming.pipe(upstream);
	});
	server.maxConnections = 32;
	server.on("connection", track);
	server.on("connect", (incoming, client, head) => {
		client.on("error", () => client.destroy());
		const endpoint = allowedEndpoint(incoming.url ?? "");
		if (!endpoint) {
			client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
			return;
		}
		const upstream = connect(endpoint);
		track(upstream);
		client.once("error", () => upstream.destroy());
		client.once("close", () => upstream.destroy());
		upstream.once("close", () => client.end());
		upstream.once("error", () => client.destroy());
		upstream.once("connect", () => {
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length) upstream.write(head);
			client.pipe(upstream).pipe(client);
		});
	});
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject).listen(path, resolve);
		});
	} catch (error) {
		await rm(directory, { recursive: true, force: true });
		throw error;
	}
	return {
		path,
		async close() {
			const closed = new Promise<void>((resolve) => server.close(() => resolve()));
			for (const socket of sockets) socket.destroy();
			await closed;
			await rm(directory, { recursive: true, force: true });
		},
	};
}

export const sandboxProxyPort = 18080;
export const sandboxProxySocket = "/tmp/pi-egress.sock";

// Run inside the network namespace. The only external transport is the mounted proxy socket.
export const sandboxProxyRelay = `
const { spawn } = require("node:child_process");
const { connect, createServer } = require("node:net");
createServer((client) => {
	const upstream = connect(${JSON.stringify(sandboxProxySocket)});
	client.on("error", () => upstream.destroy());
	upstream.on("error", () => client.destroy());
	client.on("close", () => upstream.destroy());
	upstream.on("close", () => client.destroy());
	client.pipe(upstream).pipe(client);
}).listen(${sandboxProxyPort}, "127.0.0.1", () => {
	const probe = connect(${JSON.stringify(sandboxProxySocket)});
	probe.on("error", () => process.exit(1));
	probe.on("connect", () => {
		probe.destroy();
		const child = spawn(process.argv[1], process.argv.slice(2), { stdio: "inherit" });
		child.on("exit", (code) => process.exit(code ?? 1));
	});
});
`;
