import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {groupModels,groupPayload} from '../src/group-models.js';
import {dockerConfig} from '../server/node/docker-entry.mjs';
import {startCompatibility} from '../server/node/compatibility-entry.mjs';

const origin='https://api.deepseek.com',endpoint=origin+'/chat/completions';
const cap={dailyTokens:1000000,monthlyMicroUsd:10000000,callTokens:100000,callMicroUsd:1000000};
const rate={unit:'tokens',inputMicroUsdPerMillion:300000,cachedInputMicroUsdPerMillion:6000,outputMicroUsdPerMillion:1200000};
const budget=rates=>JSON.stringify({global:cap,pools:{general:cap,voice:cap,health:cap},rates});
const secret=()=>randomBytes(32).toString('hex');
const base={DEFAULT_CHAT_PROVIDER:'deepseek',GROUP_DEEPSEEK_KEY:'fixture-only-not-a-key'};
const docker={ELYU_PUBLIC_URL:'https://elyu.example.com',MODEL_PROVIDER:'deepseek',MODEL_API_KEY:'fixture-only-not-a-key',FEATURE_ACCESS_TOKEN:secret(),RATE_SALT:secret(),MONTHLY_BUDGET_USD:'5',INPUT_PRICE_USD_PER_MILLION:'0.30',CACHE_HIT_PRICE_USD_PER_MILLION:'0.006',OUTPUT_PRICE_USD_PER_MILLION:'1.2'};
test('official implicit default uses current ID; custom IDs and endpoints are retained',()=>{
 for(const model of [undefined,'','   '])assert.equal(groupModels({...base,DEEPSEEK_MODEL:model})[0].model,'deepseek-flash');
 assert.equal(groupModels({...base,DEEPSEEK_MODEL:'deepseek-v4-pro'})[0].model,'deepseek-v4-pro');
 assert.equal(groupModels({...base,DEEPSEEK_MODEL:'deepseek-chat'})[0].model,'deepseek-chat');
 const [_,custom]=groupModels({...base,GROUP_MODEL_PROFILES:JSON.stringify([{id:'relay',model:'deepseek-chat',endpoint:'https://relay.example/v1/chat/completions',format:'chat-completions',apiKeyEnv:'GROUP_RELAY_KEY'}])});
 assert.equal(custom.model,'deepseek-chat');assert.equal(custom.endpoint,'https://relay.example/v1/chat/completions');
 assert.equal(groupModels({})[0].model,'gpt-4.1-mini');
});
test('container config generates budget key for actual selected model and preserves explicit rates and caps',()=>{
 const c=dockerConfig(docker,'24.24.0',{}),cfg=JSON.parse(c.BUDGET_CONFIG_JSON);
 assert.equal(c.DEEPSEEK_MODEL,'deepseek-flash');assert.deepEqual(cfg.rates,{[origin+'|deepseek-flash']:rate});
 assert.equal(cfg.global.monthlyMicroUsd,5000000);
 const explicit=dockerConfig({...docker,MODEL_NAME:'deepseek-v4-pro',INPUT_PRICE_USD_PER_MILLION:'0.66'},'24.24.0',{});
 assert.equal(explicit.DEEPSEEK_MODEL,'deepseek-v4-pro');
 assert.equal(JSON.parse(explicit.BUDGET_CONFIG_JSON).rates[origin+'|deepseek-v4-pro'].inputMicroUsdPerMillion,660000);
 const custom=budget({[origin+'|deepseek-chat']:rate});
 assert.equal(dockerConfig({...docker,BUDGET_CONFIG_JSON:custom},'24.24.0',{}).BUDGET_CONFIG_JSON,custom);
});
test('generic Chat Completions adapter does not inject a vendor-specific option',()=>{
 const p=groupPayload({model:'deepseek-flash',instructions:'test',max_output_tokens:10,input:[]},'chat-completions');
 assert.equal(p.thinking,undefined);
});
const conf=(dir,rates,extra={})=>({...base,PRIVATE_TEST:'true',FEATURE_ACCESS_TOKEN:secret(),RATE_SALT:secret(),BUDGET_ENABLED:'true',BUDGET_CONFIG_JSON:budget(rates),PORT:'0',HOST:'127.0.0.1',ELYU_COMPAT_DATA_DIR:dir,LOCAL_COGNITION_ENABLED:'false',...extra});
const chat={persona:{name:'测试角色',speaking:'自然',relationship:'朋友'},memory:{summary:''},history:[{role:'user',content:'你好'}]};
const memory={...chat,history:[...chat.history,{role:'assistant',content:'你好呀'}]};
async function session(t,settings,callback){
 const dir=mkdtempSync(join(tmpdir(),'elyu-default-compat-'));const c=conf(dir,settings.rates,settings.extra),native=globalThis.fetch;let app;
 const calls=[];
 try{
  app=await startCompatibility({environment:c});
  globalThis.fetch=(url,opts)=>{
   if(String(url)===endpoint||String(url)==='https://relay.example/v1/chat/completions'){
    const body=JSON.parse(opts.body);calls.push({url:String(url),body});
    const content=body.response_format?JSON.stringify({summary:'测试摘要。',changes:[],important:[]}):'模拟回复';
    return Promise.resolve(Response.json({model:body.model,choices:[{message:{content},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:3,total_tokens:13,prompt_cache_hit_tokens:8,prompt_cache_miss_tokens:2}}));
   }
   return native(url,opts);
  };
  const headers={'Content-Type':'application/json','Origin':app.url,'X-Feature-Access':c.FEATURE_ACCESS_TOKEN};
  const post=async(path,body)=>{const r=await fetch(app.url+path,{method:'POST',headers,body:JSON.stringify(body)});return {status:r.status,body:await r.json()}};
  const status=async()=>{const r=await fetch(app.url+'/api/budget/status',{headers});assert.equal(r.status,200);return r.json()};
  await callback({post,status,calls});
 }finally{globalThis.fetch=native;await app?.close();rmSync(dir,{recursive:true,force:true})}
}
test('real local compatibility HTTP uses one current official ID in chat, voice text and memory with matching synthetic budget',async t=>{
 await session(t,{rates:{[origin+'|deepseek-flash']:rate}},async({post,status,calls})=>{
  for(const [route,body] of [['/api/chat',chat],['/api/voice/chat',chat],['/api/memory',memory],['/api/compress',memory]]){
   const res=await post(route,body);assert.equal(res.status,200,JSON.stringify(res.body));
  }
  assert.equal(calls.length,4);
  for(const {url,body} of calls){assert.equal(url,endpoint);assert.equal(body.model,'deepseek-flash');assert.deepEqual(body.thinking,{type:'disabled'});assert.equal(body.stream,false);}
  const b=await status();assert.equal(b.scopes.global.reportedTokens,52);assert.equal(b.scopes.global.reportedMicroUsd,20);
 });
});
test('old-only budget does not authorize the migrated default; no synthetic dispatch',async t=>{
 await session(t,{rates:{[origin+'|deepseek-chat']:rate}},async({post,calls})=>{
  const r=await post('/api/chat',chat);assert.equal(r.status,503);assert.equal(r.body.error.code,'BUDGET_PRICE');assert.equal(calls.length,0);
 });
});
test('explicit custom DeepSeek model and third-party same-name profile keep their original payloads',async t=>{
 await session(t,{rates:{[origin+'|deepseek-v4-pro']:rate,'https://relay.example|deepseek-flash':rate},extra:{DEEPSEEK_MODEL:'deepseek-v4-pro',GROUP_RELAY_KEY:'fixture-only-relay',GROUP_MODEL_PROFILES:JSON.stringify([{id:'relay',model:'deepseek-flash',endpoint:'https://relay.example/v1/chat/completions',format:'chat-completions',apiKeyEnv:'GROUP_RELAY_KEY'}])}},async({post,calls})=>{
  assert.equal((await post('/api/chat',chat)).status,200);
  assert.equal((await post('/api/chat',{...chat,modelId:'relay'})).status,200);
  assert.equal(calls[0].body.model,'deepseek-v4-pro');assert.equal(calls[0].body.thinking,undefined);
  assert.equal(calls[1].url,'https://relay.example/v1/chat/completions');assert.equal(calls[1].body.model,'deepseek-flash');assert.equal(calls[1].body.thinking,undefined);
 });
});
