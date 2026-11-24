/**
 * T050 drill: create an isolated database (on the local throwaway PostgreSQL)
 * and apply migrations 0001..0030 only, i.e. the pre-migration (pre-0031)
 * baseline schema. Uses the CURRENT workspace code's migration runner (the
 * runner that understands 0031) but with a filtered migration directory.
 *
 * Usage: node --import tsx prepare-db-0030.mts <database-name>
 */
import { readdirSync, rmSync, mkdirSync, symlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { PostgresClient } from "/tmp/t050-build/packages/server/src/persistence/postgres/client.ts";
import { runMigrations } from "/tmp/t050-build/packages/server/src/persistence/postgres/migrate.ts";
import { MIGRATIONS_DIR, PRE_0030_DIR, pgUrl, requirePgAdminUrl } from "./common.ts";

const db = process.argv[2];
if (!db || !/^aaas_t050_[A-Za-z0-9_]+$/.test(db)) throw new Error(`bad database name: ${db}`);

const admin = new PostgresClient({ url: requirePgAdminUrl() });
try {
	const exists = await admin.run("select 1 from pg_database where datname=$1", db);
	if (!exists[0]) await admin.run(`create database ${db}`);
} finally {
	await admin.close();
}

if (existsSync(PRE_0030_DIR)) rmSync(PRE_0030_DIR, { recursive: true, force: true });
mkdirSync(PRE_0030_DIR, { recursive: true });
const all = readdirSync(MIGRATIONS_DIR)
	.filter((file) => file.endsWith(".sql"))
	.sort();
const pre = all.filter((file) => file <= "0030_orchestration_llm_calls.sql");
for (const file of pre) symlinkSync(join(MIGRATIONS_DIR, file), join(PRE_0030_DIR, file));

const client = new PostgresClient({ url: pgUrl(db) });
try {
	const result = await runMigrations(client, { migrationsDir: PRE_0030_DIR });
	const versions = (await client.run("select version from _migrations order by version")).map((row) => String(row.version));
	console.log(
		JSON.stringify({
			database: db,
			applied: result.applied,
			total: versions.length,
			last: versions.at(-1),
			has0031: versions.some((v) => v.startsWith("0031")),
		}),
	);
} finally {
	await client.close();
}
