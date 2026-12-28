// Internal Node coordinator. Not mounted from any HTTP handler until an authenticated
// authority and durable production journal are wired. A query never calls the provider.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const unavailable = Object.freeze({status:'unavailable'});
const scopeOf = lease => typeof lease?.scope === 'string' && lease.scope.length > 0 ? lease.scope : null;
const validID = id => typeof id === 'string' && uuid.test(id);
function project(row, includeReply=false) {
  if (!row) return unavailable;
  if (row.state === 'committed') {
    if(includeReply && typeof row.result==='string')return {status:'committed',reply:row.result};
    return typeof row.messageRef==='string'?{status:'committed',messageRef:row.messageRef}:{status:'committed'};
  }
  if (row.state === 'settled_without_reply') return {status:'settled_without_reply'};
  if(row.state==='unknown'&&row.review==='manual_required')return {status:'unknown',review:'manual_required'};
  if (row.state === 'not_sent') return {status:'not_sent'};
  return {status:row.state==='unknown'?'unknown':'pending'};
}
export function createChatOperationCoordinator({authority, journal, provider,allowSyntheticProvider=false,acceptReviewedResult=()=>false}={}) {
  const inFlight = new Map();
  const current = lease => {
    try {return authority?.isCurrent(lease) === true;} catch {return false;}
  };
  function auth(frame,target,id){
    if(!validID(id))return null;
    try {
      const lease=authority?.authorize(frame,target);
      return scopeOf(lease) && current(lease) ? lease : null;
    } catch {return null;}
  }
  const key=(lease,id)=>JSON.stringify([lease.scope,lease.deletionGeneration,id.toLowerCase()]);
  function status(frame,target,id){
    const lease=auth(frame,target,id);
    if(!lease || !journal)return unavailable;
    const row=journal.lookup(lease.scope,id.toLowerCase(),lease);
    return current(lease)?project(row):unavailable;
  }
  function cancel(frame,target,id){
    const lease=auth(frame,target,id);
    if(!lease || !journal)return unavailable;
    const k=key(lease,id), task=inFlight.get(k);
    if(!task)return status(frame,target,id);
    // Do not mark not_sent: an upstream can accept before the connection closes.
    if(!current(lease))return unavailable;
    if(!task.hold())return current(lease)?{status:'unknown'}:unavailable;
    return current(lease)?project(journal.lookup(lease.scope,id.toLowerCase(),lease)):unavailable;
  }
  async function submit(frame,target,input,{publish}={}){
    const {id,intent,text,reserved}=input??{};
    const lease=auth(frame,target,id);
    if(!lease || !journal || !provider || typeof provider.run !== 'function')return unavailable;
    if(typeof text!=='string' || !text.trim() || typeof intent!=='string' || !intent ||
        !Number.isSafeInteger(reserved) || reserved<0)return {status:'invalid'};
    // Values are supplied by the future validated internal caller, never directly
    // from an HTTP request. A production adapter must bind intent and estimate quota.
    const stable=id.toLowerCase();
    let row;
    try {row=journal.admit(lease.scope,{id:stable,intent,text,reserved},lease);}
    catch {return current(lease)?{status:'unknown'}:unavailable;}
    if(!current(lease))return unavailable;
    if(!row)return unavailable;
    if(row.allowed===false){
      // Only the ledger's explicit pre-admission decision can prove this request
      // never dispatched. No new receipt, no automatic retry, no raw error detail.
      if(['BUDGET_CALL_LIMIT','BUDGET_EXHAUSTED'].includes(row.code))return {status:'not_sent',reason:row.code,automaticRetry:false,next:row.code==='BUDGET_CALL_LIMIT'?'SHORTEN_OR_USE_LOCAL':'CHECK_BUDGET_WINDOW',...(Number.isSafeInteger(row.retryAfter)&&row.retryAfter>0&&row.retryAfter<=2678400?{retryAfter:row.retryAfter}:{})};
      return unavailable;
    }
    if(row.conflict)return {status:'conflict'};
    // A duplicate request can observe the receipt but never adopt/replay execution.
    if(!row.created || !journal.claim(lease.scope,stable,row.attempt,lease)){
      const snapshot=journal.lookup(lease.scope,stable,lease);
      return current(lease)?project(snapshot):unavailable;
    }
    const controller=new AbortController(),k=key(lease,stable);
    const task={controller,attempt:row.attempt};
    inFlight.set(k,task);
    const binding=Object.freeze({scope:lease.scope,id:stable,attempt:row.attempt,intent,generation:lease.deletionGeneration});
    const stopAndHold=()=>{
      try {journal.unknown(lease.scope,stable,row.attempt,lease);return true;}
      catch {return false;}
      finally {controller.abort();}
    };
    task.hold=stopAndHold;
    task.invalidate=()=>{if(!current(lease))stopAndHold();};
    try {
      if(!current(lease)){stopAndHold();return unavailable;}
      let acceptingDeltas=true;
      let result;
      try {
        result=await provider.run({attempt:row.attempt,lease,binding,text,signal:controller.signal,assertLive:()=>{if(controller.signal.aborted||!current(lease))throw new DOMException('Stale authority','AbortError')},onDelta:delta=>{
          if(!acceptingDeltas||controller.signal.aborted)return;
          if(!current(lease)){stopAndHold();return;}
          if(allowSyntheticProvider===true && typeof delta==='string' && delta.length)publish?.(delta);
        }});
      } finally {acceptingDeltas=false;}
      if(controller.signal.aborted || !current(lease)){
        const held=stopAndHold();
        if(!current(lease))return unavailable;
        return held?project(journal.lookup(lease.scope,stable,lease)):{status:'unknown'};
      }
      if(result?.state!=='committed' || typeof result.reply!=='string' || !result.reply ||
          !Number.isSafeInteger(result.actual) || result.actual<0 ||
          !(allowSyntheticProvider===true || acceptReviewedResult(result,{attempt:row.attempt,lease})===true)){
        if(!stopAndHold())return current(lease)?{status:'unknown'}:unavailable;
      } else {
        const committed=journal.commit(lease.scope,stable,row.attempt,{result:result.reply,actual:result.actual,usage:result.usage,notices:result.notices},lease);
        // A provider reply doesn't mean the local receipt+settlement committed.
        // If the journal rejected the commit, hold the attempt, never redispatch.
        if(committed===false){stopAndHold();const after=journal.lookup(lease.scope,stable,lease);return current(lease)?after?.state==='committed'?project(after,true):['settled_without_reply','unknown'].includes(after?.state)?project(after):{status:'unknown'}:unavailable;}
      }
      const snapshot=journal.lookup(lease.scope,stable,lease);
      return current(lease)?project(snapshot,true):unavailable;
    } catch {
      stopAndHold();
      return current(lease)?{status:'unknown'}:unavailable;
    } finally {
      if(inFlight.get(k)===task)inFlight.delete(k);
      try{provider.afterAttempt?.({binding});}catch{/* Keep unresolved on host/accounting failure. */}
    }
  }
  // Authority invokes this after invalidating the actual session; no network caller.
  function onAuthorityChange(){
    for(const task of inFlight.values()){
      // Even in-flight abort may leave upstream outcome unknown. The request's
      // own lease check owns whether it is affected; don't cancel other scopes.
      task.invalidate?.();
    }
  }
  return {submit,status,cancel,onAuthorityChange};
}
