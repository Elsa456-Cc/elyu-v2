// 网站门禁（可选）：用 HTTP Basic 认证保护整个站点。SITE_USERNAME 和 SITE_PASSWORD 都不填 = 关闭，行为完全不变。
// 失败次数记在进程内存里（Node 重启即清零）。
const MAX_FAILURES=10,WINDOW_MS=600000,LOCK_MS=600000,MAX_TRACKED=5000;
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
// 通过返回 null；否则返回 {status,headers,body} 让调用方原样回复。state 是调用方持有的 Map（失败计数）。
export async function checkSiteGate(cfg,authorization,ip,state,now=Date.now()){
 const key=String(ip||'unknown'),entry=state.get(key);
 if(entry?.until>now)return text(429,'尝试次数过多，请 10 分钟后再试。',{'Retry-After':String(Math.ceil((entry.until-now)/1000))});
 const challenge={'WWW-Authenticate':'Basic realm="Elyu", charset="UTF-8"'};
 const given=parseBasic(authorization);
 if(!given)return text(401,'需要登录：请输入网站用户名和密码。',challenge);
 if(await credentialsMatch(cfg,given.user,given.pass)){state.delete(key);return null}
 const recent=(entry?.fails||[]).filter(t=>now-t<WINDOW_MS);recent.push(now);
 if(state.size>=MAX_TRACKED){for(const [k,v] of state)if(!(v.until>now)&&!v.fails.some(t=>now-t<WINDOW_MS))state.delete(k);while(state.size>=MAX_TRACKED)state.delete(state.keys().next().value)}
 state.delete(key);state.set(key,recent.length>=MAX_FAILURES?{fails:[],until:now+LOCK_MS}:{fails:recent,until:0});
 return text(401,'用户名或密码不正确。',challenge);
}
export function siteGateConfigError(error){return text(503,String(error?.message||'网站门禁配置有误，服务已暂停。')+' 请修改后重新部署。')}
