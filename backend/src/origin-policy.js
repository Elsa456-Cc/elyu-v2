/* Exact origins only; absent configuration retains same-origin behavior. */
export const FEATURE_ACCESS_TOKEN_MIN_LENGTH=16;
export const VOICE_ACCESS_TOKEN_MIN_LENGTH=FEATURE_ACCESS_TOKEN_MIN_LENGTH;
export function voiceAccessConfigured(env={}){
 const token=env.VOICE_ACCESS_TOKEN;
 return typeof token==='string'&&token===token.trim()&&token.length>=VOICE_ACCESS_TOKEN_MIN_LENGTH;
}
export function safeEqual(a,b){
 if(typeof a!=='string'||typeof b!=='string')return false;
 const x=new TextEncoder().encode(a),y=new TextEncoder().encode(b);
 let diff=x.length^y.length;for(let i=0;i<Math.max(x.length,y.length);i++)diff|=(x[i]||0)^(y[i]||0);
 return diff===0;
}
export function checkFeatureAccess(request,env={},options={}){
 const token=env.FEATURE_ACCESS_TOKEN,configured=typeof token==='string'&&token.length>=FEATURE_ACCESS_TOKEN_MIN_LENGTH;
 const raw=request.headers.get('X-Feature-Access')||'',submitted=options.trimHeader?raw.trim():raw;
 return {configured,provided:submitted.length>0,authorized:configured&&safeEqual(submitted,token)};
}
const HEADERS=['content-type','x-feature-access','x-voice-access','x-checkin-auth','x-habit-auth','x-proactive-auth','x-tool-auth','x-tool-owner','x-elyu-context-version'];
export function isAllowedOrigin(request,env={}){
 const origin=request.headers.get('Origin');if(!origin)return true;
 if(origin===new URL(request.url).origin)return true;
 if(origin==='null')return false;
 const allowed=typeof env.ALLOWED_ORIGINS==='string'?env.ALLOWED_ORIGINS.split(',').map(x=>x.trim()).filter(Boolean):[];
 return allowed.includes(origin)&&!origin.includes('*')&&/^(https?:\/\/|capacitor:\/\/)[^/]+$/.test(origin);
}
export function corsGate(request,env){if(!new URL(request.url).pathname.startsWith('/api/'))return null;
 if(!isAllowedOrigin(request,env))return Response.json({error:{code:'BAD_ORIGIN',message:'该来源未获服务端授权'}},{status:403});
 if(request.method!=='OPTIONS')return null;
 const method=request.headers.get('Access-Control-Request-Method'),headers=(request.headers.get('Access-Control-Request-Headers')||'').toLowerCase().split(',').map(x=>x.trim()).filter(Boolean);
 const deviceEvents=/^\/api\/devices\/events\/[a-z0-9][a-z0-9_-]{0,39}$/.test(new URL(request.url).pathname);
 if((!['GET','POST'].includes(method)&&!(method==='DELETE'&&deviceEvents))||headers.some(x=>!HEADERS.includes(x)))return new Response(null,{status:403});
 return corsResponse(request,env,new Response(null,{status:204,headers:{'Access-Control-Allow-Methods':deviceEvents?'GET, POST, DELETE':'GET, POST','Access-Control-Allow-Headers':HEADERS.join(', '),'Access-Control-Max-Age':'600'}}));
}
export function corsResponse(request,env,response){const origin=request.headers.get('Origin');if(!origin||!isAllowedOrigin(request,env)||!new URL(request.url).pathname.startsWith('/api/'))return response;const headers=new Headers(response.headers);headers.set('Access-Control-Allow-Origin',origin);headers.append('Vary','Origin');headers.set('Access-Control-Expose-Headers','Retry-After');return new Response(response.body,{status:response.status,statusText:response.statusText,headers})}

/**
 * Rate-limited shared feature-token check.
 * The Durable Object stores only a salted IP digest and short-lived failure counters.
 */
export async function checkSharedTokenProtected(request,env={},{
 header='X-Feature-Access',expected='',scope='feature',trimHeader=false,minLength=1
}={}) {
 const raw=request.headers.get(header)||'',submitted=trimHeader?raw.trim():raw;
 const configured=typeof expected==='string'&&expected.length>=minLength;
 const provided=submitted.length>0;
 const authorized=configured&&safeEqual(submitted,expected);
 if(!configured)return {configured,provided,authorized:false};
 if(!env.CHAT_LIMITER||typeof env.RATE_SALT!=='string'||env.RATE_SALT.length<16)
  return {configured,provided,authorized:false,limiterUnavailable:true};
 const ip=request.headers.get('CF-Connecting-IP')||'local';
 const bytes=new TextEncoder().encode(`${env.RATE_SALT}:${scope}-auth:${ip}`);
 const digest=await crypto.subtle.digest('SHA-256',bytes);
 const key=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
 try {
  const result=await env.CHAT_LIMITER.getByName('chat-global').checkFeatureAuth(key,
   authorized?'success':provided?'failure':'none',scope);
  if(!result.allowed)return {configured,provided,authorized:false,rateLimited:true,retryAfter:result.retryAfter};
  return {configured,provided,authorized};
 } catch {
  return {configured,provided,authorized:false,limiterUnavailable:true};
 }
}
export async function checkFeatureAccessProtected(request,env={},options={}) {
 return checkSharedTokenProtected(request,env,{
  header:'X-Feature-Access',expected:env.FEATURE_ACCESS_TOKEN,scope:'feature',
  trimHeader:options.trimHeader===true,minLength:FEATURE_ACCESS_TOKEN_MIN_LENGTH
 });
}
