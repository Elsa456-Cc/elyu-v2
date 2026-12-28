import {createHash} from 'node:crypto';
import {validateChatRequest,validatePersonaAndMemory} from '../../src/chat-logic.js';
import {assertNoHighRisk} from '../../src/shared/sensitive-core.js';
// Isolated fresh context prototype; no public mount, no existing history import.
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const opcode=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
const pos=x=>Number.isSafeInteger(x)&&x>0;
const hash=x=>createHash('sha256').update(x,'utf8').digest('hex');
const tuple=x=>[x?.deployment,x?.owner,x?.role,x?.conversation].every(id)?[x.deployment,x.owner,x.role,x.conversation]:null;
const scopeOf=lease=>{try{const a=JSON.parse(lease?.scope);return Array.isArray(a)&&a.length===4&&a.every(id)?a:null}catch{return null}};
const cleanKeys=['name','personality','speaking','backstory','look'];
const targetKeys=['deployment','owner','role','conversation','device','session'];
function ownData(value,allowed){
 try{
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const proto=Object.getPrototypeOf(value);if(proto!==Object.prototype&&proto!==null)return null;
  const output=Object.create(null);
  for(const k of Reflect.ownKeys(value)){const d=Object.getOwnPropertyDescriptor(value,k);if(typeof k!=='string'||!allowed.includes(k)||!d?.enumerable||!Object.hasOwn(d,'value'))return null;output[k]=d.value;}
  return output;
 }catch{return null;}
}
export function createStagedChatContext({store,ownerCapability,authority,owner, deployment}){
 if(!store||!ownerCapability||typeof ownerCapability!=='object'||typeof authority?.isCurrent!=='function'||typeof authority?.owns!=='function'||!id(owner)||!id(deployment))throw Error('STAGED_CHAT_HOST_REQUIRED');
 const {sql}=store, read=(q,...a)=>sql.exec(q,...a).toArray()[0],plans=new WeakMap();
 sql.exec('CREATE TABLE IF NOT EXISTS staged_chat_profiles(scope TEXT NOT NULL,generation INTEGER NOT NULL,revision INTEGER NOT NULL,persona_json TEXT NOT NULL,PRIMARY KEY(scope,generation)) STRICT');
 const liveScope=(a,g)=>read('SELECT generation FROM chat_fence_scopes WHERE owner=? AND deployment=? AND role=? AND session=?',a[1],a[0],a[2],a[3])?.generation===g;
 const get=(scope,g)=>read('SELECT revision,persona_json FROM staged_chat_profiles WHERE scope=? AND generation=?',scope,g);
 const owned=(a)=>a&&a[0]===deployment&&a[1]===owner;
 const live=lease=>authority.owns(lease)&&authority.isCurrent(lease)===true;
 function view(plan,lease,operationId){const x=plans.get(plan);return x&&x.operationId===operationId&&x.lease===lease&&live(lease)&&liveScope(x.scope,x.generation)&&get(lease.scope,x.generation)?.revision===x.revision?x:null;}
 return Object.freeze({
  stageRoleProfile(cap,target,options={}){
   if(cap!==ownerCapability)return null;
   const opts=ownData(options,['persona','generation','expectedRevision']);
   if(!opts||!Object.hasOwn(opts,'persona')||!Object.hasOwn(opts,'generation'))return null;
   const {generation,expectedRevision=0}=opts,persona=ownData(opts.persona,cleanKeys),a=tuple(ownData(target,targetKeys));
   if(!owned(a)||!pos(generation)||!Number.isSafeInteger(expectedRevision)||expectedRevision<0||expectedRevision>=Number.MAX_SAFE_INTEGER||!persona||!Object.hasOwn(persona,'name'))return null;
   const p=validatePersonaAndMemory({persona,memory:{summary:''}}).persona;assertNoHighRisk(p);
   return store.transactionSync(()=>{if(!liveScope(a,generation))return null;const scope=JSON.stringify(a),prev=get(scope,generation);if((prev?.revision??0)!==expectedRevision)return null;
    const revision=expectedRevision+1,body=JSON.stringify(p);sql.exec('INSERT INTO staged_chat_profiles VALUES (?,?,?,?) ON CONFLICT(scope,generation) DO UPDATE SET revision=excluded.revision,persona_json=excluded.persona_json',scope,generation,revision,body);return Object.freeze({revision});});
  },
  purgeRetiredProfiles(cap,target,currentGeneration){
   if(cap!==ownerCapability)return null;
   const a=tuple(ownData(target,targetKeys));if(!owned(a)||!pos(currentGeneration))return null;
   return store.transactionSync(()=>{if(!liveScope(a,currentGeneration))return null;sql.exec('DELETE FROM staged_chat_profiles WHERE scope=? AND generation<?',JSON.stringify(a),currentGeneration);return Object.freeze({removed:read('SELECT changes() n').n});});
  },
  prepareFreshTurn(lease,text,operationId){
   const a=scopeOf(lease),g=lease?.deletionGeneration;if(!opcode(operationId)||!owned(a)||!pos(g)||!live(lease)||typeof text!=='string'||!text.trim())return null;
   return store.transactionSync(()=>{if(!live(lease)||!liveScope(a,g))return null;const p=get(lease.scope,g);if(!p)return null;
    assertNoHighRisk(text);const chat=validateChatRequest(Object.assign(Object.create(null),{persona:JSON.parse(p.persona_json),memory:{summary:''},history:[{role:'user',content:text.trim()}],stickers:[],chatLanguage:'auto',untrustedContent:false}));if(chat.history[0]?.content!==text.trim())throw Error('STAGED_CHAT_INPUT_REDACTED');
    const plan=Object.freeze({intent:hash(JSON.stringify(['fresh-context-v1',lease.scope,g,p.revision,operationId,chat.history[0].content]))});
    plans.set(plan,{lease,scope:a,generation:g,revision:p.revision,operationId,chat});return plan;
   });
  },
  current(plan,lease,operationId){return store.transactionSync(()=>Boolean(view(plan,lease,operationId)));},
  // Host-only: call from ledger BEGIN IMMEDIATE using exactly the same SqliteStorage connection.
  currentInTransaction(cap,plan,lease,operationId,txSql){return cap===ownerCapability&&txSql===sql&&store.db?.isTransaction===true&&Boolean(view(plan,lease,operationId));},
  resolve(plan,lease,operationId){return store.transactionSync(()=>{const x=view(plan,lease,operationId);return x?{principal:hash(JSON.stringify(x.scope.slice(0,2))),room:hash(JSON.stringify([...x.scope,x.generation])),chat:structuredClone(x.chat)}:null;});}
 });
}
