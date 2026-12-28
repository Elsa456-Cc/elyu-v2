// Co-located trusted view only. Notifications withdraw; never grant reads.
export function createRestoreResponseFence({readLocalAuthority,retainTrustedHead,replaceView,purgeCache,showStatus,clock=Date.now,setTimer=setTimeout,clearTimer=clearTimeout,maxAgeMs=5000}={}){
 const unavailable=()=>{throw Error('RESTORE_VIEW_UNAVAILABLE')};
 if([readLocalAuthority,retainTrustedHead,replaceView,purgeCache,showStatus,clock,setTimer,clearTimer].some(f=>typeof f!=='function')||!Number.isSafeInteger(maxAgeMs)||maxAgeMs<1||maxAgeMs>60000)unavailable();
 let observed=null,generation=0,timer=null,lastClock=-1,lastVerified=-1,requireNewer=-1;
 const permits=new WeakMap(),highWater=new Map();
 const safe=s=>s&&typeof s.scope==='string'&&s.scope.length>0&&s.scope.length<=256&&typeof s.session==='string'&&s.session.length>0&&Number.isSafeInteger(s.revision)&&s.revision>=0&&/^[a-f0-9]{64}$/.test(s.root)&&Number.isSafeInteger(s.verifiedAt)&&s.verifiedAt>=0;
 const same=(a,b)=>a.scope===b.scope&&a.session===b.session&&a.revision===b.revision&&a.root===b.root&&a.verifiedAt===b.verifiedAt;
 function when(){try{const n=clock();if(!Number.isSafeInteger(n)||n<0||n<lastClock)return null;lastClock=n;return n}catch{return null}}
 function load(){try{return readLocalAuthority()}catch{return null}}
 function hide(reason,lost=false){
  if(lost)requireNewer=Math.max(requireNewer,lastVerified);
  observed=null;generation++;
  if(timer!==null){clearTimer(timer);timer=null}
  try{replaceView([])}finally{try{purgeCache()}finally{showStatus(Object.freeze({state:'blank',reason}))}}
 }
 const freshAt=(x,n)=>n!==null&&safe(x)&&x.verifiedAt<=n&&n-x.verifiedAt<maxAgeMs;
 function retained(s){try{return retainTrustedHead(Object.freeze({scope:s.scope,revision:s.revision,root:s.root}))===true}catch{return false}}
 function fresh(){
  const now=load(),n=when();
  if(!freshAt(now,n)||!observed||!same(now,observed)){hide(!now?'authority-unavailable':'revalidation-required',true);return null}
  if(!retained(now)){hide('checkpoint-unavailable-or-rollback',true);return null}
  return now;
 }
 function arm(){
  const n=when(),v=observed;if(!freshAt(v,n)){hide('authority-expired',true);return}
  timer=setTimer(()=>{timer=null;if(observed!==v)return;const at=when();if(!freshAt(v,at))hide('authority-expired',true);else arm()},maxAgeMs-(n-v.verifiedAt));
 }
 function invalidate(){
  const current=load(),at=when();
  hide('revalidation-required');
  if(!freshAt(current,at)||current.verifiedAt<=requireNewer){hide(!current?'authority-unavailable':'fresh-proof-required',true);return false}
  const old=highWater.get(current.scope);
  if(old&&(current.revision<old.revision||(current.revision===old.revision&&current.root!==old.root))){showStatus({state:'blank',reason:'authority-rollback'});return false}
  const trusted=Object.freeze({scope:current.scope,revision:current.revision,root:current.root});
  if(!retained(trusted)){showStatus({state:'blank',reason:'checkpoint-unavailable-or-rollback'});return false}
  highWater.set(current.scope,trusted);
  observed=Object.freeze({...current});lastVerified=Math.max(lastVerified,current.verifiedAt);arm();return observed!==null;
 }
 function disconnect(){hide('offline',true)}
 function begin(){const now=fresh();if(!now)return null;const ticket=Object.freeze({});permits.set(ticket,{generation,now});return ticket}
 function deliver(ticket,rows){
  const issued=permits.get(ticket);permits.delete(ticket);const now=fresh();
  if(!issued||!now||issued.generation!==generation||!same(issued.now,now)||!Array.isArray(rows))return false;
  for(const row of rows)if(!row||typeof row.id!=='string'||typeof row.body!=='string'||now.readable?.(row.id)!==true)return false;
  replaceView(rows.map(({id,body})=>({id,body})));showStatus(Object.freeze({state:'visible'}));return true;
 }
 return Object.freeze({invalidate,disconnect,begin,deliver});
}
