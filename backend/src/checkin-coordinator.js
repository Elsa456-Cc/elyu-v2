import {budgetFetch} from './budget-fetch.js';
import {checkinSettings,validateContext,validateSubscription,eligible,makePrompt,checkinContext,checkinReady} from './checkin-logic.js';
import {sendPush,PROVEN_PUSH_NOT_SENT} from './webpush.js';
import {extractModelReply} from './chat-logic.js';

const DAY=86400_000;
const MAX_INSTALLATIONS=1000;
const table='checkin_installations';
const SCHEMA=`CREATE TABLE IF NOT EXISTS ${table} (
 id TEXT PRIMARY KEY,
 token_hash TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 0,
 interval_minutes INTEGER NOT NULL DEFAULT 30,
 quiet_start TEXT NOT NULL DEFAULT '22:00', quiet_end TEXT NOT NULL DEFAULT '08:00',
 time_zone TEXT NOT NULL DEFAULT 'Asia/Shanghai', daily_max INTEGER NOT NULL DEFAULT 2,
 daily_date TEXT NOT NULL DEFAULT '', daily_count INTEGER NOT NULL DEFAULT 0,
 last_user_at INTEGER NOT NULL DEFAULT 0, last_notified_at INTEGER,
 processing_user_at INTEGER, processing_since INTEGER,
 subscription_json TEXT, persona_json TEXT, memory_json TEXT,
 pending_id TEXT, pending_text TEXT, pending_user_at INTEGER, push_sent_at INTEGER,
 test_sent_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
)`;
async function digest(s){const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s));return [...new Uint8Array(bytes)].map(n=>n.toString(16).padStart(2,'0')).join('')}
function publicRecord(row){return {enabled:!!row.enabled,intervalMinutes:row.interval_minutes,quietStart:row.quiet_start,quietEnd:row.quiet_end,timeZone:row.time_zone,dailyMax:row.daily_max,lastUserAt:row.last_user_at,dailyCount:row.daily_count}}
async function modelReply(row,delay,env,fetchFn=fetch,{signal}={}){
 signal?.throwIfAborted();const deadline=AbortSignal.timeout(20000);
 const req=makePrompt(row,delay);req.model=env.OPENAI_MODEL||'gpt-4.1-mini';
 const res=await budgetFetch(env,'general','model','https://api.openai.com/v1/responses',{method:'POST',headers:{'Authorization':`Bearer ${env.OPENAI_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify(req),signal:signal?AbortSignal.any([signal,deadline]):deadline},fetchFn);
 if(!res.ok)throw Error('生成主动消息失败: '+res.status);
 const out=await res.json();if(out.status==='incomplete')throw Error('模型输出未完成');
 const text=extractModelReply(out)?.trim().slice(0,280);
 if(!text)throw Error('模型回复为空');return text;
}
// 重启时只往回看一天：重启前一天内聊过的会话照常查岗（数据在 SQLite 里，没丢），停机很久后不补发一堆迟到的。
export const RESTART_LOOKBACK_MS=24*60*60_000;
// 已经写好的查岗推送失败会每分钟重试；超过这个时间就不再推（太迟了），消息仍留在收件箱，打开页面能看到。
export const PENDING_PUSH_TTL_MS=6*60*60_000;
const PUSH_GAVE_UP=0;
export class CheckinCoordinatorCore {
 constructor(sql,env,clock=()=>Date.now(),model=modelReply,push=sendPush,capability=()=>checkinReady(env)){this.sql=sql;this.env=env;this.capability=capability;this.resumeFloor=clock()-RESTART_LOOKBACK_MS;this.recovering=false;this.clock=clock;this.model=model;this.push=push;this.sql.exec(SCHEMA);for(const column of ['settings_revision INTEGER NOT NULL DEFAULT 0','processing_token TEXT','generation_key TEXT','context_consent_json TEXT','pending_created_at INTEGER']){try{this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`)}catch(e){if(!/duplicate column/i.test(e.message))throw e}}this.sql.exec(`UPDATE ${table} SET persona_json=?,memory_json=?,context_consent_json=?,settings_revision=settings_revision+1,processing_token=NULL,processing_since=NULL,processing_user_at=NULL,pending_id=NULL,pending_text=NULL,pending_user_at=NULL,push_sent_at=NULL WHERE context_consent_json IS NULL`,JSON.stringify({name:'角色'}),JSON.stringify({summary:''}),JSON.stringify({persona:false,memory:false}));this.sql.exec(`CREATE INDEX IF NOT EXISTS ix_checkin_due ON ${table}(enabled,last_user_at)`)}
 one(id){return this.sql.exec(`SELECT * FROM ${table} WHERE id=?`,id).toArray()[0]||null}
 async authorized(auth){
  if(typeof auth!=='string'||auth.length>180)return null;
  const ix=auth.indexOf('.');if(ix<1)return null;
  const id=auth.slice(0,ix),token=auth.slice(ix+1);
  if(!/^[0-9a-f-]{36}$/.test(id)||!/^[A-Za-z0-9_-]{43}$/.test(token))return null;
  const row=this.one(id);return row&&row.token_hash===await digest(token)?row:null;
 }
 async register(){
  if(!this.env.VAPID_PUBLIC_KEY||!this.env.VAPID_PRIVATE_KEY||!this.env.VAPID_SUBJECT)throw Error('推送未配置VAPID密钥');
  const count=this.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).toArray()[0].n;
  if(count>=MAX_INSTALLATIONS)throw Error('此测试部署的设备登记数量已满');
  const id=crypto.randomUUID();const token=BufferlessToken();const tokenHash=await digest(token);
  this.sql.exec(`INSERT INTO ${table}(id,token_hash,created_at) VALUES(?,?,?)`,id,tokenHash,this.clock());
  return {id,token};
 }
 async enable(auth,body){
  const row=await this.authorized(auth);if(!row)throw Error('UNAUTHORIZED');
  const settings=checkinSettings(body.settings);
  const context=checkinContext(body);
  const subscription=validateSubscription(body.subscription);
  const now=this.clock();
  // Enable starts a fresh idle window. It never retroactively sends notifications.
  this.sql.exec(`UPDATE ${table} SET settings_revision=settings_revision+1,generation_key=NULL,processing_token=NULL,enabled=1,interval_minutes=?,quiet_start=?,quiet_end=?,time_zone=?,daily_max=?,subscription_json=?,persona_json=?,memory_json=?,context_consent_json=?,last_user_at=?,last_notified_at=NULL,processing_user_at=NULL,processing_since=NULL,pending_id=NULL,pending_text=NULL,pending_user_at=NULL,push_sent_at=NULL WHERE id=?`,
   settings.intervalMinutes,settings.quietStart,settings.quietEnd,settings.timeZone,settings.dailyMax,JSON.stringify(subscription),JSON.stringify(context.persona),JSON.stringify(context.memory),JSON.stringify(context.consent),now,row.id);
  return {ok:true,...publicRecord(this.one(row.id))};
 }
 async update(auth,body){
  const row=await this.authorized(auth);if(!row||!row.enabled)throw Error('UNAUTHORIZED');
  const settings=checkinSettings(body.settings),context=checkinContext(body);
  this.sql.exec(`UPDATE ${table} SET settings_revision=settings_revision+1,processing_token=NULL,processing_user_at=NULL,processing_since=NULL,pending_id=NULL,pending_text=NULL,pending_user_at=NULL,push_sent_at=NULL,interval_minutes=?,quiet_start=?,quiet_end=?,time_zone=?,daily_max=?,persona_json=?,memory_json=?,context_consent_json=? WHERE id=?`,
   settings.intervalMinutes,settings.quietStart,settings.quietEnd,settings.timeZone,settings.dailyMax,JSON.stringify(context.persona),JSON.stringify(context.memory),JSON.stringify(context.consent),row.id);
  return {ok:true,...publicRecord(this.one(row.id))};
 }
 async activity(auth){
  const row=await this.authorized(auth);if(!row||!row.enabled)throw Error('UNAUTHORIZED');
  const now=this.clock();
  // An incoming USER message resets the counter and invalidates any in-flight claim.
  this.sql.exec(`UPDATE ${table} SET generation_key=NULL,processing_token=NULL,last_user_at=?,last_notified_at=NULL,processing_since=NULL,processing_user_at=NULL,pending_id=NULL,pending_text=NULL,pending_user_at=NULL,push_sent_at=NULL WHERE id=?`,now,row.id);
  return {ok:true,lastUserAt:now};
 }
 async status(auth){const row=await this.authorized(auth);if(!row)throw Error('UNAUTHORIZED');return {...publicRecord(row),contextConsent:JSON.parse(row.context_consent_json||'{}'),executionMode:this.env.CHECKIN_MODE==='local'?'local':'disabled',autonomyReady:await this.capability()}}
 async inbox(auth){
  const row=await this.authorized(auth);if(!row)throw Error('UNAUTHORIZED');
  return {messages:row.pending_id&&row.pending_text?[{id:row.pending_id,text:row.pending_text,at:row.last_notified_at}]:[]};
 }
 async ack(auth,id){
  const row=await this.authorized(auth);if(!row)throw Error('UNAUTHORIZED');
  if(typeof id!=='string'||id.length>70)throw Error('无效消息ID');
  this.sql.exec(`UPDATE ${table} SET pending_id=NULL,pending_text=NULL,pending_user_at=NULL WHERE id=? AND pending_id=?`,row.id,id);
  return {ok:true};
 }
 async disable(auth){const row=await this.authorized(auth);if(!row)throw Error('UNAUTHORIZED');this.sql.exec(`DELETE FROM ${table} WHERE id=?`,row.id);return {ok:true}}
 async test(auth){
  const row=await this.authorized(auth);if(!row||!row.enabled)throw Error('UNAUTHORIZED');
  const now=this.clock();if(now-row.test_sent_at<3600_000)throw Error('测试推送每小时最多一次');
  this.sql.exec(`UPDATE ${table} SET test_sent_at=? WHERE id=?`,now,row.id);
  const answer=await this.push(JSON.parse(row.subscription_json),{title:'Acrylic MiniPhone',body:'查岗模式测试通知',url:'/?chat=1',tag:'checkin-test'},this.env);
  if(!answer.ok)throw Error(`推送服务返回 ${answer.status}`);
  return {ok:true};
 }
 // Claim before sending. The 0 sentinel means 'do not replay' if the process
 // disappears or delivery is uncertain. Only a confirmed pre-send failure reopens
 // the push only; it never removes the paid generation fence or inbox item.
 async pushPending(row,signal){
   signal?.throwIfAborted();
   this.sql.exec(`UPDATE ${table} SET push_sent_at=? WHERE id=? AND pending_id=? AND push_sent_at IS NULL AND enabled=1`,PUSH_GAVE_UP,row.id,row.pending_id);
   if(!this.sql.exec('SELECT changes() AS changed').toArray()[0]?.changed)return null;
   const r=await this.push(JSON.parse(row.subscription_json),{title:JSON.parse(row.persona_json)?.name||'你的角色',body:row.pending_text,url:'/?chat=1',id:row.pending_id,tag:`checkin-${row.pending_id}`},this.env,undefined,{signal});
   if(r.ok)this.sql.exec(`UPDATE ${table} SET push_sent_at=? WHERE id=? AND pending_id=? AND enabled=1`,this.clock(),row.id,row.pending_id);
   else if([404,410].includes(r.status))this.sql.exec(`DELETE FROM ${table} WHERE id=? AND pending_id=? AND settings_revision=?`,row.id,row.pending_id,row.settings_revision);
   else if(r[PROVEN_PUSH_NOT_SENT]===true)this.sql.exec(`UPDATE ${table} SET push_sent_at=NULL WHERE id=? AND pending_id=? AND enabled=1`,row.id,row.pending_id);
   return r;
 }
 async scheduled({signal}={}){
  signal?.throwIfAborted();
  // Periodically purge abandoned installations and their stored persona/memory.
  // No user message for 60 days => no continuing subscription retention.
  const now=this.clock();
  this.sql.exec(`DELETE FROM ${table} WHERE last_user_at>0 AND last_user_at<?`,now-60*DAY);
  if(!this.env.OPENAI_API_KEY||!this.env.CHAT_LIMITER||!this.env.RATE_SALT||!this.env.VAPID_PRIVATE_KEY){this.recovering=true;return {skipped:'missing-secrets'}};
  if(!await this.capability()){this.recovering=true;return {skipped:'local-unavailable'}};if(this.recovering){this.resumeFloor=this.clock()+1;this.recovering=false;}
  // Do not let already-notified idle installations starve newer subscribers.
  const rows=this.sql.exec(`SELECT * FROM ${table} WHERE enabled=1 AND subscription_json IS NOT NULL AND last_user_at>0 AND last_user_at<=? AND (last_notified_at IS NULL OR last_notified_at<>last_user_at OR (pending_id IS NOT NULL AND push_sent_at IS NULL)) ORDER BY last_user_at ASC LIMIT 1000`,now-5*60_000).toArray();
  let pushed=0,generated=0,errors=0;
  for(const candidate of rows){
   signal?.throwIfAborted();
   if(pushed>=8||generated>=8)break;
   try{
    let row=this.one(candidate.id);if(!row||!row.enabled||row.last_user_at<this.resumeFloor)continue;
    // Previously generated text can be retried without an extra model charge.
    if(row.pending_id && row.pending_text && row.push_sent_at===null && row.pending_user_at===row.last_user_at){
      // 推送一直失败：超过有效期就放弃推送（标记为不再重试），消息留在收件箱。旧数据没有写入时间，从这次开始计时。
      // Prior rows may have taken time to process; use the current reading
      // for the existing retry/TTL/quiet policy rather than the tick's start.
      const pendingAt=this.clock();
      if(row.pending_created_at==null){this.sql.exec(`UPDATE ${table} SET pending_created_at=? WHERE id=? AND pending_id=?`,pendingAt,row.id,row.pending_id);row.pending_created_at=pendingAt}
      // A backwards wall reading cannot make a pending result older than
      // its creation. Wait without changing the existing retry or TTL policy.
      if(pendingAt<row.pending_created_at)continue;
      if(pendingAt-row.pending_created_at>PENDING_PUSH_TTL_MS){this.sql.exec(`UPDATE ${table} SET push_sent_at=? WHERE id=? AND pending_id=? AND push_sent_at IS NULL`,PUSH_GAVE_UP,row.id,row.pending_id);continue}
      const eligibility=eligible({...row,last_notified_at:null},pendingAt);
      if(!eligibility.ok && eligibility.reason==='quiet')continue;
      const response=await this.pushPending(row,signal);
      if(response?.ok)pushed++;else if(response&&![404,410].includes(response.status))errors++;
      continue;
    }
    const due=eligible(row,now);if(!due.ok)continue;
    if(row.generation_key)continue;
    if(row.processing_since && now-row.processing_since<90_000)continue;
    const claim=crypto.randomUUID();
    // Atomic claim before await; prevents simultaneous cron executions from double billing.
    this.sql.exec(`UPDATE ${table} SET processing_token=?,processing_user_at=last_user_at,processing_since=? WHERE id=? AND enabled=1 AND last_user_at=? AND (processing_since IS NULL OR processing_since<?) AND (last_notified_at IS NULL OR last_notified_at<>last_user_at)`,claim,now,row.id,row.last_user_at,now-90_000);
    row=this.one(row.id);if(row.processing_token!==claim||row.processing_user_at!==row.last_user_at||row.processing_since!==now)continue;
    const hash=await digest(`checkin:${row.id}:${this.env.RATE_SALT}`);
    const limiter=await this.env.CHAT_LIMITER.getByName('chat-global').consume(hash,'checkin');
    if(!limiter.allowed){this.sql.exec(`UPDATE ${table} SET processing_since=NULL,processing_user_at=NULL WHERE id=? AND processing_since=?`,row.id,now);continue}
    signal?.throwIfAborted();
    const before=this.one(row.id);
    if(!before||before.processing_token!==claim||before.settings_revision!==row.settings_revision)continue;
    const releaseTimeClaim=()=>this.sql.exec(`UPDATE ${table} SET processing_token=NULL,processing_since=NULL,processing_user_at=NULL WHERE id=? AND processing_token=?`,row.id,claim);
    const dispatchedAt=this.clock(),dispatchDue=eligible(before,dispatchedAt);
    // Before starting the model, a changed day or backwards wall reading
    // retires only this pre-dispatch claim. No generation fence is written.
    if(dispatchedAt<now||(dispatchDue.ok&&dispatchDue.date!==due.date)){releaseTimeClaim();continue;}
    if(!dispatchDue.ok)continue;
    this.sql.exec(`UPDATE ${table} SET generation_key=? WHERE id=? AND processing_token=?`,claim,row.id,claim);
    generated++;const txt=await this.model(row,dispatchDue.delayMinutes,this.env,undefined,{signal});
    // A user reply or disabling checkin during the model call wins over the pending push.
    const fresh=this.one(row.id);
    if(!fresh||fresh.processing_token!==claim||fresh.settings_revision!==row.settings_revision||fresh.last_user_at!==row.last_user_at)continue;
    // A provider can complete after scheduler timeout/stop despite its signal.
    // Retire only the transient claim; the generation key still fences the
    // possibly paid call. Aborted output is neither inbox nor push content.
    if(signal?.aborted){releaseTimeClaim();continue;}
    const finishedAt=this.clock(),finishedDue=eligible(fresh,finishedAt);
    // A completed/possibly paid model call is not reusable on a later local
    // day. Keep its generation fence: only new user activity may start again.
    if(finishedAt<dispatchedAt||(finishedDue.ok&&finishedDue.date!==dispatchDue.date)){releaseTimeClaim();continue;}
    if(!finishedDue.ok)continue;
    const id=crypto.randomUUID();
    this.sql.exec(`UPDATE ${table} SET last_notified_at=?,daily_date=?,daily_count=?,pending_id=?,pending_text=?,pending_user_at=?,pending_created_at=?,push_sent_at=NULL,processing_since=NULL,processing_user_at=NULL WHERE id=? AND last_user_at=? AND enabled=1`,row.last_user_at,finishedDue.date,fresh.daily_date===finishedDue.date?fresh.daily_count+1:1,id,txt,row.last_user_at,finishedAt,row.id,row.last_user_at);
    const latest=this.one(row.id);if(!latest||latest.pending_id!==id)continue;
    const response=await this.pushPending(latest,signal);
    if(response?.ok)pushed++;else if(response&&![404,410].includes(response.status))errors++;
   }catch(error){errors++;this.sql.exec(`UPDATE ${table} SET processing_since=NULL,processing_user_at=NULL WHERE id=? AND processing_since=?`,candidate.id,now);}
  }
  return {inspected:rows.length,generated,pushed,errors};
 }
}
function BufferlessToken(){const b=crypto.getRandomValues(new Uint8Array(32));return btoa(String.fromCharCode(...b)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')}
