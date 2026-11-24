import {readFile} from "node:fs/promises";
const f=JSON.parse(await readFile("/tmp/aaas-process-drill/fixture.json","utf8")),id=f.mcpServerId;
const headers={authorization:`Bearer ${f.api.token}`,"content-type":"application/json","idempotency-key":`bad-auth-${Date.now()}`};
const submit=await fetch("http://127.0.0.1:18765/api/aaas/v1/runs",{method:"POST",headers,body:JSON.stringify({prompt:"bad auth",mcp_servers:[id],credentials:{servers:{[id]:{connection:{credential_id:"connection",value:"fixture-invalid-connection"}}},tools:{[id]:{fixture_lookup:{fixture_token:"fixture-tool-secret"}}}}})});
const j=await submit.json();let v;for(let i=0;i<70&&j.data;i++){await new Promise(r=>setTimeout(r,200));const q=await fetch(`http://127.0.0.1:18765/api/aaas/v1/runs/${j.data.run_id}`,{headers});v=(await q.json()).data;if(!["queued","running"].includes(v.status))break;}
console.log(JSON.stringify({submit:submit.status,status:v?.status,error:v?.error}));if(v?.status!=="failed"||v?.error?.code!=="MCP_AUTH_FAILED")process.exitCode=1;
