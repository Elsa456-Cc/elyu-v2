import {resolveProfile} from './providers.mjs';
import {isDeepStrictEqual} from 'node:util';
import {validate} from './contracts.mjs';
import {FORMATS,groupPayload,groupReply} from '../src/group-models.js';
import {extractModelReply} from '../src/chat-logic.js';
import {normalizeModelUsage} from '../src/model-usage.js';
import {tokenCost} from '../src/budget-core.js';
import {parseEnv} from 'node:util';

export function utc(value){
 const m=typeof value==='string'&&/^(\d{4}-\d\d-\d\d)T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
 if(!m||!Number.isFinite(Date.parse(value))||new Date(m[1]+'T00:00:00Z').toISOString().slice(0,10)!==m[1])throw Error('INVALID_TIME');
 const result=new Date(value).toISOString();
 if(result.length!==24)throw Error('INVALID_TIME');
 return result;
}
export function readConfig(source){
 const raw=parseEnv(source);
 const seen=new Set();
 for(const line of source.split(/\r?\n/)){
  if(!line.trim()||line.trimStart().startsWith('#'))continue;
  const key=/^\s*([A-Z_]+)\s*=/.exec(line)?.[1];
  if(!key||seen.has(key)||!Object.hasOwn(raw,key))throw Error('INVALID_Config');
  seen.add(key);
 }
 if(!/^\d+$/.test(raw.ELYU_MAX_OUTPUT))throw Error('INVALID_Config');
 const config=validate('Config',{...raw,ELYU_MAX_OUTPUT:Number(raw.ELYU_MAX_OUTPUT)});
 resolveProfile(config);return config;
}
export function configStatus(c,env={}){
 validate('Config',c);
 const profile=resolveProfile(c);
 return {provider:profile?.name,format:c.ELYU_FORMAT,model:c.ELYU_MODEL,limit:c.ELYU_MAX_OUTPUT,
  keyState:c.ELYU_FORMAT==='mock'?'unused':env[c.ELYU_KEY_ENV]?.trim()?'present':profile?.local?'optional':'missing'};
}
export function chatInput(body){
 if(Object.hasOwn(body??{},'v'))return {version:1,text:validate('Chat',body).message.text};
 return {version:0,text:validate('Legacy',body).message};
}
export function formatRequest(c,body,instructions=''){
 validate('Config',c);
 resolveProfile(c);
 const {text}=chatInput(body);
 if(!FORMATS.includes(c.ELYU_FORMAT))throw Error('NO_PROVIDER');
 const payload=groupPayload({model:c.ELYU_MODEL,instructions,max_output_tokens:c.ELYU_MAX_OUTPUT,input:[{role:'user',content:text}]},c.ELYU_FORMAT);
 if(c.ELYU_THINKING)payload.thinking={type:c.ELYU_THINKING};
 return payload;
}
export function checkReceipt(r){
 validate('Receipt',r);
 const u=r.usage;
 if(u&&(u.inputTokens+u.outputTokens!==u.totalTokens||(u.cachedTokens??0)+(u.cacheWriteTokens??0)>u.inputTokens||(u.reasoningTokens??0)>u.outputTokens))throw Error('INCONSISTENT_USAGE');
 return r;
}
export function receipt(requestId,format,result,{rate,reported,at=new Date().toISOString()}={}){
 if(!FORMATS.includes(format)&&format!=='mock')throw Error('UNKNOWN_FORMAT');
 const usage=format==='mock'?null:normalizeModelUsage(result,format);
 let cost=null;
 if(reported!==undefined){
  if(reported?.basis!=='reported'||format==='mock')throw Error('INVALID_REPORTED_COST');
  cost=reported;
 }else if(rate&&usage){
  cost={basis:'estimate',currency:'USD',micros:tokenCost(usage.inputTokens,usage.outputTokens,rate,usage.cachedTokens,usage.cacheWriteTokens)};
 }
 return checkReceipt({v:1,requestId,at:utc(at),usage,cost});
}
export function formatReply(requestId,format,result,options){
 if(!FORMATS.includes(format)||result?.error||format==='responses'&&result?.status&&result.status!=='completed')throw Error('INCOMPLETE_REPLY');
 if(format==='responses'&&result?.output?.some(x=>x.type==='function_call')||
    format==='chat-completions'&&result?.choices?.[0]?.message?.tool_calls||
    format==='anthropic-messages'&&result?.content?.some(x=>x.type==='tool_use'))throw Error('NON_TEXT_REPLY');
 const parts=result?.candidates?.[0]?.content?.parts;
 if(format==='gemini'&&Array.isArray(parts)){
  if(parts.some(p=>p.functionCall))throw Error('NON_TEXT_REPLY');
  result={...result,candidates:[{...result.candidates[0],content:{parts:parts.filter(p=>!p.thought)}}]};
 }
 const text=format==='responses'?extractModelReply(result):groupReply(result,format);
 if(!text?.trim())throw Error('EMPTY_REPLY');
 return {text,receipt:receipt(requestId,format,result,options)};
}
export function events(requestId,source='mock'){
 let seq=0,closed=false;
 return (type,fields={})=>{
  if(closed||((seq===0)!==(type==='start'))||Object.keys(fields).some(k=>['v','requestId','seq','at','type','source'].includes(k)))throw Error('EVENT_ORDER');
  const frame=validate('Event',{v:1,requestId,seq,at:new Date().toISOString(),source,type,...fields});
  if(type==='done'&&checkReceipt(frame.receipt).requestId!==requestId)throw Error('WRONG_RECEIPT');
  closed=['done','interrupted','error'].includes(type);seq++;
  return 'event: '+type+'\ndata: '+JSON.stringify(frame)+'\n\n';
 };
}
const same=(a,b)=>['deploymentId','ownerId','roleId','conversationId'].every(k=>a[k]===b[k]);
function checkArchive(a,scope){
 validate('Scope',scope);validate('Archive',a);
 if(!same(scope,a.scope))throw Error('ARCHIVE_SCOPE');
 for(const list of [a.messages,a.memories]){
  const ids=new Set();
  for(const x of list){
   if(!same(x.scope,scope)||ids.has(x.id)||x.at>a.exportedAt)throw Error('ARCHIVE_CONFLICT');
   ids.add(x.id);
  }
 }
 return a;
}
// Offline portable snapshot only. No session, grant, live DB or ledger writes.
export function exportArchive(a,scope){
 const json=JSON.stringify(checkArchive(a,scope));
 if(Buffer.byteLength(json)>8388608)throw Error('ARCHIVE_SIZE');
 return json;
}
export function importArchive(json,scope){
 if(typeof json!=='string'||Buffer.byteLength(json)>8388608)throw Error('ARCHIVE_SIZE');
 return checkArchive(JSON.parse(json),scope);
}
export function mergeArchive(base,incoming,scope){
 const out=structuredClone(checkArchive(base,scope));
 checkArchive(incoming,scope);
 for(const key of ['messages','memories']){
  const byId=new Map(out[key].map(x=>[x.id,x]));
  for(const item of incoming[key]){
   const prev=byId.get(item.id);
   if(prev){
    if(prev.state!=='active'&&item.state==='active')throw Error('RESTORE_BLOCKED');
    if(item.revision<prev.revision||item.at<prev.at)throw Error('STALE_VERSION');
    if(item.revision===prev.revision&&!isDeepStrictEqual(item,prev))throw Error('REVISION_CONFLICT');
   }
   byId.set(item.id,structuredClone(item));
  }
  out[key]=[...byId.values()];
 }
 if(incoming.exportedAt>out.exportedAt)out.exportedAt=incoming.exportedAt;
 return checkArchive(out,scope);
}
