// Read-only projection of an existing host-owned task-state source.
// No task writer, grant, scheduler, receipt, budget, or clock authority.
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
const uint=x=>Number.isSafeInteger(x)&&x>=0;
const revision=x=>uint(x)&&x>0;
const scopeKeys=['tenant','owner','role'];
const bindingKeys=[...scopeKeys,'taskId','permissionEpoch'];
const controlValues=new Set(['discussion','active','paused','revoked','cancelled','blocked']);
const stepValues=new Set(['waiting','ready','running','completed','blocked']);
const exact=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const same=(a,b,keys)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const result=(status,reason,observation=null)=>({domain:'LOCAL_TASK_RECORD',status,reason,observation,
 currentUse:'HOLD',historyAccess:'HOLD',taskExecutionAuthority:'UNVERIFIED',
 externalReceiptAuthority:'UNVERIFIED',sourceAuthority:'UNVERIFIED',timeAuthority:'UNVERIFIED'});
const unknown=reason=>result('UNKNOWN',reason);
function scopeBinding(raw,taskId){
 if(!exact(raw,bindingKeys)||!scopeKeys.every(k=>id(raw[k]))||raw.taskId!==taskId||!uint(raw.permissionEpoch))return null;
 return Object.fromEntries(bindingKeys.map(k=>[k,raw[k]]));
}
function projection(row,binding){
 if(!row||!exact(row.scope,scopeKeys)||!same(row.scope,binding,scopeKeys)||row.taskId!==binding.taskId||
  ![row.revision,row.generation,row.instructionVersion].every(revision)||!controlValues.has(row.control)||
  !Array.isArray(row.steps)||row.steps.length>64)return null;
 const steps=[];
 for(const s of row.steps){
  if(!s||!id(s.stepId)||!revision(s.revision)||!stepValues.has(s.status)||steps.some(v=>v.stepId===s.stepId))return null;
  // This is the recorded local step state, not a verified execution/receipt.
  steps.push({stepId:s.stepId,revision:s.revision,status:s.status});
 }
 return {scope:Object.fromEntries(scopeKeys.map(k=>[k,binding[k]])),taskId:row.taskId,revision:row.revision,
  generation:row.generation,instructionVersion:row.instructionVersion,control:row.control,steps};
}
export function createLocalTaskObservation({taskState,resolveTaskObservationScope,isOpen=()=>true}={}){
 const readTask=typeof taskState?.getTask==='function'?taskState.getTask.bind(taskState):null;
 function current(frame,taskId){
  if(!isOpen()||!readTask||typeof resolveTaskObservationScope!=='function'||!id(taskId))return null;
  try{
   const raw=resolveTaskObservationScope(frame,taskId);
   if(raw instanceof Promise){void raw.catch(()=>{});return null}
   return isOpen()?scopeBinding(raw,taskId):null;
  }catch{return null}
 }
 return Object.freeze({lookup(frame,taskId){
  const before=current(frame,taskId);if(!before)return unknown('TASK_OBSERVATION_AUTHORITY_UNAVAILABLE');
  try{
   // Existing task-state remains responsible for its own current read authorization.
   const row=readTask(frame,taskId);
   if(row instanceof Promise){void row.catch(()=>{});return unknown('TASK_OBSERVATION_UNAVAILABLE')}
   const observation=projection(row,before),after=current(frame,taskId);
   if(!observation||!same(before,after,bindingKeys))return unknown('TASK_OBSERVATION_UNAVAILABLE');
   return result('OBSERVED','LOCAL_TASK_RECORD_OBSERVED',observation);
  }catch{return unknown('TASK_OBSERVATION_UNAVAILABLE')}
 }});
}
