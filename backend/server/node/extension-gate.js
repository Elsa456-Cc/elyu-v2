import {createHash,randomBytes} from 'node:crypto';
const operation='extension.protocol';
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(v);
const tokenOk=v=>typeof v==='string'&&/^ext1_[A-Za-z0-9_-]{43}$/.test(v);
const hash=v=>createHash('sha256').update(v).digest('hex');
const binding=v=>[v?.owner,v?.deployment,v?.scope].every(id)?[v.owner,v.deployment,v.scope]:null;
const failure=code=>({ok:false,code});
const deny=()=>failure('EXTENSION_DENIED');
const busy=()=>failure('EXTENSION_UNAVAILABLE');
export function createExtensionGate(store,{now=Date.now}={}){
 const {sql}=store;
 const exec=(q,...a)=>sql.exec(q,...a).toArray();
 exec('CREATE TABLE IF NOT EXISTS extension_grants (digest TEXT PRIMARY KEY, owner TEXT NOT NULL, deployment TEXT NOT NULL, scope TEXT NOT NULL, operation TEXT NOT NULL, expires INTEGER NOT NULL)');
 exec('CREATE TABLE IF NOT EXISTS extension_receipts (owner TEXT NOT NULL, deployment TEXT NOT NULL, scope TEXT NOT NULL, request_id TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(owner,deployment,scope,request_id))');
 exec('CREATE TABLE IF NOT EXISTS extension_audit(seq INTEGER PRIMARY KEY,time INTEGER NOT NULL,actor_ref TEXT NOT NULL,scope_ref TEXT NOT NULL,event TEXT NOT NULL,operation TEXT NOT NULL)');
 exec('CREATE INDEX IF NOT EXISTS extension_audit_actor ON extension_audit(actor_ref,event,time)');
 exec('CREATE TABLE IF NOT EXISTS extension_rate(actor_ref TEXT PRIMARY KEY,window_end INTEGER NOT NULL,issued INTEGER NOT NULL)');
 exec('CREATE TABLE IF NOT EXISTS extension_revocation_outbox(seq INTEGER PRIMARY KEY,time INTEGER NOT NULL,actor_ref TEXT NOT NULL,scope_ref TEXT NOT NULL)');
 const actor=b=>hash(JSON.stringify(b.slice(0,2)));
 const audit=(when,b,event)=>{
  exec('DELETE FROM extension_audit WHERE time<?',when-7*86400_000);
  exec('INSERT INTO extension_audit(time,actor_ref,scope_ref,event,operation) VALUES (?,?,?,?,?)',when,actor(b),hash(JSON.stringify(b)),event,operation);
  exec('DELETE FROM extension_audit WHERE seq<=COALESCE((SELECT seq FROM extension_audit ORDER BY seq DESC LIMIT 1 OFFSET 4000),0)');
 };
 const count=()=>exec('SELECT changes() AS n')[0].n;
 const purge=t=>{exec('DELETE FROM extension_grants WHERE expires<=?',t);exec('DELETE FROM extension_receipts WHERE expires<=?',t)};
 const safe=fn=>{try{return store.transactionSync(fn)}catch{return busy()}};
 const pending=()=>!!exec('SELECT 1 AS pending FROM extension_revocation_outbox LIMIT 1')[0];
 const flush=()=>safe(()=>{
  const rows=exec('SELECT seq,time,actor_ref,scope_ref FROM extension_revocation_outbox ORDER BY seq LIMIT 64');
  if(!rows.length)return {ok:true,remaining:false};
  exec('DELETE FROM extension_audit WHERE time<?',now()-7*86400_000);
  for(const row of rows)exec('INSERT INTO extension_audit(time,actor_ref,scope_ref,event,operation) VALUES (?,?,?,?,?)',row.time,row.actor_ref,row.scope_ref,'revoked',operation);
  exec('DELETE FROM extension_audit WHERE seq<=COALESCE((SELECT seq FROM extension_audit ORDER BY seq DESC LIMIT 1 OFFSET 4000),0)');
  exec('DELETE FROM extension_revocation_outbox WHERE seq<=?',rows.at(-1).seq);
  return {ok:true,remaining:pending()};
 });
 // Call only from an already-authenticated, trusted in-process owner adapter; no public issuance/revocation route.
 return Object.freeze({
  issueForTrustedOwner(context,name){
   const b=binding(context);if(!b||name!==operation)return deny();
   return safe(()=>{if(pending())return busy();const t=now();purge(t);exec('DELETE FROM extension_rate WHERE window_end<=?',t);const ref=actor(b),rr=exec('SELECT issued FROM extension_rate WHERE actor_ref=?',ref)[0];if(rr?.issued>=8)return failure('EXTENSION_RATE_LIMITED');if(!rr&&exec('SELECT count(*) AS n FROM extension_rate')[0].n>=1000)return busy();
    const token='ext1_'+randomBytes(32).toString('base64url');
    exec('INSERT INTO extension_grants SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM extension_grants)<1000',hash(token),...b,operation,t+30_000);
    if(count()!==1)return busy();exec('INSERT INTO extension_rate VALUES (?,?,1) ON CONFLICT(actor_ref) DO UPDATE SET issued=issued+1',ref,t+60_000);audit(t,b,'issued');return {ok:true,token}});
  },
  revokeForTrustedOwner(context,token){
   const b=binding(context);if(!b||!tokenOk(token))return deny();
   const revoked=safe(()=>{exec('DELETE FROM extension_grants WHERE digest=? AND owner=? AND deployment=? AND scope=?',hash(token),...b);if(count()!==1)return deny();exec('INSERT INTO extension_revocation_outbox(time,actor_ref,scope_ref) VALUES (?,?,?)',now(),actor(b),hash(JSON.stringify(b)));return {ok:true}});
   if(!revoked.ok)return revoked;
   const audited=flush();return audited.ok&&!audited.remaining?revoked:{ok:true,audit:'pending'};
  },
  flushRevocationAuditForTrustedHost:flush,
  invoke(context,token,invocation){
   if(!invocation || typeof invocation!=='object' || Array.isArray(invocation) || Object.keys(invocation).length!==2 || !Object.hasOwn(invocation,'name') || !Object.hasOwn(invocation,'requestId'))return failure('INVALID_REQUEST');
   const {name,requestId}=invocation;
   const b=binding(context);if(!b||!tokenOk(token)||name!==operation)return deny();
   if(!id(requestId))return failure('INVALID_REQUEST');
   return safe(()=>{
    if(pending())return busy();
    const t=now();purge(t);
    const d=hash(token),g=exec('SELECT 1 AS found FROM extension_grants WHERE digest=? AND owner=? AND deployment=? AND scope=? AND operation=? AND expires>?',d,...b,operation,t)[0];
    if(!g)return deny();
    if(exec('SELECT 1 AS found FROM extension_receipts WHERE owner=? AND deployment=? AND scope=? AND request_id=?',...b,requestId)[0]){exec('DELETE FROM extension_grants WHERE digest=?',d);audit(t,b,'replay_denied');return failure('EXTENSION_REPLAY');}
    exec('INSERT INTO extension_receipts SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM extension_receipts)<10000',...b,requestId,t+86400_000);
    if(count()!==1)return busy();
    exec('DELETE FROM extension_grants WHERE digest=?',d);
    if(count()!==1)throw Error('Grant changed');
    audit(t,b,'invoked');
    return {ok:true,version:1}; // Static capability only; no plugin execution or data access.
   });
  }
 });
}
