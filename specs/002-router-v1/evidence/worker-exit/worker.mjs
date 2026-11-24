// R011 harness worker: runs the REAL production dispatcher (startOrchestrationDispatcher)
// against an isolated database, and reports the worker-instance identity it can prove.
import { REPO, lockHolders, osStartTicks } from "./lock.mjs";

const dbUrl = process.argv[2];
const tenantId = process.argv[3];
if (!dbUrl || !tenantId) throw new Error("usage: worker.mjs <dbUrl> <tenantId>");

const { PostgresClient } = await import(`${REPO}/persistence/postgres/client.ts`);
const { OrchestrationStore } = await import(`${REPO}/orchestration/store.ts`);
const { WorkCredentialBox } = await import(`${REPO}/orchestration/credentials.ts`);
const { startOrchestrationDispatcher } = await import(`${REPO}/orchestration/dispatcher.ts`);

const log = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

const client = new PostgresClient({ url: dbUrl, connectTimeoutSeconds: 5 });
const store = new OrchestrationStore(client, tenantId, new WorkCredentialBox(new Uint8Array(32).fill(7)));
// The dispatcher only needs store + abort + validateOutput for this experiment; no Run is claimed.
const service = {
	store,
	abort: async () => {},
	validateOutput: async () => "",
};

let dispatcher;
try {
	dispatcher = await startOrchestrationDispatcher(service, () => log({ event: "dispatcher-error" }));
} catch (error) {
	log({ event: "start-failed", message: String(error?.message ?? error) });
	process.exit(3);
}

const holders = await lockHolders(client, tenantId);
const holder = holders[0];
const identity = {
	osPid: process.pid,
	osStartTicks: osStartTicks(process.pid),
	lockBackendPid: holder ? Number(holder.pid) : null,
	lockBackendStart: holder ? String(holder.backend_start) : null,
};
log({ event: "ready", identity, lockKeyTenant: tenantId });

let closing = false;
const shutdown = async (reason) => {
	if (closing) return;
	closing = true;
	log({ event: "closing", reason });
	try {
		await dispatcher.close();
		log({ event: "closed" });
	} catch (error) {
		log({ event: "close-error", message: String(error?.message ?? error) });
	}
	await client.close().catch(() => {});
	process.exit(0);
};

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGUSR1", () => log({ event: "heartbeat", at: new Date().toISOString() }));
