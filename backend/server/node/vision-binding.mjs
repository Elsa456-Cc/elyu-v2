// Public synthetic fixture only. No images, provider, identity, UI or storage adapter.
// BOUND_METADATA / MATCHED_METADATA describe reference alignment, never visual truth.
import {randomUUID} from 'node:crypto';

export const MAX_VISION_IMAGES=4; // existing src/extra-logic.js contract
export const MAX_IMAGE_BYTES=180000;
const MIN_IMAGE_BYTES=48, MAX_IMAGE_JSON_BYTES=300000, units=10000; // existing decoded input-length boundary
const labels=['A','B','C','D'];
const scopeKeys=['deployment','owner','role','conversation'];
const selectionKeys=['messageId','attachmentRevision','region'];
const dimensions=['originalWidth','originalHeight'];
const mimeTypes=new Set(['image/jpeg','image/png','image/webp']);
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
const positive=x=>Number.isSafeInteger(x)&&x>0;
const exact=(x,ks)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k));
const same=(a,b,ks)=>!!a&&!!b&&ks.every(k=>a[k]===b[k]);
const copy=(x,ks)=>Object.freeze(Object.fromEntries(ks.map(k=>[k,x[k]])));
const scopeOf=x=>exact(x,scopeKeys)&&scopeKeys.every(k=>id(x[k]))?copy(x,scopeKeys):null;
function regionOf(x){
 if(x===null)return null;
 const keys=['x','y','w','h'];
 if(!exact(x,keys)||!keys.every(k=>Number.isSafeInteger(x[k])&&x[k]>=0&&x[k]<=units)||x.w===0||x.h===0||x.x+x.w>units||x.y+x.h>units)return undefined;
 return copy(x,keys);
}
const sameRegion=(a,b)=>a===null?b===null:same(a,b,['x','y','w','h']);
const result=(status,reason,more={})=>Object.freeze({status,reason,scope:null,batchId:null,batchRevision:null,planId:null,references:null,reports:null,
 currentUse:'HOLD',historyAccess:'HOLD',sourceAuthority:'UNVERIFIED',visualTruth:'UNVERIFIED',...more});
const unknown=(reason='LOCAL_IMAGE_PRODUCER_UNAVAILABLE')=>result('UNPROVEN',reason);
function parseRequest(raw){
 if(!exact(raw,['scope','batchId','selections']))return null;
 const scope=scopeOf(raw.scope);
 if(!scope||!id(raw.batchId)||!Array.isArray(raw.selections)||!raw.selections.length||raw.selections.length>MAX_VISION_IMAGES)return null;
 const selections=[],seen=new Set();
 for(const s of raw.selections){
  if(!exact(s,selectionKeys)||!id(s.messageId)||!positive(s.attachmentRevision)||seen.has(s.messageId))return null;
  const region=regionOf(s.region);if(region===undefined)return null;
  seen.add(s.messageId);selections.push(Object.freeze({messageId:s.messageId,attachmentRevision:s.attachmentRevision,region}));
 }
 return Object.freeze({scope,batchId:raw.batchId,selections:Object.freeze(selections)});
}
function currentBatch(raw,request){
 if(!exact(raw,['scope','batchId','batchRevision','images'])||!same(scopeOf(raw.scope),request.scope,scopeKeys)||raw.batchId!==request.batchId||
    !positive(raw.batchRevision)||!Array.isArray(raw.images)||!raw.images.length||raw.images.length>MAX_VISION_IMAGES)return null;
 const count=raw.images.length, seen=new Set(), indexes=new Set(), images=[];
 for(const im of raw.images){
  if(!exact(im,['messageId','attachmentRevision','index','count','availability','mime','inputBytes',...dimensions,'orientation'])||
   !id(im.messageId)||!positive(im.attachmentRevision)||!Number.isSafeInteger(im.index)||im.index<0||im.index>=count||im.count!==count||
   seen.has(im.messageId)||indexes.has(im.index)||!['AVAILABLE','MISSING'].includes(im.availability)||!mimeTypes.has(im.mime)||
   !positive(im.inputBytes)||im.inputBytes<MIN_IMAGE_BYTES||im.inputBytes>MAX_IMAGE_BYTES||
   4*Math.ceil(im.inputBytes/3)+32>MAX_IMAGE_JSON_BYTES||
   !dimensions.every(k=>positive(im[k]))||im.orientation!=='UPRIGHT')return null;
  seen.add(im.messageId);indexes.add(im.index);images.push(copy(im,Object.keys(im)));
 }
 return Object.freeze({batchId:raw.batchId,batchRevision:raw.batchRevision,images:Object.freeze(images.sort((a,b)=>a.index-b.index))});
}
const refKeys=['label','messageId','attachmentRevision','index','count','mime','inputBytes',...dimensions,'orientation'];
function select(batch,request){
 const chosen=[],missing=[];
 for(const s of request.selections){
  const im=batch.images.find(x=>x.messageId===s.messageId);
  if(!im)return {status:'UNPROVEN',reason:'NO_EXPLICIT_CURRENT_IMAGE'};
  if(im.attachmentRevision!==s.attachmentRevision)return {status:'STALE_REFERENCE',reason:'IMAGE_REVISION_CHANGED'};
  if(im.availability==='MISSING')missing.push(labels[im.index]);
  chosen.push(Object.freeze({label:labels[im.index],...copy(im,refKeys.filter(k=>k!=='label')),region:s.region}));
 }
 if(missing.length)return {status:'MISSING_IMAGE',reason:'EXPLICIT_LOCAL_ORIGINAL_MISSING',missingLabels:Object.freeze(missing.sort())};
 return {status:'BOUND_METADATA',references:Object.freeze(chosen.sort((a,b)=>a.index-b.index))};
}
const sameRefs=(a,b)=>a.length===b.length&&a.every((r,i)=>same(r,b[i],refKeys)&&sameRegion(r.region,b[i].region));
function textList(x){
 return Array.isArray(x)&&x.length<=8&&x.every(s=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=160)?Object.freeze([...x]):null;
}
function fixtureReports(rows,refs){
 if(!Array.isArray(rows)||rows.length!==refs.length)return null;
 const reports=[];
 for(const ref of refs){
  const row=rows.find(r=>r?.label===ref.label);
  if(!exact(row,['label','messageId','attachmentRevision','region','visible','inferred','unclear'])||
     !same(row,ref,['label','messageId','attachmentRevision'])||!sameRegion(regionOf(row.region),ref.region)||
     typeof row.unclear!=='boolean')return null;
  const visible=textList(row.visible),inferred=textList(row.inferred);
  // Treat uncertainty as a question, never as an invented observation.
  if(!visible||!inferred||(row.unclear?(visible.length!==0||inferred.length!==0):visible.length===0))return null;
  reports.push(Object.freeze({label:ref.label,messageId:ref.messageId,attachmentRevision:ref.attachmentRevision,region:ref.region,
   visible,inferred,unclear:row.unclear}));
 }
 return Object.freeze(reports);
}
export function createVisionBindingFixture({resolveCurrentBatch}={}){
 // These handles are ephemeral; no source/receipt authorization survives close/reopen.
 // The resolver is an explicitly synthetic host input, absent in ordinary default.
 let open=true;
 const plans=new WeakMap();
 function read(frame,request){
  if(!open||typeof resolveCurrentBatch!=='function')return null;
  try{
   const raw=resolveCurrentBatch(frame,request.scope,request.batchId);
   if(raw instanceof Promise){void raw.catch(()=>{});return null}
   return open?currentBatch(raw,request):null;
  }catch{return null}
 }
 function resultForSelection(s,more={}){
  return s.status==='UNPROVEN'?unknown(s.reason):result(s.status,s.reason,{...more,...(s.missingLabels?{missingLabels:s.missingLabels}:{})});
 }
 return Object.freeze({
  begin(frame,raw){
   const request=parseRequest(raw);if(!request)return unknown('ORDINARY_SELECTION_UNAVAILABLE');
   const batch=read(frame,request);if(!batch)return unknown();
   const selected=select(batch,request);if(selected.status!=='BOUND_METADATA')return resultForSelection(selected);
   const handle=Object.freeze({}),planId=randomUUID();
   const summary=Object.freeze({scope:request.scope,batchId:request.batchId,batchRevision:batch.batchRevision,planId,references:selected.references});
   plans.set(handle,{request,summary,frame});
   return result('BOUND_METADATA','LOCAL_SYNTHETIC_REFERENCE_ALIGNMENT',{...summary,handle});
  },
  checkResult(frame,handle,rows){
   const plan=open&&plans.get(handle);if(!plan||plan.frame!==frame)return unknown('NO_CURRENT_FIXTURE_PLAN');
   const batch=read(frame,plan.request);if(!batch)return unknown();
   const selected=select(batch,plan.request);
   if(selected.status==='UNPROVEN')return unknown(selected.reason);
   if(selected.status!=='BOUND_METADATA')return resultForSelection(selected,plan.summary);
   if(batch.batchRevision!==plan.summary.batchRevision||!sameRefs(selected.references,plan.summary.references))
    return result('STALE_REFERENCE','BATCH_OR_INPUT_REVISION_CHANGED',plan.summary);
   const reports=fixtureReports(rows,plan.summary.references);
   if(!reports)return unknown('RESULT_REFERENCE_OR_OBSERVATION_UNPROVEN');
   const clarifyLabels=Object.freeze(reports.filter(r=>r.unclear).map(r=>r.label));
   return result(clarifyLabels.length?'NEEDS_CLARIFICATION':'MATCHED_METADATA',
    clarifyLabels.length?'SYNTHETIC_PLAN_REGION_UNCLEAR':'SYNTHETIC_REPORT_BOUND_ONLY',{...plan.summary,reports,clarifyLabels});
  },
  close(){open=false;}
 });
}
