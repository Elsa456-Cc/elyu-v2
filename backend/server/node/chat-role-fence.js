import {createHash,randomBytes} from 'node:crypto';
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const token=x=>typeof x==='string'&&/^chat1_[A-Za-z0-9_-]{43}$/.test(x);
const hash=x=>createHash('sha256').update(x).digest('hex');
const scope=c=>[c?.owner,c?.deployment,c?.role,c?.session].every(id)?[c.owner,c.deployment,c.role,c.session]:null;
const device=c=>scope(c)&&id(c?.device)?[...scope(c),c.device]:null;
const no=()=>({ok:false,code:'CHAT_SCOPE_DENIED'});
const missing=()=>({ok:false,code:'NOT_FOUND'});
const busy=()=>({ok:false,code:'CHAT_AUTHORITY_UNAVAILABLE'});
// Read an existing approved grant without creating/altering any schema.
// Missing or inaccessible tables hold rather than create a new registry.
export function readTrustedChatGrant(sql,ctx,key,t){
 const b=device(ctx);
 if(!b||!token(key)||typeof ctx.deviceSession!=='string'||!/^[a-f0-9]{64}$/.test(ctx.deviceSession)||!Number.isSafeInteger(t)||t<=0)return null;
 try{
  const d=hash(key),r=sql.exec(`SELECT g.generation FROM chat_fence_grants g JOIN app_device_sessions p ON p.digest=g.device_session AND p.owner=g.owner AND p.deployment=g.deployment AND p.device=g.device JOIN chat_fence_scopes s ON s.owner=g.owner AND s.deployment=g.deployment AND s.role=g.role AND s.session=g.session AND s.generation=g.generation WHERE g.digest=? AND g.owner=? AND g.deployment=? AND g.role=? AND g.session=? AND g.device=? AND g.device_session=? AND g.expires>? AND p.expires>?`,d,...b,ctx.deviceSession,t,t).toArray()[0];
  return Number.isSafeInteger(r?.generation)&&r.generation>0?{owner:b[0],deployment:b[1],role:b[2],conversation:b[3],session:hash(ctx.deviceSession+':'+d),sessionEpoch:1,deletionGeneration:r.generation}:null;
 }catch{return null}
}
export function createChatRoleFence(store,{now=Date.now}={}){
 const q=(sql,...args)=>store.sql.exec(sql,...args).toArray();
 const run=fn=>{try{return store.transactionSync(fn)}catch{return busy()}};
 q('CREATE TABLE IF NOT EXISTS chat_fence_scopes(owner TEXT NOT NULL, deployment TEXT NOT NULL, role TEXT NOT NULL, session TEXT NOT NULL, generation INTEGER NOT NULL, PRIMARY KEY(owner,deployment,role,session))');
 q('CREATE TABLE IF NOT EXISTS chat_fence_grants(digest TEXT PRIMARY KEY,owner TEXT NOT NULL, deployment TEXT NOT NULL, role TEXT NOT NULL, session TEXT NOT NULL, device TEXT NOT NULL, generation INTEGER NOT NULL, expires INTEGER NOT NULL, device_session TEXT)');
 if(!q('PRAGMA table_info(chat_fence_grants)').some(r=>r.name==='device_session'))q('ALTER TABLE chat_fence_grants ADD COLUMN device_session TEXT');
 q('CREATE TABLE IF NOT EXISTS chat_fence_ops(owner TEXT NOT NULL,deployment TEXT NOT NULL,operation TEXT NOT NULL,role TEXT NOT NULL,session TEXT NOT NULL,generation INTEGER NOT NULL,grant_hash TEXT NOT NULL,state TEXT NOT NULL,message_ref TEXT, PRIMARY KEY(owner,deployment,operation))');
 const generation=b=>q('SELECT generation FROM chat_fence_scopes WHERE owner=? AND deployment=? AND role=? AND session=?',...b)[0]?.generation;
 const changed=()=>q('SELECT changes() n')[0].n===1;
 const lookup=(b,credential)=>{
  if(!b||!token(credential))return null;const digest=hash(credential);
  const row=q('SELECT generation FROM chat_fence_grants WHERE digest=? AND owner=? AND deployment=? AND role=? AND session=? AND device=? AND expires>?',digest,...b,now())[0];
  return Number.isSafeInteger(row?.generation)&&row.generation>0&&row.generation===generation(b.slice(0,4))?{digest,generation:row.generation}:null;
 };
 const get=(b,oid)=>q('SELECT role,session,generation,grant_hash,state,message_ref FROM chat_fence_ops WHERE owner=? AND deployment=? AND operation=?',b[0],b[1],oid)[0];
 return Object.freeze({
  resolveTrusted(ctx,key){try{return readTrustedChatGrant(store.sql,ctx,key,now())}catch{return null}},
  registerTrustedScope(ctx){const b=scope(ctx);if(!b)return no();return run(()=>{q('INSERT OR IGNORE INTO chat_fence_scopes VALUES(?,?,?,?,1)',...b);return {ok:true}})},
  grantTrustedDevice(ctx){const b=device(ctx),paired=ctx?.deviceSession??null;if(!b||(paired!==null&&(typeof paired!=='string'||!/^[a-f0-9]{64}$/.test(paired))))return no();return run(()=>{const g=generation(b.slice(0,4));if(!Number.isSafeInteger(g)||g<=0)return no();if(paired!==null&&!q('SELECT 1 AS valid FROM app_device_sessions WHERE digest=? AND owner=? AND deployment=? AND device=? AND expires>?',paired,b[0],b[1],b[4],now())[0])return no();const credential='chat1_'+randomBytes(32).toString('base64url');
   q('DELETE FROM chat_fence_grants WHERE expires<=?',now());if(paired)q('DELETE FROM chat_fence_grants WHERE owner=? AND deployment=? AND role=? AND session=? AND device=? AND device_session=?',...b,paired);q('INSERT INTO chat_fence_grants(digest,owner,deployment,role,session,device,generation,expires,device_session) SELECT ?,?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM chat_fence_grants)<1000',hash(credential),...b,g,now()+300_000,paired);if(!changed())throw Error('GRANT_CAPACITY');return {ok:true,credential}})},
  revokeTrustedDevice(ctx){const b=device(ctx);if(!b)return no();return run(()=>{q('DELETE FROM chat_fence_grants WHERE owner=? AND deployment=? AND role=? AND session=? AND device=?',...b);return {ok:true}})},
  advanceTrustedDeletion(ctx){const b=scope(ctx);if(!b)return no();return run(()=>{const g=generation(b);if(!Number.isSafeInteger(g)||g>=Number.MAX_SAFE_INTEGER)return no();
   q('UPDATE chat_fence_scopes SET generation=generation+1 WHERE owner=? AND deployment=? AND role=? AND session=?',...b);if(!changed())return no();
   q('DELETE FROM chat_fence_grants WHERE owner=? AND deployment=? AND role=? AND session=?',...b);
   q("UPDATE chat_fence_ops SET message_ref=NULL, state=CASE WHEN state='pending' THEN 'pending' ELSE 'withheld' END WHERE owner=? AND deployment=? AND role=? AND session=?",...b);return {ok:true}})},
  claim(ctx,key,oid){const b=device(ctx);if(!b||!id(oid))return no();return run(()=>{const grant=lookup(b,key);if(!grant)return no();
   q("INSERT OR IGNORE INTO chat_fence_ops SELECT ?,?,?,?,?,?,?,'pending',NULL WHERE (SELECT count(*) FROM chat_fence_ops)<100000",b[0],b[1],oid,b[2],b[3],grant.generation,grant.digest);
   return changed()?{ok:true,generation:grant.generation}:get(b,oid)?{ok:false,code:'OPERATION_ALREADY_CLAIMED'}:busy()})},
  publishReviewedTrusted(ctx,key,oid,messageRef){const b=device(ctx);if(!b||!token(key)||!id(oid)||!id(messageRef))return no();return run(()=>{const row=get(b,oid);if(!row||row.role!==b[2]||row.session!==b[3]||row.grant_hash!==hash(key)||row.state!=='pending')return no();
   const authorized=lookup(b,key)?.generation===row.generation;
   q('UPDATE chat_fence_ops SET state=?,message_ref=? WHERE owner=? AND deployment=? AND operation=?',authorized?'done':'withheld',authorized?messageRef:null,b[0],b[1],oid);
   return authorized?{ok:true}:no()})},
  read(ctx,key,oid){const b=device(ctx);if(!b||!id(oid))return missing();return run(()=>{const g=lookup(b,key),row=g&&get(b,oid);if(!row||row.role!==b[2]||row.session!==b[3]||row.generation!==g.generation)return missing();
   return {ok:true,state:row.state,...(row.state==='done'?{messageRef:row.message_ref}:{})}})}
 });
}
