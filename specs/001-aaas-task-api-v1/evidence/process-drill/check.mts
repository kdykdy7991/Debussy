import { readFile } from "node:fs/promises";
import { PostgresClient } from "/home/hello/workspace/skdy-agent-acceptance/runtimes/pi/packages/server/src/persistence/postgres/client.ts";
const fixture=JSON.parse(await readFile("/tmp/aaas-process-drill/fixture.json","utf8"));
const admin=(await readFile("/tmp/aaas-process-drill/admin","utf8")).trim();
const url="http://127.0.0.1:18765";
async function call(path,method,token,body) { const r=await fetch(url+path,{method,headers:{authorization:`Bearer ${token}`,"content-type":"application/json","idempotency-key":"process-test"},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,body:await r.json()}; }
const list=await call("/api/admin/v1/orchestration/integrations","GET",admin);
const key=await call("/api/aaas/v1/runs","POST",fixture.api.token,{prompt:"new disabled",mcp_servers:[]});
const legacy=await call(`/api/aaas/v1/integrations/${fixture.legacy.id}/runs`,"POST",fixture.legacy.token,{prompt:"legacy task"});
await new Promise(r=>setTimeout(r,2500));
const db=new PostgresClient({url:"postgresql://skdy:skdy123@127.0.0.1:5433/aaas_acceptance_20261112_1715"});
const [pending]=await db.run("select state from orchestration_work_items where id=$1",fixture.pending.run_id);
const [old]=legacy.body.data ? await db.run("select state from orchestration_work_items where id=$1",legacy.body.data.run_id) : [];
console.log(JSON.stringify({listStatus:list.status,carrierVisible:JSON.stringify(list.body).includes(fixture.carrier),newSubmit:key.status,legacySubmit:legacy.status,legacyState:old?.state,pendingKeyState:pending?.state}));
await db.close();
