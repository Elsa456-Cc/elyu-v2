import {voiceConfig,elevenModel,isOpenAIRealtimeSpeechModel} from './voice-logic.js';
// Internal metadata contract only. No real role identity, call authentication,
// provider availability, user approval, credential handling or dispatch producer.
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_.-]{1,120}$/.test(x);
const positive=x=>Number.isSafeInteger(x)&&x>0;
const styleKeys=['pace','expressiveness'];
const contextKeys=['domainId','roleId','conversationId'];
const roleKeys=['domainId','roleId'];
const targetKeys=['provider','model','voiceId'];
const same=(a,b,keys)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const shape=(x,keys)=>!!x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const scopeKey=x=>JSON.stringify(contextKeys.map(k=>x[k]));
const roleKey=x=>JSON.stringify(roleKeys.map(k=>x[k]));
const providerIds=new Set(['openai','elevenlabs','minimax','fish']);
const supportsAdapterPace=p=>providerIds.has(p);
// Only the existing ElevenLabs adapter passes a stability/style setting derived
// from expressiveness; do not equate other vendors' mood/text with that control.
const supportsAdapterExpression=p=>p==='elevenlabs';
const safeCatalog=rows=>{
 if(!Array.isArray(rows))return null;
 const out=[];const seen=new Set();
 for(const raw of rows){
   if(!shape(raw,[...targetKeys,'pace','expression'])||!providerIds.has(raw.provider)||
      !id(raw.model)||!id(raw.voiceId)||typeof raw.pace!=='boolean'||typeof raw.expression!=='boolean'||
      (raw.provider==='openai'&&isOpenAIRealtimeSpeechModel(raw.model)))continue;
   const k=JSON.stringify(targetKeys.map(x=>raw[x]));if(seen.has(k))return null;seen.add(k);
   out.push(Object.freeze({provider:raw.provider,model:raw.model,voiceId:raw.voiceId,
      pace:raw.pace&&supportsAdapterPace(raw.provider),expression:raw.expression&&supportsAdapterExpression(raw.provider)}));
 }
 return Object.freeze(out);
};
// Reuse the existing call adapter's configured provider/voice catalogue. Models
// must actually be pinned by that adapter. Support metadata requires an explicit
// host-supplied per-model capability decision; presence of a config isn't proof.
export function voiceCatalog(env={},modelCapabilities=[]){
 const candidates=[];
 for(const p of voiceConfig(env).providers){
   let model;
   if(p.id==='openai')model=env.OPENAI_TTS_MODEL||'gpt-4o-mini-tts';
   else if(p.id==='elevenlabs')model=elevenModel('call',env);
   else if(p.id==='minimax')model=env.MINIMAX_REALTIME_MODEL||'speech-2.8-turbo';
   else if(p.id==='fish')model=env.FISH_TTS_MODEL; // unpinned provider default cannot lock a call
   else continue; // custom adapter currently carries no enforceable model id
   if(!id(model)||(p.id==='openai'&&isOpenAIRealtimeSpeechModel(model)))continue;
   const matches=Array.isArray(modelCapabilities)?modelCapabilities.filter(x=>x?.provider===p.id&&x?.model===model):[];
   const explicit=matches.length===1?matches[0]:null;
   for(const voiceId of p.voices)candidates.push({provider:p.id,model,voiceId,
      pace:explicit?.pace===true,expression:explicit?.expression===true});
 }
 return safeCatalog(candidates)??Object.freeze([]);
}
const answer=(status,profile=null,choices=Object.freeze([]),extra={})=>Object.freeze({
 status,profile,choices,identityAuthority:'UNVERIFIED',mediaAuthority:'UNVERIFIED',currentUse:'HOLD',...extra
});
function normalizeChoice(raw,ctx,catalog){
 if(!raw||!shape(raw,[...roleKeys,'revision',...targetKeys,'style'])||!ctx||
    !roleKeys.every(k=>id(raw[k]))||!same(raw,ctx,roleKeys)||!positive(raw.revision)||
    !targetKeys.every(k=>id(raw[k]))||!catalog||
    !raw.style||typeof raw.style!=='object'||Array.isArray(raw.style)||
    Object.keys(raw.style).some(k=>!styleKeys.includes(k)))return null;
 const item=catalog.find(x=>same(x,raw,targetKeys));if(!item)return null;
 const style={};
 if(Object.hasOwn(raw.style,'pace')){
   if(!item.pace||![-1,0,1].includes(raw.style.pace))return null;
   style.pace=raw.style.pace;
 }
 if(Object.hasOwn(raw.style,'expressiveness')){
   if(!item.expression||![0,1,2].includes(raw.style.expressiveness))return null;
   style.expressiveness=raw.style.expressiveness;
 }
 return Object.freeze({domainId:raw.domainId,roleId:raw.roleId,revision:raw.revision,
  provider:raw.provider,model:raw.model,voiceId:raw.voiceId,style:Object.freeze(style)});
}
const equalProfile=(a,b)=>same(a,b,[...roleKeys,'revision',...targetKeys])&&
 styleKeys.every(k=>Object.hasOwn(a.style,k)===Object.hasOwn(b.style,k)&&a.style[k]===b.style[k]);
function supported(profile,catalog){
 const row=catalog?.find(x=>same(x,profile,targetKeys));
 return !!row&&(!Object.hasOwn(profile.style,'pace')||row.pace)&&
   (!Object.hasOwn(profile.style,'expressiveness')||row.expression);
}
export function createVoiceProfiles({readContext,readApprovedSelection,readCatalog}={}){
 // Process-local metadata only; no persisted profile or session authority.
 const selections=new Map(), minted=new WeakSet(), calls=new WeakMap(), active=new Map();
 function read(fn,...args){try{return typeof fn==='function'?fn(...args):null}catch{return null}}
 function context(frame){
   const raw=read(readContext,frame);
   return shape(raw,contextKeys)&&contextKeys.every(k=>id(raw[k]))?
    Object.freeze(Object.fromEntries(contextKeys.map(k=>[k,raw[k]]))):null;
 }
 const catalog=(frame,ctx)=>safeCatalog(read(readCatalog,frame,ctx));
 const current=(frame,ctx,rows)=>normalizeChoice(read(readApprovedSelection,frame,ctx),ctx,rows);
 return Object.freeze({
  select(frame){
   const ctx=context(frame);if(!ctx)return answer('UNAVAILABLE');
   const rows=catalog(frame,ctx);if(!rows)return answer('UNAVAILABLE');
   const p=current(frame,ctx,rows);if(!p)return answer('CHOICE_REQUIRED',null,rows);
   const k=roleKey(p),prior=selections.get(k);
   if(prior&&(p.revision<prior.revision||(p.revision===prior.revision&&!equalProfile(p,prior))))
      return answer('CHOICE_REQUIRED',null,rows);
   const chosen=prior&&equalProfile(p,prior)?prior:p;
   selections.set(k,chosen);minted.add(chosen);
   return answer('READY',chosen);
  },
  open(frame,p,callId){
   const ctx=context(frame);if(!ctx||!id(callId)||!minted.has(p)||!same(p,ctx,roleKeys))return answer('UNAVAILABLE');
   const rows=catalog(frame,ctx);if(!rows)return answer('UNAVAILABLE');
   const chosen=current(frame,ctx,rows);
   if(!chosen||!equalProfile(p,chosen)||!equalProfile(p,selections.get(roleKey(p)))||active.has(scopeKey(ctx)))
      return answer('CHOICE_REQUIRED',null,rows);
   const call=Object.freeze({});const record={ctx,callId,profile:p,paused:false,closed:false};
   calls.set(call,record);active.set(scopeKey(ctx),call);
   return answer('READY',p,Object.freeze([]),{call});
  },
  resume(frame,call){
   const ctx=context(frame),record=calls.get(call);
   if(!ctx||!record||record.closed||!same(ctx,record.ctx,contextKeys))return answer('UNAVAILABLE');
   const rows=catalog(frame,ctx);
   if(record.paused||!supported(record.profile,rows)){
     record.paused=true;
     return answer('PAUSED_CHOICE_REQUIRED',null,rows??Object.freeze([]));
   }
   return answer('READY',record.profile);
  },
  close(call){
   const record=calls.get(call);if(!record||record.closed)return answer('UNAVAILABLE');
   record.closed=true;active.delete(scopeKey(record.ctx));return answer('CLOSED');
  }
 });
}
