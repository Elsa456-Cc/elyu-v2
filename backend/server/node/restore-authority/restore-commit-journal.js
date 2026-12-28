// Metadata only. Uses the SAME operational SQLite writer lock as legitimate
// deletion appends. Production browser publication needs a separate proven
// cross-process protocol; scope here is a synchronous co-located contract.
import {validScope,validTransaction,namespace,scopeOf,pack,fail,locked} from './restore-publication-contract.js';
export function createRestoreCommitJournal({db,verifyBootstrap,authorizeIdentity,verifyFreshStage,verifyRead,localPublisher,localReader,serverFence}={}){
 if(typeof serverFence?.publish!=='function'||typeof serverFence?.read!=='function'||typeof db?.prepare!=='function'||[verifyBootstrap,authorizeIdentity,verifyFreshStage,verifyRead,localPublisher,localReader].some(f=>typeof f!=='function'))fail();
 function initialize(proof){
  if(verifyBootstrap(proof)!==true)fail();
  db.exec(`CREATE TABLE IF NOT EXISTS restore_commit_txn (
   scope TEXT NOT NULL, request_id TEXT NOT NULL, transaction_text TEXT NOT NULL,
   state TEXT NOT NULL CHECK(state IN ('committed','publication-observed')),
   PRIMARY KEY(scope,request_id)
  ) STRICT`);
 }
 function get(t){
  return db.prepare('SELECT transaction_text,state FROM restore_commit_txn WHERE scope=? AND request_id=?')
   .get(namespace(t),t.requestId);
 }
 function assertFresh(context,t){
  if(authorizeIdentity(context,scopeOf(t))!==true||verifyFreshStage(context,Object.freeze({...t}))!==true)fail();
 }
 function decide(context,t){
  if(!validTransaction(t))fail();
  const target=Object.freeze({...t});
  return locked(db,()=>{
   assertFresh(context,target);
   const prior=get(target),serialized=pack(target);
   if(prior&&prior.transaction_text!==serialized)fail();
   if(!prior){
    const count=db.prepare('SELECT count(*) n FROM restore_commit_txn WHERE scope=?').get(namespace(target)).n;
    if(count>=256)fail();
    db.prepare('INSERT INTO restore_commit_txn VALUES (?,?,?,?)')
     .run(namespace(target),target.requestId,serialized,'committed');
   }
   return Object.freeze({state:'committed'});
  });
 }
 function reconcile(context,t){
  if(!validTransaction(t))fail();
  const target=Object.freeze({...t});
  return locked(db,()=>{
   const prior=get(target);
   if(!prior||prior.transaction_text!==pack(target))fail();
   assertFresh(context,target);
   // Host-pinned callback only. No async callback, no request-supplied code,
   // no bearer authorization receipt or remote copy of staged body data.
   const result=serverFence.publish(target,cap=>localPublisher(target,cap));
   if(!['published','already-published'].includes(result))fail();
   db.prepare("UPDATE restore_commit_txn SET state='publication-observed' WHERE scope=? AND request_id=?")
    .run(namespace(target),target.requestId);
   return Object.freeze({state:'publication-observed',local:result});
  });
 }
 function read(context,scope,domain){
  if(!validScope(scope))fail();
  const immutable=Object.freeze({...scope});
  return locked(db,()=>{
   if(authorizeIdentity(context,immutable)!==true)fail();
   const filter=resource=>authorizeIdentity(context,immutable)===true&&verifyRead(context,immutable,resource);
   return serverFence.read(immutable,domain,filter,cap=>localReader(immutable,domain,cap));
  });
 }
 return Object.freeze({initialize,decide,reconcile,read});
}
