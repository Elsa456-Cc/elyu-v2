import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {createRuntime} from '../server/node/runtime.js';
import {createOwnerScopedOrdinaryChat} from '../server/node/owner-scoped-ordinary-chat.js';

const cap={dailyTokens:100000,monthlyMicroUsd:1000000,callTokens:10000,callMicroUsd:100000};
const profile='isolated-fixture',endpoint='https://fixture.invalid/responses',model='fixture-model';
const access='fixture-only-feature-access';
const cfg={AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false',PRIVATE_TEST:'true',FEATURE_ACCESS_TOKEN:access,
 RATE_SALT:'synthetic-fixture-rate-salt',GROUP_FIXTURE_KEY:'synthetic-fixture-only-no-provider-key',
 GROUP_MODEL_PROFILES:JSON.stringify([{id:profile,name:'fixture',model,endpoint,format:'responses',apiKeyEnv:'GROUP_FIXTURE_KEY'}]),
 BUDGET_ENABLED:'true',BUDGET_CONFIG_JSON:JSON.stringify({global:cap,pools:{general:cap,voice:cap,health:cap},
 rates:{'https://fixture.invalid|fixture-model':{unit:'tokens',inputMicroUsdPerMillion:1000000,outputMicroUsdPerMillion:1000000}}})};
const domain=Object.freeze({domainId:'synthetic-domain',deploymentId:'synthetic-deployment',roleId:'synthetic-role'});
const device='synthetic-phone';
const pass=()=>randomBytes(24).toString('base64url');
const gate=()=>{let release;const ready=new Promise(r=>{release=r});return {ready,release}};
const reply=text=>Response.json({model,output_text:text,usage:{input_tokens:30,output_tokens:10,total_tokens:40}});
const request=(text,{token=access,signal}={})=>new Request('http://127.0.0.1/api/chat',{method:'POST',
 headers:{Origin:'http://127.0.0.1','Content-Type':'application/json','X-Feature-Access':token},signal,
 body:JSON.stringify({modelId:profile,persona:{name:'synthetic role'},memory:{summary:''},history:[{role:'user',content:text}]})});
const target=b=>({role:b.roleId,conversation:b.conversationId});
const fields=b=>[b.ownerId,b.deploymentId,b.roleId,b.conversationId];
const exactScope=s=>[s.owner,s.deployment,s.role,s.conversation];

async function fixture(t,{provider,guard}){
 const dir=mkdtempSync(join(tmpdir(),'elyu-ordinary-chat-consumer-'));
 const previousFetch=globalThis.fetch;
 let consumer,r;
 t.after(async()=>{try{consumer?.close();await r?.close()}finally{globalThis.fetch=previousFetch;rmSync(dir,{recursive:true,force:true})}});
 // Synthetic transport only. The OS-facing net/DNS guard from evidence remains in place.
 globalThis.fetch=async(url,options)=>{
  assert.equal(String(url),endpoint);assert.equal(options.method,'POST');
  const input=JSON.parse(options.body);
  assert.equal(input.model,model);
  return provider(input.input.at(-1).content,options.signal);
 };
 const approvals=new WeakMap(),decisions=new WeakMap(),approvedRequests=new WeakMap(),eligible=new Set();
 const hostFrame=(action,intent=null)=>{const f=Object.freeze({});approvals.set(f,{action,intent});return f};
 const resolve=(f,a,i)=>{const row=approvals.get(f);return row?.action===a&&row.intent===i?domain:null};
 const decide=(action,b)=>{const f=Object.freeze({});decisions.set(f,{action,b});return f};
 const key=b=>JSON.stringify([...fields(b),b.domainId,b.deviceId]);
 r=createRuntime(cfg,{dataDir:dir,logger:{error(){}},
  resolveLocalAdministrator:resolve,resolveLocalOwnerHandoff:resolve,
  resolveLocalDeviceHandoff:(f,a,i)=>resolve(f,a,i)?{domainId:domain.domainId,deploymentId:domain.deploymentId,deviceId:device}:null,
  enableLocalOwnerClaimCodes:true,enableLocalOwnerRecoveryCodes:true,enableLocalProductSessions:true,
  localOwnerChatScope:{isOpen:()=>true,resolveScopeApproval(f,a){const d=decisions.get(f);return d?.action===a?d.b:null},
  hasCurrentScope:b=>eligible.has(key(b)),onAuthorityChange(){consumer?.onAuthorityChange()}}});
 if(guard)r.env.TOOL_REQUEST_GUARD=guard;
 const pw=pass(),flow=r.localProductOwnerAccount;
 const claim=flow.start(hostFrame('start'));assert.equal(claim.status,'PENDING_OWNER_CONFIRMATION');
 const enrolled=await flow.confirmRegistration(hostFrame('confirmRegistration',claim.intent),claim.intent,pw,pw,claim.claimCode);assert.equal(enrolled.status,'RECORDED');
 const login=await flow.signIn(hostFrame('signIn'),pw);assert.equal(login.status,'SESSION_ACTIVE');
 const paired=flow.pairDevice(hostFrame('pairDevice'),login.sessionToken,device);assert.equal(paired.status,'DEVICE_LEASE_ACTIVE');
 const host=r.localOwnerChatScope,authority=host.authority;
 const compose={authority,env:r.env,isolated:true,resolveApprovedRequest(frame,scope){
  const entry=approvedRequests.get(frame);
  if(!entry||JSON.stringify(fields(entry.binding))!==JSON.stringify(exactScope(scope)))return null;
  return entry.request;
 }};
 consumer=createOwnerScopedOrdinaryChat(compose);
 function window(conversationId){
  const binding=Object.freeze({...domain,ownerId:enrolled.observation.ownerId,conversationId,deviceId:device});
  eligible.add(key(binding));
  const res=host.grant(decide('grant',binding),login.sessionToken,paired.deviceToken);assert.equal(res.status,'GRANTED');
  const frame=host.frameForRequest(new Request('http://127.0.0.1/synthetic-reviewed-chat',{headers:{'X-ELYU-Session':paired.deviceToken,'X-ELYU-Chat-Grant':res.credential}}));
  const lease=authority.authorize(frame,target(binding));assert.equal(authority.isCurrent(lease),true);
  return {binding,lease};
 }
 const submit=(w,req)=>{const f=Object.freeze({});approvedRequests.set(f,{binding:w.binding,request:req});return consumer.submit(w.lease,f)};
 const revoke=w=>assert.equal(host.revoke(decide('revoke',w.binding),login.sessionToken).status,'REVOKED');
 const budget=async()=>(await r.env.CHAT_LIMITER.getByName('chat-global').budgetStatus()).scopes.general;
 return {consumer,authority,window,submit,revoke,budget,compose};
}
test('ordinary scoped chat uses existing private access, normal handler and real budget ledger',{timeout:20000},async t=>{
 let calls=0,guards=0;
 const f=await fixture(t,{provider:async()=>{calls++;return reply('synthetic ordinary response')},guard:async()=>{guards++}});
 const a=f.window('primary');
 assert.deepEqual(await f.consumer.submit(null,Object.freeze({})),{status:'unavailable'});
 assert.deepEqual(await f.consumer.submit(a.lease,Object.freeze({})),{status:'unavailable'});
 assert.equal(calls,0);
 const denied=await f.submit(a,request('first',{token:'ordinary expired feature access'}));
 assert.equal(denied.status,'response');assert.equal(denied.response.status,403);assert.equal(calls,0);
 const ok=await f.submit(a,request('normal success'));
 assert.equal(ok.status,'response');assert.equal(ok.response.status,200);assert.equal((await ok.response.json()).reply,'synthetic ordinary response');
 assert.equal(calls,1);assert.equal(guards,1);
 const accounting=await f.budget();assert.equal(accounting.reportedTokens,40);assert.equal(accounting.chargedTokens,40);
 // No ordinary startup/production composition, even if a host tries to supply an isolated flag there.
 assert.throws(()=>createOwnerScopedOrdinaryChat({...f.compose,env:{...f.compose.env,ELYU_DEPLOYMENT_MODE:'true'}}),/ISOLATED/);
});
test('ordinary owner withdrawal after budget reserve before dispatch releases the reservation and sends nothing',{timeout:20000},async t=>{
 const entered=gate(),unblock=gate();let calls=0;
 const f=await fixture(t,{provider:async()=>{calls++;return reply('unexpected')},guard:async()=>{entered.release();await unblock.ready}});
 const a=f.window('preflight');
 const pending=f.submit(a,request('preflight withdrawal'));await entered.ready;
 const before=await f.budget();assert.ok(before.chargedTokens>0);f.revoke(a);unblock.release();
 assert.deepEqual(await pending,{status:'not_dispatched'});assert.equal(calls,0);
 const after=await f.budget();assert.equal(after.chargedTokens,0);assert.equal(after.reportedTokens,0);
});
test('ordinary owner withdrawal during model request withholds late output, preserves unknown billing, unrelated window completes',{timeout:20000},async t=>{
 const aReady=gate(),bReady=gate(),aDone=gate(),bDone=gate();let calls=0,aSignal,bSignal;
 const f=await fixture(t,{provider:async(text,signal)=>{
  calls++;
  if(text==='window alpha'){aSignal=signal;aReady.release();await aDone.ready;return Response.json({model,output_text:'late synthetic response without usage'})}
  if(text==='window beta'){bSignal=signal;bReady.release();await bDone.ready;return reply('normal beta response')}
  throw Error('unexpected fixture input');
 }});
 const a=f.window('window-a'),b=f.window('window-b');
 const ap=f.submit(a,request('window alpha')),bp=f.submit(b,request('window beta'));
 await Promise.all([aReady.ready,bReady.ready]);f.revoke(a);
 assert.equal(aSignal.aborted,true);assert.equal(bSignal.aborted,false);
 aDone.release();bDone.release();
 assert.deepEqual(await ap,{status:'unknown'});
 const ok=await bp;assert.equal(ok.status,'response');assert.equal((await ok.response.json()).reply,'normal beta response');
 assert.equal(calls,2);assert.equal(f.authority.isCurrent(b.lease),true);
 const accounting=await f.budget();assert.equal(accounting.reportedTokens,40);assert.ok(accounting.chargedTokens>40);
});
test('ordinary caller cancellation during model request withholds late output rather than suggesting retry',{timeout:20000},async t=>{
 const entered=gate(),late=gate();let signal;
 const f=await fixture(t,{provider:async(_text,s)=>{signal=s;entered.release();await late.ready;return Response.json({model,output_text:'late cancelled synthetic response'})}});
 const a=f.window('cancelled'),controller=new AbortController();
 const pending=f.submit(a,request('caller cancelled',{signal:controller.signal}));
 await entered.ready;controller.abort();assert.equal(signal.aborted,true);late.release();
 assert.deepEqual(await pending,{status:'unknown'});assert.equal(f.authority.isCurrent(a.lease),true);
 const accounting=await f.budget();assert.ok(accounting.chargedTokens>0);assert.equal(accounting.reportedTokens,0);
});

test('one approved ordinary intent is not dispatched twice even if the trusted resolver can build a fresh request',{timeout:20000},async t=>{
 let calls=0;
 const f=await fixture(t,{provider:async()=>{calls++;return reply('synthetic one-time reply')}});
 const win=f.window('single-intent'),intent=Object.freeze({});
 const consumer=createOwnerScopedOrdinaryChat({...f.compose,resolveApprovedRequest:frame=>frame===intent?request('single approved message'):null});
 t.after(()=>consumer.close());
 const first=await consumer.submit(win.lease,intent);assert.equal(first.status,'response');assert.equal((await first.response.json()).reply,'synthetic one-time reply');
 const repeated=await consumer.submit(win.lease,intent);assert.deepEqual(repeated,{status:'unavailable'});
 assert.equal(calls,1);assert.equal((await f.budget()).reportedTokens,40);
});
