import {createHash,randomBytes} from 'node:crypto';
import {sameAccount,usableVerifier} from './product-owner-credential.js';
import {deploymentSessionRecords} from './chat-session-adapter.js';
import {createChatRoleFence} from './chat-role-fence.js';
import {requiresOwnerDeviceCredential,activeOwnerDeviceCredential,inspectDeviceCredential,commitDeviceCredential,exactDeviceCredentialSelection} from './owner-device-credentials.js';
// Private local account lease. A separately approved local host may operate
// the existing short device lease inside the same transaction. Neither is
// a role, conversation, history, task, tool or source grant.
const TABLE='product_owner_sessions_v1';
const TERM=30*86400000; // Bounded local-candidate lease, not a device policy.
const CAP=16;
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const accountOk=a=>usableVerifier(a)&&[a.domainId,a.ownerId,a.deploymentId,a.roleId].every(id)&&a.digest instanceof Uint8Array&&a.digest.byteLength===32;
const same=(a,b)=>accountOk(a)&&accountOk(b)&&sameAccount(a,b)&&a.roleId===b.roleId;
const time=t=>Number.isSafeInteger(t)&&t>0&&t<=Number.MAX_SAFE_INTEGER-TERM;
const valid=t=>typeof t==='string'&&/^owner1_[A-Za-z0-9_-]{43}$/.test(t);
const digest=t=>createHash('sha256').update(t,'utf8').digest('hex');
const q=(sql,text,...args)=>sql.exec(text,...args).toArray();
const exists=sql=>!!q(sql,"SELECT name FROM sqlite_master WHERE type='table' AND name=?",TABLE)[0];
const identity=a=>({domainId:a.domainId,ownerId:a.ownerId,deploymentId:a.deploymentId});
const declare=sql=>q(sql,`CREATE TABLE IF NOT EXISTS product_owner_sessions_v1 (
 token_digest TEXT PRIMARY KEY CHECK(length(token_digest)=64),
 domain_id TEXT NOT NULL REFERENCES owner_domain_v1(domain_id),
 owner_id TEXT NOT NULL, deployment_id TEXT NOT NULL, role_id TEXT NOT NULL,
 credential_salt BLOB NOT NULL CHECK(length(credential_salt)=16),
 issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_seen INTEGER NOT NULL,
 CHECK(issued_at>0 AND last_seen>=issued_at AND expires_at>issued_at AND last_seen<expires_at)
 ) STRICT`);
const scopeMatch=(row,a)=>row&&accountOk(a)&&row.domain_id===a.domainId&&row.owner_id===a.ownerId&&row.deployment_id===a.deploymentId&&row.role_id===a.roleId&&row.credential_salt instanceof Uint8Array&&row.credential_salt.byteLength===16&&Buffer.from(row.credential_salt).equals(a.salt);
const rowFor=(sql,tokenDigest)=>q(sql,'SELECT * FROM product_owner_sessions_v1 WHERE token_digest=?',tokenDigest)[0];
const rowTimeValid=row=>time(row?.issued_at)&&Number.isSafeInteger(row.expires_at)&&Number.isSafeInteger(row.last_seen)&&row.expires_at-row.issued_at===TERM&&row.last_seen>=row.issued_at&&row.last_seen<row.expires_at;
const checked=sql=>q(sql,'SELECT changes() AS n')[0]?.n===1;
// Invoke inside the SAME transaction that rotates the product credential;
// even a runtime where account sessions are disabled must revoke existing rows.
export function revokeLocalProductSessionsForRecovery(sql,domainId){
 if(!id(domainId))throw Error('LOCAL_PRODUCT_SESSION_BINDING_UNAVAILABLE');
 if(exists(sql)){
  q(sql,'DELETE FROM product_owner_sessions_v1 WHERE domain_id=?',domainId);
  if(q(sql,'SELECT count(*) AS n FROM product_owner_sessions_v1 WHERE domain_id=?',domainId)[0]?.n!==0)throw Error('LOCAL_PRODUCT_SESSION_REVOCATION_UNAVAILABLE');
 }
}
export function createLocalProductSessionLedger({openExistingStore,readCurrent,isOpen=()=>true,now=Date.now,enableDeviceCredentials=false}={}){
 if(typeof openExistingStore!=='function'||typeof readCurrent!=='function'||typeof isOpen!=='function'||typeof now!=='function')throw Error('LOCAL_PRODUCT_SESSION_STORE_REQUIRED');
 const run=fn=>{try{if(!isOpen())return null;const store=openExistingStore();return store?store.transactionSync(()=>fn(store.sql)):null}catch{return null}};
 const current=sql=>readCurrent(sql);
 const still=(sql,a,approved)=>isOpen()&&same(a,current(sql))&&approved(a)&&isOpen();
 const checkTime=t=>time(t);
 const use=(token,approved,observedRole,deviceOp,scopeOp,credentialOp)=>{
   if(!valid(token)||typeof approved!=='function')return null;
   return run(sql=>{
    if(!exists(sql))return null;const a=current(sql),d=digest(token),row=rowFor(sql,d),t=now();
    if(!scopeMatch(row,a)||!rowTimeValid(row)||!checkTime(t)||t<row.last_seen||!still(sql,a,approved))return null;
    if(q(sql,'SELECT count(*) AS n FROM product_owner_sessions_v1 WHERE domain_id=? AND last_seen>?',a.domainId,t)[0]?.n!==0)return null;
    if(t>=row.expires_at){
     q(sql,'DELETE FROM product_owner_sessions_v1 WHERE token_digest=?',d);
     if(!checked(sql)||!still(sql,a,approved))throw Error('LOCAL_PRODUCT_SESSION_EXPIRY_UNAVAILABLE');
     return null;
    }
    q(sql,'UPDATE product_owner_sessions_v1 SET last_seen=? WHERE token_digest=?',t,d);
    const written=rowFor(sql,d);
    if(!checked(sql)||!scopeMatch(written,a)||!rowTimeValid(written)||written.last_seen!==t||!still(sql,a,approved))throw Error('LOCAL_PRODUCT_SESSION_COMMIT_UNAVAILABLE');
    if(observedRole!==undefined){
     const existsRole=q(sql,'SELECT role_id FROM owner_roles_v1 WHERE domain_id=? AND role_id=?',a.domainId,observedRole)[0]?.role_id===observedRole;
     if(!still(sql,a,approved))throw Error('LOCAL_PRODUCT_ROLE_OBSERVATION_UNAVAILABLE');
     return {observation:identity(a),role:{roleId:observedRole,status:existsRole?'RECORDED':'NOT_RECORDED'}};
    }
    if(credentialOp){
     if(enableDeviceCredentials!==true)return null;
     const {action,selection,intent,proof,prepare}=credentialOp;
     if(prepare){
      const observed=inspectDeviceCredential(sql,a,action,selection);
      if(!observed||!still(sql,a,approved))return null;
      return {observation:identity(a),intent:observed};
     }
     const changed=commitDeviceCredential(sql,a,action,selection,intent,proof);
     if(!changed)return null;
     const records=deploymentSessionRecords(sql),binding={owner:a.ownerId,deployment:a.deploymentId,device:changed.deviceId};
     // Migration into credential mode retires every legacy short lease.
     // Rotation and revocation invalidate the exact device's current lease in
     // the same SQLite transaction. New leases always come through fresh proof.
     if(changed.first&&!records.revokeOwner(a.ownerId,a.deploymentId))throw Error('LOCAL_DEVICE_LEASE_REVOCATION_UNAVAILABLE');
     if((action==='rotate'||action==='revoke')&&!records.revoke(binding))throw Error('LOCAL_DEVICE_LEASE_REVOCATION_UNAVAILABLE');
     let deviceToken;
     if(action==='lease'){
      deviceToken=records.issue(binding,t);
      const paired=records.authenticate(deviceToken,t);
      if(!deviceToken||paired?.device!==binding.device||paired.owner!==binding.owner||paired.deployment!==binding.deployment||!activeOwnerDeviceCredential(sql,a,binding.device,true))throw Error('LOCAL_DEVICE_CREDENTIAL_LEASE_UNAVAILABLE');
     }
     if(!still(sql,a,approved))throw Error('LOCAL_DEVICE_CREDENTIAL_APPROVAL_UNAVAILABLE');
     return {observation:identity(a),device:{deviceId:changed.deviceId,generation:changed.generation,state:changed.state},...(deviceToken?{deviceToken}:{})};
    }
    if(deviceOp){
     const records=deploymentSessionRecords(sql);
     const binding={owner:a.ownerId,deployment:a.deploymentId,device:deviceOp.deviceId};
     const sameDevice=x=>x&&x.owner===binding.owner&&x.deployment===binding.deployment&&x.device===binding.device;
     let paired;
     if(deviceOp.action==='pair'){
      if(requiresOwnerDeviceCredential(sql,enableDeviceCredentials))return null;
      const deviceToken=records.issue(binding,t);
      if(!deviceToken||!sameDevice(records.authenticate(deviceToken,t)))throw Error('LOCAL_DEVICE_LEASE_UNAVAILABLE');
      paired={device:{deviceId:binding.device,state:'ACTIVE'},deviceToken};
     }else if(deviceOp.action==='status'){
      paired={device:{deviceId:binding.device,state:activeOwnerDeviceCredential(sql,a,binding.device,enableDeviceCredentials)&&sameDevice(records.observeSelected(binding,deviceOp.deviceToken,t))?'ACTIVE':'NOT_CURRENT'}};
     }else if(deviceOp.action==='unpair'){
      if(requiresOwnerDeviceCredential(sql,enableDeviceCredentials)){
       const selection=exactDeviceCredentialSelection('revoke',{deviceId:binding.device});
       const intent=selection&&inspectDeviceCredential(sql,a,'revoke',selection);
       if(intent&&!commitDeviceCredential(sql,a,'revoke',selection,intent,null))throw Error('LOCAL_DEVICE_CREDENTIAL_REVOCATION_UNAVAILABLE');
      }
      if(!records.revoke(binding))throw Error('LOCAL_DEVICE_LEASE_REVOCATION_UNAVAILABLE');
      paired={device:{deviceId:binding.device,state:'CLOSED'}};
     }else{throw Error('LOCAL_DEVICE_OPERATION_UNAVAILABLE')}
     if(!still(sql,a,approved))throw Error('LOCAL_DEVICE_LEASE_APPROVAL_UNAVAILABLE');
     return {observation:identity(a),...paired};
    }
    if(scopeOp){
     // Internal host-only operation. Its separate exact scope approval must
     // remain current; no caller-supplied operation callback is executed.
     const {roleId,conversationId,deviceId}=scopeOp.scope;
     if(q(sql,'SELECT role_id FROM owner_roles_v1 WHERE domain_id=? AND role_id=?',a.domainId,roleId)[0]?.role_id!==roleId)return null;
     const context={owner:a.ownerId,deployment:a.deploymentId,role:roleId,session:conversationId,device:deviceId};
     let outcome;
     if(scopeOp.action==='grant'){
      const paired=deploymentSessionRecords(sql).authenticate(scopeOp.deviceToken,t);
      if(!paired||paired.owner!==context.owner||paired.deployment!==context.deployment||paired.device!==context.device||!activeOwnerDeviceCredential(sql,a,context.device,enableDeviceCredentials))return null;
      // The owner-session transaction owns atomicity; the fence's internal
      // transaction callbacks run synchronously here, never BEGIN a second tx.
      const fence=createChatRoleFence({sql,transactionSync:fn=>fn()},{now:()=>t});
      if(!fence.registerTrustedScope(context).ok)throw Error('LOCAL_CHAT_SCOPE_RECORD_UNAVAILABLE');
      const granted=fence.grantTrustedDevice({...context,deviceSession:paired.session});
      if(!granted.ok||!fence.resolveTrusted({...context,deviceSession:paired.session},granted.credential))throw Error('LOCAL_CHAT_SCOPE_GRANT_UNAVAILABLE');
      outcome={observation:identity(a),scope:scopeOp.scope,credential:granted.credential};
     }else if(scopeOp.action==='revoke'){
      // Never create new scope storage merely to revoke an absent grant.
      if(q(sql,"SELECT name FROM sqlite_master WHERE type='table' AND name='chat_fence_grants'")[0]){
       const fence=createChatRoleFence({sql,transactionSync:fn=>fn()},{now:()=>t});
       if(!fence.revokeTrustedDevice(context).ok||q(sql,'SELECT count(*) AS n FROM chat_fence_grants WHERE owner=? AND deployment=? AND role=? AND session=? AND device=?',context.owner,context.deployment,context.role,context.session,context.device)[0]?.n!==0)throw Error('LOCAL_CHAT_SCOPE_REVOCATION_UNAVAILABLE');
      }
      outcome={observation:identity(a),scope:scopeOp.scope};
     }else throw Error('LOCAL_CHAT_SCOPE_OPERATION_UNAVAILABLE');
     if(!still(sql,a,approved))throw Error('LOCAL_CHAT_SCOPE_COMMIT_UNAVAILABLE');
     return outcome;
    }
    return {observation:identity(a)};
   });
 };
 // Only the host composition calls these typed methods with an exact,
 // independently approved scope. They are not mounted by any HTTP handler.
 const selectScope=scope=>scope&&typeof scope==='object'&&!Array.isArray(scope)&&Object.keys(scope).length===3&&['roleId','conversationId','deviceId'].every(k=>Object.hasOwn(scope,k)&&id(scope[k]))?Object.freeze({roleId:scope.roleId,conversationId:scope.conversationId,deviceId:scope.deviceId}):null;
 return Object.freeze({
  issue(expected,approved){
   if(!usableVerifier(expected)||typeof approved!=='function')return null;
   return run(sql=>{
    const a=current(sql),t=now();
    if(!accountOk(a)||!sameAccount(expected,a)||expected.roleId!==a.roleId||!checkTime(t)||!still(sql,a,approved))return null;
    declare(sql);
    if(q(sql,'SELECT count(*) AS n FROM product_owner_sessions_v1 WHERE domain_id=? AND last_seen>?',a.domainId,t)[0]?.n!==0)return null;
    q(sql,'DELETE FROM product_owner_sessions_v1 WHERE domain_id=? AND expires_at<=?',a.domainId,t);
    if(q(sql,'SELECT count(*) AS n FROM product_owner_sessions_v1')[0]?.n>=CAP)return null;
    const token='owner1_'+randomBytes(32).toString('base64url'),d=digest(token);
    q(sql,'INSERT INTO product_owner_sessions_v1(token_digest,domain_id,owner_id,deployment_id,role_id,credential_salt,issued_at,expires_at,last_seen) VALUES(?,?,?,?,?,?,?,?,?)',d,a.domainId,a.ownerId,a.deploymentId,a.roleId,a.salt,t,t+TERM,t);
    if(!checked(sql)||!scopeMatch(rowFor(sql,d),a)||!still(sql,a,approved))throw Error('LOCAL_PRODUCT_SESSION_COMMIT_UNAVAILABLE');
    return {observation:identity(a),sessionToken:token};
   });
  },
  use(token,approved){return use(token,approved)},
  prepareDeviceCredential(token,action,selection,approved){const chosen=exactDeviceCredentialSelection(action,selection);return chosen?use(token,approved,undefined,undefined,undefined,{action,selection:chosen,prepare:true}):null},
  applyDeviceCredential(token,action,selection,intent,proof,approved){const chosen=exactDeviceCredentialSelection(action,selection);return chosen?use(token,approved,undefined,undefined,undefined,{action,selection:chosen,intent,proof}):null},
  observeRole(token,roleId,approved){return id(roleId)?use(token,approved,roleId):null},
  pairDevice(token,deviceId,approved){return id(deviceId)?use(token,approved,undefined,{action:'pair',deviceId}):null},
  deviceStatus(token,deviceId,deviceToken,approved){return id(deviceId)?use(token,approved,undefined,{action:'status',deviceId,deviceToken}):null},
  unpairDevice(token,deviceId,approved){return id(deviceId)?use(token,approved,undefined,{action:'unpair',deviceId}):null},
  grantChatScope(token,scope,deviceToken,approved){const selected=selectScope(scope);return selected?use(token,approved,undefined,undefined,{action:'grant',scope:selected,deviceToken}):null},
  revokeChatScope(token,scope,approved){const selected=selectScope(scope);return selected?use(token,approved,undefined,undefined,{action:'revoke',scope:selected}):null},
  close(token,approved){
   if(!valid(token)||typeof approved!=='function')return null;
   return run(sql=>{
    if(!exists(sql))return null;const a=current(sql),d=digest(token);
    if(!scopeMatch(rowFor(sql,d),a)||!still(sql,a,approved))return null;
    // Logout remains available with an uncertain local clock and does not
    // wait for unrelated credential derivation in the account flow.
    q(sql,'DELETE FROM product_owner_sessions_v1 WHERE token_digest=?',d);
    if(!checked(sql)||rowFor(sql,d)||!still(sql,a,approved))throw Error('LOCAL_PRODUCT_SESSION_CLOSE_UNAVAILABLE');
    return {observation:identity(a)};
   });
  }
 });
}
