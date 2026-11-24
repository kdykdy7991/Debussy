import {readFile,stat} from "node:fs/promises";
const f=JSON.parse(await readFile("/tmp/aaas-process-drill/fixture.json","utf8")),id=f.mcpServerId;
const path="/tmp/aaas-process-drill/mcp-observations.jsonl";const before=(await stat(path)).size;
async function run(token,marker,suffix) {
 const headers={authorization:`Bearer ${token}`,"content-type":"application/json","idempotency-key":`${marker}-${Date.now()}`};
 const body={prompt:`Execute ${marker}`,mcp_servers:[id],credentials:{servers:{[id]:{connection:{credential_id:"connection",value:`fixture-connection-secret${suffix}`}}},tools:{[id]:{fixture_lookup:{fixture_token:`fixture-tool-secret${suffix}`}}}}};
 const r=await fetch("http://127.0.0.1:18765/api/aaas/v1/runs",{method:"POST",headers,body:JSON.stringify(body)}),j=await r.json();
 if(r.status!==202)return {submit:r.status};let v;
 for(let i=0;i<80;i++){await new Promise(resolve=>setTimeout(resolve,250));const q=await fetch(`http://127.0.0.1:18765/api/aaas/v1/runs/${j.data.run_id}`,{headers});v=(await q.json()).data;if(!["queued","running"].includes(v.status))break;}
 return {submit:r.status,status:v?.status,result:v?.result,error:v?.error};
}
const [a,b]=await Promise.all([run(f.api.token,"run-A-marker",""),run(process.env.SAME_KEY==="1"?f.api.token:f.api2.token,"run-B-marker","-2")]);
const logs=(await readFile(path,"utf8")).slice(before).trim().split("\n").filter(Boolean).map(x=>JSON.parse(x));
const calls=logs.filter(x=>x.request?.method==="tools/call").map(x=>({auth:x.auth,args:x.request.params.arguments}));
const valid=calls.length===2&&calls.some(x=>x.auth==="Bearer fixture-connection-secret"&&x.args?.token==="fixture-tool-secret"&&x.args.query==="run-A-marker")&&calls.some(x=>x.auth==="Bearer fixture-connection-secret-2"&&x.args?.token==="fixture-tool-secret-2"&&x.args.query==="run-B-marker");
console.log(JSON.stringify({a,b,toolCalls:calls.length,credentialsScoped:valid}));if(!valid||a.status!=="completed"||b.status!=="completed")process.exitCode=1;
