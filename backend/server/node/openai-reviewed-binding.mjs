import {planBudget,tokenCost} from '../../src/budget-core.js';
import {validateChatRequest} from '../../src/chat-logic.js';
import {createPinnedResponsesTransport} from './openai-pinned-responses.mjs';
import {createOpenAIPhaseJournal} from './openai-phase-journal.mjs';
import {exclusiveOpenAIEpoch} from './openai-exclusive-fixture.mjs';
const ENDPOINT='https://api.openai.com/v1/responses',LIMIT=256;
// Not mounted: inject only trusted server-owned sources and a reviewed fixed profile.
export function createOpenAIReviewedBinding({ledger,official,env,fetchImpl,profileRevision,sourceInput,canUseModel,exclusiveOwner}){
 if(typeof official?.run!=='function'||typeof sourceInput!=='function'||typeof canUseModel!=='function'||typeof fetchImpl!=='function')throw Error('TRUSTED_REVIEW_HOST_REQUIRED');
 const model=env.OPENAI_MODEL;if(!model)throw Error('EXPLICIT_MODEL_REQUIRED');
 const snap=Object.freeze({...env});
 const upper=planBudget(snap,'general','model',ENDPOINT,{body:JSON.stringify({model,max_output_tokens:LIMIT,pad:'x'.repeat(98_304)})});
 if(!upper)throw Error('LINKED_BUDGET_REQUIRED');
 const reserve=Object.freeze({pool:'general',tokens:upper.tokens*2,money:upper.money*2});
 const capability=Object.freeze({}),running=new Map(),attested=new WeakMap(),meters=new WeakSet(),finishedLocal=new WeakSet();
 const live=b=>{const e=running.get(b.attempt);if(e?.binding!==b||e.closed||canUseModel(b,e.lease)!==true)throw Error('OPENAI_LEASE_STALE');e.assertLive();return true;};
 const j=createOpenAIPhaseJournal({ledger,operator:capability,profileRevision,model,price:upper.rate,exclusiveOwner,beforeDispatchIsCurrent(b){
  const e=running.get(b.attempt);try{return Boolean(e&&['scope','id','attempt','intent','generation'].every(k=>b[k]===e.binding[k])&&live(e.binding));}catch{return false;}
 }});
 const transport=createPinnedResponsesTransport({env:snap,fetchImpl,profileRevision,
  claim:p=>j.claim(capability,p),
  observe:(t,f)=>j.observe(capability,t,f)
 });
 const provider=Object.freeze({async run({binding,attempt,lease,text,signal,assertLive}){
  if(!Object.isFrozen(binding)||binding.attempt!==attempt||binding.scope!==lease?.scope||binding.generation!==lease?.deletionGeneration||typeof assertLive!=='function'||running.has(attempt))throw Error('LINKED_OPERATION_REQUIRED');
  const entry={binding,lease,assertLive,closed:false};running.set(attempt,entry);
  try{
   live(binding);const sourced=await sourceInput({binding,lease,text});live(binding);
   if(typeof sourced?.principal!=='string'||!sourced.principal||typeof sourced.room!=='string'||!sourced.room)throw Error('SCOPED_CHAT_CONTEXT_REQUIRED');
   const input=validateChatRequest(sourced.chat);if(input.history.at(-1)?.content!==text)throw Error('SCOPED_CHAT_TEXT_MISMATCH');
   // Durable reply/notice does not prove client receipt. No scoped delivery ACK exists yet.
   const records=[];let reviewedDraft;
   const out=await official.run({input,principal:sourced.principal,room:sourced.room,reviewEnabled:true,linkedDisclosure:Object.freeze({committed:false}),signal,
    rateAllowed:async()=>live(binding),budgetReady:async()=>live(binding),
    async callModel({kind,instructions,input:messages,draft,signal:inner}){
      live(binding);if(kind!==(records.length===0?'answer':records.length===1?'review':''))throw Error('INVALID_REVIEW_PHASE');
      const result=await transport.call({binding,phase:kind,instructions,input:messages,outputLimit:LIMIT,signal:inner,assertLive:()=>live(binding)});
      live(binding);const u=result.usage;
      records.push({tokens:u.totalTokens,money:tokenCost(u.inputTokens,u.outputTokens,upper.rate,u.cachedTokens??0,u.cacheWriteTokens??0)});
      if(kind==='review')reviewedDraft=draft;return result;
    }
   });
   live(binding);if(records.length!==2||out.reply!==reviewedDraft||!Array.isArray(out.notices)||out.notices.length>3||out.notices.some(n=>!n||!['disclosure','warning'].includes(n.kind)||typeof n.text!=='string'||n.text.length>1000||typeof n.mandatory!=='boolean'))throw Error('TRUSTED_APPROVAL_REQUIRED');
   const usage=Object.freeze(records.reduce((a,p)=>({tokens:a.tokens+p.tokens,money:a.money+p.money}),{tokens:0,money:0}));meters.add(usage);
   const notices=Object.freeze(out.notices.map(n=>Object.freeze({kind:n.kind,text:n.text,mandatory:n.mandatory})));
   const result=Object.freeze({state:'committed',reply:out.reply,actual:usage.money,usage,notices});attested.set(result,Object.freeze({binding,lease}));return result;
  }finally{entry.closed=true;running.delete(attempt);finishedLocal.add(binding);}
 },afterAttempt({binding}){
  if(!binding||running.has(binding.attempt)||!finishedLocal.delete(binding))return;
  const row=ledger.sql.exec('SELECT state FROM chat_budget_ops WHERE scope=? AND op=? AND attempt=? AND intent=? AND generation=?',binding.scope,binding.id,binding.attempt,binding.intent,binding.generation).toArray()[0];
  if(row?.state!=='unknown')return;
  if(j.sealNoReply(capability,binding))j.publishVerifiedEvidence(capability,binding);
 }});
 function recoverAfterExclusiveStart({limit=32}={}){
  const epoch=exclusiveOpenAIEpoch(exclusiveOwner,ledger);
  if(epoch===null)throw Error('EXCLUSIVE_RESTART_PROOF_REQUIRED');
  if(!Number.isSafeInteger(limit)||limit<1||limit>200)throw Error('EXCLUSIVE_RESTART_LIMIT');
  const sql=ledger.sql;
  // Restrict recovery to rows created by a prior exclusive owner, current frozen
  // pricing profile, all dispatched phases metered. No timeout-derived proof.
  const candidates=sql.exec(`SELECT o.scope,o.op AS id,o.attempt,o.intent,o.generation FROM chat_budget_ops o
   WHERE o.state IN ('pending','unknown')
   AND EXISTS (SELECT 1 FROM openai_verified_phases p WHERE p.scope=o.scope AND p.op=o.op AND p.attempt=o.attempt AND p.intent=o.intent AND p.generation=o.generation)
   AND NOT EXISTS (SELECT 1 FROM chat_trusted_evidence_inbox i WHERE i.scope=o.scope AND i.op=o.op)
   AND NOT EXISTS (SELECT 1 FROM openai_verified_phases p WHERE p.scope=o.scope AND p.op=o.op AND p.attempt=o.attempt AND p.intent=o.intent AND p.generation=o.generation
      AND (p.boot_epoch=0 OR p.boot_epoch>=? OR p.state!='metered' OR p.profile!=? OR p.model!=? OR p.price_json!=?))
   AND 1=(SELECT COUNT(DISTINCT p.boot_epoch) FROM openai_verified_phases p WHERE p.scope=o.scope AND p.op=o.op AND p.attempt=o.attempt AND p.intent=o.intent AND p.generation=o.generation)
   ORDER BY o.scope,o.op LIMIT ?`,epoch,profileRevision,model,JSON.stringify({...upper.rate}),limit).toArray();
  let published=0;
  for(const b of candidates){
   if(exclusiveOpenAIEpoch(exclusiveOwner,ledger)!==epoch)throw Error('EXCLUSIVE_RESTART_PROOF_EXPIRED');
   // First seal prevents phases from being added, including across interrupted
   // recovery. An interrupted recovery restarts from the same durable rows.
   if(!j.sealNoReply(capability,b,{recovery:true}))continue;
   ledger.transaction(()=>{
    if(exclusiveOpenAIEpoch(exclusiveOwner,ledger)!==epoch)throw Error('EXCLUSIVE_RESTART_PROOF_EXPIRED');
    sql.exec("UPDATE chat_budget_ops SET state='unknown' WHERE scope=? AND op=? AND attempt=? AND intent=? AND generation=? AND state='pending'",b.scope,b.id,b.attempt,b.intent,b.generation);
   });
   if(j.publishVerifiedEvidence(capability,b,{recovery:true}))published++;
  }
  return Object.freeze({examined:candidates.length,published});
 }
 return Object.freeze({provider,recoverAfterExclusiveStart,pricing:Object.freeze({reserve:()=>reserve,actual:u=>meters.has(u)?u:null}),acceptReviewedResult(result,{attempt,lease}){const p=attested.get(result);return Boolean(p&&p.binding.attempt===attempt&&p.lease===lease);}});
}
