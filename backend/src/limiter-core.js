import {BudgetLedger} from './budget-core.js';
import {lifeBudgetRules} from './life-budget.js';
const LIMIT = Object.freeze({ perTenMinutes: 10, perDay: 50, globalDay: 300 });
const TEN_MINUTES = 600_000;
const DAY = 86_400_000;
// One SQLite-backed Durable Object handles all counters atomically. No chat content is stored here.
export class ChatRequestLimiter  {
  constructor(ctx, env) { this.ctx=ctx;
    this.env=env;
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS usage (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL)');
  }
  // Durable action claims: reserve before network I/O, never auto-replay an uncertain action.
  // Keep terminal idempotency records for 30 days. A claim stuck in "sending" for 24h
  // becomes "unknown" (never resent) and is retained until the 30-day expiry.
  async readDeviceAction(id){
    const sql=this.ctx.storage.sql;
    if(!sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='device_action_claims'").toArray().length)return null;
    const row=sql.exec('SELECT state,created FROM device_action_claims WHERE id=?',id).toArray()[0];
    return row&&Date.now()-row.created<=30*86400000 ? row.state : null;
  }
  async claimDeviceAction(id,fingerprint,legacy=null){const storage=this.ctx.storage,sql=storage.sql,now=Date.now();return storage.transactionSync(()=>{sql.exec('CREATE TABLE IF NOT EXISTS device_action_claims (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL)');sql.exec("UPDATE device_action_claims SET state='unknown' WHERE state='sending' AND created<?",now-86400000);sql.exec("DELETE FROM device_action_claims WHERE created<? AND state!='sending'",now-30*86400000);const prior=sql.exec('SELECT fingerprint,state FROM device_action_claims WHERE id=?',id).toArray()[0];if(prior&&legacy&&prior.fingerprint===legacy)return {claimed:false,conflict:false,state:"unknown"};if(prior)return {claimed:false,conflict:prior.fingerprint!==fingerprint,state:prior.state};const count=sql.exec('SELECT COUNT(*) AS n FROM device_action_claims').toArray()[0].n;if(count>=100000)throw Error('DEVICE_LEDGER_FULL');sql.exec('INSERT INTO device_action_claims VALUES (?,?,?,?)',id,fingerprint,'sending',now);return {claimed:true}})}
  async finishDeviceAction(id,state){if(!['received','succeeded','failed','unknown'].includes(state))throw Error('DEVICE_STATE');this.ctx.storage.sql.exec('UPDATE device_action_claims SET state=? WHERE id=?',state,id);return {state}}
  // Two-phase event claims close the crash window between deduplication and inbox insertion.
  // A pending claim expires after 30 seconds so a device retry can recover an interrupted delivery.
  // Only hashed identifiers and payload fingerprints are stored; no event text or measurements.
  async claimDeviceEvent(deviceId,eventId,fingerprint,eventAt){
    if(typeof deviceId!=='string'||typeof eventId!=='string'||!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(deviceId)||!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(eventId)||!/^[a-f0-9]{64}$/.test(fingerprint)||!Number.isFinite(eventAt))throw Error('DEVICE_EVENT_CLAIM');
    const storage=this.ctx.storage,sql=storage.sql,now=Date.now();
    const eventKey=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(deviceId+':'+eventId)))].map(n=>n.toString(16).padStart(2,'0')).join('');
    return storage.transactionSync(()=>{
      // Preserve the seven-day replay history written by the previous single-phase ledger.
      sql.exec('CREATE TABLE IF NOT EXISTS device_event_claims (event_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, event_at INTEGER NOT NULL, created_at INTEGER NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS device_event_claims_v2 (event_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, event_at INTEGER NOT NULL, created_at INTEGER NOT NULL, state TEXT NOT NULL, lease_until INTEGER NOT NULL)');
      sql.exec("INSERT OR IGNORE INTO device_event_claims_v2 (event_key,fingerprint,event_at,created_at,state,lease_until) SELECT event_key,fingerprint,event_at,created_at,'committed',0 FROM device_event_claims");
      sql.exec('DELETE FROM device_event_claims WHERE created_at<?',now-7*86400000);
      sql.exec('DELETE FROM device_event_claims_v2 WHERE created_at<?',now-7*86400000);
      const prior=sql.exec('SELECT fingerprint,event_at,state,lease_until FROM device_event_claims_v2 WHERE event_key=?',eventKey).toArray()[0];
      if(prior){
        if(prior.fingerprint!==fingerprint)return {claimed:false,conflict:true,at:prior.event_at};
        if(prior.state==='committed')return {claimed:false,duplicate:true,at:prior.event_at};
        if(prior.lease_until>now)return {claimed:false,pending:true,at:prior.event_at};
        sql.exec("UPDATE device_event_claims_v2 SET state='pending',lease_until=?,created_at=? WHERE event_key=?",now+30000,now,eventKey);
        return {claimed:true,retry:true,at:prior.event_at};
      }
      if(sql.exec('SELECT COUNT(*) AS n FROM device_event_claims_v2').toArray()[0].n>=100000)throw Error('DEVICE_EVENT_LEDGER_FULL');
      sql.exec("INSERT INTO device_event_claims_v2 VALUES (?,?,?,?,?,?)",eventKey,fingerprint,eventAt,now,'pending',now+30000);
      return {claimed:true,at:eventAt};
    });
  }
  async finishDeviceEvent(deviceId,eventId,fingerprint){
    if(typeof deviceId!=='string'||typeof eventId!=='string'||!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(deviceId)||!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(eventId)||!/^[a-f0-9]{64}$/.test(fingerprint))throw Error('DEVICE_EVENT_FINISH');
    const eventKey=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(deviceId+':'+eventId)))].map(n=>n.toString(16).padStart(2,'0')).join('');
    return this.ctx.storage.transactionSync(()=>{
      const sql=this.ctx.storage.sql;
      const row=sql.exec('SELECT fingerprint,state FROM device_event_claims_v2 WHERE event_key=?',eventKey).toArray()[0];
      if(!row||row.fingerprint!==fingerprint||row.state!=='pending')throw Error('DEVICE_EVENT_STATE');
      sql.exec("UPDATE device_event_claims_v2 SET state='committed',lease_until=0 WHERE event_key=?",eventKey);
      return {committed:true};
    });
  }
  budgetLedger(){return this.budget||(this.budget=new BudgetLedger(this.ctx.storage,this.env))}
  async reserveBudget(plan){return this.budgetLedger().reserve(plan)}
  async settleBudget(id,actual){return this.budgetLedger().settle(id,actual)}
  async budgetStatus(){return this.budgetLedger().status()}
  // Dedicated short-window protection against guessing the shared feature access token.
  // Only a salted IP digest is persisted; no submitted token or request content is stored.
  async checkFeatureAuth(ipHash, outcome = 'none') {
    if (!/^[0-9a-f]{64}$/.test(ipHash) || !['none','failure','success'].includes(outcome)) throw Error('AUTH_ATTEMPT_INPUT');
    const now = Date.now(), windowMs = 600_000, lockMs = 600_000, maxFailures = 8;
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec('CREATE TABLE IF NOT EXISTS feature_auth_attempts (ip_hash TEXT PRIMARY KEY, failures INTEGER NOT NULL, window_start INTEGER NOT NULL, blocked_until INTEGER NOT NULL, updated_at INTEGER NOT NULL)');
      sql.exec('DELETE FROM feature_auth_attempts WHERE updated_at <= ?', now - 86_400_000);
      const row = sql.exec('SELECT failures,window_start,blocked_until FROM feature_auth_attempts WHERE ip_hash=?', ipHash).toArray()[0];
      if (row?.blocked_until > now) return {allowed:false,retryAfter:Math.max(1,Math.ceil((row.blocked_until-now)/1000))};
      if (outcome === 'success') {
        sql.exec('DELETE FROM feature_auth_attempts WHERE ip_hash=?', ipHash);
        return {allowed:true};
      }
      if (outcome === 'none') return {allowed:true};
      const tracked = sql.exec('SELECT COUNT(*) AS n FROM feature_auth_attempts').toArray()[0].n;
      if (!row && tracked >= 50_000) sql.exec('DELETE FROM feature_auth_attempts WHERE ip_hash IN (SELECT ip_hash FROM feature_auth_attempts ORDER BY updated_at ASC LIMIT 5_000)');
      const fresh = !row || now - row.window_start >= windowMs;
      const failures = (fresh ? 0 : row.failures) + 1;
      const windowStart = fresh ? now : row.window_start;
      const blockedUntil = failures >= maxFailures ? now + lockMs : 0;
      sql.exec('INSERT INTO feature_auth_attempts (ip_hash,failures,window_start,blocked_until,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(ip_hash) DO UPDATE SET failures=excluded.failures,window_start=excluded.window_start,blocked_until=excluded.blocked_until,updated_at=excluded.updated_at',
        ipHash, failures, windowStart, blockedUntil, now);
      return blockedUntil ? {allowed:false,retryAfter:Math.ceil(lockMs/1000)} : {allowed:true};
    });
  }
  async consume(hashedIp, kind = 'chat', reserved = 0) {
    const lim=(key,fallback)=>{const n=Number(this.env?.[key]);return Number.isInteger(n)&&n>0?n:fallback}; // deployer-tunable quota
    const now = Date.now();
    const ten = Math.floor(now / TEN_MINUTES);
    const day = Math.floor(now / DAY);
    // 上下文压缩是后台整理，单独计数，不占用户聊天的十分钟额度；预算保护照旧生效。
    // 表情包识别：导入时批量跑，单独计数，不占聊天额度；识别结果在前端缓存，同一张图不重复识别。
    const rules = kind==='sticker' ? [{bucket:`stk:w:${ten}:${hashedIp}`,max:lim('STICKER_TAG_PER_TEN_MINUTES',30),expiry:(ten+1)*TEN_MINUTES},{bucket:`stk:d:${day}:${hashedIp}`,max:lim('STICKER_TAG_PER_DAY',200),expiry:(day+1)*DAY},{bucket:`stk:g:${day}`,max:lim('STICKER_TAG_GLOBAL_PER_DAY',1000),expiry:(day+1)*DAY}] : kind==='compress' ? [{bucket:`cmp:w:${ten}:${hashedIp}`,max:lim('COMPRESS_PER_TEN_MINUTES',6),expiry:(ten+1)*TEN_MINUTES},{bucket:`cmp:d:${day}:${hashedIp}`,max:lim('COMPRESS_PER_DAY',60),expiry:(day+1)*DAY},{bucket:`cmp:g:${day}`,max:lim('COMPRESS_GLOBAL_PER_DAY',300),expiry:(day+1)*DAY}] : [
      { bucket: `w:${ten}:${hashedIp}`, max: lim('CHAT_PER_TEN_MINUTES',LIMIT.perTenMinutes), expiry: (ten + 1) * TEN_MINUTES },
      { bucket: `d:${day}:${hashedIp}`, max: lim('CHAT_PER_DAY',LIMIT.perDay), expiry: (day + 1) * DAY },
      { bucket: `g:${day}`, max: lim('CHAT_GLOBAL_PER_DAY',LIMIT.globalDay), expiry: (day + 1) * DAY },
    ];
    // Automatic summarization and social interactions also spend tokens.
    // Give each category a small daily cap in addition to the common limit.
    const featureMax = kind === 'tools' ? 10 : kind === 'memory' ? 10 : kind === 'vision' ? 12 : kind === 'checkin' ? 5 : null;
    if (featureMax) rules.push({bucket:`f:${kind}:${day}:${hashedIp}`,max:featureMax,expiry:(day+1)*DAY});
    if(kind==='vision') rules.push({bucket:`vision:w:${ten}:${hashedIp}`,max:2,expiry:(ten+1)*TEN_MINUTES});

    if(kind==='vision'||kind==='checkin') rules.push({bucket:`feature:${kind}:g:${day}`,max:kind==='vision'?60:40,expiry:(day+1)*DAY});
    if(kind==='life')rules.push(...lifeBudgetRules(this.env,hashedIp,day,(day+1)*DAY,reserved));
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec('DELETE FROM usage WHERE expires_at <= ?', now);
      for (const rule of rules) {
        const current = sql.exec('SELECT count FROM usage WHERE bucket = ?', rule.bucket).toArray()[0]?.count || 0;
        if (current + (rule.amount||1) > rule.max) return { allowed: false, retryAfter: Math.max(1, Math.ceil((rule.expiry - now) / 1000)) };
      }
      for (const rule of rules) {
        sql.exec('INSERT INTO usage (bucket, count, expires_at) VALUES (?, ?, ?) ON CONFLICT(bucket) DO UPDATE SET count = count + excluded.count', rule.bucket, rule.amount||1, rule.expiry);
      }
      return { allowed: true };
    });
  }
}
// Voice quotas are independent of chat quotas, so switching speech providers
// cannot bypass the daily request/character budget.
export class VoiceRequestLimiter  {
  constructor(ctx, env) { this.ctx=ctx;this.env=env;
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS usage (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL)');
  }
  async consumeTranscription(hashedIp) {
    const lim=(key,fallback)=>{const n=Number(this.env?.[key]);return Number.isInteger(n)&&n>0?n:fallback}; // deployer-tunable quota
    const now=Date.now(),ten=Math.floor(now/TEN_MINUTES),day=Math.floor(now/DAY);
    const rules=[
      {bucket:`stt:w:${ten}:${hashedIp}`,max:lim('STT_PER_TEN_MINUTES',60),expiry:(ten+1)*TEN_MINUTES},
      {bucket:`stt:d:${day}:${hashedIp}`,max:lim('STT_PER_DAY',300),expiry:(day+1)*DAY},
      {bucket:`stt:g:${day}`,max:lim('STT_GLOBAL_PER_DAY',1200),expiry:(day+1)*DAY}
    ];
    return this.ctx.storage.transactionSync(()=>{
      const sql=this.ctx.storage.sql;sql.exec('DELETE FROM usage WHERE expires_at <= ?',now);
      for(const r of rules){const n=sql.exec('SELECT count FROM usage WHERE bucket = ?',r.bucket).toArray()[0]?.count||0;
        if(n>=r.max)return {allowed:false,retryAfter:Math.max(1,Math.ceil((r.expiry-now)/1000))};}
      for(const r of rules)sql.exec('INSERT INTO usage (bucket,count,expires_at) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET count=count+1',r.bucket,r.expiry);
      return {allowed:true};
    });
  }
  async consumeVoice(hashedIp, chars) {
    const lim=(key,fallback)=>{const n=Number(this.env?.[key]);return Number.isInteger(n)&&n>0?n:fallback}; // deployer-tunable quota
    const now=Date.now(), ten=Math.floor(now/TEN_MINUTES), day=Math.floor(now/DAY);
    const rules=[
      // 默认放宽到能撑住一次十分钟连续通话；部署者可用环境变量收紧。预算保护（budget-core）仍然独立生效。
      {bucket:`v:w:${ten}:${hashedIp}`,max:lim('VOICE_PER_TEN_MINUTES',60),amount:1,expiry:(ten+1)*TEN_MINUTES},
      {bucket:`v:d:${day}:${hashedIp}`,max:lim('VOICE_PER_DAY',300),amount:1,expiry:(day+1)*DAY},
      {bucket:`v:g:${day}`,max:lim('VOICE_GLOBAL_PER_DAY',1200),amount:1,expiry:(day+1)*DAY},
      {bucket:`v:c:${day}:${hashedIp}`,max:lim('VOICE_CHARS_PER_DAY',40000),amount:chars,expiry:(day+1)*DAY},
      {bucket:`v:cg:${day}`,max:lim('VOICE_GLOBAL_CHARS_PER_DAY',160000),amount:chars,expiry:(day+1)*DAY},
    ];
    return this.ctx.storage.transactionSync(()=>{
      const sql=this.ctx.storage.sql;
      sql.exec('DELETE FROM usage WHERE expires_at <= ?',now);
      for(const r of rules){
        const existing=sql.exec('SELECT count FROM usage WHERE bucket = ?',r.bucket).toArray()[0]?.count||0;
        if(existing+r.amount>r.max)return {allowed:false,retryAfter:Math.max(1,Math.ceil((r.expiry-now)/1000))};
      }
      for(const r of rules)sql.exec('INSERT INTO usage (bucket,count,expires_at) VALUES (?,?,?) ON CONFLICT(bucket) DO UPDATE SET count=count + ?',r.bucket,r.amount,r.expiry,r.amount);
      return {allowed:true};
    });
  }
}
