import {createPublicKey,createHash,randomBytes,verify} from 'node:crypto';

// Isolated host-only durable device binding. Not an account or a role grant.
// The device keeps its Ed25519 private key. No hardware/device fingerprint,
// serial number, biometric, platform ID or private key is accepted here.
const DEVICE='owner_device_credentials_v1';
const KEYS='owner_device_credential_keys_v1';
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const deviceId=x=>typeof x==='string'&&/^device_[A-Za-z0-9_-]{32}$/.test(x);
const ownerFields=['domainId','ownerId','deploymentId'];
const same=(a,b,fields)=>!!a&&!!b&&fields.every(k=>a[k]===b[k]);
const q=(sql,text,...a)=>sql.exec(text,...a).toArray();
const b64=x=>typeof x==='string'&&/^[A-Za-z0-9_-]+$/.test(x);
const token=x=>typeof x==='string'&&/^owner1_[A-Za-z0-9_-]{43}$/.test(x);
const tokenDigest=t=>createHash('sha256').update(t).digest('hex');
export function canonicalDevicePublicKey(value){
 try{
  if(!b64(value)||value.length!==59)return null;
  const bytes=Buffer.from(value,'base64url');
  if(bytes.toString('base64url')!==value)return null;
  const key=createPublicKey({type:'spki',format:'der',key:bytes});
  if(key.asymmetricKeyType!=='ed25519'||!key.export({type:'spki',format:'der'}).equals(bytes))return null;
  return key;
 }catch{return null}
}
export const newOwnerDeviceId=()=> 'device_'+randomBytes(24).toString('base64url');
function state(sql){
 const rows=q(sql,"SELECT name FROM sqlite_master WHERE type='table' AND name IN (?,?)",DEVICE,KEYS);
 if(rows.length===0)return false;
 if(rows.length!==2)throw Error('LOCAL_DEVICE_CREDENTIAL_RECORD_UNAVAILABLE');
 return true;
}
// A partial registry also activates the policy and reads fail closed.
export function requiresOwnerDeviceCredential(sql,enabled=false){
 return enabled===true||q(sql,"SELECT name FROM sqlite_master WHERE type='table' AND name IN (?,?)",DEVICE,KEYS).length>0;
}
function row(sql,owner,device){
 if(!state(sql)||!deviceId(device))return null;
 if(!owner||![owner.domainId,owner.ownerId,owner.deploymentId].every(id))return null;
 const r=q(sql,`SELECT device_id AS deviceId,domain_id AS domainId,owner_id AS ownerId,deployment_id AS deploymentId,
 public_key AS publicKey,generation,state FROM ${DEVICE} WHERE device_id=? AND domain_id=? AND owner_id=? AND deployment_id=?`,
 device,owner.domainId,owner.ownerId,owner.deploymentId)[0];
 if(!r)return null;
 if(!canonicalDevicePublicKey(r.publicKey)||!Number.isSafeInteger(r.generation)||r.generation<1||!['ACTIVE','REVOKED'].includes(r.state)||
  q(sql,`SELECT device_id AS deviceId FROM ${KEYS} WHERE public_key=?`,r.publicKey)[0]?.deviceId!==r.deviceId)throw Error('LOCAL_DEVICE_CREDENTIAL_RECORD_UNAVAILABLE');
 return r;
}
export function activeOwnerDeviceCredential(sql,owner,device,enabled=false){
 return !requiresOwnerDeviceCredential(sql,enabled)||row(sql,owner,device)?.state==='ACTIVE';
}
const actions=new Set(['enroll','lease','rotate','revoke']);
// Only the private challenge host can mark a current proof for one typed commit.
const pendingCommitProofs=new WeakSet();
export function exactDeviceCredentialSelection(action,x){
 if(!actions.has(action)||!x||typeof x!=='object'||Array.isArray(x)||!deviceId(x.deviceId))return null;
 const nextKey=action==='enroll'||action==='rotate';
 if(Object.keys(x).length!==(nextKey?2:1)||!Object.hasOwn(x,'deviceId')||
    (nextKey&&(!Object.hasOwn(x,'publicKey')||!canonicalDevicePublicKey(x.publicKey))))return null;
 return Object.freeze({deviceId:x.deviceId,...(nextKey?{publicKey:x.publicKey}:{})});
}
// The caller must hold the existing account-authorized transaction. This read
// is only a proposal; every field is independently matched again at commit.
export function inspectDeviceCredential(sql,owner,action,selection){
 const chosen=exactDeviceCredentialSelection(action,selection);
 if(!chosen)return null;
 const present=state(sql),old=present?row(sql,owner,chosen.deviceId):null;
 if(action==='enroll'){
  if(present&&(q(sql,`SELECT 1 AS n FROM ${DEVICE} WHERE device_id=?`,chosen.deviceId)[0]||
    q(sql,`SELECT 1 AS n FROM ${KEYS} WHERE public_key=?`,chosen.publicKey)[0]))return null;
  return Object.freeze({deviceId:chosen.deviceId,generation:0,publicKey:chosen.publicKey});
 }
 if(!old||old.state!=='ACTIVE')return null;
 if(action==='rotate'){
  if(q(sql,`SELECT 1 AS n FROM ${KEYS} WHERE public_key=?`,chosen.publicKey)[0])return null;
  return Object.freeze({deviceId:old.deviceId,generation:old.generation,publicKey:old.publicKey,nextPublicKey:chosen.publicKey});
 }
 return Object.freeze({deviceId:old.deviceId,generation:old.generation,publicKey:old.publicKey});
}
const intentFields=['deviceId','generation','publicKey','nextPublicKey'];
const intentMatches=(a,b)=>same(a,b,intentFields)&&Object.keys(a).length===Object.keys(b).length;
// A protocol-specific challenge, not a general-purpose signing oracle.
export function ownerDeviceChallengeBytes(owner,action,intent,nonce){
 return Buffer.from(JSON.stringify(['ELYU_OWNER_DEVICE_V1',...ownerFields.map(k=>owner[k]),action,intent.deviceId,intent.generation,intent.publicKey,intent.nextPublicKey??null,nonce]),'utf8');
}
function signatureMatches(key,value,bytes){
 try{
  if(!b64(value)||value.length!==86)return false;
  const s=Buffer.from(value,'base64url'),publicKey=canonicalDevicePublicKey(key);
  return s.length===64&&s.toString('base64url')===value&&!!publicKey&&verify(null,bytes,publicKey,s);
 }catch{return false}
}
function initialize(sql){
 // Creation occurs only after a current existing owner and new-key proof
 // were checked by the surrounding account (and approved enrollment) tx.
 q(sql,`CREATE TABLE ${DEVICE} (
  device_id TEXT PRIMARY KEY,domain_id TEXT NOT NULL REFERENCES owner_domain_v1(domain_id),
  owner_id TEXT NOT NULL,deployment_id TEXT NOT NULL,public_key TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation>0),state TEXT NOT NULL CHECK(state IN ('ACTIVE','REVOKED'))
 ) STRICT`);
 q(sql,`CREATE TABLE ${KEYS} (public_key TEXT PRIMARY KEY,device_id TEXT NOT NULL REFERENCES ${DEVICE}(device_id)) STRICT`);
}
const checked=sql=>q(sql,'SELECT changes() AS n')[0]?.n===1;
// Typed commit: does not issue a lease or grant any application access. The
// surrounding owner-session tx uses the existing deployment session ledger.
export function commitDeviceCredential(sql,owner,action,selection,intent,proof){
 const current=inspectDeviceCredential(sql,owner,action,selection);
 if(!current||!intent||!intentMatches(current,intent))return null;
 if(action!=='revoke'){
  if(!proof||!pendingCommitProofs.delete(proof)||!b64(proof.nonce)||proof.nonce.length!==43||Buffer.from(proof.nonce,'base64url').toString('base64url')!==proof.nonce)return null;
  const bytes=ownerDeviceChallengeBytes(owner,action,current,proof.nonce);
  if(!signatureMatches(current.publicKey,proof.signature,bytes)||
     (action==='rotate'&&!signatureMatches(current.nextPublicKey,proof.nextSignature,bytes)))return null;
 }
 const first=!state(sql);
 if(first)initialize(sql);
 let generation=current.generation,device=current.deviceId;
 if(action==='enroll'){
  if(q(sql,`SELECT count(*) AS n FROM ${DEVICE}`)[0]?.n>=1000||q(sql,`SELECT count(*) AS n FROM ${KEYS}`)[0]?.n>=4000)throw Error('LOCAL_DEVICE_CREDENTIAL_CAPACITY');
  generation=1;
  q(sql,`INSERT INTO ${DEVICE}(device_id,domain_id,owner_id,deployment_id,public_key,generation,state) VALUES(?,?,?,?,?,?,'ACTIVE')`,
    device,owner.domainId,owner.ownerId,owner.deploymentId,current.publicKey,generation);
  if(!checked(sql))throw Error('LOCAL_DEVICE_CREDENTIAL_COMMIT_UNAVAILABLE');
  q(sql,`INSERT INTO ${KEYS}(public_key,device_id) VALUES(?,?)`,current.publicKey,device);
  if(!checked(sql))throw Error('LOCAL_DEVICE_CREDENTIAL_COMMIT_UNAVAILABLE');
 }else if(action==='rotate'||action==='revoke'){
  if(generation>=Number.MAX_SAFE_INTEGER)throw Error('LOCAL_DEVICE_CREDENTIAL_CAPACITY');
  generation++;
  if(action==='rotate'){
   if(q(sql,`SELECT count(*) AS n FROM ${KEYS}`)[0]?.n>=4000)throw Error('LOCAL_DEVICE_CREDENTIAL_CAPACITY');
   q(sql,`INSERT INTO ${KEYS}(public_key,device_id) VALUES(?,?)`,current.nextPublicKey,device);
   if(!checked(sql))throw Error('LOCAL_DEVICE_CREDENTIAL_COMMIT_UNAVAILABLE');
  }
  q(sql,`UPDATE ${DEVICE} SET state=?,generation=?,public_key=? WHERE device_id=? AND generation=? AND state='ACTIVE'`,
    action==='revoke'?'REVOKED':'ACTIVE',generation,current.nextPublicKey??current.publicKey,device,current.generation);
  if(!checked(sql))throw Error('LOCAL_DEVICE_CREDENTIAL_COMMIT_UNAVAILABLE');
 }
 const saved=row(sql,owner,device);
 if(saved?.generation!==generation||saved.state!==(action==='revoke'?'REVOKED':'ACTIVE')||
   saved.publicKey!==(current.nextPublicKey??current.publicKey))throw Error('LOCAL_DEVICE_CREDENTIAL_COMMIT_UNAVAILABLE');
 return Object.freeze({deviceId:device,generation,state:saved.state,first});
}
function sync(fn){try{const x=fn();if(x instanceof Promise){void x.catch(()=>{});return null}return x?.then?null:x}catch{return null}}
const unavailable=()=>({status:'UNKNOWN',reason:'OWNER_DEVICE_CREDENTIAL_UNAVAILABLE'});
// Private host adapter: the frame/approval comes from an independently
// trusted owner approval provider. No caller/request fields confer approval.
export function createOwnerDeviceCredentialHost({sessionLedger,resolveDeviceApproval,isOpen,now,onAuthorityChange}={}){
 if(!['prepareDeviceCredential','applyDeviceCredential'].every(k=>typeof sessionLedger?.[k]==='function')||
  ![resolveDeviceApproval,isOpen,now,onAuthorityChange].every(f=>typeof f==='function'))throw Error('TRUSTED_OWNER_DEVICE_CREDENTIAL_HOST_REQUIRED');
 const open=()=>sync(isOpen)===true;
 const pending=new Map(),term=60000,cap=64;
 let last=-1;
 function clock(){
  const t=sync(now);
  if(!Number.isFinite(t)||t<0||t<last){pending.clear();return null}
  last=t;
  for(const [k,v] of pending)if(t>=v.until)pending.delete(k);
  if(!open())pending.clear();
  return open()?t:null;
 }
 function approval(frame,action){
  const raw=open()?sync(()=>resolveDeviceApproval(frame,action)):null;
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||!ownerFields.every(k=>Object.hasOwn(raw,k)&&id(raw[k])))return null;
  const selectionFields=action==='enroll'?['publicKey']:action==='rotate'?['deviceId','publicKey']:['deviceId'];
  if(Object.keys(raw).length!==ownerFields.length+selectionFields.length||!selectionFields.every(k=>Object.hasOwn(raw,k)))return null;
  if(selectionFields.includes('publicKey')&&!canonicalDevicePublicKey(raw.publicKey))return null;
  if(selectionFields.includes('deviceId')&&!deviceId(raw.deviceId))return null;
  return Object.freeze(Object.fromEntries([...ownerFields,...selectionFields].map(k=>[k,raw[k]])));
 }
 const approved=(a,b,frame,action)=>open()&&same(a,b,ownerFields)&&same(b,approval(frame,action),Object.keys(b))&&open();
 function notify(){try{const value=onAuthorityChange();if(value instanceof Promise){void value.catch(()=>{});return false}return !value?.then&&value!==false}catch{return false}}
 function begin(frame,t,action){
  try{
   if(!['enroll','lease','rotate'].includes(action)||!token(t))return unavailable();
   const at=clock(),b=approval(frame,action);
   if(at===null||!b||pending.size>=cap)return unavailable();
   const selection=exactDeviceCredentialSelection(action,{deviceId:b.deviceId??newOwnerDeviceId(),...(b.publicKey?{publicKey:b.publicKey}:{})});
   if(!selection)return unavailable();
   const prepared=sessionLedger.prepareDeviceCredential(t,action,selection,a=>approved(a,b,frame,action));
   if(!prepared||!approved(prepared.observation,b,frame,action)||clock()===null)return unavailable();
   const nonce=randomBytes(32).toString('base64url');
   pending.set(nonce,{frame,action,binding:b,selection,intent:prepared.intent,ownerToken:tokenDigest(t),until:at+term});
   return {status:'PROOF_REQUIRED',challengeId:nonce,challenge:ownerDeviceChallengeBytes(b,action,prepared.intent,nonce).toString('base64url'),deviceId:selection.deviceId,generation:prepared.intent.generation};
  }catch{return unavailable()}
 }
 function finish(frame,t,challengeId,signature,nextSignature){
  try{
   if(!token(t)||clock()===null)return unavailable();
   const p=pending.get(challengeId);if(!p||p.frame!==frame||p.ownerToken!==tokenDigest(t))return unavailable();
   pending.delete(challengeId);
   const valid=a=>approved(a,p.binding,frame,p.action);
   if(!valid(p.binding))return unavailable();
   const proof=Object.freeze({nonce:challengeId,signature,nextSignature});pendingCommitProofs.add(proof);
   const r=sessionLedger.applyDeviceCredential(t,p.action,p.selection,p.intent,proof,valid);
   if(!r)return unavailable();
   if(!notify()||!valid(r.observation))return {status:'UNKNOWN',reason:'OWNER_DEVICE_CREDENTIAL_DELIVERY_UNCONFIRMED'};
   return {status:p.action==='lease'?'DEVICE_LEASE_ACTIVE':p.action==='rotate'?'ROTATED':'BOUND',device:r.device,...(r.deviceToken?{deviceToken:r.deviceToken}:{})};
  }catch{return unavailable()}
 }
 function revoke(frame,t){
  try{
   if(!token(t)||clock()===null)return unavailable();
   const action='revoke',b=approval(frame,action);
   if(!b)return unavailable();
   const selection=exactDeviceCredentialSelection(action,{deviceId:b.deviceId});
   const valid=a=>approved(a,b,frame,action);
   const p=sessionLedger.prepareDeviceCredential(t,action,selection,valid);
   if(!p||!valid(p.observation))return unavailable();
   const r=sessionLedger.applyDeviceCredential(t,action,selection,p.intent,null,valid);
   if(!r)return unavailable();
   if(!notify()||!valid(r.observation))return {status:'UNKNOWN',reason:'OWNER_DEVICE_CREDENTIAL_DELIVERY_UNCONFIRMED'};
   return {status:'REVOKED',device:r.device};
  }catch{return unavailable()}
 }
 return Object.freeze({begin,finish,revoke});
}
