import {readFile,writeFile} from "node:fs/promises";
const f=JSON.parse(await readFile("/tmp/aaas-process-drill/fixture.json","utf8")),id=f.mcpServerId;
const headers={authorization:`Bearer ${f.api.token}`,"content-type":"application/json","idempotency-key":`switch-${Date.now()}`};
const marker=`switch-marker-${Date.now()}`;
const r=await fetch("http://127.0.0.1:18765/api/aaas/v1/runs",{method:"POST",headers,body:JSON.stringify({prompt:marker,mcp_servers:[id],credentials:{servers:{[id]:{connection:{credential_id:"connection",value:"fixture-connection-secret"}}},tools:{[id]:{fixture_lookup:{fixture_token:"fixture-tool-secret"}}}}})});
const j=await r.json();if(!j.data)throw Error(`submit ${r.status}`);f.switchRun=j.data.run_id;await writeFile("/tmp/aaas-process-drill/fixture.json",JSON.stringify(f),{mode:0o600});
let status,started=false;for(let i=0;i<80;i++){await new Promise(resolve=>setTimeout(resolve,100));const q=await fetch(`http://127.0.0.1:18765/api/aaas/v1/runs/${f.switchRun}`,{headers});status=(await q.json()).data.status;started=(await readFile("/tmp/aaas-process-drill/model-observations.jsonl","utf8")).includes(marker);if(status==="running"&&started)break;}
console.log(JSON.stringify({submit:r.status,status,modelStarted:started}));if(status!=="running"||!started)process.exitCode=1;
