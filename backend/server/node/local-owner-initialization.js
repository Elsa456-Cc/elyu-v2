// Local host initialization choreography, not an administrator or owner
// authentication mechanism. The two resolvers must be supplied by a trusted host.
const proposalKeys=['domainId','deploymentId','roleId'];
const bindingKeys=['domainId','ownerId','deploymentId','roleId'];
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const exact=(raw,keys)=>raw&&typeof raw==='object'&&!Array.isArray(raw)&&
 Object.keys(raw).length===keys.length&&keys.every(k=>Object.hasOwn(raw,k)&&id(raw[k]))?
 Object.freeze(Object.fromEntries(keys.map(k=>[k,raw[k]]))):null;
const same=(a,b,keys)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const out=(status,reason,extra={})=>({domain:'LOCAL_OWNER_INITIALIZATION',status,reason,observation:null,
 currentUse:'HOLD',historyAccess:'HOLD',identityAuthority:'UNVERIFIED',
 taskAuthority:'UNVERIFIED',sourceAuthority:'UNVERIFIED',timeAuthority:'UNVERIFIED',...extra});
const unknown=reason=>out('UNKNOWN',reason);
export function createLocalOwnerInitialization({resolveLocalAdministrator,resolveLocalOwnerDecision,resolveOwnerEnrollment,resolveLocalRecipientWithdrawal,getRecords,isOpen=()=>true}={}){
 if(typeof getRecords!=='function'||typeof isOpen!=='function')throw Error('LOCAL_OWNER_RECORDS_REQUIRED');
 let pending=null;
 const commits=new WeakMap();
 const resolve=(reader,frame,action,intent,keys)=>{
  try{
   if(!isOpen()||typeof reader!=='function')return null;
   const value=reader(frame,action,intent);
   if(value instanceof Promise){void value.catch(()=>{});return null}
   return isOpen()?exact(value,keys):null;
  }catch{return null}
 };
 const admin=(frame,action,intent=null)=>resolve(resolveLocalAdministrator,frame,action,intent,proposalKeys);
 const owner=(frame,action,intent=null)=>resolve(resolveLocalOwnerDecision,frame,action,intent,bindingKeys);
 const active=p=>isOpen()&&pending===p;
 const adminCurrent=p=>same(p.proposal,admin(p.adminFrame,'start'),proposalKeys);
 const waiting=p=>out('PENDING_OWNER_CONFIRMATION','EXPLICIT_OWNER_CONFIRMATION_REQUIRED',
  {intent:p.intent,proposal:p.proposal});
 function resolveRecordApproval(frame,action){
  const c=commits.get(frame);
  if(!c||!isOpen()||c.action!==action)return null;
  if(action==='initialize'){
   const p=c.pending;
   if(!active(p)||!adminCurrent(p)||!active(p))return null;
   const current=owner(c.ownerFrame,'confirm',p.intent);
   return active(p)&&same(c.binding,current,bindingKeys)?c.binding:null;
  }
  if(action==='createRole'){
   const current=owner(c.ownerFrame,'createRole');
   return isOpen()&&same(c.binding,current,bindingKeys)?c.binding:null;
  }
  return null;
 }
 // Account-specific enrollment is available only to this internal commit frame.
 function resolveRecordEnrollment(frame,binding){
  const c=commits.get(frame);
  if(!c||c.action!=='initialize'||typeof resolveOwnerEnrollment!=='function'||
    !same(binding,resolveRecordApproval(frame,'initialize'),bindingKeys))return null;
  return resolveOwnerEnrollment(c.ownerFrame,c.pending.intent);
 }
 const api=Object.freeze({
  start(frame){
   if(typeof resolveLocalOwnerDecision!=='function')return unknown('LOCAL_OWNER_AUTHORITY_UNAVAILABLE');
   const proposal=admin(frame,'start');if(!proposal)return unknown('LOCAL_ADMINISTRATOR_APPROVAL_UNAVAILABLE');
   if(pending){
    const p=pending;
    if(!adminCurrent(p)){if(pending===p)pending=null}
    else if(active(p))return same(p.proposal,proposal,proposalKeys)?waiting(p):out('WAIT_REVIEW','AN_EXPLICIT_PROPOSAL_IS_PENDING');
   }
   if(!isOpen()||pending)return unknown('LOCAL_INITIALIZATION_UNAVAILABLE');
   pending={intent:Object.freeze({}),proposal,adminFrame:frame,committing:false};return waiting(pending);
  },
  // Renew only an exact uncommitted proposal under a fresh, matching
  // administrator approval. A new intent invalidates all earlier recipient
  // and cancellation frames; neither this method nor the prior one enrolls.
  renew(frame,intent){
   const p=pending;
   if(!p||!active(p)||p.intent!==intent||p.committing)return unknown('NO_PENDING_INITIALIZATION');
   const proposal=admin(frame,'start');
   if(!active(p)||!same(p.proposal,proposal,proposalKeys))return unknown('LOCAL_ADMINISTRATOR_APPROVAL_UNAVAILABLE');
   pending={intent:Object.freeze({}),proposal,adminFrame:frame,committing:false};
   return waiting(pending);
  },
  confirm(frame,intent){
   const p=pending;
   if(!p||!active(p)||p.intent!==intent||p.committing)return unknown('NO_PENDING_INITIALIZATION');
   if(!adminCurrent(p)){if(pending===p)pending=null;return unknown('LOCAL_ADMINISTRATOR_APPROVAL_UNAVAILABLE')}
   const binding=owner(frame,'confirm',intent);
   if(!active(p)||!same(p.proposal,binding,proposalKeys))return unknown('EXACT_OWNER_CONFIRMATION_UNAVAILABLE');
   p.committing=true;const commit=Object.freeze({});
   commits.set(commit,{action:'initialize',pending:p,ownerFrame:frame,binding});
   try{return getRecords()?.initialize(commit)??unknown('LOCAL_INITIALIZATION_UNAVAILABLE')}
   catch{return unknown('LOCAL_INITIALIZATION_UNAVAILABLE')}
   finally{commits.delete(commit);if(pending===p)pending=null}
  },
  cancel(frame,intent){
   const p=pending;if(!p||!active(p)||p.intent!==intent)return unknown('NO_PENDING_INITIALIZATION');
   const allowed=same(p.proposal,admin(frame,'cancel',intent),proposalKeys)||
    same(p.proposal,owner(frame,'withdraw',intent),proposalKeys)||
    same(p.proposal,resolve(resolveLocalRecipientWithdrawal,frame,'withdraw',intent,proposalKeys),proposalKeys);
   if(!allowed||!active(p))return unknown('LOCAL_CANCELLATION_APPROVAL_UNAVAILABLE');
   pending=null;return out('CANCELLED','UNCOMMITTED_PROPOSAL_CLOSED');
  },
  createRole(frame){
   const binding=owner(frame,'createRole');if(!binding)return unknown('OWNER_ROLE_CREATION_APPROVAL_UNAVAILABLE');
   const commit=Object.freeze({});commits.set(commit,{action:'createRole',ownerFrame:frame,binding});
   try{return getRecords()?.createRole(commit)??unknown('LOCAL_ROLE_CREATION_UNAVAILABLE')}
   catch{return unknown('LOCAL_ROLE_CREATION_UNAVAILABLE')}
   finally{commits.delete(commit)}
  }
 });
 return Object.freeze({api,resolveRecordApproval,resolveRecordEnrollment});
}
