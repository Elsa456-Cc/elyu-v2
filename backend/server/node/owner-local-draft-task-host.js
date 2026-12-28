// Explicit isolated product-owner composition of existing LOCAL draft facts.
// Local owner/account/device records only constrain an independent exact task
// approval; none can create task consent. No execution, budget, scheduler,
// provider/push, chat grant, receipt, restore authority or public endpoint.
import {lstatSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {createLocalDraftTaskFacts} from './local-draft-task-facts.js';

const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const object=x=>x&&typeof x==='object'&&!Array.isArray(x);
const exact=(x,keys)=>object(x)&&Object.getPrototypeOf(x)===Object.prototype&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const validEpoch=x=>Number.isSafeInteger(x)&&x>=0;
const scopes=['domainId','ownerId','deploymentId','roleId','deviceId','tenant','taskId'];
const fields=['action',...scopes,'permissionEpoch','canRead','canManage','roleFrame','deviceFrame','sessionToken','deviceToken','command'];
const supported=new Set(['createDiscussion','savePlan','pause','cancel','getTask']);
const commandKeys={createDiscussion:['taskId','commandId','goal'],savePlan:['taskId','commandId','expectedRevision','steps'],pause:['taskId','commandId'],cancel:['taskId','commandId']};
const held=()=>({status:'UNKNOWN',currentUse:'HOLD',taskExecutionAuthority:'UNVERIFIED',externalReceiptAuthority:'UNVERIFIED'});
// Only locally generated business validation after exact current approval.
// Never reveal missing/foreign tasks, authority failures or raw storage errors.
const rejectedNext=Object.freeze({REVISION_CONFLICT:'READ_CURRENT_TASK',TASK_NOT_EDITABLE:'READ_CURRENT_TASK',TASK_CAPACITY:'CHECK_LOCAL_CAPACITY',PLAN_CAPACITY:'REVIEW_PLAN',COMMAND_CAPACITY:'CHECK_LOCAL_CAPACITY',INVALID_REQUEST:'REVIEW_INPUT',DUPLICATE_STEP:'REVIEW_PLAN',UNKNOWN_DEPENDENCY:'REVIEW_PLAN',DEPENDENCY_CYCLE:'REVIEW_PLAN'});
const same=(a,b)=>!!a&&!!b&&fields.filter(k=>k!=='command').every(k=>a[k]===b[k])&&JSON.stringify(a.command)===JSON.stringify(b.command);
const matchesOwner=(scope,row)=>['domainId','ownerId','deploymentId'].every(k=>typeof row?.[k]==='string'&&row[k]===scope[k]);
const token=x=>typeof x==='string'&&/^(?:[A-Za-z0-9_-]){1,100}$/.test(x);

function approvedSnapshot(value,action){
 if(!exact(value,fields)||value.action!==action||!supported.has(action)||!scopes.every(k=>id(value[k]))||!validEpoch(value.permissionEpoch)||
    value.canRead!==true||typeof value.canManage!=='boolean'||(action!=='getTask'&&value.canManage!==true)||
    !object(value.roleFrame)||!object(value.deviceFrame)||!token(value.sessionToken)||!token(value.deviceToken))return null;
 let command=null;
 if(action==='getTask'){if(value.command!==null)return null}
 else {
  if(!exact(value.command,commandKeys[action])||value.command.taskId!==value.taskId||!id(value.command.commandId))return null;
  // Existing draft store is the sole authority on validation, plan constraints,
  // capacities, deduplication and permitted transitions. Clone only the exact
  // approved data for this operation, never a client's unsolicited arguments.
  command=structuredClone(value.command);
  if(Buffer.byteLength(JSON.stringify(command))>65536*2)return null;
 }
 return Object.freeze({...value,command});
}

export function createOwnerLocalDraftTaskHost({runtime,dataDir,resolveTaskApproval,isOpen,isolated}={}){
 const account=runtime?.localProductOwnerAccount;
 const isolatedRuntime=()=>runtime?.env?.PRIVATE_TEST==='true'&&runtime.env.ELYU_DEPLOYMENT_MODE!=='true'&&!runtime.env.PUBLIC_ORIGIN;
 if(isolated!==true||!isolatedRuntime()||typeof runtime?.ready!=='function'||typeof account?.roleStatus!=='function'||typeof account?.deviceStatus!=='function'||
    typeof dataDir!=='string'||typeof resolveTaskApproval!=='function'||typeof isOpen!=='function')throw Error('ISOLATED_DRAFT_TASK_HOST_REQUIRED');
 let closed=false,store=null,working=false;
 const frames=new WeakMap();
 const live=()=>!closed&&isolatedRuntime()&&runtime.ready()===true&&isOpen()===true;
 function select(approval,action){
  try{
   if(!live()||!object(approval))return null;
   const raw=resolveTaskApproval(approval,action);
   if(raw instanceof Promise){void raw.catch(()=>{});return null}
   return live()?approvedSnapshot(raw,action):null;
  }catch{return null}
 }
 function current(approval,action,selected){
  try{
   if(!same(selected,select(approval,action)))return false;
   // OBSERVED membership and device-status records are checks only. This host
   // does not treat them as independent task consent or execution grants.
   const role=account.roleStatus(selected.roleFrame,selected.sessionToken,selected.roleId);
   if(role?.status!=='OBSERVED'||role.role?.status!=='RECORDED'||role.role.roleId!==selected.roleId||!matchesOwner(selected,role.observation))return false;
   const device=account.deviceStatus(selected.deviceFrame,selected.sessionToken,selected.deviceId,selected.deviceToken);
   return device?.status==='OBSERVED'&&device.device?.state==='ACTIVE'&&device.device.deviceId===selected.deviceId&&matchesOwner(selected,device.observation)&&same(selected,select(approval,action));
  }catch{return false}
 }
 function openStore(create){
  if(store)return store;
  // Same dedicated local-draft storage as the existing draft facts module.
  // A held approval cannot create it. Never use the account/fixture database.
  const dir=realpathSync(dataDir),st=lstatSync(dir);
  if(!st.isDirectory()||(st.mode&0o077)!==0)throw Error('DRAFT_TASK_PRIVATE_DIRECTORY_REQUIRED');
  const dbPath=join(dir,'local-draft-task-facts.sqlite');
  try{if(!lstatSync(dbPath).isFile())throw Error('DRAFT_TASK_PRIVATE_STORE_REQUIRED')}catch(e){if(e?.code!=='ENOENT'||!create)throw e}
  store=createLocalDraftTaskFacts({dbPath,resolveAuthority(frame){
   const a=frames.get(frame);if(!a||!current(a.approval,a.action,a.selected))return null;
   const s=a.selected;
   return {tenant:s.tenant,owner:s.ownerId,role:s.roleId,permissionEpoch:s.permissionEpoch,canRead:true,canManage:s.canManage};
  }});
  return store;
 }
 function submit(approval,action){
  if(working)return held();working=true;
  const frame=Object.freeze({});
  try{
   const selected=select(approval,action);
   if(!selected||!current(approval,action,selected))return held();
   frames.set(frame,{approval,action,selected});
   const facts=openStore(action==='createDiscussion');
   let result;
   try{result=action==='getTask'?facts.getTask(frame,selected.taskId):facts[action](frame,selected.command)}catch(error){
    // The existing facts store validates before writing or throws after its
    // synchronous transaction rolls back. Unknown storage/authority outcomes
    // retain HOLD; even a known business rejection is withheld after revocation.
    if(action!=='getTask'&&Object.hasOwn(rejectedNext,error?.code)&&current(approval,action,selected))return {...held(),status:'REJECTED_NOT_RECORDED',reason:error.code,next:rejectedNext[error.code],automaticRetry:false};
    return held();
   }
   // Internal handoff is not an execution or delivery receipt. If the source
   // is no longer current after the commit, withhold the old result.
   if(!current(approval,action,selected))return held();
   return {...held(),status:'RECORDED',result};
  }catch{return held()}
  finally{frames.delete(frame);working=false}
 }
 return Object.freeze({
  createDiscussion:approval=>submit(approval,'createDiscussion'),savePlan:approval=>submit(approval,'savePlan'),
  pause:approval=>submit(approval,'pause'),cancel:approval=>submit(approval,'cancel'),getTask:approval=>submit(approval,'getTask'),
  close(){closed=true;if(store){store.close();store=null}}
 });
}
