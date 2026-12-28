import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {createRuntime} from '../server/node/runtime.js';
import {createOwnerScopedVoiceMessage} from '../server/node/owner-scoped-voice-message.js';

const cap={dailyTokens:10000,monthlyMicroUsd:100000,callTokens:1000,callMicroUsd:1000};
const endpoint='https://synthetic-voice.invalid/generate', access='synthetic-voice-only-access', feature='synthetic-text-feature-access';
const cfg={AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false',PRIVATE_TEST:'true',FEATURE_ACCESS_TOKEN:feature,
 RATE_SALT:'synthetic-fixture-rate-salt',VOICE_ENABLED:'true',VOICE_ACCESS_TOKEN:access,VOICE_CUSTOM_API_KEY:'synthetic-voice-provider-fixture',
 VOICE_CUSTOM_URL:endpoint,VOICE_CUSTOM_VOICE_IDS:'fixture-voice',VOICE_PROVIDER:'custom',
 BUDGET_ENABLED:'true',BUDGET_CONFIG_JSON:JSON.stringify({global:cap,pools:{general:cap,voice:cap,health:cap},
 rates:{'tts:custom:https://synthetic-voice.invalid':{unit:'fixed',reserveMicroUsd:17}}})};
const domain=Object.freeze({domainId:'synthetic-domain',deploymentId:'synthetic-deployment',roleId:'synthetic-role'});
const gate=()=>{let release;const ready=new Promise(r=>{release=r});return {ready,release}};
const audio=()=>new Response(new Uint8Array([12,13,14,15]),{headers:{'Content-Type':'audio/mpeg'}});

async function fixture(t,{provider,guard}){
 const dir=mkdtempSync(join(tmpdir(),'elyu-voice-message-consumer-'));
 const previousFetch=globalThis.fetch;
 let runtime,consumer;
 t.after(async()=>{try{consumer?.close();await runtime?.close()}finally{globalThis.fetch=previousFetch;rmSync(dir,{recursive:true,force:true})}});
 // Entire synthetic transport, guarded OS net/DNS remains disabled.
 globalThis.fetch=async(url,options)=>{
  assert.equal(String(url),endpoint);assert.equal(options.method,'POST');
  assert.deepEqual(options.headers,{Authorization:'Bearer synthetic-voice-provider-fixture','Content-Type':'application/json'});
  const body=JSON.parse(options.body);assert.deepEqual(Object.keys(body).sort(),['format','text','voice']);
  assert.equal(body.voice,'fixture-voice');assert.equal(body.format,'mp3');
  return provider(body.text,options.signal);
 };
 const accountApprovals=new WeakMap(),voiceApprovals=new WeakMap();
 const frame=(action,intent=null,deviceId=null)=>{const f=Object.freeze({});accountApprovals.set(f,{action,intent,deviceId});return f};
 const resolve=(f,a,i)=>{const r=accountApprovals.get(f);return r?.action===a&&r.intent===i?domain:null};
 runtime=createRuntime(cfg,{dataDir:dir,logger:{error(){}},
  resolveLocalAdministrator:resolve,resolveLocalOwnerHandoff:resolve,
  resolveLocalDeviceHandoff:(f,a,i)=>resolve(f,a,i)?{domainId:domain.domainId,deploymentId:domain.deploymentId,deviceId:accountApprovals.get(f).deviceId}:null,
  enableLocalOwnerClaimCodes:true,enableLocalOwnerRecoveryCodes:true,enableLocalProductSessions:true});
 assert.equal(runtime.localOwnerChatScope,undefined);
 if(guard)runtime.env.TOOL_REQUEST_GUARD=guard;
 const account=runtime.localProductOwnerAccount,pw=randomBytes(24).toString('base64url');
 const claim=account.start(frame('start'));assert.equal(claim.status,'PENDING_OWNER_CONFIRMATION');
 const enrolled=await account.confirmRegistration(frame('confirmRegistration',claim.intent),claim.intent,pw,pw,claim.claimCode);assert.equal(enrolled.status,'RECORDED');
 const login=await account.signIn(frame('signIn'),pw);assert.equal(login.status,'SESSION_ACTIVE');
 const compose={account,env:runtime.env,isolated:true,resolveVoiceApproval:f=>voiceApprovals.get(f)??null};
 consumer=createOwnerScopedVoiceMessage(compose);
 function pair(deviceId){
  const res=account.pairDevice(frame('pairDevice',null,deviceId),login.sessionToken,deviceId);assert.equal(res.status,'DEVICE_LEASE_ACTIVE');
  return {deviceId,deviceToken:res.deviceToken};
 }
 function approve(device, messageId, text, {voiceAccess=access,signal=new AbortController().signal,kind='voice-message'}={}){
  const f=Object.freeze({});
  voiceApprovals.set(f,Object.freeze({kind,...domain,ownerId:enrolled.observation.ownerId,...device,messageId,
   ownerToken:login.sessionToken,roleFrame:frame('roleStatus'),deviceFrame:frame('deviceStatus',null,device.deviceId),
   voiceInput:Object.freeze({text,provider:'custom',voice:'fixture-voice'}),voiceAccess,signal}));
  return f;
 }
 const withdraw=f=>{voiceApprovals.delete(f);consumer.onAuthorityChange()};
 const unpair=device=>{assert.equal(account.unpairDevice(frame('unpairDevice',null,device.deviceId),login.sessionToken,device.deviceId).status,'DEVICE_LEASE_CLOSED');consumer.onAuthorityChange()};
 const budget=async()=>(await runtime.env.CHAT_LIMITER.getByName('chat-global').budgetStatus()).scopes;
 return {consumer,compose,pair,approve,withdraw,unpair,budget};
}
test('owner and live device alone give no voice authorization; independent voice consent and actual TTS token are both required',{timeout:20000},async t=>{
 let calls=0,guards=0;
 const f=await fixture(t,{provider:async()=>{calls++;return audio()},guard:async()=>{guards++}});
 const a=f.pair('synthetic-device-a');
 // The actual account/device facts and a valid text feature token cannot
 // substitute for independent voice-message permission.
 assert.deepEqual(await f.consumer.submit(Object.freeze({})),{status:'unavailable'});
 assert.deepEqual(await f.consumer.submit(f.approve(a,'message-a','ordinary sample',{kind:'text-chat'})),{status:'unavailable'});
 const bad=await f.consumer.submit(f.approve(a,'message-b','ordinary sample',{voiceAccess:feature}));
 assert.equal(bad.status,'response');assert.equal(bad.response.status,401);assert.equal(calls,0);assert.equal(guards,0);
 const decision=f.approve(a,'message-c','ordinary sample');
 const ok=await f.consumer.submit(decision);
 assert.equal(ok.status,'response');assert.equal(ok.response.status,200);
 assert.equal(ok.response.headers.get('Content-Type'),'audio/mpeg');assert.deepEqual(new Uint8Array(await ok.response.arrayBuffer()),new Uint8Array([12,13,14,15]));
 assert.equal(calls,1);assert.equal(guards,1);
 assert.deepEqual(await f.consumer.submit(decision),{status:'unavailable'});assert.equal(calls,1);
 const usage=await f.budget();assert.equal(usage.voice.chargedMicroUsd,17);assert.equal(usage.voice.reportedMicroUsd,0);assert.equal(usage.general.chargedMicroUsd,0);
 assert.throws(()=>createOwnerScopedVoiceMessage({...f.compose,env:{...f.compose.env,ELYU_DEPLOYMENT_MODE:'true'}}),/ISOLATED/);
});
test('voice consent withdrawal during existing predispatch budget guard sends no provider request and releases reserve',{timeout:20000},async t=>{
 const entered=gate(),unblock=gate();let calls=0;
 const f=await fixture(t,{provider:async()=>{calls++;return audio()},guard:async()=>{entered.release();await unblock.ready}});
 const decision=f.approve(f.pair('synthetic-device-a'),'message-a','ordinary sample');
 const pending=f.consumer.submit(decision);await entered.ready;
 const before=await f.budget();assert.equal(before.voice.chargedMicroUsd,17);
 f.withdraw(decision);unblock.release();
 assert.deepEqual(await pending,{status:'not_dispatched'});assert.equal(calls,0);
 const after=await f.budget();assert.equal(after.voice.chargedMicroUsd,0);assert.equal(after.voice.reportedMicroUsd,0);
});
test('device server unpair withholds affected late voice bytes, another independently approved device remains active and fixed reservation stays unknown',{timeout:20000},async t=>{
 const aReady=gate(),bReady=gate(),aDone=gate(),bDone=gate();let aSignal,bSignal,calls=0;
 const f=await fixture(t,{provider:async(text,signal)=>{
  calls++;
  if(text==='sample alpha'){aSignal=signal;aReady.release();await aDone.ready;return audio()}
  if(text==='sample beta'){bSignal=signal;bReady.release();await bDone.ready;return audio()}
  throw Error('unexpected voice fixture');
 }});
 const a=f.pair('synthetic-device-a'),b=f.pair('synthetic-device-b');
 const ap=f.consumer.submit(f.approve(a,'message-a','sample alpha')),bp=f.consumer.submit(f.approve(b,'message-b','sample beta'));
 await Promise.all([aReady.ready,bReady.ready]);f.unpair(a);
 assert.equal(aSignal.aborted,true);assert.equal(bSignal.aborted,false);
 aDone.release();bDone.release();
 assert.deepEqual(await ap,{status:'unknown'});
 const ok=await bp;assert.equal(ok.status,'response');assert.equal(ok.response.status,200);assert.deepEqual(new Uint8Array(await ok.response.arrayBuffer()),new Uint8Array([12,13,14,15]));
 assert.equal(calls,2);
 assert.deepEqual(await f.consumer.submit(f.approve(a,'message-c','ordinary later request')),{status:'unavailable'});
 const usage=await f.budget();assert.equal(usage.voice.chargedMicroUsd,34);assert.equal(usage.voice.reportedMicroUsd,0);assert.equal(usage.general.chargedMicroUsd,0);
});
