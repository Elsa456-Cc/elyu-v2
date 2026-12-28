import {VOICE_MAX_CHARS} from './voice-logic.js';
// Internal delivery metadata only. No real playback, device trust, transcript
// alignment, user hearing, durable receipt or context/memory integration.
// Bounded local test-contract capacity only, NOT a production call limit.
// No silent eviction: the next distinct turn is held at capacity until a
// genuinely new explicitly authorized call composition exists.
const LOCAL_DISTINCT_TURN_LIMIT=20;
const ctxKeys=['domainId','roleId','conversationId','callId'];
const bindingKeys=[...ctxKeys,'turnId','responseId','generation','profileRevision'];
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_.-]{1,120}$/.test(x);
const uint=x=>Number.isSafeInteger(x)&&x>=0;
const positive=x=>uint(x)&&x>0;
const shape=(x,keys)=>!!x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const same=(a,b,keys)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const status=(state,playedMs=null,alignment='UNKNOWN',contextText=null)=>Object.freeze({
 status:state,playedMs,alignment,contextText,identityAuthority:'UNVERIFIED',
 mediaAuthority:'UNVERIFIED',hearingAuthority:'UNVERIFIED',currentUse:'HOLD'
});
const unavailable=()=>status('UNAVAILABLE');
const terminal=r=>r.result.status==='PLAYBACK_INTERRUPTED'||r.result.status==='PLAYBACK_COMPLETE';
function normalizeDraft(raw,ctx){
 if(!shape(raw,[...bindingKeys,'text'])||!same(raw,ctx,ctxKeys)||
   ![...ctxKeys,'turnId','responseId'].every(k=>id(raw[k]))||
   !positive(raw.generation)||!positive(raw.profileRevision)||
   typeof raw.text!=='string'||!raw.text.trim()||raw.text.length>VOICE_MAX_CHARS+120)return null;
 return {binding:Object.freeze(Object.fromEntries(bindingKeys.map(k=>[k,raw[k]]))),text:raw.text};
}
function projected(record,raw){
 if(!shape(raw,[...bindingKeys,'state','alignment','confirmedText','playedMs'])||
   !same(raw,record.binding,bindingKeys)||!uint(raw.playedMs)||
   (record.result.playedMs!==null&&raw.playedMs<record.result.playedMs)||
   !['PLAYING','INTERRUPTED','COMPLETE'].includes(raw.state))return null;
 if(raw.state==='PLAYING')return status('PLAYING',raw.playedMs);
 // Never infer text from milliseconds, ratio, generated text length or a
 // player's terminal status. Only an explicit, scoped alignment observation
 // can supply exact text, and even that is device delivery, not human hearing.
 let alignment='UNKNOWN',text=null;
 if(raw.playedMs>0&&raw.state==='COMPLETE'&&raw.alignment==='FULL'&&raw.confirmedText===record.text){
   alignment='FULL';text=record.text;
 }
 if(raw.playedMs>0&&raw.state==='INTERRUPTED'&&raw.alignment==='PREFIX'&&
   typeof raw.confirmedText==='string'&&raw.confirmedText.length>0&&
   raw.confirmedText.length<record.text.length&&record.text.startsWith(raw.confirmedText)){
   alignment='PREFIX';text=raw.confirmedText;
 }
 return status(raw.state==='COMPLETE'?'PLAYBACK_COMPLETE':'PLAYBACK_INTERRUPTED',raw.playedMs,alignment,text);
}
export function createVoiceDelivery({readContext,readGeneratedTurn,readPlaybackReceipt}={}){
 // Process-local observation; actual call teardown/generation persistence and
 // provider/device playback receipt producers are intentionally not supplied.
 const records=new WeakMap(),retiredTurns=new Set();let latest=null;
 function read(fn,...args){try{return typeof fn==='function'?fn(...args):null}catch{return null}}
 function context(frame){
   const raw=read(readContext,frame);
   return shape(raw,ctxKeys)&&ctxKeys.every(k=>id(raw[k]))?
     Object.freeze(Object.fromEntries(ctxKeys.map(k=>[k,raw[k]]))):null;
 }
 function find(frame,handle){
   const ctx=context(frame),record=records.get(handle);
   return ctx&&record&&same(ctx,record.binding,ctxKeys)?record:null;
 }
 return Object.freeze({
  begin(frame){
   const ctx=context(frame);if(!ctx)return unavailable();
   const draft=normalizeDraft(read(readGeneratedTurn,frame,ctx),ctx);if(!draft)return unavailable();
   const prior=latest;
   if(prior&&!same(ctx,prior.binding,ctxKeys))return unavailable();
   if(prior){
     if(same(prior.binding,draft.binding,bindingKeys)&&prior.text===draft.text)
       return Object.freeze({...prior.result,handle:prior.handle});
     if(!terminal(prior)||(prior.binding.turnId===draft.binding.turnId&&draft.binding.generation<=prior.binding.generation))
       return unavailable();
     if(prior.binding.turnId!==draft.binding.turnId){
       // generation is per-turn, not a global ordering authority. A previously
       // completed distinct turn in this instance can never become current again.
       if(retiredTurns.has(draft.binding.turnId))return unavailable();
       if(retiredTurns.size+1>=LOCAL_DISTINCT_TURN_LIMIT)return status('CALL_TURN_LIMIT');
       retiredTurns.add(prior.binding.turnId);
     }
   }
   const handle=Object.freeze({});
   const record={...draft,handle,result:status('GENERATED')};
   records.set(handle,record);latest=record;
   return Object.freeze({...record.result,handle});
  },
  inspect(frame,handle){
   return find(frame,handle)?.result??unavailable();
  },
  observe(frame,handle){
   const record=find(frame,handle);if(!record)return unavailable();
   if(terminal(record))return record.result;
   if(latest!==record)return unavailable();
   const raw=read(readPlaybackReceipt,frame,record.binding);
   const observed=projected(record,raw);
   if(observed)record.result=observed;
   return record.result;
  },
  interrupt(frame,handle){
   const record=find(frame,handle);if(!record)return unavailable();
   if(terminal(record))return record.result;
   // A stop/input change is not itself evidence of text that reached playback.
   // This marks metadata only; a real host must stop its actual audio queue.
   record.result=status('PLAYBACK_INTERRUPTED',record.result.playedMs);
   return record.result;
  }
 });
}
