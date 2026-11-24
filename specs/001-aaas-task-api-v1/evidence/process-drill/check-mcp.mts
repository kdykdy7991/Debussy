import {readFile} from "node:fs/promises";
const f=JSON.parse(await readFile("/tmp/aaas-process-drill/fixture.json","utf8"));
const url="http://127.0.0.1:18765",id=f.mcpServerId;
async function request(path,method,body){const r=await fetch(url+path,{method,headers:{authorization:`Bearer ${f.api.token}`,"content-type":"application/json","idempotency-key":`mcp-${Date.now()}`},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,body:await r.json()};}
const submit=await request("/api/aaas/v1/runs","POST",{prompt:"call the fixture tool and then read the resource",mcp_servers:[id],credentials:{servers:{[id]:{connection:{credential_id:"connection",value:"fixture-connection-secret"}}},tools:{[id]:{fixture_lookup:{fixture_token:"fixture-tool-secret"}}}}});
let view;for(let i=0;i<60&&submit.body.data;i++){await new Promise(r=>setTimeout(r,500));view=await request(`/api/aaas/v1/runs/${submit.body.data.run_id}`,"GET");if(!["queued","running"].includes(view.body.data?.status))break;}
console.log(JSON.stringify({submit:submit.status,status:view?.body.data?.status,error:view?.body.data?.error,result:view?.body.data?.result}));
