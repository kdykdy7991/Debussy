import { createServer } from "node:http";
import { appendFile } from "node:fs/promises";
createServer(async (req,res) => {
 const chunks=[];for await(const chunk of req)chunks.push(chunk);
 const input=JSON.parse(Buffer.concat(chunks).toString());
 await appendFile("/tmp/aaas-process-drill/model-observations.jsonl",JSON.stringify(input)+"\n");
 const replies=(input.messages??[]).filter(m=>m.role==="tool").length;
 if(JSON.stringify(input.messages).includes("expiry-marker") && replies===0) await new Promise(resolve=>setTimeout(resolve,3000));
 if(JSON.stringify(input.messages).includes("switch-marker") && replies===0) await new Promise(resolve=>setTimeout(resolve,60000));
 const resource=input.tools?.find(t=>t.function?.name?.startsWith("mcp_read_resource_"))?.function.name;
 const tool=replies===0?"fixture_lookup":replies===1?resource:null;
 const text=JSON.stringify(input.messages);
 const args=replies===0?{query:text.includes("cancel-marker")?"cancel-marker":text.includes("echo-marker")?"echo-marker":text.includes("run-B-marker")?"run-B-marker":"run-A-marker"}:{uri:"fixture://resource/1"};
 const delta=tool?{role:"assistant",tool_calls:[{index:0,id:`call_${replies}`,type:"function",function:{name:tool,arguments:JSON.stringify(args)}}]}:{role:"assistant",content:"fixture integration success"};
 res.writeHead(200,{"content-type":"text/event-stream"});
 for(const data of [{id:"fixture",object:"chat.completion.chunk",created:1,model:"fake-model",choices:[{index:0,delta,finish_reason:null}]},{id:"fixture",object:"chat.completion.chunk",created:1,model:"fake-model",choices:[{index:0,delta:{},finish_reason:tool?"tool_calls":"stop"}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}])res.write(`data: ${JSON.stringify(data)}\n\n`);
 res.end("data: [DONE]\n\n");
}).listen(18766,"127.0.0.1");
