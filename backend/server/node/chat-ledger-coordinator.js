// Bridge between the internal delivery coordinator and the actual R1 budget
// ledger. Explicit injected host capabilities, not an API / env / user input.
import {ChatBudgetOperations} from './chat-budget-operations.js';
import {createChatOperationCoordinator} from './chat-operation-coordinator.js';
function trustedScope(authority,key,lease){
 if(!authority.owns(lease)||lease.scope!==key)return null;
 try{
  const [deploy,owner,role,thread]=JSON.parse(key);
  return {deploy,owner,role,thread,generation:lease.deletionGeneration,lease};
 } catch{return null}
}
const authorize=(authority,scope)=>authority.owns(scope.lease)&&authority.isCurrent(scope.lease)===true;
function project(row){
 if(!row)return null;
 return {state:row.state==='cancelled'?'not_sent':row.state,messageRef:row.messageRef,review:row.review};
}
export function createChatLedgerCoordinator({authority,ledger,provider,pricing,writeMessage,allowSyntheticProvider=false,acceptReviewedResult}={}){
 if(typeof authority?.owns!=='function'||typeof authority?.isCurrent!=='function'||
    typeof pricing?.reserve!=='function'||typeof pricing?.actual!=='function'||
    typeof writeMessage!=='function'||!ledger){
  throw Error('TRUSTED_CHAT_HOST_REQUIRED');
 }
 const ops=new ChatBudgetOperations(ledger,s=>authorize(authority,s));
 const journal={
  admit(key,input,lease){
   const s=trustedScope(authority,key,lease);
   if(!s||!authorize(authority,s))return null;
   // Estimate is trusted host logic; do not use an untrusted cost from a request.
   const plan=pricing.reserve({text:input.text,scope:s});
   return ops.admit(s,{id:input.id,intent:input.intent,plan});
  },
  lookup(key,id,lease){
   const s=trustedScope(authority,key,lease);
   return s?project(ops.lookup(s,id)):null;
  },
  claim(key,id,attempt,lease){
   const s=trustedScope(authority,key,lease);
   return !!s&&ops.claim(s,id,attempt);
  },
  unknown(key,id,attempt,lease){
   const s=trustedScope(authority,key,lease);
   return !!s&&ops.markUnknown(s,id,attempt);
  },
  commit(key,id,attempt,evidence,lease){
   const s=trustedScope(authority,key,lease);
   if(!s||!authorize(authority,s))return false;
   // The host supplies normalized verified metering, not user-estimated usage.
   const actual=pricing.actual(evidence.usage);
   if(!actual)throw Error('UNKNOWN_MODEL_USAGE');
   return ops.commit(s,id,attempt,actual,sql=>{
    // Fences are rechecked in the same thread/transaction as the durable write.
    // A real host must still bind resolver revocation to the same durable fence.
    if(!authorize(authority,s))throw Error('CHAT_AUTHORITY_STALE');
    return writeMessage(sql,{scope:s,id,attempt,reply:evidence.result,notices:evidence.notices});
   });
  }
 };
 return createChatOperationCoordinator({authority,journal,provider,allowSyntheticProvider,acceptReviewedResult});
}
