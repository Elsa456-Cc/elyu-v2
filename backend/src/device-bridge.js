/* Device bridge for wearables, robots and iOS Shortcuts.
   - Devices are declared by the deployer in DEVICE_BRIDGE_JSON (server-side only).
     Clients never send a target URL, so the bridge cannot be pointed somewhere new.
   - Inbound: a device or a Shortcut POSTs a small event with its own token.
   - Outbound: the app asks a declared robot to run one of its declared actions.
   Tokens never leave the server; the public device list carries ids, names and actions only. */
import {isAllowedOrigin,checkFeatureAccessProtected,safeEqual} from './origin-policy.js';

const json=(status,value,extra={})=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...extra}});
const fail=(status,code,message)=>json(status,{error:{code,message}});
const ID=/^[a-z0-9][a-z0-9_-]{0,39}$/;
const KINDS=['wearable','robot','shortcut','sensor'];
const EVENT_TYPES=['heart_rate','steps','sleep','calories','spo2','location_label','note','status','event'];
const MAX_EVENTS=200,MAX_BODY=8192;
const DEFAULT_TTL={wearable:300000,robot:60000,shortcut:3600000,sensor:300000};
const RANGE={heart_rate:[25,240,['bpm','次/分']],steps:[0,1000000,['steps','步']],sleep:[0,1440,['min','分钟']],calories:[0,20000,['kcal']],spo2:[0,100,['%']]};

/* In-process inbox: recent events per device. Restart clears it (documented). */
const inbox=new Map();
export function resetDeviceInbox(){inbox.clear()}

/* One line per robot action on the server log (docker compose logs / journalctl). The spoken text is not logged, only its length. */
function actionLog(env,entry){try{if(typeof env.DEVICE_ACTION_LOG==='function')env.DEVICE_ACTION_LOG(entry);else console.info('[elyu-device-action] '+JSON.stringify(entry))}catch{}}

const text=(v,max)=>typeof v==='string'&&v.trim().length>0&&v.length<=max;

export function deviceConfig(env){
  if(env.DEVICES_ENABLED!=='true')return null;
  let raw;try{raw=JSON.parse(env.DEVICE_BRIDGE_JSON||'')}catch{throw Error('DEVICE_CONFIG')}
  if(!raw||!Array.isArray(raw.devices)||raw.devices.length>20)throw Error('DEVICE_CONFIG');
  const seen=new Set(),devices=[];
  for(const d of raw.devices){
    if(!d||!ID.test(d.id)||seen.has(d.id)||!text(d.name,40)||!KINDS.includes(d.kind))throw Error('DEVICE_CONFIG');
    seen.add(d.id);
    if(d.dataTtlMs!==undefined&&(!Number.isSafeInteger(d.dataTtlMs)||d.dataTtlMs<5000||d.dataTtlMs>604800000))throw Error('DEVICE_CONFIG');
    if(d.inboundToken!==undefined&&(typeof d.inboundToken!=='string'||d.inboundToken.length<24))throw Error('DEVICE_CONFIG');
    let endpoint=null;
    if(d.endpoint!==undefined){
      const u=new URL(d.endpoint);
      if((u.protocol!=='https:'&&!(u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)))||u.username||u.password||u.search||u.hash)throw Error('DEVICE_CONFIG');
      if(typeof d.outboundToken!=='string'||d.outboundToken.length<24)throw Error('DEVICE_CONFIG');
      endpoint=u.origin+u.pathname.replace(/\/+$/,'');
    }
    const actions=Array.isArray(d.actions)?d.actions:[];
    if(actions.length>24||actions.some(a=>!a||!ID.test(a.id)||!text(a.label,20)||(a.text!==undefined&&typeof a.text!=='boolean')))throw Error('DEVICE_CONFIG');
    if(actions.length&&!endpoint)throw Error('DEVICE_CONFIG');
    const shortcuts=Array.isArray(d.shortcuts)?d.shortcuts:[];
    if(shortcuts.length>24||shortcuts.some(s=>!s||!text(s.name,60)||!text(s.label,20)||(s.id!==undefined&&!ID.test(s.id))||(s.text!==undefined&&typeof s.text!=='boolean')))throw Error('DEVICE_CONFIG');
    /* A shortcut without its own id gets s1, s2… by position, so the character can name it. Ids are unique per device across actions and shortcuts. */
    const shortcutIds=shortcuts.map((s,i)=>s.id||'s'+(i+1)),ids=[...actions.map(a=>a.id),...shortcutIds];
    if(new Set(ids).size!==ids.length)throw Error('DEVICE_CONFIG');
    devices.push(Object.freeze({id:d.id,name:d.name.trim(),kind:d.kind,dataTtlMs:d.dataTtlMs??DEFAULT_TTL[d.kind],inboundToken:d.inboundToken||null,endpoint,outboundToken:d.outboundToken||null,
      actions:actions.map(a=>Object.freeze({id:a.id,label:a.label.trim(),text:a.text===true})),
      shortcuts:shortcuts.map((s,i)=>Object.freeze({id:shortcutIds[i],name:s.name.trim(),label:s.label.trim(),text:s.text===true}))}));
  }
  return devices;
}

function publicView(d){
  const events=inbox.get(d.id)||[];
  const now=Date.now();const heartbeat=events.filter(e=>e.type==='status'&&['online','offline'].includes(e.text)&&e.at<=now).reduce((best,e)=>!best||e.at>best.at?e:best,null);const online=heartbeat&&now-heartbeat.at<=d.dataTtlMs?heartbeat.text:'unknown';return {id:d.id,name:d.name,kind:d.kind,registered:true,onlineStatus:online,dataTtlMs:d.dataTtlMs,inbound:!!d.inboundToken,actions:d.actions,shortcuts:d.shortcuts,lastEventAt:events.length?Math.max(...events.map(e=>e.at)):null};
}

export function validateEvent(body){
  if(!body||typeof body!=='object'||Array.isArray(body))throw Error('EVENT');
  if(Object.keys(body).some(k=>!['type','value','unit','text','at','eventId'].includes(k)))throw Error('EVENT');
  if(!EVENT_TYPES.includes(body.type))throw Error('EVENT');
  const out={type:body.type};
  if(body.value!==undefined){if(body.value===null||typeof body.value==='boolean'||typeof body.value==='object')throw Error('EVENT');const n=Number(body.value);if(!Number.isFinite(n)||Math.abs(n)>1e9)throw Error('EVENT');out.value=n}
  if(body.unit!==undefined){if(!text(body.unit,16))throw Error('EVENT');out.unit=body.unit.trim()}
  if(body.text!==undefined){if(!text(body.text,280))throw Error('EVENT');out.text=body.text.trim()}
  if(out.value===undefined&&out.text===undefined)throw Error('EVENT');
  const now=Date.now();let at=now;
  if(body.at!==undefined){const t=typeof body.at==='number'?body.at:Date.parse(body.at);if(!Number.isFinite(t)||t>now+300000||t<now-7*86400000)throw Error('EVENT');at=t}
  out.at=at;out.receivedAt=now;out.source='device';if(body.eventId!==undefined){if(!ID.test(body.eventId))throw Error('EVENT');out.eventId=body.eventId}const rule=RANGE[out.type];out.quality=rule&&out.value!==undefined&&(out.value<rule[0]||out.value>rule[1]||(out.unit&&!rule[2].includes(out.unit)))?'abnormal':'valid';return out;
}

async function readBody(request,max){
  const length=Number(request.headers.get('Content-Length')||0);if(length>max)throw Error('TOO_LARGE');
  const raw=await request.text();if(new TextEncoder().encode(raw).length>max)throw Error('TOO_LARGE');
  return raw?JSON.parse(raw):{};
}

/* Read at most max bytes of a device reply; the rest is dropped without being buffered. */
async function boundedText(response,max){const reader=response.body?.getReader();if(!reader)return '';const parts=[];let total=0;try{while(total<max){const {value,done}=await reader.read();if(done)break;parts.push(value);total+=value.byteLength}}finally{try{await reader.cancel()}catch{}}const bytes=new Uint8Array(Math.min(total,max));let at=0;for(const p of parts){const take=Math.min(p.byteLength,bytes.length-at);if(take<=0)break;bytes.set(p.subarray(0,take),at);at+=take}return new TextDecoder().decode(bytes)}

async function limited(env,request,kind){
  if(!env.CHAT_LIMITER||!env.RATE_SALT)return null;
  const ip=request.headers.get('CF-Connecting-IP')||'local';
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(env.RATE_SALT+':'+kind+':'+ip));
  const key=Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('');
  try{const r=await env.CHAT_LIMITER.getByName('chat-global').consume(key,'tools');return !!r.allowed}catch{return null}
}

async function actionDigest(value){
  const bytes=new TextEncoder().encode(JSON.stringify(value));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
}
// Public opaque target version, never an approval. Only the trusted verifier decides.
const actionVersion=(device,env)=>actionDigest([device.id,device.name,device.kind,device.endpoint,device.actions,device.outboundToken,env.DEVICE_ACTION_REVISION||'']);
export async function handleDevices(request,env,{fetchImpl=globalThis.fetch}={}){
  const url=new URL(request.url),path=url.pathname;
  const originalConfig=env.DEVICE_BRIDGE_JSON,originalRevision=env.DEVICE_ACTION_REVISION;
  let devices;try{devices=deviceConfig(env)}catch{return fail(503,'DEVICE_CONFIG','设备配置格式无效，请检查服务端 DEVICE_BRIDGE_JSON')}
  if(!devices)return fail(503,'DEVICES_DISABLED','服务端尚未启用设备接入');

  /* Inbound: device or Shortcut → Elyu. Authenticated by the device's own token, no app session needed. */
  const inbound=/^\/api\/devices\/inbound\/([a-z0-9][a-z0-9_-]{0,39})$/.exec(path);
  if(inbound){
    if(request.method!=='POST')return fail(405,'METHOD','请使用 POST');
    const device=devices.find(d=>d.id===inbound[1]);
    if(!device?.inboundToken)return fail(403,'DEVICE_AUTH','设备口令无效');
    const inboundLimit=await limited(env,request,'device-inbound');
    if(inboundLimit===null)return fail(503,'LIMITER_UNAVAILABLE','设备上报限流组件未配置或暂不可用');
    if(!inboundLimit)return fail(429,'DEVICE_RATE_LIMIT','设备上报过于频繁，请稍后重试');
    if(!safeEqual(request.headers.get('X-Device-Token')||'',device.inboundToken))return fail(403,'DEVICE_AUTH','设备口令无效');
    let event;try{event=validateEvent(await readBody(request,MAX_BODY))}catch(e){return e.message==='TOO_LARGE'?fail(413,'TOO_LARGE','事件内容过大'):fail(400,'EVENT_INVALID','事件格式无效：需要 type，以及 value 或 text')}
    let eventFingerprint=null;
    if(event.eventId){
      const ledger=env.CHAT_LIMITER?.getByName('chat-global');if(!ledger?.claimDeviceEvent)return fail(503,'DEVICE_EVENT_LEDGER_UNAVAILABLE','设备事件防重放服务不可用');
      const payload=JSON.stringify([event.type,event.value??null,event.unit??null,event.text??null]);const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(payload));const fingerprint=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
      let claim;try{claim=await ledger.claimDeviceEvent(device.id,event.eventId,fingerprint,event.at)}catch{return fail(503,'DEVICE_EVENT_LEDGER_UNAVAILABLE','设备事件防重放服务不可用')}
      if(!claim.claimed){
        if(claim.conflict)return fail(409,'EVENT_CONFLICT','事件编号已用于其他数据');
        if(claim.pending)return json(202,{ok:false,device:device.id,at:claim.at,pending:true,retry:true},{'Retry-After':'30'});
        return json(200,{ok:true,device:device.id,at:claim.at,duplicate:true});
      }
      eventFingerprint=fingerprint;
    }
    const list=inbox.get(device.id)||[];
    const alreadyInInbox=event.eventId&&list.some(item=>item.eventId===event.eventId);
    if(!alreadyInInbox){list.push(event);if(list.length>MAX_EVENTS)list.splice(0,list.length-MAX_EVENTS);inbox.set(device.id,list)}
    if(event.eventId){
      const ledger=env.CHAT_LIMITER.getByName('chat-global');
      try{await ledger.finishDeviceEvent(device.id,event.eventId,eventFingerprint)}catch{return fail(503,'DEVICE_EVENT_COMMIT_UNAVAILABLE','事件已接收但提交状态未确认，请设备稍后重试')}
    }
    return json(200,{ok:true,device:device.id,at:event.at});
  }

  /* Everything else is the app talking to the bridge: same origin and the feature access token. */
  if(!isAllowedOrigin(request,env))return fail(403,'BAD_ORIGIN','仅允许同域设备调用');
  const access=await checkFeatureAccessProtected(request,env);
  if(!access.configured)return fail(503,'ACCESS_CONFIG','请在服务端配置访问口令');
  if(access.limiterUnavailable)return fail(503,'ACCESS_LIMITER_UNAVAILABLE','访问保护暂不可用');
  if(access.rateLimited)return json(429,{error:{code:'ACCESS_RATE_LIMITED',message:'访问口令尝试次数过多，请稍后再试。'}},{'Retry-After':String(access.retryAfter)});
  if(!access.authorized)return fail(403,'ACCESS_DENIED','请先在设置填写有效的访问口令');

  if(path==='/api/devices'){
    if(request.method!=='GET')return fail(405,'METHOD','请使用 GET');
    return json(200,{devices:await Promise.all(devices.map(async d=>({...publicView(d),...(d.actions.length?{actionVersion:await actionVersion(d,env)}:{})})))});
  }
  const eventsPath=/^\/api\/devices\/events\/([a-z0-9][a-z0-9_-]{0,39})$/.exec(path);
  if(eventsPath){
    if(!['GET','DELETE'].includes(request.method))return fail(405,'METHOD','请使用 GET 或 DELETE');
    const id=eventsPath[1],since=Number(url.searchParams.get('since')||0);
    const device=devices.find(d=>d.id===id);if(!device)return fail(404,'DEVICE_UNKNOWN','未找到该设备');
    if(request.method==='DELETE'){const removed=(inbox.get(id)||[]).length;inbox.delete(id);return json(200,{ok:true,device:id,removed})}
    const events=(inbox.get(device.id)||[]).filter(e=>!Number.isFinite(since)||e.at>since).slice(-50);
    return json(200,{device:device.id,events});
  }
  if(path==='/api/devices/action-status'){
    if(request.method!=='GET')return fail(405,'METHOD','查询只接受 GET');
    const requestId=url.searchParams.get('requestId');
    if(!requestId||!ID.test(requestId))return fail(400,'INPUT','请求编号无效');
    try{
      const state=await env.CHAT_LIMITER.getByName('chat-global').readDeviceAction(requestId);
      return json(200,{ok:true,requestId,state:['received','succeeded','failed'].includes(state)?state:'unknown'});
    }catch{return fail(503,'DEVICE_LEDGER_UNAVAILABLE','暂时无法查询原单，未重发')}
  }
  if(path==='/api/devices/action'){
    if(request.method!=='POST')return fail(405,'METHOD','请使用 POST');
    let body;try{body=await readBody(request,2048)}catch{return fail(400,'INPUT','请求格式无效')}
    if(!body||Object.keys(body).some(k=>!['device','action','text','requestId','roleId','actionVersion'].includes(k)))return fail(400,'INPUT','请求字段无效');
    const device=devices.find(d=>d.id===body.device),action=device?.actions.find(a=>a.id===body.action);
    if(!device||!action||!device.endpoint)return fail(404,'ACTION_UNKNOWN','该设备没有这个动作');
    if(action.text&&!text(body.text,200))return fail(400,'INPUT','这个动作需要 1 到 200 字的内容');
    if(!action.text&&body.text!==undefined)return fail(400,'INPUT','这个动作不接受文字内容');
    if(typeof body.requestId!=='string'||!ID.test(body.requestId))return fail(400,'INPUT','请求编号无效');
    const actionLimit=await limited(env,request,'device-action');
    if(actionLimit===null)return fail(503,'LIMITER_UNAVAILABLE','设备动作限流组件未配置或暂不可用');
    if(!actionLimit)return fail(429,'LIMIT','设备动作调用太频繁，请稍后再试');
    const authorizer=env.DEVICE_ACTION_AUTHORIZER;
    if(typeof authorizer?.authorize!=='function')return fail(503,'DEVICE_CONFIRMATION_UNAVAILABLE','未配置可信服务端确认，未发送指令');
    const version=await actionVersion(device,env);
    const roleId=body.roleId??null;
    if(roleId!==null&&(typeof roleId!=='string'||!/^[A-Za-z0-9_:-]{1,100}$/.test(roleId)))return fail(400,'INPUT','角色标识无效');
    if((roleId!==null||body.actionVersion!==undefined)&&body.actionVersion!==version)return fail(409,'DEVICE_CHANGED','设备配置已变化，未发送，请重新确认');
    const approval=Object.freeze({device:device.id,action:action.id,requestId:body.requestId,text:action.text?body.text.trim():null,roleId,actionVersion:version});
    const expires=Date.now()+6000;
    let timeout;
    try{if(await Promise.race([authorizer.authorize(request,approval),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error("approval timeout")),6000)})])!==true)return fail(403,'DEVICE_CONFIRMATION_REQUIRED','设备动作未获服务端确认，未发送')}
    catch{return fail(503,'DEVICE_CONFIRMATION_UNAVAILABLE','服务端确认不可用，未发送')}
    finally{clearTimeout(timeout)}
    const current=()=>!request.signal?.aborted&&Date.now()<expires&&env.DEVICE_ACTION_AUTHORIZER===authorizer&&env.DEVICES_ENABLED==='true'&&env.DEVICE_BRIDGE_JSON===originalConfig&&env.DEVICE_ACTION_REVISION===originalRevision;
    if(!current())return fail(409,'DEVICE_CHANGED','确认过期或配置已变化，未发送');
    const ledger=env.CHAT_LIMITER?.getByName('chat-global');if(!ledger?.claimDeviceAction||!ledger?.finishDeviceAction)return fail(503,'DEVICE_LEDGER_UNAVAILABLE','设备动作防重复服务不可用，未发送');
    const fingerprint=await actionDigest(approval);
    // A legacy fingerprint never proves the role or target version. Report unknown; never dispatch again.
    const legacy=await actionDigest([approval.device,approval.action,approval.text||'']);
    let claim;try{claim=await ledger.claimDeviceAction(body.requestId,fingerprint,legacy)}catch{return fail(503,'DEVICE_LEDGER_UNAVAILABLE','设备动作防重复服务不可用，未发送')}
    if(!claim.claimed){if(claim.conflict)return fail(409,'ACTION_ID_CONFLICT','请求编号已用于其他动作');return json(200,{ok:true,device:device.id,action:action.id,requestId:body.requestId,state:claim.state==='sending'?'unknown':claim.state,duplicate:true,message:claim.state==='sending'||claim.state==='unknown'?'此前请求结果未知，请检查设备；不会自动重试':'此前请求已记录，不会重复执行'});}
    const entry={device:device.id,action:action.id,requestId:body.requestId,textLength:action.text?body.text.trim().length:0,confirm:'authorizer'};
    const log=state=>actionLog(env,{...entry,at:new Date().toISOString(),state});

    if(!current()){
      try{await ledger.finishDeviceAction(body.requestId,'unknown')}catch{}
      return fail(409,'DEVICE_CHANGED','确认过期或配置已变化，未发送');
    }
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);
    try{
      log('sending');
      const upstream=await fetchImpl(device.endpoint+'/elyu/action',{method:'POST',redirect:'error',signal:controller.signal,
        headers:{'Content-Type':'application/json','Authorization':'Bearer '+device.outboundToken},
        body:JSON.stringify({action:action.id,...(action.text?{text:body.text.trim()}:{}),requestId:body.requestId})});
      const raw=await boundedText(upstream,4096);
      if(!upstream.ok){log('unknown');await ledger.finishDeviceAction(body.requestId,'unknown');return fail(502,'DEVICE_UNCERTAIN','设备返回错误，动作是否执行未知；不会自动重试')}
      let reply=null,state='received';try{const v=JSON.parse(raw);if(v?.requestId!==undefined&&v.requestId!==body.requestId)state='unknown';if((v?.requestId===undefined||v?.requestId===body.requestId)&&typeof v?.message==='string')reply=v.message.slice(0,200);if(v?.requestId===body.requestId&&v.status==='succeeded')state='succeeded';else if(v?.requestId===body.requestId&&v.status==='failed')state='failed'}catch{}
      log(state);await ledger.finishDeviceAction(body.requestId,state);return json(200,{ok:true,device:device.id,action:action.id,requestId:body.requestId,state,...(reply?{message:reply}:{})});
    }catch(e){log('unknown');try{await ledger.finishDeviceAction(body.requestId,'unknown')}catch{}return fail(504,'DEVICE_UNCERTAIN','请求未获得明确回执，动作是否执行未知；请先检查设备，系统不会自动重试')}
    finally{clearTimeout(timer)}
  }
  return fail(404,'NOT_FOUND','未知的设备接口');
}
