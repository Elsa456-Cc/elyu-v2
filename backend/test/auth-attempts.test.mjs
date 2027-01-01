import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,createHash,generateKeyPairSync} from 'node:crypto';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {SqliteStorage} from '../server/node/sqlite.js';
import {createAuthAttemptLedger} from '../src/auth-attempts.js';
import {startServer} from '../server/node/server.js';
import {startCompatibility} from '../server/node/compatibility-entry.mjs';
import {createRuntime} from '../server/node/runtime.js';
const temp=()=>fs.mkdtempSync(join(tmpdir(),'elyu-auth-test-'));
const hash=x=>createHash('sha256').update(x).digest('hex');
const secret=()=>randomBytes(24).toString('base64url');
const fixtureConfig={AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false',SITE_USERNAME:'fixture-account',SITE_PASSWORD:secret()};
const basic=(user,pass)=>'Basic '+Buffer.from(user+':'+pass).toString('base64');
const goodBasic=basic(fixtureConfig.SITE_USERNAME,fixtureConfig.SITE_PASSWORD);
const budget=fs.readFileSync(new URL('../server/node/budget-config.example.json',import.meta.url),'utf8');
const compatConf=(dir,extra={})=>({PRIVATE_TEST:'true',FEATURE_ACCESS_TOKEN:secret(),RATE_SALT:secret(),BUDGET_ENABLED:'true',BUDGET_CONFIG_JSON:budget,PORT:'0',HOST:'127.0.0.1',ELYU_COMPAT_DATA_DIR:dir,AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false',...extra});
const source=n=>hash('source-'+n);
const assertBlocked=r=>{assert.equal(r.allowed,false);assert.ok(r.retryAfter>0)};
test('persistent source cooldown, success neither leaks nor clears other failures, blocked retries never extend it',()=>{
 const dir=temp();let store;
 try{
  let clock=1700000000000;const open=()=>{store=new SqliteStorage(join(dir,'auth.sqlite'));return createAuthAttemptLedger(store,{clock:()=>clock})};let ledger=open();
  for(let i=0;i<8;i++)assert.equal(ledger.check('feature',source(1),'failure').allowed,true);
  let blocked=ledger.check('feature',source(1),'success');assertBlocked(blocked);const retry=blocked.retryAfter;
  assert.equal(ledger.check('feature',source(2),'success').allowed,true);
  store.close();ledger=open();
  assert.deepEqual(ledger.check('feature',source(1),'success'),blocked);
  clock+=1000;assert.equal(ledger.check('feature',source(1),'failure').retryAfter,retry-1);
  clock+=600000;assert.equal(ledger.check('feature',source(1),'success').allowed,true);
  assert.equal(store.sql.exec('SELECT count(*) AS n FROM auth_attempts_v1').toArray()[0].n,0);
  assert.throws(()=>ledger.check('not-a-domain',source(1),'failure'),/AUTH_ATTEMPT_INPUT/);
 }finally{store?.close();fs.rmSync(dir,{recursive:true,force:true})}
});
test('rotating sources and supplied credential names cannot evade fixed domain or shared deployment ceilings, storage bounded',()=>{
 const dir=temp(),store=new SqliteStorage(join(dir,'auth.sqlite'));const ledger=createAuthAttemptLedger(store);
 try{
  for(let i=0;i<30;i++)assert.equal(ledger.check('site',source(i),'failure').allowed,true);
  assertBlocked(ledger.check('site',source(100),'failure'));
  for(let i=0;i<30;i++)assert.equal(ledger.check('feature',source(i),'failure').allowed,true);
  assertBlocked(ledger.check('feature',source(100),'success'));
  for(let i=0;i<20;i++)assert.equal(ledger.check('voice',source(i),'failure').allowed,true);
  assertBlocked(ledger.check('owner',source(100),'failure'));
  for(let i=0;i<100;i++)assertBlocked(ledger.check('voice',source(200+i),'failure'));
  assert.equal(store.sql.exec('SELECT count(*) AS n FROM auth_attempts_v1').toArray()[0].n,80);
 }finally{store.close();fs.rmSync(dir,{recursive:true,force:true})}
});
test('owner reservations are atomic before slow proof; success refunds only its own slot, crash conservatively counts',()=>{
 const dir=temp();let store;
 try{
  let clock=1700000000000;const open=()=>{store=new SqliteStorage(join(dir,'auth.sqlite'));return createAuthAttemptLedger(store,{clock:()=>clock})};let ledger=open();
  const attempts=Array.from({length:8},()=>ledger.begin('owner',source(1)));
  assert(attempts.every(r=>r.allowed));assertBlocked(ledger.begin('owner',source(1)));
  attempts[0].finish(true);attempts[0].finish(true);assert.equal(store.sql.exec('SELECT count(*) AS n FROM auth_attempts_v1').toArray()[0].n,7);
  const replacement=ledger.begin('owner',source(1));assert(replacement.allowed);attempts[0].finish(true);assertBlocked(ledger.begin('owner',source(1)));
  store.close();ledger=open();
  assertBlocked(ledger.begin('owner',source(1)));
  clock+=60000;const next=ledger.begin('owner',source(1));assert(next.allowed);
  next.finish(true);assert.equal(store.sql.exec("SELECT count(*) AS n FROM auth_attempts_v1 WHERE domain='owner'").toArray()[0].n,8,'refund must not remove earlier failed/crashed slots');
  clock+=1;const foreign=ledger.begin('owner',source(2));assert(foreign.allowed);foreign.finish(false);
  clock-=2;assert.throws(()=>ledger.begin('owner',source(2)),/AUTH_CLOCK_UNAVAILABLE/);
  clock+=600001;assert(ledger.begin('owner',source(2)).allowed);
 }finally{store?.close();fs.rmSync(dir,{recursive:true,force:true})}
});
test('legacy source failures and cooldown persist through upgrade until their prior expiry',()=>{
 const dir=temp(),store=new SqliteStorage(join(dir,'auth.sqlite'));let clock=1700000000000;const ledger=createAuthAttemptLedger(store,{clock:()=>clock});
 try{
  store.sql.exec('CREATE TABLE feature_auth_attempts(ip_hash TEXT PRIMARY KEY, failures INTEGER NOT NULL, window_start INTEGER NOT NULL, blocked_until INTEGER NOT NULL, updated_at INTEGER NOT NULL)');
  store.sql.exec('INSERT INTO feature_auth_attempts VALUES (?,?,?,?,?)',source(1),7,clock-1000,0,clock);
  store.sql.exec('INSERT INTO feature_auth_attempts VALUES (?,?,?,?,?)',source(2),8,clock-1000,clock+5000,clock);
  assert.equal(ledger.check('feature',source(1),'failure',true).allowed,true);assertBlocked(ledger.check('feature',source(1),'success',true));
  assertBlocked(ledger.check('voice',source(2),'success',true));
  clock+=600001;assert.equal(ledger.check('feature',source(1),'success',true).allowed,true);assert.equal(ledger.check('voice',source(2),'success',true).allowed,true);
 }finally{store.close();fs.rmSync(dir,{recursive:true,force:true})}
});
test('real compatibility HTTP: concurrent Basic failures atomic; spoofed peer headers and restart do not clear cooldown',async()=>{
 const dir=temp(),conf=compatConf(dir,fixtureConfig);let app;
 try{
  app=await startCompatibility({environment:conf});
  const invalid=await Promise.all(Array.from({length:13},(_,i)=>fetch(app.url+'/api/version',{headers:{Authorization:basic('name-'+i,secret()),'X-Forwarded-For':'192.0.2.'+(i+1),'CF-Connecting-IP':'198.51.100.'+(i+1)}})));
  assert.equal(invalid.filter(r=>r.status===401).length,10);assert.equal(invalid.filter(r=>r.status===429).length,3);
  assert.equal((await fetch(app.url+'/api/version',{headers:{Authorization:goodBasic}})).status,429);
  await app.close();app=await startCompatibility({environment:conf});
  const blocked=await fetch(app.url+'/api/version',{headers:{Authorization:goodBasic,'X-Forwarded-For':'203.0.113.50'}});assert.equal(blocked.status,429);assert(Number(blocked.headers.get('Retry-After'))>0);
  const db=new DatabaseSync(join(dir,'chat-limits.sqlite'),{readOnly:true});
  try{const rows=db.prepare("SELECT source_digest,domain FROM auth_attempts_v1").all();assert.equal(rows.length,10);assert(rows.every(r=>r.domain==='site'&&/^[a-f0-9]{64}$/.test(r.source_digest)));assert.equal(new Set(rows.map(r=>r.source_digest)).size,1)}finally{db.close()}
  assert.equal((await fetch(app.url+'/_healthz')).status,200,'watchdog health must not be locked by credential cooldown');
 }finally{await app?.close();fs.rmSync(dir,{recursive:true,force:true})}
});
test('real compatibility HTTP: protected feature proof persists and rejects spoofed source; limiter storage error fails closed',async()=>{
 const dir=temp(),conf=compatConf(dir);let app;
 try{
  app=await startCompatibility({environment:conf});
  for(let i=0;i<8;i++)assert.equal((await fetch(app.url+'/api/access/check',{headers:{'X-Feature-Access':secret(),'X-Forwarded-For':'192.0.2.'+(i+1),'CF-Connecting-IP':'198.51.100.'+(i+1)}})).status,403);
  await app.close();app=await startCompatibility({environment:conf});
  assert.equal((await fetch(app.url+'/api/access/check',{headers:{'X-Feature-Access':conf.FEATURE_ACCESS_TOKEN}})).status,429);
  const db=new DatabaseSync(join(dir,'chat-limits.sqlite'));
  try{db.exec('DROP TABLE auth_attempts_v1; CREATE TABLE auth_attempts_v1 (id TEXT PRIMARY KEY)')}finally{db.close()}
  assert.equal((await fetch(app.url+'/api/access/check',{headers:{'X-Feature-Access':conf.FEATURE_ACCESS_TOKEN}})).status,503);
 }finally{await app?.close();fs.rmSync(dir,{recursive:true,force:true})}
});
function hostFixture(){
 const scope={domainId:'auth-fixture',deploymentId:'auth-deployment',roleId:'default'};
 const admin=Object.freeze({}),frames=new WeakMap();let pending=null,requests=0,allow=true;
 const h={
  resolveLocalAdministrator(frame,action,intent){return frame===admin&&action==='start'&&intent===null?scope:null},
  requestApproval({action,signal}){requests++;if(!allow)return null;const intent=action==='confirmRegistration'?pending:null;const frame=Object.freeze({});frames.set(frame,{action,intent,signal});return {frame,intent}},
  resolveLocalOwnerHandoff(frame,action,intent){const f=frames.get(frame);return f?.action===action&&f.intent===intent&&!f.signal.aborted?scope:null}
 };
 return {scope,admin,h,requests:()=>requests,deny(){allow=false},allow(){allow=true},present(x){pending=x.intent},frame(action,intent=null){const frame=Object.freeze({});frames.set(frame,{action,intent,signal:new AbortController().signal});return frame}};
}
const boot=(dir,fixture)=>startServer({config:fixtureConfig,host:'127.0.0.1',port:0,dataDir:dir,backendOnly:true,startScheduler:false,localOwnerHost:fixture.h,logger:{error(){}}});
const post=(app,path,body,extras={})=>fetch(app.url+'/api/owner-local/'+path,{method:'POST',headers:{Authorization:goodBasic,Origin:app.url,'Content-Type':'application/json',...extras},body:JSON.stringify(body)});
test('real owner HTTP: prove success refunded, credential attempts share scope across operations/restart; private authorized recovery remains independent',async()=>{
 const dir=temp(),fixture=hostFixture(),password=secret(),next=secret();let app;
 try{
  app=await boot(dir,fixture);
  const pending=app.runtime.localProductOwnerAccount.start(fixture.admin);fixture.present(pending);
  const claim=await post(app,'claim',{password,repeat:password,claimCode:pending.claimCode});assert.equal(claim.status,200);
  const {recoveryCode}=await claim.json();
  const login=await post(app,'sign-in',{password});assert.equal(login.status,200);const sessionToken=(await login.json()).sessionToken;
  let db=new DatabaseSync(join(dir,'chat-limits.sqlite'),{readOnly:true});try{assert.equal(db.prepare('SELECT count(*) AS n FROM auth_attempts_v1').get().n,0)}finally{db.close()}
  fixture.deny();for(let i=0;i<12;i++)assert.equal((await post(app,'sign-in',{password:secret()})).status,403);fixture.allow();
  db=new DatabaseSync(join(dir,'chat-limits.sqlite'),{readOnly:true});try{assert.equal(db.prepare('SELECT count(*) AS n FROM auth_attempts_v1').get().n,0,'host-denied requests are not charged')}finally{db.close()}
  for(let i=0;i<8;i++){
   let res;
   if(i%2)res=await post(app,'sign-in',{password:secret()},{'X-Forwarded-For':'192.0.2.'+(i+1)});
   else res=await post(app,'recover',{recoveryCode:randomBytes(32).toString('base64url'),password:next,repeat:next},{'CF-Connecting-IP':'198.51.100.'+(i+1)});
   assert.equal(res.status,403);
  }
  const cases=[
   ['sign-in',{password}],
   ['recover',{recoveryCode,password:next,repeat:next}],
   ['change-password',{currentPassword:password,password:next,repeat:next}],
   ['replace-recovery',{password}],
   ['confirm-recovery-saved',{password,recoveryCode}],
   ['logout-all',{password}],
   ['claim',{claimCode:pending.claimCode,password,repeat:password}]
  ];
  await app.close();app=await boot(dir,fixture);
  const approvalsBefore=fixture.requests();
  for(const [path,body] of cases){const blocked=await post(app,path,body);assert.equal(blocked.status,429,path);assert(Number(blocked.headers.get('Retry-After'))>0)}
  assert.equal(fixture.requests(),approvalsBefore,'locked proofs must not trigger another host approval prompt');
  assert.equal((await post(app,'status',{sessionToken})).status,200,'existing session may still be used');
  await app.close();app=undefined;
  // This is the same independent synthetic local host authority seam used by
  // the private CLI; no HTTP request can call this unmetered operation.
  const runtime=createRuntime(fixtureConfig,{dataDir:dir,enableLocalOwnerClaimCodes:true,enableLocalOwnerRecoveryCodes:true,enableLocalProductSessions:true,resolveLocalAdministrator:fixture.h.resolveLocalAdministrator,resolveLocalOwnerHandoff:fixture.h.resolveLocalOwnerHandoff});
  try{
   const recovered=await runtime.localProductOwnerAccount.recoverAccount(fixture.frame('recoverAccount'),recoveryCode,next,next);
   assert.equal(recovered.status,'RECORDED');assert(recovered.recoveryCode);assert.notEqual(recovered.recoveryCode,recoveryCode);
   assert.equal(runtime.localProductOwnerAccount.sessionStatus(fixture.frame('sessionStatus'),sessionToken).status,'UNKNOWN');
  }finally{await runtime.close()}
 }finally{await app?.close();fs.rmSync(dir,{recursive:true,force:true})}
});
async function freePort(){const server=net.createServer();await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r)});const port=server.address().port;await new Promise(r=>server.close(r));return port}
async function stopChild(child){if(child.exitCode!==null||child.signalCode!==null)return;const exited=once(child,'exit');child.kill('SIGTERM');await Promise.race([exited,delay(2000)]);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited}}
async function startDev(home,port,pub){
 const child=spawn(process.execPath,['--require',fileURLToPath(new URL('./local-only.cjs',import.meta.url)),fileURLToPath(new URL('../dev-api.mjs',import.meta.url)),pub,'first-chat'],{env:{PATH:process.env.PATH,HOME:home,ELYU_LOCAL_PORT:String(port)},stdio:['ignore','pipe','pipe']});
 try{
  await new Promise((resolve,reject)=>{let timer=setTimeout(()=>reject(Error('synthetic dev startup timeout')),5000);const done=fn=>x=>{clearTimeout(timer);fn(x)};child.stdout.on('data',d=>{if(String(d).includes('local mock ready'))done(resolve)()});child.once('exit',done(()=>reject(Error('synthetic dev startup failed'))));child.once('error',done(reject));child.stderr.resume()});
  return child;
 }catch(e){await stopChild(child);throw e}
}
test('actual dev-api process uses persistent owner login budget shared by the independent owner HTTP adapter',async()=>{
 const home=temp(),root=join(home,'.elyu-selfhost'),dir=join(root,'data'),fixture=hostFixture(),password=secret();
 let child,app,runtime;
 try{
  fs.mkdirSync(root,{mode:0o700});fs.mkdirSync(dir,{mode:0o700});fs.writeFileSync(join(root,'scope.json'),JSON.stringify(fixture.scope),{mode:0o600});
  runtime=createRuntime(fixtureConfig,{dataDir:dir,enableLocalOwnerClaimCodes:true,enableLocalOwnerRecoveryCodes:true,enableLocalProductSessions:true,resolveLocalAdministrator:fixture.h.resolveLocalAdministrator,resolveLocalOwnerHandoff:fixture.h.resolveLocalOwnerHandoff});
  const pending=runtime.localProductOwnerAccount.start(fixture.admin);fixture.present(pending);
  const claim=await runtime.localProductOwnerAccount.confirmRegistration(fixture.frame('confirmRegistration',pending.intent),pending.intent,password,password,pending.claimCode);assert.equal(claim.status,'RECORDED');
  assert.equal((await runtime.localProductOwnerAccount.confirmRecoverySaved(fixture.frame('confirmRecoverySaved'),password,claim.recoveryCode)).status,'RECORDED');
  await runtime.close();runtime=undefined;fs.chmodSync(join(dir,'owner-domain.sqlite'),0o600);
  const pub=generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'der'}).toString('base64url'),port=await freePort(),origin='http://127.0.0.1:5173';
  const login=pass=>fetch('http://127.0.0.1:'+port+'/api/owner-local/sign-in',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({password:pass})});
  child=await startDev(home,port,pub);
  assert.equal((await login(password)).status,200,'successful real login remains usable and refunded');
  for(let i=0;i<8;i++)assert.equal((await login(secret())).status,401);
  const denied=await login(password);assert.equal(denied.status,429);assert(Number(denied.headers.get('Retry-After'))>0);
  await stopChild(child);child=undefined;
  child=await startDev(home,port,pub);assert.equal((await login(password)).status,429);
  await stopChild(child);child=undefined;
  app=await boot(dir,fixture);assert.equal((await post(app,'sign-in',{password})).status,429);
 }finally{if(child)await stopChild(child);await app?.close();await runtime?.close();fs.rmSync(home,{recursive:true,force:true})}
});
