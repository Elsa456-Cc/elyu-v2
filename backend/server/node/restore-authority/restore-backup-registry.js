// Restore backup provenance. Accept metadata only. The trusted local
// exporter computes the digest from exact bytes before requesting a receipt.
import {createHash} from 'node:crypto';
const FORMAT='elyu-device-backup',VERSION=1,MAX_BYTES=120*1024*1024,MAX_RECORDS=8192;
const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const sha=x=>createHash('sha256').update(x).digest('hex');
const count=x=>Number.isSafeInteger(x)&&x>=0;
const epoch=x=>count(x)&&x>0;
const no=()=>{throw Error('RESTORE_PROVENANCE_UNAVAILABLE')};
const denied=Object.freeze({state:'unavailable'});
const approvedKinds=new Set(['trusted-export','independent-legacy-review']);
const exact=(x,keys)=>x&&typeof x==='object'&&
 Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const identityKeys=['authorityId','subject','ownerEpoch'];
const digestKeys=['format','version','sha256','byteLength'];
const identity=x=>exact(x,identityKeys)&&hex(x.authorityId)&&hex(x.subject)&&epoch(x.ownerEpoch);
const bytes=x=>exact(x,digestKeys)&&x.format===FORMAT&&x.version===VERSION&&hex(x.sha256)&&
 epoch(x.byteLength)&&x.byteLength<=MAX_BYTES;
const makeHead=(authorityId,revision,root)=>({authorityId,revision,root});
const sameHead=(a,b)=>!!a&&!!b&&a.authorityId===b.authorityId&&a.revision===b.revision&&a.root===b.root;
const pack=(m,k)=>k.map(key=>m[key]);
const enrollmentKeys=['owner','file','receiptId','origin'];
const sameFile=(a,b)=>pack(a,digestKeys).every((x,i)=>x===pack(b,digestKeys)[i]);
const sameOwner=(a,b)=>pack(a,identityKeys).every((x,i)=>x===pack(b,identityKeys)[i]);
function decode(c,authorityId){
 if(!exact(c,enrollmentKeys)||!identity(c.owner)||c.owner.authorityId!==authorityId||
    !bytes(c.file)||!hex(c.receiptId)||!approvedKinds.has(c.origin))no();
 return Object.freeze({owner:Object.freeze({...c.owner}),file:Object.freeze({...c.file}),receiptId:c.receiptId,origin:c.origin});
}
const rowText=(prev,kind,item)=>JSON.stringify(['elyu-restore-provenance-row-v1',prev,kind,
 ...pack(item.owner,identityKeys),...pack(item.file,digestKeys),item.receiptId,item.origin]);

export function emptyRestoreRegistryWitness(authorityId){
 if(!hex(authorityId))no();
 return Object.freeze(makeHead(authorityId,0,sha('elyu-restore-provenance-empty-v1\n'+authorityId)));
}
export function createRestoreBackupRegistry({db,authorityId,readRegistryWitness,advanceRegistryWitness,
 verifyOperatorSetup,resolveTrustedExportReceipt,resolveApprovedLegacyReceipt,matchOwner}={}){
 if(!hex(authorityId)||typeof db?.prepare!=='function'||[readRegistryWitness,advanceRegistryWitness,
    verifyOperatorSetup,resolveTrustedExportReceipt,matchOwner].some(x=>typeof x!=='function'))no();
 const empty=emptyRestoreRegistryWitness(authorityId);
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const x=fn();db.exec('COMMIT');return x}
  catch(e){try{db.exec('ROLLBACK')}catch{}throw e}};
 function initialize(proof,approvedOwner){
  if(!identity(approvedOwner)||approvedOwner.authorityId!==authorityId)no();
  return tx(()=>{
   if(verifyOperatorSetup(proof,'initialize-backup-registry',Object.freeze({owner:Object.freeze({...approvedOwner}),target:empty.root}))!==true)no();
   if(!sameHead(empty,readRegistryWitness(authorityId))||
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='restore_backup_events'").get())no();
   db.exec(`CREATE TABLE restore_backup_events (
    seq INTEGER PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('register','revoke')),
    metadata TEXT NOT NULL, root TEXT NOT NULL
   ) STRICT`);
   return true;
  });
 }
 function read(){
  const accepted=readRegistryWitness(authorityId);
  if(!accepted||accepted.authorityId!==authorityId||!count(accepted.revision)||
     accepted.revision>MAX_RECORDS||!hex(accepted.root))no();
  const rows=db.prepare('SELECT seq,action,metadata,root FROM restore_backup_events ORDER BY seq LIMIT ?')
    .all(MAX_RECORDS+1);
  if(accepted.revision!==rows.length)no();
  const files=new Map(),receipts=new Set();
  let root=empty.root;
  for(const [i,r] of rows.entries()){
   if(r.seq!==i+1||typeof r.metadata!=='string'||r.metadata.length>1024||
      !['register','revoke'].includes(r.action))no();
   const payload=decode(JSON.parse(r.metadata),authorityId);
   root=sha(rowText(root,r.action,payload));if(root!==r.root)no();
   const previous=files.get(payload.file.sha256);
   if(r.action==='register'){
    if(previous||receipts.has(payload.receiptId))no();
    receipts.add(payload.receiptId);files.set(payload.file.sha256,{active:true,payload});
   }else{
    if(!previous?.active||
      JSON.stringify(pack(previous.payload,enrollmentKeys))!==JSON.stringify(pack(payload,enrollmentKeys)))no();
    files.set(payload.file.sha256,{active:false,payload});
   }
  }
  const head=makeHead(authorityId,rows.length,root);
  if(!sameHead(head,accepted)||!sameHead(head,readRegistryWitness(authorityId)))no();
  return {head,files,receipts};
 }
 function append(view,action,payload){
  if(view.head.revision>=MAX_RECORDS)no();
  const next=makeHead(authorityId,view.head.revision+1,sha(rowText(view.head.root,action,payload)));
  db.prepare('INSERT INTO restore_backup_events VALUES (?,?,?,?)').run(next.revision,action,JSON.stringify(payload),next.root);
  if(advanceRegistryWitness(Object.freeze(view.head),Object.freeze(next))!==true||
     !sameHead(next,readRegistryWitness(authorityId)))no();
 }
 function enroll(frame,reference,opaqueReceipt,{legacy=false}={}){
  const resolver=legacy?resolveApprovedLegacyReceipt:resolveTrustedExportReceipt;
  if(typeof resolver!=='function')no();
  const proof=decode(resolver(opaqueReceipt),authorityId);
  if(proof.origin!==(legacy?'independent-legacy-review':'trusted-export')||
    matchOwner(frame,reference,proof.owner)!==true)no();
  return tx(()=>{
   const view=read(),old=view.files.get(proof.file.sha256);
   if(matchOwner(frame,reference,proof.owner)!==true)no();
   if(old){
    if(old.active&&old.payload.origin===proof.origin&&old.payload.receiptId===proof.receiptId&&
     sameFile(old.payload.file,proof.file)&&sameOwner(old.payload.owner,proof.owner))return 'already-registered';
    no();
   }
   if(view.receipts.has(proof.receiptId))no();
   append(view,'register',proof);return 'registered';
  });
 }
 function revoke(operatorProof,sha256){
  if(!hex(sha256))no();
  return tx(()=>{
   const view=read(),old=view.files.get(sha256);
   if(!old?.active||verifyOperatorSetup(operatorProof,'revoke-backup-registration',
      Object.freeze({owner:old.payload.owner,target:sha256}))!==true)no();
   append(view,'revoke',old.payload);return true;
  });
 }
 function inspect(frame,reference,observed){
  try{
   // observed is a digest+length measured locally on staged bytes by the
   // caller. Never trust a backup's self-declared hash and never upload bytes.
   if(!bytes(observed))return denied;
   const view=read(),hit=view.files.get(observed.sha256);
   if(!hit?.active||!sameFile(hit.payload.file,observed)||
      matchOwner(frame,reference,hit.payload.owner)!==true||
      !sameHead(view.head,readRegistryWitness(authorityId)))return denied;
   return Object.freeze({state:'owner-and-digest-verified-only'});
  }catch{return denied}
 }
 return Object.freeze({initialize,enroll,revoke,createReadOnlyVerifier:()=>Object.freeze({inspect})});
}
