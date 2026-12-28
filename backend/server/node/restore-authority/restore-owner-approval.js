// Operator authorization for restore-owner lifecycle only, independent from
// any site access password. The approved host pins an owner-purpose public key.
import {createHash,createPublicKey,verify} from 'node:crypto';
const hash=x=>createHash('sha256').update(x).digest('hex');
const isHex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const int=x=>Number.isSafeInteger(x)&&x>=0;
const keys=(x,ks)=>x&&typeof x==='object'&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k));
const actions=new Set(['provision','reset-owner-credential','replace-owner']);
const no=()=>{throw Error('RESTORE_OPERATOR_PROOF_UNAVAILABLE')};
const stateKeys=['state','authorityId','subject','ownerEpoch','credentialGeneration','credentialCommitment'];
const enrollmentKeys=['authorityId','action','nonce','claimantFingerprint','credentialCommitment','expiresAt'];
const proofKeys=['version','action','expected','source','destination','enrollment','nonce','issuedAt','expiresAt'];
function ctx(c){
 if(!keys(c,['origin','deploymentId'])||!isHex(c.deploymentId)||typeof c.origin!=='string'||c.origin.length>260)no();
 const u=new URL(c.origin);
 if(u.protocol!=='https:'||u.origin!==c.origin)no();
 return [u.origin,c.deploymentId];
}
function witness(s){
 if(s?.state==='virgin'&&keys(s,stateKeys.slice(0,2))&&isHex(s.authorityId))return [s.state,s.authorityId];
 if(s?.state!=='retained'||!keys(s,stateKeys)||!isHex(s.authorityId)||!isHex(s.subject)||
    !int(s.ownerEpoch)||!s.ownerEpoch||!int(s.credentialGeneration)||!s.credentialGeneration||!isHex(s.credentialCommitment))no();
 return stateKeys.map(k=>s[k]);
}
function enrollment(e,action,authorityId){
 if(!keys(e,enrollmentKeys)||e.authorityId!==authorityId||e.action!==action||
  ![e.nonce,e.claimantFingerprint,e.credentialCommitment].every(isHex)||!int(e.expiresAt))no();
 return enrollmentKeys.map(k=>e[k]);
}
export function encodeRestoreOwnerApproval(p){
 if(!keys(p,proofKeys)||p.version!==2||!actions.has(p.action)||!isHex(p.nonce)||
  !int(p.issuedAt)||!int(p.expiresAt)||p.expiresAt<=p.issuedAt||p.expiresAt-p.issuedAt>300_000)no();
 const expected=witness(p.expected);
 if((p.action==='provision')!==(expected[0]==='virgin'))no();
 return Buffer.from(JSON.stringify(['elyu-restore-owner-operator-approval-v2',
  p.version,p.action,expected,ctx(p.source),ctx(p.destination),enrollment(p.enrollment,p.action,p.expected.authorityId),p.nonce,p.issuedAt,p.expiresAt]));
}
export function createRestoreOperatorApproval({publicSpki,pinnedFingerprint,readTrustedOperation,consumeNonce,clock=Date.now}={}){
 if(!Buffer.isBuffer(publicSpki)||publicSpki.length!==44||!isHex(pinnedFingerprint)||
     hash(publicSpki)!==pinnedFingerprint||[readTrustedOperation,consumeNonce,clock].some(f=>typeof f!=='function'))no();
 const publicKey=createPublicKey({key:publicSpki,type:'spki',format:'der'});
 if(publicKey.asymmetricKeyType!=='ed25519')no();
 return function verifyOperatorSetup(opaqueOperation,action,expected,prepared){
  try{
   const envelope=readTrustedOperation(opaqueOperation);
   if(!keys(envelope,['claim','signature','source','destination'])||!Buffer.isBuffer(envelope.signature)||envelope.signature.length!==64)return false;
   const p=envelope.claim,signed=encodeRestoreOwnerApproval(p),now=clock();
   if(!int(now)||p.issuedAt>now||p.expiresAt<=now||p.action!==action||
      JSON.stringify(witness(p.expected))!==JSON.stringify(witness(expected))||
      JSON.stringify(enrollment(p.enrollment,action,expected.authorityId))!==JSON.stringify(enrollment(prepared,action,expected.authorityId))||
      p.enrollment.expiresAt<=now||
      JSON.stringify(ctx(p.source))!==JSON.stringify(ctx(envelope.source))||
      JSON.stringify(ctx(p.destination))!==JSON.stringify(ctx(envelope.destination))||
      !verify(null,signed,publicKey,envelope.signature))return false;
   // A protected retained store must atomically insert a unique nonce in
   // the key+authority namespace, independent of application restore.
   return consumeNonce(Object.freeze({keyId:pinnedFingerprint,authorityId:expected.authorityId,
    nonce:p.nonce,expiresAt:p.expiresAt}))===true;
  }catch{return false}
 };
}

// Each trusted origin opens its own authenticated session; an old origin's
// credential cannot be carried to another origin. Both sessions reach the
// same protected instance authority, not a user-submitted credential store.
export function bindRestoreSessionsToOrigins({identity,approvedOrigins,readTrustedFrame}={}){
 if(!Array.isArray(approvedOrigins)||!approvedOrigins.length||typeof readTrustedFrame!=='function'||
    ['createReadOnlyPreflight','login','revoke'].some(k=>typeof identity?.[k]!=='function'))no();
 const allowed=new Set(approvedOrigins.map(value=>JSON.stringify(ctx(value))));
 const origins=new Map();
 function context(frame){
  if(!frame||typeof frame!=='object')no();
  const frameContext=readTrustedFrame(frame);
  if(!frameContext||!ownTrustedShape(frameContext))no();
  const bind=JSON.stringify(ctx({origin:frameContext.origin,deploymentId:frameContext.deploymentId}));
  if(!allowed.has(bind))no();
  return {bind,token:frameContext.token};
 }
 function ownTrustedShape(frame){return keys(frame,['origin','deploymentId','token'])}
 const read=frame=>{
  const c=context(frame);return typeof c.token==='string'&&origins.get(hash(c.token))?.bind===c.bind?c.token:null;
 };
 const preflight=identity.createReadOnlyPreflight(read);
 return Object.freeze({
  login(frame,password){
   const c=context(frame);
   const result=identity.login(password);
   const estimatedNow=result.expires-3600_000;
   for(const [h,entry] of origins)if(entry.expires<=estimatedNow)origins.delete(h);
   // Bounded; evicting an old binding is fail-closed and cannot mint a new session.
   if(origins.size>=64)origins.delete(origins.keys().next().value);
   origins.set(hash(result.token),{bind:c.bind,expires:result.expires});
   return result;
  },
  revoke(frame){const token=read(frame);if(!token)no();origins.delete(hash(token));return identity.revoke(token)},
  preflight,
 });
}
