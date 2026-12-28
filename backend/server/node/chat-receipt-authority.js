// An internal adapter to a trusted synchronous host resolver. There is no
// default resolver, credential parser or public route in this module.
const ID=/^[A-Za-z0-9_-]{1,128}$/;
const valid=x=>typeof x==='string'&&ID.test(x);
const generation=x=>Number.isSafeInteger(x)&&x>0;
const fields=['deployment','owner','role','conversation','session','sessionEpoch','deletionGeneration'];
// Only authority instances created by this module can disclose their own scope.
const scopeReaders=new WeakMap();
export function readCurrentChatScope(authority,lease){
 try{return scopeReaders.get(authority)?.(lease)??null}catch{return null}
}
export function createChatReceiptAuthority(resolve) {
 const leases=new WeakMap();
 function read(frame,target) {
  try {
   if(typeof resolve!=='function')return null;
   const raw=resolve(frame,target);
   if(raw instanceof Promise){void raw.catch(()=>{});return null}
   if(!raw || typeof raw!=='object' || typeof raw.then==='function')return null;
   const a=Object.fromEntries(fields.map(k=>[k,raw[k]]));
   return fields.slice(0,5).every(k=>valid(a[k]))&&fields.slice(5).every(k=>generation(a[k]))?Object.freeze(a):null;
  } catch {return null}
 }
 function authorize(frame,target) {
  const role=target?.role,conversation=target?.conversation;
  if(!valid(role)||!valid(conversation))return null;
  const key=Object.freeze({role,conversation}),a=read(frame,key);
  if(!a||a.role!==role||a.conversation!==conversation)return null;
  const scope=JSON.stringify([a.deployment,a.owner,a.role,a.conversation]);
  const lease=Object.freeze(Object.defineProperty({scope},'deletionGeneration',{value:a.deletionGeneration,enumerable:false}));
  leases.set(lease,{frame,key,a});
  return lease;
 }
 function isCurrent(lease) {
  const e=operationalLease(lease);
  if(!e)return false;
  const a=read(e.frame,e.key);
  return !!a&&fields.every(k=>a[k]===e.a[k]);
 }
 function operationalLease(lease) {
  return lease && typeof lease==='object'?leases.get(lease):null;
 }
 const authority=Object.freeze({authorize,isCurrent,owns:lease=>!!operationalLease(lease)});
 scopeReaders.set(authority,lease=>{
  const e=operationalLease(lease);
  if(!e||!isCurrent(lease))return null;
  const {deployment,owner,role,conversation,deletionGeneration}=e.a;
  return Object.freeze({deployment,owner,role,conversation,deletionGeneration});
 });
 return authority;
}
