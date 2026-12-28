import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {decodeStream} from '../protocol/stream.mjs';
import {SqliteStorage} from '../server/node/sqlite.js';
import {BudgetLedger} from '../src/budget-core.js';

function stalled(mode){
 let cancelled=0,ctrl;
 const body=new ReadableStream({start(c){ctrl=c},cancel(){cancelled++;return new Promise(()=>{})}});
 const response=new Response(body,{headers:{'content-type':mode==='invalid'?'text/plain':'text/event-stream'}});
 const ac=new AbortController();
 const iterator=decodeStream('responses',response,{requestId:'test',current:()=>true,signal:ac.signal,
  idleMs:mode==='idle'?30:1500,totalMs:mode==='total'?40:3000});
 return {iterator,ac,ctrl,closed(){assert.equal(cancelled,1);assert.equal(body.locked,false)}};
}
for(const mode of ['idle','total','abort','invalid','break']){
 test('stream cleanup: '+mode,{timeout:2500},async()=>{
  const {iterator,ac,closed,ctrl}=stalled(mode);
  if(mode==='invalid'){await assert.rejects(iterator.next(),/SSE_REQUIRED/);closed();return}
  await iterator.next();
  if(mode==='break'){await iterator.return();closed();return}
  const next=iterator.next();
  if(mode==='abort'){ac.abort();await assert.rejects(next,{name:'AbortError'})}
  else{
   const heartbeat=mode==='total'?setInterval(()=>ctrl.enqueue(Buffer.from(':ping\n\n')),5):null;
   try{assert.match((await next).value,/PROVIDER_STREAM_TIMEOUT/)}finally{clearInterval(heartbeat)}
  }
  closed();
 });
}
const cap={dailyTokens:2000000,monthlyMicroUsd:3000000,callTokens:6000,callMicroUsd:5000};
const env={BUDGET_ENABLED:'true',BUDGET_CONFIG_JSON:JSON.stringify({global:cap,pools:{general:cap,voice:cap,health:cap},rates:{}})};
const start=Date.UTC(2026,11,30,12);
const plan={pool:'general',tokens:500,money:300};
function temp(t){
 const dir=mkdtempSync(join(tmpdir(),'elyu-soak-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return join(dir,'budget.sqlite');
}
test('abrupt process exit after reservation, WAL recovery, original-day settlement, repeat ignored',t=>{
 const path=temp(t);
 const child=spawnSync(process.execPath,['--input-type=module','-e',`
 import {SqliteStorage} from '${new URL('../server/node/sqlite.js',import.meta.url)}';
 import {BudgetLedger} from '${new URL('../src/budget-core.js',import.meta.url)}';
 const store=new SqliteStorage(process.argv[1]);
 const ledger=new BudgetLedger(store,${JSON.stringify(env)},()=>${start});
 if(!ledger.reserve(${JSON.stringify(plan)}).allowed)throw Error('reserve failed');
 process.kill(process.pid,'SIGKILL');
 `,path],{timeout:5000});
 assert.equal(child.signal,'SIGKILL');
 const s=new SqliteStorage(path);t.after(()=>s.close());
 let now=start;
 const ledger=new BudgetLedger(s,env,()=>now);
 assert.equal(ledger.status().scopes.general.chargedTokens,500);
 assert.equal(ledger.status().scopes.general.reportedTokens,0);
 const rows=s.sql.exec('SELECT id FROM budget_receipts').toArray();assert.equal(rows.length,1);
 now+=72*3600000;
 const id=rows[0].id;
 assert.ok(ledger.settle(id,{tokens:120,money:110}).updated);
 assert.equal(ledger.settle(id,{tokens:120,money:110}).updated,false);
 assert.equal(ledger.status().scopes.general.reportedTokens,0);
 assert.equal(ledger.value('general:reportedTokens:2026-12-30'),120);
 assert.equal(ledger.value('general:money:2026-12'),110);
 assert.equal(s.sql.exec('PRAGMA integrity_check').toArray()[0].integrity_check,'ok');
});
test('virtual 72h at ten minute intervals across UTC day and month, repeated reopens',t=>{
 const path=temp(t);let s,ledger,now=start;
 t.after(()=>s?.close());
 for(let i=0;i<432;i++){
  now=start+i*600000;
  if(i%72===0){s?.close();s=new SqliteStorage(path);ledger=new BudgetLedger(s,env,()=>now)}
  const reservation=ledger.reserve(plan);assert.ok(reservation.allowed);
  assert.ok(ledger.settle(reservation.id,{tokens:120,money:110}).updated);
  assert.equal(ledger.settle(reservation.id,{tokens:120,money:110}).updated,false);
 }
 assert.equal(ledger.value('general:money:2026-12'),216*110);
 assert.equal(ledger.value('general:money:2027-01'),216*110);
 assert.equal(ledger.value('general:reportedTokens:2026-12-31'),144*120);
 assert.equal(ledger.value('general:reportedTokens:2027-01-01'),144*120);
 assert.equal(s.sql.exec('SELECT count(*) AS n FROM budget_receipts').toArray()[0].n,432);
});

import {complete} from '../protocol/transport.mjs';
import {createRuntime} from '../server/node/runtime.js';
test('nonstream provider deadline aborts once and retains unknown cost', {timeout:4000},async t=>{
 const path=temp(t),rate={unit:'tokens',inputMicroUsdPerMillion:1000000,outputMicroUsdPerMillion:1000000};
 const runtime=createRuntime({...env,AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false',
  BUDGET_CONFIG_JSON:JSON.stringify({...JSON.parse(env.BUDGET_CONFIG_JSON),rates:{'http://127.0.0.1:11434|test':rate}})},
  {dataDir:join(path,'..','runtime')});
 t.after(()=>runtime.close());
 const config={ELYU_PROVIDER:'ollama',ELYU_KEY_ENV:'OLLAMA_API_KEY',ELYU_MAX_OUTPUT:64,ELYU_MODEL:'test',ELYU_FORMAT:'chat-completions'};
 let attempts=0;
 const hold=setTimeout(()=>{},3000);
 try{
  await assert.rejects(complete(config,{message:'test'},{runtime,assertAuthorized:()=>true,requestId:'timeout',timeoutMs:100,
   transport:(url,{signal})=>new Promise((res,reject)=>{
    attempts++;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
   })}),{name:'TimeoutError'});
 }finally{clearTimeout(hold)}
 assert.equal(attempts,1);
 const scope=(await runtime.env.CHAT_LIMITER.getByName('chat-global').budgetStatus()).scopes.general;
 assert.equal(scope.reportedTokens,0);
 assert.ok(scope.chargedTokens>0);
});
