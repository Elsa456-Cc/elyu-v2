// Metadata only; accepts keyed opaque handles from a trusted inventory.
import {createHash} from 'node:crypto';
const kinds=new Set(['conversation','message','memory','attachment','related-resource','index-entry','snapshot-reference','ui-reference']);
const roots=new Set(['conversation','memory']);
const parentKinds={
 message:new Set(['conversation']),memory:new Set(['conversation','message']),
 attachment:new Set(['conversation','message','memory']),
 'related-resource':kinds,'index-entry':kinds,'snapshot-reference':kinds,'ui-reference':kinds,
};
const bounds={deletions:16_384,resources:4096,parents:16};
const sum=x=>createHash('sha256').update(x).digest('hex');
const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const uint=x=>Number.isSafeInteger(x)&&x>=0;
const positive=x=>uint(x)&&x>0;
const ownKeys=(o,k)=>o&&typeof o==='object'&&Object.keys(o).length===k.length&&k.every(x=>Object.hasOwn(o,x));
const no=()=>{throw Error('RESTORE_DELETION_AUTHORITY_UNAVAILABLE')};
const denied=Object.freeze({state:'unavailable'});
const tuple=o=>[o.authorityId,o.subject,o.ownerEpoch];
const owner=o=>ownKeys(o,['authorityId','subject','ownerEpoch'])&&hex(o.authorityId)&&hex(o.subject)&&positive(o.ownerEpoch);
const ref=o=>ownKeys(o,['kind','fingerprint'])&&kinds.has(o.kind)&&hex(o.fingerprint);
const key=o=>o.kind+':'+o.fingerprint;
const head=(o,revision,root)=>({...o,revision,root});
const sameHead=(a,b)=>!!a&&!!b&&tuple(a).every((x,i)=>x===tuple(b)[i])&&a.revision===b.revision&&a.root===b.root;
const empty=o=>head(o,0,sum(JSON.stringify(['elyu-restore-deletion-empty-v1',...tuple(o)])));
const nextRoot=(prior,r)=>sum(JSON.stringify(['elyu-restore-deletion-event-v1',prior.root,prior.revision+1,r.kind,r.fingerprint]));
const fileKeys=['format','version','sha256','byteLength'];
const fileOkay=x=>ownKeys(x,fileKeys)&&x.format==='elyu-device-backup'&&x.version===1&&hex(x.sha256)&&
 positive(x.byteLength)&&x.byteLength<=120*1024*1024;
const fileEqual=(a,b)=>fileOkay(a)&&fileOkay(b)&&fileKeys.every(k=>a[k]===b[k]);
export function emptyDeletionWitness(o){if(!owner(o))no();return Object.freeze(empty(o))}

function makeIndex(resources){
 if(!Array.isArray(resources)||resources.length>bounds.resources)no();
 const byKey=new Map(),children=new Map(),incoming=new Map();
 for(const r of resources){
  if(!ownKeys(r,['kind','fingerprint','parents'])||!ref({kind:r.kind,fingerprint:r.fingerprint})||
   !Array.isArray(r.parents)||r.parents.length>bounds.parents||(!roots.has(r.kind)&&r.parents.length===0)||
   (r.kind==='conversation'&&r.parents.length)||(r.kind!=='memory'&&r.parents.length>1))no();
  const self=key(r);if(byKey.has(self))no();
  const parents=[];
  for(const p of r.parents){
   if(!ref(p)||!parentKinds[r.kind]?.has(p.kind)||key(p)===self||parents.includes(key(p)))no();
   parents.push(key(p));
  }
  byKey.set(self,{r:{kind:r.kind,fingerprint:r.fingerprint},parents});
  incoming.set(self,parents.length);
  children.set(self,[]);
 }
 for(const [self,{parents}] of byKey)for(const p of parents){if(!byKey.has(p))no();children.get(p).push(self)}
 const ready=[...incoming].filter(([,degree])=>degree===0).map(([id])=>id);
 for(let i=0;i<ready.length;i++)for(const child of children.get(ready[i])){
  const pending=incoming.get(child)-1;incoming.set(child,pending);if(pending===0)ready.push(child);
 }
 if(ready.length!==byKey.size)no();
 return {byKey,children};
}
function prune(view,index){
 const removed=new Set(),queue=[];
 for(const r of view.events){const id=key(r);if(index.byKey.has(id)){removed.add(id);queue.push(id)}}
 for(let i=0;i<queue.length;i++)for(const child of index.children.get(queue[i])){
  if(!removed.has(child)){removed.add(child);queue.push(child)}
 }
 return Object.freeze([...removed].sort().map(id=>Object.freeze(index.byKey.get(id).r)));
}
export function createRestoreDeletionLedger({db,readDeletionWitness,advanceDeletionWitness,witnessJournal,
 verifyOperator,matchOwner,verifyBackup,resolveTypedBackupIndex,coLocatedRestoreWrite,clock=Date.now}={}){
 if(witnessJournal){
  if(['inspect','advance','settle'].some(key=>typeof witnessJournal[key]!=='function')||readDeletionWitness||advanceDeletionWitness)no();
  readDeletionWitness=o=>witnessJournal.inspect(o)?.head;
  advanceDeletionWitness=(a,b,r)=>witnessJournal.advance(a,b,r);
 }
 if(typeof db?.prepare!=='function'||[readDeletionWitness,advanceDeletionWitness,verifyOperator,matchOwner,verifyBackup,resolveTypedBackupIndex,clock].some(x=>typeof x!=='function'))no();
 const plans=new WeakMap();
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const x=fn();db.exec('COMMIT');return x}
  catch(e){try{db.exec('ROLLBACK')}catch{}throw e}};
 function init(o,proof){
  if(!owner(o))no();
  return tx(()=>{
   if(verifyOperator(proof,'initialize-deletion-ledger',Object.freeze({owner:Object.freeze({...o}),target:empty(o).root}))!==true)no();
   if(!sameHead(empty(o),readDeletionWitness(o)))no();
   db.exec(`
   CREATE TABLE IF NOT EXISTS restore_deletion_owner (
    authority TEXT NOT NULL, subject TEXT NOT NULL, epoch INTEGER NOT NULL, PRIMARY KEY(authority,subject,epoch)
   ) STRICT;
   CREATE TABLE IF NOT EXISTS restore_deletion_event (
    authority TEXT NOT NULL, subject TEXT NOT NULL, epoch INTEGER NOT NULL,
    seq INTEGER NOT NULL, kind TEXT NOT NULL, fingerprint TEXT NOT NULL, root TEXT NOT NULL,
    PRIMARY KEY(authority,subject,epoch,seq), UNIQUE(authority,subject,epoch,kind,fingerprint)
   ) STRICT;
   `);
   if(db.prepare('SELECT 1 FROM restore_deletion_owner WHERE authority=? AND subject=? AND epoch=?').get(...tuple(o)))no();
   db.prepare('INSERT INTO restore_deletion_owner VALUES (?,?,?)').run(...tuple(o));return true;
  });
 }
 function localChain(o,anchor=null){
  if(
     !db.prepare('SELECT 1 FROM restore_deletion_owner WHERE authority=? AND subject=? AND epoch=?').get(...tuple(o)))no();
  const rows=db.prepare(`SELECT seq,kind,fingerprint,root FROM restore_deletion_event
   WHERE authority=? AND subject=? AND epoch=? ORDER BY seq LIMIT ?`).all(...tuple(o),bounds.deletions+1);
  if(rows.length>bounds.deletions)no();
  let current=empty(o),anchorMatched=anchor===null||sameHead(current,anchor);const events=[];
  for(const [i,row] of rows.entries()){
   const r={kind:row.kind,fingerprint:row.fingerprint};
   if(row.seq!==i+1||!ref(r))no();
   current=head(o,row.seq,nextRoot(current,r));if(row.root!==current.root)no();
   if(anchor&&sameHead(current,anchor))anchorMatched=true;
   events.push(Object.freeze(r));
  }
  return {current,events,anchorMatched};
 }
 function read(o,anchor=null){
  const expected=readDeletionWitness(o);
  if(!expected||!sameHead(head(o,expected.revision,expected.root),expected)||
     !uint(expected.revision)||expected.revision>bounds.deletions||!hex(expected.root))no();
  const state=localChain(o,anchor);
  if(!sameHead(state.current,expected)||!sameHead(state.current,readDeletionWitness(o)))no();
  return state;
 }
 const needsOperator=()=>{throw Error('RESTORE_DELETION_REPAIR_REQUIRES_OPERATOR')};
 function reconcileInTxn(o){
  const doc=witnessJournal.inspect(o);
  if(doc?.intent===null)return null;
  if(!doc?.head||!doc.intent)no();
  const {prior,next,ref:r}=doc.intent;
  if(!ownKeys(doc.intent,['prior','next','ref'])||!prior||!next||!ref(r)||
     !uint(prior.revision)||!hex(prior.root)||prior.revision>=bounds.deletions||
     !sameHead(head(o,prior.revision,prior.root),prior)||
     !sameHead(head(o,prior.revision+1,nextRoot(prior,r)),next)||!sameHead(next,doc.head))needsOperator();
  const {current,events}=localChain(o);
  if(!sameHead(current,next)){
   if(!sameHead(current,prior)||events.some(e=>key(e)===key(r)))needsOperator();
   db.prepare('INSERT INTO restore_deletion_event VALUES (?,?,?,?,?,?,?)')
    .run(...tuple(o),next.revision,r.kind,r.fingerprint,next.root);
  }
  if(!sameHead(localChain(o).current,next))needsOperator();
  if(!sameHead(witnessJournal.inspect(o)?.head,next))needsOperator();
  return next;
 }
 function repairPendingDeletion(frame,identity,o){
  if(!witnessJournal||!owner(o)||matchOwner(frame,identity,o)!==true)no();
  const next=tx(()=>{
   if(matchOwner(frame,identity,o)!==true)no();
   const result=reconcileInTxn(o);
   if(matchOwner(frame,identity,o)!==true)no();
   return result;
  });
  // Settle *after* COMMIT. An interrupted local recovery still has its intent.
  if(next&&witnessJournal.settle(next)!==true){
   // A competing legitimate writer can settle before advancing again. Never
   // overwrite its head or clear its intent; the next operation must reread.
   const newest=witnessJournal.inspect(o)?.head;
   if(!newest||newest.revision<=next.revision)no();
  }
  return next?.revision??null;
 }
 function appendDeletion(frame,identity,o,r){
  if(!owner(o)||!ref(r)||matchOwner(frame,identity,o)!==true)no();
  let completed;
  const doAppend=()=>tx(()=>{
   if(witnessJournal&&witnessJournal.inspect(o)?.intent)return {pending:true};
   const {current,events}=read(o);
   if(matchOwner(frame,identity,o)!==true)no();
   if(events.some(e=>key(e)===key(r)))return current.revision;
   if(current.revision>=bounds.deletions)no();
   const fresh=head(o,current.revision+1,nextRoot(current,r));
   db.prepare('INSERT INTO restore_deletion_event VALUES (?,?,?,?,?,?,?)')
    .run(...tuple(o),fresh.revision,r.kind,r.fingerprint,fresh.root);
   if(advanceDeletionWitness(Object.freeze(current),Object.freeze(fresh),Object.freeze({...r}))!==true||
      !sameHead(fresh,readDeletionWitness(o)))no();
   return witnessJournal?{revision:fresh.revision,settle:fresh}:fresh.revision;
  });
  if(!witnessJournal)return doAppend();
  // Another process may have appended in between an inspection and writer
  // acquisition. Retry only after rolling its exact intent forward.
  for(let attempt=0;attempt<8;attempt++){
   repairPendingDeletion(frame,identity,o);
   completed=doAppend();
   if(completed?.pending)continue;
   if(completed?.settle){
    if(witnessJournal.settle(completed.settle)!==true){
     const newer=witnessJournal.inspect(o)?.head;
     if(!newer||newer.revision<=completed.revision)no();
    }
    return completed.revision;
   }
   return completed;
  }
  no();
 }
 // Read only the requested typed tombstones for an already authorized exact owner.
 // Never accept an unverified local chain or an unsettled witness.
 function readTypedDeletionWitness(frame,identity,o,kind){
  if(!owner(o)||matchOwner(frame,identity,o)!==true)no();
  if(witnessJournal&&witnessJournal.inspect(o)?.intent!==null)no();
  const {current,events}=read(o);
  if(matchOwner(frame,identity,o)!==true||!sameHead(current,readDeletionWitness(o))||
     (witnessJournal&&witnessJournal.inspect(o)?.intent!==null))no();
  const fingerprints=events.filter(e=>e.kind===kind).map(e=>e.fingerprint);
  return Object.freeze({head:Object.freeze({...current}),revision:fingerprints.length,fingerprints:Object.freeze(fingerprints)});
 }
 function prepare(frame,identity,o,file,opaqueIndex){
  try{
   if(!owner(o)||!fileOkay(file)||matchOwner(frame,identity,o)!==true||
     verifyBackup(frame,identity,file)?.state!=='owner-and-digest-verified-only')return denied;
   if(witnessJournal)repairPendingDeletion(frame,identity,o);
   const manifest=resolveTypedBackupIndex(opaqueIndex);
   if(!ownKeys(manifest,['file','resources'])||!fileEqual(manifest.file,file))return denied;
   const inventory=makeIndex(manifest.resources);
   const view=read(o),excluded=prune(view,inventory);
   const timestamp=clock();
   if(!uint(timestamp)||!uint(timestamp+30_000)||!sameHead(view.current,readDeletionWitness(o))||
      matchOwner(frame,identity,o)!==true)return denied;
   const permit=Object.freeze(Object.create(null));
   plans.set(permit,{owner:Object.freeze({...o}),file:Object.freeze({...file}),head:view.current,identity,inventory,expires:timestamp+30_000});
   return Object.freeze({state:'stage-only',revision:view.current.revision,excluded,permit});
  }catch{return denied}
 }
 function recheck(frame,identity,permit){
  try{
   const p=plans.get(permit),time=clock();
   if(p&&witnessJournal&&witnessJournal.inspect(p.owner)?.intent)return false;
   return !!p&&p.identity===identity&&uint(time)&&time<p.expires&&
    matchOwner(frame,identity,p.owner)===true&&
    verifyBackup(frame,identity,p.file)?.state==='owner-and-digest-verified-only'&&
    sameHead(p.head,read(p.owner).current);
  }catch{return false}
 }
 // An optional co-located seam only. The host must pin this writer at
 // boot; no client-supplied function or remote operation. The writer may only
 // write through the authority's existing SQLite connection, synchronously.
 // An advanced witness is never repaired from the backup. 'Committed' means
 // database state committed, not asynchronous UI delivery authorized.
 function commitAgainstLatest(frame,identity,permit,bytes){
  const p=plans.get(permit);
  plans.delete(permit);
  if(!p||p.identity!==identity||typeof coLocatedRestoreWrite!=='function'||
     !Buffer.isBuffer(bytes)||bytes.length!==p.file.byteLength)no();
  const staged=Buffer.from(bytes);
  if(sum(staged)!==p.file.sha256)no();
  const valid=()=>{
   const n=clock();
   return uint(n)&&n<p.expires&&matchOwner(frame,identity,p.owner)===true&&
    verifyBackup(frame,identity,p.file)?.state==='owner-and-digest-verified-only';
  };
  if(witnessJournal)repairPendingDeletion(frame,identity,p.owner);
  return tx(()=>{
   if(!valid())no();
   if(witnessJournal&&witnessJournal.inspect(p.owner)?.intent)no();
   const view=read(p.owner,p.head);
   if(view.current.revision<p.head.revision||
      (view.current.revision===p.head.revision&&!sameHead(view.current,p.head)))no();
   if(view.current.revision>p.head.revision&&!view.anchorMatched)no();
   const excluded=prune(view,p.inventory),removed=new Set(excluded.map(key));
   const retained=Object.freeze([...p.inventory.byKey.values()].map(x=>x.r)
    .filter(r=>!removed.has(key(r))).map(Object.freeze));
   const guard=Object.freeze({owner:p.owner,file:p.file,revision:view.current.revision,
    root:view.current.root,excluded,retained});
   if(coLocatedRestoreWrite(db,guard,staged)!==true)no();
   if(!valid()||!sameHead(view.current,read(p.owner).current))no();
   return Object.freeze({state:'local-data-committed',revision:view.current.revision,excludedCount:excluded.length});
  });
 }
 return Object.freeze({init,appendDeletion,readMemoryDeletionWitness:(f,i,o)=>readTypedDeletionWitness(f,i,o,'memory'),
  readMessageDeletionWitness:(f,i,o)=>readTypedDeletionWitness(f,i,o,'message'),createStageOnlyReader:()=>Object.freeze({prepare,recheck}),
  ...(typeof coLocatedRestoreWrite==='function'?{commitAgainstLatest}:{}),
  ...(witnessJournal?{repairPendingDeletion}:{})});
}
