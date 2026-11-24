import {readFile,stat} from "node:fs/promises";
import {PostgresClient} from "/home/hello/workspace/skdy-agent-acceptance/runtimes/pi/packages/server/src/persistence/postgres/client.ts";
const f=JSON.parse(await readFile("/tmp/aaas-process-drill/fixture.json","utf8")),id=f.mcpServerId;
const db=new PostgresClient({url:"postgresql://skdy:skdy123@127.0.0.1:5433/aaas_acceptance_20261112_1715"});
const before=(await stat("/tmp/aaas-process-drill/mcp-observations.jsonl")).size;
const headers={authorization:`Bearer ${f.api.token}`,"content-type":"application/json","idempotency-key":`expiry-${Date.now()}`};
const marker=`expiry-marker-${Date.now()}`;
const submit=await fetch("http://127.0.0.1:18765/api/aaas/v1/runs",{method:"POST",headers,body:JSON.stringify({prompt:marker,mcp_servers:[id],credentials:{servers:{[id]:{connection:{credential_id:"connection",value:"fixture-connection-secret"}}},tools:{[id]:{fixture_lookup:{fixture_token:"fixture-tool-secret"}}}}})});
const j=await submit.json();if(!j.data)throw Error(`submit ${submit.status}`);
let modelStarted=false;for(let i=0;i<50;i++){if((await readFile("/tmp/aaas-process-drill/model-observations.jsonl","utf8")).includes(marker)){modelStarted=true;break;}await new Promise(r=>setTimeout(r,100));}if(!modelStarted)throw Error("model did not start");
await db.run("update orchestration_credentials c set expires_at=now()-interval '1 second' from orchestration_assignments a where a.credential_id=c.id and a.work_item_id=$1",j.data.run_id);
let v;for(let i=0;i<70;i++){await new Promise(r=>setTimeout(r,200));const q=await fetch(`http://127.0.0.1:18765/api/aaas/v1/runs/${j.data.run_id}`,{headers});v=(await q.json()).data;if(!["queued","running"].includes(v.status))break;}
const logs=(await readFile("/tmp/aaas-process-drill/mcp-observations.jsonl","utf8")).slice(before).trim();
console.log(JSON.stringify({submit:submit.status,status:v?.status,error:v?.error,downstreamRequests:logs?logs.split("\n").length:0}));
await db.close();if(v?.status!=="failed"||v?.error?.code!=="CREDENTIAL_EXPIRED"||logs)process.exitCode=1;
