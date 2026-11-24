import {readFile} from "node:fs/promises";
import {PostgresClient} from "/home/hello/workspace/skdy-agent-acceptance/runtimes/pi/packages/server/src/persistence/postgres/client.ts";
const f=JSON.parse(await readFile("/tmp/aaas-process-drill/fixture.json","utf8"));
const db=new PostgresClient({url:"postgresql://skdy:skdy123@127.0.0.1:5433/aaas_acceptance_20261112_1715"});
const [row]=await db.run("select w.state,a.state as assignment_state,a.error from orchestration_work_items w join orchestration_assignments a on a.work_item_id=w.id where w.id=$1",f.switchRun);
console.log(JSON.stringify(row));await db.close();
