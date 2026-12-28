import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createRuntime} from '../server/node/runtime.js';
import {createOwnerScopedToolPermission} from '../server/node/owner-scoped-tool-permission.js';

const domain=Object.freeze({domainId:'synthetic-domain',deploymentId:'synthetic-deployment',roleId:'synthetic-role'});
const phone='synthetic-phone';
const unrelatedPhone='synthetic-second-phone';
const unavailable={status:'unavailable'};
const approved=(accountId,revision,tool,byAI)=>({status:'permission_current_observed',accountId,revision,tool,byAI});
async function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'elyu-owner-tool-permission-'));
 const key=randomBytes(32).toString('hex'),otherKey=randomBytes(32).toString('hex');
 let runtime,service;
 t.after(async()=>{try{service?.close();await runtime?.close()}finally{rmSync(dir,{recursive:true,force:true})}});
 const frames=new WeakMap(),approvals=new WeakMap();
 const frame=(action,intent=null,deviceId=phone)=>{const f=Object.freeze({});frames.set(f,{action,intent,deviceId});return f};
 const find=(f,a,i)=>{const row=frames.get(f);return row?.action===a&&row.intent===i?domain:null};
 runtime=createRuntime({AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false',PRIVATE_TEST:'true',TOOL_OWNER_KEYS:JSON.stringify([key,otherKey])},{dataDir:dir,logger:{error(){}},
  resolveLocalAdministrator:find,resolveLocalOwnerHandoff:find,
  resolveLocalDeviceHandoff:(f,a,i)=>find(f,a,i)?{domainId:domain.domainId,deploymentId:domain.deploymentId,deviceId:frames.get(f).deviceId}:null,
  enableLocalOwnerClaimCodes:true,enableLocalOwnerRecoveryCodes:true,enableLocalProductSessions:true});
 const account=runtime.localProductOwnerAccount;
 const p=randomBytes(24).toString('base64url');
 const pending=account.start(frame('start'));assert.equal(pending.status,'PENDING_OWNER_CONFIRMATION');
 const owner=await account.confirmRegistration(frame('confirmRegistration',pending.intent),pending.intent,p,p,pending.claimCode);assert.equal(owner.status,'RECORDED');
 const session=await account.signIn(frame('signIn'),p);assert.equal(session.status,'SESSION_ACTIVE');
 const pair=(deviceId)=>{const o=account.pairDevice(frame('pairDevice',null,deviceId),session.sessionToken,deviceId);assert.equal(o.status,'DEVICE_LEASE_ACTIVE');return o};
 const paired=pair(phone),paired2=pair(unrelatedPhone);
 const ledger=runtime.env.CHECKIN_COORDINATOR.getByName('checkin-global');
 const register=async toolKey=>ledger.toolPermission('register',toolKey);
 const tools=await register(key),otherTools=await register(otherKey);
 const grant=(toolKey,acct,revision,grants)=>ledger.toolPermission('update',toolKey,{id:acct.id,revision,grants});
 const weather={tool:'weather',roleId:domain.roleId,enabled:true,ai:false};
 const search={tool:'search',roleId:domain.roleId,enabled:true,ai:true};
 await grant(key,tools,0,[weather,search]);await grant(otherKey,otherTools,0,[weather]);
 let current=true;
 const options={runtime,isolated:true,resolveApprovedPermission(f){return current?approvals.get(f):null}};
 service=createOwnerScopedToolPermission(options);
 function approve({tool='weather',byAI=false,revision=1,deviceId=phone,deviceToken=paired.deviceToken,toolKey=key,toolAccount=tools,token=tools.token}={}){
  const f=Object.freeze({});approvals.set(f,Object.freeze({...domain,ownerId:owner.observation.ownerId,deviceId,toolAccountId:toolAccount.id,revision,tool,byAI,requestId:'synthetic-status-check',
   sessionToken:session.sessionToken,deviceToken,roleFrame:frame('roleStatus'),deviceFrame:frame('deviceStatus',null,deviceId),toolOwnerKey:toolKey,toolExecution:toolAccount.id+'.'+token}));return f;
 }
 return {service,options,approve,tools,otherTools,key,otherKey,grant,weather,search,ledger,paired,paired2,unrelatedPhone,
  claimedCount(){const db=new DatabaseSync(join(dir,'coordinator.sqlite'),{readOnly:true});try{return db.prepare('SELECT COUNT(*) AS n FROM tool_calls').get().n}finally{db.close()}},
  withdraw(){current=false}, unbind(id){const result=account.unpairDevice(frame('unpairDevice',null,id),session.sessionToken,id);assert.equal(result.status,'DEVICE_LEASE_CLOSED')},
  close(){service.close()}};
}

test('separate current own tool grant observed with actual product owner and paired device; no text scope or request claim',async t=>{
 const f=await fixture(t);
 assert.deepEqual(await f.service.observe(Object.freeze({})),unavailable);
 assert.deepEqual(await f.service.observe(f.approve()),approved(f.tools.id,1,'weather',false));
 assert.deepEqual(await f.service.observe(f.approve({tool:'search',byAI:true})),approved(f.tools.id,1,'search',true));
 assert.deepEqual(await f.service.observe(f.approve({tool:'weather',byAI:true})),unavailable);
 // A genuine independent tool account alone does not replace the exact approved account.
 assert.deepEqual(await f.service.observe(f.approve({toolKey:f.otherKey})),unavailable);
 // The status check has not dispatched anything or claimed a request ID; current
 // tool account status remains at the original owner-managed revision.
 assert.equal((await f.ledger.toolPermission('status',f.key)).revision,1);
 assert.equal((await f.ledger.toolPermission('status',f.otherKey)).revision,1);
 assert.equal(f.claimedCount(),0);
 assert.throws(()=>createOwnerScopedToolPermission({...f.options,isolated:false}),/ISOLATED/);
 assert.throws(()=>createOwnerScopedToolPermission({...f.options,runtime:{...f.options.runtime,env:{...f.options.runtime.env,ELYU_DEPLOYMENT_MODE:'true'}}}),/ISOLATED/);
 f.withdraw();assert.deepEqual(await f.service.observe(f.approve()),unavailable);
});

test('current tool grant revision and owner revoke remain authoritative; a second device stays separately approved',async t=>{
 const f=await fixture(t),first=f.approve(),second=f.approve({deviceId:f.unrelatedPhone,deviceToken:f.paired2.deviceToken});
 assert.deepEqual(await f.service.observe(first),approved(f.tools.id,1,'weather',false));
 assert.deepEqual(await f.service.observe(second),approved(f.tools.id,1,'weather',false));
 f.unbind(phone);
 assert.deepEqual(await f.service.observe(first),unavailable);
 assert.deepEqual(await f.service.observe(second),approved(f.tools.id,1,'weather',false));
 await f.grant(f.key,f.tools,1,[f.weather,f.search]);
 assert.deepEqual(await f.service.observe(second),unavailable);
 const newApproval=f.approve({deviceId:f.unrelatedPhone,deviceToken:f.paired2.deviceToken,revision:2});
 assert.deepEqual(await f.service.observe(newApproval),approved(f.tools.id,2,'weather',false));
 const rotated=await f.ledger.toolPermission('rotate',f.key,{id:f.tools.id,revision:2});
 assert.deepEqual(await f.service.observe(newApproval),unavailable);
 const renewed=f.approve({deviceId:f.unrelatedPhone,deviceToken:f.paired2.deviceToken,revision:3,token:rotated.token});
 assert.deepEqual(await f.service.observe(renewed),approved(f.tools.id,3,'weather',false));
 await f.ledger.toolPermission('revoke',f.key,{id:f.tools.id,revision:3});
 assert.deepEqual(await f.service.observe(renewed),unavailable);
 const independent=f.approve({deviceId:f.unrelatedPhone,deviceToken:f.paired2.deviceToken,toolKey:f.otherKey,toolAccount:f.otherTools,token:f.otherTools.token});
 assert.deepEqual(await f.service.observe(independent),approved(f.otherTools.id,1,'weather',false));
 f.close();assert.deepEqual(await f.service.observe(independent),unavailable);
});

test('withdrawing independent approval during permission status read suppresses the observation',async t=>{
 const f=await fixture(t);
 const pending=f.service.observe(f.approve());f.withdraw();
 assert.deepEqual(await pending,unavailable);assert.equal(f.claimedCount(),0);
});
