import {usableVerifier} from './product-owner-credential.js';
// Internal local registry, not an authentication or permission producer.
// The only setup/read input is the output of a trusted host approval resolver.
const keys=['domainId','ownerId','deploymentId','roleId'];
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
function exactBinding(raw){
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length!==keys.length||
  !keys.every(k=>Object.hasOwn(raw,k)&&id(raw[k])))return null;
 return Object.fromEntries(keys.map(k=>[k,raw[k]]));
}
const same=(a,b)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const out=(status,reason,observation=null)=>({domain:'OWNER_DOMAIN_RECORD',status,reason,observation,
 currentUse:'HOLD',historyAccess:'HOLD',identityAuthority:'UNVERIFIED',taskAuthority:'UNVERIFIED',
 sourceAuthority:'UNVERIFIED',timeAuthority:'UNVERIFIED'});
const unknown=reason=>out('UNKNOWN',reason);
// The first-account operation must not reinterpret an unknown or nonempty
// historical store as a fresh install, including at the transaction boundary.
export function inspectOwnerDomainStartState(sql){
 try{
  const objects=sql.exec("SELECT name,type FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").toArray();
  if(!objects.length)return 'EMPTY';
  const expected=['owner_domain_v1','owner_roles_v1','product_owner_account_v1','product_owner_recovery_v1','product_owner_sessions_v1','app_device_sessions'];
  if(objects.some(obj=>obj.type!=='table'||!expected.includes(obj.name)))return 'UNKNOWN';
  for(const obj of objects){
   if(sql.exec('SELECT count(*) AS n FROM '+obj.name).toArray()[0]?.n!==0)return 'EXISTING';
  }
  // An empty historical schema is not proven to be a fresh install: do not
  // rely on CREATE IF NOT EXISTS to accept unverified table constraints.
  return 'UNKNOWN';
 }catch{return 'UNKNOWN'}
}
export function createOwnerDomainRecords({openStore,withReadStore,resolveApproval,resolveAccountEnrollment,isOpen=()=>true}={}){
 if(typeof openStore!=='function'||typeof isOpen!=='function')throw Error('HOST_OWNER_DOMAIN_STORE_REQUIRED');
 const read=withReadStore??(fn=>{const store=openStore(false);return store?fn(store.sql):null});
 const approve=(frame,action)=>{
  try{
   if(!isOpen()||typeof resolveApproval!=='function')return null;
   const raw=resolveApproval(frame,action);
   if(raw instanceof Promise){void raw.catch(()=>{});return null}
   return exactBinding(raw);
  }catch{return null}
 };
 const declare=sql=>{
  sql.exec(`CREATE TABLE IF NOT EXISTS owner_domain_v1 (
    slot INTEGER PRIMARY KEY CHECK(slot=1),domain_id TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL,deployment_id TEXT NOT NULL,default_role_id TEXT NOT NULL
   ) STRICT`);
  sql.exec(`CREATE TABLE IF NOT EXISTS owner_roles_v1 (
    role_id TEXT PRIMARY KEY,domain_id TEXT NOT NULL REFERENCES owner_domain_v1(domain_id)
   ) STRICT`);
 };
 const domain=(sql)=>sql.exec('SELECT domain_id,owner_id,deployment_id,default_role_id FROM owner_domain_v1 WHERE slot=1').toArray()[0];
 const matches=(row,b)=>!!row&&row.domain_id===b.domainId&&row.owner_id===b.ownerId&&row.deployment_id===b.deploymentId;
 const member=(sql,b)=>sql.exec('SELECT role_id FROM owner_roles_v1 WHERE role_id=? AND domain_id=?',b.roleId,b.domainId).toArray()[0];
 const complete=(sql,row,b)=>matches(row,b)&&!!member(sql,{...b,roleId:row.default_role_id});
 const exactRole=(sql,b)=>sql.exec(`SELECT r.role_id FROM owner_domain_v1 d
  JOIN owner_roles_v1 def ON def.role_id=d.default_role_id AND def.domain_id=d.domain_id
  JOIN owner_roles_v1 r ON r.domain_id=d.domain_id
  WHERE d.slot=1 AND d.domain_id=? AND d.owner_id=? AND d.deployment_id=? AND r.role_id=?`,
  b.domainId,b.ownerId,b.deploymentId,b.roleId).toArray()[0];
 const write=(frame,action,b,change,before=null)=>{
  if(!same(b,approve(frame,action)))return unknown('SETUP_APPROVAL_UNAVAILABLE');
  let heldOutcome;
  try{
   const store=openStore(true);if(!store)return unknown('OWNER_DOMAIN_STORE_UNAVAILABLE');
   store.sql.exec('PRAGMA foreign_keys=ON');
   if(store.sql.exec('PRAGMA foreign_keys').toArray()[0]?.foreign_keys!==1)return unknown('OWNER_DOMAIN_STORE_UNAVAILABLE');
   return store.transactionSync(()=>{
    if(!same(b,approve(frame,action)))return unknown('SETUP_APPROVAL_UNAVAILABLE');
    const held=before?.(store.sql,b);if(held)return held;
    declare(store.sql);const changed=change(store.sql,b);
    // Failed or held initialization must not leave newly declared schema.
    if(changed?.status!=='RECORDED'){heldOutcome=changed;throw Error('OWNER_DOMAIN_MUTATION_HELD')}
    // The authority must still be current at the transaction's commit edge.
    // If it was withdrawn while writing, throw so no newly written records survive.
    if(changed?.status==='RECORDED'&&!same(b,approve(frame,action)))throw Error('OWNER_DOMAIN_COMMIT_APPROVAL_UNAVAILABLE');
    return changed;
   });
  }catch(error){return error?.message==='OWNER_DOMAIN_MUTATION_HELD'&&heldOutcome?heldOutcome:unknown('OWNER_DOMAIN_STORE_UNAVAILABLE')}
 };
 return Object.freeze({
  initialize(frame){
   const b=approve(frame,'initialize');if(!b)return unknown('SETUP_APPROVAL_UNAVAILABLE');
   return write(frame,'initialize',b,(sql,record)=>{
    const old=domain(sql);
    const accountMode=typeof resolveAccountEnrollment==='function';
    // Existing bindings are never enrolled or re-keyed by the first-account path.
    if(accountMode&&old)return out('WAIT_REVIEW','EXISTING_OWNER_BINDING_REQUIRES_REVIEW');
    const credential=accountMode?resolveAccountEnrollment(frame,record):null;
    if(accountMode&&!usableVerifier(credential))return unknown('PRODUCT_ACCOUNT_ENROLLMENT_UNAVAILABLE');
    if(old){
     if(!complete(sql,old,record)||old.default_role_id!==record.roleId)
      return out('WAIT_REVIEW','INITIALIZATION_NOT_MATCHING');
    }else{
     sql.exec('INSERT INTO owner_domain_v1(slot,domain_id,owner_id,deployment_id,default_role_id) VALUES(1,?,?,?,?)',
      record.domainId,record.ownerId,record.deploymentId,record.roleId);
     sql.exec('INSERT INTO owner_roles_v1(role_id,domain_id) VALUES(?,?)',record.roleId,record.domainId);
     if(accountMode){
      sql.exec(`CREATE TABLE IF NOT EXISTS product_owner_account_v1 (
       domain_id TEXT PRIMARY KEY REFERENCES owner_domain_v1(domain_id),
       verifier_version INTEGER NOT NULL CHECK(verifier_version=1),
       salt BLOB NOT NULL CHECK(length(salt)=16),
       verifier BLOB NOT NULL CHECK(length(verifier)=32)
      ) STRICT`);
      sql.exec('INSERT INTO product_owner_account_v1(domain_id,verifier_version,salt,verifier) VALUES(?,?,?,?)',
       record.domainId,credential.version,credential.salt,credential.verifier);
      // Optional new-install recovery credential joins the same transaction.
      if(credential.recoveryDigest!==undefined){
       if(!(credential.recoveryDigest instanceof Uint8Array)||credential.recoveryDigest.byteLength!==32)throw Error('INVALID_RECOVERY_DIGEST');
       sql.exec(`CREATE TABLE IF NOT EXISTS product_owner_recovery_v1 (
        domain_id TEXT PRIMARY KEY REFERENCES owner_domain_v1(domain_id),
        digest BLOB NOT NULL CHECK(length(digest)=32),
        saved_confirmation INTEGER NOT NULL DEFAULT 0 CHECK(saved_confirmation IN (0,1))
       ) STRICT`);
       sql.exec('INSERT INTO product_owner_recovery_v1(domain_id,digest) VALUES(?,?)',record.domainId,credential.recoveryDigest);
      }
     }
    }
    return out('RECORDED','LOCAL_DOMAIN_AND_DEFAULT_ROLE_RECORDED',record);
   },typeof resolveAccountEnrollment==='function'?sql=>{
    const state=inspectOwnerDomainStartState(sql);
    return state==='EMPTY'?null:state==='EXISTING'?out('WAIT_REVIEW','EXISTING_OWNER_BINDING_REQUIRES_REVIEW'):unknown('LOCAL_OWNER_STORE_REQUIRES_REVIEW');
   }:null);
  },
  createRole(frame){
   const b=approve(frame,'createRole');if(!b)return unknown('SETUP_APPROVAL_UNAVAILABLE');
   try{if(!read(sql=>complete(sql,domain(sql),b)))return unknown('NO_MATCHING_OWNER_DOMAIN')}
   catch{return unknown('OWNER_DOMAIN_STORE_UNAVAILABLE')}
   return write(frame,'createRole',b,(sql,record)=>{
    if(!complete(sql,domain(sql),record))return unknown('NO_MATCHING_OWNER_DOMAIN');
    sql.exec('INSERT INTO owner_roles_v1(role_id,domain_id) VALUES(?,?) ON CONFLICT DO NOTHING',record.roleId,record.domainId);
    if(!member(sql,record))return out('WAIT_REVIEW','ROLE_RECORD_NOT_MATCHING');
    return out('RECORDED','LOCAL_ROLE_RECORDED',record);
   });
  },
  lookup(frame){
   const b=approve(frame,'lookup');if(!b)return unknown('SETUP_APPROVAL_UNAVAILABLE');
   try{
    const row=read(sql=>exactRole(sql,b));
    if(!same(b,approve(frame,'lookup')))return unknown('SETUP_APPROVAL_UNAVAILABLE');
    return row?out('OBSERVED','LOCAL_ROLE_RECORD_OBSERVED',b):unknown('NO_MATCHING_ROLE_RECORD');
   }catch{return unknown('OWNER_DOMAIN_STORE_UNAVAILABLE')}
  }
 });
}
