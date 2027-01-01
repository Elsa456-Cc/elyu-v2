// 网站门禁（可选）：用 HTTP Basic 认证保护整个站点。SITE_USERNAME 和 SITE_PASSWORD 都不填 = 关闭，行为完全不变。
// Failed attempts are admitted atomically in the runtime's durable store.
const unavailable=()=>text(503,'访问保护暂不可用，请稍后再试。');
const text=(status,body,extra={})=>({status,body,headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store',...extra}});
export function siteGateConfig(env={}){
 const user=typeof env.SITE_USERNAME==='string'?env.SITE_USERNAME:'',pass=typeof env.SITE_PASSWORD==='string'?env.SITE_PASSWORD:'';
 if(!user.trim()&&!pass.trim())return null;
 const fail=message=>Object.assign(Error('网站门禁配置有误：'+message),{code:'SITE_GATE_CONFIG'});
 if(!user.trim()||!pass.trim())throw fail('SITE_USERNAME 和 SITE_PASSWORD 必须同时填写；如果不需要门禁，请两项都留空。');
 if(user.includes(':')||user.length>64||/[\u0000-\u001f]/.test(user))throw fail('SITE_USERNAME 不能包含英文冒号，长度不超过 64，也不能有换行等控制字符。');
 if(pass.length<12||pass.length>256||/[\u0000-\u001f]/.test(pass))throw fail('SITE_PASSWORD 至少 12 位（最长 256 位，不能有换行等控制字符）。');
 return {user,pass};
}
const sha=async s=>new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)));
const same=(a,b)=>{let d=0;for(let i=0;i<a.length;i++)d|=a[i]^b[i];return d===0};
async function credentialsMatch(cfg,user,pass){const [a,b,c,d]=await Promise.all([sha(user),sha(cfg.user),sha(pass),sha(cfg.pass)]);const u=same(a,b),p=same(c,d);return u&&p}
function parseBasic(header){
 const m=/^Basic[ \t]+([A-Za-z0-9+/=_-]+)[ \t]*$/i.exec(header||'');if(!m)return null;
 try{const bin=atob(m[1].replace(/-/g,'+').replace(/_/g,'/'));const decoded=new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(bin,ch=>ch.charCodeAt(0)));const i=decoded.indexOf(':');return i<0?{user:decoded,pass:''}:{user:decoded.slice(0,i),pass:decoded.slice(i+1)}}catch{return {user:'',pass:''}}
}
// No state is read before the asynchronous comparison. The final admission
// checks all buckets and records a failed proof in one synchronous transaction.
export async function checkSiteGate(cfg,authorization,ip,checkAuth){
 const challenge={'WWW-Authenticate':'Basic realm="Elyu", charset="UTF-8"'};
 try{
  if(typeof checkAuth!=='function')return unavailable();
  const given=parseBasic(authorization);
  const authorized=given&&await credentialsMatch(cfg,given.user,given.pass);
  const result=await checkAuth(ip,authorized?'success':given?'failure':'none');
  if(!result||typeof result.allowed!=='boolean')return unavailable();
  if(!result.allowed)return text(429,'尝试次数过多，请稍后再试。',{'Retry-After':String(result.retryAfter)});
  if(authorized)return null;
  return given?text(401,'用户名或密码不正确。',challenge):text(401,'需要登录：请输入网站用户名和密码。',challenge);
 }catch{return unavailable()}
}
// Never echo arbitrary exception text from a caller or storage backend.
export function siteGateConfigError(){return text(503,'网站门禁配置有误，服务已暂停。请修改后重新部署。')}
