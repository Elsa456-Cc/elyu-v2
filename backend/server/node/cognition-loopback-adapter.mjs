import {groupHeaders,groupPayload,groupReply} from '../../src/group-models.js';
import {refusalOf,incompleteModelResponse} from '../../src/provider-errors.js';
import {normalizeModelUsage} from '../../src/model-usage.js';
import {planBudget,tokenCost} from '../../src/budget-core.js';
import {validateChatRequest} from '../../src/chat-logic.js';
import {assertNoHighRisk} from '../../src/shared/sensitive-core.js';
const BODY=24576,OUTPUT=256,FORMAT='chat-completions';
async function boundedProviderJson(response){
 if(!response.ok||response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase()!=='application/json'||!response.body){await response.body?.cancel();throw Error('MOCK_PROVIDER_HTTP');}
 const reader=response.body.getReader(),dec=new TextDecoder('utf-8',{fatal:true});let text='',n=0;
 try{for(;;){const step=await reader.read();if(step.done)break;n+=step.value.byteLength;if(n>65536)throw Error('MOCK_PROVIDER_OVERSIZE');text+=dec.decode(step.value,{stream:true});}text+=dec.decode();return JSON.parse(text);}catch(e){await reader.cancel().catch(()=>{});throw e;}finally{reader.releaseLock();}
}
export function createCognitionLoopbackAdapter({official,endpoint,env,stillAllowed=()=>true,disclosureForLease}){
 const u=new URL(endpoint);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||!u.port||u.pathname!=='/v1/chat/completions'||u.username||u.password||u.search||u.hash||typeof official?.run!=='function')throw Error('LOCAL_FIXTURE_ONLY');
 const selected=Object.freeze({endpoint:u.href,model:'local-mock',format:FORMAT,key:'fixture-only'});
 const fixedEnv=Object.freeze({...env});
 const upper=planBudget(fixedEnv,'general','model',u.href,{body:JSON.stringify({model:selected.model,max_tokens:OUTPUT,encodingPad:'x'.repeat(BODY)})});
 if(!upper)throw Error('LINKED_BUDGET_REQUIRED');
 const reserve=Object.freeze({pool:'general',tokens:2*upper.tokens,money:2*upper.money});
 const attestations=new WeakMap(),metered=new WeakSet();
 const provider={async run({attempt,lease,text,signal,assertLive}){
  const guard=()=>{if(typeof assertLive==='function')assertLive();if(stillAllowed()!==true)throw Error('STALE_FIXTURE_AUTHORITY');signal.throwIfAborted();};
  guard();const input=validateChatRequest({persona:{name:'测试角色',personality:'平静',speaking:'简短',backstory:'合成'},memory:{summary:''},history:[{role:'user',content:text}]});
  let plannedTokens=0,plannedMoney=0,reviewedDraft;const charges=[];
  const answer=await official.run({input,principal:'fixture-owner',room:'fixture-chat',reviewEnabled:true, ...(disclosureForLease?{linkedDisclosure:disclosureForLease(lease)}:{}),rateAllowed:async()=>{guard();return true;},budgetReady:async()=>{guard();return true;},signal,callModel:async({kind,draft,instructions,input:messages,signal:inner})=>{
   if(kind!==(charges.length===0?'answer':charges.length===1?'review':''))throw Error('INVALID_COGNITION_PHASE');
   const payload=groupPayload({model:selected.model,instructions,input:messages,max_output_tokens:OUTPUT},FORMAT);assertNoHighRisk(payload);
   const body=JSON.stringify(payload);if(Buffer.byteLength(body)>BODY)throw Error('MOCK_REQUEST_OVERSIZE');
   const quote=planBudget(fixedEnv,'general','model',u.href,{body});plannedTokens+=quote.tokens;plannedMoney+=quote.money;
   if(plannedTokens>reserve.tokens||plannedMoney>reserve.money)throw Error('LINKED_HOLD_TOO_SMALL');
   guard();inner.throwIfAborted();const res=await fetch(u.href,{method:'POST',headers:groupHeaders(selected),body,signal:inner,redirect:'error'});
   const data=await boundedProviderJson(res);guard();inner.throwIfAborted();if(data.model!==selected.model||refusalOf(data,FORMAT)||incompleteModelResponse(data,selected))throw Error('MOCK_PROVIDER_RESULT_INVALID');
   const usage=normalizeModelUsage(data,FORMAT),reply=groupReply(data,FORMAT);if(!usage||!reply)throw Error('MOCK_PROVIDER_USAGE_OR_REPLY_MISSING');
   charges.push({tokens:usage.totalTokens,money:tokenCost(usage.inputTokens,usage.outputTokens,quote.rate,usage.cachedTokens??0,usage.cacheWriteTokens??0)});
   if(kind==='review')reviewedDraft=draft;return {reply,usage,model:selected.model};
  }});
  guard();if(charges.length!==2||reviewedDraft!==answer.reply)throw Error('TRUSTED_REVIEW_REQUIRED');
  const usage=Object.freeze(charges.reduce((a,p)=>({tokens:a.tokens+p.tokens,money:a.money+p.money}),{tokens:0,money:0}));
  metered.add(usage);
  if(!Array.isArray(answer.notices)||answer.notices.length>3||answer.notices.some(n=>!n||!['disclosure','warning'].includes(n.kind)||typeof n.text!=='string'||n.text.length>1000||typeof n.mandatory!=='boolean'))throw Error('UNTRUSTED_NOTICE');
  const notices=Object.freeze(answer.notices.map(n=>Object.freeze({kind:n.kind,text:n.text,mandatory:n.mandatory})));
  const result=Object.freeze({state:'committed',reply:answer.reply,actual:usage.money,usage,notices});
  attestations.set(result,Object.freeze({attempt,usage,lease}));return result;
 }};
 return Object.freeze({provider,pricing:Object.freeze({reserve:()=>reserve,actual:usage=>metered.has(usage)?usage:null}),acceptReviewedResult(result,{attempt,lease}){const proof=attestations.get(result);return Boolean(proof&&proof.attempt===attempt&&proof.lease===lease&&proof.usage===result.usage);}});
}
