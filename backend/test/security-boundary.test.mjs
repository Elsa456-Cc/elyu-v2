import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import http from 'node:http';
import {startCompatibility} from '../server/node/compatibility-entry.mjs';
import {startServer} from '../server/node/server.js';
import {dockerConfig} from '../server/node/docker-entry.mjs';
import {normalizeIp,clientIp,trustedProxies} from '../server/node/proxy-trust.js';
import {budgetErrorResponse,BudgetError} from '../src/budget-core.js';
import {SensitiveDataError} from '../src/shared/sensitive-core.js';

const secret=()=>randomBytes(32).toString('hex');
const budget=JSON.stringify({global:{dailyTokens:100000,monthlyMicroUsd:1000000,callTokens:100000,callMicroUsd:1000000},pools:Object.fromEntries(['general','voice','health'].map(k=>[k,{dailyTokens:100000,monthlyMicroUsd:1000000,callTokens:100000,callMicroUsd:1000000}])),rates:{}});
const env={PRIVATE_TEST:'true',FEATURE_ACCESS_TOKEN:secret(),RATE_SALT:secret(),BUDGET_ENABLED:'true',BUDGET_CONFIG_JSON:budget,LOCAL_COGNITION_ENABLED:'false',PORT:'0',HOST:'127.0.0.1',HABIT_PUSH_ENABLED:'true',VAPID_PUBLIC_KEY:'fixture-public-value',VAPID_PRIVATE_KEY:'fixture-private-value',VAPID_SUBJECT:'mailto:fixture@example.invalid',VISION_API_KEY:'fixture-only-not-a-key',AUTO_VAPID:'false'};
const marker='private-context-marker-do-not-echo';
const assertHidden=async(response,status)=>{
 assert.equal(response.status,status);
 const body=await response.text();
 assert(!body.includes(marker));
 assert.equal(response.headers.get('cache-control'),'no-store');
 return JSON.parse(body);
};
async function withCompat(fn){
 const dir=mkdtempSync(join(tmpdir(),'elyu-security-boundary-'));let app;
 try{app=await startCompatibility({environment:{...env,ELYU_COMPAT_DATA_DIR:dir}});await fn(app)}
 finally{await app?.close();rmSync(dir,{recursive:true,force:true})}
}
const request=(app,path,body,extra={})=>fetch(app.url+path,{method:body===undefined?'GET':'POST',headers:{'Origin':app.url,'Content-Type':'application/json','X-Feature-Access':env.FEATURE_ACCESS_TOKEN,...extra},...(body===undefined?{}:{body:typeof body==='string'?body:JSON.stringify(body)})});

test('actual compatibility entry withholds mock database/provider and malformed JSON exceptions',()=>withCompat(async app=>{
 const core=app.runtime.env.CHECKIN_COORDINATOR.getByName('checkin-global');
 core.update=async()=>{throw Error('SQLITE_ERROR '+marker)};
 core.proactive.sync=async()=>{throw Error('VAPID config '+marker)};
 core.habitPush=async()=>{throw Error('driver exception '+marker)};
 assert.equal((await assertHidden(await request(app,'/api/checkin/settings',{}),400)).error,'请求未完成，请检查输入或服务状态');
 assert.equal((await assertHidden(await request(app,'/api/proactive/sync',{}),400)).error,'请求无效');
 assert.equal((await assertHidden(await request(app,'/api/habits/update',{}),400)).error,'请求未完成，请检查输入或服务状态');
 assert.equal((await assertHidden(await request(app,'/api/habits/update','{'+marker),400)).error,'请求未完成，请检查输入或服务状态');
 const vision=await assertHidden(await request(app,'/api/avatar/describe','{'+marker),400);
 assert.equal(vision.error.code,'BAD_REQUEST');
 assert.equal(vision.error.message,'请求数据无效');
}));

test('actual compatibility entry retains explicit feature validation and credential messages',()=>withCompat(async app=>{
 const core=app.runtime.env.CHECKIN_COORDINATOR.getByName('checkin-global');
 core.update=async()=>{throw Error('UNAUTHORIZED')};
 assert.deepEqual(await assertHidden(await request(app,'/api/checkin/settings',{}),401),{error:'查岗凭据无效，请关闭后重新开启',code:'CHECKIN_UNAUTHORIZED'});
 core.update=async()=>{throw Error('间隔必须为5到1440分钟')};
 assert.equal((await assertHidden(await request(app,'/api/checkin/settings',{}),400)).error,'间隔必须为5到1440分钟');
 core.update=async()=>{throw Error('服务端VAPID配置不合法')};
 assert.equal((await assertHidden(await request(app,'/api/checkin/settings',{}),503)).error,'服务端VAPID配置不合法');
 assert.equal((await assertHidden(await request(app,'/api/proactive/register',{roles:[],timeZone:marker}),400)).error,'时区无效');
 assert.equal((await assertHidden(await request(app,'/api/habits/register',{tasks:[],timeZone:marker}),400)).error,'时区无效');
 assert.equal((await assertHidden(await request(app,'/api/avatar/describe',{image:'invalid'}),400)).error.message,'仅支持 JPEG、PNG、WebP 图片');
 const image=await assertHidden(await request(app,'/api/vision',{persona:{name:7},memory:{summary:''}}),400);
 assert.equal(image.error.message,'人设.name应为文字');
}));

test('budget response reconstructs safe error fields and does not emit injected code/message/header',async()=>{
 assert.equal(budgetErrorResponse({name:'BudgetError',code:marker,message:marker}),null);
 let r=await assertHidden(budgetErrorResponse(new BudgetError(marker,marker,marker)),503);
 assert.equal(r.error.code,'BUDGET_UNAVAILABLE');
 assert.equal(r.error.message,'预算服务不可用，已暂停本次付费请求。');
 const budget=new BudgetError('BUDGET_CALL_LIMIT','单次请求超过 Token 或费用上限，请缩短内容或使用本地功能。',30);
 const reply=budgetErrorResponse(budget);assert.equal(reply.headers.get('Retry-After'),'30');
 assert.equal((await assertHidden(reply,429)).error.message,budget.message);
 const sensitive=new SensitiveDataError();sensitive.code=marker;sensitive.message=marker;
 assert.equal((await assertHidden(budgetErrorResponse(sensitive),422)).error.code,'SENSITIVE_SCAN_FAILED');
});

test('explicit proxy parsing rejects networks, wildcards, unspecified addresses and malformed chains',()=>{
 for(const each of ['10.1.0.0/16','0.0.0.0/0','*','0.0.0.0','::','fe80::1%eth0','example.invalid'])assert.throws(()=>trustedProxies(each),/TRUSTED_PROXY_IPS_INVALID/);
 const trust=trustedProxies('192.0.2.10,2001:db8::1');
 assert.equal(clientIp('192.0.2.11','203.0.113.9',trust),'192.0.2.11');
 assert.equal(clientIp('192.0.2.10','not-an-address, 203.0.113.8, 2001:0db8:0:0:0:0:0:1',trust),'203.0.113.8');
 for(const chain of [undefined,'','192.0.2.10','203.0.113.8,invalid','203.0.113.8,','203.0.113.8,::'])assert.equal(clientIp('192.0.2.10',chain,trust),null);
 assert.equal(normalizeIp('2001:0db8:0:0:0:0:0:2'),'2001:db8::2');
 assert.equal(normalizeIp('::ffff:c000:20a'),'192.0.2.10');
 assert.equal(trust.has('::ffff:192.0.2.10'),true);
 assert.equal(trust.has('2001:0db8:0:0:0:0:0:1'),true);
});

test('offline Docker config never trusts discovered subnets; deployment requires explicit trust',async()=>{
 const settings={...env,ELYU_PUBLIC_URL:'https://fixture.invalid',MODEL_PROVIDER:'deepseek',MODEL_API_KEY:'fixture-only-not-a-key',VISION_API_KEY:'',MONTHLY_BUDGET_USD:'5',INPUT_PRICE_USD_PER_MILLION:'0.5',OUTPUT_PRICE_USD_PER_MILLION:'1'};
 const interfaces={fake:[{family:'IPv4',internal:false,cidr:'172.18.0.5/16'}]};
 assert.equal(dockerConfig(settings,'24.24.0',interfaces).TRUSTED_PROXY_IPS,'');
 assert.equal(dockerConfig({...settings,TRUSTED_PROXY_IPS:'172.18.0.2'},'24.24.0',interfaces).TRUSTED_PROXY_IPS,'172.18.0.2');
 assert.throws(()=>dockerConfig({...settings,TRUSTED_PROXY_IPS:'172.18.0.0/16'},'24.24.0',interfaces),/TRUSTED_PROXY_IPS_INVALID/);
 await assert.rejects(startServer({config:{ELYU_DEPLOYMENT_MODE:'true',PUBLIC_ORIGIN:'https://fixture.invalid'},startScheduler:false}),/TRUSTED_PROXY_IPS_REQUIRED/);
});

test('actual local request cannot choose source bucket with forwarded or connecting headers',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'elyu-proxy-source-'));let app;
 try{
  // Deliberately provide a trust list to the private, generic loopback entry;
  // it must still ignore forwarded headers in development mode.
  app=await startServer({config:{...env,TRUSTED_PROXY_IPS:'127.0.0.1'},port:0,dataDir:dir,apiOnly:true,startScheduler:false});
  const ledger=app.runtime.env.CHAT_LIMITER.getByName('chat-global'),previous=ledger.checkFeatureAuth.bind(ledger),sources=[];
  ledger.checkFeatureAuth=(...args)=>{sources.push(args[0]);return previous(...args)};
  for(const ip of ['203.0.113.5','203.0.113.6']){
   const r=await fetch(app.url+'/api/access/check',{headers:{'X-Feature-Access':env.FEATURE_ACCESS_TOKEN,'X-Forwarded-For':ip,'CF-Connecting-IP':ip}});
   assert.equal(r.status,200);await r.text();
  }
  assert.equal(sources.length,2);assert.equal(sources[0],sources[1]);
 }finally{await app?.close();rmSync(dir,{recursive:true,force:true})}
});

test('deployment proxy-route checks on isolated loopback only, no real deployment',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'elyu-proxy-branch-'));let app;
 try{
  app=await startServer({config:{...env,TRUSTED_PROXY_IPS:'127.0.0.1',ELYU_DEPLOYMENT_MODE:'true',PUBLIC_ORIGIN:'https://fixture.invalid'},host:'127.0.0.1',port:0,dataDir:dir,publicDir:dir,startScheduler:false});
  const headers={'Host':'fixture.invalid','X-Forwarded-Proto':'https','X-Feature-Access':env.FEATURE_ACCESS_TOKEN};
  for(const chain of [undefined,'bad','127.0.0.1']){
   const r=await fetch(app.url+'/api/access/check',{headers:{...headers,...(chain?{'X-Forwarded-For':chain}:{})}});
   assert.equal(r.status,403);assert.equal((await r.json()).error.code,'TRUSTED_PROXY_SOURCE_REQUIRED');
  }
  // Node fetch sets its own Host header; use a loopback HTTP client to model
  // the exact authorised reverse-proxy request without external networking.
  const r=await new Promise((resolve,reject)=>{
   const req=http.request({host:'127.0.0.1',port:app.server.address().port,path:'/api/access/check',headers:{...headers,'X-Forwarded-For':'fake-left,203.0.113.6','CF-Connecting-IP':'203.0.113.8'}},res=>{
    let body='';res.setEncoding('utf8');res.on('data',x=>body+=x);res.on('end',()=>resolve({status:res.statusCode,body}));
   });req.once('error',reject);req.end();
  });
  assert.equal(r.status,200,r.body);
 }finally{await app?.close();rmSync(dir,{recursive:true,force:true})}
});
