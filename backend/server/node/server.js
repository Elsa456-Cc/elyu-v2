import http from 'node:http';import fs from 'node:fs';import fsp from 'node:fs/promises';import path from 'node:path';import {Readable} from 'node:stream';import {pipeline} from 'node:stream/promises';import {isIP} from 'node:net';
import handler from '../../src/handler.js';import {APP_VERSION} from '../../src/feedback.js';import {siteGateConfig,checkSiteGate} from '../../src/site-gate.js';import {createRuntime} from './runtime.js';
import {createLocalOwnerHttpBinding} from './local-owner-http.js';
import {prepareReservedManagement} from '../../src/tool-control-admission.js';

// 来源 IP：只有直连方是受信代理时才看 X-Forwarded-For，并且从右往左取第一个不受信的地址。
// 最左边的地址是请求方自己写的，可以伪造；右边的才是受信代理追加的。
export function normalizeIp(value){const v=String(value||'').trim();return v.toLowerCase().startsWith('::ffff:')&&isIP(v.slice(7))===4?v.slice(7):v}
// TRUSTED_PROXY_IPS 的每一项可以是精确 IP，也可以是 IPv4 网段（如 172.18.0.0/16）。Docker 入口会自动把容器所在的网段加进来，
// 这样随包的 Caddy 转发过来的请求按真实访客区分，而不是所有人共用 Caddy 的容器地址。
function ipv4Number(ip){const p=ip.split('.').map(Number);return ((p[0]<<24)>>>0)+(p[1]<<16)+(p[2]<<8)+p[3]}
export function trustedProxies(list){const exact=new Set(),nets=[];for(const raw of String(list||'').split(',')){const item=raw.trim();if(!item)continue;const m=/^([0-9.]+)\/(\d{1,2})$/.exec(item);if(m){const bits=Number(m[2]);if(isIP(m[1])!==4||bits>32)continue;const mask=bits===0?0:(0xffffffff<<(32-bits))>>>0;nets.push([(ipv4Number(m[1])&mask)>>>0,mask]);continue}const ip=normalizeIp(item);if(isIP(ip))exact.add(ip)}return {has(value){const ip=normalizeIp(value);if(exact.has(ip))return true;if(isIP(ip)!==4||!nets.length)return false;const n=ipv4Number(ip);return nets.some(([net,mask])=>((n&mask)>>>0)===net)}}}
export function clientIp(peer,forwardedHeader,trusted){const self=normalizeIp(peer)||'unknown';if(!trusted.has(self))return self;const chain=String(forwardedHeader||'').split(',').map(normalizeIp).filter(Boolean);for(let i=chain.length-1;i>=0;i--){if(!isIP(chain[i]))return self;if(!trusted.has(chain[i]))return chain[i]}return self}

const MIME={'.html':'text/html; charset=utf-8','.js':'application/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.webmanifest':'application/manifest+json','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.ico':'image/x-icon','.ttf':'font/ttf','.woff':'font/woff','.woff2':'font/woff2','.mp3':'audio/mpeg','.wav':'audio/wav','.ogg':'audio/ogg','.mp4':'video/mp4','.webm':'video/webm'};
function staticAssets(publicDir){const root=fs.realpathSync(publicDir);return {async fetch(request){if(!['GET','HEAD'].includes(request.method))return new Response('Method not allowed',{status:405});try{const pathname=decodeURIComponent(new URL(request.url).pathname);if(pathname.includes('\\')||pathname.includes('\0')||pathname.split('/').some(p=>p.startsWith('.')))return new Response('Not found',{status:404});const candidate=await fsp.realpath(path.resolve(root,'.'+(pathname==='/'?'/index.html':pathname)));if(!candidate.startsWith(root+path.sep))return new Response('Not found',{status:404});const type=MIME[path.extname(candidate).toLowerCase()];if(!type||!(await fsp.stat(candidate)).isFile())return new Response('Not found',{status:404});const size=(await fsp.stat(candidate)).size;let start=0,end=size-1,status=200;const headers={'Content-Type':type,'Cache-Control':'no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin','X-Frame-Options':'DENY','Content-Security-Policy':"frame-ancestors 'none'",'Accept-Ranges':'bytes'};const range=request.headers.get('Range');if(range){const m=/^bytes=(\d*)-(\d*)$/.exec(range);if(!m||(!m[1]&&!m[2]))return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+size}});if(m[1]){start=Number(m[1]);end=m[2]?Math.min(Number(m[2]),end):end}else start=Math.max(0,size-Number(m[2]));if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=size)return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+size}});status=206;headers['Content-Range']='bytes '+start+'-'+end+'/'+size}headers['Content-Length']=String(Math.max(0,end-start+1));return new Response(request.method==='HEAD'||!size?null:Readable.toWeb(fs.createReadStream(candidate,{start,end})),{status,headers})}catch{return new Response('Not found',{status:404})}}}}
function failure(res,status,code){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','Connection':'close'});res.end(JSON.stringify({error:{code,message:status===413?'请求内容过大':status===408?'读取请求超时':'请求未完成，请检查服务状态'}}))}
// 自部署者换的图标、启动图和应用名放在数据目录的 branding 文件夹里（见 docs/使用说明/主屏幕网页版与换图标.md），升级替换程序目录时不会丢。
// 只认这几样：icons/ 和 splash/ 下的 PNG，以及 app.json 里的 name / short_name（改主屏幕名字、标签页标题和 manifest）。
const BRAND_FILE=/^\/(?:icons|splash)\/[a-z0-9-]{1,40}\.png$/;
const escapeHtml=v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
export function brandingNames(text){let data;try{data=JSON.parse(text)}catch{return null}if(!data||typeof data!=='object')return null;const clean=(v,max)=>{if(typeof v!=='string')return '';const t=v.normalize('NFC').replace(/[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g,'').trim();return t&&[...t].length<=max?t:''};const name=clean(data.name,40),short=clean(data.short_name,20)||(name&&[...name].length<=20?name:'');return name||short?{name:name||short,short_name:short||[...name].slice(0,20).join('')}:null}
export function assetHandler(publicDir,{brandingDir}={}){const base=staticAssets(publicDir);if(!brandingDir)return base;let brand=null;
 const brandAssets=()=>{if(brand)return brand;try{if(fs.statSync(brandingDir).isDirectory())brand=staticAssets(brandingDir)}catch{}return brand};
 const names=async()=>{try{return brandingNames(await fsp.readFile(path.join(brandingDir,'app.json'),'utf8'))}catch{return null}};
 return {async fetch(request){if(!['GET','HEAD'].includes(request.method))return base.fetch(request);let pathname;try{pathname=decodeURIComponent(new URL(request.url).pathname)}catch{return base.fetch(request)}
  if(BRAND_FILE.test(pathname)){const own=brandAssets();if(own){const r=await own.fetch(request);if(r.status!==404)return r}return base.fetch(request)}
  if(pathname==='/manifest.webmanifest'||pathname==='/'||pathname==='/index.html'){const n=await names();if(!n)return base.fetch(request);
   const r=await base.fetch(new Request(request.url,{method:'GET'}));if(!r.ok)return r;let body=await r.text();
   if(pathname==='/manifest.webmanifest'){const m=JSON.parse(body);m.name=n.name;m.short_name=n.short_name;body=JSON.stringify(m,null,2)}
   else body=body.replace('<title>Elyu</title>','<title>'+escapeHtml(n.name)+'</title>').replace('<meta name="apple-mobile-web-app-title" content="Elyu">','<meta name="apple-mobile-web-app-title" content="'+escapeHtml(n.short_name)+'">');
   const headers=new Headers(r.headers);headers.delete('Accept-Ranges');headers.delete('Content-Range');const bytes=Buffer.from(body);headers.set('Content-Length',String(bytes.length));return new Response(request.method==='HEAD'?null:bytes,{status:200,headers})}
  return base.fetch(request)}}}
// Per Node server: only tool execution POSTs share these four slots. Not a per-user quota.
const TOOL_POST_CAPACITY=4;
const TOTAL_ACTIVE=32,CONTROL_CAPACITY=2;
export async function startServer({config={},host='127.0.0.1',port=8787,dataDir,publicDir,backendOnly=false,apiOnly=false,startScheduler=true,logger=console,localChat=null,localOwnerHost=null,localOwnerScopeHost}={}){
 const deployment=config.ELYU_DEPLOYMENT_MODE==='true';
 const loopback=value=>['127.0.0.1','::1'].includes(normalizeIp(value));
 if(!deployment && !loopback(host) && host!=='localhost') throw Error('DEVELOPMENT_LOOPBACK_REQUIRED');
 const gateConfig=siteGateConfig(config),gateFailures=new Map(),proxies=trustedProxies(config.TRUSTED_PROXY_IPS);
 if(localChat&&(deployment||!gateConfig||host!=='127.0.0.1'||config.PUBLIC_ORIGIN))throw Error('LOCAL_CHAT_FIXTURE_LOOPBACK_BASIC_REQUIRED');
 if(localOwnerHost&&(deployment||localChat||!gateConfig||host!=='127.0.0.1'||config.PUBLIC_ORIGIN))throw Error('LOCAL_OWNER_BINDING_LOOPBACK_REQUIRED');
 const localOwner=localOwnerHost?createLocalOwnerHttpBinding(localOwnerHost):null;
 // Explicit private embedding only. The HTTP account binding and scope host
 // share the same durable-device runtime; no grant route is created here.
 // The persisted installation's current verified host state also fences scopes.
 let scopedOwnerOptions;
 if(localOwnerScopeHost!==undefined){
  const verifiedDevice=localOwner?.runtimeOptions.localOwnerDeviceCredentials;
  if(!localOwner||!verifiedDevice||typeof verifiedDevice.isOpen!=='function'||
     !['isOpen','resolveScopeApproval','hasCurrentScope','onAuthorityChange'].every(k=>typeof localOwnerScopeHost?.[k]==='function'))
   throw Error('LOCAL_OWNER_SCOPE_COMPOSITION_REQUIRED');
  const hostOpen=()=>verifiedDevice.isOpen()===true&&localOwnerScopeHost.isOpen()===true;
  scopedOwnerOptions=Object.freeze({isOpen:hostOpen,
   resolveScopeApproval:(...args)=>hostOpen()?localOwnerScopeHost.resolveScopeApproval(...args):null,
   hasCurrentScope:(...args)=>hostOpen()&&localOwnerScopeHost.hasCurrentScope(...args)===true,
   onAuthorityChange:()=>localOwnerScopeHost.onAuthorityChange()});
 }

 const publicOrigin=config.PUBLIC_ORIGIN?new URL(config.PUBLIC_ORIGIN):null;if(publicOrigin&&(publicOrigin.username||publicOrigin.password||publicOrigin.search||publicOrigin.hash||publicOrigin.pathname!=='/'||!['https:','http:'].includes(publicOrigin.protocol)))throw Error('PUBLIC_ORIGIN must be an HTTP(S) origin');
 if(deployment && publicOrigin?.protocol!=='https:')throw Error('DEPLOYMENT_HTTPS_ORIGIN_REQUIRED');
 if(backendOnly && (startScheduler || localChat || deployment || host!=='127.0.0.1')) throw Error('BACKEND_REVIEW_ONLY');
 // Asset-free compatibility entrance is explicitly loopback-only. It cannot be composed
 // with owner-local fixtures or deployment mode and has no static files or scheduler.
 if(apiOnly&&(backendOnly||startScheduler||localChat||localOwnerHost||localOwnerScopeHost!==undefined||deployment||host!=='127.0.0.1'||config.PUBLIC_ORIGIN||publicDir)) throw Error('API_ONLY_LOCAL_REQUIRED');
 const assets=backendOnly ? null : apiOnly ? {async fetch(request){
  const p=new URL(request.url).pathname;
  if(p==='/'&&['GET','HEAD'].includes(request.method)){
   return new Response(request.method==='HEAD'?null:JSON.stringify({service:'ELYU',version:APP_VERSION,mode:'compatibility-local'}),{status:200,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}});
  }
  return new Response(JSON.stringify({error:{code:'NOT_FOUND',message:'接口不存在'}}),{status:404,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}});
 }} : assetHandler(publicDir,{brandingDir:dataDir?path.join(dataDir,'branding'):undefined});const runtime=createRuntime(config,{dataDir,logger,...localOwner?.runtimeOptions,...(scopedOwnerOptions?{localOwnerChatScope:scopedOwnerOptions}:{})});runtime.env.ASSETS=assets;let ordinary=0,control=0,activeToolPosts=0;
 const hasReserve=!!gateConfig&&runtime.hasControlOwner&&runtime.env.TOOLS_ENABLED==='true'&&typeof runtime.env.FEATURE_ACCESS_TOKEN==='string'&&runtime.env.FEATURE_ACCESS_TOKEN.length>=16&&typeof runtime.env.RATE_SALT==='string'&&runtime.env.RATE_SALT.length>=16;
 const server=http.createServer(async(req,res)=>{
 const reserve=hasReserve&&ordinary>=TOTAL_ACTIVE-CONTROL_CAPACITY&&req.method==='POST'&&req.url==='/api/tools/permissions';
 if(ordinary+control>=TOTAL_ACTIVE||reserve&&control>=CONTROL_CAPACITY||!reserve&&ordinary>=(hasReserve?TOTAL_ACTIVE-CONTROL_CAPACITY:TOTAL_ACTIVE)){req.resume();return failure(res,503,'BUSY')}
 if(reserve)control++;else ordinary++;
 const requestAbort=new AbortController(),disconnect=()=>{if(!res.writableFinished)requestAbort.abort()};res.on('close',disconnect);let deadline,bodyTimer,holdsToolSlot=false,controlPrepared;try{
 const localPort=server.address().port,authority=req.headers.host||'';
 if(req.url==='/_healthz'&&['GET','HEAD'].includes(req.method)&&['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)){
   const ready=runtime.ready();req.resume();res.writeHead(ready?200:503,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(req.method==='HEAD'?undefined:JSON.stringify({status:ready?'ok':'unavailable'}));return;
 }
 if(backendOnly && (!localOwner || !req.url?.startsWith('/api/owner-local/'))){req.resume();return failure(res,404,'NOT_FOUND')}
 const peer=req.socket.remoteAddress||'unknown',trusted=proxies;
 if(deployment && (!trusted.has(peer) || req.headers['x-forwarded-proto']!=='https')){req.resume();return failure(res,403,'HTTPS_PROXY_REQUIRED')}
 if(!deployment && !loopback(peer)){req.resume();return failure(res,403,'DEVELOPMENT_LOOPBACK_REQUIRED')}
 const ip=clientIp(peer,req.headers['x-forwarded-for'],trusted);
 if(gateConfig){const denied=await checkSiteGate(gateConfig,req.headers.authorization,ip,gateFailures);if(denied){req.resume();res.writeHead(denied.status,{...denied.headers,'Connection':'close'});res.end(req.method==='HEAD'?undefined:denied.body);return}}
 const localAllowed=[`localhost:${localPort}`,`127.0.0.1:${localPort}`,`[::1]:${localPort}`];if(publicOrigin?authority!==publicOrigin.host:!localAllowed.includes(authority)){req.resume();return failure(res,403,'BAD_HOST')}
 if(!req.url?.startsWith('/')||req.url.startsWith('//')){req.resume();return failure(res,400,'BAD_URL')}
 const origin=publicOrigin?.origin||'http://'+authority,url=new URL(req.url,origin);if(url.origin!==origin){req.resume();return failure(res,400,'BAD_URL')}
 if(localChat&&url.pathname.startsWith('/api/')&&!url.pathname.startsWith('/api/web04zm/')){req.resume();return failure(res,404,'NOT_FOUND')}
 const headers=new Headers();for(const [k,v] of Object.entries(req.headers))if(v!==undefined&&!['host','connection','transfer-encoding','cf-connecting-ip','x-forwarded-for','x-forwarded-proto','forwarded'].includes(k))headers.set(k,Array.isArray(v)?v.join(','):v);
 headers.set('CF-Connecting-IP',ip);
 const limit=localOwner&&url.pathname.startsWith('/api/owner-local/')?4096:reserve?16384:url.pathname==='/api/transcribe'?2*1024*1024: url.pathname==='/api/vision'?1218000:url.pathname==='/api/sticker/tag'||url.pathname==='/api/avatar/describe'?318000:url.pathname==='/api/proactive/sync'||url.pathname==='/api/proactive/register'?400000:96000;
 if(Number(req.headers['content-length']||0)>limit){req.resume();return failure(res,413,'TOO_LARGE')}
 if(reserve){
  controlPrepared=await prepareReservedManagement({url,headers,signal:requestAbort.signal,env:runtime.env,verifyOwner:key=>runtime.verifyControlOwner(key)});
  if(res.destroyed)return;
  if(!controlPrepared.ok){req.resume();return failure(res,controlPrepared.status,controlPrepared.code)}
 }
 // Reserve after proxy/site/host/size checks, before buffering. Permission management remains available.
 if(req.method==='POST'&&url.pathname==='/api/tools'){
   if(activeToolPosts>=TOOL_POST_CAPACITY){req.resume();return failure(res,503,'BUSY')}
   activeToolPosts++;holdsToolSlot=true;
 }
 const chunks=[];let bytes=0;const timeout=new Promise((_,reject)=>{bodyTimer=setTimeout(()=>reject(Object.assign(Error('timeout'),{status:408})),15000);bodyTimer.unref()});
 await Promise.race([(async()=>{for await(const chunk of req){bytes+=chunk.length;if(bytes>limit)throw Object.assign(Error('size'),{status:413});chunks.push(chunk)}})(),timeout]);clearTimeout(bodyTimer);
 if(['GET','HEAD'].includes(req.method)&&bytes)return failure(res,400,'BAD_BODY');
 const request=reserve?controlPrepared.build(Buffer.concat(chunks)):new Request(url,{method:req.method,headers,signal:requestAbort.signal,...(!['GET','HEAD'].includes(req.method)&&bytes?{body:Buffer.concat(chunks)}:{})});
 if(!request){if(!res.destroyed)return failure(res,403,'CONTROL_PERMISSION_DENIED');return;}
 if(backendOnly && !new URL(request.url).pathname.startsWith('/api/owner-local/'))return failure(res,404,'NOT_FOUND');
 const result=backendOnly ? await localOwner.fetch(request,runtime.localProductOwnerAccount) : (await localOwner?.fetch(request,runtime.localProductOwnerAccount))??(await localChat?.fetch(request))??await handler.fetch(request,runtime.env);if(res.destroyed)return;res.writeHead(result.status,Object.fromEntries(result.headers));if(result.body&&req.method!=='HEAD')await pipeline(Readable.fromWeb(result.body),res);else res.end();
 }catch(e){if(!res.headersSent&&!res.destroyed)failure(res,e.status||500,e.status===413?'TOO_LARGE':e.status===408?'BODY_TIMEOUT':'SERVER_ERROR');else res.destroy();logger.error('Elyu request failed (details withheld)')}finally{res.removeListener('close',disconnect);requestAbort.abort();clearTimeout(deadline);clearTimeout(bodyTimer);if(holdsToolSlot)activeToolPosts--;if(reserve)control--;else ordinary--}
 });
 server.maxConnections=64;server.headersTimeout=20000;server.requestTimeout=60000;server.keepAliveTimeout=5000;
 try{await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,resolve)})}catch(e){await runtime.close();throw e}
 let timer;if(startScheduler){timer=setInterval(()=>runtime.tick().catch(()=>logger.error('Elyu scheduler failed (details withheld)')),60000);timer.unref()}
 let closing;return {server,runtime,
  ...(scopedOwnerOptions?{observeLocalOwnerRole(token,roleId,signal){
   if(closing||runtime.ready()!==true||scopedOwnerOptions.isOpen()!==true)return null;
   return localOwner.observeRole(runtime.localProductOwnerAccount,`http://127.0.0.1:${server.address().port}`,token,roleId,signal)
  }}:{}),url:`http://127.0.0.1:${server.address().port}`,close(){return closing??=(async()=>{clearInterval(timer);await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));await runtime.close()})()}};
}
