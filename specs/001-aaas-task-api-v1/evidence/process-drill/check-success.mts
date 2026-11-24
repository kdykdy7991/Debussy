import { readFile } from "node:fs/promises";
const f=JSON.parse(await readFile("/tmp/aaas-process-drill/fixture.json","utf8"));
const url="http://127.0.0.1:18765";
async function request(path, method, token, body, idem){const r=await fetch(url+path,{method,headers:{authorization:`Bearer ${token}`,"content-type":"application/json","idempotency-key":idem},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,body:await r.json()};}
const old=await request(`/api/aaas/v1/integrations/${f.legacy.id}/runs`,"POST",f.legacy.token,{prompt:"reply"},`legacy-success-${Date.now()}`);
const modern=await request("/api/aaas/v1/runs","POST",f.api.token,{prompt:"reply",mcp_servers:[]},`key-success-${Date.now()}`);
let a,b;
for(let i=0;i<25;i++) {await new Promise(r=>setTimeout(r,400));if(old.body.data)a=await request(`/api/aaas/v1/runs/${old.body.data.run_id}`,"GET",f.legacy.token,undefined,"x");if(modern.body.data)b=await request(`/api/aaas/v1/runs/${modern.body.data.run_id}`,"GET",f.api.token,undefined,"x");if(a?.body.data && b?.body.data && !["queued","running"].includes(a.body.data.status) && !["queued","running"].includes(b.body.data.status))break;}
console.log(JSON.stringify({oldSubmit:old.status,newSubmit:modern.status,oldStatus:a?.body.data?.status,oldError:a?.body.data?.error,newStatus:b?.body.data?.status,newError:b?.body.data?.error,oldResult:a?.body.data?.result,newResult:b?.body.data?.result}));
