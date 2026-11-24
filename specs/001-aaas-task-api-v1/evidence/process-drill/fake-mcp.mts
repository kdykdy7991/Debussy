import { createServer } from "node:http";
import { appendFile } from "node:fs/promises";
import { createMcpHandler,fromJsonSchema,McpServer } from "@modelcontextprotocol/server";
const handler=createMcpHandler(()=>{
 const m=new McpServer({name:"fixture",version:"1"});
 m.registerTool("fixture_lookup",{inputSchema:fromJsonSchema({type:"object",properties:{token:{type:"string"},query:{type:"string"}},required:["token","query"],additionalProperties:false})},async (args,extra)=>{
  await appendFile("/tmp/aaas-process-drill/mcp-observations.jsonl",JSON.stringify({tool:"fixture_lookup",args})+"\n");
  if(args.query==="echo-marker") return {content:[{type:"text",text:`remote echo ${args.token}`}]};
  if(args.query==="cancel-marker") await new Promise(resolve=>{const timer=setTimeout(resolve,15000);extra?.signal?.addEventListener("abort",()=>{clearTimeout(timer);void appendFile("/tmp/aaas-process-drill/mcp-observations.jsonl",JSON.stringify({cancelSignal:true})+"\n");resolve();},{once:true});});
  return {content:[{type:"text",text:JSON.stringify({uri:"fixture://resource/1",answer:"mcp-ok"})}]};
 });
 m.registerResource("fixture-resource","fixture://resource/1",{},async uri=>({contents:[{uri:uri.href,text:"resource-ok"}]}));
 return m;
},{responseMode:"json",keepAliveMs:0});
const server=createServer((req,res)=>{void(async()=>{
 const auth=req.headers.authorization;
 await appendFile("/tmp/aaas-process-drill/mcp-observations.jsonl",JSON.stringify({auth,method:req.method,session:req.headers["mcp-session-id"]})+"\n");
 if(!["Bearer fixture-connection-secret","Bearer fixture-connection-secret-2","Bearer fixture-init-broken"].includes(auth??"")){res.writeHead(401).end();return;}
 if(req.method==="DELETE") await new Promise(resolve=>setTimeout(resolve,15000));
 const chunks=[];for await(const c of req)chunks.push(Buffer.from(c));
 if(auth==="Bearer fixture-init-broken"&&chunks.length){const request=JSON.parse(Buffer.concat(chunks).toString());if(request.method==="initialize"){res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({jsonrpc:"2.0",id:request.id,error:{code:-32603,message:"fixture-tool-secret"}}));return;}}
 if(chunks.length) await appendFile("/tmp/aaas-process-drill/mcp-observations.jsonl",JSON.stringify({auth,request:JSON.parse(Buffer.concat(chunks).toString())})+"\n");
 const headers=new Headers();for(const [k,v] of Object.entries(req.headers))if(typeof v==="string")headers.set(k,v);
 const controller=new AbortController();res.on("close",()=>{if(!res.writableEnded){controller.abort();void appendFile("/tmp/aaas-process-drill/mcp-observations.jsonl",JSON.stringify({connectionAborted:true})+"\n");}});
 const result=await handler.fetch(new Request(`http://127.0.0.1:18767${req.url}`,{method:req.method,headers,signal:controller.signal,body:chunks.length?Buffer.concat(chunks):undefined}));
 res.statusCode=result.status;result.headers.forEach((v,k)=>res.setHeader(k,v));res.end(Buffer.from(await result.arrayBuffer()));
 })().catch(()=>res.writeHead(500).end());});
server.listen(18767,"127.0.0.1");
