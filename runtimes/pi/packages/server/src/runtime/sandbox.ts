import { type ChildProcessByStdio, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { arch, type as osType, release } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import {
	type BashOperations,
	createBashToolDefinition,
	createReadToolDefinition,
	defineTool,
	detectSupportedImageMimeType,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
	AdminSandboxEnvironment,
	SandboxExecutionStatus,
	SandboxPythonPackage,
	SandboxRuntimeInfo,
} from "@earendil-works/pi-protocol";
import {
	openSandboxEgress,
	sandboxEgressAllowlist,
	sandboxProxyPort,
	sandboxProxyRelay,
	sandboxProxySocket,
} from "./sandbox-egress.ts";

export interface SandboxConfig {
	readonly runtimeDir: string;
	readonly workspaceDir: string;
	readonly runner?: string;
	readonly egressAllowlist?: ReadonlySet<string>;
	readonly resolveEgressAllowlist?: () => Promise<ReadonlySet<string>>;
}

export interface SandboxPolicy {
	readonly tenantId: string;
	readonly workspaceId: string;
	readonly deadlineAt: number;
}

export type SandboxFailure = "SANDBOX_UNAVAILABLE" | "SANDBOX_START_FAILED";
export interface SandboxExecutionResult {
	readonly status: SandboxExecutionStatus;
	readonly startedAt: string;
	readonly endedAt: string;
	readonly durationMs: number;
	readonly reason: string | null;
}

export const SANDBOX_PROVIDER = "linux-bwrap";
const defaultRunner = "/usr/bin/bwrap";
const readiness = "PI_SANDBOX_READY";
const maxOutputBytes = 32 * 1024;
// Keep output below Pi's line truncation threshold too, so it never spills to host temp.
const maxOutputLines = 1_000;
const workspaceMount = "/workspace";
const maxReadBytes = 8 * 1024 * 1024;

const readWorkspaceFile = `
import base64
import os
import stat
import sys

path = base64.b64decode(sys.argv[1]).decode()
parts = path.split("/")
fd = os.open("${workspaceMount}", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    for component in parts[:-1]:
        child = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        os.close(fd)
        fd = child
    child = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    with os.fdopen(child, "rb") as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            sys.exit(1)
        data = file.read(${maxReadBytes + 1})
        if len(data) > ${maxReadBytes}:
            sys.exit(2)
        sys.stdout.buffer.write(base64.b64encode(data))
finally:
    os.close(fd)
`;

export class SandboxError extends Error {
	readonly code: SandboxFailure;
	constructor(code: SandboxFailure) {
		super(code);
		this.code = code;
	}
}

export function sandboxConfigFromEnv(env: NodeJS.ProcessEnv): SandboxConfig | undefined {
	const runtimeDir = env.PI_SANDBOX_RUNTIME_DIR;
	const workspaceDir = env.PI_SANDBOX_WORKSPACE_DIR;
	if (!runtimeDir || !workspaceDir) return undefined;
	return { runtimeDir, workspaceDir, egressAllowlist: sandboxEgressAllowlist(env.PI_SANDBOX_EGRESS_ALLOWLIST) };
}

function contains(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

async function prepareRoots(config: SandboxConfig) {
	if (process.platform !== "linux" || !isAbsolute(config.runtimeDir) || !isAbsolute(config.workspaceDir)) {
		throw new SandboxError("SANDBOX_UNAVAILABLE");
	}
	try {
		const runtime = await realpath(config.runtimeDir);
		const manifest = await lstat(join(runtime, "pi-runtime-manifest"));
		if (runtime === "/" || !manifest.isFile()) throw new Error("Invalid Sandbox runtime root");
		await mkdir(config.workspaceDir, { recursive: true, mode: 0o700 });
		const root = await realpath(config.workspaceDir);
		if (contains(runtime, root) || contains(root, runtime)) throw new Error("Sandbox roots overlap");
		await assertPrivateDirectory(root);
		return { runtime, root };
	} catch {
		throw new SandboxError("SANDBOX_UNAVAILABLE");
	}
}

async function assertPrivateDirectory(directory: string) {
	const stat = await lstat(directory);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
		throw new SandboxError("SANDBOX_UNAVAILABLE");
	}
}

export async function inspectSandbox(config: SandboxConfig | undefined): Promise<AdminSandboxEnvironment> {
	const runner = config?.runner ?? defaultRunner;
	const osRelease = await readFile("/etc/os-release", "utf8").catch(() => "");
	const distribution = /^PRETTY_NAME="?([^"\n]+)"?$/m.exec(osRelease)?.[1];
	const kernel = `${osType()} ${release()} (${arch()})`;
	const base = { provider: "Bubblewrap" as const, os: distribution ? `${distribution} · ${kernel}` : kernel };
	let bwrapVersion: string | null = null;
	try {
		if (!isAbsolute(runner)) throw new SandboxError("SANDBOX_UNAVAILABLE");
		const version = await promisify(execFile)(runner, ["--version"], {
			timeout: 2_000,
			maxBuffer: 1024,
			env: {},
		}).catch(() => undefined);
		bwrapVersion = /^bubblewrap (\S+)$/.exec(version?.stdout.trim() ?? "")?.[1] ?? null;
		if (!config || !bwrapVersion) throw new SandboxError("SANDBOX_UNAVAILABLE");
		const { runtime, root } = await prepareRoots(config);
		const workspace = await mkdtemp(join(root, ".sandbox-probe-"));
		try {
			const chunks: Buffer[] = [];
			const result = await runCommand(
				runner,
				runtime,
				workspace,
				config.egressAllowlist,
				probeCommand,
				Date.now() + 5_000,
				{
					signal: new AbortController().signal,
					onData: (chunk) => chunks.push(chunk),
				},
				() => undefined,
				undefined,
				{ bytes: 1024 * 1024, lines: Infinity },
			);
			if (result.exitCode !== 0) throw new Error("Runtime probe failed");
			const inventory = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
				runtimes: SandboxRuntimeInfo[];
				pythonPackages: SandboxPythonPackage[];
			};
			return {
				...base,
				bwrapVersion,
				available: true,
				runtimeDir: runtime,
				workspaceDir: root,
				runtimeReadOnly: true,
				workspaceMount: "/workspace",
				workspaceScope: "task",
				network: config.egressAllowlist?.size ? "allowlisted_proxy" : "isolated",
				executionPolicy: "per_bash_call",
				dependencyMode: "offline_preinstalled",
				runtimes: inventory.runtimes,
				pythonPackages: inventory.pythonPackages,
			};
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	} catch (error) {
		return {
			...base,
			bwrapVersion,
			available: false,
			error:
				error instanceof SandboxError && error.code === "SANDBOX_UNAVAILABLE"
					? "SANDBOX_UNAVAILABLE"
					: "SANDBOX_PROBE_FAILED",
		};
	}
}

// Run in an empty workspace and skip Python's user site and implicit import path.
const probeCommand = `/usr/bin/python3 -s -P -c '
import importlib.metadata
import json
import platform
import subprocess
import sys

node = json.loads(subprocess.check_output(
    ["/usr/bin/node", "-p", "JSON.stringify({version:process.version, path:process.execPath})"]
))
packages = []
for dist in importlib.metadata.distributions():
    metadata = dist.metadata
    name, version = metadata["Name"], metadata["Version"]
    if not name or not version:
        raise ValueError("Invalid Python distribution metadata")
    packages.append(dict(name=name, version=version, location=str(dist.locate_file(""))))
print(json.dumps(dict(
    runtimes=[
        dict(name="Bash", version=sys.argv[1], path=sys.argv[2]),
        dict(name="Python", version=platform.python_version(), path=sys.executable),
        dict(name="Node.js", **node),
    ],
    pythonPackages=sorted(packages, key=lambda package: package["name"].casefold()),
)))
' "$BASH_VERSION" "$BASH"`;

export interface SandboxExecution {
	readonly tool: ToolDefinition;
	readonly read: ToolDefinition;
	readonly failure: SandboxFailure | undefined;
	close(): Promise<void>;
}

export async function openSandbox(
	config: SandboxConfig | undefined,
	policy: SandboxPolicy,
	signal: AbortSignal,
	onResult?: (result: SandboxExecutionResult) => void,
): Promise<SandboxExecution> {
	if (!config) throw new SandboxError("SANDBOX_UNAVAILABLE");
	signal.throwIfAborted();
	const runner = config.runner ?? defaultRunner;
	if (!isAbsolute(runner)) throw new SandboxError("SANDBOX_UNAVAILABLE");
	await access(runner, constants.X_OK).catch(() => {
		throw new SandboxError("SANDBOX_UNAVAILABLE");
	});
	const { runtime, root } = await prepareRoots(config);
	const key = createHash("sha256")
		.update(JSON.stringify([policy.tenantId, policy.workspaceId]))
		.digest("hex");
	const workspace = join(root, key);
	try {
		await mkdir(workspace, { mode: 0o700, recursive: true });
		await assertPrivateDirectory(workspace);
	} catch {
		throw new SandboxError("SANDBOX_UNAVAILABLE");
	}
	const owner = new AbortController();
	const active = new Set<Promise<unknown>>();
	let failure: SandboxFailure | undefined;
	let unconfirmed = false;
	function track<T>(execution: Promise<T>): Promise<T> {
		active.add(execution);
		const remove = () => active.delete(execution);
		void execution.then(remove, remove);
		return execution;
	}
	async function readEgressAllowlist(signal: AbortSignal) {
		signal.throwIfAborted();
		if (!config?.resolveEgressAllowlist) return config?.egressAllowlist;
		const listener = new AbortController();
		try {
			return await Promise.race([
				once(signal, "abort", { signal: listener.signal }).then(() => {
					throw signal.reason;
				}),
				config.resolveEgressAllowlist().catch(() => {
					throw new SandboxError("SANDBOX_UNAVAILABLE");
				}),
			]);
		} finally {
			listener.abort();
		}
	}
	const operations: BashOperations = {
		exec(command, _cwd, options) {
			const signals = [signal, owner.signal];
			if (options.signal) signals.push(options.signal);
			const commandSignal = AbortSignal.any(signals);
			const execution = readEgressAllowlist(commandSignal)
				.then((allowlist) =>
					runCommand(
						runner,
						runtime,
						workspace,
						allowlist,
						command,
						policy.deadlineAt,
						{ ...options, signal: commandSignal },
						() => {
							unconfirmed = true;
						},
						onResult,
					),
				)
				.catch((error: unknown) => {
					if (error instanceof SandboxError) failure ??= error.code;
					throw error;
				});
			return track(execution);
		},
	};
	const definition = createBashToolDefinition(workspaceMount, {
		operations,
		exposeSessionEnvironment: false,
	});
	const corePackages = ["Pillow", "pandas", "numpy", "openpyxl", "PyYAML", "python-docx", "matplotlib"] as const;
	let installed: Set<string> | undefined;
	try {
		const inventory = JSON.parse(await readFile(join(runtime, "runtime.json"), "utf8")) as {
			packages?: { name: string }[];
		};
		if (Array.isArray(inventory.packages)) {
			installed = new Set(inventory.packages.map((pkg) => pkg.name.toLowerCase()));
		}
	} catch {
		// Older runtimes without an inventory fall back to the known core package set.
	}
	const available = corePackages.filter((name) => !installed || installed.has(name.toLowerCase()));
	const packageList = available.length > 0 ? available.join(", ") : "the Python standard library";
	const hasDownloadTool = await access(join(runtime, "usr/bin/sandbox-fetch"), constants.X_OK).then(
		() => true,
		() => false,
	);
	const network = (await readEgressAllowlist(signal))?.size
		? "HTTP and HTTPS can use the configured proxy for allowed IPv4 addresses. " +
			(hasDownloadTool
				? "Use sandbox-fetch 'URL' /workspace/filename for downloads. It uses curl, retries transient failures once, and returns nonzero on failure."
				: "Use a client that honors the proxy environment, such as Python urllib.")
		: "Network is unavailable.";
	const description = `Run Bash in the isolated Task workspace (/workspace). Python, Node.js and Bash are provided. Python has these preinstalled libraries: ${packageList}. Use them for data analysis, file I/O and Excel/Word/PNG chart reports (matplotlib renders with the Agg backend). The runtime is fixed and read-only; do not pip/npm install packages during a task. If a library is missing, prefer the standard library or an installed alternative, otherwise state that the task cannot be completed. ${network} Files under /workspace are available to later Operations of this Task.`;
	const readDefinition = createReadToolDefinition(workspaceMount);
	return {
		tool: defineTool({
			...definition,
			executionMode: "sequential",
			description,
		}),
		read: defineTool({
			...readDefinition,
			executionMode: "sequential",
			description:
				"Read a regular file within this Task's /workspace (up to 8 MiB). Use this to view images saved or cropped by Bash. Images are returned as attachments.",
			execute(toolCallId, args, toolSignal, onUpdate, ctx) {
				const commandSignal = AbortSignal.any([signal, owner.signal, ...(toolSignal ? [toolSignal] : [])]);
				return track(
					(async () => {
						const target = resolve(workspaceMount, args.path);
						if (!contains(workspaceMount, target) || target === workspaceMount || target.includes("\0")) {
							throw new Error("read only accepts files within /workspace");
						}
						const pathArgument = Buffer.from(relative(workspaceMount, target)).toString("base64");
						const chunks: Buffer[] = [];
						const { exitCode } = await runCommand(
							runner,
							runtime,
							workspace,
							undefined,
							`/usr/bin/python3 -I -S - '${pathArgument}' <<'PI_WORKSPACE_READ'\n${readWorkspaceFile}PI_WORKSPACE_READ`,
							policy.deadlineAt,
							{ signal: commandSignal, onData: (chunk) => chunks.push(chunk) },
							() => {
								unconfirmed = true;
							},
							undefined,
							{ bytes: Math.ceil(maxReadBytes / 3) * 4 + 1, lines: Infinity },
						);
						if (exitCode === 2) throw new Error("read file exceeds 8 MiB");
						if (exitCode !== 0)
							throw new Error("read requires a regular file without symbolic links within /workspace");
						const bytes = Buffer.from(Buffer.concat(chunks).toString("ascii"), "base64");
						const reader = createReadToolDefinition(workspaceMount, {
							operations: {
								resolvePath: () => target,
								access: async () => {},
								readFile: async () => bytes,
								detectImageMimeType: async () => detectSupportedImageMimeType(bytes),
							},
						});
						const result = await reader.execute(toolCallId, args, commandSignal, onUpdate, ctx);
						return {
							...result,
							content: result.content.map((item) =>
								item.type === "text" ? { ...item, text: item.text.replaceAll("\0", "?") } : item,
							),
						};
					})(),
				);
			},
		}),
		get failure() {
			return failure;
		},
		async close() {
			owner.abort();
			await Promise.allSettled(active);
			if (unconfirmed) throw new Error("Sandbox child exit could not be confirmed");
		},
	};
}

type CommandOptions = Parameters<BashOperations["exec"]>[2] & { signal: AbortSignal };

async function runCommand(
	runner: string,
	runtime: string,
	workspace: string,
	egressAllowlist: ReadonlySet<string> | undefined,
	command: string,
	deadlineAt: number,
	{ signal, timeout, onData }: CommandOptions,
	onUnconfirmed: () => void,
	onResult?: (result: SandboxExecutionResult) => void,
	limits = { bytes: maxOutputBytes, lines: maxOutputLines },
): Promise<{ exitCode: number | null }> {
	if (signal.aborted) throw new Error("aborted");
	if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
		throw new Error("Invalid timeout: must be a finite positive number of seconds");
	}
	const requestedAt = Date.now();
	const remaining = deadlineAt - requestedAt;
	const budget = Math.min(remaining, timeout === undefined ? remaining : timeout * 1_000);
	if (!Number.isFinite(budget) || budget <= 0) throw new Error(`timeout:${Math.max(0, budget) / 1_000}`);
	const proxy = egressAllowlist?.size
		? await openSandboxEgress(egressAllowlist).catch(() => {
				throw new SandboxError("SANDBOX_UNAVAILABLE");
			})
		: undefined;
	const remainingBudget = budget - (Date.now() - requestedAt);
	if (signal.aborted || remainingBudget <= 0) {
		await proxy?.close();
		throw new Error(signal.aborted ? "aborted" : `timeout:${budget / 1_000}`);
	}
	const proxyUrl = `http://127.0.0.1:${sandboxProxyPort}`;
	// The trusted wrapper announces readiness before passing the command as an argument.
	// PID 1 exits with the command and the kernel then reaps its PID namespace.
	const args = [
		"--unshare-all",
		"--unshare-user",
		"--disable-userns",
		"--assert-userns-disabled",
		"--die-with-parent",
		"--new-session",
		"--as-pid-1",
		"--cap-drop",
		"ALL",
		"--clearenv",
		"--ro-bind",
		runtime,
		"/",
		"--proc",
		"/proc",
		"--dev",
		"/dev",
		"--tmpfs",
		"/tmp",
		"--bind",
		workspace,
		"/workspace",
		"--chdir",
		"/workspace",
		"--setenv",
		"PATH",
		"/usr/bin",
		"--setenv",
		"HOME",
		"/workspace",
		"--setenv",
		"TMPDIR",
		"/tmp",
		"--setenv",
		"LANG",
		"C.UTF-8",
		"--setenv",
		"PYTHONPATH",
		"/usr/lib/python3/dist-packages",
		...(proxy
			? [
					"--ro-bind",
					proxy.path,
					sandboxProxySocket,
					"--setenv",
					"http_proxy",
					proxyUrl,
					"--setenv",
					"https_proxy",
					proxyUrl,
					"--setenv",
					"HTTP_PROXY",
					proxyUrl,
					"--setenv",
					"HTTPS_PROXY",
					proxyUrl,
				]
			: []),
		"--",
		...(proxy ? ["/usr/bin/node", "-e", sandboxProxyRelay, "--"] : []),
		"/usr/bin/bash",
		"--noprofile",
		"--norc",
		"-c",
		`printf '%s\\n' '${readiness}'; exec /usr/bin/bash --noprofile --norc -c "$1"`,
		"pi-sandbox",
		command,
	];
	const startedAt = new Date().toISOString();
	const started = performance.now();
	const report = (status: SandboxExecutionStatus, reason: string | null) => {
		onResult?.({
			status,
			reason,
			startedAt,
			endedAt: new Date().toISOString(),
			durationMs: Math.round(performance.now() - started),
		});
	};
	return new Promise<{ exitCode: number | null }>((resolve, reject) => {
		let child: ChildProcessByStdio<null, Readable, Readable>;
		try {
			child = spawn(runner, args, { cwd: "/", env: {}, detached: true, stdio: ["ignore", "pipe", "pipe"] });
		} catch (error) {
			// System errors can be synchronous, while argument validation occurs before launch.
			if (error instanceof Error && "errno" in error) report("start_failed", "SANDBOX_START_FAILED");
			reject(error);
			return;
		}
		let ready = false;
		let prefix = "";
		let startupStderr = Buffer.alloc(0);
		let bytes = 0;
		let lines = 0;
		let truncated = false;
		let stopCause: "timeout" | "canceled" | undefined;
		let settled = false;
		let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
		const finish = (status: SandboxExecutionStatus, reason: string | null, error?: Error, exitCode?: number) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (cleanupTimer) clearTimeout(cleanupTimer);
			signal.removeEventListener("abort", abort);
			report(status, reason);
			if (truncated) onData(Buffer.from("\n[Sandbox output limit reached]\n"));
			if (error) reject(error);
			else resolve({ exitCode: exitCode ?? null });
		};
		const terminate = () => {
			if (settled || cleanupTimer) return;
			child.kill("SIGKILL");
			cleanupTimer = setTimeout(() => {
				onUnconfirmed();
				child.stdout.destroy();
				child.stderr.destroy();
				child.unref();
				finish(stopCause ?? "canceled", "SANDBOX_CLEANUP_UNCONFIRMED", new Error("SANDBOX_CLEANUP_UNCONFIRMED"));
			}, 3_000);
		};
		const abort = () => {
			stopCause ??= Date.now() >= deadlineAt ? "timeout" : "canceled";
			terminate();
		};
		const timer = setTimeout(() => {
			stopCause ??= "timeout";
			terminate();
		}, remainingBudget);
		const forward = (chunk: Buffer) => {
			if (!ready || truncated) return;
			const available = chunk.subarray(0, limits.bytes - bytes);
			let end = available.length;
			for (let index = available.indexOf(10); index !== -1; index = available.indexOf(10, index + 1)) {
				if (++lines === limits.lines) {
					end = index + 1;
					break;
				}
			}
			bytes += end;
			truncated = end < chunk.length || bytes >= limits.bytes || lines >= limits.lines;
			const output = available.subarray(0, end);
			// PostgreSQL JSONB cannot represent NUL, even when JSON escapes it.
			for (let index = output.indexOf(0); index !== -1; index = output.indexOf(0, index + 1)) output[index] = 63;
			onData(output);
		};
		child.stdout.on("data", (chunk: Buffer) => {
			if (ready) {
				forward(chunk);
				return;
			}
			const newline = chunk.indexOf(10);
			if (newline === -1) {
				prefix = (prefix + chunk.toString()).slice(0, readiness.length + 1);
				return;
			}
			ready = prefix + chunk.subarray(0, newline).toString() === readiness;
			if (ready) {
				forward(startupStderr);
				startupStderr = Buffer.alloc(0);
				forward(chunk.subarray(newline + 1));
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (ready) forward(chunk);
			else if (startupStderr.length < maxOutputBytes) {
				startupStderr = Buffer.concat([startupStderr, chunk.subarray(0, maxOutputBytes - startupStderr.length)]);
			}
		});
		child.once("error", () => {
			// A spawn failure has no child to clean up. Errors after spawn (e.g.
			// kill failure) must still wait for close or report unconfirmed cleanup.
			if (child.pid === undefined)
				finish("start_failed", "SANDBOX_UNAVAILABLE", new SandboxError("SANDBOX_UNAVAILABLE"));
		});
		child.once("close", (code) => {
			if (stopCause === "canceled") finish("canceled", "EXECUTION_ABORTED", new Error("aborted"));
			else if (stopCause === "timeout")
				finish("timeout", "EXECUTION_TIMEOUT", new Error(`timeout:${budget / 1_000}`));
			else if (!ready) finish("start_failed", "SANDBOX_START_FAILED", new SandboxError("SANDBOX_START_FAILED"));
			else if (code === 0) finish("success", null, undefined, 0);
			else finish("command_failed", code === null ? "COMMAND_TERMINATED" : `EXIT_${code}`, undefined, code ?? 1);
		});
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
	}).finally(() => proxy?.close());
}
