import {createHash} from 'node:crypto';
export const hash=x=>createHash('sha256').update(x).digest('hex');
export const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
export const uint=x=>Number.isSafeInteger(x)&&x>=0;
export const exact=(x,k)=>x&&typeof x==='object'&&Object.keys(x).length===k.length&&k.every(p=>Object.hasOwn(x,p));
export const fail=()=>{throw Error('RESTORE_PUBLICATION_UNAVAILABLE')};
export const scopeKeys=['authorityId','subject','ownerEpoch'];
export const txKeys=['authorityId','subject','ownerEpoch','requestId','base','target','stageDigest','deletionRevision','deletionRoot'];
export const validScope=x=>exact(x,scopeKeys)&&hex(x.authorityId)&&hex(x.subject)&&uint(x.ownerEpoch)&&x.ownerEpoch>0;
export const scopeOf=x=>({authorityId:x.authorityId,subject:x.subject,ownerEpoch:x.ownerEpoch});
export const namespace=x=>scopeKeys.map(k=>x[k]).join(':');
export const validTransaction=x=>exact(x,txKeys)&&validScope(scopeOf(x))&&
 [x.requestId,x.base,x.target,x.stageDigest,x.deletionRoot].every(hex)&&x.base!==x.target&&uint(x.deletionRevision);
export const pack=x=>JSON.stringify(txKeys.map(k=>x[k]));
export function locked(db,operation){
 db.exec('BEGIN IMMEDIATE');
 try{const result=operation();db.exec('COMMIT');return result}
 catch(error){try{db.exec('ROLLBACK')}catch{}throw error}
}

// Separate issuance and consumption capabilities. Both halves are held only
// in the tested single-process host. A JSON request cannot create either cap.
export function createRestorePublicationFence(){
 const publishers=new WeakMap(),readers=new WeakMap();
 const issue=(map,state,op)=>{
  const cap=Object.freeze(Object.create(null));map.set(cap,state);
  try{return op(cap)}finally{map.delete(cap)}
 };
 return Object.freeze({
  serverAccess:Object.freeze({
   publish:(t,op)=>issue(publishers,pack(t),op),
   read:(scope,domain,filter,op)=>issue(readers,{scope:namespace(scope),domain,filter},op)
  }),
  localAccess:Object.freeze({
   assertPublication(cap,t){
    if(publishers.get(cap)!==pack(t))fail();
    publishers.delete(cap);
   },
   assertRead(cap,scope,domain){
    const permit=readers.get(cap);if(!permit||permit.scope!==namespace(scope)||permit.domain!==domain)fail();
    return resource=>{
     if(readers.get(cap)!==permit)fail();
     const choice=permit.filter(resource);
     if(choice==='retain')return true;
     if(choice==='suppress')return false;
     fail();
    };
   },
  }),
 });
}
