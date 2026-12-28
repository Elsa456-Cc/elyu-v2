import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash,generateKeyPairSync,randomBytes,randomUUID,sign} from 'node:crypto';
import http from 'node:http';
import {createReleaseVerifier,proofBytes,isVerifiedOfficialRelease} from '../server/node/release-proof.js';
import {createOwnerHostComposition} from '../server/node/owner-host-composition.js';
import {startServer} from '../server/node/server.js';
import {createRuntime} from '../server/node/runtime.js';
import {createLocalOwnerHttpBinding} from '../server/node/local-owner-http.js';
import {createChatOperationCoordinator} from '../server/node/chat-operation-coordinator.js';
import {Journal} from './fixtures/chat-operation-synthetic-journal.mjs';

// Tiny in-memory test string and ephemeral test key only, following the
// existing release-proof unit fixture. Never a signed release or artifact.
async function verifiedFixture(){
 const pair=generateKeyPairSync('ed25519');
 const bytes=Buffer.from('synthetic non-installable verifier fixture');
 const manifest={keyId:'test-root',build:'test-only',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
 const verifier=createReleaseVerifier({releaseRoots:[['test-root',pair.publicKey]],extensionRoots:[]});
 const proof=await verifier.verifyOfficialRelease({manifest,signature:sign(null,proofBytes('release',manifest),pair.privateKey).toString('base64url'),artifact:[bytes]});
 assert.equal(proof.ok,true);
 return {verifier,proof};
}
const scope=Object.freeze({domainId:'synthetic-domain',deploymentId:'synthetic-deployment',roleId:'default'});
const selected='synthetic-phone';
const secret=()=>randomBytes(24).toString('base64url');
const config={AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false',SITE_USERNAME:'test-site',SITE_PASSWORD:secret()};
const basic='Basic '+Buffer.from(config.SITE_USERNAME+':'+config.SITE_PASSWORD).toString('base64');
const logger={error(){}};
function hostFixture(verifier,proof){
 const admins=new WeakMap(),owners=new WeakMap();
 let installed=true,open=true,ownerConsent=true,deviceConsent=true,pending=null,device=null;
 const options={
  releaseVerifier:verifier,verifiedRelease:proof,installationScope:scope,
  isOpen:()=>open,
  resolveInstallation:()=>installed?{scope,verifiedRelease:proof}:null,
  resolveInstallerApproval:(frame,action,intent)=>{
   const approval=admins.get(frame);
   return approval?.action===action&&approval.intent===intent?scope:null;
  },
  requestOwnerApproval:({action,signal})=>{
   if(!ownerConsent||signal.aborted)return null;
   if(action==='confirmRegistration'&&!pending)return null;
   const frame=Object.freeze({});
   const intent=action==='confirmRegistration'?pending:null;
   owners.set(frame,{action,intent,signal});return {frame,intent};
  },
  resolveOwnerApproval:(frame,action,intent)=>{
   const a=owners.get(frame);
   return ownerConsent&&a?.action===action&&a.intent===intent&&!a.signal.aborted?scope:null;
  },
  resolveDeviceApproval:(frame,action,intent)=>{
   const a=owners.get(frame);
   return deviceConsent&&device&&a?.action===action&&a.intent===intent&&!a.signal.aborted?{domainId:scope.domainId,deploymentId:scope.deploymentId,deviceId:device}:null;
  }
 };
 return {options,
  issueAdmin(){const frame=Object.freeze({});admins.set(frame,{action:'start',intent:null});return frame},
  present(result){pending=result.intent},chooseDevice(next){device=next},
  setInstalled(x){installed=x},setOwnerConsent(x){ownerConsent=x},setDeviceConsent(x){deviceConsent=x},close(){open=false}
 };
}
function post(app,path,body){
 return new Promise((done,reject)=>{
  const req=http.request(app.url+'/api/owner-local/'+path,{method:'POST',headers:{Authorization:basic,Origin:app.url,'Content-Type':'application/json'}},res=>{
   let text='';res.on('data',x=>text+=x);res.once('end',()=>{let data;try{data=JSON.parse(text)}catch{}done({status:res.statusCode,data})});
  });req.once('error',reject);req.end(JSON.stringify(body));
 });
}
const boot=(dataDir,localOwnerHost)=>startServer({config,host:'127.0.0.1',port:0,dataDir,backendOnly:true,startScheduler:false,logger,localOwnerHost});
const noLease=res=>{assert.notEqual(res.status,200);assert(!res.data?.recoveryCode&&!res.data?.sessionToken&&!res.data?.deviceToken)};
test('host attachment requires actual verified release result of same verifier and current installation approval',async()=>{
 const {verifier,proof}=await verifiedFixture(),other=await verifiedFixture(),fixture=hostFixture(verifier,proof);
 assert.equal(isVerifiedOfficialRelease(verifier,proof),true);
 assert.equal(isVerifiedOfficialRelease(verifier,other.proof),false);
 assert.equal(isVerifiedOfficialRelease(verifier,{...proof}),false);
 assert.throws(()=>createOwnerHostComposition({...fixture.options,verifiedRelease:{...proof}}),/VERIFIED_OWNER_HOST_REQUIRED/);
 assert.throws(()=>createOwnerHostComposition({...fixture.options,releaseVerifier:other.verifier}),/VERIFIED_OWNER_HOST_REQUIRED/);
 assert.throws(()=>createOwnerHostComposition({...fixture.options,resolveDeviceApproval:undefined}),/VERIFIED_OWNER_HOST_REQUIRED/);
 fixture.setInstalled(false);
 assert.throws(()=>createOwnerHostComposition(fixture.options),/VERIFIED_OWNER_INSTALLATION_REQUIRED/);
});
test('protected entry uses explicit installed host through claim, login, selected device lifecycle, recovery, and restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'elyu-owner-host-'));
 const {verifier,proof}=await verifiedFixture(),fixture=hostFixture(verifier,proof);
 let app;
 try{
  app=await boot(dir,createOwnerHostComposition(fixture.options));
  fixture.setInstalled(false);
  assert.equal(app.runtime.localProductOwnerAccount.start(fixture.issueAdmin()).status,'UNKNOWN');
  assert(!existsSync(join(dir,'owner-domain.sqlite')));
  fixture.setInstalled(true);
  const claim=app.runtime.localProductOwnerAccount.start(fixture.issueAdmin());
  assert.equal(claim.status,'PENDING_OWNER_CONFIRMATION');
  fixture.present(claim);
  const password=secret(),nextPassword=secret(),body={claimCode:claim.claimCode,password,repeat:password};
  fixture.setOwnerConsent(false);noLease(await post(app,'claim',body));assert(!existsSync(join(dir,'owner-domain.sqlite')));
  fixture.setOwnerConsent(true);
  const enrolled=(await post(app,'claim',body)).data;
  assert.equal(enrolled.status,'RECORDED');assert.equal(enrolled.recoverySaveStatus,'NOT_CONFIRMED');
  assert.equal(enrolled.currentUse,'HOLD');const recoveryCode=enrolled.recoveryCode;
  const ack=await post(app,'confirm-recovery-saved',{password,recoveryCode});
  assert.equal(ack.data.recoverySaveStatus,'SAVED_CONFIRMED');
  const first=(await post(app,'sign-in',{password})).data;
  assert.equal(first.status,'SESSION_ACTIVE');const sessionToken=first.sessionToken;
  const observedRole=(await post(app,'role-status',{sessionToken,roleId:scope.roleId})).data;
  assert.equal(observedRole.status,'OBSERVED');assert.equal(observedRole.role.status,'RECORDED');assert.equal(observedRole.currentUse,'HOLD');
  const request={sessionToken,deviceId:selected};
  fixture.chooseDevice(selected);fixture.setDeviceConsent(false);noLease(await post(app,'pair-device',request));
  fixture.setDeviceConsent(true);const paired=(await post(app,'pair-device',request)).data;
  assert.equal(paired.status,'DEVICE_LEASE_ACTIVE');assert.equal(paired.currentUse,'HOLD');
  const deviceToken=paired.deviceToken;
  assert.equal((await post(app,'device-status',{...request,deviceToken})).data.device.state,'ACTIVE');
  fixture.setOwnerConsent(false);noLease(await post(app,'device-status',{...request,deviceToken}));
  fixture.setOwnerConsent(true);
  const closed=await post(app,'unpair-device',request);assert.equal(closed.data.status,'DEVICE_LEASE_CLOSED');
  assert.equal((await post(app,'device-status',{...request,deviceToken})).data.device.state,'NOT_CURRENT');
  const again=(await post(app,'pair-device',request)).data;assert.equal(again.status,'DEVICE_LEASE_ACTIVE');
  await app.close();app=await boot(dir,createOwnerHostComposition(fixture.options));
  assert.equal((await post(app,'status',{sessionToken})).data.status,'SESSION_ACTIVE');
  assert.equal((await post(app,'device-status',{...request,deviceToken:again.deviceToken})).data.device.state,'ACTIVE');
  const recovered=(await post(app,'recover',{recoveryCode,password:nextPassword,repeat:nextPassword})).data;
  assert.equal(recovered.status,'RECORDED');assert.equal(recovered.observation.ownerId,enrolled.observation.ownerId);
  noLease(await post(app,'status',{sessionToken}));
  const latest=(await post(app,'sign-in',{password:nextPassword})).data;assert.equal(latest.status,'SESSION_ACTIVE');
  assert.equal((await post(app,'device-status',{sessionToken:latest.sessionToken,deviceId:selected,deviceToken:again.deviceToken})).data.device.state,'NOT_CURRENT');
  fixture.setInstalled(false);noLease(await post(app,'status',{sessionToken:latest.sessionToken}));
 }finally{await app?.close();rmSync(dir,{recursive:true,force:true})}
});
test('ordinary startup remains unmounted; isolated host cannot be mounted in deployment mode',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'elyu-owner-host-hold-'));
 const {verifier,proof}=await verifiedFixture(),fixture=hostFixture(verifier,proof);
 let app;
 try{
  app=await boot(dir,undefined);noLease(await post(app,'sign-in',{password:secret()}));await app.close();
  assert(!existsSync(join(dir,'owner-domain.sqlite')));
  await assert.rejects(()=>startServer({config:{...config,ELYU_DEPLOYMENT_MODE:'true',PUBLIC_ORIGIN:'https://test.invalid'},host:'127.0.0.1',port:0,dataDir:dir,backendOnly:true,startScheduler:false,logger,localOwnerHost:createOwnerHostComposition(fixture.options)}),/LOCAL_OWNER_BINDING_LOOPBACK_REQUIRED/);
 }finally{await app?.close();rmSync(dir,{recursive:true,force:true})}
});

// Joined in-process protected account HTTP handler + opt-in runtime scope.
// No public mount, TCP connection, provider, real installer, or production proof.
test('joined isolated verified host account handler and owner chat scope share one runtime and database',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'elyu-owner-joined-host-'));
 const {verifier,proof}=await verifiedFixture(),fixture=hostFixture(verifier,proof);
 const binding=createLocalOwnerHttpBinding(createOwnerHostComposition(fixture.options));
 let runtime,notifications=0;
 const decisions=new WeakMap(),eligible=new Set();
 const key=b=>JSON.stringify([b.domainId,b.ownerId,b.deploymentId,b.roleId,b.conversationId,b.deviceId]);
 const frame=(action,approved)=>{const f=Object.freeze({});decisions.set(f,{action,approved});return f};
 const postLocal=async(path,body)=>{
  const origin='http://127.0.0.1';
  const request=new Request(origin+'/api/owner-local/'+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const response=await binding.fetch(request,runtime.localProductOwnerAccount);
  assert.ok(response instanceof Response);
  return {status:response.status,data:await response.json()};
 };
 try{
  runtime=createRuntime(config,{dataDir:dir,logger,...binding.runtimeOptions,localOwnerChatScope:{
   isOpen:()=>true,
   resolveScopeApproval(f,action){const row=decisions.get(f);return row?.action===action?row.approved:null},
   hasCurrentScope:b=>eligible.has(key(b)),
   onAuthorityChange(){notifications++}
  }});
  const local=runtime.localOwnerChatScope;
  assert.ok(local);assert(!existsSync(join(dir,'owner-domain.sqlite')));
  const claim=runtime.localProductOwnerAccount.start(fixture.issueAdmin());
  assert.equal(claim.status,'PENDING_OWNER_CONFIRMATION');fixture.present(claim);
  const password=secret(),nextPassword=secret();
  const enrolled=(await postLocal('claim',{claimCode:claim.claimCode,password,repeat:password})).data;
  assert.equal(enrolled.status,'RECORDED');
  const recoveryCode=enrolled.recoveryCode;
  assert.equal((await postLocal('confirm-recovery-saved',{password,recoveryCode})).data.recoverySaveStatus,'SAVED_CONFIRMED');
  const login=(await postLocal('sign-in',{password})).data;assert.equal(login.status,'SESSION_ACTIVE');
  const sessionToken=login.sessionToken;const pairRequest={sessionToken,deviceId:selected};
  fixture.chooseDevice(selected);
  const pair=async(request)=>{const r=(await postLocal('pair-device',request)).data;assert.equal(r.status,'DEVICE_LEASE_ACTIVE');return r.deviceToken};
  let device=await pair(pairRequest);
  const approved=Object.freeze({...scope,ownerId:enrolled.observation.ownerId,conversationId:'synthetic-window',deviceId:selected});
  eligible.add(key(approved));
  const target={role:approved.roleId,conversation:approved.conversationId};
  const grant=(owner,deviceToken)=>{const r=local.grant(frame('grant',approved),owner,deviceToken);assert.equal(r.status,'GRANTED');return r.credential};
  const receipt=(deviceToken,credential)=>local.authority.authorize(local.frameForRequest(new Request('http://127.0.0.1/synthetic-reviewed-chat',{headers:{'X-ELYU-Session':deviceToken,'X-ELYU-Chat-Grant':credential}})),target);
  let credential=grant(sessionToken,device),lease=receipt(device,credential);
  assert.equal(local.authority.isCurrent(lease),true);
  const beforeRevoke=notifications;
  assert.equal(local.revoke(frame('revoke',approved),sessionToken).status,'REVOKED');
  assert.ok(notifications>beforeRevoke);assert.equal(local.authority.isCurrent(lease),false);
  credential=grant(sessionToken,device);lease=receipt(device,credential);assert.equal(local.authority.isCurrent(lease),true);
  const beforeUnpair=notifications;
  assert.equal((await postLocal('unpair-device',pairRequest)).data.status,'DEVICE_LEASE_CLOSED');
  assert.ok(notifications>beforeUnpair);assert.equal(local.authority.isCurrent(lease),false);
  device=await pair(pairRequest);credential=grant(sessionToken,device);lease=receipt(device,credential);
  assert.equal(local.authority.isCurrent(lease),true);
  const beforeRecovery=notifications;
  const recovered=(await postLocal('recover',{recoveryCode,password:nextPassword,repeat:nextPassword})).data;
  assert.equal(recovered.status,'RECORDED');assert.equal(recovered.observation.ownerId,enrolled.observation.ownerId);
  assert.ok(notifications>beforeRecovery);assert.equal(local.authority.isCurrent(lease),false);
  noLease(await postLocal('status',{sessionToken}));
  const next=(await postLocal('sign-in',{password:nextPassword})).data;assert.equal(next.status,'SESSION_ACTIVE');
  const replacement=await pair({sessionToken:next.sessionToken,deviceId:selected});
  assert.equal(local.authority.isCurrent(receipt(replacement,grant(next.sessionToken,replacement))),true);
 }finally{await runtime?.close();rmSync(dir,{recursive:true,force:true})}
});

// Test-only consumer of the existing coordinator, using the existing synthetic
// journal/provider. Not production dispatch, a new route, or real billing.
test('joined isolated owner scope post-commit changes abort only affected coordinator tasks',{timeout:15000},async()=>{
 const dir=mkdtempSync(join(tmpdir(),'elyu-owner-joined-coordinator-'));
 const {verifier,proof}=await verifiedFixture(),fixture=hostFixture(verifier,proof);
 const binding=createLocalOwnerHttpBinding(createOwnerHostComposition(fixture.options));
 const decisions=new WeakMap(),eligible=new Set();
 const key=b=>JSON.stringify([b.domainId,b.ownerId,b.deploymentId,b.roleId,b.conversationId,b.deviceId]);
 const frame=(action,approved)=>{const f=Object.freeze({});decisions.set(f,{action,approved});return f};
 const journal=new Journal(':memory:');let runtime,coordinator;
 const pending=new Map(),jobs=[];
 const defer=()=>{let done;const promise=new Promise(r=>done=r);return {done,promise}};
 const task=(text)=>{const obj={text,start:defer(),finish:defer(),output:[],signal:null};pending.set(text,obj);return obj};
 const mockProvider={async run({text,onDelta,signal}){
  const obj=pending.get(text);assert.ok(obj);obj.signal=signal;obj.start.done();
  await obj.finish.promise;onDelta('synthetic '+text);
  return {state:'committed',reply:'synthetic '+text,actual:3};
 }};
 const postLocal=async(path,body)=>{
  const origin='http://127.0.0.1';
  const request=new Request(origin+'/api/owner-local/'+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const response=await binding.fetch(request,runtime.localProductOwnerAccount);
  assert.ok(response instanceof Response);return {status:response.status,data:await response.json()};
 };
 try{
  runtime=createRuntime(config,{dataDir:dir,logger,...binding.runtimeOptions,localOwnerChatScope:{
   isOpen:()=>true,resolveScopeApproval(f,action){const row=decisions.get(f);return row?.action===action?row.approved:null},
   hasCurrentScope:b=>eligible.has(key(b)),onAuthorityChange(){coordinator?.onAuthorityChange()}
  }});
  const local=runtime.localOwnerChatScope;assert.ok(local);
  const claim=runtime.localProductOwnerAccount.start(fixture.issueAdmin());
  assert.equal(claim.status,'PENDING_OWNER_CONFIRMATION');fixture.present(claim);
  const password=secret();
  const enrolled=(await postLocal('claim',{claimCode:claim.claimCode,password,repeat:password})).data;
  assert.equal(enrolled.status,'RECORDED');
  assert.equal((await postLocal('confirm-recovery-saved',{password,recoveryCode:enrolled.recoveryCode})).data.recoverySaveStatus,'SAVED_CONFIRMED');
  const login=(await postLocal('sign-in',{password})).data;assert.equal(login.status,'SESSION_ACTIVE');
  const sessionToken=login.sessionToken,pairRequest={sessionToken,deviceId:selected};
  fixture.chooseDevice(selected);
  const paired=(await postLocal('pair-device',pairRequest)).data;assert.equal(paired.status,'DEVICE_LEASE_ACTIVE');
  const deviceToken=paired.deviceToken;
  const approved=(conversationId)=>{const b=Object.freeze({...scope,ownerId:enrolled.observation.ownerId,conversationId,deviceId:selected});eligible.add(key(b));return b};
  const a=approved('synthetic-window-a'),b=approved('synthetic-window-b');
  const grant=(approved)=>{const r=local.grant(frame('grant',approved),sessionToken,deviceToken);assert.equal(r.status,'GRANTED');return r.credential};
  const requestFrame=credential=>local.frameForRequest(new Request('http://127.0.0.1/synthetic-reviewed-chat',{headers:{'X-ELYU-Session':deviceToken,'X-ELYU-Chat-Grant':credential}}));
  const target=approved=>({role:approved.roleId,conversation:approved.conversationId});
  const af=requestFrame(grant(a)),bf=requestFrame(grant(b));
  const al=local.authority.authorize(af,target(a)),bl=local.authority.authorize(bf,target(b));
  assert.equal(local.authority.isCurrent(al),true);assert.equal(local.authority.isCurrent(bl),true);
  const fixtureJournal={admit:(s,i)=>journal.admit(s,i),lookup:(s,id)=>journal.lookup(s,id),claim:(s,id,attempt)=>journal.claim(s,id,attempt),unknown:(s,id,attempt)=>journal.unknown(s,id,attempt),commit:(s,id,attempt,r)=>journal.commit(s,id,attempt,r)};
  coordinator=createChatOperationCoordinator({authority:local.authority,journal:fixtureJournal,provider:mockProvider,allowSyntheticProvider:true});
  const submit=(f,approved,obj)=>{obj.input={id:randomUUID(),intent:'synthetic-intent',text:obj.text,reserved:5};obj.job=coordinator.submit(f,target(approved),obj.input,{publish:x=>obj.output.push(x)});jobs.push(obj.job);return obj.job};
  const ta=task('a pending'),tb=task('b pending');
  submit(af,a,ta);submit(bf,b,tb);await Promise.all([ta.start.promise,tb.start.promise]);
  assert.equal(coordinator.status(af,target(a),ta.input.id).status,'pending');
  assert.equal(coordinator.status(bf,target(b),tb.input.id).status,'pending');
  // Ordinary owner-authorized precise-window revoke, notification after commit.
  assert.equal(local.revoke(frame('revoke',a),sessionToken).status,'REVOKED');
  assert.equal(ta.signal.aborted,true);assert.equal(tb.signal.aborted,false);
  assert.equal(local.authority.isCurrent(al),false);assert.equal(local.authority.isCurrent(bl),true);
  ta.finish.done();tb.finish.done();
  assert.deepEqual(await ta.job,{status:'unavailable'});assert.deepEqual(ta.output,[]);
  assert.deepEqual(await tb.job,{status:'committed',reply:'synthetic b pending'});assert.deepEqual(tb.output,['synthetic b pending']);
  assert.equal(journal.lookup(al.scope,ta.input.id).state,'unknown');
  assert.equal(journal.lookup(bl.scope,tb.input.id).state,'committed');
  // Ordinary account handler unpair of the same device, while B has new work.
  const tc=task('b next');submit(bf,b,tc);await tc.start.promise;
  assert.equal((await postLocal('unpair-device',pairRequest)).data.status,'DEVICE_LEASE_CLOSED');
  assert.equal(tc.signal.aborted,true);assert.equal(local.authority.isCurrent(bl),false);
  tc.finish.done();assert.deepEqual(await tc.job,{status:'unavailable'});assert.deepEqual(tc.output,[]);
  assert.equal(journal.lookup(bl.scope,tc.input.id).state,'unknown');
  assert.deepEqual({...journal.totals()},{n:3,held:10,charged:3});
 }finally{for(const obj of pending.values())obj.finish.done();await Promise.allSettled(jobs);await runtime?.close();journal.close();rmSync(dir,{recursive:true,force:true})}
});
