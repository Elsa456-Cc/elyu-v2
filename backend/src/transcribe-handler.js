import {budgetFetch} from './budget-fetch.js';
import {budgetErrorResponse} from './budget-core.js';
import {isAllowedOrigin,checkSharedTokenProtected,voiceAccessConfigured,VOICE_ACCESS_TOKEN_MIN_LENGTH} from './origin-policy.js';
// Server-only speech recognition route. Accepts bounded raw audio, forwards as multipart
// to a server-configured OpenAI-compatible transcription provider.
const MAX_BYTES=2*1024*1024;
const OPENAI_TRANSCRIBE_URL='https://api.openai.com/v1/audio/transcriptions';
const OPENAI_TRANSCRIBE_DEFAULT_MODEL='gpt-4o-mini-transcribe';
const AUDIO_TYPES=new Map([
 ['audio/webm','webm'],['audio/mp4','m4a'],['audio/mpeg','mp3'],
 ['audio/mp3','mp3'],['audio/wav','wav'],['audio/x-wav','wav'],
 ['audio/ogg','ogg'],['audio/x-m4a','m4a'],['audio/aac','m4a']
]);
const jsonHeaders={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
import {classifyUpstream,classifyThrown,withCodes,logProviderFailure,failureResponse} from './provider-errors.js';
const STT_CODES={PROVIDER_AUTH:'STT_AUTH',PROVIDER_LIMIT:'STT_PROVIDER_LIMIT',PROVIDER_BALANCE:'STT_PROVIDER_BALANCE',default:'STT_PROVIDER_ERROR'};
const providerFail=(f,codes=STT_CODES)=>{const g=withCodes(f,codes);logProviderFailure(g,{route:'transcribe',service:'stt'});return failureResponse(g)};
const reply=(status,code,message,headers={})=>new Response(JSON.stringify({error:{code,message}}),{status,headers:{...jsonHeaders,...headers}});
const cleanType=ct=>String(ct||'').split(';')[0].trim().toLowerCase();
async function readCapped(req){
 if(Number(req.headers.get('Content-Length')||0)>MAX_BYTES)throw Error('TOO_LARGE');
 if(!req.body)throw Error('EMPTY');
 const reader=req.body.getReader(),parts=[];let n=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;n+=value.byteLength;
   if(n>MAX_BYTES){await reader.cancel();throw Error('TOO_LARGE')};parts.push(value)}}
 finally{try{reader.releaseLock()}catch{}}
 if(!n)throw Error('EMPTY');let out=new Uint8Array(n),offset=0;
 for(const p of parts){out.set(p,offset);offset+=p.length}return out;
}
function resolveTranscriptionProvider(env){
 const disabled={code:'STT_NOT_CONFIGURED',message:'语音识别尚未配置'};
 if(env.VOICE_ENABLED!=='true')return {error:disabled};
 if(!voiceAccessConfigured(env))return {error:{code:'VOICE_ACCESS_NOT_CONFIGURED',message:'请管理员设置至少16位独立语音口令后再试'}};
 const clean=value=>typeof value==='string'?value.trim():'';
 const raw=clean(env.VOICE_STT_URL)||OPENAI_TRANSCRIBE_URL;
 const invalid={error:{code:'INVALID_STT_URL',message:'识别服务地址无效：官方 OpenAI 请使用完整的转写地址；自定义服务请配置无内嵌凭据的 HTTPS 转写地址。'}};
 let url;
 try{url=new URL(raw)}catch{return invalid}
 if(!/^https:\/\//i.test(raw)||url.protocol!=='https:'||url.username||url.password||url.hash)return invalid;
 const dedicated=clean(env.VOICE_STT_API_KEY),model=clean(env.VOICE_STT_MODEL);
 if(url.hostname.replace(/\.+$/,'')==='api.openai.com'){
  if(url.href!==OPENAI_TRANSCRIBE_URL)return invalid;
  const key=dedicated||clean(env.VOICE_OPENAI_API_KEY);
  return key?{url:OPENAI_TRANSCRIBE_URL,key,model:model||OPENAI_TRANSCRIBE_DEFAULT_MODEL}:{error:disabled};
 }
 if(!dedicated||!model)return {error:{code:'STT_NOT_CONFIGURED',message:'自定义语音识别需同时配置独立的 VOICE_STT_API_KEY 和 VOICE_STT_MODEL，不会沿用 OpenAI 密钥或默认模型。'}};
 return {url:url.href,key:dedicated,model};
}
export function transcriptionConfig(env){
 return {enabled:!resolveTranscriptionProvider(env).error};
}
export async function handleTranscribe(request,env){
 const origin=request.headers.get('Origin');
 if(!isAllowedOrigin(request,env))return reply(403,'BAD_ORIGIN','只允许本小手机发起录音转写');
 if(request.method==='GET')return Response.json(transcriptionConfig(env),{headers:{'Cache-Control':'no-store'}});
 if(request.method!=='POST')return reply(405,'METHOD_NOT_ALLOWED','请使用 POST',{Allow:'GET, POST'});
 const provider=resolveTranscriptionProvider(env);
 if(provider.error)return reply(503,provider.error.code,provider.error.message);
 const access=await checkSharedTokenProtected(request,env,{header:'X-Voice-Access',expected:env.VOICE_ACCESS_TOKEN,scope:'voice',minLength:VOICE_ACCESS_TOKEN_MIN_LENGTH});
 if(!access.configured)return reply(503,'VOICE_ACCESS_NOT_CONFIGURED','尚未设置语音口令');
 if(access.limiterUnavailable)return reply(503,'LIMITER_UNAVAILABLE','语音访问保护暂不可用');
 if(access.rateLimited)return reply(429,'VOICE_AUTH_RATE_LIMIT','语音口令尝试次数过多，请稍后再试。',{'Retry-After':String(access.retryAfter)});
 if(!access.authorized)return reply(401,'VOICE_AUTH','语音口令不正确');
 const mediaType=cleanType(request.headers.get('Content-Type'));
 if(!AUDIO_TYPES.has(mediaType))return reply(415,'BAD_AUDIO_TYPE','不支持当前录音格式');
 let audio;
 try{audio=await readCapped(request)}catch(e){const budgetFailure=budgetErrorResponse(e);if(budgetFailure)return budgetFailure;return reply(e.message==='TOO_LARGE'?413:400,'BAD_AUDIO',e.message==='TOO_LARGE'?'录音超过 2MB 上限':'录音数据为空或无效')}
 if(audio.byteLength<100)return reply(400,'AUDIO_TOO_SHORT','录音内容过短');
 if(!env.VOICE_LIMITER||!env.RATE_SALT)return reply(503,'LIMITER_UNAVAILABLE','录音限流尚未配置');
 const cancelled=()=>reply(499,'CLIENT_CANCELLED','本次语音请求已取消');
 if(request.signal?.aborted)return cancelled();
 let quota;
 try{
  const ip=request.headers.get('CF-Connecting-IP')||'local';
  const raw=new TextEncoder().encode(`${env.RATE_SALT}:stt:${ip}`);
  const digest=await crypto.subtle.digest('SHA-256',raw);
  const key=Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('');
  quota=await env.VOICE_LIMITER.getByName('voice-global').consumeTranscription(key);
 }catch{return reply(503,'LIMITER_UNAVAILABLE','识别额度组件不可用')}
 if(!quota.allowed)return reply(429,'STT_LIMIT','语音识别次数已达上限',{'Retry-After':String(quota.retryAfter)});
 const {url,key,model}=provider;
 // The validated endpoint and its bound credentials come only from server configuration.
 const fd=new FormData();
 fd.append('file',new File([audio],`voice.${AUDIO_TYPES.get(mediaType)}`,{type:mediaType}));
 fd.append('model',model);
 fd.append('response_format','json');
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),25000);
 const cancelFromClient=()=>controller.abort();
 request.signal?.addEventListener('abort',cancelFromClient,{once:true});
 try{
  if(request.signal?.aborted)return cancelled();
  const resp=await budgetFetch(env,'voice','stt:'+new URL(url).origin+':'+model,url,{method:'POST',headers:{Authorization:`Bearer ${key}`},body:fd,signal:controller.signal,redirect:'error'});
  if(!resp.ok)return providerFail(await classifyUpstream(resp,{service:'stt'}));
  let result;
  const badResponse=()=>reply(502,'STT_BAD_RESPONSE','语音识别服务已响应，但返回的结果格式不正确；请重试或检查识别服务配置。');
  try{result=await resp.json()}catch(e){if(request.signal?.aborted||!(e instanceof SyntaxError))throw e;return badResponse()}
  if(!result||typeof result!=='object'||Array.isArray(result)||typeof result.text!=='string')return badResponse();
  const text=result.text.trim();
  if(!text)return reply(502,'STT_EMPTY','未识别到可用文字，可重试或手动输入');
  if(result.final===false||result.isFinal===false||result.truncated===true||result.incomplete===true||result.finish_reason==='length')return reply(502,'STT_INCOMPLETE','语音识别结果不完整，未发送；请分段重说');
  if(text.length>1200)return reply(422,'STT_TEXT_LIMIT','识别文字超过单轮上限，未截取发送；请分段重说');
  return Response.json({text},{headers:{'Cache-Control':'no-store'}});
 }catch(e){if(request.signal?.aborted)return cancelled();const budgetFailure=budgetErrorResponse(e);if(budgetFailure)return budgetFailure;return providerFail(classifyThrown(e,{service:'stt'}),{default:'STT_FAILURE'})}
 finally{clearTimeout(timer);request.signal?.removeEventListener('abort',cancelFromClient)}
}
