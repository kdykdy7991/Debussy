import {readFile,writeFile} from "node:fs/promises";
import {PostgresClient} from "/home/hello/workspace/skdy-agent-acceptance/runtimes/pi/packages/server/src/persistence/postgres/client.ts";
import {ApiKeyStore} from "/home/hello/workspace/skdy-agent-acceptance/runtimes/pi/packages/server/src/orchestration/api-key.ts";
const f=JSON.parse(await readFile("/tmp/aaas-process-drill/fixture.json","utf8"));
const db=new PostgresClient({url:"postgresql://skdy:skdy123@127.0.0.1:5433/aaas_acceptance_20261112_1715"});
const keys=new ApiKeyStore(db,"17b0d6c2-6b39-42aa-89d9-7fbd4b078191");f.api2=await keys.create("second-isolation");await keys.setGrants(f.api2.record.keyId,[f.mcpServerId]);
await writeFile("/tmp/aaas-process-drill/fixture.json",JSON.stringify(f),{mode:0o600});await db.close();console.log("second Key created");
