import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {prepareRequest,complete,providerError} from '../protocol/transport.mjs';
import {readConfig,configStatus} from '../protocol/adapters.mjs';
import {decodeStream} from '../protocol/stream.mjs';
import {createRuntime} from '../server/node/runtime.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const load=name=>readConfig(readFileSync(new URL('../../examples/providers/'+name+'.env.example',import.meta.url),'utf8'));
const destinations={
 openai:'api.openai.com/v1/responses',claude:'api.anthropic.com/v1/messages',gemini:'generativelanguage.googleapis.com/v1beta/models/replace-with-your-model:generateContent',
 deepseek:'api.deepseek.com/chat/completions',grok:'api.x.ai/v1/responses',kimi:'api.moonshot.cn/v1/chat/completions',
 qwen:'dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',doubao:'ark.cn-beijing.volces.com/api/v3/chat/completions',
 glm:'open.bigmodel.cn/api/paas/v4/chat/completions',minimax:'api.minimax.cn/v1/chat/completions',
 openrouter:'openrouter.ai/api/v1/chat/completions',siliconflow:'api.siliconflow.cn/v1/chat/completions',
 ollama:'127.0.0.1:11434/v1/chat/completions',lmstudio:'127.0.0.1:1234/v1/chat/completions',custom:'example.invalid/v1/chat/completions'};
const body={message:'天气'},usage={input_tokens:10,output_tokens:3};
const fixtures={
 'chat-completions':[{choices:[{message:{content:'收到'},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:3}},
 [{choices:[{delta:{reasoning_content:'private'}}]},{choices:[{delta:{content:'收到'}}]},{choices:[{finish_reason:'stop',delta:{}}]},{choices:[],usage:{prompt_tokens:10,completion_tokens:3}},'[DONE]']],
 responses:[{status:'completed',output_text:'收到',usage},[{type:'response.output_text.delta',delta:'收到'},{type:'response.completed',response:{status:'completed',usage}}]],
 'anthropic-messages':[{stop_reason:'end_turn',content:[{type:'text',text:'收到'}],usage},
 [{type:'message_start',message:{usage:{input_tokens:10,output_tokens:0}}},{type:'content_block_delta',delta:{type:'text_delta',text:'收到'}},{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:3}},{type:'message_stop'}]],
 gemini:[{candidates:[{finishReason:'STOP',content:{parts:[{thought:true,text:'private'},{text:'收到'}]}}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:3,totalTokenCount:13}},
 [{candidates:[{content:{parts:[{text:'private',thought:true},{text:'收到'}]}}]},{candidates:[{finishReason:'STOP'}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:3,totalTokenCount:13}}]]
};
const cap={dailyTokens:100000,monthlyMicroUsd:1000000,callTokens:10000,callMicroUsd:100000};
function sse(rows){
 const bytes=Buffer.from(': ping\r\n\r\n'+rows.map(x=>'data: '+(typeof x==='string'?x:JSON.stringify(x))+'\r\n\r\n').join(''));
 return new Response(new ReadableStream({start(c){for(const b of bytes)c.enqueue(Uint8Array.of(b));c.close()}}),{headers:{'Content-Type':'text/event-stream'}});
}
async function frames(format,rows){
 const out=[];
 for await(const frame of decodeStream(format,sse(rows),{current:()=>true,source:'mock',requestId:'check'}))out.push(JSON.parse(frame.split('data: ')[1]));
 return out;
}
for(const [name,address] of Object.entries(destinations))test(name+' config, dispatch, settlement and SSE',async t=>{
 const c=load(name),local=address.startsWith('127.'),env=local?{}:{[c.ELYU_KEY_ENV]:'sample-'+name};
 const url=(local?'http://':'https://')+address;
 assert.equal(configStatus(c,env).keyState,local?'optional':'present');
 const [json,rows]=fixtures[c.ELYU_FORMAT];
 const dir=mkdtempSync(join(tmpdir(),'elyu-format-'));
 const rate={unit:'tokens',inputMicroUsdPerMillion:1000000,outputMicroUsdPerMillion:1000000};
 const runtime=createRuntime({...env,AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false',BUDGET_ENABLED:'true',BUDGET_CONFIG_JSON:JSON.stringify({
  global:cap,pools:{general:cap,voice:cap,health:cap},rates:{[new URL(url).origin+'|'+c.ELYU_MODEL]:rate}})},{dataDir:dir});
 t.after(async()=>{await runtime.close();rmSync(dir,{recursive:true,force:true})});
 let calls=0;
 const reply=await complete(c,body,{runtime,requestId:'check',assertAuthorized:()=>true,transport:async(target,opts)=>{
  calls++;assert.equal(target,url);assert.equal(opts.redirect,'error');assert.ok(opts.body.includes('天气'));
  const headers=opts.headers;
  if(local)assert.equal(headers.Authorization,undefined);
  else if(name==='claude')assert.equal(headers['x-api-key'],'sample-claude');
  else if(name==='gemini')assert.equal(headers['x-goog-api-key'],'sample-gemini');
  else assert.equal(headers.Authorization,'Bearer sample-'+name);
  if(name==='deepseek')assert.equal(JSON.parse(opts.body).thinking.type,'disabled');
  return Response.json(json);
 }});
 assert.equal(calls,1);assert.equal(reply.text,'收到');assert.equal(reply.receipt.usage.totalTokens,13);
 assert.equal((await runtime.env.CHAT_LIMITER.getByName('chat-global').budgetStatus()).scopes.general.reportedTokens,13);
 const req=prepareRequest(c,body,{env,stream:true});
 if(name==='gemini')assert.ok(req.url.endsWith(':streamGenerateContent?alt=sse'));else assert.equal(JSON.parse(req.options.body).stream,true);
 const out=await frames(c.ELYU_FORMAT,rows);
 assert.deepEqual(out.map(x=>x.type),['start','delta','done']);assert.equal(out[1].text,'收到');
 assert.equal(out[2].receipt.usage.totalTokens,13);
});
test('config isolation, local overrides and missing keys',()=>{
 const c=load('custom');
 for(const ELYU_ENDPOINT of ['http://other.example/a','https://u:p@example.com/path','https://example.com/x?k=2','https://example.com/x#y'])
  assert.throws(()=>configStatus({...c,ELYU_ENDPOINT}));
 assert.throws(()=>prepareRequest(c,body,{env:{OPENAI_API_KEY:'sample'}}),/KEY_REQUIRED/);
 assert.throws(()=>configStatus({...load('ollama'),ELYU_ENDPOINT:'https://example.com/x'}));
 assert.throws(()=>configStatus({...load('openai'),ELYU_KEY_ENV:'GROUP_DEEPSEEK_KEY'}));
 assert.throws(()=>configStatus({...load('grok'),ELYU_THINKING:'disabled'}));
});
test('no host approval means no dispatch',async()=>{
 await assert.rejects(complete(load('ollama'),body,{requestId:'check',runtime:{ready:()=>true,env:{BUDGET_ENABLED:'true'}},assertAuthorized:()=>false,transport:()=>assert.fail()}),/AUTHORITY_REQUIRED/);
});
test('truncated frames, tool requests, provider failures and midstream revocation',async()=>{
 for(const [fmt,[,rows]] of Object.entries(fixtures)){
  const incomplete=await frames(fmt,rows.slice(0,-1));
  assert.equal(incomplete.at(-1).type,'error');
 }
 assert.equal((await frames('chat-completions',[{choices:[{delta:{tool_calls:[{}]}}]},'[DONE]'])).at(-1).type,'error');
 assert.equal(providerError(401),'PROVIDER_AUTH');assert.equal(providerError(429),'PROVIDER_LIMIT');
 let valid=true;
 const stream=decodeStream('responses',sse(fixtures.responses[1]),{current:()=>valid,requestId:'a'});
 await stream.next();await stream.next();valid=false;await assert.rejects(stream.next(),/AUTHORITY_REQUIRED/);
});
