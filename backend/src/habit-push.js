import {isAllowedOrigin,checkFeatureAccessProtected} from './origin-policy.js';
import {validateSubscription} from './checkin-logic.js';
import {allowedMessage,SUBSCRIPTION_ERRORS} from './shared/public-errors.js';
const PUBLIC_INPUT_ERRORS=['最多100个提醒任务','时区无效','提醒任务格式无效','提醒设备数量已满',...SUBSCRIPTION_ERRORS];
import {sendPush,PROVEN_PUSH_NOT_SENT} from './webpush.js';
const CLAIM_KEEP=3*86400000;
const hash=async s=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),n=>n.toString(16).padStart(2,'0')).join('');
export function validateSchedule(b){
 if(!b||!Array.isArray(b.tasks)||b.tasks.length>100)throw Error('最多100个提醒任务');
 const zone=b.timeZone;if(typeof zone!=='string'||zone.length>80)throw Error('时区无效');try{new Intl.DateTimeFormat('en',{timeZone:zone}).format()}catch{throw Error('时区无效')}
 const ids=new Set();const tasks=b.tasks.map(t=>{if(!t||typeof t.id!=='string'||t.id.length>80||ids.has(t.id)||typeof t.name!=='string'||!t.name.trim()||t.name.length>80||!/^([01]\d|2[0-3]):[0-5]\d$/.test(t.time)||!Array.isArray(t.weekdays)||!t.weekdays.length||t.weekdays.some(d=>!Number.isInteger(d)||d<0||d>6)||!/^\d{4}-\d{2}-\d{2}$/.test(t.createdDate))throw Error('提醒任务格式无效');ids.add(t.id);return {id:t.id,name:t.name,time:t.time,weekdays:[...new Set(t.weekdays)],createdDate:t.createdDate,doneDate:typeof t.doneDate==='string'?t.doneDate:''}});
 return {timeZone:zone,tasks,subscription:validateSubscription(b.subscription)};
}
export class HabitPushCore{
 constructor(sql,env,clock=()=>Date.now(),push=sendPush){Object.assign(this,{sql,env,clock,push});sql.exec('CREATE TABLE IF NOT EXISTS habit_push (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, config TEXT NOT NULL, sent TEXT NOT NULL, updated INTEGER NOT NULL)');sql.exec('CREATE TABLE IF NOT EXISTS habit_push_revisions (id TEXT PRIMARY KEY, revision TEXT NOT NULL)');sql.exec('DELETE FROM habit_push_revisions WHERE NOT EXISTS (SELECT 1 FROM habit_push h WHERE h.id=habit_push_revisions.id)');sql.exec("INSERT OR IGNORE INTO habit_push_revisions SELECT id,'' FROM habit_push");sql.exec("CREATE TABLE IF NOT EXISTS habit_push_outcomes (device_id TEXT NOT NULL, claim_key TEXT NOT NULL, claimed_at INTEGER NOT NULL, outcome TEXT NOT NULL, PRIMARY KEY(device_id,claim_key))");this.cleanOutcomes(this.clock())}
 // The original sent JSON is a durable attempt claim, never a delivery receipt.
 // Keep it unchanged for downgrade/restart dedup. Old claims (or a crash before
 // writing metadata) remain unknown; only the push adapter can report acceptance.
 cleanOutcomes(now){this.sql.exec("DELETE FROM habit_push_outcomes WHERE claimed_at<? OR (outcome!='EXPIRED_REGISTRATION_REMOVED' AND NOT EXISTS (SELECT 1 FROM habit_push h WHERE h.id=habit_push_outcomes.device_id))",now-CLAIM_KEEP);
  // Churned expired registrations have no active-device cap. Keep bounded
  // recent receipts (at most the existing 1000-registration capacity).
  this.sql.exec("DELETE FROM habit_push_outcomes WHERE (device_id,claim_key) IN (SELECT device_id,claim_key FROM habit_push_outcomes WHERE outcome='EXPIRED_REGISTRATION_REMOVED' ORDER BY claimed_at DESC,device_id,claim_key LIMIT -1 OFFSET 1000)")
 }
 claimOutcome(id,key){
  const row=this.row(id),claim=row?JSON.parse(row.sent)[key]:undefined;
  const receipt=this.sql.exec('SELECT claimed_at,outcome FROM habit_push_outcomes WHERE device_id=? AND claim_key=?',id,key).toArray()[0];
  if(Number.isFinite(claim))return {claimedAt:claim,outcome:receipt?.claimed_at===claim?receipt.outcome:'OUTCOME_UNKNOWN'};
  // A removed registration can retain its short-lived historical expiry receipt.
  if(!row&&receipt?.outcome==='EXPIRED_REGISTRATION_REMOVED')return {claimedAt:receipt.claimed_at,outcome:'SUBSCRIPTION_EXPIRED'};
  return null; // unclaimed/missing; not an assertion of delivery
 }
 recordOutcome(id,key,at,outcome){this.sql.exec('UPDATE habit_push_outcomes SET outcome=? WHERE device_id=? AND claim_key=? AND claimed_at=?',outcome,id,key,at)}
 async authorized(auth){if(typeof auth!=='string'||auth.length>160)return null;const [id,token]=auth.split('.');if(!/^[0-9a-f-]{36}$/.test(id||'')||!/^[A-Za-z0-9_-]{43}$/.test(token||''))return null;const r=this.sql.exec('SELECT * FROM habit_push WHERE id=?',id).toArray()[0];return r&&r.token_hash===await hash(token)?r:null}
 async register(body){const config=validateSchedule(body);if(this.sql.exec('SELECT COUNT(*) AS n FROM habit_push').toArray()[0].n>=1000)throw Error('提醒设备数量已满');const id=crypto.randomUUID(),token=btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');this.sql.exec('INSERT INTO habit_push VALUES(?,?,?,?,?)',id,await hash(token),JSON.stringify(config),'{}',this.clock());this.sql.exec('INSERT INTO habit_push_revisions VALUES(?,?)',id,crypto.randomUUID());return {id,token}}
 async update(auth,body){const r=await this.authorized(auth);if(!r)throw Error('UNAUTHORIZED');const config=JSON.stringify(validateSchedule(body)),live=this.row(r.id);if(!live)throw Error('UNAUTHORIZED');this.sql.exec('UPDATE habit_push SET config=?,updated=? WHERE id=?',config,this.clock(),r.id);if(live.config!==config)this.sql.exec('UPDATE habit_push_revisions SET revision=? WHERE id=?',crypto.randomUUID(),r.id);return {ok:true}}
 async disable(auth){const r=await this.authorized(auth);if(!r)throw Error('UNAUTHORIZED');this.sql.exec('DELETE FROM habit_push_outcomes WHERE device_id=?',r.id);this.sql.exec('DELETE FROM habit_push WHERE id=?',r.id);this.sql.exec('DELETE FROM habit_push_revisions WHERE id=?',r.id);return {ok:true}}
 row(id){return this.sql.exec('SELECT h.*,r.revision FROM habit_push h JOIN habit_push_revisions r USING (id) WHERE h.id=?',id).toArray()[0]}
 async scheduled({signal}={}){signal?.throwIfAborted();if(this.env.HABIT_PUSH_ENABLED!=='true'||!this.env.VAPID_PRIVATE_KEY)return {skipped:true};const now=this.clock();this.sql.exec('DELETE FROM habit_push WHERE updated<?',now-30*86400000);this.sql.exec('DELETE FROM habit_push_revisions WHERE NOT EXISTS (SELECT 1 FROM habit_push WHERE id=habit_push_revisions.id)');this.cleanOutcomes(now);let pushed=0,errors=0,attempts=0;for(const r of this.sql.exec('SELECT h.*,r.revision FROM habit_push h JOIN habit_push_revisions r USING (id) ORDER BY h.updated DESC LIMIT 1000').toArray()){
 signal?.throwIfAborted();
 const config=JSON.parse(r.config),sent=JSON.parse(r.sent);const parts=new Intl.DateTimeFormat('en-CA',{timeZone:config.timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(now));const v=Object.fromEntries(parts.map(p=>[p.type,p.value])),date=`${v.year}-${v.month}-${v.day}`,minute=Number(v.hour)*60+Number(v.minute),weekday=new Date(date+'T12:00:00Z').getUTCDay();let daily=Object.entries(sent).filter(([k])=>k.startsWith(date+'|')).length;
 for(const t of config.tasks){signal?.throwIfAborted();if(attempts>=20||daily>=5)break;const key=date+'|'+t.id,scheduled=Number(t.time.slice(0,2))*60+Number(t.time.slice(3));if(t.doneDate===date||date<t.createdDate||!t.weekdays.includes(weekday)||minute<scheduled||minute-scheduled>15||sent[key])continue;
 // Claim before awaiting push: concurrent cron events cannot send this item twice.
 const live=this.row(r.id);if(!live||live.revision!==r.revision||live.config!==r.config)break;const claimed=JSON.parse(live.sent);if(claimed[key])continue;if(Object.keys(claimed).filter(k=>k.startsWith(date+'|')).length>=5)break;claimed[key]=now;const compact=Object.fromEntries(Object.entries(claimed).filter(([,at])=>Number.isFinite(at)&&at>=now-CLAIM_KEEP));this.sql.exec('UPDATE habit_push SET sent=? WHERE id=?',JSON.stringify(compact),r.id);sent[key]=now;daily++;attempts++;
 // Persist conservative unknown before calling the adapter. If the process dies
 // between the two writes, the legacy claim still blocks re-dispatch.
 this.sql.exec('INSERT OR REPLACE INTO habit_push_outcomes VALUES(?,?,?,?)',r.id,key,now,'OUTCOME_UNKNOWN');
 let result;try{result=await this.push(config.subscription,{title:'打卡提醒',body:t.name,url:'/?habits=1',kind:'habit',tag:'habit-'+key},this.env,undefined,{signal})}catch{}
 // Acceptance is the provider's HTTP response, not proof of handset delivery.
 const accepted=result?.ok===true&&Number.isInteger(result.status)&&result.status>=200&&result.status<300;
 const expired=[404,410].includes(result?.status);
 const outcome=accepted?'PROVIDER_ACCEPTED':expired?'SUBSCRIPTION_EXPIRED':result?.[PROVEN_PUSH_NOT_SENT]===true?'PROVEN_NOT_SENT':'OUTCOME_UNKNOWN';
 this.recordOutcome(r.id,key,now,outcome); // UPDATE only: a late receipt cannot recreate deleted metadata.
 if(accepted)pushed++;else{errors++;if(expired){
  const before=this.row(r.id);
  this.sql.exec('DELETE FROM habit_push WHERE id=? AND config=? AND EXISTS (SELECT 1 FROM habit_push_revisions WHERE id=? AND revision=?)',r.id,r.config,r.id,r.revision);
  if(before?.config===r.config&&before.revision===r.revision&&!this.row(r.id))this.recordOutcome(r.id,key,now,'EXPIRED_REGISTRATION_REMOVED');
  this.sql.exec('DELETE FROM habit_push_revisions WHERE id=? AND NOT EXISTS (SELECT 1 FROM habit_push WHERE id=?)',r.id,r.id);
  this.cleanOutcomes(this.clock());break
 }}
 // All outcomes, even proven not sent, keep the original claim. No retry policy change.
 }
 }return {pushed,errors}}
}
export async function handleHabitPush(request,env){const url=new URL(request.url),name=url.pathname.split('/')[3],out=(status,data)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});if(request.method!=='POST')return out(405,{error:'请使用POST'});if(!isAllowedOrigin(request,env))return out(403,{error:'不允许跨站请求'});if(env.HABIT_PUSH_ENABLED!=='true'||!env.CHECKIN_COORDINATOR||!env.VAPID_PUBLIC_KEY||!env.VAPID_PRIVATE_KEY||!env.VAPID_SUBJECT)return out(503,{error:'后台打卡提醒未配置，请使用应用内提醒'});if(!['register','update','disable'].includes(name))return out(404,{error:'接口不存在'});if(name==='register'){const access=await checkFeatureAccessProtected(request,env);if(access.limiterUnavailable)return out(503,{error:'访问保护暂不可用'});if(access.rateLimited)return new Response(JSON.stringify({error:'访问口令尝试次数过多，请稍后再试。'}),{status:429,headers:{'Content-Type':'application/json','Cache-Control':'no-store','Retry-After':String(access.retryAfter)}});if(!access.authorized)return out(401,{error:'访问口令无效，请在设置顶部重新填写'})}
 try{let body={};if(name!=='disable'){if(!request.headers.get('Content-Type')?.startsWith('application/json'))return out(415,{error:'只接受JSON'});const reader=request.body?.getReader();let text='',size=0;const decoder=new TextDecoder();try{while(reader){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>32000)return out(413,{error:'提醒数据过大'});text+=decoder.decode(value,{stream:true})}}finally{await reader?.cancel()}body=JSON.parse(text)}const obj=env.CHECKIN_COORDINATOR.getByName('checkin-global');return out(200,await obj.habitPush(name,request.headers.get('X-Habit-Auth'),body))}catch(e){return out(e?.message==='UNAUTHORIZED'?401:400,{error:e?.message==='UNAUTHORIZED'?'提醒凭据失效，请重新开启':allowedMessage(e,PUBLIC_INPUT_ERRORS,'请求未完成，请检查输入或服务状态')})}}
