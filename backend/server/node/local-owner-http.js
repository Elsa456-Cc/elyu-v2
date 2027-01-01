// Explicit, development-only, protected loopback adapter for the existing
// account service. No configuration flag or HTTP caller can mount it; the
// hosting process must supply an independent trusted approval producer.
// An account observation is never a device, role, conversation or tool grant.
const PATH='/api/owner-local/';
const fields=Object.freeze({
 'claim':['claimCode','password','repeat'],
 'sign-in':['password'],
 'status':['sessionToken'],
 'role-status':['sessionToken','roleId'],
 'pair-device':['sessionToken','deviceId'],
 'device-status':['sessionToken','deviceId','deviceToken'],
 'unpair-device':['sessionToken','deviceId'],
 'logout':['sessionToken'],
 'logout-all':['password'],
 'recover':['recoveryCode','password','repeat'],
 'replace-recovery':['password'],
 'confirm-recovery-saved':['password','recoveryCode'],
 'change-password':['currentPassword','password','repeat']
});
const actions=Object.freeze({'claim':'confirmRegistration','sign-in':'signIn','status':'sessionStatus','role-status':'roleStatus','pair-device':'pairDevice','device-status':'deviceStatus','unpair-device':'unpairDevice','logout':'logout','logout-all':'logoutAll','recover':'recoverAccount','replace-recovery':'replaceRecoveryCode','confirm-recovery-saved':'confirmRecoverySaved','change-password':'changePassword'});
const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
const reply=(data,status=200,extra={})=>Response.json(data,{status,headers:{...headers,...extra}});
const authUnavailable=()=>reply({status:'UNKNOWN',reason:'LOCAL_ACCOUNT_AUTH_LIMITER_UNAVAILABLE'},503);
const authLimited=retryAfter=>reply({status:'UNKNOWN',reason:'LOCAL_ACCOUNT_AUTH_RATE_LIMITED'},429,{'Retry-After':String(retryAfter)});
const denied=()=>reply({status:'UNKNOWN',reason:'LOCAL_PRODUCT_ACCOUNT_UNAVAILABLE'},403);
const bad=()=>reply({status:'UNKNOWN',reason:'INVALID_LOCAL_ACCOUNT_REQUEST'},400);
const isPlain=o=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.getPrototypeOf(o)===Object.prototype;
const scopeKeys=['domainId','deploymentId','roleId'];
const exactScope=(o,keys=scopeKeys)=>o&&typeof o==='object'&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k)&&typeof o[k]==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(o[k]))?Object.freeze(Object.fromEntries(keys.map(k=>[k,o[k]]))):null;
const equalScope=(a,b,keys=scopeKeys)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
export function createLocalOwnerHttpBinding(host){
 if(!host||!['resolveLocalAdministrator','requestApproval','resolveLocalOwnerHandoff'].every(k=>typeof host[k]==='function'))throw Error('LOCAL_OWNER_HOST_AUTHORITY_REQUIRED');
 const frames=new WeakMap();
 const deviceActions=new Set(['pairDevice','deviceStatus','unpairDevice']);
 const proofActions=new Set(['claim','sign-in','recover','replace-recovery','confirm-recovery-saved','change-password','logout-all']);
 const deviceKeys=['domainId','deploymentId','deviceId'];
 const runtimeOptions=Object.freeze({
  resolveLocalAdministrator:(...args)=>host.resolveLocalAdministrator(...args),
  // Only frames created for a specific still-live HTTP request are accepted.
  // The raw frame and intent are never supplied by the HTTP request body.
  resolveLocalOwnerHandoff(frame,action,intent){
   const value=frames.get(frame);
   if(!value||value.signal.aborted||value.action!==action||value.intent!==intent)return null;
   const raw=host.resolveLocalOwnerHandoff(value.raw,action,intent);
   if(raw instanceof Promise){void raw.catch(()=>{});return null}
   const result=exactScope(raw);
   if(!result||value.signal.aborted||frames.get(frame)!==value||value.scope&&!equalScope(value.scope,result))return null;
   value.scope=result;return result;
  },
  resolveLocalDeviceHandoff(frame,action,intent){
   const value=frames.get(frame);
   if(!deviceActions.has(action)||typeof host.resolveLocalDeviceHandoff!=='function'||!value||value.signal.aborted||value.action!==action||value.intent!==intent)return null;
   const raw=host.resolveLocalDeviceHandoff(value.raw,action,intent);
   if(raw instanceof Promise){void raw.catch(()=>{});return null}
   const result=exactScope(raw,deviceKeys);
   if(!result||value.signal.aborted||frames.get(frame)!==value||value.deviceScope&&!equalScope(value.deviceScope,result,deviceKeys))return null;
   value.deviceScope=result;return result;
  },
  enableLocalOwnerClaimCodes:true,enableLocalOwnerRecoveryCodes:true,enableLocalProductSessions:true,
  ...(host.deviceCredentialOptions?{localOwnerDeviceCredentials:host.deviceCredentialOptions}:{})
 });
 async function fetch(request,account,source='127.0.0.1'){
  const url=new URL(request.url);if(!url.pathname.startsWith(PATH))return null;
  const operation=url.pathname.slice(PATH.length);
  if(!Object.hasOwn(fields,operation)||url.search)return reply({status:'UNKNOWN',reason:'LOCAL_ACCOUNT_NOT_FOUND'},404);
  if(request.method!=='POST')return reply({status:'UNKNOWN',reason:'METHOD_NOT_ALLOWED'},405);
  // Site authentication is merely a development guard. The independent host
  // handoff is always required; no Origin, cookie or site credential is identity.
  if(request.headers.get('Origin')!==url.origin)return denied();
  if(request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase()!=='application/json')return bad();
  if(request.signal.aborted)return denied();
  let body;
  try{body=await request.json()}catch{return bad()}
  const required=fields[operation];
  if(!isPlain(body)||Object.keys(body).length!==required.length||!required.every(k=>Object.hasOwn(body,k)&&typeof body[k]==='string'&&body[k].length>0&&body[k].length<=256))return bad();
  const action=actions[operation];let frame,attempt,proofVerified=false;
  try{
   if(request.signal.aborted)return denied();
   if(proofActions.has(operation)){
    // Once a bucket is locked, do not keep asking the trusted host for
    // approval. The atomic reservation below rechecks after any approval.
    let check;try{check=account.checkAuthAttempt(source)}catch{return authUnavailable()}
    if(!check||typeof check.allowed!=='boolean')return authUnavailable();
    if(!check.allowed)return authLimited(check.retryAfter);
   }
   // No password, claim, recovery code or session token is sent to the host
   // producer. It must establish the request-specific current approval itself.
   const permission=host.requestApproval(Object.freeze({action,origin:url.origin,signal:request.signal}));
   if(permission instanceof Promise){void permission.catch(()=>{});return denied()}
   if(!permission||typeof permission.frame!=='object'||!permission.frame||request.signal.aborted)return denied();
   const intent=permission.intent??null;
   if((operation==='claim'&&(typeof intent!=='object'||!intent))||(operation!=='claim'&&intent!==null))return denied();
   frame=Object.freeze({});
   frames.set(frame,{raw:permission.frame,action,intent,signal:request.signal});
   if(proofActions.has(operation)){
    // The source argument is set only by the trusted transport; no incoming
    // request header or body may select the account bucket or source.
    try{attempt=account.beginAuthAttempt(source)}catch{return authUnavailable()}
    if(!attempt||typeof attempt.allowed!=='boolean')return authUnavailable();
    if(!attempt.allowed)return authLimited(attempt.retryAfter);
    if(typeof attempt.finish!=='function')return authUnavailable();
   }
   let result;
   switch(operation){
    case 'claim':result=await account.confirmRegistration(frame,intent,body.password,body.repeat,body.claimCode);break;
    case 'sign-in':result=await account.signIn(frame,body.password);break;
    case 'status':result=account.sessionStatus(frame,body.sessionToken);break;
    case 'role-status':result=account.roleStatus(frame,body.sessionToken,body.roleId);break;
    case 'pair-device':result=account.pairDevice(frame,body.sessionToken,body.deviceId);break;
    case 'device-status':result=account.deviceStatus(frame,body.sessionToken,body.deviceId,body.deviceToken);break;
    case 'unpair-device':result=account.unpairDevice(frame,body.sessionToken,body.deviceId);break;
    case 'logout':result=account.logout(frame,body.sessionToken);break;
    case 'logout-all':result=await account.logoutAll(frame,body.password);break;
    case 'recover':result=await account.recoverAccount(frame,body.recoveryCode,body.password,body.repeat);break;
    case 'replace-recovery':result=await account.replaceRecoveryCode(frame,body.password);break;
    case 'confirm-recovery-saved':result=await account.confirmRecoverySaved(frame,body.password,body.recoveryCode);break;
    case 'change-password':result=await account.changePassword(frame,body.currentPassword,body.password,body.repeat);break;
   }
   proofVerified=['RECORDED','SESSION_ACTIVE','SESSION_CLOSED'].includes(result?.status);
   if(request.signal.aborted||!result)return denied();
   // Check host consent again at the sensitive delivery boundary. A completed
   // transaction must not be represented as rolled back just because its raw
   // code/token can no longer be delivered.
   if(typeof result.sessionToken==='string'||typeof result.recoveryCode==='string'||typeof result.deviceToken==='string'||result.status==='OBSERVED'||result.status==='DEVICE_LEASE_CLOSED'){
    let final=null;try{final=deviceActions.has(action)?runtimeOptions.resolveLocalDeviceHandoff(frame,action,intent):runtimeOptions.resolveLocalOwnerHandoff(frame,action,intent)}catch{}
    if(!final||request.signal.aborted)return reply({status:'UNKNOWN',reason:'LOCAL_ACCOUNT_DELIVERY_UNCONFIRMED'},409);
   }
   if(['RECORDED','SESSION_ACTIVE','SESSION_CLOSED','OBSERVED','DEVICE_LEASE_ACTIVE','DEVICE_LEASE_CLOSED'].includes(result.status))return reply(result);
   if(result.status==='WAIT_REVIEW')return reply(result,409);
   return denied();
  }catch{return denied()}
  finally{if(frame)frames.delete(frame);try{attempt?.finish?.(proofVerified)}catch{/* A committed action is not undone; reservation naturally expires. */}}
 }
 // Private embedding seam only. It reuses the same independently approved
 // role observation and destroys the one-shot frame; no HTTP route added.
 function observeRole(account,origin,token,roleId,signal){
  let frame;
  try{
   if(!signal||signal.aborted||typeof origin!=='string')return null;
   const action='roleStatus',intent=null,permission=host.requestApproval(Object.freeze({action,origin,signal}));
   if(permission instanceof Promise){void permission.catch(()=>{});return null}
   if(!permission?.frame||typeof permission.frame!=='object'||(permission.intent??null)!==null||signal.aborted)return null;
   frame=Object.freeze({});frames.set(frame,{raw:permission.frame,action,intent,signal});
   const r=account.roleStatus(frame,token,roleId);
   return r?.status==='OBSERVED'&&runtimeOptions.resolveLocalOwnerHandoff(frame,action,intent)&&!signal.aborted?r:null;
  }catch{return null}finally{if(frame)frames.delete(frame)}
 }
 return Object.freeze({runtimeOptions,fetch,observeRole});
}
