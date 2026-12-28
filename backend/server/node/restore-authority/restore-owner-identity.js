// ELYU restore-only single owner. This is an internal module: no routes,
// request-body trust, content persistence, public enrollment, or restore rights.
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {createRestoreClaimantEnrollment,credentialVerifierCommitment,deriveOwnerVerifier as kdf,validOwnerPassword as passOkay} from './restore-owner-enrollment.js';
const isHex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const id=()=>randomBytes(32).toString('hex');
const sha=x=>createHash('sha256').update(x).digest('hex');
const tokenOkay=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{43}$/.test(x)&&Buffer.from(x,'base64url').toString('base64url')===x;
const equal=(a,b)=>isHex(a)&&isHex(b)&&timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
const positive=x=>Number.isSafeInteger(x)&&x>0;
const no=()=>{throw Error('RESTORE_OWNER_UNAVAILABLE')};
const denied=Object.freeze({state:'unavailable'});
const schema=`
CREATE TABLE restore_identity_owner (
 slot INTEGER PRIMARY KEY CHECK(slot=1), authority TEXT NOT NULL, subject TEXT NOT NULL,
 epoch INTEGER NOT NULL CHECK(epoch>0), credential_generation INTEGER NOT NULL CHECK(credential_generation>0),
 salt TEXT NOT NULL, pass_hash TEXT NOT NULL
) STRICT;
`;
const record=r=>({state:'retained',authorityId:r.authority,subject:r.subject,ownerEpoch:r.epoch,
 credentialGeneration:r.credential_generation,credentialCommitment:credentialVerifierCommitment(r.authority,r.salt,r.pass_hash)});
const same=(a,b)=>!!a&&!!b&&a.state===b.state&&a.authorityId===b.authorityId&&a.subject===b.subject&&
 a.ownerEpoch===b.ownerEpoch&&a.credentialGeneration===b.credentialGeneration&&a.credentialCommitment===b.credentialCommitment;

export function createRestoreOwnerIdentity({db,authorityId,readRetainedWitness,advanceRetainedWitness,verifyOperatorSetup,clock=Date.now,ttlMs=30*60_000}={}){
 if(!isHex(authorityId)||typeof db?.prepare!=='function'||
 [readRetainedWitness,advanceRetainedWitness,verifyOperatorSetup,clock].some(x=>typeof x!=='function')||
 !positive(ttlMs)||ttlMs>3600_000)no();
 const refs=new WeakMap(),sessions=new Map(),enrollment=createRestoreClaimantEnrollment(authorityId,clock);
 const now=()=>{const x=clock();if(!Number.isSafeInteger(x)||x<0||!Number.isSafeInteger(x+ttlMs))no();return x};
 const execTx=fn=>{
  db.exec('BEGIN IMMEDIATE');
  try{const value=fn();db.exec('COMMIT');return value}
  catch(e){try{db.exec('ROLLBACK')}catch{}throw e}
 };
 function owner(){
  const row=db.prepare('SELECT * FROM restore_identity_owner WHERE slot=1').get();
  if(!row||row.authority!==authorityId||!isHex(row.subject)||!positive(row.epoch)||
    !positive(row.credential_generation)||!isHex(row.salt)||!isHex(row.pass_hash))no();
  const observed=readRetainedWitness(authorityId);
  if(!same(record(row),observed))no();
  return row;
 }
 function setWitness(before,after){
  // Must be an independently retained, host-approved compare-and-set with
  // exact state/revision verification. Failure or crash between stores
  // causes guarded startup to refuse, never initializes or rolls back.
  if(advanceRetainedWitness(Object.freeze(before),Object.freeze(after))!==true||
     !same(after,readRetainedWitness(authorityId)))no();
 }
 function provision(opaqueOperatorProof,enrollmentReference,claimantProof){
  // Not a site-password check or a public onboarding operation. Host must
  // establish a one-time independent virgin witness and verify distinct
  // operator setup authorization before calling.
  const before={state:'virgin',authorityId};
  if(!same(before,readRetainedWitness(authorityId)))no();
  const prepared=enrollment.consume('provision',enrollmentReference,claimantProof);
  if(verifyOperatorSetup(opaqueOperatorProof,'provision',Object.freeze(before),prepared.challenge)!==true)no();
  const {salt,verifier:passHash}=prepared;
  return execTx(()=>{
   if(!same(before,readRetainedWitness(authorityId))||
     db.prepare("SELECT 1 FROM sqlite_schema WHERE name='restore_identity_owner'").get())no();
   db.exec(schema);
   const row={authority:authorityId,subject:id(),epoch:1,credential_generation:1,salt,pass_hash:passHash};
   db.prepare('INSERT INTO restore_identity_owner VALUES (1,?,?,?,?,?,?)')
     .run(row.authority,row.subject,row.epoch,row.credential_generation,salt,passHash);
   setWitness(before,record(row));
   return Object.freeze({state:'provisioned'});
  });
 }
 function sessionFor(token){
  if(!tokenOkay(token))no();
  const row=owner(),timestamp=now(),tokenHash=sha(token);
  const active=sessions.get(tokenHash);
  if(!active||active.expires<=timestamp||!same(active.identity,record(row)))no();
  return {row,expires:active.expires,tokenHash};
 }
 function login(password){
  if(!passOkay(password))no();
  const row=owner();if(!equal(kdf(password,row.salt),row.pass_hash))no();
  if(!same(record(owner()),record(row)))no();
  const timestamp=now(),expires=timestamp+ttlMs;
  for(const [key,s] of sessions)if(s.expires<=timestamp||!same(s.identity,record(row)))sessions.delete(key);
  if(sessions.size>=32)no();
  const token=randomBytes(32).toString('base64url');
  // Server memory only: restart revokes sessions, and an old data file
  // cannot bring back logged-out session rows. Never store plaintext token.
  sessions.set(sha(token),{identity:record(row),expires});
  return Object.freeze({token,expires});
 }
 function revoke(token){return sessions.delete(sessionFor(token).tokenHash)}
 function rotate({token,password,nextPassword,operatorProof,enrollmentReference,claimantProof,replaceOwner=false,resetCredential=false}={}){
  if(typeof replaceOwner!=='boolean'||typeof resetCredential!=='boolean'||
     (replaceOwner&&resetCredential))no();
  const operatorLifecycle=replaceOwner||resetCredential;
  if(operatorLifecycle?nextPassword!==undefined:(!passOkay(password)||!passOkay(nextPassword)))no();
  const row=operatorLifecycle?owner():sessionFor(token).row;
  let salt,passHash;
  if(operatorLifecycle){
   const action=replaceOwner?'replace-owner':'reset-owner-credential';
   const prepared=enrollment.consume(action,enrollmentReference,claimantProof);
   if(verifyOperatorSetup(operatorProof,action,Object.freeze(record(row)),prepared.challenge)!==true)no();
   salt=prepared.salt;passHash=prepared.verifier;
  }else{
   if(!equal(kdf(password,row.salt),row.pass_hash))no();
   salt=id();passHash=kdf(nextPassword,salt);
  }
  if(!positive(row.credential_generation+1)||(replaceOwner&&!positive(row.epoch+1)))no();
  const next={...row,subject:replaceOwner?id():row.subject,epoch:row.epoch+Number(replaceOwner),
    credential_generation:row.credential_generation+1,salt,pass_hash:passHash};
  return execTx(()=>{
   const current=operatorLifecycle?owner():sessionFor(token).row;
   if(!same(record(current),record(row)))no();
   setWitness(record(row),record(next));
   db.prepare('UPDATE restore_identity_owner SET subject=?,epoch=?,credential_generation=?,salt=?,pass_hash=? WHERE slot=1')
     .run(next.subject,next.epoch,next.credential_generation,salt,passHash);
   sessions.clear();
   return Object.freeze({state:replaceOwner?'owner-replaced':resetCredential?'credential-reset':'credential-rotated'});
  });
 }
 function createReadOnlyPreflight(readHostBoundCredential){
  if(typeof readHostBoundCredential!=='function')no();
  function inspect(frame){
   try{
    if(!frame||typeof frame!=='object')return denied;
    const token=readHostBoundCredential(frame),s=sessionFor(token);
    const ref=Object.freeze(Object.create(null));
    refs.set(ref,{scope:readHostBoundCredential,identity:record(s.row),tokenHash:s.tokenHash});
    return Object.freeze({state:'identity-verified-only',reference:ref});
   }catch{return denied}
  }
  function recheck(frame,reference){
   try{
    const prior=refs.get(reference);
    if(!prior||prior.scope!==readHostBoundCredential||!frame||typeof frame!=='object')return false;
    const s=sessionFor(readHostBoundCredential(frame));
    return equal(prior.tokenHash,s.tokenHash)&&same(prior.identity,record(s.row));
   }catch{return false}
  }
  function matchOwner(frame,reference,expected){
   try{
    const prior=refs.get(reference);
    return !!prior&&isHex(expected?.authorityId)&&isHex(expected?.subject)&&positive(expected?.ownerEpoch)&&
     prior.identity.authorityId===expected.authorityId&&prior.identity.subject===expected.subject&&
     prior.identity.ownerEpoch===expected.ownerEpoch&&recheck(frame,reference);
   }catch{return false}
  }
  return Object.freeze({inspect,recheck,matchOwner});
 }
 return Object.freeze({
  // Split on consumption: operator/identity methods stay private, restore
  // callers must only receive the result of createReadOnlyPreflight.
  prepareEnrollment:enrollment.prepare,provision,login,revoke,rotate,createReadOnlyPreflight
 });
}
