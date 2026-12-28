// Durable local discussion/plan facts. No execution, approval, external receipt,
// trusted source or clock authority. Explicit host composition required; never
// mounted by normal runtime. Use a dedicated database, not a task fixture DB.
import {createHash} from 'node:crypto';
import {SqliteStorage} from './sqlite.js';

const MAX_TASKS=1000, MAX_STEPS=64, MAX_COMMANDS=128, MAX_CONTROL_ACKS=128, MAX_PLAN_BYTES=65536;
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
const uint=x=>Number.isSafeInteger(x)&&x>=0;
const positive=x=>uint(x)&&x>0;
const text=(x,max)=>typeof x==='string'&&x.trim().length>0&&x.length<=max;
const fail=code=>{throw Object.assign(new Error(code),{code})};
const require=(condition,code='INVALID_REQUEST')=>{if(!condition)fail(code)};
const shape=(x,keys)=>x&&Object.getPrototypeOf(x)===Object.prototype&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const freshScope=(raw)=>({tenant:raw.tenant,owner:raw.owner,role:raw.role});
const same=(a,b)=>a&&b&&a.tenant===b.tenant&&a.owner===b.owner&&a.role===b.role&&a.permissionEpoch===b.permissionEpoch;
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');

function planSteps(raw){
 require(Array.isArray(raw)&&raw.length>0&&raw.length<=MAX_STEPS);
 const steps=raw.map(s=>{
  require(shape(s,['stepId','title','dependsOn'])&&id(s.stepId)&&text(s.title,512)&&
   Array.isArray(s.dependsOn)&&s.dependsOn.length<=MAX_STEPS&&s.dependsOn.every(id)&&new Set(s.dependsOn).size===s.dependsOn.length);
  return {stepId:s.stepId,title:s.title,dependsOn:[...s.dependsOn]};
 });
 require(Buffer.byteLength(JSON.stringify(steps))<=MAX_PLAN_BYTES,'PLAN_CAPACITY');
 const map=new Map(steps.map(s=>[s.stepId,s]));require(map.size===steps.length,'DUPLICATE_STEP');
 const seen=new Set(),path=new Set();
 function visit(key){
  require(map.has(key),'UNKNOWN_DEPENDENCY');require(!path.has(key),'DEPENDENCY_CYCLE');
  if(seen.has(key))return;
  path.add(key);for(const d of map.get(key).dependsOn)visit(d);path.delete(key);seen.add(key);
 }
 for(const s of steps)visit(s.stepId);
 return steps;
}

export function createLocalDraftTaskFacts({dbPath,resolveAuthority}={}){
 require(typeof dbPath==='string'&&dbPath.length>0&&typeof resolveAuthority==='function','AUTHORITY_UNAVAILABLE');
 const storage=new SqliteStorage(dbPath),db=storage.db;
 let closed=false;
 try{
  db.exec('PRAGMA foreign_keys=ON');
  storage.transactionSync(()=>{
   db.exec(`CREATE TABLE IF NOT EXISTS local_draft_task_domain_v1(
     slot INTEGER PRIMARY KEY CHECK(slot=1), tenant TEXT NOT NULL, owner TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS local_draft_tasks_v1(
     tenant TEXT NOT NULL,owner TEXT NOT NULL,role TEXT NOT NULL,task_id TEXT NOT NULL,
     revision INTEGER NOT NULL,generation INTEGER NOT NULL,instruction_version INTEGER NOT NULL,
     control TEXT NOT NULL CHECK(control IN ('discussion','paused','cancelled')),
     goal TEXT NOT NULL,steps_json TEXT NOT NULL,PRIMARY KEY(tenant,owner,role,task_id));
    CREATE TABLE IF NOT EXISTS local_draft_task_commands_v1(
     tenant TEXT NOT NULL,owner TEXT NOT NULL,role TEXT NOT NULL,task_id TEXT NOT NULL,
     lane TEXT NOT NULL CHECK(lane IN ('ordinary','control','control_ack')),command_id TEXT NOT NULL,
     body_digest TEXT NOT NULL,committed_revision INTEGER NOT NULL,
     PRIMARY KEY(tenant,owner,role,task_id,lane,command_id),
     FOREIGN KEY(tenant,owner,role,task_id) REFERENCES local_draft_tasks_v1(tenant,owner,role,task_id));
   `);
  });
 }catch(e){storage.close();throw e}
 const scopeArgs=(a,taskId)=>[a.tenant,a.owner,a.role,taskId];
 function authority(frame,mode){
  require(!closed,'STORE_CLOSED');let a;
  try{a=resolveAuthority(frame)}catch{fail('AUTHORITY_UNAVAILABLE')}
  if(a instanceof Promise){void a.catch(()=>{});fail('AUTHORITY_UNAVAILABLE')}
  require(a&&typeof a.then!=='function'&&[a.tenant,a.owner,a.role].every(id)&&uint(a.permissionEpoch)&&a[mode]===true&&(mode!=='canManage'||a.canRead===true),'AUTHORITY_UNAVAILABLE');
  // Callback supplies the scope; raw frame and permissions are not persisted.
  return {...freshScope(a),permissionEpoch:a.permissionEpoch};
 }
 function domain(a,create){
  const row=db.prepare('SELECT tenant,owner FROM local_draft_task_domain_v1 WHERE slot=1').get();
  if(!row){
   require(create,'TASK_NOT_AVAILABLE');
   db.prepare('INSERT INTO local_draft_task_domain_v1 VALUES (1,?,?)').run(a.tenant,a.owner);
  }else require(row.tenant===a.tenant&&row.owner===a.owner,'TASK_NOT_AVAILABLE');
 }
 function row(a,taskId){
  return db.prepare('SELECT task_id,revision,generation,instruction_version,control,goal,steps_json FROM local_draft_tasks_v1 WHERE tenant=? AND owner=? AND role=? AND task_id=?').get(...scopeArgs(a,taskId));
 }
 function view(a,r){
  require(r,'TASK_NOT_AVAILABLE');
  // The API returns the durable state, not an acceptance or execution result.
  return {scope:freshScope(a),taskId:r.task_id,revision:r.revision,generation:r.generation,instructionVersion:r.instruction_version,control:r.control,goal:r.goal,steps:JSON.parse(r.steps_json)};
 }
 function command(a,taskId,lane,commandId,hash){
  const prior=db.prepare('SELECT body_digest,committed_revision FROM local_draft_task_commands_v1 WHERE tenant=? AND owner=? AND role=? AND task_id=? AND lane=? AND command_id=?')
   .get(...scopeArgs(a,taskId),lane,commandId);
  if(prior)require(prior.body_digest===hash,'COMMAND_CONFLICT');
  return prior??null;
 }
 function record(a,taskId,lane,commandId,hash,revision){
  db.prepare('INSERT INTO local_draft_task_commands_v1 VALUES (?,?,?,?,?,?,?,?)')
   .run(...scopeArgs(a,taskId),lane,commandId,hash,revision);
 }
 function ordinaryCapacity(a,taskId){
  const n=db.prepare("SELECT count(*) n FROM local_draft_task_commands_v1 WHERE tenant=? AND owner=? AND role=? AND task_id=? AND lane='ordinary'")
   .get(...scopeArgs(a,taskId)).n;
  require(n<MAX_COMMANDS,'COMMAND_CAPACITY');
 }
 function managed(frame,fn){
  // All writes, including first-domain pinning and command audit, are atomic.
  // This checks current local host-supplied scope; it grants no new authority.
  require(!closed,'STORE_CLOSED');
  return storage.transactionSync(()=>{
   const a=authority(frame,'canManage'),result=fn(a);
   require(same(a,authority(frame,'canManage')),'AUTHORITY_CHANGED');
   return result;
  });
 }
 const outcome=(a,r,status,committedRevision=null)=>({
  result:status,committedRevision,task:view(a,r)
 });
 function createDiscussion(frame,p){
  require(shape(p,['taskId','commandId','goal'])&&id(p.taskId)&&id(p.commandId)&&text(p.goal,4096));
  const hash=digest(['createDiscussion',p.taskId,p.commandId,p.goal]);
  return managed(frame,a=>{
   domain(a,true);const existing=row(a,p.taskId);
   if(existing){
    const prior=command(a,p.taskId,'ordinary',p.commandId,hash);
    require(prior,'TASK_ALREADY_EXISTS');
    return outcome(a,existing,'DUPLICATE',prior.committed_revision);
   }
   require(db.prepare('SELECT count(*) n FROM local_draft_tasks_v1').get().n<MAX_TASKS,'TASK_CAPACITY');
   db.prepare(`INSERT INTO local_draft_tasks_v1 VALUES (?,?,?,?,1,1,1,'discussion',?,'[]')`).run(...scopeArgs(a,p.taskId),p.goal);
   record(a,p.taskId,'ordinary',p.commandId,hash,1);
   return outcome(a,row(a,p.taskId),'COMMITTED',1);
  });
 }
 function savePlan(frame,p){
  require(shape(p,['taskId','commandId','expectedRevision','steps'])&&id(p.taskId)&&id(p.commandId)&&positive(p.expectedRevision));
  const steps=planSteps(p.steps);
  const hash=digest(['savePlan',p.taskId,p.commandId,p.expectedRevision,steps]);
  return managed(frame,a=>{
   domain(a,false);let r=row(a,p.taskId);require(r,'TASK_NOT_AVAILABLE');
   const prior=command(a,p.taskId,'ordinary',p.commandId,hash);
   if(prior)return outcome(a,r,'DUPLICATE',prior.committed_revision);
   require(r.control==='discussion','TASK_NOT_EDITABLE');
   require(r.revision===p.expectedRevision,'REVISION_CONFLICT');
   ordinaryCapacity(a,p.taskId);
   const old=JSON.parse(r.steps_json);
   const samePlan=JSON.stringify(old.map(({stepId,title,dependsOn})=>({stepId,title,dependsOn})))===JSON.stringify(steps);
   if(samePlan){
    // Bounded command acknowledgement; no fictional state revision.
    record(a,p.taskId,'ordinary',p.commandId,hash,r.revision);
    return outcome(a,r,'NO_CHANGE',r.revision);
   }
   // A new instruction version invalidates all old plan facts as a unit.
   // Use its positive monotonic version for every new draft step, including
   // removed/re-added step IDs; no reuse of an earlier step revision.
   const newVersion=r.instruction_version+(old.length?1:0),newRevision=r.revision+1;
   require(positive(newVersion)&&positive(newRevision),'REVISION_CAPACITY');
   const revised=steps.map(s=>({...s,revision:newVersion,status:'waiting'}));
   db.prepare(`UPDATE local_draft_tasks_v1 SET revision=?,instruction_version=?,steps_json=? WHERE tenant=? AND owner=? AND role=? AND task_id=?`)
    .run(newRevision,newVersion,JSON.stringify(revised),...scopeArgs(a,p.taskId));
   record(a,p.taskId,'ordinary',p.commandId,hash,newRevision);
   return outcome(a,row(a,p.taskId),'COMMITTED',newRevision);
  });
 }
 function stop(frame,p,target){
  require(shape(p,['taskId','commandId'])&&id(p.taskId)&&id(p.commandId));
  const hash=digest([target,p.taskId,p.commandId]);
  return managed(frame,a=>{
   domain(a,false);const r=row(a,p.taskId);require(r,'TASK_NOT_AVAILABLE');
   // Actual transitions and no-change acknowledgements share control command
   // identity, but have independent bounded storage. We can truthfully replay
   // an acknowledged pause after a later cancel without weakening the state.
   const prior=command(a,p.taskId,'control',p.commandId,hash)??command(a,p.taskId,'control_ack',p.commandId,hash);
   if(prior)return outcome(a,r,'DUPLICATE',prior.committed_revision);
   if(r.control===target||r.control==='cancelled'){
    const n=db.prepare("SELECT count(*) n FROM local_draft_task_commands_v1 WHERE tenant=? AND owner=? AND role=? AND task_id=? AND lane='control_ack'")
     .get(...scopeArgs(a,p.taskId)).n;
    if(n>=MAX_CONTROL_ACKS)return {...outcome(a,r,'NO_CHANGE_UNACKNOWLEDGED'),reason:'CONTROL_ACK_CAPACITY'};
    record(a,p.taskId,'control_ack',p.commandId,hash,r.revision);
    return outcome(a,r,'NO_CHANGE',r.revision);
   }
   // No resume or reopen. At most two actual transitions (pause then cancel),
   // reserved separately from both ordinary and no-change acknowledgement lanes.
   const revision=r.revision+1,generation=r.generation+1;
   require(positive(revision)&&positive(generation),'REVISION_CAPACITY');
   db.prepare('UPDATE local_draft_tasks_v1 SET revision=?,generation=?,control=? WHERE tenant=? AND owner=? AND role=? AND task_id=?')
    .run(revision,generation,target,...scopeArgs(a,p.taskId));
   record(a,p.taskId,'control',p.commandId,hash,revision);
   return outcome(a,row(a,p.taskId),'COMMITTED',revision);
  });
 }
 function getTask(frame,taskId){
  require(id(taskId));
  const a=authority(frame,'canRead');domain(a,false);const r=row(a,taskId);
  require(same(a,authority(frame,'canRead')),'AUTHORITY_CHANGED');
  return view(a,r);
 }
 // A single SQLite read snapshot avoids pinning a new owner domain merely
 // to inspect capacity. The shared capacity bit is sufficient for a prompt;
 // no other role's task count, identity or content is returned.
 function getCapacity(frame){
  const a=authority(frame,'canRead');
  const current=db.prepare(`SELECT d.slot,d.tenant,d.owner,
   (SELECT count(*) FROM local_draft_tasks_v1) AS n
   FROM (SELECT 1 AS slot) AS slot LEFT JOIN local_draft_task_domain_v1 AS d USING(slot)`).get();
  require(current.slot===null?current.n===0:current.tenant===a.tenant&&current.owner===a.owner,'TASK_NOT_AVAILABLE');
  require(same(a,authority(frame,'canRead')),'AUTHORITY_CHANGED');
  return {state:current.n>=MAX_TASKS?'FULL':'AVAILABLE',limit:MAX_TASKS,
   exportMode:'SELECTED_DRAFT_ONLY',manualDeletion:'HOLD'};
 }
 // An authorized local caller may explicitly request a portable read-only
 // representation of one committed draft. No I/O/output destination, receipt,
 // restore capability, command ledger or identity claim is included.
 // This does not publish a client endpoint or establish a user action.
 function exportDraft(frame,taskId){
  require(id(taskId));
  const a=authority(frame,'canManage');domain(a,false);
  const {scope,...draft}=view(a,row(a,taskId));
  const serialized=JSON.stringify({format:'elyu-local-draft-export',version:1,restoreSupported:false,draft});
  require(same(a,authority(frame,'canManage')),'AUTHORITY_CHANGED');
  return serialized;
 }
 function resolveObservationScope(frame,taskId){
  require(id(taskId));
  const a=authority(frame,'canRead');domain(a,false);
  return {...freshScope(a),taskId,permissionEpoch:a.permissionEpoch};
 }
 function close(){if(!closed){closed=true;storage.close()}}
 return Object.freeze({createDiscussion,savePlan,pause:(f,p)=>stop(f,p,'paused'),cancel:(f,p)=>stop(f,p,'cancelled'),getTask,getCapacity,exportDraft,resolveObservationScope,close});
}
