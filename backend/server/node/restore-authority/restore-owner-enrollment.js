import {createHash,createPublicKey,randomBytes,scryptSync,verify} from 'node:crypto';
const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const num=x=>Number.isSafeInteger(x)&&x>=0;
const keys=(x,ks)=>x&&typeof x==='object'&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k));
const phases=new Set(['provision','reset-owner-credential','replace-owner']);
const objectFields=['authorityId','action','nonce','claimantFingerprint','credentialCommitment','expiresAt'];
const no=()=>{throw Error('RESTORE_ENROLLMENT_PROOF_UNAVAILABLE')};
const hash=x=>createHash('sha256').update(x).digest('hex');
const id=()=>randomBytes(32).toString('hex');
export function validOwnerPassword(value){
 return typeof value==='string'&&Buffer.byteLength(value)>=16&&Buffer.byteLength(value)<=256;
}
export const deriveOwnerVerifier=(p,salt)=>scryptSync(p,Buffer.from(salt,'hex'),32,{N:32768,r:8,p:1,maxmem:64*1024*1024}).toString('hex');
export function credentialVerifierCommitment(authorityId,salt,verifier){
 if(![authorityId,salt,verifier].every(hex))no();
 return hash(JSON.stringify(['elyu-restore-scrypt-verifier-v1',authorityId,salt,verifier]));
}
export function encodeRestoreClaimantControl(c){
 if(!keys(c,objectFields)||!phases.has(c.action)||![c.authorityId,c.nonce,c.claimantFingerprint,c.credentialCommitment].every(hex)||!num(c.expiresAt))no();
 return Buffer.from(JSON.stringify(['elyu-restore-claimant-control-v1',...objectFields.map(k=>c[k])]));
}
export function createRestoreClaimantEnrollment(authorityId,clock){
 if(!hex(authorityId)||typeof clock!=='function')no();
 const privateState=new WeakMap();
 function prepare(action,password,claimantSpki){
  if(!phases.has(action)||!validOwnerPassword(password)||!Buffer.isBuffer(claimantSpki)||claimantSpki.length!==44)no();
  const key=createPublicKey({key:claimantSpki,type:'spki',format:'der'});
  if(key.asymmetricKeyType!=='ed25519')no();
  const at=clock(),expiresAt=at+120_000;if(!num(at)||!num(expiresAt))no();
  const salt=id(),verifier=deriveOwnerVerifier(password,salt);
  const challenge=Object.freeze({authorityId,action,nonce:id(),claimantFingerprint:hash(claimantSpki),
   credentialCommitment:credentialVerifierCommitment(authorityId,salt,verifier),expiresAt});
  const reference=Object.freeze(Object.create(null));
  privateState.set(reference,{challenge,key,salt,verifier});
  return Object.freeze({reference,challenge});
 }
 function consume(action,reference,signature){
  const p=privateState.get(reference),at=clock();
  if(!p||p.challenge.action!==action||!num(at)||at>=p.challenge.expiresAt||!Buffer.isBuffer(signature)||
     signature.length!==64||!verify(null,encodeRestoreClaimantControl(p.challenge),p.key,signature))no();
  privateState.delete(reference);
  return Object.freeze({challenge:p.challenge,salt:p.salt,verifier:p.verifier});
 }
 return Object.freeze({prepare,consume});
}
