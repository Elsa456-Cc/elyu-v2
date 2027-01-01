// /api/proactive/*：主动消息（角色自己找你）的设备登记、同步、收件箱。生成和推送在定时任务里（见 proactive.js）。
import {isAllowedOrigin,checkFeatureAccessProtected} from './origin-policy.js';
import {allowedMessage,SUBSCRIPTION_ERRORS,PUSH_CONFIG_ERRORS,PUSH_ERRORS} from './shared/public-errors.js';
const PUBLIC_INPUT_ERRORS=['同步数据无效','时区无效','免打扰时间无效','角色数量无效','角色编号无效','主动消息设置无效','角色资料缺失','最近聊天格式无效','主动消息设置版本无效','设备数量已满','服务端没有配置推送（VAPID）','这台设备还没开通知',...SUBSCRIPTION_ERRORS,...PUSH_CONFIG_ERRORS,...PUSH_ERRORS];
const JSON_HEADERS={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
const out=(status,data)=>new Response(JSON.stringify(data),{status,headers:JSON_HEADERS});
const CLOCK=/^([01]\d|2[0-3]):[0-5]\d$/;
// 自部署者在 .env 里给三件「角色自己会做的事」设默认值；用户在角色卡里改了就以用户的为准。
export function autonomyDefaults(env={}){const pick=(v,list,d)=>list.includes(v)?v:d;return {proactive:pick(env.AUTONOMY_PROACTIVE,['off','ai'],'ai'),diary:pick(env.AUTONOMY_DIARY,['off','manual','ai'],'ai'),habit:pick(env.AUTONOMY_HABIT,['off','manual','ai'],'ai'),frequency:pick(env.AUTONOMY_FREQUENCY,['low','mid','high'],'mid'),quiet:{start:CLOCK.test(env.AUTONOMY_QUIET_START||'')?env.AUTONOMY_QUIET_START:'23:00',end:CLOCK.test(env.AUTONOMY_QUIET_END||'')?env.AUTONOMY_QUIET_END:'08:00'}}}
async function readJson(request,max){if(Number(request.headers.get('Content-Length')||0)>max)throw Error('TOO_LARGE');const reader=request.body?.getReader();if(!reader)return {};const parts=[];let n=0;try{for(;;){const {done,value}=await reader.read();if(done)break;n+=value.length;if(n>max)throw Error('TOO_LARGE');parts.push(value)}}finally{try{await reader.cancel()}catch{}}const buf=new Uint8Array(n);let i=0;for(const p of parts){buf.set(p,i);i+=p.length}return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf))}
export async function handleProactive(request,env){
 const path=new URL(request.url).pathname,action=path.split('/')[3];
 if(!isAllowedOrigin(request,env))return out(403,{error:'不允许跨站请求'});
 const core=env.CHECKIN_COORDINATOR?.getByName?.('checkin-global')?.proactive;
 if(action==='status'){if(request.method!=='GET')return out(405,{error:'请使用 GET'});return out(200,{...(core?core.status():{enabled:false,push:false,publicKey:''}),defaults:autonomyDefaults(env)})}
 if(!core)return out(503,{error:'主动消息存储未配置'});
 const methods={register:'POST',sync:'POST',inbox:'GET',ack:'POST',disable:'POST',test:'POST'};
 if(!methods[action])return out(404,{error:'未知操作'});if(request.method!==methods[action])return out(405,{error:'请使用 '+methods[action]});
 if(action==='register'){const access=await checkFeatureAccessProtected(request,env,{trimHeader:true});if(access.limiterUnavailable)return out(503,{error:'访问保护暂不可用'});if(access.rateLimited)return new Response(JSON.stringify({error:'访问口令尝试次数过多，请稍后再试。'}),{status:429,headers:{...JSON_HEADERS,'Retry-After':String(access.retryAfter)}});if(!access.authorized)return out(403,{error:'请先在设置填写有效的访问口令'});}
 try{const body=methods[action]==='POST'&&action!=='disable'&&action!=='test'?await readJson(request,400000):{};const auth=request.headers.get('X-Proactive-Auth')||'';
  const result=action==='register'?await core.register(body):action==='sync'?await core.sync(auth,body):action==='inbox'?await core.inbox(auth):action==='ack'?await core.ack(auth,body):action==='disable'?await core.disable(auth):await core.test(auth);return out(200,result)}
 catch(e){if(e?.message==='UNAUTHORIZED')return out(401,{error:'这台设备的主动消息登记已失效，请重新开启'});if(e?.message==='TOO_LARGE')return out(413,{error:'同步内容过大'});if(e?.message==='DISABLED')return out(503,{error:'服务端关闭了主动消息（PROACTIVE_ENABLED=false）'});return out(400,{error:allowedMessage(e,PUBLIC_INPUT_ERRORS,'请求无效')})}
}
