import {deploymentSessionRecords,createTrustedChatSessionAdapter} from './chat-session-adapter.js';
import {readTrustedChatGrant} from './chat-role-fence.js';
import {createChatReceiptAuthority} from './chat-receipt-authority.js';
import {usableVerifier} from './product-owner-credential.js';
import {activeOwnerDeviceCredential} from './owner-device-credentials.js';
// Internal, host-only composition. An owner/role record and a device lease do
// not authorize chat. An independently trusted host must approve an exact
// role/window/device binding and continue to attest its eligibility.
const fields=['domainId','ownerId','deploymentId','roleId','conversationId','deviceId'];
const identity=['domainId','ownerId','deploymentId'];
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const exact=x=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===fields.length&&fields.every(k=>Object.hasOwn(x,k)&&id(x[k]))?Object.freeze(Object.fromEntries(fields.map(k=>[k,x[k]]))):null;
const same=(a,b,keys=fields)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const select=b=>Object.freeze({roleId:b.roleId,conversationId:b.conversationId,deviceId:b.deviceId});
const validTime=t=>Number.isSafeInteger(t)&&t>0&&t<=Number.MAX_SAFE_INTEGER-300000;
function sync(call){try{const x=call();if(x instanceof Promise){void x.catch(()=>{});return null}return x?.then?null:x}catch{return null}}
const unavailable=()=>({status:'UNKNOWN',reason:'OWNER_CHAT_SCOPE_UNAVAILABLE'});
const unconfirmed=()=>({status:'UNKNOWN',reason:'OWNER_CHAT_SCOPE_DELIVERY_UNCONFIRMED'});
export function createOwnerChatScopeHost({sessionLedger,withReadStore,readCurrentOwner,resolveScopeApproval,hasCurrentScope,isOpen,now,onAuthorityChange,enableDeviceCredentials=false}={}){
 if(!['grantChatScope','revokeChatScope'].every(k=>typeof sessionLedger?.[k]==='function')||![withReadStore,readCurrentOwner,resolveScopeApproval,hasCurrentScope,isOpen,now,onAuthorityChange].every(f=>typeof f==='function'))throw Error('TRUSTED_OWNER_CHAT_SCOPE_HOST_REQUIRED');
 const open=()=>sync(isOpen)===true;
 const approval=(frame,action)=>open()?exact(sync(()=>resolveScopeApproval(frame,action))):null;
 const current=b=>open()&&sync(()=>hasCurrentScope(b))===true&&open();
 const read=fn=>open()?sync(()=>withReadStore(sql=>open()?fn(sql):null)):null;
 function roleBinding(sql,ctx){
  const owner=readCurrentOwner(sql);
  if(!usableVerifier(owner)||!(owner.digest instanceof Uint8Array)||owner.digest.byteLength!==32||owner.ownerId!==ctx.owner||owner.deploymentId!==ctx.deployment)return null;
  const role=sql.exec('SELECT role_id FROM owner_roles_v1 WHERE role_id=? AND domain_id=?',ctx.role,owner.domainId).toArray()[0];
  return role?.role_id===ctx.role?exact({domainId:owner.domainId,ownerId:ctx.owner,deploymentId:ctx.deployment,roleId:ctx.role,conversationId:ctx.session,deviceId:ctx.device}):null;
 }
 const sessions=Object.freeze({authenticate(token){return read(sql=>{const t=now();if(!validTime(t))return null;const paired=deploymentSessionRecords(sql).authenticate(token,t),owner=readCurrentOwner(sql);return paired&&owner&&owner.ownerId===paired.owner&&owner.deploymentId===paired.deployment&&activeOwnerDeviceCredential(sql,owner,paired.device,enableDeviceCredentials)?paired:null})}});
 const roleFence=Object.freeze({resolveTrusted(ctx,key){return read(sql=>{
  const b=roleBinding(sql,ctx),t=now();if(!b||!validTime(t)||!current(b))return null;
  if(!activeOwnerDeviceCredential(sql,b,ctx.device,enableDeviceCredentials))return null;
  const result=readTrustedChatGrant(sql,ctx,key,t);
  return result&&current(b)&&same(b,roleBinding(sql,ctx))?result:null;
 })}});
 const adapter=createTrustedChatSessionAdapter({sessions,roleFence});
 const authority=createChatReceiptAuthority((frame,target)=>open()?adapter.resolve(frame,target):null);
 const notify=()=>{try{const x=onAuthorityChange();if(x instanceof Promise){void x.catch(()=>{});return false}return !x?.then}catch{return false}};
 function mutate(action,frame,token,deviceToken){
  try{
   const b=approval(frame,action);if(!b||(action==='grant'&&!current(b)))return unavailable();
   const approved=a=>same(a,b,identity)&&same(b,approval(frame,action))&&(action==='revoke'||current(b));
   const r=action==='grant'?sessionLedger.grantChatScope(token,select(b),deviceToken,approved):sessionLedger.revokeChatScope(token,select(b),approved);
   if(!r||!same(r.observation,b,identity)||!same(r.scope,b,['roleId','conversationId','deviceId']))return unavailable();
   if(!notify()||!same(b,approval(frame,action))||(action==='grant'&&!current(b)))return unconfirmed();
   if(action==='revoke')return {status:'REVOKED',scope:select(b)};
   const paired=sessions.authenticate(deviceToken);
   if(!paired||paired.owner!==b.ownerId||paired.deployment!==b.deploymentId||paired.device!==b.deviceId||!roleFence.resolveTrusted({owner:paired.owner,deployment:paired.deployment,device:paired.device,deviceSession:paired.session,role:b.roleId,session:b.conversationId},r.credential)||!same(b,approval(frame,action))||!current(b))return unconfirmed();
   return {status:'GRANTED',scope:select(b),credential:r.credential};
  }catch{return unavailable()}
 }
 return Object.freeze({grant(f,t,d){return mutate('grant',f,t,d)},revoke(f,t){return mutate('revoke',f,t)},frameForRequest(r){return open()?adapter.frameForRequest(r):null},authority,authorityChanged:notify});
}
