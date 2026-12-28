import {readCurrentChatScope} from './chat-receipt-authority.js';
// A scoped host observation is not a tenant identity, task grant, time or source verdict.
// No stored mapping, credential, public entry point, or execution capability is created.
const result=(status,reason,observation=null)=>({domain:'CHAT_SCOPE',status,reason,observation,
 currentUse:'HOLD',historyAccess:'HOLD',tenantBinding:'UNVERIFIED',taskAuthority:'UNVERIFIED',
 sourceAuthority:'UNVERIFIED',timeAuthority:'UNVERIFIED'});
export function createHostScopeProvenance({authority,hasRecordedRole,isOpen=()=>true}={}){
 return Object.freeze({lookup(lease){
  try{
   if(!isOpen()||!authority)return result('UNKNOWN','HOST_SCOPE_AUTHORITY_UNAVAILABLE');
   const scope=readCurrentChatScope(authority,lease);
   return scope?result('OBSERVED','LOCAL_CHAT_SCOPE_OBSERVED',scope):result('UNKNOWN','NO_CURRENT_CHAT_SCOPE');
  }catch{return result('UNKNOWN','HOST_SCOPE_AUTHORITY_UNAVAILABLE')}
 },checkRecordedRole(lease){
  // A current chat lease and an existing owner role record are independent.
  // Comparing the two proves only a local record match, never a new grant.
  try{
   if(!isOpen()||!authority||typeof hasRecordedRole!=='function')return result('UNKNOWN','LOCAL_ROLE_RECORD_UNAVAILABLE');
   const scope=readCurrentChatScope(authority,lease);
   if(!scope)return result('UNKNOWN','NO_CURRENT_CHAT_SCOPE');
   const matched=hasRecordedRole(scope);
   if(matched instanceof Promise){void matched.catch(()=>{});return result('UNKNOWN','LOCAL_ROLE_RECORD_UNAVAILABLE')}
   if(!isOpen()||!readCurrentChatScope(authority,lease)||!isOpen())return result('UNKNOWN','NO_CURRENT_CHAT_SCOPE');
   return matched===true?result('OBSERVED','LOCAL_CHAT_SCOPE_ROLE_RECORD_MATCHED',Object.freeze({...scope,roleRecord:'RECORDED'})):
    result('UNKNOWN','LOCAL_ROLE_RECORD_UNAVAILABLE');
  }catch{return result('UNKNOWN','LOCAL_ROLE_RECORD_UNAVAILABLE')}
 }});

}
