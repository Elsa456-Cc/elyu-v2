// Private isolated backend contract, not a player or a network connector.
// Actual bytes, metadata extraction/deduplication and playback stay on the
// user device. No public route, provider requests, audio, credential persistence,
// autonomous invitation or dispatch. A future trusted host must independently
// approve each exact local command and supply current device evidence.
const IDS=['domainId','ownerId','deploymentId','roleId','deviceId','windowId','sessionId','commandId'];
const BASE=IDS.slice(0,6), IDENTITY=IDS.slice(0,3);
const F=[...IDS,'generation','expiresAt','musicPermission','sessionToken','deviceToken','roleFrame','deviceFrame','command','signal'];
const obj=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const ownData=(x,k)=>{const d=Object.getOwnPropertyDescriptor(x,k);return !!d&&d.enumerable&&Object.hasOwn(d,'value')};
const exact=(x,k)=>obj(x)&&Reflect.ownKeys(x).length===k.length&&k.every(y=>ownData(x,y));
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const token=x=>typeof x==='string'&&x.length>0&&x.length<=256;
const scope=(x,d)=>IDENTITY.every(k=>x?.[k]===d[k]);
const noAuto=Object.freeze({automaticPrompt:false,automaticRedispatch:false});
const held=Object.freeze({status:'UNAVAILABLE',currentUse:'HOLD',playbackAuthority:'UNVERIFIED',...noAuto});
const duplicate=Object.freeze({status:'DUPLICATE_NOT_REDISPATCHED',currentUse:'HOLD',playbackAuthority:'UNVERIFIED',next:'QUERY_EXISTING_COMMAND_ONLY',...noAuto});
const cancellation=Object.freeze({status:'CANCELLATION_REQUIRED',currentUse:'HOLD',actualStop:'UNVERIFIED',next:'USER_MAY_REAUTHORIZE_MANUALLY',...noAuto});
const unknown=Object.freeze({...held,reason:'RECEIPT_UNKNOWN',next:'QUERY_EXISTING_COMMAND_ONLY'});
const waiting=Object.freeze({...held,reason:'RECEIPT_PENDING',next:'WAIT_OR_QUERY_EXISTING_COMMAND'});
const denied=Object.freeze({...held,reason:'MUSIC_PERMISSION_NOT_GRANTED',next:'NO_AUTOMATIC_ACTION'});
const simple=new Set(['status','pause','resume','next','previous','play']);
const fields=['title','artist','album','version'];
const label=x=>typeof x==='string'&&x.length>0&&x.length<=120&&x===x.trim()&&!/[\u0000-\u001f\u007f]/.test(x)&&! /(?:https?:\/\/|file:|data:|blob:|[\\/])/.test(x);
export function normalizeMusicCommand(c){
 if(!obj(c)||!ownData(c,'action'))return null;
 if(simple.has(c.action)&&exact(c,['action']))return Object.freeze({action:c.action});
 if(['play','select'].includes(c.action)){
  if(exact(c,['action','trackId'])&&id(c.trackId))return Object.freeze({action:c.action,trackId:c.trackId});
  const selected=fields.filter(k=>Object.hasOwn(c,k));
  if(selected.length&&exact(c,['action',...selected])&&selected.every(k=>label(c[k])))return Object.freeze(Object.fromEntries(['action',...selected].map(k=>[k,c[k]])));
 }
 if(['seek','volume'].includes(c.action)&&exact(c,['action','value'])&&Number.isFinite(c.value)&&c.value>=0&&(c.action!=='volume'||c.value<=1))return Object.freeze({action:c.action,value:c.value});
 return null;
}
// Read-only capability advertisement; these sources do not accept URLs or keys.
export function externalMusicCapability(source){
 if(!['netease','qq','custom'].includes(source))return null;
 return Object.freeze({state:'DISABLED_UNVERIFIED',fullPlayback:false,download:false,cache:false,share:false});
}
// No server-side extraction or proof of legal ownership. The future device must
// obtain user attestation, confirm decoding, and share these limited fields by
// approved local-only handoff. No filename/path/raw bytes/cover art/fingerprint.
export function normalizeLocalMusicDescriptor(t){
 const required=['trackId','source','format','rightsAttested','decodeObserved','durationSeconds'], optional=['title','artist','album','version','category','playlist'];
 if(!obj(t)||!required.every(k=>ownData(t,k))||!Reflect.ownKeys(t).every(k=>(required.includes(k)||optional.includes(k))&&ownData(t,k))||!id(t.trackId)||t.source!=='local'||!['mp3','wav','m4a','flac','aac','ogg'].includes(t.format)||t.rightsAttested!==true||t.decodeObserved!==true||!Number.isFinite(t.durationSeconds)||t.durationSeconds<=0||t.durationSeconds>86400||!optional.every(k=>!Object.hasOwn(t,k)||label(t[k])))return null;
 return Object.freeze({...Object.fromEntries([...required,...optional.filter(k=>ownData(t,k))].map(k=>[k,t[k]])),state:'DEVICE_REPORTED_LOCAL_ONLY',playability:'UNVERIFIED_BY_BACKEND'});
}
// Clear partial results without asserting server-side decode or ownership.
// This verifier consumes a limited trusted-device report, not audio data,
// provider URLs, filenames or a new server-side music library. No automatic retry.
const failures=Object.freeze({RIGHTS_UNCONFIRMED:'USER_MAY_CONFIRM_RIGHTS',UNSUPPORTED_FORMAT:'CHOOSE_ANOTHER_FILE',DECODE_FAILED:'CHOOSE_ANOTHER_FILE',FILE_UNAVAILABLE:'USER_MAY_RESELECT_FILE',STORAGE_FAILED:'USER_MAY_CHECK_STORAGE',PERMISSION_DENIED:'USER_MAY_REAUTHORIZE',EXTERNAL_UNVERIFIED:'SOURCE_DISABLED'});
const displayRow=(entryId,state,reason,next,extra={})=>Object.freeze({entryId,state,reason,next,...extra,playability:'UNVERIFIED_BY_BACKEND',queueEligible:false,automaticRetry:false,automaticPrompt:false});
export function normalizeLocalMusicImportBatch(raw){try{
 if(!exact(raw,['batchId','items'])||!id(raw.batchId)||!Array.isArray(raw.items)||raw.items.length<1||raw.items.length>100||Reflect.ownKeys(raw.items).length!==raw.items.length+1)return null;
 const seen=new Set(),tracks=new Set(),rows=[];
 const counts={deviceReportedRetained:0,deviceReportedDuplicate:0,deviceReportedFailed:0,cancelled:0,unknown:0,invalidReport:0};
 for(let i=0;i<raw.items.length;i++){
  if(!ownData(raw.items,String(i)))return null;const item=raw.items[i];
  if(!obj(item)||!ownData(item,'entryId')||!id(item.entryId)||seen.has(item.entryId))return null;
  seen.add(item.entryId);const x=item.entryId;let row;
  if(exact(item,['entryId','state','descriptor'])&&item.state==='RETAINED'){
   const d=normalizeLocalMusicDescriptor(item.descriptor);
   if(d&&!tracks.has(d.trackId)){tracks.add(d.trackId);counts.deviceReportedRetained++;row=displayRow(x,'DEVICE_REPORTED_RETAINED',null,'VERIFY_CURRENT_DEVICE',{descriptor:d})}
  }
  if(!row&&exact(item,['entryId','state','existingTrackId'])&&item.state==='DUPLICATE_CONTENT'&&id(item.existingTrackId)){counts.deviceReportedDuplicate++;row=displayRow(x,'DEVICE_REPORTED_DUPLICATE','DUPLICATE_CONTENT','VERIFY_EXISTING_DEVICE_TRACK',{existingTrackId:item.existingTrackId})}
  if(!row&&exact(item,['entryId','state','reason'])&&item.state==='FAILED'&&typeof item.reason==='string'&&Object.hasOwn(failures,item.reason)){counts.deviceReportedFailed++;row=displayRow(x,'DEVICE_REPORTED_FAILED',item.reason,failures[item.reason])}
  if(!row&&exact(item,['entryId','state'])&&item.state==='CANCELLED'){counts.cancelled++;row=displayRow(x,'CANCELLED',null,'NO_ACTION')}
  if(!row&&exact(item,['entryId','state'])&&item.state==='UNKNOWN'){counts.unknown++;row=displayRow(x,'UNKNOWN','RESULT_UNKNOWN','QUERY_EXISTING_BATCH')}
  if(!row){counts.invalidReport++;row=displayRow(x,'INVALID_REPORT','MALFORMED_DEVICE_REPORT','QUERY_EXISTING_BATCH')}
  rows.push(row);
 }
 const state=counts.deviceReportedRetained===rows.length?'DEVICE_REPORTED_ALL_RETAINED':counts.deviceReportedRetained>0?'DEVICE_REPORTED_PARTIAL':'NO_RETAINED_REPORT';
 return Object.freeze({batchId:raw.batchId,state,rows:Object.freeze(rows),counts:Object.freeze(counts),currentUse:'HOLD',actualDeviceImport:'UNVERIFIED_BY_BACKEND',queueEligible:false,automaticRetry:false,automaticPrompt:false});
 }catch{return null}
}
const terminal=new Set(['COMPLETED','FAILED','INTERRUPTED']);
const transitions={ACCEPTED:['ACCEPTED','PLAYING','PAUSED','COMPLETED','FAILED','INTERRUPTED'],PLAYING:['PLAYING','PAUSED','COMPLETED','FAILED','INTERRUPTED'],PAUSED:['PAUSED','PLAYING','COMPLETED','FAILED','INTERRUPTED']};
export function createOwnerScopedMusicHost({runtime,isolated,resolveMusicApproval,readPlaybackReceipt=()=>null,now=Date.now}={}){
 const account=runtime?.localProductOwnerAccount,env=runtime?.env,events=runtime?.localOwnerAuthorityEvents;
 const isolatedEnv=()=>env?.PRIVATE_TEST==='true'&&env.ELYU_DEPLOYMENT_MODE!=='true'&&!env.PUBLIC_ORIGIN;
 if(isolated!==true||!isolatedEnv()||typeof runtime?.ready!=='function'||typeof resolveMusicApproval!=='function'||typeof readPlaybackReceipt!=='function'||typeof account?.roleStatus!=='function'||typeof account?.deviceStatus!=='function'||typeof events?.subscribe!=='function')throw Error('ISOLATED_MUSIC_HOST_REQUIRED');
 let closed=false,lastClock=0;
 const records=new Map(),generations=new Map(),latest=new Map();let handles=new WeakMap();
 const live=()=>!closed&&runtime.env===env&&runtime.localProductOwnerAccount===account&&runtime.localOwnerAuthorityEvents===events&&isolatedEnv()&&runtime.ready()===true;
 function timestamp(){const t=now();if(!Number.isFinite(t)||t<lastClock)return null;lastClock=t;return t}
 function decision(frame,allowDenied=false){try{
  const t=timestamp();if(t===null||!live()||!obj(frame))return null;
  const d=resolveMusicApproval(frame);if(d instanceof Promise){void d.catch(()=>{});return null}
  return exact(d,F)&&Object.isFrozen(d)&&Object.isFrozen(d.command)&&(d.musicPermission===true||allowDenied&&d.musicPermission===false)&&IDS.every(k=>id(d[k]))&&Number.isSafeInteger(d.generation)&&d.generation>0&&Number.isFinite(d.expiresAt)&&d.expiresAt>t&&token(d.sessionToken)&&token(d.deviceToken)&&obj(d.roleFrame)&&obj(d.deviceFrame)&&d.roleFrame!==d.deviceFrame&&d.signal instanceof AbortSignal&&!d.signal.aborted&&normalizeMusicCommand(d.command)?d:null;
 }catch{return null}}
 function current(f,d,allowDenied=false){try{
  if(decision(f,allowDenied)!==d)return false;
  const role=account.roleStatus(d.roleFrame,d.sessionToken,d.roleId),dev=account.deviceStatus(d.deviceFrame,d.sessionToken,d.deviceId,d.deviceToken);
  return role?.status==='OBSERVED'&&role.role?.roleId===d.roleId&&role.role.status==='RECORDED'&&scope(role.observation,d)&&dev?.status==='OBSERVED'&&dev.device?.deviceId===d.deviceId&&dev.device.state==='ACTIVE'&&scope(dev.observation,d)&&decision(f,allowDenied)===d;
 }catch{return false}}
 const scopeKey=d=>JSON.stringify(BASE.map(k=>d[k]));
 const key=d=>JSON.stringify(IDS.map(k=>d[k]).concat(d.generation));
 const binding=d=>Object.freeze(Object.fromEntries([...IDS,'generation'].map(k=>[k,d[k]])));
 function generationCurrent(d){const g=generations.get(scopeKey(d));return g?.generation===d.generation&&g.sessionId===d.sessionId}
 function invalidate(){for(const r of records.values())if(!current(r.frame,r.d)||!generationCurrent(r.d))r.withdrawn=true}
 const unsubscribe=events.subscribe(invalidate);
 function project(r,cached=false){const target=latest.get(scopeKey(r.d));return Object.freeze({status:'DEVICE_RECEIPT_OBSERVED',binding:binding(r.d),receiptScope:'COMMAND_ONLY',deviceState:r.state,sequence:r.sequence,observedAt:r.time,cached,currentPresentationEligible:target===r.key, currentUse:'HOLD',hearingAuthority:'UNVERIFIED',...noAuto})}
 function recordFor(frame,handle){const r=handles.get(handle);return r&&r.frame===frame?r:null}
 function available(r){if(r.withdrawn||!current(r.frame,r.d)||!generationCurrent(r.d)){r.withdrawn=true;return false}return true}
 return Object.freeze({
  prepare(frame){
   const d=decision(frame,true);if(!d||!current(frame,d,true))return held;if(d.musicPermission===false)return denied;
   const k=key(d),s=scopeKey(d),g=generations.get(s);
   if(records.has(k))return duplicate;
   if(records.size>=128||g&&(d.generation<g.generation||d.generation===g.generation&&d.sessionId!==g.sessionId))return held;
   if(!g||d.generation>g.generation){generations.set(s,{generation:d.generation,sessionId:d.sessionId});latest.delete(s);invalidate()}
   const handle=Object.freeze({}),r={frame,d,key:k,withdrawn:false,sequence:0,state:null,time:lastClock,pending:false};
   records.set(k,r);handles.set(handle,r);
   // Status inspection must not supersede an outstanding selection/control.
   if(d.command.action!=='status'||!latest.has(s))latest.set(s,k);
   return Object.freeze({status:'PREPARED_NOT_DISPATCHED',currentUse:'HOLD',playbackAuthority:'UNVERIFIED',...noAuto,binding:binding(d),command:normalizeMusicCommand(d.command),handle});
  },
  inspect(frame,handle){const r=recordFor(frame,handle);if(!r)return held;if(!available(r))return cancellation;return r.state!==null?project(r,true):r.pending?waiting:unknown},
  async observe(frame,handle){
   const r=recordFor(frame,handle);if(!r)return held;
   if(!available(r))return cancellation;
   if(r.pending)return waiting;if(terminal.has(r.state))return held;
   r.pending=true;
   try{
    // Only the trusted host callback supplies evidence. No receipt argument,
    // no public client endpoint, no provider dispatch or implied hearing.
    let obs;try{obs=await readPlaybackReceipt(frame,binding(r.d))}catch{return available(r)?unknown:cancellation}
    if(!available(r))return cancellation;
    if(!exact(obs,[...IDS,'generation','state','sequence','observedAt'])||![...IDS,'generation'].every(k=>obs[k]===r.d[k])||!Number.isSafeInteger(obs.sequence)||obs.sequence<=r.sequence||!Number.isFinite(obs.observedAt)||obs.observedAt<r.time||obs.observedAt>lastClock||!['ACCEPTED','PLAYING','PAUSED','COMPLETED','FAILED','INTERRUPTED'].includes(obs.state)||r.state&&!transitions[r.state]?.includes(obs.state))return unknown;
    r.sequence=obs.sequence;r.state=obs.state;r.time=obs.observedAt;
    return project(r);
   }finally{r.pending=false}
  },
  close(){if(closed)return;closed=true;unsubscribe?.();invalidate();records.clear();generations.clear();latest.clear();handles=new WeakMap()}
 });
}
