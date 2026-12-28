// Internal SQLite composition only. No real authority producer or route is
// mounted. The resolver is trusted synchronous host code, never request JSON.
import {createCareBoundarySeed,validCareBoundaryState,reduceCareBoundary,projectCareBoundary} from './local-care-boundary.mjs';
const MAX_ROWS=1000; // structural storage ceiling, not a product retention policy
const MAX_BYTES=16384;
const key=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const nat=x=>Number.isSafeInteger(x)&&x>=0;
const dense=a=>Array.isArray(a)&&Object.keys(a).length===a.length&&Array.from(a).every((_,i)=>Object.hasOwn(a,i));
const plain=x=>!!x&&Object.getPrototypeOf(x)===Object.prototype;
const exact=(x,ks)=>plain(x)&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k));
const allowed=(x,ks)=>plain(x)&&Object.keys(x).every(k=>ks.includes(k));
const scopeKeys=['tenant','owner','role','window','task','temporary'];
const targetKeys=['scope','objectId','topicId'];
const refKeys=['id','version','fingerprint','sourceId','sourceVersion'];
const operations=new Set(['DECLARE_CARE','DECLARE_BOUNDARY','RESOLVE','CANCEL','STOP','REVOKE_BOUNDARY','INVALIDATE_SOURCE','OBSERVE_EXPIRY','RECORD_FOLLOW_UP']);
const refValid=r=>exact(r,refKeys)&&key(r.id)&&key(r.sourceId)&&nat(r.version)&&r.version>0&&nat(r.sourceVersion)&&r.sourceVersion>0&&typeof r.fingerprint==='string'&&/^[a-f0-9]{64}$/.test(r.fingerprint);
const scopeValid=s=>exact(s,scopeKeys)&&scopeKeys.slice(0,4).every(k=>key(s[k]))&&(s.task===null||key(s.task))&&typeof s.temporary==='boolean';
const targetValid=t=>exact(t,targetKeys)&&scopeValid(t.scope)&&key(t.objectId)&&(t.topicId===null||key(t.topicId));
const sameTarget=(a,b)=>targetValid(a)&&targetValid(b)&&scopeKeys.every(k=>a.scope[k]===b.scope[k])&&a.objectId===b.objectId&&a.topicId===b.topicId;
const toTarget=x=>({scope:x.scope,objectId:x.objectId,topicId:x.topicId});
const canonical=x=>Array.isArray(x)?x.map(canonical):plain(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
const stable=x=>JSON.stringify(canonical(x));
function deepFreeze(x){if(x&&typeof x==='object'){for(const v of Object.values(x))deepFreeze(v);Object.freeze(x)}return x}
// Never allow JSON normalization to turn malformed internal evidence into
// explicit consent (NaN/Infinity -> null, undefined -> absent). The contract
// uses only bounded JSON-shaped data with integer numeric fields.
function strictJson(x,depth=0){
 if(depth>12)return false;
 if(x===null||typeof x==='string'||typeof x==='boolean'||Number.isSafeInteger(x))return true;
 if(!(plain(x)||dense(x))||Object.getOwnPropertySymbols(x).length)return false;
 const props=Object.getOwnPropertyDescriptors(x);
 return Object.keys(props).every(k=>Array.isArray(x)&&k==='length'||props[k].enumerable&&Object.hasOwn(props[k],'value')&&strictJson(props[k].value,depth+1));
}
function snapshot(x){if(!strictJson(x))abort();return deepFreeze(JSON.parse(JSON.stringify(x)))}
const held=()=>Object.freeze({status:'HOLD',mount:'NOT_MOUNTED',delivery:'NOT_AUTHORIZED'});
const targetId=t=>JSON.stringify([...scopeKeys.map(k=>t.scope[k]),t.objectId,t.topicId]);
const abort=()=>{throw Error('LOCAL_CARE_HOLD')};
const bindKeys=[...targetKeys,'operation','authorization','epoch'];
const proofKeys=[...targetKeys,'operation','revision','authorization','at','basis','times','declaration','lifecycle','receipt','appropriateness'];
const declKeys=[...targetKeys,'intent','source','sourceKind','origin','sensitivity','sequence','declaredAt','category','period','target','decision','maxFollowUps','nextAt','followUpConsent'];
function proofShape(p,target,op,rev){
 if(!allowed(p,proofKeys)||!sameTarget(toTarget(p),target)||p.operation!==op||p.revision!==rev||p.authorization!=='AUTHORIZED'||!nat(p.at)||p.at===0)return false;
 if(Object.hasOwn(p,'basis')&&(!exact(p.basis,['status','refs'])||!dense(p.basis.refs)||p.basis.refs.length>2||!p.basis.refs.every(refValid)))return false;
 if(Object.hasOwn(p,'times')&&(!dense(p.times)||p.times.length>2||!p.times.every(t=>exact(t,['source','startsAt','endsAt','status'])&&refValid(t.source))))return false;
 if(Object.hasOwn(p,'declaration')&&(!allowed(p.declaration,declKeys)||!sameTarget(toTarget(p.declaration),target)||!refValid(p.declaration.source)||
   (Object.hasOwn(p.declaration,'period')&&!exact(p.declaration.period,['startsAt','endsAt']))||
   (Object.hasOwn(p.declaration,'target')&&p.declaration.target!==null&&!refValid(p.declaration.target))))return false;
 if(Object.hasOwn(p,'lifecycle')&&(!exact(p.lifecycle,[...targetKeys,'source','reason','verdict'])||!sameTarget(toTarget(p.lifecycle),target)||!refValid(p.lifecycle.source)))return false;
 if(Object.hasOwn(p,'receipt')&&(!exact(p.receipt,[...targetKeys,'source','receiptId','ordinal','observedAt','verdict','applicable','dispatchAuthorized','nextAt'])||!sameTarget(toTarget(p.receipt),target)||!refValid(p.receipt.source)))return false;
 return true;
}
function eventValid(e){return plain(e)&&operations.has(e.operation)&&nat(e.expectedRevision)&&
 (e.operation==='INVALIDATE_SOURCE'?exact(e,['operation','expectedRevision','source'])&&refValid(e.source):exact(e,['operation','expectedRevision']))}
function stateValid(s,target,revision){
 return validCareBoundaryState(s)&&sameTarget(toTarget(s),target)&&s.revision===revision&&
  (s.care===null||plain(s.care)&&nat(s.care.period.endsAt)&&s.care.period.endsAt>s.care.period.startsAt)&&
  (s.boundary===null||plain(s.boundary))&&
  (revision===0?s.care===null&&s.boundary===null&&s.lastAt===0&&s.lastDeclarationSequence===0:s.lastAt>0&&(s.care!==null||s.boundary!==null));
}
export function createLocalCareBoundaryStore({store,resolveCurrent,capacity=MAX_ROWS}={}){
 if(typeof store?.transactionSync!=='function'||typeof store?.db?.prepare!=='function'||!nat(capacity)||capacity<1||capacity>MAX_ROWS)throw Error('LOCAL_CARE_STORE_CONFIG');
 const db=store.db;
 db.exec('CREATE TABLE IF NOT EXISTS local_care_boundary_state (scope_key TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>0), state_json TEXT NOT NULL) STRICT');
 const rowFor=k=>db.prepare('SELECT revision,state_json FROM local_care_boundary_state WHERE scope_key=?').get(k);
 function binding(frame,target,operation){
  const b=resolveCurrent?.(Object.freeze({phase:'BIND',frame,target,operation}));
  if(!exact(b,bindKeys)||!sameTarget(toTarget(b),target)||b.operation!==operation||b.authorization!=='AUTHORIZED'||!key(b.epoch))abort();
  return snapshot(b);
 }
 function evidence(frame,target,operation,state,epoch,event){
  const raw=resolveCurrent?.(Object.freeze({phase:'EVIDENCE',frame,target,operation,epoch,state,event}));
  if(!exact(raw,['epoch','proof'])||raw.epoch!==epoch||!proofShape(raw.proof,target,operation,state.revision))abort();
  const p=snapshot(raw.proof);
  if(!proofShape(p,target,operation,state.revision)||Buffer.byteLength(stable(p))>MAX_BYTES)abort();
  return p;
 }
 function load(target,k){
  const row=rowFor(k);
  if(!row)return {row,state:createCareBoundarySeed(target.scope,target.objectId,target.topicId)};
  if(Buffer.byteLength(row.state_json)>MAX_BYTES)abort();
  const state=snapshot(JSON.parse(row.state_json));
  if(!stateValid(state,target,row.revision))abort();
  return {row,state};
 }
 const unchanged=(a,b)=>!a&&!b||!!a&&!!b&&a.revision===b.revision&&a.state_json===b.state_json;
 function run(frame,rawTarget,rawEvent,project){
  if(typeof resolveCurrent!=='function'||!targetValid(rawTarget)||rawTarget.scope.temporary||(!project&&!eventValid(rawEvent)))return held();
  try{
   const target=snapshot(rawTarget),event=project?null:snapshot(rawEvent),operation=project?'PROJECT':event.operation,k=targetId(target);
   return store.transactionSync(()=>{
    const initial=binding(frame,target,operation),{row,state}=load(target,k);
    if(!project&&state.revision!==event.expectedRevision)abort();
    const first=evidence(frame,target,operation,state,initial.epoch,event);
    const firstResult=project?projectCareBoundary(state,first):reduceCareBoundary(state,event,first);
    if(firstResult.status==='HOLD')abort();
    const check=binding(frame,target,operation);if(stable(check)!==stable(initial))abort();
    const last=evidence(frame,target,operation,state,initial.epoch,event);
    // Time can progress during the transaction, but exact authority/evidence
    // may not change. Re-run the reducer against the newest trusted instant.
    const {at:a,...oldProof}=first,{at:b,...newProof}=last;
    if(b<a||stable(oldProof)!==stable(newProof))abort();
    const result=project?projectCareBoundary(state,last):reduceCareBoundary(state,event,last);
    if(result.status==='HOLD'||result.status!==firstResult.status)abort();
    if(stable(binding(frame,target,operation))!==stable(initial)||!unchanged(row,rowFor(k)))abort();
    if(project)return Object.freeze({...result,revision:state.revision});
    if(!stateValid(result.state,target,state.revision+1))abort();
    const serialized=stable(result.state);if(Buffer.byteLength(serialized)>MAX_BYTES)abort();
    if(row){
     const changed=db.prepare('UPDATE local_care_boundary_state SET revision=?,state_json=? WHERE scope_key=? AND revision=? AND state_json=?').run(result.state.revision,serialized,k,row.revision,row.state_json);
     if(changed.changes!==1)abort();
    }else{
     if(db.prepare('SELECT COUNT(*) AS n FROM local_care_boundary_state').get().n>=capacity)abort();
     const added=db.prepare('INSERT INTO local_care_boundary_state VALUES(?,?,?)').run(k,result.state.revision,serialized);
     if(added.changes!==1)abort();
    }
    // Late revocation or changed exact source/time evidence rolls back the
    // opaque mutation. The resolver must itself supply a current authority
    // epoch; this local transaction is not a remote atomic dispatch fence.
    if(stable(binding(frame,target,operation))!==stable(initial))abort();
    const finalProof=evidence(frame,target,operation,state,initial.epoch,event);
    const {at:commitAt,...commitProof}=finalProof;
    if(commitAt<b||stable(commitProof)!==stable(newProof))abort();
    const finalResult=reduceCareBoundary(state,event,finalProof);
    if(finalResult.status!==result.status||stable({...finalResult.state,lastAt:result.state.lastAt})!==serialized)abort();
    const actual=rowFor(k);
    if(!actual||actual.revision!==result.state.revision||actual.state_json!==serialized)abort();
    return Object.freeze({status:result.status,revision:result.state.revision,mount:'NOT_MOUNTED',delivery:'NOT_AUTHORIZED'});
   });
  }catch{return held()}
 }
 return Object.freeze({apply:(frame,target,event)=>run(frame,target,event,false),project:(frame,target)=>run(frame,target,null,true)});
}
