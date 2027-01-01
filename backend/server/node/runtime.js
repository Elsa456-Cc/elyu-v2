import {ToolPermissions,ownerKeys} from '../../src/tool-permissions.js';
import {acquireInstanceLock} from './instance-lock.js';
import fs from 'node:fs';import path from 'node:path';import {generateKeyPairSync,timingSafeEqual,createHmac,randomBytes} from 'node:crypto';
import {sameAccount,usableVerifier} from './product-owner-credential.js';
import {SqliteStorage} from './sqlite.js';
import {DatabaseSync} from 'node:sqlite';
import {createSourceObservationStore} from './source-observation-store.js';
import {createHostScopeProvenance} from './host-scope-provenance.js';
import {createOwnerDomainRecords,inspectOwnerDomainStartState} from './owner-domain-records.js';
import {createLocalOwnerInitialization} from './local-owner-initialization.js';
import {createLocalProductOwnerAccount} from './local-product-owner-account.js';
import {createLocalProductSessionLedger,revokeLocalProductSessionsForRecovery} from './local-product-session.js';
import {deploymentSessionRecords} from './chat-session-adapter.js';
import {createOwnerChatScopeHost} from './owner-chat-scope-host.js';
import {createOwnerDeviceCredentialHost} from './owner-device-credentials.js';
import {createLocalTaskObservation} from './local-task-observation.js';
import {createLocalTimeObservation} from './local-time-observation.js';
import {ChatRequestLimiter,VoiceRequestLimiter} from '../../src/limiter-core.js';
import {CheckinCoordinatorCore} from '../../src/checkin-coordinator.js';
import {HabitPushCore} from '../../src/habit-push.js';
import {ProactiveCore} from '../../src/proactive.js';
import handler from '../../src/handler.js';
import {createBackgroundScheduler} from './background-scheduler.js';
import {OBSERVE_PROVIDER_DISPATCH,PROVEN_NO_PROVIDER_DISPATCH} from '../../src/budget-fetch.js';
function localVapid(dataDir,config){const file=path.join(dataDir,'vapid.json');let keys;try{keys=JSON.parse(fs.readFileSync(file,'utf8'))}catch{}
 if(!keys?.publicKey||!keys?.privateKey){const {privateKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});const j=privateKey.export({format:'jwk'});keys={publicKey:Buffer.concat([Buffer.from([4]),Buffer.from(j.x,'base64url'),Buffer.from(j.y,'base64url')]).toString('base64url'),privateKey:j.d};fs.writeFileSync(file,JSON.stringify(keys),{mode:0o600})}
 const url=String(config.ELYU_PUBLIC_URL||'');return {VAPID_PUBLIC_KEY:keys.publicKey,VAPID_PRIVATE_KEY:keys.privateKey,VAPID_SUBJECT:config.VAPID_SUBJECT||(/^https:\/\//.test(url)?url:'')}}
export function createRuntime(config,{dataDir,logger,chatScopeAuthority,resolveOwnerSetupApproval,resolveLocalAdministrator,resolveLocalOwnerDecision,resolveLocalOwnerHandoff,resolveLocalDeviceHandoff,enableLocalOwnerClaimCodes=false,enableLocalOwnerRecoveryCodes=false,enableLocalProductSessions=false,productSessionClock=Date.now,productClaimClock=()=>performance.now(),localOwnerChatScope:scopeHostOptions,localOwnerDeviceCredentials:deviceCredentialOptions,taskObservationState,resolveTaskObservationScope}={}){
 // Only an explicit, in-process local owner host can compose a chat scope.
 // Default startup, deployment mode and request/config fields cannot activate it.
 if(scopeHostOptions!==undefined&&(config.ELYU_DEPLOYMENT_MODE==='true'||typeof resolveLocalAdministrator!=='function'||typeof resolveLocalOwnerHandoff!=='function'||typeof resolveLocalDeviceHandoff!=='function'||enableLocalOwnerClaimCodes!==true||enableLocalOwnerRecoveryCodes!==true||enableLocalProductSessions!==true||!['isOpen','resolveScopeApproval','hasCurrentScope','onAuthorityChange'].every(k=>typeof scopeHostOptions?.[k]==='function')))throw Error('LOCAL_OWNER_CHAT_SCOPE_HOST_REQUIRED');
 if(deviceCredentialOptions!==undefined&&(config.ELYU_DEPLOYMENT_MODE==='true'||typeof resolveLocalAdministrator!=='function'||typeof resolveLocalOwnerHandoff!=='function'||typeof resolveLocalDeviceHandoff!=='function'||enableLocalOwnerClaimCodes!==true||enableLocalOwnerRecoveryCodes!==true||enableLocalProductSessions!==true||!['isOpen','resolveDeviceApproval'].every(k=>typeof deviceCredentialOptions?.[k]==='function')))throw Error('LOCAL_OWNER_DEVICE_CREDENTIAL_HOST_REQUIRED');
 fs.mkdirSync(dataDir,{recursive:true,mode:0o700});const releaseLock=acquireInstanceLock(dataDir);const stores=[];let localCognition,closed=false;
 const cleanup=()=>{let failure;try{localCognition?.close?.()}catch(e){failure=e}for(const store of stores){try{store.close()}catch(e){failure??=e}}try{releaseLock()}catch(e){failure??=e}if(failure)throw failure};
 try{const env={...config,PRIVATE_TEST:config.PRIVATE_TEST??'true'};delete env.TOOL_OWNER_KEYS;
 /* 推送密钥：没填 VAPID_* 时自动生成一次存进数据目录（只有本机可读），主动消息和打卡提醒开箱就能推送；填了就用填的。 */
 if(!env.VAPID_PUBLIC_KEY&&!env.VAPID_PRIVATE_KEY&&config.AUTO_VAPID!=='false')Object.assign(env,localVapid(dataDir,config));
 if(config.LOCAL_COGNITION_ENABLED!=='false'){let loading;const hooks={onEvent:e=>{if(e.type==='content-blocked')console.log(`Elyu 认知模块拦下了一条回复（${e.task}/${e.stage}）`)}};
  // 首次用到时加载内置官方模块；数据目录内的脚本不会执行。
  const getCognition=()=>loading??=import('../cognition/loader.mjs')
   .catch(()=>{throw Error('LOCAL_COGNITION_CORE_UNAVAILABLE')})
   .then(({loadCognitionModule})=>loadCognitionModule({dataDir,setting:config.ELYU_COGNITION_MODULE,hooks})).then(r=>{if(closed){try{r.instance.close?.()}catch{}throw Error('RUNTIME_CLOSED')}localCognition=r.instance;return r.instance},e=>{loading=undefined;throw e});
  env.LOCAL_COGNITION={run:async args=>(await getCognition()).run(args),policyBytes:async()=>(await getCognition()).policyBytes()}};
 const storage=name=>{const s=new SqliteStorage(path.join(dataDir,name+'.sqlite'));stores.push(s);return s};
 // Lazy, internal observation metadata; no default database or source record on startup.
 let observationStorage;
 const observationPath=path.join(dataDir,'source-observations.sqlite');
 const sourceObservations=createSourceObservationStore({openStore(write){
  if(closed)return null;
  if(!observationStorage&&write)observationStorage=storage('source-observations');
  return observationStorage??null;
 },withReadStore(read){
  if(closed)return null;
  if(observationStorage)return read(observationStorage.sql);
  if(!fs.existsSync(observationPath))return null;
  // Cold observation lookup needs no schema initialization or writable store.
  const db=new DatabaseSync(observationPath,{readOnly:true});
  try{
   if(db.prepare('PRAGMA user_version').get().user_version>1)throw Error('Unsupported database schema');
   return read({exec:(query,...args)=>({toArray:()=>db.prepare(query).all(...args)})});
  }finally{db.close()}
 }});
 // Only internal local observation; no trusted time or source eligibility is issued.
 const localTimeObservations=createLocalTimeObservation({sourceObservations,isOpen:()=>!closed});
 // Internal owner setup composition. Main supplies no verified approval producer.
 let ownerDomainStorage;
 const ownerDomainPath=path.join(dataDir,'owner-domain.sqlite');
 // Internal local setup choreography. Normal main has no actual setup producers.
 const readOwnerStore=read=>{
  if(closed)return null;
  if(ownerDomainStorage)return read(ownerDomainStorage.sql);
  if(!fs.existsSync(ownerDomainPath))return null;
  const db=new DatabaseSync(ownerDomainPath,{readOnly:true});
  try{
   if(db.prepare('PRAGMA user_version').get().user_version>1)throw Error('Unsupported database schema');
   return read({exec:(query,...args)=>({toArray:()=>db.prepare(query).all(...args)})});
  }finally{db.close()}
 };
 // Match an already-current host scope to its existing local role row.
 // A cold lookup never opens a writable registry or creates a database.
 const hasRecordedChatRole=scope=>readOwnerStore(sql=>!!sql.exec(`SELECT 1 AS matched FROM owner_domain_v1 d
   JOIN owner_roles_v1 def ON def.role_id=d.default_role_id AND def.domain_id=d.domain_id
   JOIN owner_roles_v1 r ON r.domain_id=d.domain_id
   WHERE d.slot=1 AND d.owner_id=? AND d.deployment_id=? AND r.role_id=?`,
   scope.owner,scope.deployment,scope.role).toArray()[0]?.matched)===true;
 // Ordinary runtime supplies no chat authority. Record consistency never
 // creates or renews a scope and remains explicitly held even on a match.
 const hostScopeProvenance=createHostScopeProvenance({authority:chatScopeAuthority,hasRecordedRole:hasRecordedChatRole,isOpen:()=>!closed});
 // A claim is a fresh-install flow. A nonempty or unreadable historical owner
 // store is not a new install; report review before asking for any code or secret.
 const readClaimStartState=()=>{
  if(closed)return 'UNKNOWN';
  try{
   if(!ownerDomainStorage&&!fs.existsSync(ownerDomainPath))return 'EMPTY';
   return readOwnerStore(inspectOwnerDomainStartState)??'UNKNOWN';
  }catch{return 'UNKNOWN'}
 };
 // Recovery is a private local product-account operation. It cannot create an
 // owner, change a role, issue a session or retrofit credentials for old rows.
 const recoveryRow=sql=>sql.exec(`SELECT d.domain_id AS domainId,d.owner_id AS ownerId,d.deployment_id AS deploymentId,
  d.default_role_id AS roleId,a.verifier_version AS version,a.salt,a.verifier,c.digest FROM owner_domain_v1 d
  JOIN owner_roles_v1 r ON r.domain_id=d.domain_id AND r.role_id=d.default_role_id
  JOIN product_owner_account_v1 a ON a.domain_id=d.domain_id
  JOIN product_owner_recovery_v1 c ON c.domain_id=d.domain_id WHERE d.slot=1`).toArray()[0];
 const openExistingOwnerStore=()=>{
  if(closed)return null;
  if(!ownerDomainStorage){
   if(!fs.existsSync(ownerDomainPath))return null;
   ownerDomainStorage=storage('owner-domain');
  }
  return ownerDomainStorage;
 };
 const productSessionLedger=createLocalProductSessionLedger({openExistingStore:openExistingOwnerStore,readCurrent:recoveryRow,isOpen:()=>!closed,now:productSessionClock,enableDeviceCredentials:deviceCredentialOptions!==undefined});
 // A private synchronous, payload-free invalidation signal for explicitly
 // composed owner consumers. It confers no permissions; listeners recheck their
 // own current authority. No request handler receives registration capability.
 const authorityListeners=new Map();
 const localOwnerAuthorityEvents=deviceCredentialOptions===undefined?null:Object.freeze({
  subscribe(listener){
   if(closed||typeof listener!=='function'||authorityListeners.size>=32||authorityListeners.has(listener))throw Error('LOCAL_OWNER_AUTHORITY_SUBSCRIPTION_UNAVAILABLE');
   const subscription={};authorityListeners.set(listener,subscription);
   return ()=>authorityListeners.get(listener)===subscription&&authorityListeners.delete(listener);
  }
 });
 let dispatching=false;
 const notifyOwnerConsumers=()=>{
  if(dispatching)return;
  dispatching=true;
  try{for(const [listener,subscription] of [...authorityListeners])if(authorityListeners.get(listener)===subscription){
   try{const result=listener();if(result instanceof Promise)void result.catch(()=>{})}catch{}
  }}finally{dispatching=false}
 };
 const localOwnerChatScope=scopeHostOptions===undefined?null:createOwnerChatScopeHost({
  sessionLedger:productSessionLedger,withReadStore:readOwnerStore,readCurrentOwner:recoveryRow,
  resolveScopeApproval:scopeHostOptions?.resolveScopeApproval,hasCurrentScope:scopeHostOptions?.hasCurrentScope,
  onAuthorityChange:()=>{try{return scopeHostOptions.onAuthorityChange()}finally{notifyOwnerConsumers()}},now:productSessionClock,enableDeviceCredentials:deviceCredentialOptions!==undefined,
  isOpen:()=>!closed&&scopeHostOptions.isOpen()===true
 });
 // Notifications run only after the existing approved ledger transaction
 // returns. Every receipt independently checks the live scope even if a
 // listener fails; the ordinary owner operation result is unchanged.
 const notifyScopeChange=()=>{if(localOwnerChatScope)return localOwnerChatScope.authorityChanged();notifyOwnerConsumers()};
 const localOwnerDeviceCredentials=deviceCredentialOptions===undefined?null:createOwnerDeviceCredentialHost({sessionLedger:productSessionLedger,
  resolveDeviceApproval:deviceCredentialOptions.resolveDeviceApproval,isOpen:()=>!closed&&deviceCredentialOptions.isOpen()===true,now:productClaimClock,onAuthorityChange:notifyScopeChange});
 const accountSessionLedger=(localOwnerChatScope||localOwnerAuthorityEvents)?Object.freeze({...productSessionLedger,
  pairDevice(...args){const r=productSessionLedger.pairDevice(...args);if(r)notifyScopeChange();return r},
  unpairDevice(...args){const r=productSessionLedger.unpairDevice(...args);if(r)notifyScopeChange();return r},
  close(...args){const r=productSessionLedger.close(...args);if(r)notifyScopeChange();return r},
  deviceStatus(...args){const r=productSessionLedger.deviceStatus(...args);if(r?.device?.state==='NOT_CURRENT'&&!dispatching&&localOwnerChatScope){try{const result=scopeHostOptions.onAuthorityChange();if(result instanceof Promise)void result.catch(()=>{})}catch{}}return r}
 }):productSessionLedger;

 const matchingRecovery=(a,b)=>sameAccount(a,b)&&a.roleId===b.roleId&&a.digest instanceof Uint8Array&&b.digest instanceof Uint8Array&&a.digest.byteLength===32&&b.digest.byteLength===32&&timingSafeEqual(a.digest,b.digest);
 // Saved confirmation describes an explicit owner acknowledgment only, not
 // proof of external storage. Older rows with no evidence remain unconfirmed.
 const hasSaveColumn=sql=>sql.exec('PRAGMA table_info(product_owner_recovery_v1)').toArray().some(row=>row.name==='saved_confirmation');
 const readRecoveryConfirmation=()=>readOwnerStore(sql=>{
  const row=recoveryRow(sql);if(!row)return null;
  const value=hasSaveColumn(sql)?sql.exec('SELECT saved_confirmation AS saved FROM product_owner_recovery_v1 WHERE domain_id=?',row.domainId).toArray()[0]?.saved:0;
  return value===0||value===1?{...row,saved:value}:null;
 });
 const confirmRecovery=(expected,approved)=>{
  if(closed||typeof approved!=='function'||!approved())return false;
  const store=openExistingOwnerStore();if(!store)return false;
  return store.transactionSync(()=>{
   if(closed||!matchingRecovery(expected,recoveryRow(store.sql))||!approved())return false;
   if(!hasSaveColumn(store.sql))store.sql.exec('ALTER TABLE product_owner_recovery_v1 ADD COLUMN saved_confirmation INTEGER NOT NULL DEFAULT 0 CHECK(saved_confirmation IN (0,1))');
   store.sql.exec('UPDATE product_owner_recovery_v1 SET saved_confirmation=1 WHERE domain_id=?',expected.domainId);
   const saved=store.sql.exec('SELECT saved_confirmation AS value FROM product_owner_recovery_v1 WHERE domain_id=?',expected.domainId).toArray()[0]?.value;
   if(saved!==1||!matchingRecovery(expected,recoveryRow(store.sql))||closed||!approved())throw Error('LOCAL_RECOVERY_CONFIRMATION_UNAVAILABLE');
   return true;
  });
 };
 const revokeAccountSessions=(expected,approved)=>{
  if(closed||typeof approved!=='function'||!approved())return false;
  const s=openExistingOwnerStore();if(!s)return false;
  const revoked=s.transactionSync(()=>{
   if(closed||!matchingRecovery(expected,recoveryRow(s.sql))||!approved())return false;
   revokeLocalProductSessionsForRecovery(s.sql,expected.domainId);
   if(closed||!matchingRecovery(expected,recoveryRow(s.sql))||!approved())throw Error('LOCAL_PRODUCT_SESSION_REVOCATION_UNAVAILABLE');
   return true;
  });
  if(revoked)notifyScopeChange();
  return revoked;
 };
 const rotateRecovery=(expected,credential,digest,approved)=>{

  if(closed||!usableVerifier(credential)||!(digest instanceof Uint8Array)||digest.byteLength!==32||!approved())return false;
  if(!ownerDomainStorage){
   if(!fs.existsSync(ownerDomainPath))return false;
   // Do not initialize absent records: this branch only reopens existing storage.
   ownerDomainStorage=storage('owner-domain');
  }
  const store=ownerDomainStorage;
  const rotated=store.transactionSync(()=>{
   if(closed||!matchingRecovery(expected,recoveryRow(store.sql))||!approved())return false;
   store.sql.exec('UPDATE product_owner_account_v1 SET verifier_version=?,salt=?,verifier=? WHERE domain_id=?',credential.version,credential.salt,credential.verifier,expected.domainId);
   store.sql.exec('UPDATE product_owner_recovery_v1 SET digest=? WHERE domain_id=?',digest,expected.domainId);
   if(!timingSafeEqual(expected.digest,digest)&&hasSaveColumn(store.sql)){
    store.sql.exec('UPDATE product_owner_recovery_v1 SET saved_confirmation=0 WHERE domain_id=?',expected.domainId);
    if(store.sql.exec('SELECT saved_confirmation AS value FROM product_owner_recovery_v1 WHERE domain_id=?',expected.domainId).toArray()[0]?.value!==0)throw Error('LOCAL_RECOVERY_CONFIRMATION_RESET_UNAVAILABLE');
   }
   revokeLocalProductSessionsForRecovery(store.sql,expected.domainId);
   if(!deploymentSessionRecords(store.sql).revokeOwner(expected.ownerId,expected.deploymentId))throw Error('LOCAL_DEVICE_LEASE_REVOCATION_UNAVAILABLE');
   const written=recoveryRow(store.sql);
   if(!matchingRecovery({...expected,...credential,digest},written)||closed||!approved())throw Error('LOCAL_RECOVERY_COMMIT_UNAVAILABLE');
   return true;
  });
  if(rotated)notifyScopeChange();
  return rotated;
 };
 const productMode=resolveLocalOwnerHandoff!==undefined;
 const localProduct=createLocalProductOwnerAccount({resolveLocalOwnerHandoff,resolveLocalDeviceHandoff,isOpen:()=>!closed,
  claimClock:productClaimClock,enableClaimCodes:enableLocalOwnerClaimCodes===true,enableRecoveryCodes:enableLocalOwnerRecoveryCodes===true,readClaimStartState,
  readRecovery:()=>readOwnerStore(recoveryRow),rotateRecovery,readRecoveryConfirmation,confirmRecovery,revokeAccountSessions,
  enableProductSessions:enableLocalProductSessions===true,sessionLedger:accountSessionLedger,
  getFlow:()=>localOwnerFlow.api,readAccount:()=>readOwnerStore(sql=>sql.exec(`SELECT d.domain_id AS domainId,d.owner_id AS ownerId,d.deployment_id AS deploymentId,
   d.default_role_id AS roleId,a.verifier_version AS version,a.salt,a.verifier FROM owner_domain_v1 d
   JOIN owner_roles_v1 r ON r.domain_id=d.domain_id AND r.role_id=d.default_role_id
   JOIN product_owner_account_v1 a ON a.domain_id=d.domain_id WHERE d.slot=1`).toArray()[0])
 });
 // Only trusted HTTP adapters pass the actual transport source here. The
 // owner's offline CLI continues using the independent, private OS boundary;
 // no request data can clear the deployment-wide attempt ledger.
 const localProductOwnerAccount=Object.freeze({...localProduct.api,
  checkAuthAttempt(source){if(closed)throw Error('AUTH_ATTEMPTS_UNAVAILABLE');return chat.authAttempts().check('owner',authSource(source),'none')},
  beginAuthAttempt(source){if(closed)throw Error('AUTH_ATTEMPTS_UNAVAILABLE');return chat.authAttempts().begin('owner',authSource(source))}
 });
 const localOwnerFlow=createLocalOwnerInitialization({resolveLocalAdministrator,
  resolveLocalOwnerDecision:productMode?localProduct.resolveOwnerDecision:resolveLocalOwnerDecision,
  resolveOwnerEnrollment:productMode?localProduct.resolveEnrollment:undefined,
  resolveLocalRecipientWithdrawal:productMode?localProduct.resolveWithdrawal:undefined,
  getRecords:()=>ownerDomainRecords,isOpen:()=>!closed});
 const localOwnerInitialization=localOwnerFlow.api;
 // Previous isolated internal compositions remain available only when not selecting
 // the product account flow; selected flow supplies its own private commit frames.
 const usesLocalSetup=productMode||resolveLocalAdministrator!==undefined||resolveLocalOwnerDecision!==undefined;
 const ownerDomainRecords=createOwnerDomainRecords({resolveApproval:usesLocalSetup?localOwnerFlow.resolveRecordApproval:resolveOwnerSetupApproval,
  resolveAccountEnrollment:productMode?localOwnerFlow.resolveRecordEnrollment:undefined,isOpen:()=>!closed,
  openStore(write){if(closed)return null;
   if(!ownerDomainStorage&&write)ownerDomainStorage=storage('owner-domain');
   return ownerDomainStorage??null;
  },withReadStore:readOwnerStore
 });
 // Host-owned task source may be supplied by trusted composition only.
 // Normal main has no mounted task producer; observation never opens the task store.
 const localTaskObservations=createLocalTaskObservation({taskState:taskObservationState,
  resolveTaskObservationScope,isOpen:()=>!closed});
 const chatStorage=storage('chat-limits'),chat=new ChatRequestLimiter({storage:chatStorage},env),voice=new VoiceRequestLimiter({storage:storage('voice-limits')},env);
 // Persistent, installation-specific source-digest salt. No raw address,
 // password, recovery code or token is written into the attempt ledger.
 let authSalt;
 function authSource(source){
  if(typeof source!=='string'||source.length>128||!source.trim())throw Error('AUTH_SOURCE_UNAVAILABLE');
  if(!authSalt)authSalt=chatStorage.transactionSync(()=>{
   const sql=chatStorage.sql;
   sql.exec('CREATE TABLE IF NOT EXISTS auth_source_salt_v1 (slot INTEGER PRIMARY KEY CHECK(slot=1), salt BLOB NOT NULL CHECK(length(salt)=32)) STRICT');
   const prior=sql.exec('SELECT salt FROM auth_source_salt_v1 WHERE slot=1').toArray()[0]?.salt;
   if(prior instanceof Uint8Array&&prior.byteLength===32)return Buffer.from(prior);
   if(prior!==undefined)throw Error('AUTH_SOURCE_UNAVAILABLE');
   const salt=randomBytes(32);sql.exec('INSERT INTO auth_source_salt_v1 VALUES (1,?)',salt);
   const check=sql.exec('SELECT salt FROM auth_source_salt_v1 WHERE slot=1').toArray()[0]?.salt;
   if(!(check instanceof Uint8Array)||check.byteLength!==32||!timingSafeEqual(check,salt))throw Error('AUTH_SOURCE_UNAVAILABLE');
   return salt;
  });
  return createHmac('sha256',authSalt).update(source,'utf8').digest('hex');
 }
 env.CHAT_LIMITER={getByName:()=>chat};env.VOICE_LIMITER={getByName:()=>voice};
 const sql=storage('coordinator').sql,core=new CheckinCoordinatorCore(sql,env),habits=new HabitPushCore(sql,env);
 const toolPermissions=new ToolPermissions(sql,()=>Date.now(),config);
 // Existing local tool-account status is the only authority for this observation.
 // The account identifier/revision is not a role, task, source or history grant.
 const toolAccountObservations=Object.freeze({async lookup(auth){
  const result=(status,reason,observation=null)=>({domain:'TOOL_ACCOUNT',status,reason,observation,
   currentUse:'HOLD',historyAccess:'HOLD',taskAuthority:'UNVERIFIED',sourceAuthority:'UNVERIFIED'});
  if(closed)return result('UNKNOWN','ACCOUNT_OBSERVATION_UNAVAILABLE');
  try{
   const row=await toolPermissions.status(auth);
   if(closed)return result('UNKNOWN','ACCOUNT_OBSERVATION_UNAVAILABLE');
   if(!row||typeof row.id!=='string'||!row.id||!Number.isSafeInteger(row.revision)||row.revision<0)
    return result('UNKNOWN','NO_CURRENT_ACCOUNT_OBSERVATION');
   return result('OBSERVED','LOCAL_ACCOUNT_REVISION_OBSERVED',{accountId:row.id,revision:row.revision});
  }catch{return result('UNKNOWN','ACCOUNT_OBSERVATION_UNAVAILABLE')}
 }});
 const coordinator={async toolPermission(action,auth,body,beforeMutation){
  switch(action){
   case 'identity':return {id:(await toolPermissions.execution(auth)).id};
   case 'register':return toolPermissions.register(auth);
   case 'status':return toolPermissions.status(auth);
   case 'update':return toolPermissions.update(auth,body,beforeMutation);
   case 'rotate':return toolPermissions.rotate(auth,body,beforeMutation);
   case 'revoke':return toolPermissions.revoke(auth,body,beforeMutation);
   case 'begin':return toolPermissions.begin(auth,body.call);
   case 'check':return toolPermissions.check(auth,body.call,body.revision);
   default:throw Error('TOOL_PERMISSION_DENIED');
  }
 }};
 for(const method of ['register','enable','update','activity','status','inbox','ack','disable','test'])coordinator[method]=(...args)=>core[method](...args);
 /* 主动消息：生成走普通单聊（同一模型线路、预算、审核）；限流单独记在 elyu-proactive 名下，不占你手动聊天的次数 */
 const proactive=new ProactiveCore(sql,env,{chat:async (body,{signal}={})=>{
  let dispatched=false;
  const scopedEnv={...env,[OBSERVE_PROVIDER_DISPATCH]:()=>{dispatched=true}};
  const r=await handler.fetch(new Request('http://localhost/api/chat',{method:'POST',signal,headers:{'Content-Type':'application/json','X-Feature-Access':env.FEATURE_ACCESS_TOKEN||'','CF-Connecting-IP':'elyu-proactive'},body:JSON.stringify(body)}),scopedEnv);
  let d={};try{d=await r.json()}catch{}
  return {ok:r.ok,status:r.status,code:d?.error?.code,reply:d?.reply,[PROVEN_NO_PROVIDER_DISPATCH]:!dispatched};
 }});coordinator.proactive=proactive;
 coordinator.habitPush=(action,auth,body)=>action==='register'?habits.register(body):action==='update'?habits.update(auth,body):habits.disable(auth);
 const {tick,stop}=createBackgroundScheduler({habits:signal=>habits.scheduled({signal}),checkin:signal=>core.scheduled({signal}),proactive:signal=>proactive.scheduled({signal})},{logger});
 let closing;
 coordinator.scheduled=tick;env.CHECKIN_COORDINATOR={getByName:()=>coordinator};
 return {env,tick,checkSiteAuth(source,outcome){if(closed)throw Error('AUTH_ATTEMPTS_UNAVAILABLE');return chat.authAttempts().check('site',authSource(source),outcome)},sourceObservations,toolAccountObservations,hostScopeProvenance,...(localOwnerChatScope?{localOwnerChatScope}:{}),...(localOwnerDeviceCredentials?{localOwnerDeviceCredentials,localOwnerAuthorityEvents}:{}),ownerDomainRecords,localOwnerInitialization,localProductOwnerAccount,localTaskObservations,localTimeObservations,hasControlOwner:ownerKeys(config).length>0,async verifyControlOwner(key){if(closed)return false;try{return !!await toolPermissions.ownerHash(key)}catch{return false}},ready(){return !closed&&stores.every(s=>s.sql.exec('SELECT 1 AS n').toArray()[0]?.n===1)},close(){return closing??=(async()=>{closed=true;notifyOwnerConsumers();authorityListeners.clear();try{await stop()}finally{cleanup()}})()}};
 }catch(e){try{cleanup()}catch{}throw e}
}
