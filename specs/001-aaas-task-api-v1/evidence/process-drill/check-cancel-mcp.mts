import {readFile,stat} from "node:fs/promises";
const f=JSON.parse(await readFile("/tmp/aaas-process-drill/fixture.json","utf8")),id=f.mcpServerId;
const log="/tmp/aaas-process-drill/mcp-observations.jsonl",before=(await stat(log)).size;
const headers={authorization:`Bearer ${f.api.token}`,"content-type":"application/json","idempotency-key":`cancel-mcp-${Date.now()}`};
const submit=await fetch("http://127.0.0.1:18765/api/aaas/v1/runs",{method:"POST",headers,body:JSON.stringify({prompt:"cancel-marker",mcp_servers:[id],credentials:{servers:{[id]:{connection:{credential_id:"connection",value:"fixture-connection-secret"}}},tools:{[id]:{fixture_lookup:{fixture_token:"fixture-tool-secret"}}}}})});
const j=await submit.json();if(!j.data)throw Error(`submit ${submit.status}`);
let observed=false;for(let i=0;i<80;i++){const text=(await readFile(log,"utf8")).slice(before);if(text.includes('"tool":"fixture_lookup"')&&text.includes('"query":"cancel-marker"')){observed=true;break;}await new Promise(r=>setTimeout(r,100));}
const r=await fetch(`http://127.0.0.1:18765/api/aaas/v1/runs/${j.data.run_id}/cancel`,{method:"POST",headers,body:"{}"});const cancel=await r.json();
let signal=false,connectionAborted=false;for(let i=0;i<50;i++){const text=(await readFile(log,"utf8")).slice(before);signal=text.includes('"cancelSignal":true');connectionAborted=text.includes('"connectionAborted":true');if(signal||connectionAborted)break;await new Promise(r=>setTimeout(r,100));}
await new Promise(resolve=>setTimeout(resolve,16000));
const after=await fetch(`http://127.0.0.1:18765/api/aaas/v1/runs/${j.data.run_id}`,{headers});const view=await after.json();
console.log(JSON.stringify({submit:submit.status,toolStarted:observed,cancelHttp:r.status,status:cancel.data?.status,mcpCancelSignal:signal,connectionAborted,after:view.data?.status}));
if(!observed||cancel.data?.status!=="cancelled"||view.data?.status!=="cancelled"||!connectionAborted)process.exitCode=1;
