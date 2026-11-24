import {readFile,stat} from "node:fs/promises";
import {PostgresClient} from "/home/hello/workspace/skdy-agent-acceptance/runtimes/pi/packages/server/src/persistence/postgres/client.ts";
const f=JSON.parse(await readFile("/tmp/aaas-process-drill/fixture.json","utf8")),id=f.mcpServerId,secret="fixture-tool-secret";
const log="/tmp/aaas-process-drill/model-observations.jsonl",before=(await stat(log)).size;
const headers={authorization:`Bearer ${f.api.token}`,"content-type":"application/json","idempotency-key":`echo-${Date.now()}`};
const submit=await fetch("http://127.0.0.1:18765/api/aaas/v1/runs",{method:"POST",headers,body:JSON.stringify({prompt:"echo-marker",mcp_servers:[id],credentials:{servers:{[id]:{connection:{credential_id:"connection",value:"fixture-connection-secret"}}},tools:{[id]:{fixture_lookup:{fixture_token:secret}}}}})});
const j=await submit.json();let v;for(let i=0;i<80&&j.data;i++){await new Promise(r=>setTimeout(r,200));const q=await fetch(`http://127.0.0.1:18765/api/aaas/v1/runs/${j.data.run_id}`,{headers});v=(await q.json()).data;if(!["queued","running"].includes(v.status))break;}
const db=new PostgresClient({url:"postgresql://skdy:skdy123@127.0.0.1:5433/aaas_acceptance_20261112_1715"});
const events=await db.run("select e.payload from conversation_events e join orchestration_work_items w on w.conversation_id=e.conversation_id where w.id=$1",j.data.run_id);
const model=(await readFile(log,"utf8")).slice(before);const leaked=JSON.stringify(v).includes(secret)||JSON.stringify(events).includes(secret)||model.includes(secret);
console.log(JSON.stringify({submit:submit.status,status:v?.status,error:v?.error,secretInResultEventsOrModel:leaked}));await db.close();if(v?.status!=="failed"||v?.error?.code!=="MCP_RESULT_BLOCKED"||leaked)process.exitCode=1;
