// Retained role mapping and existing typed deletion chain, not a second journal.
// Host-only approval; no credentials inferred from a chat grant.
import {createHmac} from 'node:crypto';
const tuple=['authorityId','subject','ownerEpoch'];
const bindingFields=['domainId','deploymentId','ownerId','roleId','tenant',...tuple];
const headFields=[...tuple,'revision','root'];
const same=(a,b,k)=>!!a&&!!b&&k.every(x=>a[x]===b[x]);
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const scopeId=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
const uid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const no=()=>{throw Error('RECEIPT_WITNESS_UNAVAILABLE')};
export function createReviewedReceiptDeletionWitness({mapping,ledger,resolveWitnessContext}={}){
 if(typeof mapping?.lookup!=='function'||typeof ledger?.readMessageDeletionWitness!=='function'||
    typeof ledger?.appendDeletion!=='function'||typeof resolveWitnessContext!=='function')no();
 function approved(frame,scope,operation,id,approval){
  if(!scope||!['deployment','owner','role','conversation'].every(k=>scopeId(scope[k]))||typeof id!=='string'||!uid.test(id)||!Number.isSafeInteger(scope.deletionGeneration)||scope.deletionGeneration<1)no();
  const c=resolveWitnessContext(frame,Object.freeze({...scope}),operation,id,approval);
  if(c instanceof Promise){void c.catch(()=>{});no()}
  if(!c?.mappingFrame||!c.roleFrame||!c.ownerToken||!c.ledgerFrame||!c.ledgerIdentity)no();
  const m=mapping.lookup(c.mappingFrame,c.roleFrame,c.ownerToken),b=m?.binding;
  if(m?.state!=='mapped-only'||b?.deploymentId!==scope.deployment||b.ownerId!==scope.owner||b.roleId!==scope.role||
   !same(b,m.witness,tuple)||!hex(b.subject))no();
  const owner=Object.freeze(Object.fromEntries(tuple.map(k=>[k,b[k]])));
  // Generation intentionally excluded: deletion stays effective for the same
  // stable operation after a window generation advances. No message content.
  const fingerprint=createHmac('sha256',Buffer.from(owner.subject,'hex'))
    .update(JSON.stringify(['elyu-reviewed-receipt-v1',scope.deployment,scope.owner,scope.role,scope.conversation,id.toLowerCase()])).digest('hex');
  return {c,b,witness:m.witness,owner,fingerprint};
 }
 function snapshot(frame,scope,operation,id,approval,prior=null){
  const a=approved(frame,scope,operation,id,approval);
  if(prior&&!same(prior,a.b,bindingFields))no();
  const view=ledger.readMessageDeletionWitness(a.c.ledgerFrame,a.c.ledgerIdentity,a.owner);
  const b=approved(frame,scope,operation,id,approval);
  if(!same(a.b,b.b,bindingFields)||!same(a.witness,view?.head,headFields)||!same(view.head,b.witness,headFields)||
   !Number.isSafeInteger(view.revision)||view.revision<0||view.revision>16384||!Array.isArray(view.fingerprints)||
   view.revision!==view.fingerprints.length||view.fingerprints.some(x=>!hex(x))||new Set(view.fingerprints).size!==view.fingerprints.length)no();
  return {a,deleted:view.fingerprints.includes(a.fingerprint)};
 }
 return Object.freeze({
  status(frame,scope,id){try{return snapshot(frame,scope,'read',id,null).deleted?'deleted':'visible'}catch{return 'unavailable'}},
  delete(frame,scope,id,approval){
   try{
    if(!approval||typeof approval!=='object')return false;
    const first=snapshot(frame,scope,'delete',id,approval);
    if(!first.deleted){
     const a=approved(frame,scope,'delete',id,approval);
     if(!same(first.a.b,a.b,bindingFields))no();
     ledger.appendDeletion(a.c.ledgerFrame,a.c.ledgerIdentity,a.owner,Object.freeze({kind:'message',fingerprint:a.fingerprint}));
    }
    return snapshot(frame,scope,'delete',id,approval,first.a.b).deleted;
   }catch{return false}
  }
 });
}
