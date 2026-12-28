import {hrtime} from 'node:process';
// Separate local observations, never a trusted UTC clock, source-age or expiry authority.
const wallValue=x=>Number.isSafeInteger(x)&&x>=0?x:null;
const monoValue=x=>typeof x==='bigint'&&x>=0n?x:null;
const status=(domain,state,reason,observation=null)=>({domain,status:state,reason,observation,
 currentUse:'HOLD',historyAccess:'HOLD',sourceAuthority:'UNVERIFIED',timeAuthority:'UNVERIFIED'});
const clockDomain='LOCAL_CLOCK_OBSERVATION',sourceDomain='LOCAL_SOURCE_TIME_RECORD';
const unknown=(domain,reason)=>status(domain,'UNKNOWN',reason);
const scopeKeys=['deployment','owner','role'];
const identityKeys=['sourceId','version','observationRef'];
const matching=(a,b,keys)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
export function createLocalTimeObservation({sourceObservations,wallClock=Date.now,monotonicClock=()=>hrtime.bigint(),isOpen=()=>true}={}){
 // Opaque, per-instance, non-persistent comparisons. No persisted monotonic origin.
 const anchors=new WeakMap();
 const sample=()=>{
  let mono=null,wall=null;
  try{mono=monoValue(monotonicClock())}catch{}
  try{wall=wallValue(wallClock())}catch{}
  return {mono,wall};
 };
 return Object.freeze({
  lookupSourceTime(value){
   if(!isOpen()||typeof sourceObservations?.lookup!=='function')return unknown(sourceDomain,'SOURCE_OBSERVATION_UNAVAILABLE');
   try{
    const row=sourceObservations.lookup(value);
    if(!isOpen())return unknown(sourceDomain,'SOURCE_OBSERVATION_UNAVAILABLE');
    if(row?.status==='WAIT_REVIEW')return status(sourceDomain,'WAIT_REVIEW',row.reason);
    if(row?.status!=='OBSERVED')return unknown(sourceDomain,row?.reason??'SOURCE_OBSERVATION_UNAVAILABLE');
    const a=row.observation;
    if(!a||!matching(a.scope,value?.scope,scopeKeys)||!matching(a,value,identityKeys)||
      !(a.serverObservedAt===null||wallValue(a.serverObservedAt)!==null))
     return unknown(sourceDomain,'SOURCE_OBSERVATION_UNAVAILABLE');
    // The saved wall reading belongs to the earlier observation only.
    return status(sourceDomain,'OBSERVED',row.reason,{
     scope:Object.fromEntries(scopeKeys.map(k=>[k,a.scope[k]])),sourceId:a.sourceId,version:a.version,
     observationRef:a.observationRef,serverObservedAt:a.serverObservedAt
    });
   }catch{return unknown(sourceDomain,'SOURCE_OBSERVATION_UNAVAILABLE')}
  },
  captureClock(){
   if(!isOpen())return unknown(clockDomain,'LOCAL_CLOCK_OBSERVATION_UNAVAILABLE');
   const {mono,wall}=sample();
   if(!isOpen()||mono===null)return unknown(clockDomain,'MONOTONIC_OBSERVATION_UNAVAILABLE');
   const anchor=Object.freeze({});
   anchors.set(anchor,{start:mono,lastMono:mono,lastWall:wall,incomplete:wall===null,regression:false});
   return {...status(clockDomain,'OBSERVED','LOCAL_CLOCK_SAMPLE',{wallObservedAt:wall,elapsedMs:null,
    wallCondition:wall===null?'WALL_OBSERVATION_INCOMPLETE':'INITIAL_SAMPLE'}),anchor};
  },
  compareClock(anchor){
   if(!isOpen())return unknown(clockDomain,'LOCAL_CLOCK_OBSERVATION_UNAVAILABLE');
   const a=anchors.get(anchor);if(!a)return unknown(clockDomain,'NO_LOCAL_CLOCK_ANCHOR');
   const {mono,wall}=sample();
   if(!isOpen()||mono===null||mono<a.lastMono){anchors.delete(anchor);return unknown(clockDomain,'MONOTONIC_OBSERVATION_UNAVAILABLE')}
   const elapsed=(mono-a.start)/1000000n;
   if(elapsed>BigInt(Number.MAX_SAFE_INTEGER)){anchors.delete(anchor);return unknown(clockDomain,'ELAPSED_OBSERVATION_UNAVAILABLE')}
   a.lastMono=mono;
   if(wall===null)a.incomplete=true;
   else{if(a.lastWall!==null&&wall<a.lastWall)a.regression=true;a.lastWall=wall}
   const wallCondition=a.regression?'LOCAL_WALL_REGRESSION_OBSERVED':a.incomplete?'WALL_OBSERVATION_INCOMPLETE':'NO_REGRESSION_OBSERVED';
   return status(clockDomain,'OBSERVED','LOCAL_CLOCK_COMPARISON',{wallObservedAt:wall,elapsedMs:Number(elapsed),wallCondition});
  }
 });
}
