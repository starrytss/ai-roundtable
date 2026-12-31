import http from 'node:http'; import fs from 'node:fs';
const script=JSON.parse(process.env.SCRIPT||'[]'); let n=0;
http.createServer((q,r)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{
  fs.appendFileSync(process.env.LOG,JSON.stringify({m:q.method,u:q.url,b})+'\n');
  if(q.method==='GET'){r.setHeader('content-type','application/json');return r.end(JSON.stringify({object:'list',data:[{id:'muse-spark-1.3',object:'model'},{id:'muse-spark-1.2',object:'model'}]}));}
  let j={};try{j=JSON.parse(b)}catch{}
  if(process.env.STATUS){r.statusCode=+process.env.STATUS;r.setHeader('content-type','application/json');return r.end(JSON.stringify({error:{message:process.env.MSG||'nope',type:'x',code:'x'}}));}
  const main=(j.tools||[]).length>0; const step=main?script[n++]:null;
  const id='resp_'+n; const item=step?{type:'function_call',id:'fc_'+n,call_id:'call_'+n,name:step.name,...(step.ns===0?{}:{namespace:'muse'}),arguments:JSON.stringify(step.args),status:'completed'}:{type:'message',id:'msg_'+n,role:'assistant',status:'completed',content:[{type:'output_text',text:'最終答案 FINAL',annotations:[]}]};
  const resp={id,object:'response',created_at:1,status:'completed',model:j.model,output:[item],usage:{input_tokens:10,output_tokens:5,total_tokens:15,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}};
  r.setHeader('content-type','text/event-stream'); let s=0; const e=(t,o)=>r.write(`event: ${t}\ndata: ${JSON.stringify({type:t,sequence_number:s++,...o})}\n\n`);
  e('response.created',{response:{...resp,status:'in_progress',output:[]}});
  e('response.output_item.added',{output_index:0,item:step?{...item,arguments:'',status:'in_progress'}:{...item,content:[],status:'in_progress'}});
  if(step){e('response.function_call_arguments.delta',{item_id:item.id,output_index:0,delta:item.arguments});e('response.function_call_arguments.done',{item_id:item.id,output_index:0,arguments:item.arguments});}
  else{e('response.content_part.added',{item_id:item.id,output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}});e('response.output_text.delta',{item_id:item.id,output_index:0,content_index:0,delta:'最終答案 FINAL'});e('response.output_text.done',{item_id:item.id,output_index:0,content_index:0,text:'最終答案 FINAL'});}
  e('response.output_item.done',{output_index:0,item});e('response.completed',{response:resp});r.write('data: [DONE]\n\n');r.end();
});}).listen(+process.env.PORT,'127.0.0.1');
