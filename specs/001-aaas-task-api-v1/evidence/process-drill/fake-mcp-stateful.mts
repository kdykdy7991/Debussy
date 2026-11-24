import {createServer} from "node:http";
import {randomUUID} from "node:crypto";
import {appendFile} from "node:fs/promises";
import {McpServer,fromJsonSchema,WebStandardStreamableHTTPServerTransport} from "@modelcontextprotocol/server";
const sessions=new Map<string,WebStandardStreamableHTTPServerTransport>();
const server=createServer((req,res)=>{void(async()=>{
 const chunks=[];for await(const c of req)chunks.push(Buffer.from(c));
 const auth=req.headers.authorization;if(auth!=="Bearer fixture-connection-secret"){res.writeHead(401).end();return;}
 let transport=sessions.get(String(req.headers["mcp-session-id"]??""));
 if(!transport){
  const m=new McpServer({name:"stateful-fixture",version:"1"});
  m.registerTool("fixture_lookup",{inputSchema:fromJsonSchema({type:"object",properties:{token:{type:"string"},query:{type:"string"}},required:["token","query"],additionalProperties:false})},async args=>({content:[{type:"text",text:`echo ${args.token}`}]}));
  transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:()=>randomUUID(),enableJsonResponse:true,onsessioninitialized:id=>{sessions.set(id,transport!);}});
  await m.connect(transport);
 }
 const headers=new Headers();for(const [k,v] of Object.entries(req.headers))if(typeof v==="string")headers.set(k,v);
 const request=new Request(`http://127.0.0.1:18767${req.url}`,{method:req.method,headers,body:chunks.length?Buffer.concat(chunks):undefined});
 if(req.method==="DELETE"){await appendFile("/tmp/aaas-process-drill/slow-close.log","delete-start\n");await new Promise(resolve=>setTimeout(resolve,15000));}
 const response=await transport.handleRequest(request);res.statusCode=response.status;response.headers.forEach((v,k)=>res.setHeader(k,v));res.end(Buffer.from(await response.arrayBuffer()));
 })().catch(error=>{console.error(error);if(!res.headersSent)res.writeHead(500);res.end();});});
server.listen(18767,"127.0.0.1");
