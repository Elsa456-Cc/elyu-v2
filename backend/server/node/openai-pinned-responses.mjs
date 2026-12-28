import {createHash,randomUUID} from 'node:crypto';
import {groupModels,groupHeaders,groupPayload} from '../../src/group-models.js';
import {planBudget,tokenCost} from '../../src/budget-core.js';
import {normalizeModelUsage} from '../../src/model-usage.js';
import {extractModelReply} from '../../src/chat-logic.js';
import {refusalOf} from '../../src/provider-errors.js';
import {assertNoHighRisk} from '../../src/shared/sensitive-core.js';
const ENDPOINT='https://api.openai.com/v1/responses',FORMAT='responses';
const receipt=/^resp_[A-Za-z0-9_-]{1,180}$/,reqID=/^[A-Za-z0-9_-]{1,180}$/;
const hash=s=>createHash('sha256').update(s,'utf8').digest('hex');
const isInt=x=>Number.isSafeInteger(x)&&x>=0;
const foreignMeterAliases=['prompt_tokens','completion_tokens','prompt_tokens_details','completion_tokens_details','prompt_cache_hit_tokens','prompt_cache_miss_tokens','cache_read_input_tokens','cache_creation_input_tokens','cache_creation','reasoning_tokens'];
async function boundedJSON(r){
 if(r.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase()!=='application/json'||!r.body){await r.body?.cancel();throw Error('PROVIDER_RESPONSE_TYPE');}
 const reader=r.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let n=0,text='';
 try{for(;;){const x=await reader.read();if(x.done)break;n+=x.value.byteLength;if(n>524288)throw Error('PROVIDER_RESPONSE_LIMIT');text+=decoder.decode(x.value,{stream:true});}return JSON.parse(text+decoder.decode());}
 catch{await reader.cancel().catch(()=>{});throw Error('PROVIDER_RESPONSE_INVALID');}finally{reader.releaseLock();}
}
export function createPinnedResponsesTransport({env,fetchImpl,claim,observe,profileRevision,timeoutMs=30_000}){
 if(typeof fetchImpl!=='function'||typeof claim!=='function'||typeof observe!=='function'||!/^[-A-Za-z0-9_]{1,80}$/.test(profileRevision??'')||!Number.isSafeInteger(timeoutMs)||timeoutMs<5000||timeoutMs>90000)throw Error('TRUSTED_PROVIDER_BINDING_REQUIRED');
 if(env?.OPENAI_BASE_URL||env?.OPENAI_API_BASE||env?.DEFAULT_CHAT_PROVIDER&&env.DEFAULT_CHAT_PROVIDER!=='openai')throw Error('PROVIDER_ENDPOINT_NOT_PINNED');
 const selected=Object.freeze(groupModels({OPENAI_MODEL:env?.OPENAI_MODEL,OPENAI_API_KEY:env?.OPENAI_API_KEY})[0]);
 if(selected.endpoint!==ENDPOINT||selected.format!==FORMAT||!/^[-A-Za-z0-9_.:]{1,120}$/.test(selected.model)||typeof selected.key!=='string'||!/^[-A-Za-z0-9_.]{16,512}$/.test(selected.key))throw Error('PROVIDER_CONFIG_INVALID');
 const budget=Object.freeze({BUDGET_ENABLED:env.BUDGET_ENABLED,BUDGET_CONFIG_JSON:env.BUDGET_CONFIG_JSON});if(budget.BUDGET_ENABLED!=='true')throw Error('PROVIDER_BUDGET_REQUIRED');
 return Object.freeze({async call({binding,phase,instructions,input,outputLimit,signal,assertLive}){
  if(!['answer','review'].includes(phase)||!binding||typeof assertLive!=='function'||typeof instructions!=='string'||!instructions||Buffer.byteLength(instructions)>65536||!isInt(outputLimit)||outputLimit<1||outputLimit>4096||!Array.isArray(input)||input.length<1||input.length>32||input.some(m=>!m||!['user','assistant'].includes(m.role)||typeof m.content!=='string'))throw Error('PROVIDER_INPUT_INVALID');
  const payload=groupPayload({model:selected.model,instructions,input:input.map(({role,content})=>({role,content})),max_output_tokens:outputLimit,store:false,stream:false,service_tier:"default"},FORMAT);
  assertNoHighRisk(payload);const body=JSON.stringify(payload);if(Buffer.byteLength(body)>98304)throw Error('PROVIDER_PAYLOAD_LIMIT');
  const plan=planBudget(budget,'general','model',ENDPOINT,{body});if(!plan)throw Error('PROVIDER_BUDGET_REQUIRED');
  const combined=signal?AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]):AbortSignal.timeout(timeoutMs);
  assertLive();combined.throwIfAborted();const trace=randomUUID();
  const grant=claim(Object.freeze({binding,phase,profileRevision,model:selected.model,priceSnapshot:Object.freeze({...plan.rate}),requestDigest:hash(body),planTokens:plan.tokens,planMoney:plan.money,trace}));if(!grant||typeof grant!=='object'||typeof grant.then==='function')throw Error('PROVIDER_PHASE_CLAIM_REQUIRED');
  assertLive();combined.throwIfAborted();let response;
  try{response=await fetchImpl(ENDPOINT,{method:'POST',headers:{...groupHeaders(selected),'X-Client-Request-Id':trace},body,signal:combined,redirect:'error'});}catch{throw Error('PROVIDER_OUTCOME_UNKNOWN');}
  if(response.url!==ENDPOINT||response.redirected||!response.ok){await response.body?.cancel();throw Error('PROVIDER_OUTCOME_UNKNOWN');}
  const data=await boundedJSON(response);
  if(data?.object!=='response'||!receipt.test(data.id??'')||data.model!==selected.model||data.service_tier!=='default'||!['completed','incomplete'].includes(data.status))throw Error('PROVIDER_OUTCOME_UNKNOWN');
  const u=data.usage;
  if(!u||typeof u!=='object'||Array.isArray(u)||foreignMeterAliases.some(k=>Object.hasOwn(u,k))||!['input_tokens','output_tokens','total_tokens','input_tokens_details'].every(k=>Object.hasOwn(u,k))||![u.input_tokens,u.output_tokens,u.total_tokens].every(isInt)||u.total_tokens!==u.input_tokens+u.output_tokens||!u.input_tokens_details||typeof u.input_tokens_details!=='object'||Array.isArray(u.input_tokens_details)||!Object.hasOwn(u.input_tokens_details,'cached_tokens')||!isInt(u.input_tokens_details.cached_tokens)||u.input_tokens_details.cached_tokens>u.input_tokens)throw Error('PROVIDER_METER_MISSING');
  const usage=normalizeModelUsage(data,FORMAT);
  if(!usage||usage.inputTokens!==u.input_tokens||usage.outputTokens!==u.output_tokens||usage.totalTokens!==u.total_tokens||usage.cachedTokens!==u.input_tokens_details.cached_tokens)throw Error('PROVIDER_METER_MISSING');
  const money=tokenCost(usage.inputTokens,usage.outputTokens,plan.rate,usage.cachedTokens??0,usage.cacheWriteTokens??0),rid=response.headers.get('x-request-id');
  if(observe(grant,Object.freeze({phase,providerResponseId:data.id,providerRequestId:reqID.test(rid??'')?rid:null,model:selected.model,terminal:data.status,inputTokens:usage.inputTokens,outputTokens:usage.outputTokens,cachedTokens:usage.cachedTokens??0,cacheWriteTokens:usage.cacheWriteTokens??0,tokens:usage.totalTokens,money}))!==true)throw Error('PROVIDER_METER_NOT_DURABLE');
  assertLive();combined.throwIfAborted();
  if(data.status!=='completed'||data.error!=null||refusalOf(data,FORMAT)||!Array.isArray(data.output)||data.output.some(x=>!x||!(x.type==='reasoning'||x.type==='message'&&x.role==='assistant'&&x.status==='completed')))throw Error('PROVIDER_NO_USABLE_REPLY');
  const messages=data.output.filter(i=>i.type==='message');if(!messages.length||messages.some(i=>!Array.isArray(i.content)||i.content.some(p=>p?.type!=='output_text'||typeof p.text!=='string')))throw Error('PROVIDER_NO_USABLE_REPLY');const reply=extractModelReply({output:messages});if(!reply||reply.length>8000)throw Error('PROVIDER_NO_USABLE_REPLY');
  return Object.freeze({reply,usage:Object.freeze(usage),model:selected.model});
 }});
}
