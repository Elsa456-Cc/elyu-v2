// Host-only retained identity mapping. No login, restore/delete permission,
// restore route, or publication. The owner role observation is a record check,
// not an authorization to read memory or act on the deletion ledger.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createDeletionWitnessJournal} from './restore-deletion-witness-journal.js';
import {emptyDeletionWitness} from './restore-deletion-ledger.js';

const fields=['domainId','ownerId','deploymentId','roleId','tenant','authorityId','subject','ownerEpoch'];
const product=['domainId','ownerId','deploymentId'];
const tuple=['authorityId','subject','ownerEpoch'];
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const epoch=x=>Number.isSafeInteger(x)&&x>0;
const unavailable=Object.freeze({state:'unavailable'});
const no=()=>{throw Error('PRODUCT_RESTORE_ROLE_MAPPING_UNAVAILABLE')};
const eq=(a,b,keys=fields)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const select=(v,keys)=>Object.freeze(Object.fromEntries(keys.map(k=>[k,v[k]])));
const exact=x=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===fields.length&&fields.every(k=>Object.hasOwn(x,k))&&
 [...product,'roleId','tenant'].every(k=>id(x[k]))&&hex(x.authorityId)&&hex(x.subject)&&epoch(x.ownerEpoch)?select(x,fields):null;
const within=(p,c)=>{const r=path.relative(p,c);return r===''||(!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep))};
const privateOwner=s=>typeof process.getuid==='function'&&s.uid===process.getuid()&&(s.mode&0o077)===0;
const sameFile=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
const TABLE='restore_product_role_mapping_v1';
const sqlSchema=`CREATE TABLE IF NOT EXISTS restore_product_role_mapping_v1(
 domain_id TEXT NOT NULL, owner_id TEXT NOT NULL, deployment_id TEXT NOT NULL, role_id TEXT NOT NULL, tenant TEXT NOT NULL,
 authority TEXT NOT NULL, subject TEXT NOT NULL, epoch INTEGER NOT NULL CHECK(epoch>0),
 PRIMARY KEY(domain_id,owner_id,deployment_id,role_id),
 UNIQUE(tenant,role_id), UNIQUE(authority,subject,epoch)
) STRICT`;
const rowMapping=r=>r&&exact({domainId:r.domain_id,ownerId:r.owner_id,deploymentId:r.deployment_id,roleId:r.role_id,tenant:r.tenant,
 authorityId:r.authority,subject:r.subject,ownerEpoch:r.epoch});

function retainedFile(file,dataDir){
 if(typeof file!=='string'||typeof dataDir!=='string'||!path.isAbsolute(file)||path.resolve(file)!==file||!path.isAbsolute(dataDir))no();
 const parent=path.dirname(file),productDir=fs.realpathSync(dataDir);
 if(fs.realpathSync(parent)!==parent||within(productDir,parent)||within(parent,productDir)||fs.realpathSync(file)!==file)no();
 const d=fs.lstatSync(parent),s=fs.lstatSync(file);
 if(!d.isDirectory()||!privateOwner(d)||!fs.statSync(productDir).isDirectory()||!s.isFile()||!privateOwner(s)||s.nlink!==1)no();
 return s;
}

// The caller supplies a current trusted, independent mapping decision,
// including explicit initial-bind approval (only if independently verified
// never bound), and the separate existing owner role-status proof. Nothing
// arrives from backup contents, user JSON, device leases or chat grants.
// The retained file must already be provisioned with the existing witness
// journal. A read-only attach never initializes or repairs missing records.
// Path disjointness is only a local safeguard; independently durable retention
// against whole-host rollback remains a deployment prerequisite.
export function createProductRestoreRoleMapping({file,dataDir,productOwnerAccount,resolveMappingApproval,isOpen}={}){
 if(typeof productOwnerAccount?.roleStatus!=='function'||typeof resolveMappingApproval!=='function'||typeof isOpen!=='function')no();
 const initial=retainedFile(file,dataDir);let held=false;
 const used=new WeakSet();
 function available(){
  if(held)return false;
  try{if(isOpen()!==true||!sameFile(initial,retainedFile(file,dataDir)))no();return true}
  catch{held=true;return false}
 }
 function approve(frame,action){
  if(!available()||!frame||typeof frame!=='object')return null;
  const x=resolveMappingApproval(frame,action);
  if(x instanceof Promise){void x.catch(()=>{});return null}
  return available()?exact(x):null;
 }
 function current(frame,action,roleFrame,ownerToken,b){
  if(!eq(b,approve(frame,action)))return false;
  const result=productOwnerAccount.roleStatus(roleFrame,ownerToken,b.roleId);
  return result?.domain==='PRODUCT_OWNER_ACCOUNT'&&result?.status==='OBSERVED'&&result.role?.status==='RECORDED'&&result.role.roleId===b.roleId&&
   eq(b,result.observation,product)&&eq(b,approve(frame,action))&&available();
 }
 function open(readOnly,work){
  if(!available())no();
  // Open only the already existing witness file; neither operation creates
  // that file or initializes its witness, even after loss.
  const db=new DatabaseSync(file,{readOnly});
  try{
   db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000');
   if(!available()||db.prepare('PRAGMA journal_mode').get().journal_mode!=='wal'||
    !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='restore_witness_intent' AND type='table'").get())no();
   return work(db);
  }finally{db.close()}
 }
 function head(j,b){
  const owner=select(b,tuple),view=j.inspect(owner);
  if(!view||view.intent!==null||!eq(view.head,owner,tuple)||!Number.isSafeInteger(view.head.revision)||view.head.revision<0||
   view.head.revision>16384||!hex(view.head.root)||(view.head.revision===0&&view.head.root!==emptyDeletionWitness(owner).root))no();
  return Object.freeze({...view.head});
 }
 function observe(db,b){return rowMapping(db.prepare(`SELECT * FROM ${TABLE} WHERE domain_id=? AND owner_id=? AND deployment_id=? AND role_id=?`).get(...product.map(k=>b[k]),b.roleId))}
 function answer(b,w){return Object.freeze({state:'mapped-only',binding:b,witness:Object.freeze(w)})}
 function checkSnapshot(db,b,check,expected=null){
  const journal=createDeletionWitnessJournal({db,verifyIndependentSetup:()=>false});
  const first=head(journal,b);
  if(expected&&!eq(first,expected,[...tuple,'revision','root']))no();
  if(!check()||!eq(b,observe(db,b)))no();
  const last=head(journal,b);
  if(!eq(first,last,[...tuple,'revision','root'])||!available())no();
  return answer(b,last);
 }
 function bind(frame,roleFrame,ownerToken){
  // A separate independently verified initial-bind decision is mandatory.
  // A role observation itself must never supply this decision.
  try{
   const b=approve(frame,'bind');if(!b||used.has(frame))return unavailable;
   const check=()=>current(frame,'bind',roleFrame,ownerToken,b);
   if(!check())return unavailable;
   used.add(frame);
   const w=open(false,db=>{
    db.exec('BEGIN IMMEDIATE');
    try{
     const journal=createDeletionWitnessJournal({db,verifyIndependentSetup:()=>false}),before=head(journal,b);
     if(!check())no();
     db.exec(sqlSchema);
     // No replace/update/rebind. Uniqueness protects both exact memory and
     // deletion scopes. A rejected transaction leaves no added record.
     const inserted=db.prepare(`INSERT INTO ${TABLE} VALUES (?,?,?,?,?,?,?,?)`).run(...fields.map(k=>b[k]));
     if(inserted.changes!==1)no();
     const out=checkSnapshot(db,b,check,before);
     db.exec('COMMIT');return out;
    }catch(err){try{db.exec('ROLLBACK')}catch{}throw err}
   });
   // Independent stores cannot commit atomically together; a late loss of
   // approval never gains visibility and the immutable mapping is not erased.
   return check()?w:unavailable;
  }catch{return unavailable}
 }
 function lookup(frame,roleFrame,ownerToken){
  try{
   const b=approve(frame,'lookup');if(!b)return unavailable;
   const check=()=>current(frame,'lookup',roleFrame,ownerToken,b);
   if(!check())return unavailable;
   return open(true,db=>checkSnapshot(db,b,check));
  }catch{return unavailable}
 }
 return Object.freeze({bind,lookup});
}
