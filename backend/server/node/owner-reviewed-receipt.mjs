// Private isolated composition: actual owner scope + existing reviewed loopback
// adapter + same SQLite budget/receipt transaction. No public route or real
// provider is mounted. Do not send through the ordinary budgetFetch path here:
// the existing ledger coordinator owns reservation and settlement exactly once.
import {createHash} from 'node:crypto';
import {createCognitionLoopbackAdapter} from './cognition-loopback-adapter.mjs';
import {createChatLedgerCoordinator} from './chat-ledger-coordinator.js';
import {readCurrentChatScope} from './chat-receipt-authority.js';
import {createReviewedReceiptStore} from './reviewed-receipt-store.mjs';

const unavailable=Object.freeze({status:'unavailable'});
const uid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fields=['deployment','owner','role','conversation','deletionGeneration','id','text'];
const scopeFields=fields.slice(0,5);
const isolatedEnv=env=>env?.ELYU_DEPLOYMENT_MODE!=='true'&&!env?.PUBLIC_ORIGIN&&env?.PRIVATE_TEST==='true'&&env?.BUDGET_ENABLED==='true'&&env?.LOCAL_COGNITION_ENABLED==='false'&&!env?.LOCAL_COGNITION;
export function createOwnerReviewedReceiptHost({runtime,isolated,official,endpoint,resolveApprovedIntent,deletionWitness}={}){
 const env=runtime?.env,local=runtime?.localOwnerChatScope,base=local?.authority,events=runtime?.localOwnerAuthorityEvents;
 if(isolated!==true||!isolatedEnv(env)||typeof resolveApprovedIntent!=='function'||typeof runtime?.ready!=='function'||
 typeof base?.owns!=='function'||typeof events?.subscribe!=='function'||
 typeof deletionWitness?.status!=='function'||typeof deletionWitness?.delete!=='function')throw Error('ISOLATED_OWNER_REVIEW_HOST_REQUIRED');
 let closed=false;
 const live=()=>{try{return !closed&&runtime.env===env&&runtime.localOwnerChatScope===local&&runtime.localOwnerAuthorityEvents===events&&isolatedEnv(env)&&runtime.ready()===true}catch{return false}};
 if(!live())throw Error('ISOLATED_OWNER_REVIEW_HOST_REQUIRED');
 const frames=new WeakMap();
 const authority=Object.freeze({
  authorize(frame,target){const lease=live()?base.authorize(frame,target):null;if(lease)frames.set(lease,frame);return lease},
  owns:lease=>base.owns(lease),
  isCurrent:lease=>live()&&base.isCurrent(lease)
 });
 const ledger=env.CHAT_LIMITER?.getByName?.('chat-global')?.budgetLedger?.();
 if(!ledger?.sql||typeof ledger.transaction!=='function')throw Error('LINKED_BUDGET_REQUIRED');
 const binding=createCognitionLoopbackAdapter({official,endpoint,env,stillAllowed:live,disclosureForLease(lease){
  if(!authority.isCurrent(lease))throw Error('REVIEW_AUTHORITY_STALE');
  // Committed is not heard or rendered. Preserve disclosure on every reply
  // until an independently verified delivery acknowledgement is available.
  return Object.freeze({committed:false});
 }});
 const receipts=createReviewedReceiptStore(ledger.sql);
 const witnessStatus=(frame,lease,id)=>{
  const scope=readCurrentChatScope(base,lease);
  if(!scope||!authority.isCurrent(lease))return 'unavailable';
  const state=deletionWitness.status(frame,scope,id);
  if(!authority.isCurrent(lease))return 'unavailable';
  return ['visible','deleted'].includes(state)?state:'unavailable';
 };
 const api=createChatLedgerCoordinator({authority,ledger,...binding,writeMessage(sql,record){
  const lease=record.scope.lease,frame=frames.get(lease);
  if(witnessStatus(frame,lease,record.id)!=='visible')throw Error('RECEIPT_WITNESS_UNAVAILABLE');
  const ref=receipts.write(sql,record);
  if(witnessStatus(frame,lease,record.id)!=='visible')throw Error('RECEIPT_WITNESS_UNAVAILABLE');
  return ref;
 }});
 const unsubscribe=events.subscribe(api.onAuthorityChange);
 function receipt(frame,target,id){
  try{
   if(typeof id!=='string'||!uid.test(id))return unavailable;
   const lease=authority.authorize(frame,target);
   if(!lease||!authority.isCurrent(lease))return unavailable;
   const stable=id.toLowerCase(),witness=witnessStatus(frame,lease,stable);
   if(witness!=='visible')return {status:witness};
   const status=api.status(frame,target,stable);
   const checked=witnessStatus(frame,lease,stable);if(checked!=='visible')return {status:checked};
   if(status.status!=='committed')return status;
   if(status.messageRef!==stable)return {status:'unknown'};
   const row=receipts.read(lease.scope,lease.deletionGeneration,stable);
   const final=witnessStatus(frame,lease,stable);
   if(final!=='visible')return {status:final};
   return row?{status:'committed',...row}:{status:'unknown'};
  }catch{return unavailable}
 }
 async function submit(frame,target,approval){
  try{
   const lease=authority.authorize(frame,target),scope=readCurrentChatScope(base,lease);
   if(!scope||!authority.isCurrent(lease)||!approval||typeof approval!=='object')return unavailable;
   const decision=resolveApprovedIntent(approval,scope);
   if(decision instanceof Promise){void decision.catch(()=>{});return unavailable}
   if(!decision||!Object.isFrozen(decision)||Object.keys(decision).length!==fields.length||
    !fields.every(k=>Object.hasOwn(decision,k))||!scopeFields.every(k=>scope[k]===decision[k])||
    typeof decision.id!=='string'||!uid.test(decision.id)||typeof decision.text!=='string'||!decision.text.trim()||decision.text.length>2000||
    !authority.isCurrent(lease))return unavailable;
   const id=decision.id.toLowerCase(),text=decision.text;
   const witness=witnessStatus(frame,lease,id);if(witness!=='visible')return {status:witness};
   const intent=createHash('sha256').update(text).digest('hex');
   const status=await api.submit(frame,target,{id,text,intent,reserved:0});
   const final=witnessStatus(frame,lease,id);if(final!=='visible')return {status:final};
   return status.status==='committed'?receipt(frame,target,id):status;
  }catch{return unavailable}
 }
 // Content retirement is separate from accounting. Keep the original
 // operation and metering record; never refund or dispatch through deletion.
 function remove(frame,target,id,approval){
  try{
   if(typeof id!=='string'||!uid.test(id)||!approval||typeof approval!=='object')return unavailable;
   const lease=authority.authorize(frame,target),scope=readCurrentChatScope(base,lease),stable=id.toLowerCase();
   if(!scope||!authority.isCurrent(lease))return unavailable;
   const before=witnessStatus(frame,lease,stable);
   if(before==='unavailable'||(before==='visible'&&api.status(frame,target,stable).status!=='committed'))return unavailable;
   if(deletionWitness.delete(frame,scope,stable,approval)!==true||witnessStatus(frame,lease,stable)!=='deleted')return unavailable;
   try{
    ledger.transaction(()=>{
     if(witnessStatus(frame,lease,stable)!=='deleted'||!receipts.remove(ledger.sql,lease.scope,stable)||
       witnessStatus(frame,lease,stable)!=='deleted')throw Error('RECEIPT_REMOVAL_UNAVAILABLE');
    });
    return witnessStatus(frame,lease,stable)==='deleted'?{status:'deleted',cleanup:'confirmed'}:unavailable;
   }catch{return witnessStatus(frame,lease,stable)==='deleted'?{status:'deleted',cleanup:'pending'}:unavailable}
  }catch{return unavailable}
 }
 function close(){if(closed)return;closed=true;unsubscribe();api.onAuthorityChange()}
 return Object.freeze({submit,receipt,delete:remove,close});
}
