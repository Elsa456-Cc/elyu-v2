// Isolated backend candidate. Trusted server adapters are required; never expose them to clients/models.
import {createHash,randomUUID} from 'node:crypto';
import {assertNoHighRisk} from '../../src/shared/sensitive-core.js';
const fail=(code='MEMORY_DENIED')=>{throw Object.assign(new Error(code),{code})};
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const positive=x=>Number.isSafeInteger(x)&&x>0;
const t=x=>typeof x==='string'&&x.trim()&&x.length<=4000;
const modes=new Set(['window','role','task']);
const types=new Set(['user-fact','confirmed-setting','inference','fiction','external','tool-receipt','task-evidence','summary','index','cache']);
const personal=new Set(['user-fact','confirmed-setting']);
const derived=new Set(['summary','index','cache']);
const hash=x=>createHash('sha256').update(JSON.stringify(x),'utf8').digest('hex');
const scope=x=>{
  if(!id(x?.tenant)||!id(x?.role)||!id(x?.window)||!(x.task===null||id(x.task))||
     typeof x.temporary!=='boolean')fail();
  return Object.freeze({tenant:x.tenant,role:x.role,window:x.window,task:x.task,temporary:x.temporary});
};
const scopeOf=r=>scope({tenant:r.tenant,role:r.role,window:r.window,task:r.task,temporary:!!r.temporary});
const ref=r=>Object.freeze({id:r.id,version:r.version,fingerprint:hash(['elyu-precise-memory-v1',r.tenant,r.role,r.id,r.version])});
const sourceKey=r=>hash(['elyu-precise-memory-source-v1',r.tenant,r.role,r.source_id,r.source_version]);
const lineageKey=r=>hash(['elyu-precise-memory-lineage-v2',r.tenant,r.role,r.source_id]);
const same=(a,b)=>a.tenant===b.tenant&&a.role===b.role&&a.window===b.window&&a.task===b.task&&a.temporary===b.temporary;
export function createPreciseMemory({store,authorize,verifySource,verifyPromotion,verifyAutomaticPromotion,verifySensitiveConsentCurrent,readDeletionWitness,appendDeletionWitness,readTrustedTime,readExactTimeEligibility}){
 if(typeof store?.transactionSync!=='function'||typeof store?.db?.prepare!=='function'||[authorize,verifySource,verifyPromotion,readDeletionWitness,appendDeletionWitness].some(f=>typeof f!=='function'))fail('MEMORY_HOST_REQUIRED');
 const db=store.db;
 db.exec(`
 CREATE TABLE IF NOT EXISTS precise_memory (
   tenant TEXT NOT NULL, role TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
   window TEXT NOT NULL, task TEXT, temporary INTEGER NOT NULL, mode TEXT NOT NULL,
   type TEXT NOT NULL, status TEXT NOT NULL, body TEXT, source_id TEXT NOT NULL, source_version INTEGER NOT NULL,
   source_kind TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER, PRIMARY KEY(tenant,role,id,version)
 ) STRICT;
 CREATE UNIQUE INDEX IF NOT EXISTS precise_memory_source_version ON precise_memory(tenant,role,source_id,source_version);
 CREATE INDEX IF NOT EXISTS precise_memory_scope ON precise_memory(tenant,role,status,mode,window,task);
 CREATE TABLE IF NOT EXISTS precise_memory_dependency (
  tenant TEXT NOT NULL,role TEXT NOT NULL,child TEXT NOT NULL,child_version INTEGER NOT NULL,parent TEXT NOT NULL,parent_version INTEGER NOT NULL,
  PRIMARY KEY(tenant,role,child,child_version,parent,parent_version)
 ) STRICT;
 CREATE TABLE IF NOT EXISTS precise_memory_deleted (
  tenant TEXT NOT NULL,role TEXT NOT NULL,fingerprint TEXT NOT NULL, PRIMARY KEY(tenant,role,fingerprint)
 ) STRICT;
 `);
 const get=(s,r)=>db.prepare('SELECT * FROM precise_memory WHERE tenant=? AND role=? AND id=? AND version=?').get(s.tenant,s.role,r.id,r.version);
 // Canonical source versions are monotonic across all records for that tenant/role.
 // A legacy DB with ambiguous independently allocated IDs is not migrated or guessed.
 const lineage=(s,sourceId)=>db.prepare('SELECT id,version,source_version,status FROM precise_memory WHERE tenant=? AND role=? AND source_id=? ORDER BY source_version DESC LIMIT 2').all(s.tenant,s.role,sourceId);
 function isHead(s,r){const rows=lineage(s,r.source_id);return rows.length>0&&rows[0].id===r.id&&rows[0].version===r.version&&rows[0].source_version===r.source_version&&(!rows[1]||rows[1].id===r.id);}
 function liveRecord(s,r,w){return !!r&&isHead(s,r)&&!w.has(ref(r).fingerprint)&&!w.has(sourceKey(r));}
 function ask(frame,operation,target,extra={}){if(authorize(frame,operation,target,extra)!==true)fail();}
 // Legacy wall clock is not an authority. The future trusted host must supply
 // independent current time AND a persistent exact-version lifecycle verdict.
 // No default authority is mounted; unknown time permits independent non-timed reads only.
 function trustedNow(){try{const n=readTrustedTime?.();return positive(n)?n:null}catch{return null}}
 function now(){const n=trustedNow();if(n===null)fail('MEMORY_CLOCK_UNAVAILABLE');return n}
 function timeCurrent(r,at=undefined){
   if(r.expires===null)return true;
   if(at===undefined)at=trustedNow();
   if(at===null||!positive(r.expires))return false;
   const exact=Object.freeze({scope:scopeOf(r),recordId:r.id,recordVersion:r.version,sourceId:r.source_id,sourceVersion:r.source_version,expires:r.expires});
   try{return readExactTimeEligibility?.(exact,at)==='CURRENT'&&at<r.expires}catch{return false}
 }
 function collectTimeDecisions(dest,r,at,decisions,visited=new Set()){
   if(!r)return;
   const k=JSON.stringify([r.id,r.version]);if(decisions.has(k)||visited.has(k)||visited.size>64)return;
   visited.add(k);decisions.set(k,timeCurrent(r,at));
   const parents=db.prepare('SELECT parent AS id,parent_version AS version FROM precise_memory_dependency WHERE tenant=? AND role=? AND child=? AND child_version=?').all(r.tenant,r.role,r.id,r.version);
   for(const p of parents)collectTimeDecisions(dest,get(dest,p),at,decisions,visited);
   visited.delete(k);
 }
 function sourceFor(frame,s,proof){
   const v=verifySource(frame,s,proof);
   if(!v||!same(scope(v.scope),s)||!id(v.id)||!positive(v.version)||!types.has(v.type)||!t(v.text)||
      !['user-direct','user-confirmed','model','external','tool','verified-task','derived'].includes(v.kind))fail('MEMORY_SOURCE_DENIED');
   const warnings=assertNoHighRisk(v.text);
   // Only a trusted exact-source verifier may supply these fields. Neither the
   // client nor model may declare its own source NEW or its content ordinary.
   // Known contact warnings can only narrow the classification, never relax it.
   const sensitivity=v.sensitivity==='ordinary'&&warnings.length?'sensitive':v.sensitivity;
   return Object.freeze({id:v.id,version:v.version,type:v.type,text:v.text,kind:v.kind,
     origin:v.origin==='new-user-input'?'new-user-input':null,
     sensitivity:['ordinary','sensitive'].includes(sensitivity)?sensitivity:null});
 }
 // Witness comes from authoritative independent store, not this candidate database/snapshot.
 // The host must supply atomic current-set snapshots, bounded and integrity checked.
 function witness(s,frame){
   const w=readDeletionWitness({tenant:s.tenant,role:s.role},frame);
   if(!w||!Number.isSafeInteger(w.revision)||w.revision<0||!Array.isArray(w.fingerprints)||
     w.fingerprints.length!==w.revision||w.fingerprints.length>16384||w.fingerprints.some(x=>typeof x!=='string'||!/^([a-f0-9]{64})$/.test(x))||new Set(w.fingerprints).size!==w.fingerprints.length)fail('MEMORY_WITNESS_UNAVAILABLE');
   const current=new Set(w.fingerprints);
   const locals=db.prepare('SELECT fingerprint FROM precise_memory_deleted WHERE tenant=? AND role=?').all(s.tenant,s.role);
   if(locals.some(r=>!current.has(r.fingerprint)))fail('MEMORY_WITNESS_DIVERGED');
   return current;
 }
 function validRef(r){if(!id(r?.id)||!positive(r.version))fail();}
 function allowed(frame,dest,r,w,visited=new Set()){
   if(!r||r.tenant!==dest.tenant||r.role!==dest.role||r.status!=='active'||r.temporary||dest.temporary||
     !timeCurrent(r)||!liveRecord(dest,r,w))return false;
   if(r.mode==='window'&&(r.window!==dest.window||r.task!==dest.task))return false;
   if(r.mode==='role'&&(r.task!==null||dest.task!==null))return false;
   if(r.mode==='task'&&(r.task===null||r.task!==dest.task))return false;
   const origin=scopeOf(r);
   if(authorize(frame,'read-record',dest,{origin,mode:r.mode,record:ref(r)})!==true)return false;
   // Any cross-window read requires a separate explicit grant, even for role/task shared data.
   if(origin.window!==dest.window&&authorize(frame,'cross-window',dest,{origin,mode:r.mode,record:ref(r)})!==true)return false;
   const k=r.id+':'+r.version;if(visited.has(k))return false;
   if(visited.size>64)return false;
   visited.add(k);
   const parents=db.prepare('SELECT parent AS id,parent_version AS version FROM precise_memory_dependency WHERE tenant=? AND role=? AND child=? AND child_version=?').all(r.tenant,r.role,r.id,r.version);
   const ok=parents.every(p=>allowed(frame,dest,get(dest,p),w,visited));visited.delete(k);
   return ok;
 }
 // Final delivery guard is callback-free after the last independent witness read.
 // BEGIN IMMEDIATE keeps the local SQLite view stable; external authorities still
 // need a shared generation/lease dispatch fence for a true cross-process guarantee.
 function structuralCurrent(dest,r,w,decisions,visited=new Set()){
   if(!r||r.tenant!==dest.tenant||r.role!==dest.role||r.status!=='active'||r.temporary||dest.temporary||
     !t(r.body)||decisions.get(JSON.stringify([r.id,r.version]))!==true||!liveRecord(dest,r,w))return false;
   if(r.mode==='window'&&(r.window!==dest.window||r.task!==dest.task))return false;
   if(r.mode==='role'&&(r.task!==null||dest.task!==null))return false;
   if(r.mode==='task'&&(r.task===null||r.task!==dest.task))return false;
   if(!modes.has(r.mode))return false;
   const k=r.id+':'+r.version;if(visited.has(k)||visited.size>64)return false;
   visited.add(k);
   const parents=db.prepare('SELECT parent AS id,parent_version AS version FROM precise_memory_dependency WHERE tenant=? AND role=? AND child=? AND child_version=?').all(r.tenant,r.role,r.id,r.version);
   const ok=parents.every(p=>structuralCurrent(dest,get(dest,p),w,decisions,visited));visited.delete(k);return ok;
 }
 const sameWitness=(a,b)=>a.size===b.size&&[...a].every(k=>b.has(k));
 function stageInTx(frame,s,proof,{mode='window',expires=null,parents=[]}={},verifiedNewSource,beforeBodyWrite){
   ask(frame,'stage',s);now();
   if(s.temporary)fail('MEMORY_TEMPORARY_DENIED');
   if(!modes.has(mode)||(mode==='role'&&s.task!==null)||(mode==='task'&&s.task===null)||
      (expires!==null&&(!positive(expires)||expires<=now()))||!Array.isArray(parents)||parents.length>16)fail();
   const v=verifiedNewSource??sourceFor(frame,s,proof);
   // Newly classified personal facts must enter through the single atomic
   // consent-policy flow; direct stage must not persist sensitive text first.
   if(!verifiedNewSource&&personal.has(v.type)&&v.origin==='new-user-input')fail('MEMORY_NEW_FACT_POLICY_REQUIRED');
   const w=witness(s,frame);
   const sourceRow={tenant:s.tenant,role:s.role,source_id:v.id,source_version:v.version};
   if(w.has(sourceKey(sourceRow))||w.has(lineageKey(sourceRow)))fail('MEMORY_SOURCE_RETIRED');
   if(lineage(s,v.id).length)fail('MEMORY_SOURCE_ALREADY_EXISTS');
   if(derived.has(v.type)!==(parents.length>0)||new Set(parents.map(p=>JSON.stringify([p?.id,p?.version]))).size!==parents.length)fail();
   for(const p of parents){validRef(p);const parent=get(s,p);if(!allowed(frame,s,parent,w))fail();
     // A derived record cannot be wider than its parents.
     if(mode!==parent.mode||parent.window!==s.window||parent.task!==s.task)fail();
   }
   const r={tenant:s.tenant,role:s.role,id:randomUUID(),version:1};
   const prospective=Object.freeze({...r,window:s.window,task:s.task,temporary:+s.temporary,mode,type:v.type,
     status:'staged',body:v.text,source_id:v.id,source_version:v.version,source_kind:v.kind,created:now(),expires});
   if(beforeBodyWrite){
     ask(frame,'stage',s);const at=now();if(expires!==null&&expires<=at)fail();
     const fresh=witness(s,frame);if(fresh.has(sourceKey(sourceRow))||fresh.has(lineageKey(sourceRow)))fail('MEMORY_SOURCE_RETIRED');
     // Do not rely on rollback as proof sensitive plaintext was never passed to
     // SQLite. Verify consent/automatic policy on the exact prospective row
     // immediately before the first body write. No later host callback here.
     beforeBodyWrite(prospective);
   }
   db.prepare('INSERT INTO precise_memory VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(s.tenant,s.role,r.id,1,s.window,s.task,+s.temporary,mode,v.type,'staged',v.text,v.id,v.version,v.kind,prospective.created,expires);
   // Explicit columns are checked by SQLite. Parent records are not mutated.
   for(const p of parents)db.prepare('INSERT INTO precise_memory_dependency VALUES(?,?,?,?,?,?)').run(s.tenant,s.role,r.id,1,p.id,p.version);
   ask(frame,'stage',s);
   const finalWitness=witness(s,frame);
   if(finalWitness.has(sourceKey(sourceRow))||finalWitness.has(lineageKey(sourceRow)))fail('MEMORY_SOURCE_RETIRED');
   ask(frame,'stage',s);const endAt=now();if(expires!==null&&expires<=endAt)fail();return ref(r);
 }
 function promoteInTx(frame,s,r,approval,checkPromotion=verifyPromotion){
   validRef(r);ask(frame,'promote',s);now();const row=get(s,r);
   if(!row||!same(scopeOf(row),s)||row.status!=='staged'||s.temporary||!liveRecord(s,row,witness(s,frame))||!timeCurrent(row))fail();
   // Never grant long-term truth to guesses, fiction, external material or raw tool outputs.
   const admissible=(row.type==='user-fact'&&row.source_kind==='user-direct')||
      (row.type==='confirmed-setting'&&row.source_kind==='user-confirmed')||
      (row.type==='task-evidence'&&row.source_kind==='verified-task'&&row.mode==='task')||
      (derived.has(row.type)&&row.source_kind==='derived');
   if(!admissible||checkPromotion(frame,s,Object.freeze({...row}),approval)!==true)fail('MEMORY_PROMOTION_DENIED');
   const w=witness(s,frame);
   if(!liveRecord(s,row,w))fail('MEMORY_SOURCE_RETIRED');
   const parents=db.prepare('SELECT parent AS id,parent_version AS version FROM precise_memory_dependency WHERE tenant=? AND role=? AND child=? AND child_version=?').all(s.tenant,s.role,row.id,row.version);
   if(derived.has(row.type)&&(!parents.length||!parents.every(p=>allowed(frame,s,get(s,p),w))))fail();
   ask(frame,'promote',s);
   if(!liveRecord(s,row,witness(s,frame)))fail('MEMORY_SOURCE_RETIRED');
   db.prepare("UPDATE precise_memory SET status='active' WHERE tenant=? AND role=? AND id=? AND version=?").run(s.tenant,s.role,row.id,row.version);
   ask(frame,'promote',s);
   if(!liveRecord(s,row,witness(s,frame)))fail('MEMORY_SOURCE_RETIRED');
   ask(frame,'promote',s);now();if(!timeCurrent(row))fail();return ref(row);
 }
 // One atomic new-fact save in the existing precise memory ledger. This is
 // internal host composition only; no current HTTP handler owns these proofs.
 // No round-trip or persisted draft before consent, and no silent legacy import.
 function commitNewPersonalFact(frame,s,proof,{mode='role',expires=null,approval}={}){
   ask(frame,'stage',s);if(s.temporary)fail('MEMORY_TEMPORARY_DENIED');
   if(s.task!==null||!['window','role'].includes(mode))fail();
   const v=sourceFor(frame,s,proof);
   const personalFact=(v.type==='user-fact'&&v.kind==='user-direct')||
     (v.type==='confirmed-setting'&&v.kind==='user-confirmed');
   if(!personalFact||v.origin!=='new-user-input')fail('MEMORY_NEW_FACT_SOURCE_REQUIRED');
   const result=status=>Object.freeze({status});
   if(v.sensitivity===null)return result('HOLD_UNCLASSIFIED');
   const automatic=v.sensitivity==='ordinary';
   if(automatic&&typeof verifyAutomaticPromotion!=='function')return result('HOLD_POLICY_UNAVAILABLE');
   // The existing explicit verifier may represent one-time approval. A separate
   // trusted, non-consuming current-consent view is necessary to recheck the
   // very same consent after its initial verification. Do not imply that a
   // usable confirmation flow exists if that authority is unavailable.
   if(!automatic&&typeof verifySensitiveConsentCurrent!=='function')return result('HOLD_CONSENT_RECHECK_UNAVAILABLE');
   if(!automatic&&approval===undefined)return result('CONFIRM_REQUIRED');
   // Standing ordinary-memory preference is not per-item approval. The
   // sensitive verifier checks the same source-bound explicit consent first;
   // verifyPromotion gets exactly one invocation, before any body write. The
   // current-consent predicate is read-only and repeatable, including after
   // initial verification; it must not consume or reissue one-time tickets.
   const checkAutomatic=(f,x,row)=>verifyAutomaticPromotion(f,x,row)===true;
   const checkSensitive=(f,x,row,token)=>verifySensitiveConsentCurrent(f,x,row,token)===true;
   const check=automatic?checkAutomatic:checkSensitive;
   const verifyExact=()=>{if(JSON.stringify(sourceFor(frame,s,proof))!==JSON.stringify(v))fail('MEMORY_SOURCE_CHANGED')};
   const beforeBodyWrite=row=>{
     verifyExact();
     if(!automatic){
       if(!checkSensitive(frame,s,row,approval)||verifyPromotion(frame,s,row,approval)!==true)fail('MEMORY_PROMOTION_DENIED');
       verifyExact();
     }
     if(check(frame,s,row,automatic?undefined:approval)!==true)fail('MEMORY_PROMOTION_DENIED');
   };
   const staged=stageInTx(frame,s,proof,{mode,expires},v,beforeBodyWrite);
   verifyExact();
   const active=promoteInTx(frame,s,staged,automatic?undefined:approval,check);
   const row=get(s,active);
   // Revalidate exact source classification and automatic policy before the
   // transaction commits. On denial, the staged and active row both roll back.
   verifyExact();
   if(check(frame,s,Object.freeze({...row}),automatic?undefined:approval)!==true)fail('MEMORY_PROMOTION_DENIED');
   verifyExact();ask(frame,'promote',s);const at=now();if(!timeCurrent(row,at))fail();
   const w=witness(s,frame),actual=get(s,active);
   if(!actual||JSON.stringify(actual)!==JSON.stringify(row)||!liveRecord(s,actual,w)||w.has(lineageKey(actual)))fail('MEMORY_SOURCE_RETIRED');
   return Object.freeze({status:'SAVED',record:active});
 }
 function retire(frame,s,r,kind){
   validRef(r);ask(frame,kind,s);
   const row=get(s,r);if(!row||!same(scopeOf(row),s)||!['staged','active'].includes(row.status)||!liveRecord(s,row,witness(s,frame)))fail();
   const rows=db.prepare(`WITH RECURSIVE affected(id,version) AS (
     SELECT ?,? UNION SELECT d.child,d.child_version FROM precise_memory_dependency d JOIN affected a ON d.parent=a.id AND d.parent_version=a.version WHERE d.tenant=? AND d.role=?
   ) SELECT m.* FROM precise_memory m JOIN affected a ON a.id=m.id AND a.version=m.version WHERE m.tenant=? AND m.role=?`).all(r.id,r.version,s.tenant,s.role,s.tenant,s.role);
   const keys=[...new Set(rows.flatMap(x=>[ref(x).fingerprint,sourceKey(x),lineageKey(x)]))];
   // Monotonic append before local mutation: interruption fails closed on future reads.
   const before=witness(s,frame),missing=keys.filter(k=>!before.has(k));
   if(missing.length&&appendDeletionWitness(frame,{tenant:s.tenant,role:s.role},Object.freeze(missing),kind)!==true)fail('MEMORY_WITNESS_APPEND_FAILED');
   const after=witness(s,frame);if(keys.some(k=>!after.has(k)))fail('MEMORY_WITNESS_APPEND_FAILED');
   // External witness is monotonic. Losing authority now rolls back only local SQL,
   // never the independent evidence. Caller must reconcile the partial outcome.
   if(authorize(frame,kind,s)!==true)fail('MEMORY_WITNESS_COMMITTED_AUTH_REVOKED');
   for(const k of keys)db.prepare('INSERT OR IGNORE INTO precise_memory_deleted VALUES(?,?,?)').run(s.tenant,s.role,k);
   for(const x of rows){
     db.prepare("UPDATE precise_memory SET status='retired',body=NULL WHERE tenant=? AND role=? AND id=? AND version=?").run(s.tenant,s.role,x.id,x.version);
   }
   if(authorize(frame,kind,s)!==true)fail('MEMORY_WITNESS_COMMITTED_AUTH_REVOKED');
   return Object.freeze({retired:rows.length});
 }
 // One local SQLite view for the complete requested set. No partial results,
 // body disclosure, additional grant or durable decision record. Bound the input
 // at the existing parent-reference limit, before exact duplicate normalization.
 function checkBasisGroup(frame,raw,requests){
   const answer=status=>Object.freeze({status});
   try{
     const s=scope(raw);
     if(!Array.isArray(requests)||requests.length<1||requests.length>16)return answer('UNPROVEN');
     const byKey=new Map();
     for(const requested of requests){
       const exact=Object.freeze({id:requested?.id,version:requested?.version,fingerprint:requested?.fingerprint,sourceId:requested?.sourceId,sourceVersion:requested?.sourceVersion});
       validRef(exact);
       if(!id(exact.sourceId)||!positive(exact.sourceVersion)||typeof exact.fingerprint!=='string'||!/^([a-f0-9]{64})$/.test(exact.fingerprint))return answer('UNPROVEN');
       byKey.set(JSON.stringify([exact.id,exact.version,exact.fingerprint,exact.sourceId,exact.sourceVersion]),exact);
     }
     const matches=(exact,r)=>!!r&&exact.sourceId===r.source_id&&exact.sourceVersion===r.source_version&&exact.fingerprint===ref(r).fingerprint&&
       (personal.has(r.type)||derived.has(r.type)||r.type==='task-evidence');
     return store.transactionSync(()=>{
       ask(frame,'retrieve',s);if(s.temporary)return answer('UNPROVEN');
       const w1=witness(s,frame),rows=[...byKey.values()].map(exact=>({exact,row:get(s,exact)}));
       if(!rows.every(({exact,row})=>matches(exact,row)&&allowed(frame,s,row,w1)))return answer('UNPROVEN');
       ask(frame,'retrieve',s);const w2=witness(s,frame);
       if(!sameWitness(w1,w2)||!rows.every(({row})=>allowed(frame,s,row,w2)))return answer('UNPROVEN');
       ask(frame,'retrieve',s);
       const deliveryAt=trustedNow(),decisions=new Map();
       for(const {row} of rows)collectTimeDecisions(s,row,deliveryAt,decisions);
       const w3=witness(s,frame);
       if(!sameWitness(w2,w3))return answer('UNPROVEN');
       // No host callback after the final independent witness. All members
       // must still match and pass the same final local structural/time view.
       for(const {exact,row} of rows){
         const actual=get(s,exact);
         if(!matches(exact,actual)||JSON.stringify(actual)!==JSON.stringify(row)||
             !structuralCurrent(s,actual,w3,decisions))return answer('UNPROVEN');
       }
       return answer('CURRENT');
     });
   }catch{return answer('UNPROVEN')}
 }
 return Object.freeze({
   commitNewPersonalFact(frame,raw,proof,opts){const s=scope(raw);return store.transactionSync(()=>commitNewPersonalFact(frame,s,proof,opts));},
   stage(frame,raw,proof,opts){const s=scope(raw);return store.transactionSync(()=>stageInTx(frame,s,proof,opts));},
   promote(frame,raw,r,approval){const s=scope(raw);return store.transactionSync(()=>promoteInTx(frame,s,r,approval));},
   correct(frame,raw,r,proof,approval){const s=scope(raw);return store.transactionSync(()=>{
     validRef(r);ask(frame,'correct',s);now();const old=get(s,r);if(!old||!same(scopeOf(old),s)||old.status!=='active'||!personal.has(old.type)||!liveRecord(s,old,witness(s,frame))||!timeCurrent(old))fail();
     const v=sourceFor(frame,s,proof);if(v.type!==old.type||!personal.has(v.type)||v.kind!==old.source_kind||v.id!==old.source_id||v.version<=old.source_version||witness(s,frame).has(sourceKey({tenant:s.tenant,role:s.role,source_id:v.id,source_version:v.version})))fail();
     if(old.version>=Number.MAX_SAFE_INTEGER)fail();
     const next={...old,version:old.version+1,body:v.text,source_id:v.id,source_version:v.version,created:now()};
     if(verifyPromotion(frame,s,Object.freeze(next),approval)!==true)fail('MEMORY_PROMOTION_DENIED');
     // Verify the expected old head again immediately before retiring it.
     if(!liveRecord(s,old,witness(s,frame)))fail('MEMORY_SOURCE_RETIRED');
     now();if(!timeCurrent(old)||!timeCurrent(next))fail();
     retire(frame,s,r,'correct');
     if(authorize(frame,'correct',s)!==true)fail('MEMORY_WITNESS_COMMITTED_AUTH_REVOKED');
     if(trustedNow()===null||!timeCurrent(next))fail('MEMORY_WITNESS_COMMITTED_TIME_UNAVAILABLE');
     const correctionWitness=witness(s,frame);
     if(correctionWitness.has(sourceKey(next))||correctionWitness.has(ref(next).fingerprint))fail('MEMORY_WITNESS_COMMITTED_CONFLICT');
     db.prepare('INSERT INTO precise_memory VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(next.tenant,next.role,next.id,next.version,next.window,next.task,next.temporary,next.mode,next.type,'active',next.body,next.source_id,next.source_version,next.source_kind,next.created,next.expires);
     if(authorize(frame,'correct',s)!==true)fail('MEMORY_WITNESS_COMMITTED_AUTH_REVOKED');
     const endWitness=witness(s,frame);
     if(endWitness.has(sourceKey(next))||endWitness.has(ref(next).fingerprint)||!isHead(s,next))fail('MEMORY_WITNESS_COMMITTED_CONFLICT');
     if(authorize(frame,'correct',s)!==true)fail('MEMORY_WITNESS_COMMITTED_AUTH_REVOKED');
     if(trustedNow()===null||!timeCurrent(next))fail('MEMORY_WITNESS_COMMITTED_TIME_UNAVAILABLE');
     return ref(next);
   });},
   remove(frame,raw,r){const s=scope(raw);return store.transactionSync(()=>retire(frame,s,r,'delete'));},
   revoke(frame,raw,r){const s=scope(raw);return store.transactionSync(()=>retire(frame,s,r,'revoke'));},
   // One local basis or an explicitly bounded basis set; no historical lookup or grant.
   checkBasis(frame,raw,requested){return checkBasisGroup(frame,raw,[requested]);},
   checkBasisSet(frame,raw,requests){return checkBasisGroup(frame,raw,requests);},
   retrieve(frame,raw,{limit=40,include=[]}={}){const s=scope(raw);return store.transactionSync(()=>{
     ask(frame,'retrieve',s);if(!positive(limit)||limit>100||!Array.isArray(include)||include.some(x=>!['task-evidence','summary','index','cache'].includes(x)))fail();
     if(s.temporary)return [];
     const accepted=new Set([...personal,...include]);const w1=witness(s,frame);
     // SQL isolates first, then host authority and source dependency recheck.
     const rows=db.prepare(`SELECT * FROM precise_memory WHERE tenant=? AND role=? AND status='active' AND temporary=0 AND
       ((mode='window' AND window=? AND task IS ?) OR (mode='role' AND task IS NULL AND ? IS NULL) OR (mode='task' AND task IS ? AND task IS NOT NULL)) ORDER BY created DESC,id,version DESC LIMIT 1000`).all(s.tenant,s.role,s.window,s.task,s.task,s.task);
     const result=rows.filter(r=>accepted.has(r.type)&&allowed(frame,s,r,w1)).slice(0,limit);
     ask(frame,'retrieve',s);const w2=witness(s,frame);
     if(!sameWitness(w1,w2))fail('MEMORY_CHANGED');
     const verified=result.filter(r=>allowed(frame,s,r,w2));
     ask(frame,'retrieve',s);
     const deliveryAt=trustedNow(),decisions=new Map();
     for(const r of verified)collectTimeDecisions(s,r,deliveryAt,decisions);
     const w3=witness(s,frame);
     if(!sameWitness(w2,w3))fail('MEMORY_CHANGED');
     // No further host callbacks after w3. Re-read exact version/body/lineage and
     // dependency state in the held SQLite transaction, then construct result.
     const output=verified.map(r=>{
       const actual=get(s,r);
       if(!actual||JSON.stringify(actual)!==JSON.stringify(r)||!accepted.has(actual.type)||
          !structuralCurrent(s,actual,w3,decisions))fail('MEMORY_CHANGED');
       return Object.freeze({...ref(actual),type:actual.type,sourceId:actual.source_id,sourceVersion:actual.source_version,body:actual.body,created:actual.created,expires:actual.expires,authority:'data-only'});
     });
     return Object.freeze(output);
   });}
 });
}
