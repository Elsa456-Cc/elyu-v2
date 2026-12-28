import {randomUUID,randomBytes,createHash,timingSafeEqual} from 'node:crypto';
import {createOwnerVerifier,verifyOwnerSecret,sameAccount,usableVerifier} from './product-owner-credential.js';
// Candidate local product owner account. Host handoff is separate from new account
// control. Neither this service nor its test approvals is a real host handoff producer.
const keys=['domainId','deploymentId','roleId'];
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const exact=(raw)=>raw&&typeof raw==='object'&&!Array.isArray(raw)&&Object.keys(raw).length===keys.length&&keys.every(k=>Object.hasOwn(raw,k)&&id(raw[k]))?Object.freeze(Object.fromEntries(keys.map(k=>[k,raw[k]]))):null;
const same=(a,b)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const result=(status,reason,observation=null)=>({domain:'PRODUCT_OWNER_ACCOUNT',status,reason,observation,
 currentUse:'HOLD',historyAccess:'HOLD',identityAuthority:status==='AUTHENTICATED'?'LOCAL_PRODUCT_ACCOUNT_CONTROL':'UNVERIFIED',
 taskAuthority:'UNVERIFIED',sourceAuthority:'UNVERIFIED',timeAuthority:'UNVERIFIED'});
const unknown=reason=>result('UNKNOWN',reason);
// Claim codes are fresh random values, not user passwords. This process-local
// proof supplements (never replaces) the trusted installation/recipient handoff.
const claimDigest=code=>createHash('sha256').update(code,'utf8').digest();
const isClaimCode=code=>typeof code==='string'&&/^[A-Za-z0-9_-]{24}$/.test(code);
function claimMatches(value,digest){
 if(typeof value!=='string'||!digest)return false;
 const code=value.trim();if(!isClaimCode(code))return false;
 return timingSafeEqual(claimDigest(code),digest);
}
const CLAIM_TERM_MS=15*60*1000; // Local candidate, monotonic elapsed time only.
const recoveryValue=()=>randomBytes(32).toString('base64url');
const recoveryValid=code=>typeof code==='string'&&/^[A-Za-z0-9_-]{43}$/.test(code);
const recoveryMatches=(code,digest)=>recoveryValid(code)&&digest instanceof Uint8Array&&digest.byteLength===32&&timingSafeEqual(claimDigest(code),digest);
export function createLocalProductOwnerAccount({resolveLocalOwnerHandoff,resolveLocalDeviceHandoff,getFlow,readAccount,readClaimStartState,readRecovery,rotateRecovery,readRecoveryConfirmation,confirmRecovery,revokeAccountSessions,isOpen=()=>true,enableClaimCodes=false,enableRecoveryCodes=false,sessionLedger,enableProductSessions=false,claimClock=()=>performance.now()}={}){
 if(typeof getFlow!=='function'||typeof readAccount!=='function'||typeof isOpen!=='function')throw Error('LOCAL_PRODUCT_OWNER_STORE_REQUIRED');
 let active=null,busy=false;
 const claimMode=enableClaimCodes===true;
 const recoveryMode=enableRecoveryCodes===true&&claimMode&&typeof readRecovery==='function'&&typeof rotateRecovery==='function';
 const sessionMode=enableProductSessions===true&&recoveryMode&&typeof sessionLedger?.issue==='function'&&typeof sessionLedger?.use==='function'&&typeof sessionLedger?.close==='function';
 const invalidateActive=()=>{if(active){active.claimExpired=true;active.claimDigest?.fill(0)}};
 const closeActive=()=>{invalidateActive();active=null};
 // The installer must explicitly request another code after expiry. Neither
 // wall-clock changes nor an in-flight password check may resurrect a proof.
 const claimNow=()=>{try{const t=claimClock();return Number.isFinite(t)&&t>=0?t:null}catch{return null}};
 const claimCurrent=(a,t=claimNow())=>{
  if(!claimMode)return true;
  if(!a||a.claimExpired||!a.claimDigest)return false;
  if(t===null||t<a.claimIssuedAt||t<a.claimLastSeen||t-a.claimIssuedAt>=CLAIM_TERM_MS){
   a.claimExpired=true;a.claimDigest.fill(0);return false;
  }
  a.claimLastSeen=t;return true;
 };
 const decisions=new WeakMap(),withdrawals=new WeakMap();
 const ready=()=>isOpen()&&typeof resolveLocalOwnerHandoff==='function';
 const handoff=(frame,action,intent)=>{
  if(!ready())return null;
  try{const value=resolveLocalOwnerHandoff(frame,action,intent);
   if(value instanceof Promise){void value.catch(()=>{});return null}
   return ready()?exact(value):null;
  }catch{return null}
 };
 // Device pairing is an independent host decision. It cannot be inferred
 // from the account/role handoff, site login, request body or session token.
 const deviceKeys=['domainId','deploymentId','deviceId'];
 const deviceScope=raw=>raw&&typeof raw==='object'&&!Array.isArray(raw)&&Object.keys(raw).length===deviceKeys.length&&deviceKeys.every(k=>Object.hasOwn(raw,k)&&id(raw[k]))?Object.freeze(Object.fromEntries(deviceKeys.map(k=>[k,raw[k]]))):null;
 const sameDevice=(a,b)=>!!a&&!!b&&deviceKeys.every(k=>a[k]===b[k]);
 const deviceHandoff=(frame,action)=>{
  if(!ready()||typeof resolveLocalDeviceHandoff!=='function')return null;
  try{const raw=resolveLocalDeviceHandoff(frame,action,null);if(raw instanceof Promise){void raw.catch(()=>{});return null}return ready()?deviceScope(raw):null}catch{return null}
 };
 function operateDevice(action,frame,token,deviceId,deviceToken){
  const unavailable=()=>unknown('LOCAL_DEVICE_LEASE_UNAVAILABLE');
  if(!ready()||!sessionMode||!id(deviceId)||typeof sessionLedger[action]!=='function')return unavailable();
  try{
   const scope=deviceHandoff(frame,action);if(!scope||scope.deviceId!==deviceId)return unavailable();
   const approved=current=>ready()&&current.domainId===scope.domainId&&current.deploymentId===scope.deploymentId&&sameDevice(scope,deviceHandoff(frame,action));
   const observed=action==='deviceStatus'?sessionLedger[action](token,deviceId,deviceToken,approved):sessionLedger[action](token,deviceId,approved);
   if(!observed)return unavailable();
   return {...result(action==='pairDevice'?'DEVICE_LEASE_ACTIVE':action==='unpairDevice'?'DEVICE_LEASE_CLOSED':'OBSERVED','LOCAL_DEVICE_LEASE_RECORD',observed.observation),
    device:observed.device,...(observed.deviceToken?{deviceToken:observed.deviceToken}:{})};
  }catch{return unavailable()}
 }
 const read=()=>{try{return readAccount()??null}catch{return null}};
 const present=a=>ready()&&active===a;
 const freshStore=()=>{
  if(!claimMode)return true;
  try{if(typeof readClaimStartState==='function'&&readClaimStartState()==='EMPTY')return true}catch{}
  invalidateActive();return false;
 };
 const saveStatus=account=>{
  try{
   if(typeof readRecoveryConfirmation!=='function'||!ready())return 'UNKNOWN';
   const saved=readRecoveryConfirmation();
   if(!saved||!account||!['domainId','ownerId','deploymentId'].every(k=>saved[k]===account[k]))return 'UNKNOWN';
   return saved.saved===1?'SAVED_CONFIRMED':saved.saved===0?'NOT_CONFIRMED':'UNKNOWN';
  }catch{return 'UNKNOWN'}
 };
 const verified=async secret=>{
  const account=read();
  if(!ready()||!usableVerifier(account)||![account.domainId,account.ownerId,account.deploymentId].every(id))return null;
  if(!await verifyOwnerSecret(secret,account))return null;
  return ready()&&sameAccount(account,read())?account:null;
 };
 function resolveOwnerDecision(frame,action,intent){
  const d=decisions.get(frame);if(!d||!ready()||d.action!==action)return null;
  if(action==='confirm')return present(d.active)&&claimCurrent(d.active)&&d.active.intent===intent&&
    same(d.active.proposal,handoff(d.handoffFrame,'confirmRegistration',intent))?d.binding:null;
  if(action==='createRole')return sameAccount(d.account,read())?d.binding:null;
  return null;
 }
 function resolveEnrollment(frame,intent){
  const d=decisions.get(frame);
  return d?.action==='confirm'&&resolveOwnerDecision(frame,'confirm',intent)?d.credential:null;
 }
 function resolveWithdrawal(frame,action,intent){
  const w=withdrawals.get(frame);
  return action==='withdraw'&&w&&present(w.active)&&w.active.intent===intent&&same(w.active.proposal,handoff(w.handoffFrame,'withdraw',intent))?w.active.proposal:null;
 }
 const api=Object.freeze({
  start(adminFrame){
   if(!ready()||busy)return unknown('LOCAL_SETUP_AUTHORITY_UNAVAILABLE');
   try{
    let out=getFlow()?.start(adminFrame);if(out?.status!=='PENDING_OWNER_CONFIRMATION')return out??unknown('LOCAL_SETUP_AUTHORITY_UNAVAILABLE');
    if(claimMode){
     let state;try{state=typeof readClaimStartState==='function'?readClaimStartState():null}catch{state=null}
     if(state!=='EMPTY'){
      // Keep the expired intent witness across an unreadable store so a
      // later authorized reissue still renews the proposal generation.
      invalidateActive();
      return result('WAIT_REVIEW',state==='EXISTING'?'EXISTING_OWNER_BINDING_REQUIRES_REVIEW':'LOCAL_OWNER_STORE_REQUIRES_REVIEW');
     }
    }
    let issued;
    const now=claimMode?claimNow():null;
    if(claimMode&&now===null){if(active)claimCurrent(active,null);return unknown('LOCAL_CLAIM_CLOCK_UNAVAILABLE')}
    if(claimMode&&active?.intent===out.intent&&!claimCurrent(active,now)){
     // Start may return an existing pending proposal. Expiry must also renew
     // its authority generation, not just replace a bearer proof.
     const old=out.intent;
     out=getFlow()?.renew(adminFrame,old);
     if(out?.status!=='PENDING_OWNER_CONFIRMATION'||!out.intent||out.intent===old){
      invalidateActive();return unknown('LOCAL_CLAIM_REISSUE_UNAVAILABLE');
     }
    }
    if(active?.intent!==out.intent||!claimCurrent(active,now)){
     closeActive();
     const next={intent:out.intent,proposal:out.proposal};
     if(claimMode){issued=randomBytes(18).toString('base64url');next.claimDigest=claimDigest(issued);next.claimIssuedAt=now;next.claimLastSeen=now}
     active=next;
    }
    // This exact proposal may be presented by the trusted local host; no public
    // route, session or permission is created. Raw code is returned once only.
    if(claimMode)return {...out,claimCodeIssued:true,...(issued===undefined?{}:{claimCode:issued}),
     prompt:'请由指定的产品所有者在15分钟内输入此次认领码，并设置并再次确认自己的口令。过期需由授权的本机安装方重新签发；未收到可取消后重新签发。'};
    return {...out,prompt:'确认此数据域、部署与默认角色；由指定的产品所有者设置并再次输入自己的口令。'};
   }catch{return unknown('LOCAL_SETUP_AUTHORITY_UNAVAILABLE')}
  },
  async confirmRegistration(handoffFrame,intent,secret,repeat,claimCode){
   const a=active;if(!a||!present(a)||a.intent!==intent||busy||!same(a.proposal,handoff(handoffFrame,'confirmRegistration',intent)))return unknown('EXACT_LOCAL_HANDOFF_UNAVAILABLE');
   if(claimMode&&(!claimCurrent(a)||!claimMatches(claimCode,a.claimDigest)))return unknown('LOCAL_CLAIM_CODE_UNAVAILABLE');
   if(!freshStore())return result('WAIT_REVIEW','LOCAL_OWNER_STORE_REQUIRES_REVIEW');
   if(read())return result('WAIT_REVIEW','PRODUCT_ACCOUNT_ALREADY_EXISTS');
   busy=true;let credential,decision,attempted=false,recoveryCode;
   try{
    credential=await createOwnerVerifier(secret);
    if(!credential||!await verifyOwnerSecret(repeat,credential))return unknown('OWNER_SECRET_CONFIRMATION_UNAVAILABLE');
    if(!present(a)||!claimCurrent(a)||!same(a.proposal,handoff(handoffFrame,'confirmRegistration',intent))||!freshStore()||read())return unknown('LOCAL_REGISTRATION_UNAVAILABLE');
    const binding={...a.proposal,ownerId:randomUUID()};
    if(recoveryMode){recoveryCode=recoveryValue();credential.recoveryDigest=claimDigest(recoveryCode)}
    decision=Object.freeze({});decisions.set(decision,{action:'confirm',active:a,handoffFrame,binding,credential});
    attempted=true;
    const out=getFlow()?.confirm(decision,intent)??unknown('LOCAL_REGISTRATION_UNAVAILABLE');
    return recoveryMode&&out.status==='RECORDED'?{...out,recoveryCode,recoverySaveStatus:'NOT_CONFIRMED'}:out;
   }catch{return unknown('LOCAL_REGISTRATION_UNAVAILABLE')}
   finally{
    if(decision)decisions.delete(decision);
    if(credential){credential.salt.fill(0);credential.verifier.fill(0);credential.recoveryDigest?.fill(0)}
    if(attempted&&active===a)closeActive();
    busy=false;
   }
  },
  cancel(adminFrame,intent){
   const a=active;if(!a||!present(a)||a.intent!==intent)return unknown('NO_PENDING_INITIALIZATION');
   try{const out=getFlow()?.cancel(adminFrame,intent);if(out?.status==='CANCELLED'&&active===a)closeActive();return out??unknown('NO_PENDING_INITIALIZATION')}
   catch{return unknown('NO_PENDING_INITIALIZATION')}
  },
  withdraw(handoffFrame,intent){
   const a=active;if(!a||!present(a)||a.intent!==intent||!same(a.proposal,handoff(handoffFrame,'withdraw',intent)))return unknown('LOCAL_WITHDRAWAL_UNAVAILABLE');
   const decision=Object.freeze({});withdrawals.set(decision,{active:a,handoffFrame});
   try{const out=getFlow()?.cancel(decision,intent);if(out?.status==='CANCELLED'&&active===a)closeActive();return out??unknown('LOCAL_WITHDRAWAL_UNAVAILABLE')}
   catch{return unknown('LOCAL_WITHDRAWAL_UNAVAILABLE')}
   finally{withdrawals.delete(decision)}
  },
  async authenticate(secret){
   if(!ready()||busy)return unknown('PRODUCT_ACCOUNT_AUTHENTICATION_UNAVAILABLE');
   busy=true;
   try{const account=await verified(secret);return account?result('AUTHENTICATED','LOCAL_PRODUCT_ACCOUNT_VERIFIED',{domainId:account.domainId,ownerId:account.ownerId,deploymentId:account.deploymentId}):unknown('PRODUCT_ACCOUNT_AUTHENTICATION_UNAVAILABLE')}
   catch{return unknown('PRODUCT_ACCOUNT_AUTHENTICATION_UNAVAILABLE')}
   finally{busy=false}
  },
  // The private account-only lease cannot authorize any role, device or
  // conversation. Issuance is based on the actual existing password verifier.
  async signIn(frame,secret){
   const unavailable=()=>unknown('LOCAL_PRODUCT_SESSION_UNAVAILABLE');
   if(!ready()||busy||!sessionMode)return unavailable();
   busy=true;
   try{
    const initial=handoff(frame,'signIn',null);
    if(!initial)return unavailable();
    const a=await verified(secret);
    if(!a||!id(a.roleId)||!same(a,initial))return unavailable();
    const approved=current=>ready()&&same(current,handoff(frame,'signIn',null));
    if(!approved(a))return unavailable();
    const issued=sessionLedger.issue(a,approved);
    return issued?{...result('SESSION_ACTIVE','LOCAL_PRODUCT_SESSION_ISSUED',issued.observation),sessionToken:issued.sessionToken,recoverySaveStatus:saveStatus(issued.observation)}:unavailable();
   }catch{return unavailable()}
   finally{busy=false}
  },
  sessionStatus(frame,token){
   if(!ready()||!sessionMode)return unknown('LOCAL_PRODUCT_SESSION_UNAVAILABLE');
   try{const active=sessionLedger.use(token,current=>ready()&&same(current,handoff(frame,'sessionStatus',null)));
    return active?{...result('SESSION_ACTIVE','LOCAL_PRODUCT_SESSION_CURRENT',active.observation),recoverySaveStatus:saveStatus(active.observation)}:unknown('LOCAL_PRODUCT_SESSION_UNAVAILABLE');
   }catch{return unknown('LOCAL_PRODUCT_SESSION_UNAVAILABLE')}
  },
  // Membership observation is deliberately narrower than authorization.
  // The owner session and independently approved target must agree; no device,
  // role grant, window, memory, or content is issued by this operation.
  roleStatus(frame,token,roleId){
   const unavailable=()=>unknown('LOCAL_PRODUCT_ROLE_OBSERVATION_UNAVAILABLE');
   if(!ready()||!sessionMode||!id(roleId)||typeof sessionLedger.observeRole!=='function')return unavailable();
   try{
    const initial=handoff(frame,'roleStatus',null);
    if(!initial||initial.roleId!==roleId)return unavailable();
    const approved=current=>ready()&&current.domainId===initial.domainId&&current.deploymentId===initial.deploymentId&&same(initial,handoff(frame,'roleStatus',null));
    const observed=sessionLedger.observeRole(token,roleId,approved);
    return observed?{...result('OBSERVED','LOCAL_PRODUCT_ROLE_RECORD_OBSERVED',observed.observation),role:observed.role}:unavailable();
   }catch{return unavailable()}
  },
  pairDevice(frame,token,deviceId){return operateDevice('pairDevice',frame,token,deviceId)},
  deviceStatus(frame,token,deviceId,deviceToken){return operateDevice('deviceStatus',frame,token,deviceId,deviceToken)},
  unpairDevice(frame,token,deviceId){return operateDevice('unpairDevice',frame,token,deviceId)},
  logout(frame,token){
   if(!ready()||!sessionMode)return unknown('LOCAL_PRODUCT_SESSION_UNAVAILABLE');
   try{const closed=sessionLedger.close(token,current=>ready()&&same(current,handoff(frame,'logout',null)));
    return closed?result('SESSION_CLOSED','LOCAL_PRODUCT_SESSION_CLOSED'):unknown('LOCAL_PRODUCT_SESSION_UNAVAILABLE');
   }catch{return unknown('LOCAL_PRODUCT_SESSION_UNAVAILABLE')}
  },
  // A lost sign-in response may leave an inaccessible lease. This explicit
  // owner action invalidates all local account sessions without changing the
  // password or recovery proof. It is not a device-unpairing operation.
  async logoutAll(frame,secret){
   const unavailable=()=>unknown('LOCAL_PRODUCT_SESSION_UNAVAILABLE');
   if(!ready()||busy||!recoveryMode||typeof revokeAccountSessions!=='function')return unavailable();
   busy=true;
   try{
    const initial=handoff(frame,'logoutAll',null);
    if(!initial)return unavailable();
    const account=await verified(secret);
    if(!account||!same(account,initial))return unavailable();
    const previous=readRecovery();
    if(!sameAccount(account,previous)||!same(account,previous)||!(previous.digest instanceof Uint8Array)||previous.digest.byteLength!==32)return unavailable();
    const approved=()=>ready()&&same(previous,handoff(frame,'logoutAll',null));
    if(!approved()||!revokeAccountSessions(previous,approved))return unavailable();
    return result('SESSION_CLOSED','LOCAL_PRODUCT_SESSIONS_CLOSED',{domainId:previous.domainId,ownerId:previous.ownerId,deploymentId:previous.deploymentId});
   }catch{return unavailable()}
   finally{busy=false}
  },
  // No public route. Only a verified local handoff and an unused
  // random code can prepare a credential change; the store rechecks before commit.
  async recoverAccount(frame,code,secret,repeat){
   const unavailable=()=>unknown('LOCAL_PRODUCT_RECOVERY_UNAVAILABLE');
   if(!ready()||busy||!recoveryMode||!recoveryValid(code))return unavailable();
   busy=true;let credential,replacementDigest;
   try{
    const previous=readRecovery();
    if(!usableVerifier(previous)||![previous.domainId,previous.ownerId,previous.deploymentId,previous.roleId].every(id)||!recoveryMatches(code,previous.digest))return unavailable();
    const scope={domainId:previous.domainId,deploymentId:previous.deploymentId,roleId:previous.roleId};
    const approved=()=>ready()&&same(scope,handoff(frame,'recoverAccount',null));
    if(!approved())return unavailable();
    credential=await createOwnerVerifier(secret);
    if(!credential||!await verifyOwnerSecret(repeat,credential)||!approved())return unavailable();
    const nextCode=recoveryValue();replacementDigest=claimDigest(nextCode);
    if(!rotateRecovery(previous,credential,replacementDigest,approved))return unavailable();
    return {...result('RECORDED','LOCAL_PRODUCT_CREDENTIALS_RECOVERED',{domainId:previous.domainId,ownerId:previous.ownerId,deploymentId:previous.deploymentId}),recoveryCode:nextCode,recoverySaveStatus:'NOT_CONFIRMED'};
   }catch{return unavailable()}
   finally{if(credential){credential.salt.fill(0);credential.verifier.fill(0)}replacementDigest?.fill(0);busy=false}
  },
  // If a registration/recovery response was interrupted, the user may have
  // the current password but not the returned code. Require a distinct fresh
  // host-authorized replacement and password proof; never reveal old codes.
  // Reuse the recovery transaction to invalidate previous codes and sessions.
  async replaceRecoveryCode(frame,secret){
   const unavailable=()=>unknown('LOCAL_PRODUCT_RECOVERY_UNAVAILABLE');
   if(!ready()||busy||!recoveryMode)return unavailable();
   busy=true;let replacementDigest;
   try{
    const initial=handoff(frame,'replaceRecoveryCode',null);
    if(!initial)return unavailable();
    const account=await verified(secret);
    if(!account||!same(account,initial))return unavailable();
    const previous=readRecovery();
    if(!sameAccount(account,previous)||!same(account,previous)||!(previous.digest instanceof Uint8Array)||previous.digest.byteLength!==32)return unavailable();
    const approved=()=>ready()&&same(previous,handoff(frame,'replaceRecoveryCode',null));
    if(!approved())return unavailable();
    const code=recoveryValue();replacementDigest=claimDigest(code);
    if(!rotateRecovery(previous,previous,replacementDigest,approved))return unavailable();
    return {...result('RECORDED','LOCAL_PRODUCT_RECOVERY_CODE_REPLACED',{domainId:previous.domainId,ownerId:previous.ownerId,deploymentId:previous.deploymentId}),recoveryCode:code,recoverySaveStatus:'NOT_CONFIRMED'};
   }catch{return unavailable()}
   finally{replacementDigest?.fill(0);busy=false}
  },
  // An explicit owner acknowledgment is bound to the currently valid
  // recovery proof. It never reveals or stores the raw code and does not
  // authorize extra operations or claim the user's external storage is safe.
  async confirmRecoverySaved(frame,secret,code){
   const unavailable=()=>unknown('LOCAL_PRODUCT_RECOVERY_CONFIRMATION_UNAVAILABLE');
   if(!ready()||busy||!recoveryMode||typeof confirmRecovery!=='function'||!recoveryValid(code))return unavailable();
   busy=true;
   try{
    const initial=handoff(frame,'confirmRecoverySaved',null);
    if(!initial)return unavailable();
    const account=await verified(secret);
    if(!account||!same(account,initial))return unavailable();
    const previous=readRecovery();
    if(!sameAccount(account,previous)||!same(account,previous)||!recoveryMatches(code,previous.digest))return unavailable();
    const approved=()=>ready()&&same(previous,handoff(frame,'confirmRecoverySaved',null));
    if(!approved()||!confirmRecovery(previous,approved))return unavailable();
    return {...result('RECORDED','LOCAL_PRODUCT_RECOVERY_SAVED_CONFIRMED',{domainId:previous.domainId,ownerId:previous.ownerId,deploymentId:previous.deploymentId}),recoverySaveStatus:'SAVED_CONFIRMED'};
   }catch{return unavailable()}
   finally{busy=false}
  },
  // A deliberate password change requires the current password and a new
  // confirmed password. Preserve the independently held recovery proof;
  // revoke all previous local account sessions in the existing transaction.
  async changePassword(frame,currentSecret,nextSecret,repeat){
   const unavailable=()=>unknown('LOCAL_PRODUCT_PASSWORD_CHANGE_UNAVAILABLE');
   if(!ready()||busy||!recoveryMode)return unavailable();
   busy=true;let credential;
   try{
    const initial=handoff(frame,'changePassword',null);
    if(!initial)return unavailable();
    const account=await verified(currentSecret);
    if(!account||!same(account,initial))return unavailable();
    const previous=readRecovery();
    if(!sameAccount(account,previous)||!same(account,previous)||!(previous.digest instanceof Uint8Array)||previous.digest.byteLength!==32)return unavailable();
    const approved=()=>ready()&&same(previous,handoff(frame,'changePassword',null));
    if(!approved())return unavailable();
    credential=await createOwnerVerifier(nextSecret);
    if(!credential||!await verifyOwnerSecret(repeat,credential)||!approved())return unavailable();
    if(!rotateRecovery(previous,credential,previous.digest,approved))return unavailable();
    return result('RECORDED','LOCAL_PRODUCT_PASSWORD_CHANGED',{domainId:previous.domainId,ownerId:previous.ownerId,deploymentId:previous.deploymentId});
   }catch{return unavailable()}
   finally{if(credential){credential.salt.fill(0);credential.verifier.fill(0)}busy=false}
  },

  async createRole(roleId,secret){
   if(!ready()||busy||!id(roleId))return unknown('PRODUCT_OWNER_ROLE_APPROVAL_UNAVAILABLE');
   busy=true;let decision;
   try{
    const account=await verified(secret);if(!account)return unknown('PRODUCT_OWNER_ROLE_APPROVAL_UNAVAILABLE');
    const binding={domainId:account.domainId,ownerId:account.ownerId,deploymentId:account.deploymentId,roleId};
    decision=Object.freeze({});decisions.set(decision,{action:'createRole',account,binding});
    return getFlow()?.createRole(decision)??unknown('PRODUCT_OWNER_ROLE_APPROVAL_UNAVAILABLE');
   }catch{return unknown('PRODUCT_OWNER_ROLE_APPROVAL_UNAVAILABLE')}
   finally{if(decision)decisions.delete(decision);busy=false}
  }
 });
 return Object.freeze({api,resolveOwnerDecision,resolveEnrollment,resolveWithdrawal});
}
