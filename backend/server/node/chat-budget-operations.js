// Internal same-SQLite domain. No HTTP exposure. The authority below must be a
// trusted host capability; user input cannot supply a verified scope or proof.
import {randomUUID} from 'node:crypto';
import {reconcileSchema,enrollReview} from './chat-reconciliation.js';
const ID=/^[A-Za-z0-9_-]{1,128}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const valid=x=>typeof x==='string'&&ID.test(x);
export class ChatBudgetOperations {
 constructor(ledger,authorize=()=>false){
  this.ledger=ledger;
  this.sql=ledger.sql;
  this.authorize=authorize;
  this.ledger.transaction(()=>{
   this.sql.exec(`CREATE TABLE IF NOT EXISTS chat_budget_ops(
   scope TEXT NOT NULL, op TEXT NOT NULL, intent TEXT NOT NULL, attempt TEXT NOT NULL UNIQUE, budget_id TEXT NOT NULL UNIQUE,
   state TEXT NOT NULL DEFAULT 'ready' CHECK(state IN ('ready','pending','unknown','committed','cancelled')), message_ref TEXT,
   generation INTEGER NOT NULL DEFAULT 0 CHECK(generation>=0),
   PRIMARY KEY(scope,op),CHECK((state='committed')=(message_ref IS NOT NULL)))`);
   reconcileSchema(this.sql);
   if(!this.sql.exec('PRAGMA table_info(chat_budget_ops)').toArray().some(x=>x.name==='generation'))this.sql.exec('ALTER TABLE chat_budget_ops ADD COLUMN generation INTEGER NOT NULL DEFAULT 0 CHECK(generation>=0)');
  });
 }
 #key(s,id){
  if(typeof id!=='string'||!UUID.test(id)||!s||!Number.isSafeInteger(s.generation)||s.generation<1)return null;
  const a=[s.deploy,s.owner,s.role,s.thread];
  return a.every(valid)?[JSON.stringify(a),id.toLowerCase()]:null;
 }
 #auth(s,a,action){
  if(!a)return false;
  try{return this.authorize(s,action)===true}catch{return false}
 }
 #row(a){return this.sql.exec('SELECT intent,attempt,budget_id,state,message_ref,generation FROM chat_budget_ops WHERE scope=? AND op=?',...a).toArray()[0];}
 #move(a,attempt,state,ref){this.sql.exec('UPDATE chat_budget_ops SET state=?,message_ref=? WHERE scope=? AND op=? AND attempt=?',state,ref,...a,attempt);}
 lookup(s,id){
  const a=this.#key(s,id);
  if(!this.#auth(s,a,'read'))return null;
  const r=this.#row(a);
  if(r?.generation!==s.generation)return null;
  const final=this.sql.exec("SELECT outcome FROM chat_verified_finality WHERE scope=? AND op=?",...a).toArray()[0]?.outcome;
  if(final==='settled_without_reply')return {state:final,messageRef:null};
  const phase=r.state==='unknown'?this.sql.exec("SELECT phase FROM chat_review_queue WHERE scope=? AND op=?",...a).toArray()[0]?.phase:null;
  return {state:r.state,messageRef:r.message_ref,...(phase==='manual_required'?{review:phase}:{})};
 }
 admit(s,{id,intent,plan}){
  const a=this.#key(s,id);
  if(!valid(intent)||!a)return null;
  return this.ledger.transaction(({reserve})=>{
   if(!this.#auth(s,a,'send'))return null;
   const r=this.#row(a);
   if(r)return r.generation!==s.generation?null:r.intent===intent?{created:false,state:r.state}:{conflict:true};
   const b=reserve(plan);
   if(!b.allowed)return b;
   const attempt=randomUUID();
   this.sql.exec("INSERT INTO chat_budget_ops(scope,op,intent,attempt,budget_id,state,message_ref,generation) VALUES (?,?,?,?,?,'ready',NULL,?)",...a,intent,attempt,b.id,s.generation);
   enrollReview(this.sql,...a,this.ledger.clock());
   return {created:true,attempt};
  });
 }
 claim(s,id,attempt){
  const a=this.#key(s,id);
  if(!a)return false;
  return this.ledger.transaction(()=>{
   if(!this.#auth(s,a,'send'))return false;
   const r=this.#row(a);
   if(!r||r.generation!==s.generation||r.attempt!==attempt||r.state!=='ready')return false;
   this.#move(a,attempt,'pending',null);return true;
  });
 }
 cancel(s,id){
  const a=this.#key(s,id);
  if(!a)return false;
  return this.ledger.transaction(({settle})=>{
   if(!this.#auth(s,a,'cancel'))return false;
   const r=this.#row(a);
   if(!r||r.generation!==s.generation||!['ready','pending'].includes(r.state))return false;
   if(r.state==='pending'){this.#move(a,r.attempt,'unknown',null);return true}
   if(!settle(r.budget_id,{tokens:0,money:0,notSent:true}).updated)throw Error('CHAT_BUDGET_STATE');
   this.#move(a,r.attempt,'cancelled',null);this.sql.exec('DELETE FROM chat_review_queue WHERE scope=? AND op=?',...a);return true;
  });
 }
 // Internal loss recorder cannot release a hold or move any other attempt.
 markUnknown(s,id,attempt){
  const a=this.#key(s,id);
  if(!a)return false;
  return this.ledger.transaction(()=>{
   const r=this.#row(a);
   if(!r||r.generation!==s.generation||r.attempt!==attempt||r.state!=='pending')return false;
   this.#move(a,attempt,'unknown',null);return true;
  });
 }
 // For trusted internal reconciliation only: same SQLite and synchronous durable
 // message writer, checking the real provider receipt before calling.
 commit(s,id,attempt,actual,persistReceipt){
  const a=this.#key(s,id);
  if(!a||actual?.notSent||typeof persistReceipt!=='function')return false;
  return this.ledger.transaction(({settle})=>{
   if(!this.#auth(s,a,'commit'))return false;
   const r=this.#row(a);
   if(!r||r.generation!==s.generation||r.attempt!==attempt||!['unknown','pending'].includes(r.state))return false;
   if(!settle(r.budget_id,actual).updated)return false;
   const ref=persistReceipt(this.sql);
   if(ref instanceof Promise)void ref.catch(()=>{});
   if(!valid(ref))throw Error('CHAT_MESSAGE_NOT_DURABLE');
   this.#move(a,attempt,'committed',ref);this.sql.exec('DELETE FROM chat_review_queue WHERE scope=? AND op=?',...a);return true;
  });
 }
}
