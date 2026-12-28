import {createHash} from 'node:crypto';
import {BudgetLedger} from '../../src/budget-core.js';
import {createChatLedgerCoordinator} from './chat-ledger-coordinator.js';
import {createChatReceiptAuthority} from './chat-receipt-authority.js';
import {createDeploymentSessions,createTrustedChatSessionAdapter} from './chat-session-adapter.js';
import {createChatRoleFence} from './chat-role-fence.js';
import {createOpenAIReviewedBinding} from './openai-reviewed-binding.mjs';
import {createChatReconciliation} from './chat-reconciliation.js';
import {exclusiveOpenAIEpoch} from './openai-exclusive-fixture.mjs';
const uid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const target=Object.freeze({role:'lin',conversation:'one'});
const identity=Object.freeze({deployment:'local-fixture',owner:'fixture-owner',device:'browser-fixture'});
const expected=Object.freeze({...identity,role:target.role,session:target.conversation});
const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
const json=(body,status=200)=>Response.json(body,{status,headers});
const missing=()=>json({status:'unavailable'},404);
const key=(scope)=>JSON.stringify([scope.deploy,scope.owner,scope.role,scope.thread]);
function completeParagraphs(text){const s=text.split(/(\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)*)/),a=[];for(let i=0;i<s.length;i+=2){const p=s[i]+(s[i+1]??'');if(p)a.push(p);}return a;}
// Explicit synthetic 04zm prototype. Not imported by server main.
export function createReviewedPinned04zmFixture({store,exclusiveOwner,official,fetchFixture,modelEnv,fixtureFaultAfterWrites,fixtureBeforeFrame}){
 if(typeof fetchFixture!=='function'||fetchFixture===globalThis.fetch||modelEnv?.OPENAI_API_KEY!=='fixture-only-never-valid-key-001')throw Error('INJECTED_PINNED_FIXTURE_REQUIRED');
 const env=Object.freeze({...modelEnv});
 const ledger=new BudgetLedger(store,env),sessions=createDeploymentSessions(store),fence=createChatRoleFence(store);
 const authAdapter=createTrustedChatSessionAdapter({sessions,roleFence:fence});let boot,closed=false;const active=new Set();
 const authority=createChatReceiptAuthority((frame,t)=>boot?.current()&&authAdapter.resolve(frame,t));
 store.sql.exec('CREATE TABLE IF NOT EXISTS reviewed_04zm_reply(scope TEXT NOT NULL, generation INTEGER NOT NULL, op TEXT NOT NULL, reply TEXT NOT NULL, notices TEXT NOT NULL, PRIMARY KEY(scope,generation,op)) STRICT');
 store.sql.exec('CREATE TABLE IF NOT EXISTS reviewed_04zm_disclosure(scope TEXT NOT NULL, generation INTEGER NOT NULL, PRIMARY KEY(scope,generation)) STRICT');
 const binding=createOpenAIReviewedBinding({ledger,official,env,profileRevision:'pinned-browser-fixture',exclusiveOwner,fetchImpl:fetchFixture,
  canUseModel:(_,lease)=>authority.isCurrent(lease),
  sourceInput({binding,text}){return {principal:binding.scope,room:'synthetic-04zm-single-room',chat:{persona:{name:'合成角色',personality:'平静',speaking:'简短',backstory:'测试'},memory:{summary:''},history:[{role:'user',content:text}]}};}
 });
 const api=createChatLedgerCoordinator({authority,ledger,...binding,writeMessage(sql,{scope,id,reply,notices}){
  if(!Array.isArray(notices))throw Error('REVIEWED_NOTICE_MISSING');
  sql.exec('INSERT INTO reviewed_04zm_reply VALUES (?,?,?,?,?)',key(scope),scope.generation,id,reply,JSON.stringify(notices));
  if(notices.some(x=>x.kind==='disclosure'&&x.mandatory===true))sql.exec('INSERT OR IGNORE INTO reviewed_04zm_disclosure VALUES (?,?)',key(scope),scope.generation);
  fixtureFaultAfterWrites?.();return id;
 }});
 const epoch=exclusiveOpenAIEpoch(exclusiveOwner,ledger);if(epoch===null)throw Error('PINNED_EXCLUSIVE_BOOT_REQUIRED');
 boot=Object.freeze({current:()=>exclusiveOpenAIEpoch(exclusiveOwner,ledger)===epoch});
 const op=Object.freeze({}),reconcile=createChatReconciliation({ledger,operatorCapability:op,readVerifiedEvidence:(_binding,read)=>read()});
 const recovery=binding.recoverAfterExclusiveStart();reconcile.tick();
 const get=(frame,lease,id,metadataOnly=false)=>{if(!authority.isCurrent(lease))return {status:'unavailable'};const p=api.status(frame,target,id);
  if(p.status!=='committed')return {status:p.status,...(p.review==='manual_required'?{review:p.review}:{})};
  if(metadataOnly)return {status:'committed'};
  const row=store.sql.exec('SELECT reply,notices FROM reviewed_04zm_reply WHERE scope=? AND generation=? AND op=?',lease.scope,lease.deletionGeneration,id).toArray()[0];
  if(!authority.isCurrent(lease))return {status:'unavailable'};
  return row?{status:'committed',reply:row.reply,notices:JSON.parse(row.notices)}:{status:'unknown'};
 };
 const good=(r,c)=>r===target.role&&c===target.conversation;
 return Object.freeze({
  enrollOnlySynthetic(){if(!fence.registerTrustedScope(expected).ok)throw Error('FIXTURE_SCOPE_FAILED');const session=sessions.issueOnlyAfterTrustedPairing(identity),deviceSession=sessions.authenticate(session)?.session;const grant=fence.grantTrustedDevice({...expected,deviceSession});if(!grant.ok)throw Error('FIXTURE_GRANT_FAILED');return {session,grant:grant.credential};},
  revokeOnlySynthetic(){const ok=fence.revokeTrustedDevice(expected);api.onAuthorityChange();return ok;},
  deleteOnlySynthetic(){const ok=fence.advanceTrustedDeletion(expected);api.onAuthorityChange();return ok;},
  recoverOnlySynthetic(){return recovery;},
  reconcileOnlySynthetic(){if(!boot.current())throw Error('PINNED_EXCLUSIVE_BOOT_REQUIRED');return reconcile.tick();},
  async drain(){closed=true;await Promise.allSettled([...active]);},
  async fetch(req){const u=new URL(req.url);if(!u.pathname.startsWith('/api/web04zm/'))return null;if(closed||!boot.current()||req.headers.get('Sec-Fetch-Site')==='cross-site')return missing();
   const action=u.pathname.slice('/api/web04zm/'.length),frame=authAdapter.frameForRequest(req),lease=authority.authorize(frame,target);if(!authority.isCurrent(lease))return missing();
   if(req.method==='GET'&&action==='capabilities')return json({mock:true,reviewedOnly:true,role:target.role,conversation:target.conversation,storageNamespace:createHash('sha256').update(JSON.stringify([lease.scope,lease.deletionGeneration])).digest('hex')});
   if(req.method==='GET'&&['receipt','budget'].includes(action)){
    const {searchParams:q}=u;if(!good(q.get('role'),q.get('conversation')))return missing();
    if(action==='budget'){const b=ledger.status().scopes.general;return json({mock:true,calls:b.calls,chargedMicroUsd:b.chargedMicroUsd,reportedMicroUsd:b.reportedMicroUsd,reportedTokens:b.reportedTokens});}
    const id=q.get('id');if(!uid.test(id??''))return missing();const p=get(frame,lease,id,q.get('metadata')==='1');return p.status==='unavailable'?missing():json(p);
   }
   if(req.method!=='POST'||!['send','stop'].includes(action)||req.headers.get('Origin')!==u.origin)return missing();
   if(req.headers.get('Content-Type')?.split(';',1)[0]!=='application/json')return json({status:'invalid'},415);
   let b;try{b=await req.json()}catch{return json({status:'invalid'},400)}
   if(!good(b?.role,b?.conversation)||!authority.isCurrent(lease))return missing();
   if(!uid.test(b?.id??''))return json({status:'invalid'},400);
   if(action==='stop'){const p=api.cancel(frame,target,b.id);return p.status==='unavailable'?missing():json({status:p.status});}
   if(typeof b.text!=='string'||b.text.length>2000||!b.text.trim())return json({status:'invalid'},400);
   const safeInput={id:b.id,intent:createHash('sha256').update(b.text).digest('hex'),text:b.text,reserved:0};
   const enc=new TextEncoder();let alive=true;
   return new Response(new ReadableStream({start(controller){
    const send=(event,data)=>{if(!alive||!authority.isCurrent(lease))return false;controller.enqueue(enc.encode('event: '+event+'\ndata: '+JSON.stringify({id:b.id,...data})+'\n\n'));return true;};
    const job=api.submit(frame,target,safeInput).then(async p=>{
     if(!alive||!authority.isCurrent(lease))return;
     if(p.status!=='committed'){send('receipt',{status:p.status,...(p.review==='manual_required'?{review:p.review}:{})});return;}
     const saved=get(frame,lease,b.id);if(saved.status!=='committed')return;
     const parts=completeParagraphs(saved.reply);for(let index=0;index<parts.length;index++){if(fixtureBeforeFrame)await fixtureBeforeFrame(index);if(!send('reviewed_segment',{index,text:parts[index],...(index===0?{notices:saved.notices}:{})}))return;}
     send('receipt',saved);
    }).catch(()=>send('receipt',{status:'unknown'})).finally(()=>{if(alive)controller.close();alive=false;});active.add(job);void job.then(()=>active.delete(job),()=>active.delete(job));
   },cancel(){alive=false}}),{headers:{...headers,'Content-Type':'text/event-stream; charset=utf-8'}});
  }
 });
}
