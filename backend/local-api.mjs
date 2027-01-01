import {replay} from './protocol/replay.mjs';
import {readConfig} from './protocol/adapters.mjs';
import {randomUUID} from 'node:crypto';
import {chatInput,events,receipt} from './protocol/adapters.mjs';
import {validate,routes} from './protocol/contracts.mjs';
import {openLedger} from './live/ledger.mjs';
import {liveChat} from './live/deepseek.mjs';
import {createServer} from 'node:http';
import {homedir} from 'node:os';
import {join} from 'node:path';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as wait} from 'node:timers/promises';
import {canonicalDevicePublicKey} from './server/node/owner-device-credentials.js';
import {createRuntime} from './server/node/runtime.js';
export function startLocal({live=null,transport=fetch}={}){
process.umask(0o077);
const host='127.0.0.1',port=Number(process.env.ELYU_LOCAL_PORT??8787),origin='http://127.0.0.1:5173';
if(!Number.isInteger(port)||port<1024||port>65535)throw Error('INVALID_LOCAL_PORT');
const [key,windowId]=process.argv.slice(2);
if(!canonicalDevicePublicKey(key)||windowId!=='first-chat')
 throw Error('Usage: node dev-api.mjs APPROVED_DEVICE_PUBLIC_KEY first-chat');
const replayConfig=process.env.ELYU_REPLAY_FILE?readConfig(fs.readFileSync(process.env.ELYU_REPLAY_FILE,'utf8')):null;
if(replayConfig&&(live||!replayConfig.ELYU_PROVIDER))throw Error('PROVIDER_REQUIRED');
const root=join(homedir(),'.elyu-selfhost'),dataDir=join(root,'data'),dbPath=join(dataDir,'owner-domain.sqlite');
for(const path of [root,dataDir,join(root,'scope.json'),dbPath]){
 const st=fs.lstatSync(path);
 if(st.uid!==process.getuid()||(st.mode&0o077)||fs.realpathSync(path)!==path||
 (path===root||path===dataDir?!st.isDirectory():!st.isFile()||st.nlink!==1))throw Error('PRIVATE_ACCOUNT_REQUIRED');
}
const scope=Object.freeze(JSON.parse(fs.readFileSync(join(root,'scope.json'),'utf8')));
if(scope.roleId!=='default'||Object.keys(scope).length!==3)throw Error('LOCAL_SCOPE_REQUIRED');
let running=true,active=null,loginBusy=false,streaming=false;
const frames=new WeakMap();
const issue=(action,value)=>{const frame=Object.freeze({});frames.set(frame,{action,value});return frame};
const resolve=(frame,action)=>running&&frames.get(frame)?.action===action?frames.get(frame).value:null;
const isOpen=()=>running;
const runtime=createRuntime({AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false'},{
 dataDir,enableLocalOwnerClaimCodes:true,enableLocalOwnerRecoveryCodes:true,enableLocalProductSessions:true,
 resolveLocalAdministrator:()=>null,resolveLocalDeviceHandoff:()=>null,
 resolveLocalOwnerHandoff:(frame,action,intent)=>intent===null?resolve(frame,action):null,
 localOwnerDeviceCredentials:{isOpen,resolveDeviceApproval:resolve},
 localOwnerChatScope:{isOpen,resolveScopeApproval:resolve,onAuthorityChange(){},
  hasCurrentScope:b=>!!active?.binding&&Object.keys(active.binding).every(k=>active.binding[k]===b[k])}
});
const ledger=live?openLedger(join(dataDir,'deepseek-cny.sqlite'),live.cap):null;
let paidAbort;
const owner=runtime.localProductOwnerAccount,devices=runtime.localOwnerDeviceCredentials,chat=runtime.localOwnerChatScope;
const accountFrame=action=>issue(action,scope);
const current=s=>running&&s===active&&owner.sessionStatus(accountFrame('sessionStatus'),s.token).status==='SESSION_ACTIVE';
function knownDevice(identity){
 const db=new DatabaseSync(dbPath,{readOnly:true});
 try{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_device_credentials_v1'").get())return null;
  return db.prepare("SELECT device_id FROM owner_device_credentials_v1 WHERE domain_id=? AND deployment_id=? AND owner_id=? AND public_key=? AND state='ACTIVE'").get(identity.domainId,identity.deploymentId,identity.ownerId,key)?.device_id;
 }finally{db.close()}
}
function terminate(){
 paidAbort?.abort();
 if(!active)return true;
 const s=active;
 if(s.binding&&s.deviceToken)chat.revoke(issue('revoke',s.binding),s.token,s.deviceToken);
 active=null;
 return owner.logout(accountFrame('logout'),s.token).status==='SESSION_CLOSED';
}
function challenge(s){
 const id=knownDevice(s.identity),action=id?'lease':'enroll';
 const frame=issue(action,{...s.identity,...(id?{deviceId:id}:{publicKey:key})});
 const result=devices.begin(frame,s.token,action);
 if(result.status!=='PROOF_REQUIRED')return null;
 s.pending={frame,action,id:result.challengeId};
 return {action,challenge:result.challenge,challengeId:result.challengeId};
}
function finish(s,p,signature){
 const r=devices.finish(p.frame,s.token,p.id,signature);
 if(r.status==='BOUND')return challenge(s);
 if(r.status!=='DEVICE_LEASE_ACTIVE')return null;
 const b=Object.freeze({...s.identity,roleId:scope.roleId,deviceId:r.device.deviceId,conversationId:windowId});
 s.binding=b;s.deviceToken=r.deviceToken;
 const grant=chat.grant(issue('grant',b),s.token,s.deviceToken);
 if(grant.status!=='GRANTED')return null;
 s.credential=grant.credential;
 return {status:'READY',conversationId:windowId};
}
function leaseFor(s){
 const req=new Request('http://127.0.0.1/api/chat',{headers:{'X-ELYU-Session':s.deviceToken,'X-ELYU-Chat-Grant':s.credential}});
 return chat.authority.authorize(chat.frameForRequest(req),{role:scope.roleId,conversation:windowId});
}
async function* synthetic(message,signal){
 yield '模拟服务已收到';
 await wait(160,undefined,{signal});yield String([...message].length);
 await wait(160,undefined,{signal});yield ' 个字符。';
}
async function stream(s,message,res,version){
 const lease=leaseFor(s);
 const live=()=>!res.destroyed&&current(s)&&chat.authority.isCurrent(lease);
 if(!lease||!live())return false;
 streaming=true;
 const requestId=randomUUID(),emit=events(requestId);
 const abort=new AbortController();
 res.once('close',()=>abort.abort());
 try{
  res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'});
  if(version&&replayConfig){
   const options={requestId,signal:abort.signal,current:live};
   for await(const packet of replay(replayConfig,message,synthetic(message,abort.signal),options)){
    if(!live())break;
    res.write(packet);
   }
   res.end();return true;
  }
  if(version)res.write(emit('start'));
  for await(const text of synthetic(message,abort.signal)){
   if(!live()){res.end();return true}
   res.write(version?emit('delta',{text}):'event: delta\ndata: '+JSON.stringify({text,source:'mock'})+'\n\n');
  }
  if(live())res.write(version?emit('done',{receipt:receipt(requestId,'mock',null)}):'event: done\ndata: {"source":"mock"}\n\n');
  res.end();return true;
 }catch(error){
  if(version&&live()&&res.headersSent){res.end(emit('error',{code:'STREAM_FAILED'}));return true}
  throw error;
 }finally{streaming=false}
}
const paths=new Set(routes.filter(([method])=>method==='POST').map(([,path])=>path));
async function route(req,res){
 const send=(status,data)=>{
  if(status===503&&req.url==='/_healthz')validate('Health',data);
  else if(status>=400)validate('ErrorBody',data);
  else validate(routes.find(([,path])=>path===req.url)[3],data);
  res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data))};
 const fail=(status,code)=>send(status,{error:{code}});
 const path=req.url;
 res.setHeader('Cache-Control','no-store');res.setHeader('Vary','Origin');
 if(req.headers.host!==host+':'+port)return fail(403,'HOST');
 if(req.headers.origin===origin)res.setHeader('Access-Control-Allow-Origin',origin);
 if(req.method==='GET'&&path==='/_healthz'){
  const ok=running&&runtime.ready();
  return send(ok?200:503,{status:ok?'ok':'unavailable',source:live?'provider':'mock'});
 }
 if(req.headers.origin!==origin)return fail(403,'ORIGIN');
 if(!paths.has(path))return fail(404,'NOT_FOUND');
 if(req.method==='OPTIONS'){
  res.writeHead(204,{'Access-Control-Allow-Methods':'POST','Access-Control-Allow-Headers':'Content-Type, Authorization'});return res.end()
 }
 if(req.method!=='POST')return fail(405,'POST_REQUIRED');
 if(req.headers['content-type']?.split(';')[0]!=='application/json')return fail(415,'JSON_REQUIRED');
 let bytes=0,parts=[];
 for await(const chunk of req){bytes+=chunk.length;if(bytes>8192)return fail(413,'TOO_LARGE');parts.push(chunk)}
 let body;try{body=JSON.parse(Buffer.concat(parts).toString())}catch{return fail(400,'BAD_JSON')}
 const valid=name=>{try{validate(name,body);return true}catch{return false}};
 if(path==='/api/owner-local/sign-in'){
  if(!valid('Login'))return fail(400,'PASSWORD_REQUIRED');
  if(loginBusy)return fail(429,'BUSY');
  let attempt;try{attempt=owner.beginAuthAttempt(req.socket.remoteAddress)}catch{return fail(503,'UNAVAILABLE')}
  if(!attempt?.allowed){if(!attempt||attempt.allowed!==false)return fail(503,'UNAVAILABLE');res.setHeader('Retry-After',String(attempt.retryAfter));return fail(429,'BUSY')}
  loginBusy=true;let proofVerified=false;
  try{
   const login=await owner.signIn(accountFrame('signIn'),body.password);
   if(!login.sessionToken)return fail(401,'LOGIN_REQUIRED');
   proofVerified=true;
   if(!running||res.destroyed||login.recoverySaveStatus!=='SAVED_CONFIRMED'){
    owner.logout(accountFrame('logout'),login.sessionToken);return fail(409,'CHECK_RECOVERY')
   }
   terminate();
   const {domainId,deploymentId,ownerId}=login.observation;
   const s=active={token:login.sessionToken,identity:{domainId,deploymentId,ownerId}};
   const next=challenge(s);
   if(!next){terminate();return fail(409,'DEVICE_UNAVAILABLE')}
   return send(200,{sessionToken:s.token,...next});
  }finally{loginBusy=false;try{attempt.finish(proofVerified)}catch{/* Keep the conservative reservation until expiry. */}}
 }
 const s=active;
 if(!s||req.headers.authorization!=='Bearer '+s.token||!current(s))return fail(401,'LOGIN_REQUIRED');
 if(path==='/api/owner-local/logout'&&!valid('Logout'))return fail(400,'EMPTY_OBJECT_REQUIRED');
 if(path==='/api/owner-local/logout')return terminate()?send(200,{status:'SESSION_CLOSED'}):fail(409,'CLOSE_UNCONFIRMED');
 if(path==='/api/device/renew'){
  if(!valid('RenewalRequest'))return fail(400,'EMPTY_OBJECT_REQUIRED');
  if(streaming)return fail(409,'IN_PROGRESS');
  if(!s.credential||!chat.authority.isCurrent(leaseFor(s))||knownDevice(s.identity)!==s.binding.deviceId)
   return fail(403,'SCOPE_UNAVAILABLE');
  const now=performance.now();
  if(s.lastRenew!==undefined&&now-s.lastRenew<10000)return fail(429,'BUSY');
  s.lastRenew=now;
  const request=challenge(s);
  if(request?.action!=='lease')return fail(409,'DEVICE_UNAVAILABLE');
  s.pending.renew=true;
  return send(200,request);
 }
 if(path==='/api/device/prove'){
  if(!valid('Proof')||s.pending?.id!==body.challengeId)return fail(400,'CHALLENGE_REQUIRED');
  if(s.pending.renew){
   if(streaming)return fail(409,'IN_PROGRESS');
   if(!chat.authority.isCurrent(leaseFor(s))||knownDevice(s.identity)!==s.binding.deviceId)
    return fail(403,'SCOPE_UNAVAILABLE');
  }
  const p=s.pending;s.pending=null;
  const next=finish(s,p,body.signature);
  if(!next){terminate();return fail(403,'DEVICE_UNAVAILABLE')}
  return send(200,next);
 }
 if(!s.credential)return fail(403,'DEVICE_REQUIRED');
 if(path==='/api/chat/receipt'&&!live)return fail(404,'NOT_FOUND');
 if(live){
  const query=path==='/api/chat/receipt';
  if(!valid(query?'ReceiptQuery':'LiveChat'))return fail(400,'REQUEST_ID_REQUIRED');
  const lease=leaseFor(s);
  const allowed=()=>!res.destroyed&&current(s)&&chat.authority.isCurrent(lease);
  if(!lease||!allowed())return fail(403,'SCOPE_UNAVAILABLE');
  if(query)return send(200,ledger.lookup(lease.scope,body.requestId));
  if(streaming)return fail(409,'IN_PROGRESS');
  const controller=new AbortController();
  streaming=true;paidAbort=controller;
  const stop=()=>controller.abort();
  res.once('close',stop);
  const watch=setInterval(()=>{if(!allowed())stop()},1000);
  try{
   const code=await liveChat({ledger,settings:live,scope:lease.scope,requestId:body.requestId,
     message:body.message.text,current:allowed,res,signal:controller.signal,transport});
   if(code&&!res.headersSent)return fail(code==='SCOPE_UNAVAILABLE'?403:409,code);
  }catch(error){
   if(!res.headersSent&&error?.name==='SensitiveDataError')return fail(400,'INPUT_REJECTED');
   throw error;
  }finally{
   clearInterval(watch);stop();res.off('close',stop);streaming=false;paidAbort=null;
  }
  return;
 }
 let input;try{input=chatInput(body)}catch{return fail(400,'MESSAGE_REQUIRED')}
 if(streaming)return fail(409,'IN_PROGRESS');
 if(!await stream(s,input.text,res,input.version))return fail(403,'SCOPE_UNAVAILABLE');
}
const server=createServer((req,res)=>route(req,res).catch(()=>{
 if(res.headersSent||res.destroyed)return res.destroy();
 res.writeHead(500,{'Content-Type':'application/json'});res.end('{"error":{"code":"UNAVAILABLE"}}');
}));
server.requestTimeout=15000;server.headersTimeout=10000;server.maxConnections=24;
async function close(){
 if(!running)return;
 terminate();running=false;server.close();server.closeAllConnections();await runtime.close();ledger?.close();
}
server.on('error',async()=>{await close();process.exitCode=1;console.error('监听失败')});
server.listen(port,host,()=>console.log((live?'ELYU DeepSeek Flash ready on 127.0.0.1:':'ELYU local mock ready on 127.0.0.1:')+port));
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,close);

}
