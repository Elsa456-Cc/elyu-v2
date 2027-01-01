// Deployment-local, durable failure/reservation ledger. Never receives a
// username, password, recovery code, token, or arbitrary client domain name.
// Each admitted attempt consumes a source, credential-domain and deployment
// slot together. Successful, pre-reserved proof refunds only its own attempt;
// interrupted attempts remain charged until the short rolling window expires.
const MINUTE=60000, WINDOW=10*MINUTE, GLOBAL_MAX=80;
const POLICIES=Object.freeze({
 site:{sourceMax:10,sourceWindow:WINDOW,domainMax:30},
 feature:{sourceMax:8,sourceWindow:WINDOW,domainMax:30},
 voice:{sourceMax:8,sourceWindow:WINDOW,domainMax:30},
 owner:{sourceMax:8,sourceWindow:MINUTE,domainMax:16}
});
const digest=/^[a-f0-9]{64}$/;
const id=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
const healthyTime=t=>Number.isSafeInteger(t)&&t>=0&&t<=Number.MAX_SAFE_INTEGER-WINDOW;
const rows=(sql,q,...args)=>sql.exec(q,...args).toArray();
export function createAuthAttemptLedger(storage,{clock=Date.now}={}){
 const sql=storage.sql;
 const declare=()=>{
  sql.exec("CREATE TABLE IF NOT EXISTS auth_attempts_v1 (id TEXT PRIMARY KEY, domain TEXT NOT NULL CHECK(domain IN ('site','feature','voice','owner')), source_digest TEXT NOT NULL CHECK(length(source_digest)=64), created_at INTEGER NOT NULL CHECK(created_at>=0)) STRICT");
  sql.exec('CREATE INDEX IF NOT EXISTS auth_attempt_scope_v1 ON auth_attempts_v1(domain,source_digest,created_at)');
  sql.exec('CREATE INDEX IF NOT EXISTS auth_attempt_time_v1 ON auth_attempts_v1(created_at)');
 };
 const admission=(domain,source,outcome,legacy=false)=>{
  if(!Object.hasOwn(POLICIES,domain)||typeof source!=='string'||!digest.test(source)||!['none','failure','success','reserve'].includes(outcome))throw Error('AUTH_ATTEMPT_INPUT');
  return storage.transactionSync(()=>{
   declare();
   const now=clock();if(!healthyTime(now))throw Error('AUTH_CLOCK_UNAVAILABLE');
   // A clock rollback is not permission to reset the counters. Do not write
   // backwards timestamps or silently delete future failures.
   if(rows(sql,'SELECT max(created_at) AS last FROM auth_attempts_v1')[0].last>now)throw Error('AUTH_CLOCK_UNAVAILABLE');
   sql.exec('DELETE FROM auth_attempts_v1 WHERE created_at<=?',now-WINDOW);
   const p=POLICIES[domain];
   const tracked=rows(sql,'SELECT domain,source_digest AS source,created_at AS at FROM auth_attempts_v1 ORDER BY created_at');
   if(tracked.length>GLOBAL_MAX||tracked.some(r=>!Object.hasOwn(POLICIES,r.domain)||!digest.test(r.source)||!healthyTime(r.at)||r.at>now))throw Error('AUTH_ATTEMPTS_UNAVAILABLE');
   const domainRows=tracked.filter(r=>r.domain===domain);
   const sourceTimes=domainRows.filter(r=>r.source===source&&r.at>now-p.sourceWindow).map(r=>r.at+p.sourceWindow);
   // Do not clear an existing source cooldown by installing this version.
   // Older counters had no trustworthy domain-wide/global history; on their
   // active source only, carry those failures until the original window ends.
   let legacyUntil=0;
   if(legacy&&rows(sql,"SELECT name FROM sqlite_master WHERE type='table' AND name='feature_auth_attempts'").length){
    const old=rows(sql,'SELECT failures,window_start,blocked_until FROM feature_auth_attempts WHERE ip_hash=?',source)[0];
    if(old){
     if(!Number.isSafeInteger(old.failures)||old.failures<0||old.failures>8||!healthyTime(old.window_start)||!healthyTime(old.blocked_until)||old.window_start>now)throw Error('AUTH_ATTEMPTS_UNAVAILABLE');
     legacyUntil=old.blocked_until>now?old.blocked_until:0;
     if(old.window_start+WINDOW>now)for(let i=0;i<old.failures;i++)sourceTimes.push(old.window_start+WINDOW);
    }
    sql.exec('DELETE FROM feature_auth_attempts WHERE updated_at<=? AND blocked_until<=?',now-86400000,now);
   }
   const limits=[
    [sourceTimes.sort((a,b)=>a-b),p.sourceMax],
    [domainRows.map(r=>r.at+WINDOW),p.domainMax],
    [tracked.map(r=>r.at+WINDOW),GLOBAL_MAX]
   ];
   let blockedUntil=legacyUntil;
   for(const [expiries,max] of limits)if(expiries.length>=max)blockedUntil=Math.max(blockedUntil,expiries[expiries.length-max]);
   if(blockedUntil>now)return {allowed:false,retryAfter:Math.max(1,Math.ceil((blockedUntil-now)/1000))};
   if(outcome==='success'||outcome==='none')return {allowed:true};
   const attempt=id();
   sql.exec('INSERT INTO auth_attempts_v1 VALUES (?,?,?,?)',attempt,domain,source,now);
   if(rows(sql,'SELECT changes() AS n')[0]?.n!==1||!rows(sql,'SELECT id FROM auth_attempts_v1 WHERE id=?',attempt).length)throw Error('AUTH_ATTEMPTS_UNAVAILABLE');
   // For a synchronous comparison the current invalid proof can consume the
   // last slot, but only later calls are denied. For slow proofs reserve before
   // touching the verifier; no await occurs between admission and reservation.
   return {allowed:true,...(outcome==='reserve'?{attempt}:{} )};
  });
 };
 return Object.freeze({
  check:(domain,source,outcome,legacy=false)=>admission(domain,source,outcome,legacy),
  begin(domain,source){
   const result=admission(domain,source,'reserve');
   if(!result.allowed)return result;
   let open=true;
   return {allowed:true,finish(success){
    if(!open)return;open=false;
    if(success!==true)return;
    return storage.transactionSync(()=>{
     // Only delete this unique admitted attempt, not an account's failures or
     // a newer generation. A crash deliberately leaves the reservation charged.
     sql.exec('DELETE FROM auth_attempts_v1 WHERE id=? AND domain=? AND source_digest=?',result.attempt,domain,source);
    });
   }};
  }
 });
}
