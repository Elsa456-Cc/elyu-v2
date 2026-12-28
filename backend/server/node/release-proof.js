import {createHash,verify} from 'node:crypto';
const hex=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const slug=s=>typeof s==='string'&&/^[A-Za-z0-9._-]{1,100}$/.test(s);
const maxBytes=8*1024*1024*1024;
const fields={release:['keyId','build','size','sha256'],extension:['keyId','build','size','sha256','baseRelease','capability']};
const label={release:'OFFICIAL_RELEASE_VERIFIED',extension:'AUTHORIZED_EXTENSION_VERIFIED'};
// Only an actual result from the same verifier can satisfy a host attachment.
// No untrusted caller, copied JSON, or extension attestation is a release result.
const approvalsByVerifier=new WeakMap();
export function isVerifiedOfficialRelease(verifier,result){
 return approvalsByVerifier.get(verifier)?.has(result)===true;
}
const invalid=()=>({ok:false,identity:'UNVERIFIED'});
export function proofBytes(kind,m){return Buffer.from(JSON.stringify(['ELYU-PROVENANCE-V1',kind,m.keyId,m.build,m.size,m.sha256,...(kind==='extension'?[m.baseRelease,m.capability]:[])]),'utf8')}
export function createReleaseVerifier({releaseRoots,extensionRoots}){
 const roots={release:new Map(releaseRoots),extension:new Map(extensionRoots)},approved=new WeakSet();
 async function check(kind,{manifest:m,signature,artifact,verifiedBase}={}){
  try{
   if(!m||typeof m!=='object'||Object.getPrototypeOf(m)!==Object.prototype||Object.keys(m).length!==fields[kind].length||!fields[kind].every(k=>Object.hasOwn(m,k)))return invalid();
   m=Object.freeze({...m});
   if(!slug(m.keyId)||!slug(m.build)||!hex(m.sha256)||!Number.isSafeInteger(m.size)||m.size<=0||m.size>maxBytes||typeof signature!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(signature))return invalid();
   if(kind==='extension'&&(!hex(m.baseRelease)||!approved.has(verifiedBase)||verifiedBase.sha256!==m.baseRelease||m.capability!=='extension.protocol'))return invalid();
   const key=roots[kind].get(m.keyId),sig=Buffer.from(signature,'base64url');
   if(key?.type!=='public'||key.asymmetricKeyType!=='ed25519'||sig.toString('base64url')!==signature||!verify(null,proofBytes(kind,m),key,sig))return invalid();
   const sha=createHash('sha256');let size=0;
   for await(const chunk of artifact){if(!(chunk instanceof Uint8Array))return invalid();size+=chunk.byteLength;if(size>m.size)return invalid();sha.update(chunk)}
   if(size!==m.size||sha.digest('hex')!==m.sha256)return invalid();
   const result=Object.freeze({ok:true,identity:label[kind],build:m.build,sha256:m.sha256});if(kind==='release')approved.add(result);return result;
  }catch{return invalid()}
 }
 const verifier=Object.freeze({verifyOfficialRelease:input=>check('release',input),verifyAuthorizedExtension:input=>check('extension',input)});
 approvalsByVerifier.set(verifier,approved);return verifier;
}
