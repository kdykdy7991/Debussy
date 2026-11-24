// R011 harness: explicitly drop one experiment database.
//
// This is the only place in the harness that removes a database, and it only
// runs when the operator invokes it directly. The name must be scoped to this
// experiment so a typo cannot hit a business database.
//
// Usage:
//   node drop.mjs "<admin-connection-url>" "<db-name>"
const NAME_PATTERN = /^r011_[a-z0-9_]{1,40}$/;

const adminUrl = process.argv[2];
const dbName = process.argv[3];
if (!adminUrl || !dbName) {
	throw new Error('usage: drop.mjs "<admin-connection-url>" "<db-name>"');
}
if (!NAME_PATTERN.test(dbName)) {
	throw new Error(`database name must match ${NAME_PATTERN} (refusing: ${dbName})`);
}

const parsed = new URL(adminUrl);
const maintenanceDatabase = parsed.pathname.replace(/^\//, "");
if (maintenanceDatabase !== "postgres" && !maintenanceDatabase.endsWith("_test")) {
	throw new Error(
		`refusing to use a non-isolated maintenance database "${maintenanceDatabase}"; ` +
			"use a dedicated test instance whose database is postgres or ends with _test",
	);
}
parsed.password = "";

const REPO = "/home/hello/workspace/skdy-agent-acceptance/runtimes/pi/packages/server/src";
const { PostgresClient } = await import(`${REPO}/persistence/postgres/client.ts`);

const admin = new PostgresClient({ url: adminUrl, connectTimeoutSeconds: 5 });
await admin.run(`drop database ${dbName}`);
await admin.close();

console.log(
	JSON.stringify({
		dbName,
		host: parsed.hostname,
		port: parsed.port === "" ? "default" : parsed.port,
		maintenanceDatabase,
		dropped: true,
	}),
);
