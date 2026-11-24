// R011 driver part 2: DB-side evidence vs OS process liveness, and PID-reuse-safe identity.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { REPO, HARNESS_DIR, lockHolders, osStartTicks } from "./lock.mjs";

const dbUrl = process.argv[2];
const tenantId = process.argv[3];
if (!dbUrl || !tenantId) throw new Error("usage: scenarios2.mjs <dbUrl> <tenantId>");

const { PostgresClient } = await import(`${REPO}/persistence/postgres/client.ts`);
const admin = new PostgresClient({ url: dbUrl, connectTimeoutSeconds: 5 });
const record = (scenario, observation) => {
	const entry = { scenario, at: new Date().toISOString(), ...observation };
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
	child.stderr.on("data", (chunk) => console.log(`[${tag}:stderr] ${chunk.trim().split("\n")[0]}`));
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
	return rows.map((row) => ({ pid: Number(row.pid), granted: row.granted, backendStart: String(row.backend_start) }));
};
const osAlive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

// ------------------------------- S5 DB lock released while the OS process is still alive
{
	const w1 = startWorker("s5-worker1");
	const ready = await waitForLine(w1, (line) => line.event === "ready");
	const holders = await observeLocks();
	record("S5-db-evidence-vs-process", {
		step: "worker1-ready",
		workerIdentity: ready?.identity,
		lockHolders: holders,
	});
	w1.child.kill("SIGSTOP");
	await sleep(500);
	// The database drops the lock because the backend connection dies, while the
	// frozen OS process is still alive and could still hold execution state.
	await admin.run(`select pg_terminate_backend(${holders[0].pid})`);
	await sleep(500);
	const afterTerminate = await observeLocks();
	const replacement = startWorker("s5-worker2");
	const ready2 = await waitForLine(replacement, (line) => line.event === "ready" || line.event === "start-failed");
	record("S5-db-evidence-vs-process", {
		step: "after-backend-terminated-while-frozen",
		lockHoldersAfterTerminate: afterTerminate,
		dbSaysLockFree: afterTerminate.length === 0,
		osProcessAlive: osAlive(ready.identity.osPid),
		replacementResult: ready2?.event,
		conclusion:
			"数据库锁证据显示原实例已释放，但 OS 进程仍存活 => 锁证据是连接级，不能单独证明进程退出",
	});
	replacement.child.kill("SIGTERM");
	await replacement.exited;
	w1.child.kill("SIGCONT");
	await sleep(300);
	w1.child.kill("SIGTERM");
	await w1.exited;
}

// ------------------------------- S6 PID-reuse-safe identity comparison
{
	const w1 = startWorker("s6-worker1");
	const ready = await waitForLine(w1, (line) => line.event === "ready");
	const identity = ready.identity;
	const check = (pid, ticks) => {
		if (!existsSync(`/proc/${pid}/stat`)) return { present: false, sameProcess: false };
		const actual = osStartTicks(pid);
		return { present: true, recordedTicks: ticks, actualTicks: actual, sameProcess: actual === ticks };
	};
	const sameProcess = check(identity.osPid, identity.osStartTicks);
	const mismatched = check(identity.osPid, identity.osStartTicks + 1);
	record("S6-identity", {
		step: "identity-check",
		workerIdentity: identity,
		checkRecordedIdentity: sameProcess,
		checkWithWrongTicks: mismatched,
		note: "同一 pid 但 starttime 不同即可判定为 PID 复用；当前模型没有把这个身份写入任何表",
	});
	w1.child.kill("SIGKILL");
	await w1.exited;
	const afterKill = check(identity.osPid, identity.osStartTicks);
	record("S6-identity", {
		step: "after-kill",
		checkRecordedIdentity: afterKill,
		dbLockBackendIdentity: { pid: identity.lockBackendPid, backendStart: identity.lockBackendStart },
	});
	const holders = await observeLocks();
	record("S6-identity", {
		step: "lock-state-after-kill",
		lockHolders: holders,
		note: "PG 后端 pid 也会被复用；判定必须用 (pid, backend_start) 组合",
	});
}

await admin.close();
console.log("done");
