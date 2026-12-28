import {randomBytes,scrypt,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
const derive=promisify(scrypt);
// Fixed version 1, standard Node scrypt; no application-visible secret or verifier output.
const params={N:32768,r:8,p:3,maxmem:64*1024*1024};
function password(value){
 if(typeof value!=='string')return null;
 const normalized=value.normalize('NFC'),length=[...normalized].length;
 if(length<15||length>128)return null;
 return Buffer.from(normalized,'utf8');
}
export const usableVerifier=row=>row?.version===1&&row.salt instanceof Uint8Array&&row.salt.byteLength===16&&row.verifier instanceof Uint8Array&&row.verifier.byteLength===32;
export async function createOwnerVerifier(value){
 const input=password(value);if(!input)return null;
 try{const salt=randomBytes(16);const verifier=await derive(input,salt,32,params);return {version:1,salt,verifier}}
 finally{input.fill(0)}
}
export async function verifyOwnerSecret(value,row){
 const input=password(value);if(!input)return false;
 try{
  if(!usableVerifier(row))return false;
  const computed=await derive(input,row.salt,32,params);
  try{return timingSafeEqual(computed,row.verifier)}finally{computed.fill(0)}
 }finally{input.fill(0)}
}
export function sameAccount(a,b){
 return usableVerifier(a)&&usableVerifier(b)&&['domainId','ownerId','deploymentId'].every(k=>a[k]===b[k])&&
 timingSafeEqual(a.salt,b.salt)&&timingSafeEqual(a.verifier,b.verifier);
}
