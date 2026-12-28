import {createHash} from 'node:crypto';
import {tokenCost} from '../../src/budget-core.js';
import {reconcileSchema} from './chat-reconciliation.js';
import {exclusiveOpenAIEpoch} from './openai-exclusive-fixture.mjs';
const issuer='openai_responses_verified_v1';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const id=/^[A-Za-z0-9_-]{1,128}$/;const providerID=/^resp_[A-Za-z0-9_-]{1,180}$/;
const requestID=/^[A-Za-z0-9_-]{1,180}$/;
const uint=n=>Number.isSafeInteger(n)&&n>=0&&n<=1e12;
const matchPrice=(a,b)=>a&&b&&['unit','inputMicroUsdPerMillion','outputMicroUsdPerMillion','cachedInputMicroUsdPerMillion','cacheWriteMicroUsdPerMillion'].every(key=>a[key]===b[key]);
const order=d=>[d.scope,d.id,d.attempt,d.intent,d.generation];
const h=s=>createHash('sha256').update(s,'utf8').digest('hex');
export function createOpenAIPhaseJournal({ledger,operator,profileRevision,model,price,beforeDispatchIsCurrent,exclusiveOwner}){
 if(!ledger||!operator||typeof operator!=='object'||!id.test(profileRevision??'')||typeof model!=='string'||!model||price?.unit!=='tokens'||typeof beforeDispatchIsCurrent!=='function')throw Error('TRUSTED_PHASE_JOURNAL_REQUIRED');
 const rates=Object.freeze({...price});tokenCost(0,0,rates);const sql=ledger.sql,tickets=new WeakMap();
 const one=(q,...args)=>sql.exec(q,...args).toArray()[0];
 const phaseEpoch=()=>exclusiveOpenAIEpoch(exclusiveOwner,ledger);
 const ownerEpoch=()=>{const actual=phaseEpoch();if(actual!==null)return actual;return exclusiveOwner!==undefined||one("SELECT 1 AS n FROM sqlite_master WHERE type='table' AND name='openai_exclusive_epochs'")?null:0;};
 if(exclusiveOwner!==undefined&&phaseEpoch()===null)throw Error('EXCLUSIVE_PHASE_OWNERSHIP_REQUIRED');
 ledger.transaction(()=>{reconcileSchema(sql);sql.exec('CREATE TABLE IF NOT EXISTS openai_verified_phases(scope TEXT NOT NULL, op TEXT NOT NULL, attempt TEXT NOT NULL, intent TEXT NOT NULL,generation INTEGER NOT NULL,phase TEXT NOT NULL CHECK(phase IN (\'answer\',\'review\')),profile TEXT NOT NULL,model TEXT NOT NULL,price_json TEXT NOT NULL,request_digest TEXT NOT NULL,trace TEXT NOT NULL UNIQUE, quote_tokens INTEGER NOT NULL,quote_money INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN (\'network_possible\',\'metered\')), provider_response TEXT UNIQUE,provider_request TEXT,terminal TEXT,meter_input INTEGER,meter_output INTEGER,meter_cached INTEGER,meter_cache_write INTEGER,meter_tokens INTEGER,meter_money INTEGER,PRIMARY KEY(scope,op,attempt,generation,phase)) STRICT');if(!sql.exec('PRAGMA table_info(openai_verified_phases)').toArray().some(x=>x.name==='boot_epoch'))sql.exec('ALTER TABLE openai_verified_phases ADD COLUMN boot_epoch INTEGER NOT NULL DEFAULT 0 CHECK(boot_epoch>=0)');sql.exec('CREATE TABLE IF NOT EXISTS openai_verified_seals(scope TEXT NOT NULL,op TEXT NOT NULL,attempt TEXT NOT NULL,intent TEXT NOT NULL,generation INTEGER NOT NULL,profile TEXT NOT NULL,PRIMARY KEY(scope,op,attempt,generation)) STRICT');});
 const valid=b=>b&&typeof b.scope==='string'&&b.scope.length>0&&b.scope.length<=768&&uuid.test(b.id??'')&&uuid.test(b.attempt??'')&&id.test(b.intent??'')&&Number.isSafeInteger(b.generation)&&b.generation>0;
 const row=b=>valid(b)?one('SELECT o.state,o.budget_id,r.state AS budget_state,r.tokens,r.money FROM chat_budget_ops o JOIN budget_receipts r ON r.id=o.budget_id JOIN budget_receipt_holds pin ON pin.id=r.id WHERE o.scope=? AND o.op=? AND o.attempt=? AND o.intent=? AND o.generation=?',...order(b)):null;
 const phases=b=>sql.exec('SELECT * FROM openai_verified_phases WHERE scope=? AND op=? AND attempt=? AND intent=? AND generation=? ORDER BY phase',...order(b)).toArray();
 const eligible=(ps,epoch,recovery)=>epoch!==null&&(recovery===true?epoch>0&&ps.length>0&&ps[0].boot_epoch>0&&ps[0].boot_epoch<epoch&&ps.every(x=>x.boot_epoch===ps[0].boot_epoch&&x.state==='metered'):ps.every(x=>x.boot_epoch===epoch));
 const sameProfile=ps=>ps.every(x=>x.profile===profileRevision&&x.model===model&&matchPrice(rates,JSON.parse(x.price_json)));
 const sealed=b=>one('SELECT profile FROM openai_verified_seals WHERE scope=? AND op=? AND attempt=? AND intent=? AND generation=?',...order(b));
 const validPhase=p=>p&&['answer','review'].includes(p.phase)&&p.profileRevision===profileRevision&&p.model===model&&matchPrice(rates,p.priceSnapshot)&&/^[a-f0-9]{64}$/.test(p.requestDigest??'')&&uuid.test(p.trace??'')&&uint(p.planTokens)&&uint(p.planMoney)&&p.planTokens>0;
 return Object.freeze({
 claim(cap,p){if(cap!==operator||!valid(p?.binding)||!validPhase(p))return null;
  return ledger.transaction(()=>{
   const b=Object.freeze({...p.binding}),o=row(b);
   const epoch=ownerEpoch();if(epoch===null)return null;
   if(!o||o.state!=='pending'||o.budget_state!=='reserved'||sealed(b)||beforeDispatchIsCurrent(b,p.phase)!==true)return null;
   const done=phases(b);if(done.some(x=>x.boot_epoch!==(epoch??0)||x.profile!==profileRevision||x.model!==model||!matchPrice(rates,JSON.parse(x.price_json)))||done.some(x=>x.phase===p.phase)||p.phase==='answer'&&done.length||p.phase==='review'&&(done.length!==1||done[0].phase!=='answer'||done[0].state!=='metered'||done[0].terminal!=='completed'))return null;
   const projectedTokens=done.reduce((s,x)=>s+Math.max(x.quote_tokens,x.meter_tokens??0),p.planTokens),projectedMoney=done.reduce((s,x)=>s+Math.max(x.quote_money,x.meter_money??0),p.planMoney);
   if(!uint(projectedTokens)||!uint(projectedMoney)||projectedTokens>o.tokens||projectedMoney>o.money)return null;
   sql.exec("INSERT INTO openai_verified_phases(scope,op,attempt,intent,generation,phase,profile,model,price_json,request_digest,trace,quote_tokens,quote_money,state,boot_epoch) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'network_possible',?)",...order(b),p.phase,profileRevision,model,JSON.stringify(rates),p.requestDigest,p.trace,p.planTokens,p.planMoney,epoch??0);
   const ticket=Object.freeze({});tickets.set(ticket,{b,phase:p.phase});return ticket;
  });
 },
 observe(cap,ticket,e){const context=cap===operator?tickets.get(ticket):null;if(!context||e?.phase!==context.phase||e?.model!==model||!providerID.test(e?.providerResponseId??'')||!(e.providerRequestId===null||requestID.test(e.providerRequestId??''))||!['completed','incomplete'].includes(e.terminal)||![e.inputTokens,e.outputTokens,e.cachedTokens,e.cacheWriteTokens,e.tokens,e.money].every(uint)||e.tokens!==e.inputTokens+e.outputTokens)return false;
  let expected;try{expected=tokenCost(e.inputTokens,e.outputTokens,rates,e.cachedTokens,e.cacheWriteTokens);}catch{return false;}if(e.money!==expected)return false;
  return ledger.transaction(()=>{
   const {b,phase}=context;const o=row(b);if(!o||!['pending','unknown'].includes(o.state)||o.budget_state!=='reserved')return false;
   const epoch=ownerEpoch(),p=phases(b).find(x=>x.phase===phase);if(!p||epoch===null||p.boot_epoch!==epoch||p.state!=='network_possible'||!sameProfile([p]))return false;
   if(one('SELECT 1 AS n FROM openai_verified_phases WHERE provider_response=?',e.providerResponseId))return false;
   sql.exec("UPDATE openai_verified_phases SET state='metered',provider_response=?,provider_request=?,terminal=?,meter_input=?,meter_output=?,meter_cached=?,meter_cache_write=?,meter_tokens=?,meter_money=? WHERE scope=? AND op=? AND attempt=? AND intent=? AND generation=? AND phase=? AND state='network_possible'",e.providerResponseId,e.providerRequestId,e.terminal,e.inputTokens,e.outputTokens,e.cachedTokens,e.cacheWriteTokens,e.tokens,e.money,...order(b),phase);
   return one('SELECT changes() AS n').n===1;
  });
 },
 sealNoReply(cap,b,{recovery=false}={}){if(cap!==operator||!valid(b))return false;
  return ledger.transaction(()=>{const o=row(b),ps=phases(b);if(!o||!['pending','unknown'].includes(o.state)||o.budget_state!=='reserved'||!eligible(ps,ownerEpoch(),recovery)||!sameProfile(ps))return false;
   sql.exec('INSERT OR IGNORE INTO openai_verified_seals VALUES (?,?,?,?,?,?)',...order(b),profileRevision);return sealed(b)?.profile===profileRevision;});
 },
 publishVerifiedEvidence(cap,b,{recovery=false}={}){if(cap!==operator||!valid(b))return false;
  return ledger.transaction(()=>{
   const o=row(b),s=sealed(b);if(o?.state!=='unknown'||o.budget_state!=='reserved'||s?.profile!==profileRevision)return false;
   const ps=phases(b);if(!ps.length||!eligible(ps,ownerEpoch(),recovery)||!sameProfile(ps)||ps.some(x=>x.state!=='metered'||!providerID.test(x.provider_response??'')))return false;
   const tokens=ps.reduce((n,x)=>n+x.meter_tokens,0),money=ps.reduce((n,x)=>n+x.meter_money,0);if(!uint(tokens)||!uint(money))return false;
   const receipt='phases_'+h(JSON.stringify([order(b),profileRevision,ps.map(x=>[x.phase,x.provider_response])]));
   const fact=JSON.stringify({binding:{scope:b.scope,id:b.id,attempt:b.attempt,intent:b.intent,generation:b.generation},issuer,receipt,outcome:'executed',tokens,money});
   const prior=one('SELECT fact_json FROM chat_trusted_evidence_inbox WHERE scope=? AND op=?',b.scope,b.id);if(prior)return prior.fact_json===fact;
   sql.exec('INSERT INTO chat_trusted_evidence_inbox VALUES (?,?,?)',b.scope,b.id,fact);return true;
  });
 }
 });
}
