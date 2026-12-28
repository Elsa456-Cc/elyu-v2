import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {randomBytes} from 'node:crypto';
import http from 'node:http';
import {startServer} from '../server/node/server.js';
// Real local HTTP and SQLite, synthetic explicit host consent only.
const scope={domainId:'local-http-domain',deploymentId:'local-http-deploy',roleId:'default'};
const config={AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false',SITE_USERNAME:'fixture-owner-site',SITE_PASSWORD:'fixture-site-local-only'};
const basic='Basic '+Buffer.from(config.SITE_USERNAME+':'+config.SITE_PASSWORD).toString('base64');
const secret=()=>randomBytes(24).toString('base64url');
const logger={error(){}};
function host(){
 const admins=new WeakMap(),owners=new WeakMap();
 let pending=null,allowed=true,check=()=>true,approvedRole=scope.roleId,approvedDevice=null;
 return {
  issueAdmin(){const f=Object.freeze({});admins.set(f,{action:'start',intent:null});return f},
  present(p){pending=p.intent},
  deny(){allowed=false},allow(){allowed=true},setCheck(f){check=f},selectRole(role){approvedRole=role},selectDevice(device){approvedDevice=device},
  resolveLocalAdministrator(frame,action,intent=null){const a=admins.get(frame);return a?.action===action&&a.intent===intent?scope:null},
  requestApproval({action,signal}){
   if(!allowed||signal.aborted)return null;
   const intent=action==='confirmRegistration'?pending:null;if(action==='confirmRegistration'&&!intent)return null;
   const frame=Object.freeze({});owners.set(frame,{action,intent,signal});return {frame,intent};
  },
  resolveLocalOwnerHandoff(frame,action,intent){const a=owners.get(frame);return allowed&&check(action)&&!a?.signal.aborted&&a?.action===action&&a.intent===intent?(action==='roleStatus'?{...scope,roleId:approvedRole}:scope):null},
  resolveLocalDeviceHandoff(frame,action,intent){const a=owners.get(frame);return approvedDevice&&allowed&&check(action)&&!a?.signal.aborted&&a?.action===action&&a.intent===intent?{domainId:scope.domainId,deploymentId:scope.deploymentId,deviceId:approvedDevice}:null}
 };
}
function call(url,path,body,options={}){
 const raw=JSON.stringify(body);
 const headers={Authorization:basic,Origin:url,'Content-Type':'application/json',...options.headers};
 return new Promise((resolve,reject)=>{
  const req=http.request(url+path,{method:options.method||'POST',headers},res=>{const chunks=[];res.on('data',c=>chunks.push(c));res.once('end',()=>{const text=Buffer.concat(chunks).toString();let data;try{data=JSON.parse(text)}catch{}resolve({status:res.statusCode,headers:res.headers,data})})});req.once('error',reject);req.end(options.method==='GET'?undefined:raw);
 });
}
const temp=async fn=>{const d=mkdtempSync(join(tmpdir(),'elyu-owner-http-'));try{await fn(d)}finally{rmSync(d,{recursive:true,force:true})}};
const boot=(d,localOwnerHost,overrides={})=>startServer({config,host:'127.0.0.1',port:0,dataDir:d,backendOnly:true,startScheduler:false,logger,localOwnerHost,...overrides});
const post=(app,path,b,opts)=>call(app.url,'/api/owner-local/'+path,b,opts);
const noProof=x=>{assert.notEqual(x.status,200);assert(!x.data?.recoveryCode);assert(!x.data?.sessionToken)};
test('ordinary entry without explicitly injected host cannot mount local owner HTTP or write identity',()=>temp(async dir=>{
 const a=await boot(dir,undefined);try{noProof(await post(a,'claim',{claimCode:'unused',password:secret(),repeat:secret()}));noProof(await post(a,'pair-device',{sessionToken:'not-issued',deviceId:'local-test-device'}));assert(!existsSync(join(dir,'owner-domain.sqlite')))}finally{await a.close()}
}));
test('owner HTTP binding remains disabled outside protected loopback and independent of site credentials',()=>temp(async dir=>{
 const h=host();await assert.rejects(async()=>{const unexpected=await boot(dir,h,{config:{AUTO_VAPID:'false'}});await unexpected.close()},/LOCAL_OWNER_BINDING_LOOPBACK_REQUIRED/);
 await assert.rejects(async()=>{const unexpected=await boot(dir,h,{config:{...config,ELYU_DEPLOYMENT_MODE:'true',PUBLIC_ORIGIN:'https://example.invalid'}});await unexpected.close()},/LOCAL_OWNER_BINDING_LOOPBACK_REQUIRED/);
 assert(!existsSync(join(dir,'owner-domain.sqlite')));
}));
test('actual local HTTP account claim, login, restart, recovery replacement, password change and logout maintain account-only scope',()=>temp(async dir=>{
 const h=host();let a=await boot(dir,h);const p=secret(),p2=secret(),p3=secret();try{
  const issued=a.runtime.localProductOwnerAccount.start(h.issueAdmin());assert.equal(issued.status,'PENDING_OWNER_CONFIRMATION');h.present(issued);
  const body={claimCode:issued.claimCode,password:p,repeat:p};noProof(await post(a,'claim',body,{headers:{Origin:'https://untrusted.invalid'}}));noProof(await post(a,'claim',{...body,ownerId:'not-authority'}));noProof(await post(a,'claim',body,{headers:{Authorization:''}}));
  h.deny();noProof(await post(a,'claim',body));assert(!existsSync(join(dir,'owner-domain.sqlite')));h.allow();
  const claim=await post(a,'claim',body);assert.equal(claim.status,200);assert.equal(claim.headers['cache-control'],'no-store');assert.equal(claim.data.status,'RECORDED');assert(claim.data.recoveryCode);assert.equal(claim.data.currentUse,'HOLD');const code=claim.data.recoveryCode,owner=claim.data.observation.ownerId;
  assert.equal(claim.data.recoverySaveStatus,'NOT_CONFIRMED');
  noProof(await post(a,'confirm-recovery-saved',{password:p,recoveryCode:secret()}));
  const ack=await post(a,'confirm-recovery-saved',{password:p,recoveryCode:code});assert.equal(ack.data.status,'RECORDED');assert.equal(ack.data.recoverySaveStatus,'SAVED_CONFIRMED');assert(!Object.hasOwn(ack.data,'recoveryCode'));
  noProof(await post(a,'claim',body));noProof(await post(a,'sign-in',{password:config.SITE_PASSWORD}));
  const login=await post(a,'sign-in',{password:p});assert.equal(login.data.status,'SESSION_ACTIVE');const first=login.data.sessionToken;assert.equal(login.data.observation.ownerId,owner);assert.equal(login.data.recoverySaveStatus,'SAVED_CONFIRMED');
  await a.close();a=await boot(dir,h);const reopened=await post(a,'status',{sessionToken:first});assert.equal(reopened.data.status,'SESSION_ACTIVE');assert.equal(reopened.data.recoverySaveStatus,'SAVED_CONFIRMED');
  const second=(await post(a,'sign-in',{password:p})).data.sessionToken;
  const recovery=await post(a,'recover',{recoveryCode:code,password:p2,repeat:p2});assert.equal(recovery.data.status,'RECORDED');assert(recovery.data.recoveryCode);assert.equal(recovery.data.observation.ownerId,owner);assert.equal(recovery.data.recoverySaveStatus,'NOT_CONFIRMED');
  noProof(await post(a,'status',{sessionToken:first}));noProof(await post(a,'status',{sessionToken:second}));noProof(await post(a,'sign-in',{password:p}));
  const replaced=await post(a,'replace-recovery',{password:p2});assert.equal(replaced.data.status,'RECORDED');assert(replaced.data.recoveryCode);
  const active=(await post(a,'sign-in',{password:p2})).data.sessionToken;const modified=await post(a,'change-password',{currentPassword:p2,password:p3,repeat:p3});assert.equal(modified.data.status,'RECORDED');noProof(await post(a,'status',{sessionToken:active}));
  const latest=(await post(a,'sign-in',{password:p3})).data.sessionToken;assert.equal((await post(a,'logout',{sessionToken:latest})).data.status,'SESSION_CLOSED');noProof(await post(a,'status',{sessionToken:latest}));
  assert.equal(a.runtime.env.localProductOwnerAccount,undefined);
 }finally{await a.close()}
}));
test('historical recovery table is not silently acknowledged; explicit current proof and exact consent migrate only acknowledgment',()=>temp(async dir=>{
 const {DatabaseSync}=await import('node:sqlite');
 const h=host();let a=await boot(dir,h);const password=secret();
 try{
  const pending=a.runtime.localProductOwnerAccount.start(h.issueAdmin());h.present(pending);
  const enrolled=await post(a,'claim',{claimCode:pending.claimCode,password,repeat:password});const code=enrolled.data.recoveryCode;
  await a.close();const path=join(dir,'owner-domain.sqlite'),db=new DatabaseSync(path);
  try{db.exec('ALTER TABLE product_owner_recovery_v1 DROP COLUMN saved_confirmation')}finally{db.close()}
  a=await boot(dir,h);const session=(await post(a,'sign-in',{password})).data;
  assert.equal(session.recoverySaveStatus,'NOT_CONFIRMED');
  h.deny();noProof(await post(a,'confirm-recovery-saved',{password,recoveryCode:code}));h.allow();
  const ack=await post(a,'confirm-recovery-saved',{password,recoveryCode:code});assert.equal(ack.data.recoverySaveStatus,'SAVED_CONFIRMED');
  const again=await post(a,'confirm-recovery-saved',{password,recoveryCode:code});assert.equal(again.data.recoverySaveStatus,'SAVED_CONFIRMED');
  const next=secret(),change=await post(a,'change-password',{currentPassword:password,password:next,repeat:next});assert.equal(change.data.status,'RECORDED');
  assert.equal((await post(a,'sign-in',{password:next})).data.recoverySaveStatus,'SAVED_CONFIRMED');
 }finally{await a.close()}
}));
test('acknowledgment storage failure and failed recovery-confirmation reset stay atomic',()=>temp(async dir=>{
 const {DatabaseSync}=await import('node:sqlite');
 const h=host();let a=await boot(dir,h);const password=secret();
 try{
  const pending=a.runtime.localProductOwnerAccount.start(h.issueAdmin());h.present(pending);
  const enrolled=await post(a,'claim',{claimCode:pending.claimCode,password,repeat:password}),code=enrolled.data.recoveryCode;
  await a.close();const path=join(dir,'owner-domain.sqlite'),db=new DatabaseSync(path);
  try{db.exec("CREATE TRIGGER fixture_ack_stop BEFORE UPDATE OF saved_confirmation ON product_owner_recovery_v1 BEGIN SELECT RAISE(ABORT,'fixture stop'); END")}finally{db.close()}
  a=await boot(dir,h);noProof(await post(a,'confirm-recovery-saved',{password,recoveryCode:code}));
  const first=(await post(a,'sign-in',{password})).data;assert.equal(first.recoverySaveStatus,'NOT_CONFIRMED');
  await a.close();const db2=new DatabaseSync(path);try{db2.exec('DROP TRIGGER fixture_ack_stop')}finally{db2.close()}
  a=await boot(dir,h);assert.equal((await post(a,'confirm-recovery-saved',{password,recoveryCode:code})).data.recoverySaveStatus,'SAVED_CONFIRMED');
  await a.close();const db3=new DatabaseSync(path);try{db3.exec("CREATE TRIGGER fixture_reset_ignore BEFORE UPDATE OF saved_confirmation ON product_owner_recovery_v1 WHEN NEW.saved_confirmation=0 BEGIN SELECT RAISE(IGNORE); END")}finally{db3.close()}
  a=await boot(dir,h);noProof(await post(a,'replace-recovery',{password}));assert.equal((await post(a,'status',{sessionToken:first.sessionToken})).data.recoverySaveStatus,'SAVED_CONFIRMED');
  assert.equal((await post(a,'confirm-recovery-saved',{password,recoveryCode:code})).data.recoverySaveStatus,'SAVED_CONFIRMED');
 }finally{await a.close()}
}));
test('unreceived login token can be cleared by deliberate all-session logout without changing password or recovery code',()=>temp(async dir=>{
 const h=host(),a=await boot(dir,h),password=secret();
 try{
  const pending=a.runtime.localProductOwnerAccount.start(h.issueAdmin());h.present(pending);
  const enrolled=await post(a,'claim',{claimCode:pending.claimCode,password,repeat:password});
  const lost=(await post(a,'sign-in',{password})).data.sessionToken;
  const known=(await post(a,'sign-in',{password})).data.sessionToken;
  noProof(await post(a,'logout-all',{password:secret()}));assert.equal((await post(a,'status',{sessionToken:known})).data.status,'SESSION_ACTIVE');
  const cleared=await post(a,'logout-all',{password});assert.equal(cleared.data.status,'SESSION_CLOSED');assert.equal(cleared.data.reason,'LOCAL_PRODUCT_SESSIONS_CLOSED');
  noProof(await post(a,'status',{sessionToken:known}));noProof(await post(a,'status',{sessionToken:lost}));
  assert.equal((await post(a,'sign-in',{password})).data.status,'SESSION_ACTIVE');
  assert.equal((await post(a,'confirm-recovery-saved',{password,recoveryCode:enrolled.data.recoveryCode})).data.recoverySaveStatus,'SAVED_CONFIRMED');
 }finally{await a.close()}
}));
test('host withdrawal at delivery edge withholds sensitive login token even after account lease commit',()=>temp(async dir=>{
 const h=host(),a=await boot(dir,h),password=secret();
 try{
  const pending=a.runtime.localProductOwnerAccount.start(h.issueAdmin());h.present(pending);
  assert.equal((await post(a,'claim',{claimCode:pending.claimCode,password,repeat:password})).status,200);
  let checks=0;h.setCheck(action=>action!=='signIn'||++checks<5);
  const response=await post(a,'sign-in',{password});assert.equal(response.status,409);assert.equal(response.data.reason,'LOCAL_ACCOUNT_DELIVERY_UNCONFIRMED');assert(!Object.hasOwn(response.data,'sessionToken'));
  // Lease was committed before the host delivery check. Do not claim it rolled back.
  const {DatabaseSync}=await import('node:sqlite');const db=new DatabaseSync(join(dir,'owner-domain.sqlite'),{readOnly:true});
  try{assert.equal(db.prepare('SELECT count(*) AS n FROM product_owner_sessions_v1').get().n,1)}finally{db.close()}
  h.setCheck(()=>true);assert.equal((await post(a,'logout-all',{password})).data.status,'SESSION_CLOSED');
 }finally{await a.close()}
}));

test('current local owner session can observe selected server role records across restart without issuing a grant',()=>temp(async dir=>{
 const h=host();let a=await boot(dir,h);const password=secret();
 try{
  const pending=a.runtime.localProductOwnerAccount.start(h.issueAdmin());h.present(pending);
  const enrolled=await post(a,'claim',{claimCode:pending.claimCode,password,repeat:password});assert.equal(enrolled.status,200);
  assert.equal((await a.runtime.localProductOwnerAccount.createRole('second',password)).status,'RECORDED');
  const login=await post(a,'sign-in',{password});const token=login.data.sessionToken;
  const observe=roleId=>post(a,'role-status',{sessionToken:token,roleId});
  const query=await observe('default');assert.equal(query.status,200);
  assert.deepEqual(query.data.role,{roleId:'default',status:'RECORDED'});
  assert.equal(query.data.currentUse,'HOLD');assert.equal(query.data.identityAuthority,'UNVERIFIED');assert(!query.data.sessionToken);
  h.selectRole('second');assert.deepEqual((await observe('second')).data.role,{roleId:'second',status:'RECORDED'});
  const oldSelection=await observe('default');assert.notEqual(oldSelection.status,200);assert.equal(oldSelection.data?.role,undefined);
  h.deny();const withdrawn=await observe('second');assert.notEqual(withdrawn.status,200);assert.equal(withdrawn.data?.role,undefined);h.allow();
  await a.close();a=await boot(dir,h);
  assert.deepEqual((await observe('second')).data.role,{roleId:'second',status:'RECORDED'});
  h.selectRole('missing');assert.deepEqual((await observe('missing')).data.role,{roleId:'missing',status:'NOT_RECORDED'});
  const rotated=await post(a,'change-password',{currentPassword:password,password:secret(),repeat:'invalid'});
  assert.notEqual(rotated.status,200);
  assert.deepEqual((await observe('missing')).data.role,{roleId:'missing',status:'NOT_RECORDED'});
  assert.equal((await post(a,'logout',{sessionToken:token})).data.status,'SESSION_CLOSED');
  assert.notEqual((await observe('missing')).status,200);
 }finally{await a.close()}
}));

test('local role observation stops after password renewal or withdrawal before delivery',()=>temp(async dir=>{
 const h=host(),a=await boot(dir,h),password=secret(),next=secret();
 try{
  const pending=a.runtime.localProductOwnerAccount.start(h.issueAdmin());h.present(pending);
  assert.equal((await post(a,'claim',{claimCode:pending.claimCode,password,repeat:password})).status,200);
  const token=(await post(a,'sign-in',{password})).data.sessionToken;
  let checks=0;h.setCheck(action=>action!=='roleStatus'||++checks<5);
  const withdrawn=await post(a,'role-status',{sessionToken:token,roleId:'default'});
  assert.equal(withdrawn.status,409);assert.equal(withdrawn.data.role,undefined);
  h.setCheck(()=>true);
  assert.equal((await post(a,'role-status',{sessionToken:token,roleId:'default'})).data.role.status,'RECORDED');
  assert.equal((await post(a,'change-password',{currentPassword:password,password:next,repeat:next})).status,200);
  const old=await post(a,'role-status',{sessionToken:token,roleId:'default'});assert.notEqual(old.status,200);assert.equal(old.data.role,undefined);
  const current=(await post(a,'sign-in',{password:next})).data.sessionToken;
  assert.equal((await post(a,'role-status',{sessionToken:current,roleId:'default'})).data.role.status,'RECORDED');
 }finally{await a.close()}
}));

test('explicit local owner and trusted device selection issue, observe, rotate and close only a local device lease',()=>temp(async dir=>{
 const h=host();let a=await boot(dir,h);const password=secret();
 try{
  const pending=a.runtime.localProductOwnerAccount.start(h.issueAdmin());h.present(pending);
  assert.equal((await post(a,'claim',{claimCode:pending.claimCode,password,repeat:password})).status,200);
  const account=(await post(a,'sign-in',{password})).data.sessionToken;
  const deviceId='local-test-phone';h.selectDevice(deviceId);
  const bind=()=>post(a,'pair-device',{sessionToken:account,deviceId});
  const status=deviceToken=>post(a,'device-status',{sessionToken:account,deviceId,deviceToken});
  const paired=await bind();assert.equal(paired.status,200);
  assert.equal(paired.data.status,'DEVICE_LEASE_ACTIVE');assert.equal(paired.data.currentUse,'HOLD');
  assert.equal(paired.data.identityAuthority,'UNVERIFIED');assert.equal(paired.data.device.deviceId,deviceId);
  assert.equal(paired.data.device.state,'ACTIVE');assert(paired.data.deviceToken);
  const first=paired.data.deviceToken;
  // A genuine product account/device response is not an opaque host chat scope.
  const notChatScope=a.runtime.hostScopeProvenance.checkRecordedRole(paired.data);
  assert.equal(notChatScope.status,'UNKNOWN');assert.equal(notChatScope.observation,null);
  assert.equal(notChatScope.currentUse,'HOLD');assert.equal(notChatScope.historyAccess,'HOLD');
  assert.equal((await status(first)).data.device.state,'ACTIVE');
  await a.close();a=await boot(dir,h);
  assert.equal((await status(first)).data.device.state,'ACTIVE');
  const next=(await bind()).data.deviceToken;assert(next&&next!==first);
  assert.equal((await status(first)).data.device.state,'NOT_CURRENT');
  assert.equal((await status(next)).data.device.state,'ACTIVE');
  const otherId='local-test-replacement';h.selectDevice(otherId);
  const other=(await post(a,'pair-device',{sessionToken:account,deviceId:otherId})).data.deviceToken;assert(other);
  h.selectDevice(deviceId);
  const closed=await post(a,'unpair-device',{sessionToken:account,deviceId});
  assert.equal(closed.data.device.state,'CLOSED');
  assert.equal((await status(next)).data.device.state,'NOT_CURRENT');
  h.selectDevice(otherId);
  assert.equal((await post(a,'device-status',{sessionToken:account,deviceId:otherId,deviceToken:other})).data.device.state,'ACTIVE');
  assert.equal((await post(a,'unpair-device',{sessionToken:account,deviceId:otherId})).data.device.state,'CLOSED');
 }finally{await a.close()}
}));
test('local device lease does not survive credential renewal and is not granted by site login alone',()=>temp(async dir=>{
 const h=host(),a=await boot(dir,h),password=secret(),next=secret(),deviceId='approved-local-device';
 try{
  const pending=a.runtime.localProductOwnerAccount.start(h.issueAdmin());h.present(pending);
  assert.equal((await post(a,'claim',{claimCode:pending.claimCode,password,repeat:password})).status,200);
  const token=(await post(a,'sign-in',{password})).data.sessionToken;
  const body={sessionToken:token,deviceId};
  assert.notEqual((await post(a,'pair-device',body)).status,200);
  h.selectDevice(deviceId);const paired=await post(a,'pair-device',body);assert.equal(paired.status,200);
  const deviceToken=paired.data.deviceToken;assert(deviceToken);
  h.deny();assert.notEqual((await post(a,'device-status',{...body,deviceToken})).status,200);h.allow();
  assert.equal((await post(a,'change-password',{currentPassword:password,password:next,repeat:next})).status,200);
  const current=(await post(a,'sign-in',{password:next})).data.sessionToken;
  assert.equal((await post(a,'device-status',{sessionToken:current,deviceId,deviceToken})).data.device.state,'NOT_CURRENT');
 }finally{await a.close()}
}));

test('withdrawal at local device delivery withholds the lease while a new approved pairing remains possible',()=>temp(async dir=>{
 const h=host(),a=await boot(dir,h),password=secret(),deviceId='local-test-device';
 try{
  const pending=a.runtime.localProductOwnerAccount.start(h.issueAdmin());h.present(pending);
  assert.equal((await post(a,'claim',{claimCode:pending.claimCode,password,repeat:password})).status,200);
  const sessionToken=(await post(a,'sign-in',{password})).data.sessionToken,body={sessionToken,deviceId};
  h.selectDevice(deviceId);
  let checks=0;h.setCheck(action=>action!=='pairDevice'||++checks<5);
  const lost=await post(a,'pair-device',body);assert.equal(lost.status,409);assert.equal(lost.data.deviceToken,undefined);
  h.setCheck(()=>true);
  assert.equal((await post(a,'unpair-device',body)).data.device.state,'CLOSED');
  const next=await post(a,'pair-device',body);assert.equal(next.data.device.state,'ACTIVE');assert(next.data.deviceToken);
 }finally{await a.close()}
}));

test('cold restore preserves owner and saved recovery status, still requires host approval',()=>temp(async root=>{
 const {cpSync}=await import('node:fs');
 const h=host(), password=secret(),dir=join(root,'live'),copy=join(root,'restored');
 let app=await boot(dir,h);
 try{
  const pending=app.runtime.localProductOwnerAccount.start(h.issueAdmin());h.present(pending);
  const claim=await post(app,'claim',{claimCode:pending.claimCode,password,repeat:password});
  assert.equal(claim.status,200);
  const saved=await post(app,'confirm-recovery-saved',{password,recoveryCode:claim.data.recoveryCode});
  assert.equal(saved.data.recoverySaveStatus,'SAVED_CONFIRMED');
 }finally{await app.close()}
 cpSync(dir,copy,{recursive:true});
 app=await boot(copy,h);
 try{
  h.deny();noProof(await post(app,'sign-in',{password}));h.allow();
  const login=await post(app,'sign-in',{password});
  assert.ok(login.data.sessionToken);
  assert.equal(login.data.recoverySaveStatus,'SAVED_CONFIRMED');
 }finally{await app.close()}
}));
