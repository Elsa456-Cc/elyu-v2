import {budgetFetch,OBSERVE_PROVIDER_DISPATCH} from './budget-fetch.js';
import {BudgetError,budgetErrorResponse} from './budget-core.js';
import {SensitiveDataError} from './shared/sensitive-core.js';
import {isAllowedOrigin,checkFeatureAccessProtected} from './origin-policy.js';
import {consumeReservedManagement,assertReservedManagementActive} from './tool-control-admission.js';
/* Server-only connector gateway. No provider credentials or arbitrary target fetches reach clients. */
const json=(status,value)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
// Optional reason is an allowlisted request-local diagnostic (not a task
// receipt, permission verdict, retry advice, or durable experience record).
const localFeedbackReasons=new Set(['ALREADY_CLAIMED','REQUEST_INTERRUPTED','TOOL_TIMEOUT','OUTCOME_UNKNOWN']);
// These compatibility fields are diagnostic only; they never authorize a retry.
// A possible provider attempt does not prove billing or a completed result.
const feedback=(providerAttempt,next)=>Object.freeze({automaticRetry:false,providerAttempt,providerBilling:'UNCONFIRMED',next});
const fail=(status,code,message,reason,detail)=>json(status,{error:{code,message,...(localFeedbackReasons.has(reason)||typeof reason==='string'&&Object.hasOwn(publicText,reason)?{reason}:{}),...(detail?{feedback:detail}:{})}});
const publicText=Object.freeze({PUBLIC_URL:'仅支持不带账号密码的公开 HTTPS 网页',BODY_LIMIT:'内容超过安全大小限制',UPSTREAM_LIMIT:'外部服务限流或额度不足',UPSTREAM_AUTH:'外部服务密钥无效或没有访问权限，请检查服务端配置',NO_PLACE:'没有找到该地区，请提供城市与国家',WEATHER_FORMAT:'天气数据格式无效',LONG_URL:'网页地址过长',READER_EMPTY:'网页未返回可读取内容'});
const budgetText=Object.freeze({BUDGET_UNAVAILABLE:'预算服务不可用，已暂停本次付费请求。',BUDGET_CONFIG:'预算还没配置好，付费功能暂不可用。',BUDGET_PRICE:'此服务尚未设置预算计价，已暂停本次调用。',BUDGET_CALL_LIMIT:'本次请求超过预算单次上限。',BUDGET_EXHAUSTED:'预算额度已用完，请稍后重试。'});
class ToolPublicError extends Error{constructor(code){super(publicText[code]);this.code=code;}}
const revoked=()=>fail(403,'TOOL_PERMISSION_DENIED','工具授权已撤销或变更，未返回本次结果');
// 网页读取单次最多用多少 token（Jina 按输出 token 计费，超过就失败、不收费），预算按这个上限预留。
export const READER_TOKEN_BUDGET=200000;
export function publicUrl(value){const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password||u.port||u.hostname.length>253||!/^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(u.hostname)||/\.(localhost|local|internal|test|invalid)$/i.test(u.hostname))throw new ToolPublicError('PUBLIC_URL');return u}
async function bounded(response,max){const reader=response.body?.getReader();if(!reader)return '';let total=0,parts=[];try{while(true){const {value,done}=await reader.read();if(done)break;total+=value.byteLength;if(total>max)throw new ToolPublicError('BODY_LIMIT');parts.push(value)}const bytes=new Uint8Array(total);let at=0;for(const p of parts){bytes.set(p,at);at+=p.length}return new TextDecoder('utf-8',{fatal:true}).decode(bytes)}finally{try{await reader.cancel()}catch{}}}
async function remote(env,service,url,options,signal,asJson=true,fixtureFetch){if(signal.aborted)throw new DOMException('Cancelled','AbortError');await env.TOOL_REQUEST_GUARD?.();if(signal.aborted)throw new DOMException('Cancelled','AbortError');const r=await budgetFetch(env,'general',service,url,{...options,signal,redirect:'error'},fixtureFetch);if(!r.ok){if(r.status===429)throw new ToolPublicError('UPSTREAM_LIMIT');if([401,403].includes(r.status))throw new ToolPublicError('UPSTREAM_AUTH');throw Error('TOOL_UPSTREAM_FAILED');}const text=await bounded(r,262144);return asJson?JSON.parse(text):text}
// Optional internal weather-only isolated fixture path. Never supplied by HTTP.
export async function handleTools(request,env,scope){if(scope!==undefined&&(env.PRIVATE_TEST!=='true'||env.ELYU_DEPLOYMENT_MODE==='true'||env.PUBLIC_ORIGIN||env.BUDGET_ENABLED!=='true'||request.method!=='POST'||new URL(request.url).pathname!=='/api/tools'||typeof scope?.guard!=='function'||typeof scope?.fixtureFetch!=='function'))return revoked();
const origin=request.headers.get('Origin');if(!isAllowedOrigin(request,env))return fail(403,'BAD_ORIGIN','仅允许同域工具调用');if(env.TOOLS_ENABLED!=='true')return fail(503,'TOOLS_DISABLED','服务端连接器尚未启用');const reserved=consumeReservedManagement(request,env);if(reserved==='denied')return fail(403,'TOOL_PERMISSION_DENIED','管理请求授权已失效');const access=reserved==='authorized'?{configured:true,authorized:true}:await checkFeatureAccessProtected(request,env);if(!access.configured)return fail(503,'ACCESS_CONFIG','请在服务端配置至少 16 位的工具访问口令');if(access.limiterUnavailable)return fail(503,'ACCESS_LIMITER_UNAVAILABLE','访问保护暂不可用');if(access.rateLimited)return json(429,{error:{code:'ACCESS_RATE_LIMITED',message:'访问口令尝试次数过多，请稍后再试。'}});if(!access.authorized)return fail(403,'ACCESS_DENIED','请先在设置填写有效的访问口令');
const path=new URL(request.url).pathname,management=path==='/api/tools/permissions';
if(request.headers.has(management?'X-Tool-Auth':'X-Tool-Owner'))return fail(403,'TOOL_PERMISSION_DENIED','工具凭据用途不匹配');
const auth=request.headers.get(management?'X-Tool-Owner':'X-Tool-Auth');
const ledger=env.CHECKIN_COORDINATOR?.getByName('checkin-global');
if(path==='/api/tools/permissions'){if(!ledger?.toolPermission)return fail(503,'PERMISSIONS_UNAVAILABLE','工具权限存储不可用');try{if(request.method==='GET')return json(200,await ledger.toolPermission('status',auth));if(request.method!=='POST')return fail(405,'METHOD','请使用POST');const p=JSON.parse(await bounded(request,16384));const fields=new Map([['register',['action']],['update',['action','id','revision','grants']],['rotate',['action','id','revision']],['revoke',['action','id','revision']]]).get(p?.action);
if(!fields||Object.keys(p).length!==fields.length||!fields.every(k=>Object.hasOwn(p,k)))return fail(400,'INPUT','权限参数无效');
if(p.action==='register'&&reserved==='authorized')return fail(503,'BUSY','服务繁忙，请稍后登记');
if(p.action==='register'){if(!env.CHAT_LIMITER||!env.RATE_SALT)return fail(503,'LIMITER','工具限流未配置');const key=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(env.RATE_SALT+':tool-register:'+(request.headers.get('CF-Connecting-IP')||'local')));const r=await env.CHAT_LIMITER.getByName('chat-global').consume(Array.from(new Uint8Array(key),x=>x.toString(16).padStart(2,'0')).join(''),'tools');if(!r.allowed)return fail(429,'LIMIT','工具登记请求过于频繁')}const target=p.action==='update'?{id:p.id,revision:p.revision,grants:p.grants}:{id:p.id,revision:p.revision};return json(200,reserved==='authorized'?await ledger.toolPermission(p.action,auth,target,()=>assertReservedManagementActive(request,env)):await ledger.toolPermission(p.action,auth,target))}catch(e){return fail(e.message==='TOOL_PERMISSION_CONFLICT'?409:403,'TOOL_PERMISSION_DENIED','权限保存失败或已变更，请重新确认后重试')}}
if(request.method==='GET')return json(200,{weather:!!env.OPEN_METEO_API_KEY||env.TOOLS_WEATHER_NONCOMMERCIAL==='true',search:!!env.BRAVE_SEARCH_API_KEY,summary:!!env.JINA_API_KEY&&!!env.TOOLS_READER_HOSTS});if(request.method!=='POST')return fail(405,'METHOD','请使用 POST');if(request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase()!=='application/json')return fail(415,'CONTENT_TYPE','请求必须为 JSON');let body;try{body=JSON.parse(await bounded(request,8192))}catch{return fail(400,'BODY','请求内容无效或过大')}
if(!body||!['weather','search','summary'].includes(body.tool)||typeof body.query!=='string'||!body.query.trim()||body.query.length>600)return fail(400,'INPUT','工具名称或查询参数无效');
if(scope!==undefined&&(body.tool!=='weather'||body.call?.byAI!==false))return revoked();
if(scope!==undefined)try{await scope.guard()}catch{return revoked()}
if(!env.CHAT_LIMITER||!env.RATE_SALT)return fail(503,'LIMITER','工具限流未配置');try{const ip=request.headers.get('CF-Connecting-IP')||'local',hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(env.RATE_SALT+':'+ip));const key=Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join('');const limit=await env.CHAT_LIMITER.getByName('chat-global').consume(key,'tools');if(!limit.allowed)return fail(429,'LIMIT','工具调用额度已用完，请稍后重试')}catch{return fail(503,'LIMITER','工具限流暂不可用')}
if(!ledger?.toolPermission)return fail(503,'PERMISSIONS_UNAVAILABLE','工具权限存储不可用');let execution;try{if(scope!==undefined)await scope.guard();execution=await ledger.toolPermission('begin',auth,{call:body.call});if(body.call.tool!==body.tool)throw Error('TOOL_PERMISSION_DENIED')}catch(e){
 // These are ordinary, local claim-ledger outcomes after the current tool
 // grant check. Neither a duplicate nor a capacity refusal proves that the
 // original request completed. Never mark storage capacity as a withdrawal.
 if(body.call?.tool===body.tool&&e.message==='TOOL_PERMISSION_CAPACITY')return fail(503,'BUSY','工具调用记录已满，本次未执行，请稍后核对服务状态');
 if(e.message==='TOOL_DUPLICATE_REQUEST')return body.call?.tool===body.tool?
  fail(409,'TOOL_PERMISSION_DENIED','此请求已有调用记录，本次未重复执行；原结果需核对','ALREADY_CLAIMED',feedback('ORIGINAL_UNCONFIRMED','CHECK_ORIGINAL_RESULT')):
  fail(409,'TOOL_PERMISSION_DENIED','工具未获服务端授权或请求已执行，请检查权限');
 return fail(403,'TOOL_PERMISSION_DENIED','工具未获服务端授权或请求已执行，请检查权限')
}
// Never replace the ordinary current tool grant check with a host decision.
if(scope!==undefined)try{await scope.guard(execution)}catch{return revoked()}
let providerAttempted=false;const previousEnv=env,previousObserver=env[OBSERVE_PROVIDER_DISPATCH];
const attempt=()=>providerAttempted?'POSSIBLE':'NONE_OBSERVED';
const uncertain=()=>feedback(attempt(),'CHECK_ORIGINAL_RESULT');
env={...env,[OBSERVE_PROVIDER_DISPATCH](){previousObserver?.call(previousEnv);providerAttempted=true},TOOL_REQUEST_GUARD:async()=>{if(scope!==undefined)await scope.guard(execution);const checked=await ledger.toolPermission('check',auth,{call:body.call,revision:execution.revision});if(scope!==undefined)await scope.guard(checked);return checked}};
let timedOut=false;const controller=new AbortController(),abort=()=>controller.abort(),timer=setTimeout(()=>{timedOut=true;abort()},18000);request.signal.addEventListener('abort',abort,{once:true});if(request.signal.aborted)abort();try{let result;
if(body.tool==='weather'){const paid=!!env.OPEN_METEO_API_KEY;if(!paid&&env.TOOLS_WEATHER_NONCOMMERCIAL!=='true')return fail(503,'WEATHER_CONFIG','天气服务未配置；商用部署需配置商业授权');const geo=new URL('https://'+(paid?'customer-geocoding-api':'geocoding-api')+'.open-meteo.com/v1/search');geo.searchParams.set('name',body.query);geo.searchParams.set('count','1');geo.searchParams.set('language','zh');if(paid)geo.searchParams.set('apikey',env.OPEN_METEO_API_KEY);const place=(await remote(env,'tool:'+body.tool,geo,{},controller.signal,true,scope?.fixtureFetch)).results?.[0];if(!place||!Number.isFinite(place.latitude)||!Number.isFinite(place.longitude))throw new ToolPublicError('NO_PLACE');const url=new URL('https://'+(paid?'customer-api':'api')+'.open-meteo.com/v1/forecast');for(const [k,v]of Object.entries({latitude:place.latitude,longitude:place.longitude,current:'temperature_2m,relative_humidity_2m,weather_code',daily:'temperature_2m_max,temperature_2m_min,precipitation_probability_max',timezone:'auto',forecast_days:3}))url.searchParams.set(k,v);if(paid)url.searchParams.set('apikey',env.OPEN_METEO_API_KEY);const w=await remote(env,'tool:'+body.tool,url,{},controller.signal,true,scope?.fixtureFetch);if(!w.current||!w.daily||!Number.isFinite(w.current.temperature_2m))throw new ToolPublicError('WEATHER_FORMAT');result={source:'Open-Meteo',place:[place.country,place.admin1,place.name].filter(Boolean).join(' '),timezone:w.timezone,current:w.current,units:w.current_units,daily:w.daily,observedAt:w.current.time};}
if(body.tool==='search'){if(!env.BRAVE_SEARCH_API_KEY)return fail(503,'SEARCH_CONFIG','搜索服务尚未配置');const url=new URL('https://api.search.brave.com/res/v1/web/search');url.searchParams.set('q',body.query);url.searchParams.set('count','5');const found=await remote(env,'tool:'+body.tool,url,{headers:{'Accept':'application/json','X-Subscription-Token':env.BRAVE_SEARCH_API_KEY}},controller.signal);result={source:'Brave Search',items:(found.web?.results||[]).slice(0,5).flatMap(x=>{try{return [{title:String(x.title||'').slice(0,160),url:publicUrl(x.url).href,description:String(x.description||'').slice(0,500)}]}catch{return []}})};}
if(body.tool==='summary'){if(!env.JINA_API_KEY||!env.TOOLS_READER_HOSTS)return fail(503,'READER_CONFIG','网页读取服务及域名白名单尚未配置');const target=publicUrl(body.query);if(target.href.length>600)throw new ToolPublicError('LONG_URL');const hosts=String(env.TOOLS_READER_HOSTS).split(',').map(s=>s.trim().toLowerCase());if(!hosts.includes(target.hostname.toLowerCase()))return fail(403,'HOST_DENIED','此网页域名尚未获得服务端读取授权');const content=await remote(env,'tool:'+body.tool,'https://r.jina.ai/'+target.href,{headers:{'Authorization':'Bearer '+env.JINA_API_KEY,'X-Respond-With':'text','Accept':'text/plain','X-Token-Budget':String(READER_TOKEN_BUDGET)}},controller.signal,false);if(!content.trim())throw new ToolPublicError('READER_EMPTY');result={source:'Jina Reader',url:target.href,content:content.slice(0,6000),contentTrust:'untrusted',contentFormat:'plain-text',truncated:content.length>6000};}
await env.TOOL_REQUEST_GUARD();if(request.signal.aborted||controller.signal.aborted)throw new DOMException('Cancelled','AbortError');return json(200,{result});}catch(error){
 try{await env.TOOL_REQUEST_GUARD();}catch{return revoked();}
 // A local abort is only evidence of this request's interruption, not
 // proof of user intent or that a provider did not process the request.
 if(request.signal.aborted)return fail(504,'TOOL_FAILED','请求已取消或连接中断，外部处理结果未确认，未返回结果','REQUEST_INTERRUPTED',uncertain());
 if(timedOut)return fail(504,'TOOL_FAILED','工具等待已超时，外部处理结果未确认，未返回结果','TOOL_TIMEOUT',uncertain());
 if(controller.signal.aborted||error?.name==='AbortError')return fail(504,'TOOL_FAILED','外部服务请求中断，结果未确认，未返回结果','OUTCOME_UNKNOWN',uncertain());
 const safeBudgetError=error instanceof BudgetError?new BudgetError(Object.hasOwn(budgetText,error.code)?error.code:'BUDGET_UNAVAILABLE',Object.hasOwn(budgetText,error.code)?budgetText[error.code]:budgetText.BUDGET_UNAVAILABLE,Number.isSafeInteger(error.retryAfter)&&error.retryAfter>0&&error.retryAfter<=2678400?error.retryAfter:0):null;
 const budgetFailure=safeBudgetError?budgetErrorResponse(safeBudgetError):error instanceof SensitiveDataError?budgetErrorResponse(new SensitiveDataError(error.code==='SENSITIVE_DATA_BLOCKED'?'SENSITIVE_DATA_BLOCKED':'SENSITIVE_SCAN_FAILED')):null;if(budgetFailure){
  if(!safeBudgetError)return budgetFailure;
  // Weather can perform two separately reserved stages. A later refusal does
  // not undo the first possible provider attempt (nor certify any charge).
  return new Response(JSON.stringify({error:{code:safeBudgetError.code,message:safeBudgetError.message,feedback:feedback(attempt(),providerAttempted?'CHECK_ORIGINAL_RESULT_AND_BUDGET':'CHECK_BUDGET_BEFORE_MANUAL_ACTION')},degraded:true,localAvailable:true}),{status:budgetFailure.status,headers:budgetFailure.headers});
 }
 const reason=error instanceof ToolPublicError&&Object.hasOwn(publicText,error.code)?error.code:'OUTCOME_UNKNOWN';
 const message=reason==='OUTCOME_UNKNOWN'?'外部服务失败，结果未确认，请检查服务端配置':publicText[reason];
 return fail(502,'TOOL_FAILED',message,reason,uncertain());
 }finally{clearTimeout(timer);request.signal.removeEventListener('abort',abort)}}
