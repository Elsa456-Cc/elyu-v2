// Explicitly isolated voice-message synthesis handoff. Account/role/device
// observations are facts, NOT permission to synthesize, nor text scope grants.
// An independent trusted host must supply and keep current the exact approved
// voice intent. No authority producer, public mount, transcripts, microphone,
// playback or durable receipt is provided by this module.
import handler from '../../src/handler.js';
import {OBSERVE_PROVIDER_DISPATCH} from '../../src/budget-fetch.js';
import {VOICE_MAX_CHARS} from '../../src/voice-logic.js';

const unavailable=Object.freeze({status:'unavailable'});
const notDispatched=Object.freeze({status:'not_dispatched'});
const unknown=Object.freeze({status:'unknown'});
const identityKeys=['domainId','ownerId','deploymentId'];
const bindingKeys=[...identityKeys,'roleId','deviceId','messageId'];
const decisionKeys=[...bindingKeys,'kind','ownerToken','deviceToken','roleFrame','deviceFrame','voiceInput','voiceAccess','signal'];
const inputKeys=['text','provider','voice'];
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const token=x=>typeof x==='string'&&x.length>0&&x.length<=256;
const object=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const exact=(x,keys)=>object(x)&&Object.isFrozen(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const observed=(x,d)=>!!x&&identityKeys.every(k=>x[k]===d[k]);
const isolatedEnv=env=>env?.ELYU_DEPLOYMENT_MODE!=='true'&&!env?.PUBLIC_ORIGIN&&env?.PRIVATE_TEST==='true'&&env?.BUDGET_ENABLED==='true';
function valid(d){
 try{
  return exact(d,decisionKeys)&&d.kind==='voice-message'&&bindingKeys.every(k=>id(d[k]))&&
   [d.ownerToken,d.deviceToken,d.voiceAccess].every(token)&&object(d.roleFrame)&&object(d.deviceFrame)&&d.roleFrame!==d.deviceFrame&&
   exact(d.voiceInput,inputKeys)&&typeof d.voiceInput.text==='string'&&d.voiceInput.text.length<=VOICE_MAX_CHARS+120&&
   id(d.voiceInput.provider)&&id(d.voiceInput.voice)&&d.signal instanceof AbortSignal;
 }catch{return false}
}
export function createOwnerScopedVoiceMessage({runtime,account,env,isolated,resolveVoiceApproval}={}){
 if(isolated!==true||!isolatedEnv(env)||!['roleStatus','deviceStatus'].every(k=>typeof account?.[k]==='function')||typeof resolveVoiceApproval!=='function')
  throw Error('ISOLATED_VOICE_MESSAGE_HOST_REQUIRED');
 const events=runtime?.localOwnerAuthorityEvents;
 const runtimeCurrent=()=>{try{return !runtime||(runtime.env===env&&runtime.localProductOwnerAccount===account&&runtime.localOwnerAuthorityEvents===events&&runtime.ready()===true)}catch{return false}};
 if(runtime!==undefined&&(!runtime||typeof events?.subscribe!=='function'||!runtimeCurrent()))throw Error('ISOLATED_VOICE_MESSAGE_HOST_REQUIRED');
 let closed=false;
 const active=new Set(),spent=new WeakSet();
 function decision(frame){
  if(closed||!isolatedEnv(env)||!runtimeCurrent()||!object(frame))return null;
  try{
   const d=resolveVoiceApproval(frame);
   if(d instanceof Promise){void d.catch(()=>{});return null}
   return valid(d)?d:null;
  }catch{return null}
 }
 function current(frame,d){
  if(decision(frame)!==d)return false;
  // Independently selected role and device handoff must still agree with
  // the live account, exact approved message and same current device token.
  const role=account.roleStatus(d.roleFrame,d.ownerToken,d.roleId);
  if(role?.status!=='OBSERVED'||!observed(role.observation,d)||role.role?.roleId!==d.roleId||role.role.status!=='RECORDED'||decision(frame)!==d)return false;
  const device=account.deviceStatus(d.deviceFrame,d.ownerToken,d.deviceId,d.deviceToken);
  return device?.status==='OBSERVED'&&observed(device.observation,d)&&device.device?.deviceId===d.deviceId&&device.device.state==='ACTIVE'&&decision(frame)===d;
 }
 function safeCurrent(frame,d){try{return current(frame,d)}catch{return false}}
 const onAuthorityChange=()=>{for(const task of active)if(!safeCurrent(task.frame,task.decision))task.controller.abort()};
 const unsubscribe=events?.subscribe(onAuthorityChange);
 function close(){if(closed)return;closed=true;unsubscribe?.();onAuthorityChange()}
 async function submit(frame){
  const d=decision(frame);
  if(!d||spent.has(d)||!safeCurrent(frame,d))return unavailable;
  // This one explicit approval cannot be retried automatically in the
  // current composition. Durable intent/reconciliation stays host-owned.
  spent.add(d);
  if(d.signal.aborted)return notDispatched;
  const controller=new AbortController(),task={frame,decision:d,controller};
  let dispatched=false,response;
  const forward=()=>controller.abort();
  const assertLive=()=>{
   if(!safeCurrent(frame,d)||controller.signal.aborted){
    controller.abort();
    throw new DOMException('Voice message withdrawn','AbortError');
   }
  };
  const previousGuard=env.TOOL_REQUEST_GUARD,previousObserver=env[OBSERVE_PROVIDER_DISPATCH];
  const scopedEnv={...env,
   async TOOL_REQUEST_GUARD(){assertLive();if(previousGuard)await previousGuard.call(env);assertLive()},
   [OBSERVE_PROVIDER_DISPATCH](){assertLive();previousObserver?.call(env);assertLive();dispatched=true}
  };
  active.add(task);d.signal.addEventListener('abort',forward,{once:true});
  if(d.signal.aborted)forward();
  try{
   assertLive();
   // Only this explicit message-mode input and existing voice access token
   // reach the normal voice handler; account/device credentials and approval
   // frames never become provider data or headers. No arbitrary route/body.
   const request=new Request('http://127.0.0.1/api/voice',{method:'POST',
    headers:{Origin:'http://127.0.0.1','Content-Type':'application/json','X-Voice-Access':d.voiceAccess},
    body:JSON.stringify({...d.voiceInput,mode:'message'}),signal:controller.signal});
   response=await handler.fetch(request,scopedEnv);
   assertLive();
   // Response is an internal synthesis handoff only. It does not prove
   // played/heard audio, and the host must check live consent at delivery.
   return {status:'response',response};
  }catch{
   if(response?.body)try{await response.body.cancel()}catch{}
   return dispatched?unknown:notDispatched;
  }finally{
   d.signal.removeEventListener('abort',forward);active.delete(task);
  }
 }
 return Object.freeze({submit,onAuthorityChange,close});
}
