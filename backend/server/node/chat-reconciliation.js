// Private Node capability. Never mount this as a route or populate verified
// facts from a public operation envelope or from the model reply.
const identifier=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
const units=x=>Number.isSafeInteger(x)&&x>=0;
const meterUnit=x=>units(x)&&x<=1e12; // Same bounds as BudgetLedger.#settle.
const lateRef='internal_reconciled_no_reply';
const fields=['scope','id','attempt','intent','generation'];
export function reconcileSchema(sql){
 sql.exec(`CREATE TABLE IF NOT EXISTS chat_review_queue (
   scope TEXT NOT NULL, op TEXT NOT NULL, admitted_at INTEGER NOT NULL, next_check INTEGER NOT NULL,
   phase TEXT NOT NULL CHECK(phase IN ('monitoring','automatic','manual_required')), checks INTEGER NOT NULL DEFAULT 0,
   PRIMARY KEY(scope,op)) STRICT`);
 const columns=sql.exec('PRAGMA table_info(chat_review_queue)').toArray().map(x=>x.name);
 if(!columns.includes('failures'))sql.exec('ALTER TABLE chat_review_queue ADD COLUMN failures INTEGER NOT NULL DEFAULT 0');
 if(!columns.includes('diagnostic'))sql.exec('ALTER TABLE chat_review_queue ADD COLUMN diagnostic TEXT');
 // Only a separately authenticated, trusted host writer may insert into this inbox.
 // No writer is offered by this module or by the customer chat endpoints.
 sql.exec(`CREATE TABLE IF NOT EXISTS chat_trusted_evidence_inbox (
   scope TEXT NOT NULL, op TEXT NOT NULL, fact_json TEXT NOT NULL, PRIMARY KEY(scope,op)) STRICT`);
 sql.exec(`CREATE TABLE IF NOT EXISTS chat_review_local_finality (
   scope TEXT NOT NULL, op TEXT NOT NULL, attempt TEXT NOT NULL, generation INTEGER NOT NULL,
   reason TEXT NOT NULL CHECK(reason='expired_unclaimed'), checked_at INTEGER NOT NULL, PRIMARY KEY(scope,op)) STRICT`);
 sql.exec('CREATE INDEX IF NOT EXISTS chat_review_due ON chat_review_queue(phase,next_check)');
 sql.exec(`CREATE TABLE IF NOT EXISTS chat_verified_finality (
   scope TEXT NOT NULL, op TEXT NOT NULL, attempt TEXT NOT NULL UNIQUE, generation INTEGER NOT NULL,
   issuer TEXT NOT NULL, receipt TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('settled_without_reply','not_sent')),
   method TEXT NOT NULL CHECK(method IN ('automatic','manual')), checked_at INTEGER NOT NULL,
   PRIMARY KEY(scope,op), UNIQUE(issuer,receipt)) STRICT`);
}
export function enrollReview(sql,scope,op,now=Date.now()){
 sql.exec("INSERT OR IGNORE INTO chat_review_queue(scope,op,admitted_at,next_check,phase) VALUES(?,?,?,?,'monitoring')",scope,op,now,now);
}
function matchFact(f,b){
 if(!f||typeof f!=='object'||f.then||!identifier(f.issuer)||!identifier(f.receipt)||
    !f.binding||fields.some(k=>f.binding[k]!==b[k]))return false;
 return f.outcome==='executed'?meterUnit(f.tokens)&&meterUnit(f.money):
   f.outcome==='not_sent'&&f.tokens===0&&f.money===0;
}
export function createChatReconciliation({ledger,readVerifiedEvidence,operatorCapability,clock=Date.now,missAfterMs=60_000,escalateAfterMs=86_400_000,intervalMs=60_000}={}){
 if(!ledger||typeof readVerifiedEvidence!=='function'||!operatorCapability||typeof operatorCapability!=='object'||
    !units(missAfterMs)||!units(escalateAfterMs)||!units(intervalMs)||missAfterMs<1||escalateAfterMs<=missAfterMs||intervalMs<1)throw Error('CHAT_REVIEW_TRUSTED_HOST_REQUIRED');
 const sql=ledger.sql;
 ledger.transaction(()=>reconcileSchema(sql));
 function now(){
  const time=clock();
  if(!units(time)||time>Number.MAX_SAFE_INTEGER-Math.max(escalateAfterMs,intervalMs))throw Error('CHAT_REVIEW_INVALID_CLOCK');
  return time;
 }
 function get(scope,id){
  return sql.exec(`SELECT o.scope,o.op AS id,o.attempt,o.intent,o.generation,o.budget_id AS budget,o.state,
      q.admitted_at AS joined,q.next_check AS due,q.phase,q.failures
      FROM chat_budget_ops o JOIN chat_review_queue q ON q.scope=o.scope AND q.op=o.op
      WHERE o.scope=? AND o.op=?`,scope,id).toArray()[0];
 }
 function review(scope,id,mode,time){
  return ledger.transaction(({settle})=>{
   const r=get(scope,id);
   if(!r||['committed','cancelled'].includes(r.state))return 'unavailable';
   if(r.generation<1)return mode==='manual'?'legacy_generation_unbound':'unavailable';
   if(mode==='manual'&&r.state!=='unknown')return 'unavailable';
   if(mode==='automatic'){
    if(r.due>time)return 'unavailable';
    if(r.state!=='unknown'&&time<r.joined+missAfterMs){
     sql.exec('UPDATE chat_review_queue SET next_check=? WHERE scope=? AND op=?',r.joined+missAfterMs,scope,id);
     return 'monitoring';
    }
    // BEGIN IMMEDIATE makes this mutually exclusive with claim. A ready row
    // has durable local proof of zero dispatch; pending does not.
    if(r.state==='ready'){
     if(!settle(r.budget,{tokens:0,money:0,notSent:true}).updated)throw Error('CHAT_REVIEW_LEDGER_STATE');
     sql.exec('INSERT INTO chat_review_local_finality VALUES (?,?,?,?,?,?)',scope,id,r.attempt,r.generation,'expired_unclaimed',time);
     sql.exec("UPDATE chat_budget_ops SET state='cancelled' WHERE scope=? AND op=? AND attempt=? AND state='ready'",scope,id,r.attempt);
     sql.exec('DELETE FROM chat_review_queue WHERE scope=? AND op=?',scope,id);
     return 'not_sent';
    }
    if(r.state==='pending')sql.exec("UPDATE chat_budget_ops SET state='unknown' WHERE scope=? AND op=? AND attempt=?",scope,id,r.attempt);
   }
   const binding=Object.freeze(Object.fromEntries(fields.map(k=>[k,r[k]])));
   let verdict,reading=true;
   sql.exec('SAVEPOINT elyu_trusted_evidence_read');
   try {
    // Capture once before giving control to the host. An accidental write by
    // the reader must not populate the returned fact, even inside this txn.
    const item=sql.exec('SELECT fact_json FROM chat_trusted_evidence_inbox WHERE scope=? AND op=?',scope,id).toArray()[0];
    let offered=null;
    if(item){
     const f=JSON.parse(item.fact_json);
     const bound=Object.freeze(Object.fromEntries(fields.map(k=>[k,f?.binding?.[k]])));
     offered=Object.freeze({binding:bound,issuer:f?.issuer,receipt:f?.receipt,outcome:f?.outcome,tokens:f?.tokens,money:f?.money});
    }
    const read=()=>{
     if(!reading)throw Error('CHAT_REVIEW_SNAPSHOT_CLOSED');
     return offered;
    };
    // A reader can approve exactly the immutable fact returned by the narrow
    // same-transaction query, or return null. It cannot submit its own object.
    verdict=readVerifiedEvidence(binding,read);
    if(verdict instanceof Promise)void verdict.catch(()=>{});
    if(verdict!==null&&verdict!==undefined&&(verdict!==offered||!matchFact(verdict,binding)))throw Error('CHAT_REVIEW_INVALID_EVIDENCE');
   }catch(e){
    if(e?.message==='CHAT_REVIEW_INVALID_EVIDENCE')throw Error('CHAT_REVIEW_INVALID_EVIDENCE');
    throw Error('CHAT_REVIEW_READER_FAILED');
   }finally{
    reading=false;
    // Defense in depth for a misconfigured host closing over this connection.
    sql.exec('ROLLBACK TO elyu_trusted_evidence_read');
    sql.exec('RELEASE elyu_trusted_evidence_read');
   }
   if(verdict && !sql.exec('SELECT 1 AS used FROM chat_verified_finality WHERE issuer=? AND receipt=?',verdict.issuer,verdict.receipt).toArray()[0]){
    const notSent=verdict.outcome==='not_sent';
    const final=notSent?'not_sent':'settled_without_reply';
    // Save no reply or prompt even if the trusted evidence system has them.
    if(!settle(r.budget,{tokens:verdict.tokens,money:verdict.money,notSent}).updated)throw Error('CHAT_REVIEW_LEDGER_STATE');
    sql.exec('INSERT INTO chat_verified_finality VALUES (?,?,?,?,?,?,?,?,?)',scope,id,r.attempt,r.generation,verdict.issuer,verdict.receipt,final,mode,time);
    sql.exec('UPDATE chat_budget_ops SET state=?,message_ref=? WHERE scope=? AND op=? AND attempt=?',notSent?'cancelled':'committed',notSent?null:lateRef,scope,id,r.attempt);
    sql.exec('DELETE FROM chat_review_queue WHERE scope=? AND op=?',scope,id);
    return final;
   }
   const phase=time>=r.joined+escalateAfterMs||r.phase==='manual_required'?'manual_required':'automatic';
   sql.exec('UPDATE chat_review_queue SET phase=?,next_check=?,checks=checks+1,failures=0,diagnostic=NULL WHERE scope=? AND op=?',phase,Math.min(time+intervalMs,phase==='manual_required'?time+intervalMs:r.joined+escalateAfterMs),scope,id);
   return phase;
  });
 }
 function tick({limit=32}={}){
  if(!Number.isSafeInteger(limit)||limit<1||limit>200)throw Error('CHAT_REVIEW_BATCH_LIMIT');
  const time=now();
  // Legacy rows with no verified generation go to the private operator
  // quarantine without becoming eligible to settle or dispatch.
  ledger.transaction(()=>{
   const absent=sql.exec(`SELECT o.scope,o.op,o.generation FROM chat_budget_ops o
     WHERE o.state IN ('ready','pending','unknown')
     AND NOT EXISTS(SELECT 1 FROM chat_review_queue q WHERE q.scope=o.scope AND q.op=o.op) LIMIT ?`,limit).toArray();
   for(const row of absent)enrollReview(sql,row.scope,row.op,time);
   sql.exec(`UPDATE chat_review_queue SET phase='manual_required',diagnostic='legacy_generation_unbound'
     WHERE diagnostic IS NOT 'legacy_generation_unbound' AND EXISTS (
      SELECT 1 FROM chat_budget_ops o WHERE o.scope=chat_review_queue.scope AND o.op=chat_review_queue.op AND o.generation=0)`);

  });
  const due=sql.exec(`SELECT q.scope,q.op FROM chat_review_queue q
    JOIN chat_budget_ops o ON o.scope=q.scope AND o.op=q.op
    WHERE o.state IN ('ready','pending','unknown') AND o.generation>0 AND q.next_check<=? ORDER BY q.next_check,q.scope,q.op LIMIT ?`,time,limit).toArray();
  return due.map(({scope,op})=>guardedReview(scope,op,'automatic',time));
 }
 function guardedReview(scope,id,mode,time){
  try{return {status:review(scope,id,mode,time)}}
  catch(e){
   const diagnostic=['CHAT_REVIEW_INVALID_EVIDENCE','CHAT_REVIEW_READER_FAILED','CHAT_REVIEW_LEDGER_STATE'].includes(e?.message)?e.message:'CHAT_REVIEW_TRANSACTION_FAILED';
   try {
    ledger.transaction(()=>{
     const r=get(scope,id);
     if(!r||r.generation<1||['committed','cancelled'].includes(r.state))return;
     const delay=Math.min(3_600_000,Math.max(intervalMs,1_000)*2**Math.min(r.failures,10));
     const phase=r.phase==='manual_required'||time>=r.joined+escalateAfterMs?'manual_required':'automatic';
     if(r.state==='pending'&&time>=r.joined+missAfterMs)sql.exec("UPDATE chat_budget_ops SET state='unknown' WHERE scope=? AND op=?",scope,id);
     sql.exec('UPDATE chat_review_queue SET phase=?,next_check=?,failures=failures+1,diagnostic=? WHERE scope=? AND op=?',phase,Math.min(Number.MAX_SAFE_INTEGER,time+delay),diagnostic,scope,id);
    });
   }catch{return {status:'held_error',diagnostic:'CHAT_REVIEW_BACKOFF_WRITE_FAILED'}}
   return {status:'held_error',diagnostic};
  }
 }
 function manual(capability,{scope,id}={}){
  if(capability!==operatorCapability||typeof scope!=='string'||typeof id!=='string')return 'unavailable';
  return guardedReview(scope,id,'manual',now()).status;
 }
 function listRequired(capability,{limit=32}={}){
  if(capability!==operatorCapability)return [];
  if(!Number.isSafeInteger(limit)||limit<1||limit>200)throw Error('CHAT_REVIEW_BATCH_LIMIT');
  return sql.exec(`SELECT q.scope,q.op AS id,q.admitted_at AS admittedAt,q.checks,q.failures,q.diagnostic
      FROM chat_review_queue q JOIN chat_budget_ops o ON o.scope=q.scope AND o.op=q.op
      WHERE (q.phase='manual_required' OR q.diagnostic IS NOT NULL) AND o.state IN ('ready','pending','unknown') ORDER BY q.admitted_at,q.scope,q.op LIMIT ?`,limit).toArray();
 }
 // Explicit owner of the trusted host capability opts in; no default timer
 // or surface is activated by loading the app or opening the ledger.
 function start({periodMs=intervalMs,onError}={}){
  if(!Number.isSafeInteger(periodMs)||periodMs<1||periodMs>2_147_483_647||typeof onError!=='function')throw Error('CHAT_REVIEW_TIMER_CONFIG');
  const run=()=>{let results;try{results=tick()}catch{onError('CHAT_REVIEW_TICK_FAILED');return}
   for(const result of results)if(result.diagnostic)onError(result.diagnostic);
  };
  run();
  const timer=setInterval(run,periodMs);timer.unref?.();
  return ()=>clearInterval(timer);
 }
 return Object.freeze({tick,manual,listRequired,start});
}
