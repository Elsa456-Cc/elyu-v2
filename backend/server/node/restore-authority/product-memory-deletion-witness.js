// Internal composition only. Mapping proves exact membership, not permission.
// A trusted host must independently supply the current ledger identity and
// operation-specific approval; these callbacks never come from client/model data.
const fields=['domainId','deploymentId','ownerId','roleId','tenant','authorityId','subject','ownerEpoch'];
const tuple=['authorityId','subject','ownerEpoch'];
const headFields=[...tuple,'revision','root'];
const eq=(a,b,keys)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const denied=()=>{throw Error('MEMORY_WITNESS_UNAVAILABLE')};
export function createProductMemoryDeletionWitness({mapping,ledger,resolveWitnessContext}={}){
 if(typeof mapping?.lookup!=='function'||typeof ledger?.readMemoryDeletionWitness!=='function'||
    typeof ledger?.appendDeletion!=='function'||typeof resolveWitnessContext!=='function')denied();
 function approved(frame,scope,operation){
  const c=resolveWitnessContext(frame,Object.freeze({...scope}),operation);
  if(c instanceof Promise){void c.catch(()=>{});denied()}
  if(!c||typeof c!=='object'||!c.mappingFrame||!c.roleFrame||!c.ownerToken||!c.ledgerFrame||!c.ledgerIdentity)denied();
  const mapped=mapping.lookup(c.mappingFrame,c.roleFrame,c.ownerToken),binding=mapped?.binding;
  if(mapped?.state!=='mapped-only'||binding?.tenant!==scope.tenant||binding.roleId!==scope.role||
     !eq(binding,mapped.witness,tuple))denied();
  return {c,binding,witness:mapped.witness,owner:Object.freeze(Object.fromEntries(tuple.map(k=>[k,binding[k]])))};
 }
 function snapshot(frame,scope,operation,prior=null){
  const a=approved(frame,scope,operation);
  if(prior&&!eq(a.binding,prior,fields))denied();
  const view=ledger.readMemoryDeletionWitness(a.c.ledgerFrame,a.c.ledgerIdentity,a.owner);
  const b=approved(frame,scope,operation);
  if(!eq(a.binding,b.binding,fields)||!eq(a.witness,view?.head,headFields)||!eq(view.head,b.witness,headFields)||
     !Number.isSafeInteger(view.revision)||view.revision<0||!Array.isArray(view.fingerprints)||
     view.revision!==view.fingerprints.length||view.revision>16384||
     view.fingerprints.some(x=>!hex(x))||new Set(view.fingerprints).size!==view.fingerprints.length)denied();
  return {binding:a.binding,view};
 }
 function readDeletionWitness(scope,frame){
  try{
   const {view}=snapshot(frame,scope,'read');
   return Object.freeze({revision:view.revision,fingerprints:Object.freeze([...view.fingerprints])});
  }catch{return null}
 }
 function appendDeletionWitness(frame,scope,keys,kind){
  try{
   if(!['delete','revoke','correct'].includes(kind)||!Array.isArray(keys)||!keys.length||keys.length>16384||
      keys.some(x=>!hex(x))||new Set(keys).size!==keys.length)return false;
   const first=snapshot(frame,scope,kind),prior=first.binding;
   const already=new Set(first.view.fingerprints);
   for(const fingerprint of keys){
    if(already.has(fingerprint))continue;
    const a=approved(frame,scope,kind);
    if(!eq(a.binding,prior,fields))denied();
    ledger.appendDeletion(a.c.ledgerFrame,a.c.ledgerIdentity,a.owner,Object.freeze({kind:'memory',fingerprint}));
   }
   const {view}=snapshot(frame,scope,kind,prior);
   const final=new Set(view.fingerprints);
   return [...already,...keys].every(x=>final.has(x));
  }catch{return false}
 }
 return Object.freeze({readDeletionWitness,appendDeletionWitness});
}
