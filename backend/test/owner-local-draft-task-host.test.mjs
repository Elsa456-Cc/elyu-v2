import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createRuntime} from '../server/node/runtime.js';
import {createOwnerLocalDraftTaskHost} from '../server/node/owner-local-draft-task-host.js';

const config={AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false'};
const logger={error(){}};
const scope=Object.freeze({domainId:'synthetic-domain',deploymentId:'synthetic-deployment',roleId:'synthetic-role-a'});
const roleB='synthetic-role-b',deviceA='synthetic-device-a',deviceB='synthetic-device-b',taskId='ordinary-draft';
const temp=async fn=>{const dir=mkdtempSync(join(tmpdir(),'elyu-task-host-'));try{await fn(dir)}finally{rmSync(dir,{recursive:true,force:true})}};
const password=()=>randomBytes(24).toString('base64url');
function fixture(){
 const decisions=new WeakMap(),approvals=new WeakMap(),changes=new WeakMap();let open=true;
 const frame=(action,intent=null,roleId=scope.roleId,deviceId=deviceA)=>{const f=Object.freeze({});decisions.set(f,{action,intent,roleId,deviceId});return f};
 const find=(f,a,i)=>{const d=decisions.get(f);return open&&d?.action===a&&d.intent===i?d:null};
 const runtimeOptions={resolveLocalAdministrator(f,a,i){const d=find(f,a,i);return d?scope:null},
  resolveLocalOwnerHandoff(f,a,i){const d=find(f,a,i);return d?{...scope,roleId:d.roleId}:null},
  resolveLocalDeviceHandoff(f,a,i){const d=find(f,a,i);return d?{domainId:scope.domainId,deploymentId:scope.deploymentId,deviceId:d.deviceId}:null},
  enableLocalOwnerClaimCodes:true,enableLocalOwnerRecoveryCodes:true,enableLocalProductSessions:true,productSessionClock:()=>1000000};
 const resolveTaskApproval=(f,a)=>{const pending=changes.get(f);if(pending&&--pending.remaining===0){const d=approvals.get(f);if(d)approvals.set(f,Object.freeze({...d,permissionEpoch:d.permissionEpoch+1}));changes.delete(f)}const d=approvals.get(f);return open&&d?.action===a?d:null};
 function approve(action,{ownerId,sessionToken,deviceToken,roleId=scope.roleId,deviceId=deviceA,task=taskId,epoch=1,canManage=action!=='getTask'},command=null){
  const f=Object.freeze({});approvals.set(f,Object.freeze({action,domainId:scope.domainId,ownerId,deploymentId:scope.deploymentId,
   roleId,deviceId,tenant:'synthetic-task-tenant',taskId:task,permissionEpoch:epoch,canRead:true,canManage,roleFrame:frame('roleStatus',null,roleId),
   deviceFrame:frame('deviceStatus',null,roleId,deviceId),sessionToken,deviceToken,command}));return f;
 }
 return {frame,runtimeOptions,resolveTaskApproval,approve,changeEpochAt(f,remaining){changes.set(f,{remaining})},withdraw(f){approvals.delete(f)},stop(){open=false}};
}
function openRuntime(dir,f){return createRuntime(config,{dataDir:dir,logger,...f.runtimeOptions})}
function openHost(dir,f,runtime){return createOwnerLocalDraftTaskHost({runtime,dataDir:dir,isolated:true,resolveTaskApproval:f.resolveTaskApproval,isOpen:()=>true})}
async function enrollment(r,f,p){
 const a=r.localProductOwnerAccount,proposal=a.start(f.frame('start'));
 assert.equal(proposal.status,'PENDING_OWNER_CONFIRMATION');
 const owner=await a.confirmRegistration(f.frame('confirmRegistration',proposal.intent),proposal.intent,p,p,proposal.claimCode);
 assert.equal(owner.status,'RECORDED');const session=await a.signIn(f.frame('signIn'),p);
 assert.equal(session.status,'SESSION_ACTIVE');return {ownerId:owner.observation.ownerId,sessionToken:session.sessionToken};
}
function pair(r,f,owner,deviceId){
 const result=r.localProductOwnerAccount.pairDevice(f.frame('pairDevice',null,scope.roleId,deviceId),owner.sessionToken,deviceId);
 assert.equal(result.status,'DEVICE_LEASE_ACTIVE');return {...owner,deviceId,deviceToken:result.deviceToken};
}
const held=result=>{assert.equal(result.status,'UNKNOWN');assert.equal(result.currentUse,'HOLD');assert.equal(result.taskExecutionAuthority,'UNVERIFIED');assert.equal(result.externalReceiptAuthority,'UNVERIFIED');assert.equal(result.result,undefined)};
const recorded=result=>{assert.equal(result.status,'RECORDED');assert.equal(result.currentUse,'HOLD');assert.equal(result.taskExecutionAuthority,'UNVERIFIED');assert.equal(result.externalReceiptAuthority,'UNVERIFIED');return result.result};

test('explicit separate task consent stays mandatory and normal startup has no draft task host or database',()=>temp(async dir=>{
 const f=fixture();let r=openRuntime(dir,f),h;
 try{
  const file=join(dir,'local-draft-task-facts.sqlite');assert.equal(r.localDraftTaskHost,undefined);assert.equal(existsSync(file),false);
  assert.throws(()=>createOwnerLocalDraftTaskHost({runtime:r,dataDir:dir,isolated:false,resolveTaskApproval:f.resolveTaskApproval,isOpen:()=>true}),/ISOLATED_DRAFT_TASK_HOST_REQUIRED/);
  h=openHost(dir,f,r);held(h.getTask(Object.freeze({})));assert.equal(existsSync(file),false);
  const p=password(),owner=await enrollment(r,f,p),dev=pair(r,f,owner,deviceA);
  // Owner role/device records alone cannot access or create a task.
  held(h.createDiscussion(Object.freeze({})));assert.equal(existsSync(file),false);
  const read=f.approve('getTask',dev);held(h.getTask(read));assert.equal(existsSync(file),false);
  const approved=f.approve('createDiscussion',dev,{taskId,commandId:'record',goal:'An ordinary local draft'});
  const d=recorded(h.createDiscussion(approved));assert.equal(d.result,'COMMITTED');assert.equal(d.task.control,'discussion');assert.equal(existsSync(file),true);
  held(h.pause(read));assert.deepEqual(recorded(h.getTask(read)),d.task);
  for(const absent of ['execute','resume','nextReady','claimOperation','dispatch','recordReceipt'])assert.equal(h[absent],undefined);
 }finally{h?.close();await r.close()}
}));

test('real owner and paired devices use independent task approvals for ordinary plan controls, reopen and withdrawal',()=>temp(async dir=>{
 const f=fixture(),p=password();let r=openRuntime(dir,f),h;
 try{
  const owner=await enrollment(r,f,p),a=pair(r,f,owner,deviceA),b=pair(r,f,owner,deviceB);
  const role=await r.localProductOwnerAccount.createRole(roleB,p);assert.equal(role.status,'RECORDED');
  const secondary={...b,roleId:roleB};h=openHost(dir,f,r);
  const add=f.approve('createDiscussion',a,{taskId,commandId:'create',goal:'First owned draft'});
  const first=recorded(h.createDiscussion(add));assert.equal(first.task.goal,'First owned draft');
  const addOther=f.approve('createDiscussion',secondary,{taskId,commandId:'create',goal:'Separately approved role draft'});
  const other=recorded(h.createDiscussion(addOther));assert.equal(other.task.goal,'Separately approved role draft');
  const plan=f.approve('savePlan',a,{taskId,commandId:'plan',expectedRevision:first.task.revision,steps:[{stepId:'draft-one',title:'Plain draft',dependsOn:[]}]});
  const planned=recorded(h.savePlan(plan));assert.equal(planned.task.control,'discussion');assert.equal(planned.task.steps[0].status,'waiting');
  let readA=f.approve('getTask',a),readB=f.approve('getTask',secondary);
  assert.deepEqual(recorded(h.getTask(readA)),planned.task);assert.deepEqual(recorded(h.getTask(readB)),other.task);
  // Restart actual account runtime + dedicated draft DB, preserving records.
  h.close();await r.close();r=openRuntime(dir,f);h=openHost(dir,f,r);
  assert.deepEqual(recorded(h.getTask(readA)),planned.task);assert.deepEqual(recorded(h.getTask(readB)),other.task);
  const pause=f.approve('pause',a,{taskId,commandId:'pause'});const paused=recorded(h.pause(pause));assert.equal(paused.task.control,'paused');
  assert.equal(recorded(h.pause(pause)).result,'DUPLICATE');
  f.withdraw(readA);f.withdraw(pause);held(h.getTask(readA));held(h.pause(pause));
  assert.deepEqual(recorded(h.getTask(readB)),other.task);
  // The old approved device is revoked normally by the real account path.
  readA=f.approve('getTask',a);const cancel=f.approve('cancel',a,{taskId,commandId:'cancel'});
  assert.deepEqual(recorded(h.getTask(readA)),paused.task);
  assert.equal(r.localProductOwnerAccount.unpairDevice(f.frame('unpairDevice',null,scope.roleId,deviceA),a.sessionToken,deviceA).status,'DEVICE_LEASE_CLOSED');
  held(h.getTask(readA));held(h.cancel(cancel));assert.deepEqual(recorded(h.getTask(readB)),other.task);
  // Another actual current device may access that first role only after a
  // fresh, separate exact task approval; no inherited conversation authority.
  const readReplacement=f.approve('getTask',{...b,epoch:2});assert.deepEqual(recorded(h.getTask(readReplacement)),paused.task);
  const freshCancel=f.approve('cancel',{...b,epoch:2},{taskId,commandId:'cancel'});
  const cancelled=recorded(h.cancel(freshCancel));assert.equal(cancelled.task.control,'cancelled');
  assert.deepEqual(recorded(h.getTask(readB)),other.task);
 }finally{h?.close();await r.close()}
}));


test('ordinary task permission revision changes roll back before commit or withhold stale committed handoff',()=>temp(async dir=>{
 const f=fixture(),p=password(),r=openRuntime(dir,f);let h;
 try{
  const owner=await enrollment(r,f,p),a=pair(r,f,owner,deviceA);h=openHost(dir,f,r);
  const first=recorded(h.createDiscussion(f.approve('createDiscussion',a,{taskId,commandId:'create',goal:'Independent draft'}))).task;
  const pending=f.approve('pause',a,{taskId,commandId:'pause'});
  // Existing store rechecks approval before commit. Current task authority
  // changes while the prior decision is still completing; no stale write.
  f.changeEpochAt(pending,6);held(h.pause(pending));
  const before=recorded(h.getTask(f.approve('getTask',{...a,epoch:2})));assert.deepEqual(before,first);
  // A change at the internal handoff boundary cannot make a committed fact
  // look as if it never occurred; withhold the stale response, then a new
  // explicit current read observes what actually committed.
  const next=f.approve('pause',{...a,epoch:2},{taskId,commandId:'pause'});f.changeEpochAt(next,8);held(h.pause(next));
  const after=recorded(h.getTask(f.approve('getTask',{...a,epoch:3})));assert.equal(after.control,'paused');assert.equal(after.revision,first.revision+1);
 }finally{h?.close();await r.close()}
}));

 test('approved ordinary draft conflicts and cancelled editing give exact local feedback without new write',()=>temp(async dir=>{
 const f=fixture(),p=password(),r=openRuntime(dir,f);let h;try{
  const owner=await enrollment(r,f,p),a=pair(r,f,owner,deviceA),b=pair(r,f,owner,deviceB);h=openHost(dir,f,r);
  const first=recorded(h.createDiscussion(f.approve('createDiscussion',a,{taskId,commandId:'create',goal:'Independent draft'}))).task;
  const good=f.approve('savePlan',a,{taskId,commandId:'good',expectedRevision:first.revision,steps:[{stepId:'s1',title:'First',dependsOn:[]}]});const plan=recorded(h.savePlan(good)).task;
  const stale=f.approve('savePlan',b,{taskId,commandId:'stale',expectedRevision:first.revision,steps:[{stepId:'s2',title:'Second',dependsOn:[]}]});
  const conflict=h.savePlan(stale);assert.equal(conflict.status,'REJECTED_NOT_RECORDED');assert.equal(conflict.reason,'REVISION_CONFLICT');assert.equal(conflict.next,'READ_CURRENT_TASK');assert.equal(conflict.automaticRetry,false);assert.deepEqual(recorded(h.getTask(f.approve('getTask',a))),plan);
  const bad=f.approve('savePlan',b,{taskId,commandId:'bad',expectedRevision:plan.revision,steps:[{stepId:'s2',title:'Cycle',dependsOn:['s2']}]});const rejected=h.savePlan(bad);assert.equal(rejected.reason,'DEPENDENCY_CYCLE');assert.equal(rejected.next,'REVIEW_PLAN');
  const cancelled=recorded(h.cancel(f.approve('cancel',a,{taskId,commandId:'cancel'}))).task;const edited=h.savePlan(f.approve('savePlan',b,{taskId,commandId:'after',expectedRevision:cancelled.revision,steps:[{stepId:'s3',title:'Not allowed',dependsOn:[]}]}));assert.equal(edited.reason,'TASK_NOT_EDITABLE');assert.equal(edited.next,'READ_CURRENT_TASK');assert.deepEqual(recorded(h.getTask(f.approve('getTask',a))),cancelled);
  f.withdraw(stale);held(h.savePlan(stale));
 }finally{h?.close();await r.close()}
}));
