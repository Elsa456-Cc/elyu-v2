import {budgetFetch} from './budget-fetch.js';
import {budgetErrorResponse} from './budget-core.js';
import {isAllowedOrigin,checkSharedTokenProtected,voiceAccessConfigured,VOICE_ACCESS_TOKEN_MIN_LENGTH} from './origin-policy.js';
import {VOICE_TIMEOUT_MS, VoiceInputError, isOpenAIRealtimeSpeechModel, voiceConfig, voiceAvailabilityConfig, validateVoiceRequest, providerRequest, readBoundedAudio, decodeMinimax} from './voice-logic.js';
const jsonHeaders={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
import {classifyUpstream,classifyThrown,withCodes,logProviderFailure,failureResponse} from './provider-errors.js';
const VOICE_CODES={PROVIDER_AUTH:'VOICE_PROVIDER_AUTH',PROVIDER_LIMIT:'VOICE_PROVIDER_LIMIT',PROVIDER_BALANCE:'VOICE_PROVIDER_BALANCE',UPSTREAM_TIMEOUT:'VOICE_TIMEOUT',NETWORK_ERROR:'VOICE_NETWORK_ERROR',default:'VOICE_PROVIDER_ERROR'};
const providerFail=f=>{const g=withCodes(f,VOICE_CODES);logProviderFailure(g,{route:'voice',service:'voice'});return failureResponse(g)};
const fail=(status,code,message,headers={})=>new Response(JSON.stringify({error:{code,message}}),{status,headers:{...jsonHeaders,...headers}});
async function readJsonBounded(request){
  if(Number(request.headers.get('Content-Length')||0)>3500)throw new VoiceInputError('请求太大');
  if(!request.body)throw new VoiceInputError('请求不能为空');
  const reader=request.body.getReader();let parts=[],size=0;
  try {
    while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>3500){await reader.cancel();throw new VoiceInputError('请求太大')}parts.push(value)}
  } finally {try{reader.releaseLock()}catch{}}
  const bytes=new Uint8Array(size);let at=0;for(const p of parts){bytes.set(p,at);at+=p.length}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))}catch{throw new VoiceInputError('无效 JSON')}
}
async function hashIp(req,salt){
  const ip=req.headers.get('CF-Connecting-IP')||'local';
  const bytes=new TextEncoder().encode(`${salt}:voice:${ip}`);
  const hashed=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(hashed),b=>b.toString(16).padStart(2,'0')).join('');
}
export async function handleVoice(request,env){
  if(!isAllowedOrigin(request,env))return fail(403,'BAD_ORIGIN','只能从本小手机网站发起语音请求');
  const method=request.method;
  if(method==='GET')return new Response(JSON.stringify(voiceAvailabilityConfig(env)),{headers:jsonHeaders});
  if(method!=='POST')return fail(405,'METHOD_NOT_ALLOWED','只支持 GET / POST',{Allow:'GET, POST'});
  if(request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase()!=='application/json')return fail(415,'BAD_CONTENT_TYPE','请求必须是 JSON');
  const config=voiceConfig(env,{includeIncompatible:true}); // Preserve known unsupported explicit/default selection error; never silently substitute another provider.
  if(!config.enabled)return fail(503,'VOICE_NOT_CONFIGURED','语音通道未开启或服务商未配置');
  // Private beta safeguard: never allow public anonymous requests to a billable speech service.
  if(!voiceAccessConfigured(env))return fail(503,'VOICE_ACCESS_NOT_CONFIGURED','请管理员设置至少16位独立语音口令后再试');
  const access=await checkSharedTokenProtected(request,env,{header:'X-Voice-Access',expected:env.VOICE_ACCESS_TOKEN,scope:'voice',minLength:VOICE_ACCESS_TOKEN_MIN_LENGTH});
  if(!access.configured)return fail(503,'VOICE_ACCESS_NOT_CONFIGURED','尚未设置访问口令');
  if(access.limiterUnavailable)return fail(503,'VOICE_LIMITER_UNAVAILABLE','语音访问保护暂不可用');
  if(access.rateLimited)return fail(429,'VOICE_AUTH_RATE_LIMIT','语音口令尝试次数过多，请稍后再试。',{'Retry-After':String(access.retryAfter)});
  if(!access.authorized)return fail(401,'VOICE_AUTH','请输入正确的语音口令');
  let args;
  try{args=validateVoiceRequest(await readJsonBounded(request),config)}
  catch(e){const budgetFailure=budgetErrorResponse(e);if(budgetFailure)return budgetFailure;return fail(400,'INVALID_REQUEST',e instanceof VoiceInputError?e.message:'请求无效')}
  if(args.provider==='openai'&&isOpenAIRealtimeSpeechModel(env.OPENAI_TTS_MODEL))return fail(503,'VOICE_OPENAI_REALTIME_NOT_READY','此 OpenAI 模型需要 Realtime 接口，本部署的语音消息尚不支持该接口；请检查已选模型或手动选择其他已配置语音通道。');
  if(!env.VOICE_LIMITER||!env.RATE_SALT)return fail(503,'VOICE_LIMITER_UNAVAILABLE','语音限流尚未配置');
  const cancelled=()=>fail(499,'CLIENT_CANCELLED','本次语音请求已取消');
 if(request.signal?.aborted)return cancelled();
 // Validate the actual provider text after its expression planning, before synthesis quota.
 let upstreamArgs;
 try{upstreamArgs=providerRequest(args,env);const spoken=upstreamArgs.body.input??upstreamArgs.body.text;
  if(typeof spoken!=='string'||!spoken.trim())throw new VoiceInputError('转换后没有可合成的内容，请补充朗读文字');
 }catch(e){if(e instanceof VoiceInputError)return fail(400,'INVALID_REQUEST',e.message);return providerFail(classifyThrown(e,{service:'voice'}))}
 let quota;
  try {quota=await env.VOICE_LIMITER.getByName('voice-global').consumeVoice(await hashIp(request,env.RATE_SALT),args.text.length)}
  catch{return fail(503,'VOICE_LIMITER_UNAVAILABLE','语音限流暂时不可用')}
  if(!quota.allowed)return fail(429,'VOICE_RATE_LIMIT','语音次数或文字额度已用完，请稍后再试',{'Retry-After':String(quota.retryAfter)});
  const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),VOICE_TIMEOUT_MS);
 const cancelFromClient=()=>controller.abort();
 request.signal?.addEventListener('abort',cancelFromClient,{once:true});
  try{
    if(request.signal?.aborted)return cancelled();
    const upstream=await budgetFetch(env,'voice','tts:'+args.provider+':'+(upstreamArgs.body.model||upstreamArgs.body.model_id||new URL(upstreamArgs.url).origin),upstreamArgs.url,{method:'POST',headers:upstreamArgs.headers,body:JSON.stringify(upstreamArgs.body),signal:controller.signal});
    if(!upstream.ok)return providerFail(await classifyUpstream(upstream,{service:'voice'}));
    let audio;
    if(upstreamArgs.decode==='minimax-hex'){
      // JSON 包着十六进制音频；先按 2 倍上限读入，防止超大响应占满内存。
      if(Number(upstream.headers.get('Content-Length')||0)>2*3*1024*1024+65536)throw new Error('AUDIO_TOO_BIG');
      let json;try{json=await upstream.json()}catch{throw new Error('PROVIDER_NOT_AUDIO')}
      try{audio=decodeMinimax(json)}catch(e){if(e.message==='PROVIDER_REJECTED')return fail(502,'VOICE_PROVIDER_ERROR','语音服务商拒绝了这次合成：请到设置里换一个音色，或者到服务商后台看看额度。');throw e}
    } else audio=await readBoundedAudio(upstream);
    // A generic or incorrect MIME type cannot turn an identifiable non-MP3 container into MP3.
    // Preserve existing MPEG aliases and opaque MP3 delivery; this is not a new decoder or transcoder.
    const starts=(offset,tag)=>audio.byteLength>=offset+tag.length&&[...tag].every((n,i)=>audio[offset+i]===n);
    if((starts(0,[82,73,70,70])&&starts(8,[87,65,86,69]))|| // RIFF/WAVE
       starts(0,[79,103,103,83])||starts(0,[102,76,97,67])|| // Ogg / FLAC
       (audio.byteLength>=16&&starts(4,[102,116,121,112])&&new DataView(audio.buffer,audio.byteOffset,audio.byteLength).getUint32(0)>=16&&new DataView(audio.buffer,audio.byteOffset,audio.byteLength).getUint32(0)<=audio.byteLength)||starts(0,[26,69,223,163]))throw new Error('PROVIDER_NOT_AUDIO'); // MP4 / WebM
    return new Response(audio,{headers:{'Content-Type':'audio/mpeg','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Length':String(audio.byteLength)}});
  }catch(e){if(request.signal?.aborted)return cancelled();const budgetFailure=budgetErrorResponse(e);if(budgetFailure)return budgetFailure;
    if(e?.name==='AbortError')return providerFail(classifyThrown(e,{service:'voice'}));
    if(e?.message==='AUDIO_TOO_BIG')return fail(502,'VOICE_TOO_LARGE','语音文件超过 3MB 上限');
    if(e?.message==='PROVIDER_NOT_AUDIO'||e?.message==='AUDIO_EMPTY')return fail(502,'VOICE_BAD_AUDIO','服务商没有返回有效音频，点重试；一直这样请核对语音服务商的接口地址和音色。');
    return providerFail(classifyThrown(e,{service:'voice'}));
  }finally{clearTimeout(timeout);request.signal?.removeEventListener('abort',cancelFromClient)}
}
