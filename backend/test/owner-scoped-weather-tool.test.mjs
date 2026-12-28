import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createRuntime} from '../server/node/runtime.js';
import {createOwnerScopedVoiceMessage} from '../server/node/owner-scoped-voice-message.js';
import {createOwnerScopedWeatherTool} from '../server/node/owner-scoped-tool-permission.js';
import {createOwnerLocalDraftTaskHost} from '../server/node/owner-local-draft-task-host.js';

const cfg={AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false'};
const logger={error(){}};
const initial=Object.freeze({domainId:'synthetic-device-domain',deploymentId:'synthetic-device-deploy',roleId:'synthetic-default-role'});
const temp=async fn=>{const dir=mkdtempSync(join(tmpdir(),'elyu-owner-device-'));try{await fn(dir)}finally{rmSync(dir,{recursive:true,force:true})}};
function fixture(){
 const decisions=new WeakMap(),scopeDecisions=new WeakMap(),deviceDecisions=new WeakMap(),windows=new Set();
 let changes=0,t=1000000,open=true;
 const frame=(action,intent=null,deviceId=null)=>{const f=Object.freeze({});decisions.set(f,{action,intent,deviceId});return f};
 const resolve=(f,a,i)=>{const row=decisions.get(f);return open&&row?.action===a&&row.intent===i?initial:null};
 const key=b=>JSON.stringify([b.domainId,b.ownerId,b.deploymentId,b.roleId,b.conversationId,b.deviceId]);
 return {
  frame,
  opts:{
   resolveLocalAdministrator:resolve,resolveLocalOwnerHandoff:resolve,
   resolveLocalDeviceHandoff:(f,a,i)=>{const r=decisions.get(f);return resolve(f,a,i)&&r.deviceId?{domainId:initial.domainId,deploymentId:initial.deploymentId,deviceId:r.deviceId}:null},
   enableLocalOwnerClaimCodes:true,enableLocalOwnerRecoveryCodes:true,enableLocalProductSessions:true,
   productSessionClock:()=>t,productClaimClock:()=>t,
   localOwnerChatScope:{
    isOpen:()=>open,resolveScopeApproval(f,a){const r=scopeDecisions.get(f);return open&&r?.action===a?r.binding:null},
    hasCurrentScope:b=>windows.has(key(b)),onAuthorityChange(){changes++}
   }
  },
  deviceOptions:{isOpen:()=>open,resolveDeviceApproval(f,a){const r=deviceDecisions.get(f);return open&&r?.action===a?r.binding:null}},
  owner(owner){return {domainId:initial.domainId,deploymentId:initial.deploymentId,ownerId:owner}},
  approveDevice(action,owner,selection){const f=Object.freeze({});deviceDecisions.set(f,{action,binding:{...this.owner(owner),...selection}});return f},
  withdrawDevice(frame){deviceDecisions.delete(frame)},
  approveScope(owner,deviceId,conversationId){const binding=Object.freeze({...initial,ownerId:owner,deviceId,conversationId});windows.add(key(binding));const f=Object.freeze({});scopeDecisions.set(f,{action:'grant',binding});return {frame:f,binding}},
  notifications:()=>changes,advance:ms=>t+=ms
 };
}
function runtime(dir,h,enabled=true){return createRuntime(cfg,{dataDir:dir,logger,...h.opts,...(enabled?{localOwnerDeviceCredentials:h.deviceOptions}:{})})}
async function claim(r,h,pass){const p=r.localProductOwnerAccount.start(h.frame('start'));assert.equal(p.status,'PENDING_OWNER_CONFIRMATION');const x=await r.localProductOwnerAccount.confirmRegistration(h.frame('confirmRegistration',p.intent),p.intent,pass,pass,p.claimCode);assert.equal(x.status,'RECORDED');return x}
async function login(r,h,password){const x=await r.localProductOwnerAccount.signIn(h.frame('signIn'),password);assert.equal(x.status,'SESSION_ACTIVE');return x.sessionToken}
const secret=()=>randomBytes(32).toString('base64url');
function deviceKey(){const pair=generateKeyPairSync('ed25519');return {privateKey:pair.privateKey,pub:pair.publicKey.export({type:'spki',format:'der'}).toString('base64url')}}
const proof=(key,challenge)=>sign(null,Buffer.from(challenge.challenge,'base64url'),key.privateKey).toString('base64url');
function challenge(r,h,token,owner,action,selection){
 const f=h.approveDevice(action,owner,selection);
 const p=r.localOwnerDeviceCredentials.begin(f,token,action);
 assert.equal(p.status,'PROOF_REQUIRED');
 return {f,p};
}
function finish(r,token,{f,p},key,nextKey){
 return r.localOwnerDeviceCredentials.finish(f,token,p.challengeId,proof(key,p),nextKey?proof(nextKey,p):undefined)
}
function bind(r,h,token,owner,key){
 const c=challenge(r,h,token,owner,'enroll',{publicKey:key.pub}),p=finish(r,token,c,key);
 assert.equal(p.status,'BOUND');assert.equal(p.device.state,'ACTIVE');assert.equal(p.device.generation,1);
 assert.equal(p.deviceToken,undefined);return p.device.deviceId;
}
function lease(r,h,token,owner,deviceId,key){
 const result=finish(r,token,challenge(r,h,token,owner,'lease',{deviceId}),key);
 assert.equal(result.status,'DEVICE_LEASE_ACTIVE');assert.equal(result.device.deviceId,deviceId);return result.deviceToken;
}
function readScope(r,h,token,owner,deviceId,deviceToken,conversationId){
 const {frame,binding}=h.approveScope(owner,deviceId,conversationId);
 const host=r.localOwnerChatScope;
 const g=host.grant(frame,token,deviceToken);
 assert.equal(g.status,'GRANTED');
 const req=new Request('http://127.0.0.1/synthetic-reviewed-chat',{headers:{'X-ELYU-Session':deviceToken,'X-ELYU-Chat-Grant':g.credential}});
 const target={role:binding.roleId,conversation:binding.conversationId};
 return {req,target,lease:host.authority.authorize(host.frameForRequest(req),target)}
}
function selectedStatus(r,h,token,deviceId,deviceToken){return r.localProductOwnerAccount.deviceStatus(h.frame('deviceStatus',null,deviceId),token,deviceId,deviceToken)}
function inspect(dir){const p=join(dir,'owner-domain.sqlite');if(!existsSync(p))return [];const db=new DatabaseSync(p,{readOnly:true});try{return db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'owner_device_credential%' ORDER BY name").all().map(r=>r.name)}finally{db.close()}}


test('isolated ordinary weather handler: independent durable device, current revision, duplicate/restart, interruption, fee reservations',{timeout:35000},()=>temp(async dir=>{
 const h=fixture(),pass=secret(),aKey=deviceKey(),bKey=deviceKey(),toolKey=randomBytes(32).toString('hex');
 const feature='fixture-weather-feature-only',cap={dailyTokens:10000,monthlyMicroUsd:100000,callTokens:1000,callMicroUsd:1000};
 const {localOwnerChatScope:_unused,...accountOptions}=h.opts;
 const config={...cfg,PRIVATE_TEST:'true',TOOLS_ENABLED:'true',FEATURE_ACCESS_TOKEN:feature,RATE_SALT:'weather-fixture-rate-only',TOOL_OWNER_KEYS:JSON.stringify([toolKey]),OPEN_METEO_API_KEY:'synthetic-weather-not-a-key',
 BUDGET_ENABLED:'true',BUDGET_CONFIG_JSON:JSON.stringify({global:cap,pools:{general:cap,voice:cap,health:cap},rates:{'tool:weather':{unit:'fixed',reserveMicroUsd:29}}})};
 const open=()=>createRuntime(config,{dataDir:dir,logger,...accountOptions,localOwnerDeviceCredentials:h.deviceOptions});
 const approvals=new WeakMap();let r,service,pending,released,mode='normal',calls=[],lateSignal;
 let currentLedger,toolIdentity,userAbort;const hold=Promise.withResolvers(),started=Promise.withResolvers(),geo=()=>Response.json({results:[{name:'Fixture city',latitude:1,longitude:2,country:'Fixture country'}]}),forecast=()=>Response.json({timezone:'UTC',current:{temperature_2m:20,time:'2026-01-01'},current_units:{temperature_2m:'°C'},daily:{}}); 
 const fixtureReader=async(stage,{signal})=>{
  calls.push(stage);
  if(mode==='hold'&&stage==='geocode'){lateSignal=signal;started.resolve();await hold.promise}
  if(mode==='user-cancel'&&stage==='geocode'){userAbort.abort();assert.equal(signal.aborted,true)}
  if(mode==='tool-revoke'&&stage==='geocode')await currentLedger.toolPermission('update',toolKey,{id:toolIdentity.id,revision:1,grants:[]});
  return stage==='geocode'?geo():forecast()
 };
 const connect=()=>createOwnerScopedWeatherTool({runtime:r,isolated:true,resolveApprovedPermission:f=>approvals.get(f),readWeatherFixture:fixtureReader});
 const count=()=>{const db=new DatabaseSync(join(dir,'coordinator.sqlite'),{readOnly:true});try{return db.prepare('SELECT COUNT(*) AS n FROM tool_calls').get().n}finally{db.close()}};
 const usage=async()=>{const u=(await r.env.CHAT_LIMITER.getByName('chat-global').budgetStatus()).scopes.general;return [u.chargedMicroUsd,u.reportedMicroUsd,u.calls]};
 try{
  r=open();assert.equal(r.localOwnerChatScope,undefined);
  const owner=(await claim(r,h,pass)).observation.ownerId,sessionToken=await login(r,h,pass);
  const da=bind(r,h,sessionToken,owner,aKey),db=bind(r,h,sessionToken,owner,bKey);
  const a={deviceId:da,deviceToken:lease(r,h,sessionToken,owner,da,aKey)},b={deviceId:db,deviceToken:lease(r,h,sessionToken,owner,db,bKey)};
  const ledger=r.env.CHECKIN_COORDINATOR.getByName('checkin-global'),tool=await ledger.toolPermission('register',toolKey);
  const grant={tool:'weather',roleId:initial.roleId,enabled:true,ai:false};
  currentLedger=ledger;toolIdentity=tool;await ledger.toolPermission('update',toolKey,{id:tool.id,revision:0,grants:[grant]});
  function approval(device,requestId,overrides={}){
   const f=Object.freeze({});approvals.set(f,Object.freeze({...initial,ownerId:owner,...device,roleFrame:h.frame('roleStatus'),deviceFrame:h.frame('deviceStatus',null,device.deviceId),
    sessionToken,toolAccountId:tool.id,revision:1,tool:'weather',byAI:false,requestId,toolOwnerKey:toolKey,toolExecution:tool.id+'.'+tool.token,
    query:'Fixture city',featureAccess:feature,signal:new AbortController().signal,...overrides}));return f;
  }
  service=connect();
  assert.deepEqual(await service.submit(Object.freeze({})),{status:'unavailable'});
  assert.deepEqual(await service.submit(approval(a,'bad-ai',{byAI:true})),{status:'unavailable'});
  assert.deepEqual(await service.submit(approval(a,'bad-revision',{revision:0})),{status:'not_dispatched'});
  const first=approval(a,'first');
  const out=await service.submit(first);
  assert.equal(out.status,'response');assert.equal(out.response.status,200);assert.equal((await out.response.json()).result.current.temperature_2m,20);
  assert.deepEqual(calls,['geocode','forecast']);assert.equal(count(),1);assert.deepEqual(await usage(),[58,0,2]);
  assert.deepEqual(await service.submit(first),{status:'unavailable'});
  const dup=await service.submit(approval(a,'first'));assert.equal(dup.response.status,409);assert.equal((await dup.response.json()).error.reason,'ALREADY_CLAIMED');
  assert.equal(count(),1);assert.deepEqual(await usage(),[58,0,2]);
  service.close();await r.close();r=open();service=connect();
  const restart=await service.submit(approval(a,'first'));assert.equal(restart.response.status,409);assert.deepEqual(await usage(),[58,0,2]);
  mode='hold';pending=service.submit(approval(a,'pending'));await started.promise;
  assert.equal(r.localProductOwnerAccount.unpairDevice(h.frame('unpairDevice',null,da),sessionToken,da).status,'DEVICE_LEASE_CLOSED');
  if(!r.localOwnerAuthorityEvents)service.onAuthorityChange();assert.equal(lateSignal.aborted,true);
  hold.resolve();released=await pending;assert.deepEqual(released,{status:'unknown'});assert.deepEqual(calls,['geocode','forecast','geocode']);
  assert.equal(count(),2);assert.deepEqual(await usage(),[87,0,3]);assert.deepEqual(await service.submit(approval(a,'after')), {status:'unavailable'});
  mode='normal';const abort=new AbortController();abort.abort();assert.deepEqual(await service.submit(approval(b,'never-dispatched',{signal:abort.signal})),{status:'not_dispatched'});
  const second=await service.submit(approval(b,'second'));assert.equal(second.response.status,200);assert.equal(count(),3);assert.deepEqual(await usage(),[145,0,5]);
  service.close();await r.close();r=open();service=connect();
  assert.deepEqual(await service.submit(approval(a,'after-restart')),{status:'unavailable'});
  const old=await service.submit(approval(b,'pending'));assert.equal(old.response.status,409);assert.deepEqual(await usage(),[145,0,5]);
  userAbort=new AbortController();mode='user-cancel';
  const interrupted=await service.submit(approval(b,'user-cancel',{signal:userAbort.signal}));assert.deepEqual(interrupted,{status:'unknown'});assert.equal(count(),4);assert.deepEqual(await usage(),[174,0,6]);
  currentLedger=r.env.CHECKIN_COORDINATOR.getByName('checkin-global');mode='tool-revoke';
  const withdrawn=await service.submit(approval(b,'tool-revoke'));assert.deepEqual(withdrawn,{status:'unknown'});assert.equal(calls.at(-1),'geocode');assert.equal(count(),5);assert.deepEqual(await usage(),[203,0,7]);
  assert.deepEqual(await service.submit(approval(b,'stale-grant')),{status:'not_dispatched'});assert.equal(count(),5);assert.deepEqual(await usage(),[203,0,7]);
 }finally{hold.resolve();if(pending&&!released)await pending;service?.close();await r?.close()}
}));
