// NOT_MOUNTED: deterministic, local contract only. No source, clock, permission,
// scheduling, delivery or storage producer. Inputs are hypothetical verified
// host observations, never model/client declarations. No personal text.
const key=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const pos=x=>Number.isSafeInteger(x)&&x>0;
const nat=x=>Number.isSafeInteger(x)&&x>=0;
// Technical structural ceilings, not product retention/rate policy or a
// default number of followups. The host must explicitly authorize a smaller
// or equal max and each next time. No auto-pruning of receipts or evidence.
const MAX_FOLLOW_UP_RECEIPTS=64;
const MAX_EXACT_BASES=2; // one care record and one boundary record
const boundedCount=x=>nat(x)&&x<=MAX_FOLLOW_UP_RECEIPTS;
const dense=a=>Array.isArray(a)&&Object.keys(a).length===a.length&&Array.from(a).every((_,i)=>Object.hasOwn(a,i));
const shape=(x,ks)=>!!x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k));
const scopeKeys=['tenant','owner','role','window','task','temporary'];
const refKeys=['id','version','fingerprint','sourceId','sourceVersion']; // precise-memory.checkBasisSet
const scopeValid=s=>shape(s,scopeKeys)&&['tenant','owner','role','window'].every(k=>key(s[k]))&&(s.task===null||key(s.task))&&typeof s.temporary==='boolean';
const refValid=r=>shape(r,refKeys)&&key(r.id)&&pos(r.version)&&typeof r.fingerprint==='string'&&/^[a-f0-9]{64}$/.test(r.fingerprint)&&key(r.sourceId)&&pos(r.sourceVersion);
const eq=(a,b,ks)=>!!a&&!!b&&ks.every(k=>a[k]===b[k]);
const sameRef=(a,b)=>refValid(a)&&refValid(b)&&eq(a,b,refKeys);
const sameScope=(a,b)=>scopeValid(a)&&scopeValid(b)&&eq(a,b,scopeKeys);
const copy=x=>Object.freeze({...x});
const refCopy=r=>copy(Object.fromEntries(refKeys.map(k=>[k,r[k]])));
const terminal=new Set(['RESOLVED','CANCELLED','EXPIRED','SOURCE_INVALIDATED','REVOKED','STOPPED']);
const categories=new Set(['STABLE','TEMPORARY','TOPIC']);
const validPeriod=(p,kind,topic)=>shape(p,['startsAt','endsAt'])&&pos(p.startsAt)&&((p.endsAt===null&&kind!=='TEMPORARY')||(pos(p.endsAt)&&p.endsAt>p.startsAt))&&(kind==='TOPIC'?key(topic):topic===null);
const periodRecord=x=>x&&categories.has(x.category)&&validPeriod(x.period,x.category,x.topicId);
const bound=(s,p)=>sameScope(p?.scope,s.scope)&&p.objectId===s.objectId&&p.topicId===s.topicId;
const verified=(s,p,op)=>bound(s,p)&&p.operation===op&&p.revision===s.revision&&p.authorization==='AUTHORIZED'&&pos(p.at)&&p.at>=s.lastAt;
const keyOf=r=>JSON.stringify(refKeys.map(k=>r[k]));
const equalRefSet=(a,b)=>dense(a)&&a.length>0&&a.length<=MAX_EXACT_BASES&&b.length>0&&b.length<=MAX_EXACT_BASES&&a.every(refValid)&&new Set(a.map(keyOf)).size===a.length&&new Set(b.map(keyOf)).size===b.length&&a.length===b.length&&a.every(x=>b.some(y=>sameRef(x,y)));
const distinct=rs=>rs.filter((r,i)=>rs.findIndex(q=>sameRef(r,q))===i);
const basisCurrent=(p,refs)=>p.basis?.status==='CURRENT'&&equalRefSet(p.basis.refs,distinct(refs));
const timesValid=xs=>dense(xs)&&xs.length>0&&xs.length<=MAX_EXACT_BASES&&xs.every(x=>shape(x,['source','startsAt','endsAt','status'])&&refValid(x.source)&&pos(x.startsAt)&&
 (x.endsAt===null||pos(x.endsAt)&&x.endsAt>x.startsAt)&&['CURRENT','EXPIRED','UNPROVEN'].includes(x.status))&&new Set(xs.map(x=>keyOf(x.source))).size===xs.length;
const exactTime=(p,r)=>timesValid(p.times)&&p.times.filter(x=>sameRef(x?.source,r.source)&&x.startsAt===r.period.startsAt&&x.endsAt===r.period.endsAt).length===1?
 p.times.find(x=>sameRef(x?.source,r.source)&&x.startsAt===r.period.startsAt&&x.endsAt===r.period.endsAt).status:'UNPROVEN';
function liveTime(p,r){return periodRecord(r)&&p.at>=r.period.startsAt&&(r.period.endsAt===null||p.at<r.period.endsAt)&&exactTime(p,r)==='CURRENT'}
const currentRecords=(s,p,rs)=>rs.every(r=>liveTime(p,r))&&basisCurrent(p,rs.map(r=>r.source));
const result=(status,state)=>Object.freeze({status,state});
const deny=s=>result('HOLD',s);
const next=(s,p,patch={})=>copy({...s,...patch,revision:s.revision+1,lastAt:p.at});
const newSource=(s,d,p,refs=d?[d.source]:[])=>d&&bound(s,d)&&refValid(d.source)&&['USER_DIRECT','USER_CONFIRMED'].includes(d.sourceKind)&&d.origin==='NEW_USER_DECLARATION'&&d.sensitivity==='ORDINARY'&&pos(d.sequence)&&d.sequence>s.lastDeclarationSequence&&
 [s.care,s.boundary].filter(Boolean).every(r=>!sameRef(r.source,d.source)&&(r.source.sourceId!==d.source.sourceId||d.source.sourceVersion>r.source.sourceVersion))&&
 basisCurrent(p,refs);
const eligibleDeclaration=(s,d,p,refs)=>newSource(s,d,p,refs)&&d.topicId===s.topicId&&periodRecord(d)&&liveTime(p,d);
const record=(d,states)=>copy({source:refCopy(d.source),category:d.category,topicId:d.topicId,period:copy(d.period),declaredAt:d.declaredAt,...states});
const strictDeclaration=(s,d,p,refs)=>eligibleDeclaration(s,d,p,refs)&&pos(d.declaredAt)&&d.declaredAt<=p.at;
const stopCare=(s,status)=>s.care&&s.care.status==='ACTIVE'?copy({...s.care,status}):s.care;
const isActiveCare=s=>s.care?.status==='ACTIVE';
export const validCareBoundaryState=s=>{
 if(!shape(s,['scope','objectId','topicId','revision','lastAt','lastDeclarationSequence','care','boundary'])||!scopeValid(s.scope)||!key(s.objectId)||!(s.topicId===null||key(s.topicId))||!nat(s.revision)||!nat(s.lastAt)||!nat(s.lastDeclarationSequence))return false;
 if(s.boundary!==null&&(!shape(s.boundary,['source','category','topicId','period','declaredAt','status'])||!pos(s.boundary.declaredAt)||s.boundary.declaredAt>s.lastAt||!refValid(s.boundary.source)||!periodRecord(s.boundary)||s.boundary.topicId!==s.topicId||!['ALLOW','NEVER_MENTION',...terminal].includes(s.boundary.status)))return false;
 const c=s.care;
 if(c!==null&&(!shape(c,['source','category','topicId','period','declaredAt','status','boundarySource','maxFollowUps','followUps','nextAt','receiptIds','latestResult'])||!pos(c.declaredAt)||c.declaredAt>s.lastAt||!refValid(c.source)||!periodRecord(c)||!pos(c.period.endsAt)||c.topicId!==s.topicId||!['ACTIVE',...terminal].includes(c.status)||!(c.boundarySource===null||refValid(c.boundarySource))||!boundedCount(c.maxFollowUps)||!boundedCount(c.followUps)||c.followUps>c.maxFollowUps||
  !dense(c.receiptIds)||c.receiptIds.length>MAX_FOLLOW_UP_RECEIPTS||c.receiptIds.length!==c.followUps||!c.receiptIds.every(key)||new Set(c.receiptIds).size!==c.receiptIds.length||!(c.nextAt===null||pos(c.nextAt)&&c.nextAt>=c.period.startsAt&&c.nextAt<c.period.endsAt)||c.followUps===c.maxFollowUps&&c.nextAt!==null||!(c.followUps===0?c.latestResult===null:shape(c.latestResult,['receiptId','ordinal','observedAt','status'])&&c.latestResult.receiptId===c.receiptIds.at(-1)&&c.latestResult.ordinal===c.followUps&&pos(c.latestResult.observedAt)&&c.latestResult.observedAt>=c.period.startsAt&&c.latestResult.observedAt<c.period.endsAt&&c.latestResult.observedAt<=s.lastAt&&(c.nextAt===null||c.nextAt>c.latestResult.observedAt)&&c.latestResult.status==='DELIVERED')))return false;
 return true;
};
export function createCareBoundarySeed(scope,objectId,topicId=null){
 if(!scopeValid(scope)||!key(objectId)||!(topicId===null||key(topicId)))return null;
 return copy({scope:copy(scope),objectId,topicId,revision:0,lastAt:0,lastDeclarationSequence:0,care:null,boundary:null});
}
const currentCareRecords=s=>[s.care,...(s.boundary?[s.boundary]:[])];
const matchesBoundary=s=>s.care&&((s.care.boundarySource===null&&!s.boundary)||(s.boundary?.status==='ALLOW'&&sameRef(s.care.boundarySource,s.boundary.source)));
function currentlyEligible(s,p){return isActiveCare(s)&&matchesBoundary(s)&&currentRecords(s,p,currentCareRecords(s,p))}
function explicitNewAgainst(old,d){return !old||(!sameRef(old.source,d.source)&&(old.source.sourceId!==d.source.sourceId||d.source.sourceVersion>old.source.sourceVersion))}
function terminalEvent(s,op,p,status){
 const d=p.declaration;
 if(!isActiveCare(s)||!newSource(s,d,p)||!pos(d.declaredAt)||d.declaredAt>p.at||!sameRef(d.target,s.care.source)||!explicitNewAgainst(s.care,d)||d.intent!==op)return deny(s);
 return result(status,next(s,p,{lastDeclarationSequence:d.sequence,care:stopCare(s,status)}));
}
// Caller must commit the returned state atomically to its own authorized
// composition. This function has no persistence. Projection is never a send.
export function reduceCareBoundary(s,event,p){
 if(!validCareBoundaryState(s)||!event||!key(event.operation)||!verified(s,p,event.operation)||event.expectedRevision!==s.revision||s.scope.temporary||s.revision===Number.MAX_SAFE_INTEGER)return deny(s);
 const op=event.operation,d=p.declaration,c=s.care,b=s.boundary;
 if(op==='DECLARE_CARE'){
  // This record describes only the user's expressly specified care object.
  // Creation after terminal requires a new declaration; opt-out/revocation
  // holds until explicit exact-scope ALLOW, which never restarts the old care.
  if(!strictDeclaration(s,d,p,b&&d?[d.source,b.source]:undefined)||d.intent!==op||!explicitNewAgainst(c,d)||isActiveCare(s)||!boundedCount(d.maxFollowUps)||
    !pos(d.period.endsAt)||!(d.maxFollowUps===0?d.nextAt===null:pos(d.nextAt)&&d.nextAt>=p.at&&d.nextAt>=d.period.startsAt&&d.nextAt<d.period.endsAt)||d.followUpConsent!==true)return deny(s);
  if(b&&(b.status!=='ALLOW'||!liveTime(p,b)||!basisCurrent(p,[d.source,b.source])))return deny(s);
  return result('DECLARED',next(s,p,{lastDeclarationSequence:d.sequence,care:record(d,{status:'ACTIVE',boundarySource:b?refCopy(b.source):null,maxFollowUps:d.maxFollowUps,followUps:0,nextAt:d.nextAt,receiptIds:Object.freeze([]),latestResult:null})}));
 }
 if(op==='DECLARE_BOUNDARY'){
  if(!strictDeclaration(s,d,p)||d.intent!==op||!['ALLOW','NEVER_MENTION'].includes(d.decision)||!explicitNewAgainst(b,d)||
     (b&&!sameRef(d.target,b.source))||(!b&&d.target!==null))return deny(s);
  // Even new ALLOW is not evidence that old care was authorized.
  return result(d.decision,next(s,p,{lastDeclarationSequence:d.sequence,boundary:record(d,{status:d.decision}),care:stopCare(s,'STOPPED')}));
 }
 if(op==='RESOLVE'||op==='CANCEL'||op==='STOP')return terminalEvent(s,op,p,{RESOLVE:'RESOLVED',CANCEL:'CANCELLED',STOP:'STOPPED'}[op]);
 if(op==='REVOKE_BOUNDARY'){
  if(!b||!['ALLOW','NEVER_MENTION'].includes(b.status)||!newSource(s,d,p)||!pos(d.declaredAt)||d.declaredAt>p.at||d.intent!==op||!sameRef(d.target,b.source)||!explicitNewAgainst(b,d))return deny(s);
  return result('REVOKED',next(s,p,{lastDeclarationSequence:d.sequence,boundary:copy({...b,status:'REVOKED'}),care:stopCare(s,'STOPPED')}));
 }
 if(op==='INVALIDATE_SOURCE'){
  const q=p.lifecycle;
  if(!q||!bound(s,q)||!refValid(q.source)||!['CLOSED','CORRECTED','DELETED'].includes(q.reason)||q.verdict!=='VERIFIED'||!sameRef(q.source,event.source))return deny(s);
  const matchCare=c&&sameRef(c.source,q.source),matchBoundary=b&&sameRef(b.source,q.source),matchDep=c&&c.boundarySource&&sameRef(c.boundarySource,q.source);
  if(!(matchCare||matchBoundary||matchDep))return deny(s);
  const cb=(matchCare||matchDep)&&isActiveCare(s)?copy({...c,status:'SOURCE_INVALIDATED'}):c;
  // Never remove terminal policy merely because the old source is retired.
  const bb=matchBoundary&&['ALLOW','NEVER_MENTION'].includes(b.status)?copy({...b,status:'SOURCE_INVALIDATED'}):b;
  if(cb===c&&bb===b)return deny(s);
  return result('SOURCE_INVALIDATED',next(s,p,{care:cb,boundary:bb}));
 }
 if(op==='OBSERVE_EXPIRY'){
  const expired=r=>r&&r.period.endsAt!==null&&p.at>=r.period.endsAt&&exactTime(p,r)==='EXPIRED';
  // Unknown proof just holds; a verified expiration is terminal after commit.
  const bx=b&&['ALLOW','NEVER_MENTION'].includes(b.status)&&expired(b);
  const cx=isActiveCare(s)&&expired(c);
  if(!bx&&!cx)return deny(s);
  return result('EXPIRED',next(s,p,{boundary:bx?copy({...b,status:'EXPIRED'}):b,care:cx?copy({...c,status:'EXPIRED'}):bx?stopCare(s,'STOPPED'):c}));
 }
 if(op==='RECORD_FOLLOW_UP'){
  // No increment from draft/plan/attempt or unverified result. Explicit
  // provider receipt must refer to the exact object, source, active episode,
  // and next ordinal. Appropriateness was required for explicit review,
  // not re-inferred when an already-dispatched receipt later arrives.
  const q=p.receipt;
  if(!currentlyEligible(s,p)||!q||!bound(s,q)||q.verdict!=='VERIFIED_DELIVERY'||q.applicable!=='FOLLOW_UP'||q.dispatchAuthorized!==true||!sameRef(q.source,c.source)||q.ordinal!==c.followUps+1||
     !key(q.receiptId)||c.receiptIds.includes(q.receiptId)||c.followUps>=c.maxFollowUps||
     !pos(q.observedAt)||q.observedAt>p.at||q.observedAt<c.period.startsAt||c.nextAt===null||q.observedAt<c.nextAt||q.observedAt>=c.period.endsAt||
     !(q.ordinal===c.maxFollowUps?q.nextAt===null:q.nextAt===null||pos(q.nextAt)&&q.nextAt>q.observedAt&&q.nextAt>=p.at&&q.nextAt<c.period.endsAt))return deny(s);
  return result('RECORDED',next(s,p,{care:copy({...c,followUps:q.ordinal,nextAt:q.nextAt,receiptIds:Object.freeze([...c.receiptIds,q.receiptId]),latestResult:copy({receiptId:q.receiptId,ordinal:q.ordinal,observedAt:q.observedAt,status:'DELIVERED'})})}));
 }
 return deny(s);
}
// No state disclosure in unauthorized/ambiguous projection. READY means only
// the record may be considered at this time, not authority to dispatch.
export function projectCareBoundary(s,p){
 // This projection only governs the old care episode's follow-up review.
 // It neither allows nor blocks ordinary conversation, including after a
 // temporary boundary expires; no global conversation permission is derived.
 const status=x=>Object.freeze({status:x,purpose:'CARE_FOLLOW_UP_ONLY',mount:'NOT_MOUNTED',delivery:'NOT_AUTHORIZED'});
 if(!validCareBoundaryState(s)||!verified(s,p,'PROJECT')||s.scope.temporary)return status('HOLD');
 const b=s.boundary,c=s.care;
 if(b){
  if(b.status==='NEVER_MENTION')return status(currentRecords(s,p,[b])?'NEVER_MENTION':'HOLD_BOUNDARY');
  if(b.status!=='ALLOW')return status('HOLD_BOUNDARY');
 }
 if(!c)return status(b&&!currentRecords(s,p,[b])?'HOLD_BOUNDARY':'NO_CARE');
 if(c.status!=='ACTIVE')return status(c.status);
 if(!currentlyEligible(s,p))return status('HOLD');
 if(c.followUps>=c.maxFollowUps)return status('FOLLOW_UP_LIMIT');
 if(c.nextAt===null)return status('NO_NEXT_APPROVED');
 if(p.at<c.nextAt)return status('TOO_EARLY');
 if(p.appropriateness!=='APPROPRIATE')return status('HOLD_APPROPRIATENESS');
 return status('READY_FOR_EXPLICIT_REVIEW');
}
