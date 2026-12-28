import {createHash,createPublicKey,verify} from 'node:crypto';
const hash=x=>createHash('sha256').update(x).digest('hex');
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const num=x=>Number.isSafeInteger(x)&&x>=0;
const keys=(x,k)=>x&&typeof x==='object'&&Object.keys(x).length===k.length&&k.every(y=>Object.hasOwn(x,y));
const abort=()=>{throw Error('RESTORE_ADMIN_PROOF_UNAVAILABLE')};
const scopeKeys=['authorityId','subject','ownerEpoch'];
const witnessKeys=[...scopeKeys,'credentialGeneration','credentialCommitment','state'];
const actions=new Set(['initialize-backup-registry','revoke-backup-registration','initialize-deletion-ledger']);
const scope=o=>keys(o,scopeKeys)&&hex(o.authorityId)&&hex(o.subject)&&num(o.ownerEpoch)&&o.ownerEpoch>0;
const bkeys=['owner','target'];
const witnessState=w=>keys(w,witnessKeys)&&w.state==='retained'&&hex(w.credentialCommitment)&&
 num(w.credentialGeneration)&&w.credentialGeneration>0&&scope(Object.fromEntries(scopeKeys.map(k=>[k,w[k]])));
function origin(c){
 if(!keys(c,['origin','deploymentId'])||!hex(c.deploymentId)||typeof c.origin!=='string'||c.origin.length>260)abort();
 const u=new URL(c.origin);if(u.protocol!=='https:'||u.origin!==c.origin)abort();return [c.origin,c.deploymentId];
}
function binding(x){
 if(!keys(x,bkeys)||!scope(x.owner)||!hex(x.target))abort();
 return [...scopeKeys.map(k=>x.owner[k]),x.target];
}
export function encodeRestoreAdminApproval(a){
 if(!keys(a,['version','action','binding','witness','source','destination','nonce','issuedAt','expiresAt'])||a.version!==1||
  !actions.has(a.action)||!witnessState(a.witness)||!hex(a.nonce)||!num(a.issuedAt)||!num(a.expiresAt)||
  a.expiresAt<=a.issuedAt||a.expiresAt-a.issuedAt>300_000)abort();
 const b=binding(a.binding);if(scopeKeys.some((k,i)=>b[i]!==a.witness[k]))abort();
 return Buffer.from(JSON.stringify(['elyu-restore-admin-one-purpose-v1',a.action,b,witnessKeys.map(k=>a.witness[k]),
  origin(a.source),origin(a.destination),a.nonce,a.issuedAt,a.expiresAt]));
}
export function createRestoreAdminApproval({publicSpki,pinnedFingerprint,readOperation,readOwnerWitness,consumeNonce,clock=Date.now}={}){
 if(!Buffer.isBuffer(publicSpki)||publicSpki.length!==44||!hex(pinnedFingerprint)||hash(publicSpki)!==pinnedFingerprint||
  [readOperation,readOwnerWitness,consumeNonce,clock].some(f=>typeof f!=='function'))abort();
 const key=createPublicKey({key:publicSpki,format:'der',type:'spki'});
 if(key.asymmetricKeyType!=='ed25519')abort();
 return (opaque,action,target)=>{
  try{
   const e=readOperation(opaque);
   if(!keys(e,['claim','signature','source','destination'])||!Buffer.isBuffer(e.signature)||e.signature.length!==64)return false;
   const p=e.claim,body=encodeRestoreAdminApproval(p),actual=readOwnerWitness(target.owner),now=clock();
   if(!num(now)||p.issuedAt>now||p.expiresAt<=now||p.action!==action||!witnessState(actual)||
      JSON.stringify(binding(target))!==JSON.stringify(binding(p.binding))||
      witnessKeys.some(k=>actual[k]!==p.witness[k])||
      JSON.stringify(origin(e.source))!==JSON.stringify(origin(p.source))||
      JSON.stringify(origin(e.destination))!==JSON.stringify(origin(p.destination))||
      !verify(null,body,key,e.signature))return false;
   return consumeNonce(Object.freeze({keyId:pinnedFingerprint,authorityId:actual.authorityId,nonce:p.nonce,expiresAt:p.expiresAt}))===true;
  }catch{return false}
 };
}
