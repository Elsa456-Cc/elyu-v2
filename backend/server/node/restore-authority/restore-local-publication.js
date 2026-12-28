// Local SQLite reference for ownership scope, inventory and active generation.
// This never exposes staged, archived or prior-generation content. A browser
// needs equivalent IndexedDB transaction and all UI reads must use its fence.
import {hash,hex,exact,validScope,validTransaction,scopeOf,namespace,pack,fail,locked} from './restore-publication-contract.js';
export const restoreReadDomains=Object.freeze([
 'configuration','conversations','messages','memory','attachments','stickers','extras','settings','index','snapshots',
]);
const allowed=new Set(restoreReadDomains);
const kinds=new Set(['conversation','message','memory','attachment','related-resource','index-entry','snapshot-reference','ui-reference']);
const schema=`
CREATE TABLE IF NOT EXISTS restore_local_head (scope TEXT PRIMARY KEY, generation TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS restore_local_rows (
 scope TEXT NOT NULL, generation TEXT NOT NULL, domain TEXT NOT NULL, id TEXT NOT NULL,
 resource_kind TEXT NOT NULL, resource_digest TEXT NOT NULL, body TEXT NOT NULL,
 PRIMARY KEY(scope,generation,domain,id)
) STRICT;
CREATE TABLE IF NOT EXISTS restore_local_journal (
 scope TEXT NOT NULL, request_id TEXT NOT NULL, target TEXT NOT NULL, transaction_text TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('staged','published')),
 PRIMARY KEY(scope,request_id), UNIQUE(scope,target)
) STRICT;
`;
const maxBytes=120*1024*1024,maxRows=4096;
const byItem=(a,b)=>a.domain<b.domain?-1:a.domain>b.domain?1:a.id<b.id?-1:a.id>b.id?1:0;
function normalize(rows){
 if(!Array.isArray(rows)||rows.length>maxRows)fail();
 const seen=new Set();
 let used=0;
 return rows.map(r=>{
  if(!exact(r,['domain','id','resource','body'])||!allowed.has(r.domain)||!hex(r.id)||
   !exact(r.resource,['kind','fingerprint'])||!kinds.has(r.resource.kind)||!hex(r.resource.fingerprint)||
   typeof r.body!=='string'||(used+=Buffer.byteLength(r.body))>maxBytes)fail();
  const k=r.domain+':'+r.id;if(seen.has(k))fail();seen.add(k);
  return {domain:r.domain,id:r.id,resource:{kind:r.resource.kind,fingerprint:r.resource.fingerprint},body:r.body};
 }).sort(byItem);
}
function digest(rows){
 const x=normalize(rows);
 // Canonical order is binary, matching SQLite ORDER BY for ASCII IDs/domains.
 return hash(JSON.stringify(['elyu-restore-local-generation-v1',...x.map(r=>[r.domain,r.id,r.resource.kind,r.resource.fingerprint,r.body])]));
}
export function digestLocalRestoreStage(rows){return digest(rows)}
export function createLocalRestorePublication({db,verifyLocalSetup,localFence}={}){
 if(typeof localFence?.assertRead!=='function'||typeof localFence?.assertPublication!=='function'||typeof db?.prepare!=='function'||typeof verifyLocalSetup!=='function')fail();
 const head=x=>db.prepare('SELECT generation FROM restore_local_head WHERE scope=?').get(namespace(x))?.generation;
 const rows=(o,g)=>db.prepare(`SELECT domain,id,resource_kind,resource_digest,body FROM restore_local_rows
  WHERE scope=? AND generation=? ORDER BY domain,id LIMIT ?`).all(namespace(o),g,maxRows+1)
  .map(r=>({domain:r.domain,id:r.id,resource:{kind:r.resource_kind,fingerprint:r.resource_digest},body:r.body}));
 function put(o,g,items){
  const add=db.prepare('INSERT INTO restore_local_rows VALUES (?,?,?,?,?,?,?)');
  for(const r of items)add.run(namespace(o),g,r.domain,r.id,r.resource.kind,r.resource.fingerprint,r.body);
 }
 function initialize(proof,scope,base,items){
  if(!validScope(scope)||!hex(base)||verifyLocalSetup(proof,scope)!==true)fail();
  const selected=normalize(items);
  return locked(db,()=>{
   db.exec(schema);
   if(head(scope)!==undefined)fail();
   put(scope,base,selected);
   db.prepare('INSERT INTO restore_local_head VALUES (?,?)').run(namespace(scope),base);return true;
  });
 }
 function stage(t,items){
  if(!validTransaction(t))fail();
  const selected=normalize(items);
  if(digest(selected)!==t.stageDigest)fail();
  return locked(db,()=>{
   if(head(t)!==t.base)fail();
   const existing=db.prepare('SELECT * FROM restore_local_journal WHERE scope=? AND request_id=?')
    .get(namespace(t),t.requestId);
   if(existing){if(existing.transaction_text===pack(t)&&existing.state==='staged'&&digest(rows(t,t.target))===t.stageDigest)return 'already-staged';fail()}
   if(rows(t,t.target).length||db.prepare('SELECT count(*) n FROM restore_local_journal WHERE scope=?')
      .get(namespace(t)).n>=64)fail();
   put(t,t.target,selected);
   db.prepare("INSERT INTO restore_local_journal VALUES (?,?,?,?,'staged')").run(namespace(t),t.requestId,t.target,pack(t));
   return 'staged';
  });
 }
 function publish(t,cap){
  if(!validTransaction(t))fail();localFence.assertPublication(cap,t);
  return locked(db,()=>{
   const journal=db.prepare('SELECT * FROM restore_local_journal WHERE scope=? AND request_id=?')
    .get(namespace(t),t.requestId);
   if(!journal||journal.target!==t.target||journal.transaction_text!==pack(t)||digest(rows(t,t.target))!==t.stageDigest)fail();
   const active=head(t);
   if(active===t.target&&journal.state==='published')return 'already-published';
   if(active!==t.base||journal.state!=='staged')fail();
   const update=db.prepare('UPDATE restore_local_head SET generation=? WHERE scope=? AND generation=?')
    .run(t.target,namespace(t),t.base);
   if(update.changes!==1)fail();
   db.prepare("UPDATE restore_local_journal SET state='published' WHERE scope=? AND request_id=?").run(namespace(t),t.requestId);
   return 'published';
  });
 }
 function read(scope,domain,cap){
  if(!validScope(scope)||!allowed.has(domain))fail();
  const isReadable=localFence.assertRead(cap,scope,domain);
  return locked(db,()=>{
   const active=head(scope);if(!hex(active))fail();
   return Object.freeze(normalize(rows(scope,active))
    .filter(r=>r.domain===domain&&isReadable(Object.freeze({...r.resource}))===true)
    .map(r=>Object.freeze({id:r.id,body:r.body})));
  });
 }
 // Keep these two operational callbacks in trusted host wiring only. Do not
 // hand publish/read methods, an SQLite path, or mutable capability to clients.
 return Object.freeze({initialize,stage,localPublisher:publish,localReader:read});
}
