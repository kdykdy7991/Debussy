// R011 harness: create ONE new isolated database and apply the repo migrations.
//
// Safety rules enforced here:
// - The isolated connection must be passed explicitly (no default, no env fallback).
// - Only a new database is created; an existing database with the same name is a
//   hard failure. Nothing is ever dropped implicitly.
// - The database name must be clearly scoped to this experiment.
// - Output never contains credentials.
//
// Usage:
//   node setup.mjs "<admin-connection-url>" "<db-name>"
// Cleanup is a separate, explicit step:
//   node drop.mjs "<admin-connection-url>" "<db-name>"
const REPO = "/home/hello/workspace/skdy-agent-acceptance/runtimes/pi/packages/server/src";
const NAME_PATTERN = /^r011_[a-z0-9_]{1,40}$/;

const adminUrl = process.argv[2];
const dbName = process.argv[3];
if (!adminUrl || !dbName) {
	throw new Error('usage: setup.mjs "<admin-connection-url>" "<db-name>"');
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

const { PostgresClient } = await import(`${REPO}/persistence/postgres/client.ts`);
const { runMigrations } = await import(`${REPO}/persistence/postgres/migrate.ts`);

const admin = new PostgresClient({ url: adminUrl, connectTimeoutSeconds: 5 });
const existing = await admin.run("select 1 from pg_database where datname = $1", dbName);
if (existing.length > 0) {
	await admin.close();
	throw new Error(
		`database "${dbName}" already exists; refusing to reuse or drop it ` +
			"(drop it explicitly with drop.mjs)",
	);
}
await admin.run(`create database ${dbName}`);
await admin.close();

const target = new URL(adminUrl);
target.pathname = `/${dbName}`;
const client = new PostgresClient({ url: target.toString(), connectTimeoutSeconds: 5 });
const result = await runMigrations(client, { log: () => {} });
await client.close();

console.log(
	JSON.stringify({
		dbName,
		host: parsed.hostname,
		port: parsed.port === "" ? "default" : parsed.port,
		maintenanceDatabase,
		applied: result.applied.length,
	}),
);
