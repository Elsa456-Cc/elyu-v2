import {canonicalDevicePublicKey} from './owner-device-credentials.js';
import {isVerifiedOfficialRelease} from './release-proof.js';

// Private composition boundary for an independently approved self-hosted owner.
// The inputs belong to the trusted installer/host, not a request, configuration
// file, site credential, UI selection or owner DB record. No authority is
// fabricated here; the default server entry does not construct this host.
const domainKeys=['domainId','deploymentId'];
const ownerKeys=[...domainKeys,'roleId'];
const deviceKeys=[...domainKeys,'deviceId'];
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(v);
const actions=new Set(['confirmRegistration','signIn','sessionStatus','roleStatus','pairDevice','deviceStatus','unpairDevice','logout','logoutAll','recoverAccount','replaceRecoveryCode','confirmRecoverySaved','changePassword','withdraw']);
const deviceActions=new Set(['pairDevice','deviceStatus','unpairDevice']);
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k)&&id(value[k]))?
 Object.freeze(Object.fromEntries(keys.map(k=>[k,value[k]]))):null;
const same=(a,b,keys)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const object=v=>typeof v==='object'&&v!==null&&!Array.isArray(v);
function safe(call){
 try{
  const result=call();
  if(result instanceof Promise){void result.catch(()=>{});return null}
  return result;
 }catch{return null}
}
export function createOwnerHostComposition({releaseVerifier,verifiedRelease,installationScope,resolveInstallation,
 resolveInstallerApproval,requestOwnerApproval,resolveOwnerApproval,resolveDeviceApproval,resolveDeviceCredentialApproval,isOpen}={}){
 const install=exact(installationScope,ownerKeys);
 if(!install||!isVerifiedOfficialRelease(releaseVerifier,verifiedRelease)||
  ![resolveInstallation,resolveInstallerApproval,requestOwnerApproval,resolveOwnerApproval,resolveDeviceApproval,isOpen].every(f=>typeof f==='function'))
  throw Error('VERIFIED_OWNER_HOST_REQUIRED');
 if(resolveDeviceCredentialApproval!==undefined&&typeof resolveDeviceCredentialApproval!=='function')throw Error('VERIFIED_OWNER_HOST_REQUIRED');
 // Re-read the real host's current installation binding. A retained or
 // copied verification object is not a replacement for continuing approval.
 function current(){
  return safe(()=>{
   if(isOpen()!==true)return null;
   const value=resolveInstallation();
   if(value?.verifiedRelease!==verifiedRelease||!isVerifiedOfficialRelease(releaseVerifier,value.verifiedRelease))return null;
   const scope=exact(value.scope,ownerKeys);
   return same(install,scope,ownerKeys)&&isOpen()===true?scope:null;
  });
 }
 if(!current())throw Error('VERIFIED_OWNER_INSTALLATION_REQUIRED');
 const owners=new WeakMap();
 function frameFor(f,action,intent){
  const data=owners.get(f);
  if(!data||data.action!==action||data.intent!==intent||data.signal.aborted||!current())return null;
  return data;
 }
 const credentialActions=new Set(['enroll','lease','rotate','revoke']);
 // This is separate from the HTTP handoff: an independent owner must select
 // the exact credential operation and the device key/id, not a request body.
 const credentialFrames=new WeakMap();
 function credentialApproval(frame,action){
  const data=credentialFrames.get(frame);
  if(!data||data.action!==action)return null;
  const reject=()=>{credentialFrames.delete(frame);return null};
  if(data.signal.aborted||!current())return reject();
  const owner=exact(safe(()=>resolveOwnerApproval(data.sourceFrame,action,null)),ownerKeys);
  if(!same(owner,install,ownerKeys))return reject();
  const raw=safe(()=>resolveDeviceCredentialApproval(data.sourceFrame,action,null));
  const dimensions=['domainId','deploymentId','ownerId',...(action==='enroll'?['publicKey']:action==='rotate'?['deviceId','publicKey']:['deviceId'])];
  if(!object(raw)||Object.keys(raw).length!==dimensions.length||!dimensions.every(k=>Object.hasOwn(raw,k))||
   !['domainId','deploymentId','ownerId'].every(k=>id(raw[k]))||!same(install,raw,domainKeys)||
   (dimensions.includes('publicKey')&&!canonicalDevicePublicKey(raw.publicKey))||
   (dimensions.includes('deviceId')&&(typeof raw.deviceId!=='string'||!/^device_[A-Za-z0-9_-]{32}$/.test(raw.deviceId))))return reject();
  const selected=Object.freeze(Object.fromEntries(dimensions.map(k=>[k,raw[k]])));
  const final=exact(safe(()=>resolveOwnerApproval(data.sourceFrame,action,null)),ownerKeys);
  return same(owner,final,ownerKeys)&&!data.signal.aborted&&current()&&(!data.selected||same(data.selected,selected,dimensions))?selected:reject();
 }
 const deviceHost=resolveDeviceCredentialApproval===undefined?{}:{
  requestDeviceCredentialApproval({action,origin,signal}={}){
   if(!credentialActions.has(action)||typeof origin!=='string'||!signal||signal.aborted||!current())return null;
   const selected=safe(()=>requestOwnerApproval(Object.freeze({action,origin,signal})));
   if(!selected||!object(selected.frame)||(selected.intent??null)!==null||signal.aborted||!current())return null;
   const frame=Object.freeze({}),data={sourceFrame:selected.frame,action,signal};
   credentialFrames.set(frame,data);
   data.selected=credentialApproval(frame,action);
   if(!data.selected){credentialFrames.delete(frame);return null}
   return frame;
  },
  deviceCredentialOptions:Object.freeze({isOpen:()=>!!current(),resolveDeviceApproval:credentialApproval})
 };
 const host=Object.freeze({
  ...deviceHost,
  resolveLocalAdministrator(frame,action,intent=null){
   if(!['start','cancel'].includes(action)||!object(frame)||!current())return null;
   const approved=safe(()=>resolveInstallerApproval(frame,action,intent));
   const scope=exact(approved,ownerKeys);
   return current()&&same(scope,install,ownerKeys)?scope:null;
  },
  requestApproval({action,origin,signal}={}){
   if(!actions.has(action)||typeof origin!=='string'||!signal||signal.aborted||!current())return null;
   const selected=safe(()=>requestOwnerApproval(Object.freeze({action,origin,signal})));
   if(!selected||!object(selected.frame)||signal.aborted||!current())return null;
   const intent=selected.intent??null;
   if((action==='confirmRegistration'||action==='withdraw')?!object(intent):intent!==null)return null;
   const f=Object.freeze({});
   owners.set(f,{sourceFrame:selected.frame,action,intent,signal});
   return Object.freeze({frame:f,intent});
  },
  resolveLocalOwnerHandoff(frame,action,intent){
   const data=frameFor(frame,action,intent);
   if(!data||deviceActions.has(action))return null;
   const scope=exact(safe(()=>resolveOwnerApproval(data.sourceFrame,action,intent)),ownerKeys);
   return scope&&frameFor(frame,action,intent)&&same(scope,install,action==='roleStatus'?domainKeys:ownerKeys)?scope:null;
  },
  resolveLocalDeviceHandoff(frame,action,intent){
   const data=frameFor(frame,action,intent);
   if(!data||!deviceActions.has(action)||intent!==null)return null;
   // Device approval is separate from owner consent/role status. All owner
   // approvals and selected device must remain current, including on delivery.
   const owner=exact(safe(()=>resolveOwnerApproval(data.sourceFrame,action,intent)),ownerKeys);
   if(!same(owner,install,ownerKeys))return null;
   const selected=exact(safe(()=>resolveDeviceApproval(data.sourceFrame,action,intent)),deviceKeys);
   if(!same(selected,install,domainKeys)||!frameFor(frame,action,intent))return null;
   const final=exact(safe(()=>resolveOwnerApproval(data.sourceFrame,action,intent)),ownerKeys);
   return same(owner,final,ownerKeys)&&frameFor(frame,action,intent)?selected:null;
  }
 });
 return host;
}
