// Separate cumulative CNY test budget. No conversion to the existing USD ledger.
import {createHash} from 'node:crypto';
import {SqliteStorage} from '../server/node/sqlite.js';
import {checkReceipt} from '../protocol/adapters.mjs';
export const HOLD=15000;
export const validId=id=>typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
const hash=x=>createHash('sha256').update(x).digest('hex');
function index(scope,id){
 if(!scope||typeof scope!=='string'||!validId(id))throw Error('INVALID_REQUEST');
 return hash(JSON.stringify([scope,id]));
}
export function openLedger(file,cap){
 if(!Number.isSafeInteger(cap)||cap<HOLD||cap>1500000)throw Error('BUDGET_INVALID');
 const storage=new SqliteStorage(file),db=storage.db;
 try{
  db.exec(`CREATE TABLE IF NOT EXISTS ds_stream_v1(
   k TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state in ('held','settled')),
   micros INTEGER NOT NULL CHECK(micros>=0), created INTEGER NOT NULL, receipt TEXT
  ) STRICT`);
 }catch(e){storage.close();throw e}
 const row=k=>db.prepare('SELECT state,receipt FROM ds_stream_v1 WHERE k=?').get(k);
 const usage=()=>db.prepare('SELECT coalesce(sum(micros),0) AS amount,count(*) AS n FROM ds_stream_v1').get();
 return Object.freeze({
  close:()=>storage.close(),
  lookup(scope,id){
   const r=row(index(scope,id));
   if(!r)return {state:'absent'};
   return r.state==='held'?{state:'unknown',reservedMicros:HOLD}:{state:'settled',receipt:checkReceipt(JSON.parse(r.receipt))};
  },
  begin(scope,id){
   const k=index(scope,id);
   return storage.transactionSync(()=>{
    if(row(k))return 'DUPLICATE_REQUEST';
    const {amount,n}=usage();
    if(n>=10000||amount+HOLD>cap)return 'BUDGET_LIMIT';
    db.prepare("INSERT INTO ds_stream_v1 VALUES(?,'held',?,?,NULL)").run(k,HOLD,Date.now());
    return 'RESERVED';
   });
  },
  settle(scope,r){
   checkReceipt(r);
   const k=index(scope,r.requestId),u=r.usage;
   if(!u||!u.inputTokens||!u.outputTokens||u.cacheWriteTokens||r.cost!==null)throw Error('USAGE_UNKNOWN');
   // Conservative peak-rate estimate in micro-CNY. No cached discount without evidence.
   const hit=u.cachedTokens??0;
   const cost={currency:'CNY',basis:'estimate',micros:(u.inputTokens-hit)*2+Math.ceil(hit/25)+u.outputTokens*8};
   const final=checkReceipt({...r,cost});
   return storage.transactionSync(()=>{
    const update=db.prepare("UPDATE ds_stream_v1 SET state='settled',micros=?,receipt=? WHERE k=? AND state='held'").run(cost.micros,JSON.stringify(final),k);
    if(update.changes!==1)throw Error('ALREADY_FINAL');
    return final;
   });
  }
 });
}
