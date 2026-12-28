import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {SqliteStorage} from './sqlite.js';
import {isVerifiedOfficialRelease} from './release-proof.js';

// A private installer-owned, immutable binding; not a new owner account,
// device credential or grant. The ordinary server never constructs this source.
// The trusted installer must provision an independent protected directory and
// supply fresh, explicit installation/resume approval plus actual verification.
const keys=['domainId','deploymentId','roleId'];
const spentBindFrames=new WeakSet();
const columns=['slot','domain_id','deployment_id','role_id','release_build','release_sha'];
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const exact=x=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k)&&id(x[k]))?Object.freeze(Object.fromEntries(keys.map(k=>[k,x[k]]))):null;
const same=(a,b)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const unavailable=()=>Error('OWNER_INSTALLATION_RECORD_UNAVAILABLE');
const within=(parent,child)=>{const relative=path.relative(parent,child);return relative===''||(!path.isAbsolute(relative)&&relative!=='..'&&!relative.startsWith('..'+path.sep))};
const uid=()=>typeof process.getuid==='function'?process.getuid():null;
const privateOwned=stat=>uid()!==null&&stat.uid===uid()&&(stat.mode&0o077)===0;
function validateLocation(file,dataDir){
 // Self-hosted Linux only; product storage and its ordinary restoration root
 // must be disjoint from the authority directory. Neither route nor config
 // strings create the directory or a default authority location.
 if(typeof file!=='string'||typeof dataDir!=='string'||!path.isAbsolute(file)||path.resolve(file)!==file||!path.isAbsolute(dataDir))throw unavailable();
 const parent=path.dirname(file), product=fs.realpathSync(dataDir);
 if(fs.realpathSync(parent)!==parent||within(product,parent)||within(parent,product))throw unavailable();
 const stat=fs.lstatSync(parent);
 if(!stat.isDirectory()||!privateOwned(stat)||!fs.statSync(product).isDirectory())throw unavailable();
}
function inspectFile(file){
 const stat=fs.lstatSync(file);
 if(!stat.isFile()||!privateOwned(stat)||stat.nlink!==1)throw unavailable();
 return stat;
}
function sameFile(a,b){return a.dev===b.dev&&a.ino===b.ino}
function context({file,dataDir,releaseVerifier,verifiedRelease,resolveInstallerApproval,isOpen,frame}={}){
 if(!isVerifiedOfficialRelease(releaseVerifier,verifiedRelease)||typeof resolveInstallerApproval!=='function'||typeof isOpen!=='function'||typeof frame!=='object'||!frame)throw unavailable();
 const checkLocation=()=>validateLocation(file,dataDir);
 const approve=action=>{
  if(isOpen()!==true||!isVerifiedOfficialRelease(releaseVerifier,verifiedRelease))return null;
  const raw=resolveInstallerApproval(frame,action,null);
  if(raw instanceof Promise){void raw.catch(()=>{});return null}
  return isOpen()===true?exact(raw):null;
 };
 const expected=(action)=>{
  checkLocation();const selected=approve(action);
  if(!selected)throw unavailable();
  return selected;
 };
 function read(){
  checkLocation();
  const initial=inspectFile(file);
  const db=new DatabaseSync(file,{readOnly:true});
  try{
   if(db.prepare('PRAGMA user_version').get().user_version!==1)throw unavailable();
   const objects=db.prepare("SELECT name,type FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").all();
   if(objects.length!==1||objects[0].name!=='owner_installation_v1'||objects[0].type!=='table')throw unavailable();
   const names=db.prepare('PRAGMA table_info(owner_installation_v1)').all().map(row=>row.name);
   if(names.length!==columns.length||!names.every((name,i)=>name===columns[i]))throw unavailable();
   const rows=db.prepare('SELECT slot,domain_id,deployment_id,role_id,release_build,release_sha FROM owner_installation_v1 LIMIT 2').all();
   const row=rows[0];
   if(rows.length!==1||row.slot!==1||row.release_build!==verifiedRelease.build||row.release_sha!==verifiedRelease.sha256)throw unavailable();
   const scope=exact({domainId:row.domain_id,deploymentId:row.deployment_id,roleId:row.role_id});
   if(!scope||!sameFile(initial,inspectFile(file)))throw unavailable();
   return {scope,file:initial};
  }finally{db.close()}
 }
 function handle(action){
  const approved=expected(action),record=read();
  if(!same(approved,record.scope)||!same(approved,approve(action)))throw unavailable();
  let held=false;
  return Object.freeze({scope:record.scope,resolveInstallation(){
   // Missing/replaced/changed record or withdrawn approval terminally holds this
   // attachment. Explicitly resume with independent current approval, never
   // revive a stale attachment by copying a backup back into place.
   if(held)return null;
   try{
    if(!same(record.scope,expected(action)))throw unavailable();
    const now=read();
    if(!same(record.scope,now.scope)||!sameFile(record.file,now.file)||!same(record.scope,approve(action)))throw unavailable();
    return Object.freeze({scope:record.scope,verifiedRelease});
   }catch{held=true;return null}
  }});
 }
 return {file,frame,verifiedRelease,expected,approve,handle};
}
export function initializeOwnerInstallationRecord(options){
 // Only explicit independently approved first installation can allocate this
 // file. Existing or partial files are held, never overwritten/migrated/reset.
 try{
  const x=context(options),approved=x.expected('bindInstallation');
  if(spentBindFrames.has(x.frame))throw unavailable();
  spentBindFrames.add(x.frame);
  const fd=fs.openSync(x.file,'wx',0o600);fs.closeSync(fd);
  inspectFile(x.file);
  const store=new SqliteStorage(x.file);
  try{
   store.transactionSync(()=>{
    const objects=store.sql.exec("SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").toArray();
    if(objects.length||!same(approved,x.approve('bindInstallation')))throw unavailable();
    store.sql.exec(`CREATE TABLE owner_installation_v1 (
      slot INTEGER PRIMARY KEY CHECK(slot=1), domain_id TEXT NOT NULL,
      deployment_id TEXT NOT NULL, role_id TEXT NOT NULL,
      release_build TEXT NOT NULL, release_sha TEXT NOT NULL
     ) STRICT`);
    store.sql.exec('INSERT INTO owner_installation_v1 VALUES(1,?,?,?,?,?)',approved.domainId,approved.deploymentId,approved.roleId,x.verifiedRelease.build,x.verifiedRelease.sha256);
    if(!same(approved,x.approve('bindInstallation')))throw unavailable();
   });
  }finally{store.close()}
  return x.handle('bindInstallation');
 }catch{throw unavailable()}
}
// Normal reopen is read-only and requires an independently approved resume and
// a freshly verified matching release result. It cannot create the file.
export function openOwnerInstallationRecord(options){
 try{return context(options).handle('resumeInstallation')}catch{throw unavailable()}
}
