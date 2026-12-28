// Explicitly isolated, in-process consumer for the existing ordinary text handler.
// Never mounted by runtime/main/HTTP routes. No identity, grants, history,
// memory or operation receipts are created here. The trusted host must select
// the exact approved input for the current lease; a browser request is not a
// source of scoped history authority.
import handler from '../../src/handler.js';
import {OBSERVE_PROVIDER_DISPATCH} from '../../src/budget-fetch.js';
import {readCurrentChatScope} from './chat-receipt-authority.js';
const unavailable=Object.freeze({status:'unavailable'});
const notDispatched=Object.freeze({status:'not_dispatched'});
const unknown=Object.freeze({status:'unknown'});
const isolatedEnv=env=>env?.ELYU_DEPLOYMENT_MODE!=='true'&&!env?.PUBLIC_ORIGIN&&env?.PRIVATE_TEST==='true'&&
 env?.BUDGET_ENABLED==='true'&&env?.LOCAL_COGNITION_ENABLED==='false'&&!env?.LOCAL_COGNITION;
function ordinaryRequest(r){
 try{
  if(!(r instanceof Request)||r.method!=='POST'||r.bodyUsed)return false;
  const u=new URL(r.url);
  return u.protocol==='http:'&&u.hostname==='127.0.0.1'&&!u.username&&!u.password&&!u.hash&&!u.search&&
    u.pathname==='/api/chat'&&r.headers.get('Origin')===u.origin;
 }catch{return false}
}
export function createOwnerScopedOrdinaryChat({runtime,authority,env,isolated,resolveApprovedRequest}={}){
 if(isolated!==true||!isolatedEnv(env)||typeof resolveApprovedRequest!=='function'||typeof authority?.isCurrent!=='function')
  throw Error('ISOLATED_ORDINARY_CHAT_HOST_REQUIRED');
 // Durable runtime integration is optional for the older explicit isolated
 // adapter; when selected, bind to this exact runtime and its private events.
 const events=runtime?.localOwnerAuthorityEvents;
 const runtimeCurrent=()=>{try{return !runtime||(runtime.env===env&&runtime.localOwnerChatScope?.authority===authority&&runtime.localOwnerAuthorityEvents===events&&runtime.ready()===true)}catch{return false}};
 if(runtime!==undefined&&(!runtime||typeof events?.subscribe!=='function'||!runtimeCurrent()))throw Error('ISOLATED_ORDINARY_CHAT_HOST_REQUIRED');
 let closed=false;const active=new Set(),spent=new WeakSet();
 const current=lease=>!closed&&isolatedEnv(env)&&runtimeCurrent()?readCurrentChatScope(authority,lease):null;
 const onAuthorityChange=()=>{for(const task of active)if(!current(task.lease))task.controller.abort()};
 const unsubscribe=events?.subscribe(onAuthorityChange);
 function close(){if(closed)return;closed=true;unsubscribe?.();onAuthorityChange();}
 async function submit(lease,approval){
  const scope=current(lease);
  if(!scope||!approval||typeof approval!=='object'||spent.has(approval))return unavailable;
  // Consume before calling the trusted resolver as a single explicit attempt.
  // This also fences a reentrant resolver. A new attempt requires new approval;
  // durable receipt/reconciliation remains a separate layer.
  spent.add(approval);
  let request;
  try{
   request=resolveApprovedRequest(approval,scope);
   if(request instanceof Promise){void request.catch(()=>{});return unavailable}
  }catch{return unavailable}
  if(!ordinaryRequest(request)||!current(lease))return unavailable;
  if(request.signal.aborted)return notDispatched;
  const controller=new AbortController(),task={lease,controller};
  let dispatched=false;
  const forward=()=>controller.abort();
  const assertLive=()=>{
   if(!current(lease)||controller.signal.aborted){
    controller.abort();
    throw new DOMException('Scoped request withdrawn','AbortError');
   }
  };
  const previousGuard=env.TOOL_REQUEST_GUARD,previousObserver=env[OBSERVE_PROVIDER_DISPATCH];
  const scopedEnv={...env,
   // Existing budgetFetch calls this after reservation, with its normal
   // proof-of-no-send release on guard failure. Preserve any prior guard.
   async TOOL_REQUEST_GUARD(){assertLive();if(previousGuard)await previousGuard.call(env);assertLive();},
   // Last synchronous dispatch boundary, including a prior observer. A
   // failure here is not represented as a settled charge or a safe retry.
   [OBSERVE_PROVIDER_DISPATCH](){assertLive();previousObserver?.call(env);assertLive();dispatched=true;}
  };
  active.add(task);request.signal.addEventListener('abort',forward,{once:true});
  if(request.signal.aborted)forward();
  let response;
  try{
   assertLive();
   response=await handler.fetch(new Request(request,{signal:controller.signal}),scopedEnv);
   assertLive();
   // The ordinary handler returns a complete JSON Response, not streaming
   // frames. This is an internal response handoff, not a durable receipt;
   // an eventual host delivery consumer must check its own current scope.
   return {status:'response',response};
  }catch{
   if(response?.body)try{await response.body.cancel()}catch{}
   return dispatched?unknown:notDispatched;
  }finally{
   request.signal.removeEventListener('abort',forward);active.delete(task);
  }
 }
 return Object.freeze({submit,onAuthorityChange,close});
}
