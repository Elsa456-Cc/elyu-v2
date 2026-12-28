import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,existsSync,renameSync,chmodSync,copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash,generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import http from 'node:http';
import {createReleaseVerifier,proofBytes} from '../server/node/release-proof.js';
import {createOwnerScopedOrdinaryChat} from '../server/node/owner-scoped-ordinary-chat.js';

const scope=Object.freeze({domainId:'isolated-installation-domain',deploymentId:'isolated-installation-deployment',roleId:'default'});
const phone='synthetic-approved-phone';
const secret=()=>randomBytes(24).toString('base64url');
const config={AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false',SITE_USERNAME:'test-site',SITE_PASSWORD:secret()};
const basic='Basic '+Buffer.from(config.SITE_USERNAME+':'+config.SITE_PASSWORD).toString('base64');
const logger={error(){}};
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'elyu-installation-anchor-'));
 const dataDir=join(root,'product'),hostDir=join(root,'installer');
 mkdirSync(dataDir,{mode:0o700});mkdirSync(hostDir,{mode:0o700});
 const file=join(hostDir,'owner-installation.sqlite');
 const admins=new WeakMap(),owners=new WeakMap();
 let open=true,installed=true,deviceApproved=true,pending=null,credentialSelection=null,httpDevice=phone;
 function frame(action,selected=scope,intent=null){const value=Object.freeze({});admins.set(value,{action,selected,intent});return value}
 const resolveInstallerApproval=(value,action,intent=null)=>{
  const row=admins.get(value);return installed&&row?.action===action&&row.intent===intent?row.selected:null;
 };
 return {root,dataDir,file,frame,resolveInstallerApproval,isOpen:()=>open,present:out=>{pending=out.intent},withdraw:()=>{installed=false},deviceAllowed:v=>{deviceApproved=v},chooseCredential:v=>{credentialSelection=v},chooseHttpDevice:v=>{httpDevice=v},resolveDeviceCredentialApproval:(value,action,intent)=>{const row=owners.get(value);return installed&&deviceApproved&&row?.action===action&&row.intent===intent&&!row.signal.aborted?credentialSelection:null},
  runtimeOptions:{
   resolveInstallerApproval,isOpen:()=>open,
   requestOwnerApproval:({action,signal})=>{
    if(!installed||signal.aborted||action==='confirmRegistration'&&!pending)return null;
    const value=Object.freeze({}),intent=action==='confirmRegistration'?pending:null;
    owners.set(value,{action,signal,intent});return {frame:value,intent};
   },
   resolveOwnerApproval:(value,action,intent)=>{const row=owners.get(value);return installed&&row?.action===action&&row.intent===intent&&!row.signal.aborted?scope:null},
   resolveDeviceApproval:(value,action,intent)=>{const row=owners.get(value);return installed&&deviceApproved&&row?.action===action&&row.intent===intent&&!row.signal.aborted?{domainId:scope.domainId,deploymentId:scope.deploymentId,deviceId:httpDevice}:null}
  },cleanup:()=>{open=false;rmSync(root,{recursive:true,force:true})}
 };
}
// Reverify the same non-installable byte sequence in a new verifier. The private
// key only exists in this test process and signs the synthetic fixture, not a release.
function testProofFactory(){
 const pair=generateKeyPairSync('ed25519');
 return async(label='fixture-a')=>{
  const bytes=Buffer.from('synthetic non-installable fixture:'+label);
  const manifest={keyId:'test-root',build:label,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  const releaseVerifier=createReleaseVerifier({releaseRoots:[['test-root',pair.publicKey]],extensionRoots:[]});
  return {releaseVerifier,release:{manifest,signature:sign(null,proofBytes('release',manifest),pair.privateKey).toString('base64url'),artifact:[bytes]}};
 };
}
import {startInstalledOwner} from '../server/node/installed-owner.mjs';
function inputs(f,proof,mode='initialize'){
 return {...proof,mode,file:f.file,dataDir:f.dataDir,config,logger,
  frame:f.frame(mode==='initialize'?'bindInstallation':'resumeInstallation'),
  approvals:{...f.runtimeOptions,resolveDeviceCredentialApproval:f.resolveDeviceCredentialApproval},
  scopeHost:{isOpen:f.isOpen,resolveScopeApproval(){return null},hasCurrentScope(){return false},onAuthorityChange(){}}};
}
function post(app,path,body){return new Promise((done,reject)=>{
 const req=http.request(app.url+'/api/owner-local/'+path,{method:'POST',headers:{Authorization:basic,Origin:app.url,'Content-Type':'application/json'}},res=>{
  let text='';res.on('data',chunk=>text+=chunk);res.once('end',()=>{let data;try{data=JSON.parse(text)}catch{}done({status:res.statusCode,data})});
 });req.once('error',reject);req.end(JSON.stringify(body));
})}
test('protected local HTTP first use joins approved durable device and ordinary chat in the same runtime',{timeout:25000},async()=>{
 const f=fixture(),verify=testProofFactory(),previousFetch=globalThis.fetch;
 let app,consumer;
 const profile='isolated-fixture',endpoint='https://fixture.invalid/responses',model='fixture-model',access='fixture-only-feature-access';
 const cap={dailyTokens:100000,monthlyMicroUsd:1000000,callTokens:10000,callMicroUsd:100000};
 const cfg={...config,PRIVATE_TEST:'true',FEATURE_ACCESS_TOKEN:access,RATE_SALT:'synthetic-fixture-rate-salt',
  GROUP_FIXTURE_KEY:'synthetic-only-no-provider-key',GROUP_MODEL_PROFILES:JSON.stringify([{id:profile,name:'fixture',model,endpoint,format:'responses',apiKeyEnv:'GROUP_FIXTURE_KEY'}]),
  BUDGET_ENABLED:'true',BUDGET_CONFIG_JSON:JSON.stringify({global:cap,pools:{general:cap,voice:cap,health:cap},rates:{'https://fixture.invalid|fixture-model':{unit:'tokens',inputMicroUsdPerMillion:1000000,outputMicroUsdPerMillion:1000000}}})};
 const decisions=new WeakMap(),approvedRequests=new WeakMap(),eligible=new Set();
 const key=b=>JSON.stringify([b.domainId,b.ownerId,b.deploymentId,b.roleId,b.conversationId,b.deviceId]);
 const localOwnerScopeHost={isOpen:f.isOpen,resolveScopeApproval(value,action){const row=decisions.get(value);return row?.action===action?row.approved:null},hasCurrentScope:b=>eligible.has(key(b)),onAuthorityChange(){}};
 const open=async mode=>startInstalledOwner({...inputs(f,await verify(),mode),config:cfg,scopeHost:localOwnerScopeHost});
 try{
  let opened=await open('initialize');app=opened.server;
  const claim=app.runtime.localProductOwnerAccount.start(f.frame('start'));f.present(claim);
  const password=secret(),enrolled=(await post(app,'claim',{claimCode:claim.claimCode,password,repeat:password})).data;
  assert.equal(enrolled.status,'RECORDED');
  const login=(await post(app,'sign-in',{password})).data;assert.equal(login.status,'SESSION_ACTIVE');
  const owner=enrolled.observation.ownerId,device=generateKeyPairSync('ed25519');
  const publicKey=device.publicKey.export({type:'spki',format:'der'}).toString('base64url');
  const select=x=>f.chooseCredential({domainId:scope.domainId,deploymentId:scope.deploymentId,ownerId:owner,...x});
  const proofOf=p=>sign(null,Buffer.from(p.challenge,'base64url'),device.privateKey).toString('base64url');
  const credential=(action,selection)=>{
   select(selection);
   const frame=opened.binding.requestDeviceCredentialApproval({action,origin:app.url,signal:new AbortController().signal});
   const controller=app.runtime.localOwnerDeviceCredentials;
   const challenge=controller.begin(frame,login.sessionToken,action);assert.equal(challenge.status,'PROOF_REQUIRED');
   return controller.finish(frame,login.sessionToken,challenge.challengeId,proofOf(challenge));
  };
  const bound=credential('enroll',{publicKey});assert.equal(bound.status,'BOUND');
  const deviceId=bound.device.deviceId;
  const first=credential('lease',{deviceId});assert.equal(first.status,'DEVICE_LEASE_ACTIVE');
  assert.equal((await post(app,'device-status',{sessionToken:login.sessionToken,deviceId,deviceToken:first.deviceToken})).status!==200,true,'HTTP still needs approval of the selected exact new device');
  f.chooseHttpDevice(deviceId);
  const deviceStatus=await post(app,'device-status',{sessionToken:login.sessionToken,deviceId,deviceToken:first.deviceToken});
  assert.equal(deviceStatus.status,200);assert.equal(deviceStatus.data.device.state,'ACTIVE');
  const mintScope=deviceToken=>{
   const approved=Object.freeze({...scope,ownerId:owner,conversationId:'fixture-first-window',deviceId});
   const frame=Object.freeze({});decisions.set(frame,{action:'grant',approved});eligible.add(key(approved));
   const local=app.runtime.localOwnerChatScope;assert.ok(local);
   const grant=local.grant(frame,login.sessionToken,deviceToken);assert.equal(grant.status,'GRANTED');
   const req=new Request('http://127.0.0.1/synthetic-reviewed-chat',{headers:{'X-ELYU-Session':deviceToken,'X-ELYU-Chat-Grant':grant.credential}});
   const lease=local.authority.authorize(local.frameForRequest(req),{role:approved.roleId,conversation:approved.conversationId});
   assert.equal(local.authority.isCurrent(lease),true);
   return lease;
  };
  let calls=0;
  globalThis.fetch=async(url,opt)=>{assert.equal(String(url),endpoint);calls++;return Response.json({model,output_text:'synthetic first reply',usage:{input_tokens:30,output_tokens:10,total_tokens:40}})};
  function makeConsumer(){const local=app.runtime.localOwnerChatScope;return createOwnerScopedOrdinaryChat({runtime:app.runtime,authority:local.authority,env:app.runtime.env,isolated:true,
   resolveApprovedRequest(value,s){const e=approvedRequests.get(value);if(!e||e!==s.conversation)return null;
    return new Request('http://127.0.0.1/api/chat',{method:'POST',headers:{Origin:'http://127.0.0.1','Content-Type':'application/json','X-Feature-Access':access},body:JSON.stringify({modelId:profile,persona:{name:'synthetic'},memory:{summary:''},history:[{role:'user',content:'first local chat'}]})});
   }})}
  const lease=mintScope(first.deviceToken);consumer=makeConsumer();const approval=Object.freeze({});approvedRequests.set(approval,'fixture-first-window');
  const reply=await consumer.submit(lease,approval);assert.equal(reply.status,'response');assert.equal((await reply.response.json()).reply,'synthetic first reply');
  assert.deepEqual(await consumer.submit(lease,approval),{status:'unavailable'});assert.equal(calls,1);
  const charge=async()=>(await app.runtime.env.CHAT_LIMITER.getByName('chat-global').budgetStatus()).scopes.general;
  const saved=await charge();assert.equal(saved.reportedTokens,40);
  consumer.close();await app.close();app=null;
  opened=await open('resume');app=opened.server;
  assert.equal((await post(app,'status',{sessionToken:login.sessionToken})).data.status,'SESSION_ACTIVE');
  const next=credential('lease',{deviceId});assert.equal(next.status,'DEVICE_LEASE_ACTIVE');
  consumer=makeConsumer();assert.deepEqual(await consumer.submit(lease,approval),{status:'unavailable'});assert.equal((await charge()).reportedTokens,40);assert.equal(calls,1);
  const newLease=mintScope(next.deviceToken);assert.equal(app.runtime.localOwnerChatScope.authority.isCurrent(newLease),true);
  f.withdraw();assert.equal(app.runtime.localOwnerChatScope.authority.isCurrent(newLease),false);
 }finally{consumer?.close();await app?.close();globalThis.fetch=previousFetch;f.cleanup()}
});

test('startup checks precede installation and resume never silently initializes',async t=>{
 const f=fixture(),signFixture=testProofFactory();t.after(f.cleanup);
 const valid=inputs(f,await signFixture());
 await assert.rejects(startInstalledOwner({...valid,config:{}}),/INSTALLER_APPROVAL_REQUIRED/);
 await assert.rejects(startInstalledOwner({...valid,mode:'auto'}),/INSTALLER_APPROVAL_REQUIRED/);
 await assert.rejects(startInstalledOwner({...valid,scopeHost:null}),/INSTALLER_APPROVAL_REQUIRED/);
 await assert.rejects(startInstalledOwner(inputs(f,await signFixture(),'resume')),/INSTALLATION_RECORD_UNAVAILABLE/);
 const wrong=inputs(f,await signFixture());
 wrong.release.artifact=[Buffer.from('unrelated fixture')];
 await assert.rejects(startInstalledOwner(wrong),/RELEASE_VERIFICATION_REQUIRED/);
 assert.equal(existsSync(f.file),false);
 assert.equal(existsSync(join(f.dataDir,'owner-domain.sqlite')),false);
});
test('independent resume approval, release matching and closed attachment lifetime',async t=>{
 const f=fixture(),signFixture=testProofFactory();t.after(f.cleanup);
 const initial=inputs(f,await signFixture());
 const {server,binding}=await startInstalledOwner(initial);
 try{
  assert.ok(binding.resolveLocalAdministrator(f.frame('start'),'start'));
  assert.equal((await fetch(server.url+'/api/chat',{method:'POST'})).status,404);
 }finally{await server.close()}
 assert.equal(binding.resolveLocalAdministrator(f.frame('start'),'start'),null);
 await assert.rejects(startInstalledOwner(initial),/INSTALLER_APPROVAL_REQUIRED/);
 await assert.rejects(startInstalledOwner(inputs(f,await signFixture())),/INSTALLATION_RECORD_UNAVAILABLE/);
 await assert.rejects(startInstalledOwner(inputs(f,await signFixture('different'),'resume')),/INSTALLATION_RECORD_UNAVAILABLE/);
 const next=inputs(f,await signFixture(),'resume');
 await assert.rejects(startInstalledOwner({...next,frame:f.frame('start')}),/INSTALLATION_RECORD_UNAVAILABLE/);
 const reopened=await startInstalledOwner(next);
 await reopened.server.close();
 await assert.rejects(startInstalledOwner(next),/INSTALLER_APPROVAL_REQUIRED/);
});

test('approval withdrawal during verification leaves installation unallocated',async t=>{
 const f=fixture();t.after(f.cleanup);
 const input=inputs(f,await testProofFactory()());
 const chunks=input.release.artifact;
 input.release.artifact=(async function*(){yield* chunks;f.withdraw()})();
 await assert.rejects(startInstalledOwner(input),/INSTALLATION_RECORD_UNAVAILABLE/);
 assert.equal(existsSync(f.file),false);
});
test('a directory switch during verification stops before writing an installation',async t=>{
 const f=fixture();t.after(f.cleanup);
 const input=inputs(f,await testProofFactory()());
 const chunks=input.release.artifact;
 input.release.artifact=(async function*(){
  yield* chunks;
  renameSync(f.dataDir,f.dataDir+'-prior');
  mkdirSync(f.dataDir,{mode:0o700});
 })();
 await assert.rejects(startInstalledOwner(input),/INSTALLER_APPROVAL_REQUIRED/);
 assert.equal(existsSync(f.file),false);
});
test('loss of directory privacy closes the attachment until a fresh resume',async t=>{
 const f=fixture();t.after(f.cleanup);
 const app=await startInstalledOwner(inputs(f,await testProofFactory()()));
 try{
  chmodSync(f.dataDir,0o755);
  assert.equal(app.binding.resolveLocalAdministrator(f.frame('start'),'start'),null);
  chmodSync(f.dataDir,0o700);
  assert.equal(app.binding.resolveLocalAdministrator(f.frame('start'),'start'),null);
 }finally{await app.server.close()}
});
