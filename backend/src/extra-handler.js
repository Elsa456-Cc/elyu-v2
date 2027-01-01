import {budgetFetch} from './budget-fetch.js';
import {budgetErrorResponse} from './budget-core.js';
import {isAllowedOrigin,checkFeatureAccessProtected} from './origin-policy.js';
import { validateExtraRequest, buildExtraModelRequest, parseStickerTags, MAX_IMAGE_JSON_BYTES, MAX_VISION_IMAGES } from './extra-logic.js';
import {extractModelReply,InputError} from './chat-logic.js';
import {PERSONA_FIELD_LIMITS} from './shared/history-limits.js';
import {allowedMessage} from './shared/public-errors.js';
const PUBLIC_INPUT_ERRORS=['请求格式不正确','缺少角色人设','角色名字不能为空','缺少记忆对象','记忆摘要应为文字','记忆摘要不能超过6000个 UTF-8 字节','历史消息超过上限','历史消息格式不正确','画面提问需要1至400字',`一次最多看 ${MAX_VISION_IMAGES} 张图片`,'图片太大，请缩小或重新选择','仅支持 JPEG、PNG、WebP 图片','图片请压缩至180KB以内','图片内容编码错误','图片大小不符合要求','图片格式与内容不一致',...Object.entries(PERSONA_FIELD_LIMITS).flatMap(([name,max])=>[`人设.${name}应为文字`,`人设.${name}不能超过${max}字`])];
import {modelTimeoutMs} from './model-timeout.js';
import {classifyUpstream,classifyThrown,refusalOf,refusedFailure,emptyFailure,incompleteFailure,incompleteModelResponse,logProviderFailure} from './provider-errors.js';

// 识图（聊天发图、头像描述、表情包备注）要能看图的模型，目前走 OpenAI Responses。VISION_API_KEY 优先，没填就用 OPENAI_API_KEY。
export const visionKey=env=>[env.VISION_API_KEY,env.OPENAI_API_KEY].find(k=>typeof k==='string'&&k.trim())?.trim()||'';
export const visionModel=env=>env.VISION_MODEL||env.OPENAI_VISION_MODEL||env.OPENAI_MODEL||'gpt-4.1-mini';
export const VISION_MISSING='还没配置能看图的模型密钥，识图、头像描述和表情包识别暂时用不了。部署者在服务器配置里填 VISION_API_KEY（OpenAI 密钥，Docker 部署写在 .env）后重启即可；头像描述和表情包备注可以先手写。';
export function visionStatus(env){return visionKey(env)?{available:true}:{available:false,code:'VISION_NOT_CONFIGURED',message:VISION_MISSING}}

const HEADERS={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
const reply=(status,payload,extra={})=>new Response(JSON.stringify(payload),{status,headers:{...HEADERS,...extra}});
const fail=(status,code,message,extra={})=>reply(status,{error:{code,message}},extra);
// 识图服务出错：原因 + 下一步写进 message；服务商原文只进日志。
const providerFail=(f,kind)=>{logProviderFailure(f,{route:kind,service:'vision'});return reply(f.status,{error:{code:f.code,message:f.message,...(f.hint?{hint:f.hint}:{}),retryable:!!f.retryable}},f.retryAfter?{'Retry-After':String(f.retryAfter)}:{})};
async function clientHash(request,salt){
 const ip=request.headers.get('CF-Connecting-IP')||'local';
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`${salt}:${ip}`));
 return Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
}
async function boundedJson(request,limit){
 if(Number(request.headers.get('Content-Length')||0)>limit)throw Error('TOO_LARGE');
 if(!request.body)return {};
 const reader=request.body.getReader();const chunks=[];let count=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;count+=value.byteLength;if(count>limit)throw Error('TOO_LARGE');chunks.push(value);}}
 finally{try{await reader.cancel()}catch{}}
 const bytes=new Uint8Array(count);let n=0;for(const c of chunks){bytes.set(c,n);n+=c.byteLength;}
 return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
}
export async function handleExtra(request,env,kind){
 if(request.method!=='POST')return fail(405,'METHOD_NOT_ALLOWED','请使用 POST');
 const origin=request.headers.get('Origin');
 if(!isAllowedOrigin(request,env))return fail(403,'BAD_ORIGIN','不允许跨站调用');
 if(request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()!=='application/json')return fail(415,'BAD_TYPE','只接受 JSON');
 if(!env.FEATURE_ACCESS_TOKEN||!env.RATE_SALT||!env.CHAT_LIMITER){const missing=[!env.FEATURE_ACCESS_TOKEN&&'FEATURE_ACCESS_TOKEN（访问口令）',!env.RATE_SALT&&'RATE_SALT（限流盐）'].filter(Boolean);
   return reply(503,{error:{code:'NOT_CONFIGURED',message:'服务端的访问口令或限流尚未配置'+(missing.length?'：缺 '+missing.join('、'):'')+'。',hint:missing.length?'在 .env 里填上，各填一串 16 位以上的字母数字，改好后重启服务（Docker 部署运行 docker compose up -d）。':'服务没有完整启动，请按部署教程重启服务。',retryable:false}})}
 if(!visionKey(env))return fail(503,'VISION_NOT_CONFIGURED',VISION_MISSING);
 const access=await checkFeatureAccessProtected(request,env);if(access.limiterUnavailable)return fail(503,'ACCESS_LIMITER_UNAVAILABLE','访问保护暂不可用');if(access.rateLimited)return reply(429,{error:{code:'ACCESS_RATE_LIMITED',message:'访问口令尝试次数过多，请稍后再试。',retryAfter:access.retryAfter}});if(!access.authorized)return fail(401,'NO_ACCESS','访问口令不正确，请在设置中重新填写');
 let input;
 try{input=validateExtraRequest(await boundedJson(request,kind==='vision'?MAX_IMAGE_JSON_BYTES*MAX_VISION_IMAGES+18000:kind==='sticker'||kind==='avatar'?MAX_IMAGE_JSON_BYTES+18000:18000),kind)}
 catch(error){const budgetFailure=budgetErrorResponse(error);if(budgetFailure)return budgetFailure;return error?.message==='TOO_LARGE'?fail(413,'TOO_LARGE','请求太大'):fail(400,'BAD_REQUEST',error instanceof InputError?allowedMessage(error,PUBLIC_INPUT_ERRORS,'请求数据无效'):'请求数据无效');}
 let quota;
 try{quota=await env.CHAT_LIMITER.getByName('chat-global').consume(await clientHash(request,env.RATE_SALT),kind==='avatar'?'sticker':kind)}
 catch{return fail(503,'LIMITER_UNAVAILABLE','限流服务不可用');}
 if(!quota.allowed)return fail(429,'RATE_LIMIT','此功能的今日额度或频率已用完',{'Retry-After':String(quota.retryAfter)});
 const model=visionModel(env),endpoint='https://api.openai.com/v1/responses';
 const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),modelTimeoutMs(env,model)),abort=()=>ctrl.abort();request.signal.addEventListener('abort',abort,{once:true});if(request.signal.aborted)ctrl.abort();
 try{
   const upstream=await budgetFetch(env,'general','model',endpoint,{
     method:'POST',headers:{Authorization:`Bearer ${visionKey(env)}`,'Content-Type':'application/json'},
     body:JSON.stringify(buildExtraModelRequest(input,kind,model)),
     signal:ctrl.signal,
   });
   if(!upstream.ok)return providerFail(await classifyUpstream(upstream,{service:'vision'}),kind);
   const result=await upstream.json();
   if(refusalOf(result,'responses'))return providerFail(refusedFailure('vision'),kind);
   if(incompleteModelResponse(result,{format:'responses',endpoint,model}))return providerFail(incompleteFailure('识图回复未完成。'),kind);
   const content=extractModelReply(result);
   if(kind==='sticker'){try{return reply(200,{tags:parseStickerTags(content)})}catch(e){return fail(502,'INVALID_MODEL_OUTPUT',e instanceof InputError?allowedMessage(e,['表情识别结果格式不正确','表情识别结果为空'],'模型返回格式错误'):'模型返回格式错误')}}
   if(!content){const f=emptyFailure();return providerFail({...f,cause:'识图模型没有返回有效内容。',message:'识图模型没有返回有效内容。'+f.hint},kind)}
   if(kind==='avatar')return reply(200,{look:content.replace(/\s+/g,' ').trim().slice(0,300)});
   return reply(200,{reply:content.slice(0,1800)});
 }catch(error){const budgetFailure=budgetErrorResponse(error);if(budgetFailure)return budgetFailure;return providerFail(classifyThrown(error,{service:'vision'}),kind);}
 finally{clearTimeout(timer);request.signal.removeEventListener('abort',abort);}
}
