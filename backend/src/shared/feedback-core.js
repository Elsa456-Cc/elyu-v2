/* 问题反馈报告的文字版：服务器整理好的报告、连不上服务器时页面自己拼的报告，都用这一份格式，
   这样发给项目反馈渠道的内容长得一样。只用传进来的字段，不读别的。 */
export function feedbackId(now=Date.now()){const r=globalThis.crypto?.randomUUID?.().replaceAll('-','').slice(0,6)||Math.random().toString(36).slice(2,8);return 'FB-'+new Date(now).toISOString().slice(0,10).replaceAll('-','')+'-'+r.toUpperCase()}
export class FeedbackInputError extends Error{constructor(m){super(m);this.name='FeedbackInputError'}}
export const FEEDBACK_MESSAGE_MAX=2000;
const CLIENT_PATHS=new Set(['/api/chat','/api/voice/chat','/api/voice','/api/transcribe','/api/group/chat','/api/lab/run','/api/memory','/api/compress','/api/life','/api/vision']);
const STATES=new Set(['success','error','cancelled']);
const MAX_RECENT=20;
const filled=v=>typeof v==='string'&&v.trim().length>0;
const short=(v,n)=>typeof v==='string'?v.replace(/[\u0000-\u001f\u007f]+/g,' ').replace(/\s+/g,' ').trim().slice(0,n):'';
const safeName=v=>{const s=short(v,120);return /^[\p{L}\p{N} ._:/@-]+$/u.test(s)?s:''};

function cleanRecent(list,now){
 if(list===undefined)return [];
 if(!Array.isArray(list))throw new FeedbackInputError('最近请求记录格式不对');
 const out=[];
 for(const x of list.slice(-MAX_RECENT)){
  if(!x||typeof x!=='object'||!CLIENT_PATHS.has(x.path)||!STATES.has(x.state)||!Number.isSafeInteger(x.at)||x.at<0||x.at>now+86400000)continue;
  const row={path:x.path,state:x.state,at:new Date(x.at).toISOString()};
  if(Number.isSafeInteger(x.status)&&x.status>=100&&x.status<=599)row.status=x.status;
  if(Number.isSafeInteger(x.durationMs)&&x.durationMs>=0&&x.durationMs<=86400000)row.durationMs=x.durationMs;
  if(x.path!=='/api/voice'&&x.path!=='/api/transcribe'){const model=safeName(x.model);if(model)row.model=model;}
  if(typeof x.code==='string'&&/^[A-Z][A-Z0-9_]{1,59}$/.test(x.code))row.code=x.code;
  out.push(row);
 }
 return out;
}

export function cleanFeedbackInput(body,now=Date.now()){
 if(!body||typeof body!=='object'||Array.isArray(body))throw new FeedbackInputError('反馈内容格式不对');
 const message=typeof body.message==='string'?body.message.trim():'';
 if(!message)throw new FeedbackInputError('请先写一下遇到了什么问题');
 if(message.length>FEEDBACK_MESSAGE_MAX)throw new FeedbackInputError(`问题描述最多 ${FEEDBACK_MESSAGE_MAX} 字，请精简一下`);
 const c=body.client&&typeof body.client==='object'&&!Array.isArray(body.client)?body.client:{};
 const client={
  userAgent:short(c.userAgent,300),
  language:short(c.language,40),
  timeZone:short(c.timeZone,64),
  viewport:/^\d{1,5}x\d{1,5}$/.test(String(c.viewport||''))?String(c.viewport):'',
  standalone:c.standalone===true,
  online:typeof c.online==='boolean'?c.online:null,
  page:short(c.page,80)
 };
 return {message,client,recent:cleanRecent(c.recent,now)};
}


const yes=v=>v?'是':'否';
const usd=micro=>Number.isFinite(micro)?(micro/1e6).toFixed(4)+' 美元':'—';
export function feedbackText(report){
 const s=report.server,c=report.client,lines=[];
 lines.push(`Elyu 问题反馈 ${report.id}`,`时间：${report.createdAt}`,'',`【问题】`,report.message,'');
 lines.push('【页面】',`浏览器：${c.userAgent||'未知'}`,`语言 / 时区：${c.language||'未知'} / ${c.timeZone||'未知'}`,`窗口：${c.viewport||'未知'}${c.standalone?'（添加到主屏幕打开）':''}`,`所在页面：${c.page||'未知'}`,`网络：${c.online===true?'在线':c.online===false?'离线':'未知'}`,'');
 if(s){
  lines.push('【服务器】','以下为配置状态，密钥有效性、实际服务连接及计费均未验证。',`版本 ${s.version}，Node ${s.node||'未知'}，${s.deployment==='docker'?'Docker 部署':'Node 直接运行'}，${s.https?'HTTPS':'未加密 HTTP'}`,
   `访问口令：${s.privateAccess?(s.accessTokenSet?'已开、已设':'已开、未设'):'未开'}`,
   s.chat.lines===0?'聊天模型：配置未能解析；未确认任何线路。':`聊天默认模型：${s.chat.provider||'未知服务商'} / ${s.chat.model||'未知模型'}，密钥${s.chat.keySet?'已配':'未配'}；模型线路 ${s.chat.lines} 条（${s.chat.linesWithKey} 条有密钥）`,
   `限流盐 RATE_SALT：${s.rateSaltSet?'已配':'未配'}`,
   `识图 ${yes(s.vision)}，语音配置（合成或识别） ${yes(s.voice)}，联网工具 ${yes(s.tools)}，角色生活 ${yes(s.life)}，设备 ${yes(s.devices)}，推送 ${yes(s.push)}，本地认知 ${yes(s.localCognition)}`);
  if(s.budget.skipped)lines.push('预算：没填访问口令，没有读取');
  else if(s.budget.unavailable)lines.push('预算：读取失败');
  else if(!s.budget.enabled)lines.push('预算：未启用');
  else for(const [k,v] of Object.entries(s.budget.scopes))lines.push(`预算 ${k}：本月预算占用估算（含未确认预留） ${usd(v.chargedMicroUsd)}，已报告用量折算 ${usd(v.reportedMicroUsd)}（非供应商账单），调用 ${v.calls??0} 次${v.tripped?'，已触发上限':''}`);
 }else lines.push('【服务器】',`${report.serverErrorKind==='http'?'收到 HTTP 响应，服务器报告未生成':report.serverErrorKind==='transport'?'没连上':'服务器报告未生成'}：${report.serverError||'未知原因'}`);
 lines.push('');
 if(report.recent.length){lines.push('【最近的请求】（只有类型、时间、状态，没有聊天内容）');for(const r of report.recent)lines.push(`${r.at} ${r.path} ${r.state}${r.status?' '+r.status:''}${r.durationMs!==undefined?' '+r.durationMs+'ms':''}${r.model?' '+r.model:''}${r.code?' '+r.code:''}`)}
 else lines.push('【最近的请求】没有记录');
 return lines.join('\n');
}


/* 服务器报告未生成时，页面用同一套规则自己拼一份并说明原因 */
export function localFeedbackReport(body,serverError,now=Date.now(),serverErrorKind='unknown'){
 const input=cleanFeedbackInput(body,now);
 const report={id:feedbackId(now),createdAt:new Date(now).toISOString(),...input,server:null,serverErrorKind,serverError:String(serverError||'未知原因').slice(0,200)};
 return {...report,text:feedbackText(report)};
}
