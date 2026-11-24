// R011 driver: runs the three worker-exit situations against the real dispatcher.
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { REPO, HARNESS_DIR, lockHolders, osStartTicks } from "./lock.mjs";

const dbUrl = process.argv[2];
const tenantId = process.argv[3];
const dbName = process.argv[4];
if (!dbUrl || !tenantId || !dbName) throw new Error("usage: scenarios.mjs <dbUrl> <tenantId> <dbName>");

const { PostgresClient } = await import(`${REPO}/persistence/postgres/client.ts`);
const admin = new PostgresClient({ url: dbUrl, connectTimeoutSeconds: 5 });
const evidence = [];
const record = (scenario, observation) => {
	const entry = { scenario, at: new Date().toISOString(), ...observation };
	evidence.push(entry);
	appendFileSync(`${HARNESS_DIR}/results/evidence.jsonl`, `${JSON.stringify(entry)}\n`);
	console.log(JSON.stringify(entry));
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startWorker(tag) {
	const child = spawn(process.execPath, [`${HARNESS_DIR}/worker.mjs`, dbUrl, tenantId], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	const lines = [];
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		for (const line of chunk.split("\n")) {
			if (line.trim() === "") continue;
			lines.push(line);
			console.log(`[${tag}] ${line}`);
		}
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => console.log(`[${tag}:stderr] ${chunk.trim()}`));
	const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
	return { child, lines, exited };
}

const waitForLine = async (worker, predicate, timeoutMs = 15000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const found = worker.lines.map((line) => JSON.parse(line)).find(predicate);
		if (found) return found;
		await sleep(50);
	}
	return undefined;
};

const observeLocks = async () => {
	const rows = await lockHolders(admin, tenantId);
	return rows.map((row) => ({
		pid: Number(row.pid),
		granted: row.granted,
		backendStart: String(row.backend_start),
		state: String(row.state),
	}));
};

const waitLockFree = async (timeoutMs = 10000) => {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		const holders = await observeLocks();
		if (holders.length === 0) return { free: true, afterMs: Date.now() - started };
		await sleep(25);
	}
	return { free: false, afterMs: Date.now() - started, holders: await observeLocks() };
};

const osAlive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

// ---------------------------------------------------------------- S1 normal exit
{
	const w1 = startWorker("s1-worker1");
	const ready = await waitForLine(w1, (line) => line.event === "ready");
	const holders = await observeLocks();
	record("S1-normal-exit", {
		step: "worker1-ready",
		workerIdentity: ready?.identity,
		lockHolders: holders,
		lockHeld: holders.length > 0,
	});
	w1.child.kill("SIGTERM");
	const closed = await waitForLine(w1, (line) => line.event === "closed");
	const exit = await w1.exited;
	const freed = await waitLockFree();
	record("S1-normal-exit", {
		step: "after-sigterm",
		gracefulCloseObserved: closed !== undefined,
		childExit: exit,
		lockReleasedAfterMs: freed.afterMs,
		lockFree: freed.free,
	});
	// A replacement worker must be able to take the tenant lock.
	const w2 = startWorker("s1-worker2");
	const ready2 = await waitForLine(w2, (line) => line.event === "ready" || line.event === "start-failed");
	record("S1-normal-exit", {
		step: "replacement-worker",
		result: ready2?.event,
		message: ready2?.message,
		newIdentity: ready2?.identity,
	});
	w2.child.kill("SIGTERM");
	await w2.exited;
}

// ---------------------------------------------------------------- S2 forced exit
{
	const w1 = startWorker("s2-worker1");
	const ready = await waitForLine(w1, (line) => line.event === "ready");
	const holders = await observeLocks();
	record("S2-forced-exit", {
		step: "worker1-ready",
		workerIdentity: ready?.identity,
		lockHolders: holders,
	});
	const killedAt = Date.now();
	w1.child.kill("SIGKILL");
	const exit = await w1.exited;
	const freed = await waitLockFree();
	record("S2-forced-exit", {
		step: "after-sigkill",
		childExit: exit,
		osProcessAlive: osAlive(ready.identity.osPid),
		lockReleasedAfterMs: freed.afterMs,
		lockFree: freed.free,
		observerNote: "lock release is observed by PostgreSQL when the backend connection drops",
	});
	const w2 = startWorker("s2-worker2");
	const ready2 = await waitForLine(w2, (line) => line.event === "ready" || line.event === "start-failed");
	record("S2-forced-exit", {
		step: "replacement-worker",
		result: ready2?.event,
		newIdentity: ready2?.identity,
		identityChanged:
			ready2?.identity &&
			ready?.identity &&
			ready2.identity.lockBackendPid !== ready.identity.lockBackendPid,
	});
	w2.child.kill("SIGTERM");
	await w2.exited;
}

// ---------------------------------------------------------------- S3 lost contact only
{
	const w1 = startWorker("s3-worker1");
	const ready = await waitForLine(w1, (line) => line.event === "ready");
	const holders = await observeLocks();
	record("S3-lost-contact", { step: "worker1-ready", workerIdentity: ready?.identity, lockHolders: holders });
	w1.child.kill("SIGSTOP");
	await sleep(1000);
	const stillHeld = await observeLocks();
	const replacement = startWorker("s3-worker2");
	const ready2 = await waitForLine(replacement, (line) => line.event === "ready" || line.event === "start-failed");
	record("S3-lost-contact", {
		step: "worker1-frozen",
		osProcessAlive: osAlive(ready.identity.osPid),
		osProcessState: (await import("node:fs")).readFileSync(`/proc/${ready.identity.osPid}/stat`, "utf8").split(") ")[1].split(" ")[0],
		lockStillHeld: stillHeld.length > 0,
		lockHolders: stillHeld,
		replacementResult: ready2?.event,
		replacementMessage: ready2?.message,
		conclusion:
			ready2?.event === "start-failed"
				? "原实例仍持有租户锁，替代 worker 无法接管 => 原实例存活，禁止释放执行占用"
				: "替换 worker 取得锁：原实例不可证明存活",
	});
	replacement.child.kill("SIGTERM");
	await replacement.exited;
	w1.child.kill("SIGCONT");
	await sleep(300);
	w1.child.kill("SIGTERM");
	await w1.exited;
	const freed = await waitLockFree();
	record("S3-lost-contact", { step: "cleanup", lockFree: freed.free });
}

// ------------------------------------------- S4 connection loss while process stays alive
{
	const w1 = startWorker("s4-worker1");
	const ready = await waitForLine(w1, (line) => line.event === "ready");
	const holders = await observeLocks();
	record("S4-connection-loss", { step: "worker1-ready", workerIdentity: ready?.identity, lockHolders: holders });
	await admin.run(`select pg_terminate_backend(${holders[0].pid})`);
	const freed = await waitLockFree();
	const errLine = await waitForLine(w1, (line) => line.event === "dispatcher-error", 8000);
	record("S4-connection-loss", {
		step: "after-pg-terminate-backend",
		lockFree: freed.free,
		lockReleasedAfterMs: freed.afterMs,
		osProcessAlive: osAlive(ready.identity.osPid),
		dispatcherSelfFenced: errLine !== undefined,
		conclusion: "持锁连接被中断时 worker 进程崩溃退出（postgres.js 未捕获异常）；锁释放与进程死亡同时发生，但进程死亡是驱动副作用，不是受控退出",
	});
	const w2 = startWorker("s4-worker2");
	const ready2 = await waitForLine(w2, (line) => line.event === "ready" || line.event === "start-failed");
	record("S4-connection-loss", { step: "replacement-worker", result: ready2?.event, newIdentity: ready2?.identity });
	w2.child.kill("SIGTERM");
	await w2.exited;
	w1.child.kill("SIGTERM");
	await w1.exited;
}

writeFileSync(`${HARNESS_DIR}/results/evidence.json`, JSON.stringify(evidence, null, 2));
await admin.close();
console.log("done");
