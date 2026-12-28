// Local independent durable witness; deployment must supply a separately
// retained trusted SQLite file outside every backup/import/rollback scope.
const fail=()=>{throw Error('RESTORE_DELETION_AUTHORITY_UNAVAILABLE')};
const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const same=(a,b)=>!!a&&!!b&&a.authorityId===b.authorityId&&a.subject===b.subject&&
 a.ownerEpoch===b.ownerEpoch&&a.revision===b.revision&&a.root===b.root;
const head=x=>x&&hex(x.authorityId)&&hex(x.subject)&&Number.isSafeInteger(x.ownerEpoch)&&x.ownerEpoch>0&&
 Number.isSafeInteger(x.revision)&&x.revision>=0&&hex(x.root);
const scope=x=>x.authorityId+':'+x.subject+':'+x.ownerEpoch;
const transaction=(db,op)=>{
 db.exec('BEGIN IMMEDIATE');try{const value=op();db.exec('COMMIT');return value}
 catch(e){try{db.exec('ROLLBACK')}catch{}throw e}
};
export function createDeletionWitnessJournal({db,verifyIndependentSetup}={}){
 if(typeof db?.prepare!=='function'||typeof verifyIndependentSetup!=='function')fail();
 // Don't silently create a witness during recovery; bootstrap is a separate operation.
 function initialize(initial,proof){
  if(!head(initial)||initial.revision!==0||verifyIndependentSetup(proof,initial)!==true)fail();
  if(db.prepare('PRAGMA journal_mode').get()?.journal_mode!=='wal'||db.prepare('PRAGMA synchronous').get()?.synchronous!==2)fail();
  return transaction(db,()=>{
   db.exec('CREATE TABLE IF NOT EXISTS restore_witness_intent (scope TEXT PRIMARY KEY, head TEXT NOT NULL, intent TEXT) STRICT');
   if(db.prepare('INSERT OR IGNORE INTO restore_witness_intent VALUES (?,?,NULL)').run(scope(initial),JSON.stringify(initial)).changes!==1)fail();
   return true;
  });
 }
 function inspect(owner){
  if(db.prepare('PRAGMA journal_mode').get()?.journal_mode!=='wal'||db.prepare('PRAGMA synchronous').get()?.synchronous!==2)fail();
  const row=db.prepare('SELECT head,intent FROM restore_witness_intent WHERE scope=?').get(scope(owner));
  if(!row)return null;
  const j=JSON.parse(row.head);
  if(!head(j)||scope(j)!==scope(owner))fail();
  let intent=null;
  if(row.intent!==null){try{intent=JSON.parse(row.intent)}catch{throw Error('RESTORE_DELETION_REPAIR_REQUIRES_OPERATOR')}
   if(!intent||typeof intent!=='object'||Array.isArray(intent))throw Error('RESTORE_DELETION_REPAIR_REQUIRES_OPERATOR')}
  return {head:j,intent};
 }
 function advance(prior,next,ref){
  if(!head(prior)||!head(next)||scope(prior)!==scope(next)||next.revision!==prior.revision+1||
     !ref||typeof ref.kind!=='string'||!hex(ref.fingerprint))return false;
  return transaction(db,()=>{
   const old=inspect(prior);if(!old||old.intent!==null||!same(old.head,prior))return false;
   const pending={prior,next,ref:{kind:ref.kind,fingerprint:ref.fingerprint}};
   return db.prepare('UPDATE restore_witness_intent SET head=?,intent=? WHERE scope=? AND intent IS NULL')
    .run(JSON.stringify(next),JSON.stringify(pending),scope(prior)).changes===1;
  });
 }
 function settle(next){
  if(!head(next))fail();
  return transaction(db,()=>{
   const old=inspect(next);if(!old||!same(old.head,next))return false;
   if(old.intent===null)return true;
   if(!same(old.intent.next,next))return false;
   return db.prepare('UPDATE restore_witness_intent SET intent=NULL WHERE scope=?').run(scope(next)).changes===1;
  });
 }
 return Object.freeze({initialize,inspect,advance,settle});
}
