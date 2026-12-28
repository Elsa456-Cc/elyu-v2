import {createHmac} from 'node:crypto';
import {MAX_USER_CHARS} from '../../src/chat-logic.js';
import {assertNoHighRisk} from '../../src/shared/sensitive-core.js';
import {createChatLedgerCoordinator} from './chat-ledger-coordinator.js';
import {createOpenAIReviewedBinding} from './openai-reviewed-binding.mjs';
// Isolated, injection-only staging. No external model or public route.
const op=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const tagged=/^SC2_([A-Za-z0-9_-]{43})[A-Za-z0-9_-]{43}$/;
const no=()=>({status:'unavailable'}),invalid=()=>({status:'invalid'});
const plain=x=>x&&typeof x==='object'&&(Object.getPrototypeOf(x)===Object.prototype||Object.getPrototypeOf(x)===null);
function strictInput(o){if(!plain(o)||Reflect.ownKeys(o).length!==2)return null;const i=Object.getOwnPropertyDescriptor(o,'id'),t=Object.getOwnPropertyDescriptor(o,'text');if(!i?.enumerable||!t?.enumerable||!Object.hasOwn(i,'value')||!Object.hasOwn(t,'value')||typeof i.value!=='string'||!op.test(i.value)||typeof t.value!=='string')return null;const text=t.value.trim();if(!text||text.length>MAX_USER_CHARS)return null;try{assertNoHighRisk(text)}catch{return null}return {id:i.value,text};}
export function createStagedReviewedFixture({ledger,authority,context,contextCapability,official,env,fetchImpl,profileRevision,exclusiveOwner,writeMessage,intentKey}){
 if(!ledger?.storage?.db||!contextCapability||!authority||!context||typeof writeMessage!=='function'||typeof fetchImpl!=='function'||fetchImpl===globalThis.fetch||env?.OPENAI_API_KEY!=='fixture-only-never-valid-key-001'||!Buffer.isBuffer(intentKey)||intentKey.length!==32)throw Error('STAGED_DRY_FIXTURE_REQUIRED');
 const k=Buffer.from(intentKey),h=(domain,x)=>createHmac('sha256',k).update(JSON.stringify(['elyu-staged-v2',domain,x]),'utf8').digest('base64url');
 const frames=new WeakMap(),active=new WeakMap();
 const allow=(e,lease)=>{
  if(!e||e.lease!==lease||!authority.owns(lease)||!authority.isCurrent(lease))return false;
  try{return ledger.storage.db.isTransaction===true?context.currentInTransaction(contextCapability,e.plan,lease,e.id,ledger.sql):context.current(e.plan,lease,e.id);}catch{return false;}
 };
 const facade=Object.freeze({owns:l=>authority.owns(l),isCurrent(l){const e=active.get(l);return e?allow(e,l):authority.isCurrent(l);},authorize(frame,target){const entry=frames.get(frame);return entry?(entry.role===target?.role&&entry.conversation===target?.conversation&&allow(entry,entry.lease)?entry.lease:null):authority.authorize(frame,target);}});
 const match=(b,l)=>{const e=active.get(l);return e?.id===b?.id&&e.intent===b.intent&&l.scope===b.scope&&l.deletionGeneration===b.generation&&allow(e,l)?e:null;};
 const provider=createOpenAIReviewedBinding({ledger,official,env,fetchImpl,profileRevision,exclusiveOwner,canUseModel:(b,l)=>Boolean(match(b,l)),sourceInput({binding,lease}){const e=match(binding,lease);return e?context.resolve(e.plan,lease,e.id):null;}});
 const core=createChatLedgerCoordinator({authority:facade,ledger,...provider,writeMessage(sql,x){const entry=active.get(x.scope.lease);if(entry?.id!==x.id||!context.currentInTransaction(contextCapability,entry.plan,entry.lease,x.id,sql))throw Error('STAGED_CONTEXT_STALE_AT_COMMIT');const result=writeMessage(sql,x);if(!context.currentInTransaction(contextCapability,entry.plan,entry.lease,x.id,sql))throw Error('STAGED_CONTEXT_STALE_AFTER_WRITE');return result;}});
 const existing=(frame,target,lease,id,want)=>{const row=ledger.sql.exec('SELECT intent,generation FROM chat_budget_ops WHERE scope=? AND op=?',lease.scope,id).toArray()[0];if(!row)return null;const previous=core.status(frame,target,id);return row.generation!==lease.deletionGeneration||!authority.isCurrent(lease)||previous.status==='unavailable'||!tagged.test(row.intent)?no():tagged.exec(row.intent)[1]===want?previous:{status:'conflict'};};
 return Object.freeze({
  status:core.status,cancel:core.cancel,onAuthorityChange:core.onAuthorityChange,recoverAfterExclusiveStart:provider.recoverAfterExclusiveStart,
  async submit(frame,target,body){
   try{
    const lease=authority.authorize(frame,target);if(!lease||!authority.isCurrent(lease))return no();
    const input=strictInput(body);if(!input)return invalid();const {id,text}=input,want=h('text',text);
    const prior=existing(frame,target,lease,id,want);if(prior)return prior;
    let plan;try{plan=context.prepareFreshTurn(lease,text,id)}catch{return invalid()}
    if(!plan||!context.current(plan,lease,id))return no();
    const intent='SC2_'+want+h('context',plan.intent);if(!tagged.test(intent))return no();
    const privateFrame=Object.freeze({}),entry=Object.freeze({lease,plan,id,intent,role:target.role,conversation:target.conversation});
    frames.set(privateFrame,entry);active.set(lease,entry);
    try{const result=await core.submit(privateFrame,target,{id,text,intent,reserved:0});return ['conflict','unavailable'].includes(result.status)?existing(frame,target,lease,id,want)??result:result;}finally{frames.delete(privateFrame);active.delete(lease);}
   }catch{return no();}
  }
 });
}
