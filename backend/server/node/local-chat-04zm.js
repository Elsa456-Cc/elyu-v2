import { createHash,timingSafeEqual } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { BudgetLedger } from '../../src/budget-core.js';
import { createChatReceiptAuthority } from './chat-receipt-authority.js';
import { createChatLedgerCoordinator } from './chat-ledger-coordinator.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const h=s=>createHash('sha256').update(s,'utf8').digest();
const hdr={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
const json=(value,status=200)=>Response.json(value,{status,headers:hdr});
const missing=()=>json({status:'unavailable'},404);
export function createLocalChat04zm({store,cookieToken,onProviderCall=()=>{},deltaMs=450,beforeSecondDelta=async()=>{},acquireEpoch=()=>({epoch:1,current:()=>true})}){
 if(!/^[0-9a-f]{64}$/.test(cookieToken)||!Number.isFinite(deltaMs)||deltaMs<100||deltaMs>1000)throw Error('LOCAL_FIXTURE_GRANT_REQUIRED');
 let owner,closing=false;const active=new Set();
 let fixed=Object.freeze({deployment:'local-fixture',owner:'fixture-owner',role:'lin',conversation:'one',session:'fixture-browser',sessionEpoch:1,deletionGeneration:1});
 const caps={dailyTokens:10000,monthlyMicroUsd:800000,callTokens:3000,callMicroUsd:100000};
 const bank=new BudgetLedger(store,{BUDGET_ENABLED:'true',BUDGET_CONFIG_JSON:JSON.stringify({global:caps,pools:{general:caps,voice:caps,health:caps},rates:{}})});
 const scope=JSON.stringify([fixed.deployment,fixed.owner,fixed.role,fixed.conversation]);
 store.sql.exec('CREATE TABLE IF NOT EXISTS local_04zm_replies(scope TEXT NOT NULL, op TEXT NOT NULL, reply TEXT NOT NULL, PRIMARY KEY(scope,op)) STRICT');
 const authority=createChatReceiptAuthority((frame,target)=>frame===fixed&&owner?.current()&&target.role===fixed.role&&target.conversation===fixed.conversation?fixed:null);
 const api=createChatLedgerCoordinator({authority,ledger:bank,allowSyntheticProvider:true,provider:{async run({text,signal,onDelta}){onProviderCall();const parts=['收到这条测试消息。','内容：'+text];for(const [i,part] of parts.entries()){if(i===1)await beforeSecondDelta();await sleep(deltaMs,undefined,{signal});onDelta(part)}return {state:'committed',reply:parts.join(''),actual:21,usage:{known:true,tokens:11,money:21}};}},pricing:{reserve:()=>({pool:'general',tokens:2500,money:50}),actual:u=>u?.known===true?{tokens:u.tokens,money:u.money}:null},writeMessage(sql,x){sql.exec('INSERT INTO local_04zm_replies VALUES (?,?,?)',scope,x.id,x.reply);return x.id;}});
 owner=acquireEpoch();fixed=Object.freeze({...fixed,sessionEpoch:owner.epoch});
 const validTarget=(r,c)=>r===fixed.role&&c===fixed.conversation;
 const project=(target,id)=>{const value=api.status(fixed,target,id);if(value.status!=='committed')return {status:value.status,...(value.status==='unknown'&&value.review==='manual_required'?{review:'manual_required'}:{})};const reply=store.sql.exec('SELECT reply FROM local_04zm_replies WHERE scope=? AND op=?',scope,id).toArray()[0]?.reply;return typeof reply==='string'?{status:'committed',reply}:{status:'unknown'};};
 return Object.freeze({async drain(){closing=true;await Promise.allSettled([...active])}, async fetch(req){
  const u=new URL(req.url), rel=u.pathname.slice('/api/web04zm/'.length);
  if(!u.pathname.startsWith('/api/web04zm/'))return null;
  if(closing||!owner.current())return missing();
  const provided=(req.headers.get('Cookie')||'').split(';').map(x=>x.trim()).filter(x=>x.startsWith('ELYU_FIXTURE_CHAT='));
  if(provided.length!==1||!timingSafeEqual(h(provided[0].slice('ELYU_FIXTURE_CHAT='.length)),h(cookieToken)))return missing();
  if(req.headers.get('Sec-Fetch-Site')==='cross-site')return missing();
  if(req.method==='GET'&&rel==='capabilities')return json({mock:true,role:fixed.role,conversation:fixed.conversation});
  if(req.method==='GET'&&(rel==='budget'||rel==='receipt')){
   const role=u.searchParams.get('role'),conversation=u.searchParams.get('conversation'),id=u.searchParams.get('id');if(!validTarget(role,conversation))return missing();
   if(rel==='budget'){const general=bank.status().scopes.general;return json({mock:true,calls:general.calls,reportedMicroUsd:general.reportedMicroUsd})}
   if(!UUID.test(id??''))return missing();const result=project({role,conversation},id);return result.status==='unavailable'?missing():json(result);
  }
  if(req.method!=='POST'||rel!=='send')return missing();
  if(req.headers.get('Origin')!==u.origin)return missing();
  if(req.headers.get('Content-Type')?.split(';',1)[0]!=='application/json')return json({status:'invalid'},415);
  let b;try{b=await req.json()}catch{return json({status:'invalid'},400)}
  if(!b||!validTarget(b.role,b.conversation))return missing();
  if(!UUID.test(b.id??'')||typeof b.text!=='string'||b.text.length>2000||!b.text.trim())return json({status:'invalid'},400);
  const target={role:b.role,conversation:b.conversation},input={id:b.id,intent:h(b.text).toString('hex'),text:b.text,reserved:0};
  let opened=true;const enc=new TextEncoder();
  return new Response(new ReadableStream({start(ctrl){
   const write=(event,value)=>{if(opened)ctrl.enqueue(enc.encode('event: '+event+'\ndata: '+JSON.stringify({id:b.id,...value})+'\n\n'))};
   const job=api.submit(fixed,target,input,{publish:text=>write('delta',{text})}).then(result=>{write('receipt',result.status==='committed'?project(target,b.id):{status:result.status,...(result.status==='unknown'&&result.review==='manual_required'?{review:'manual_required'}:{})})}).catch(()=>write('receipt',{status:'unknown'})).finally(()=>{if(opened)ctrl.close();opened=false});active.add(job);void job.then(()=>active.delete(job),()=>active.delete(job));
  },cancel(){opened=false}}),{headers:{...hdr,'Content-Type':'text/event-stream; charset=utf-8'}});
 }});
}
