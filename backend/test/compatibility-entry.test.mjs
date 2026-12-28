import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {startCompatibility} from '../server/node/compatibility-entry.mjs';
import {loadServerConfig} from '../server/node/config.js';
const budget=fs.readFileSync(new URL('../server/node/budget-config.example.json',import.meta.url),'utf8');
const temp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'elyu-compat-'));
const credentials=()=>({PRIVATE_TEST:'true',FEATURE_ACCESS_TOKEN:randomBytes(32).toString('hex'),RATE_SALT:randomBytes(32).toString('hex'),BUDGET_ENABLED:'true',BUDGET_CONFIG_JSON:budget,PORT:'0',HOST:'127.0.0.1'});
test('developer configuration file is explicitly selected; process configuration takes priority',()=>{
 const d=temp();
 try{
  const f=path.join(d,'local.env');fs.writeFileSync(f,'PORT=21345\nPRIVATE_TEST=true\n',{mode:0o600});
  assert.equal(loadServerConfig({},f).PORT,'21345');
  assert.equal(loadServerConfig({PORT:'23456'},f).PORT,'23456');
  assert.equal(loadServerConfig({},path.join(d,'absent')).PORT,undefined);
  assert.throws(()=>loadServerConfig({ELYU_CONFIG_FILE:path.join(d,'absent')},f));
  assert.equal(loadServerConfig({}).PORT,undefined);
 }finally{fs.rmSync(d,{recursive:true,force:true})}
});
test('single core serves the local compatibility root and version, no client assets, and restarts',async()=>{
 const d=temp(),conf={...credentials(),ELYU_COMPAT_DATA_DIR:d};let app;
 try{
  app=await startCompatibility({environment:conf});
  const root=await fetch(app.url+'/');assert.equal(root.status,200);assert.deepEqual(await root.json(),{service:'ELYU',version:'3.8.0',mode:'compatibility-local'});
  const version=await fetch(app.url+'/api/version');assert.equal(version.status,200);assert.equal((await version.json()).version,'3.8.0');
  const health=await fetch(app.url+'/_healthz');assert.equal(health.status,200);
  const asset=await fetch(app.url+'/index.html');assert.equal(asset.status,404);
  const paid=await fetch(app.url+'/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});assert.ok([401,403,503].includes(paid.status));
  await app.close();app=undefined;
  app=await startCompatibility({environment:conf});
  assert.equal((await fetch(app.url+'/_healthz')).status,200);
 }finally{await app?.close();fs.rmSync(d,{recursive:true,force:true})}
});
test('compatibility requires existing access and budget controls, isolated state and explicit local binding',async()=>{
 const d=temp(),conf={...credentials(),ELYU_COMPAT_DATA_DIR:d};
 try{
  await assert.rejects(()=>startCompatibility({environment:{...conf,FEATURE_ACCESS_TOKEN:''}}));
  await assert.rejects(()=>startCompatibility({environment:{...conf,BUDGET_ENABLED:'false'}}));
  await assert.rejects(()=>startCompatibility({environment:{...conf,PRIVATE_TEST:'false'}}));
  await assert.rejects(()=>startCompatibility({environment:{...conf,HOST:'0.0.0.0'}}),/COMPAT_LOOPBACK_ONLY/);
  await assert.rejects(()=>startCompatibility({environment:{...conf,ELYU_DEPLOYMENT_MODE:'true'}}),/COMPAT_LOOPBACK_ONLY/);
  assert.equal(fs.readdirSync(d).length,0);
  fs.writeFileSync(path.join(d,'owner-domain.sqlite'),'fixture',{mode:0o600});
  await assert.rejects(()=>startCompatibility({environment:conf}),/COMPAT_OWNER_DATA_FORBIDDEN/);
  assert.equal(fs.readFileSync(path.join(d,'owner-domain.sqlite'),'utf8'),'fixture');
 }finally{fs.rmSync(d,{recursive:true,force:true})}
});

test('container configuration can be checked without allowing a deployment startup',async()=>{
 const {dockerConfig}=await import('../server/node/docker-entry.mjs');
 const c=dockerConfig({ELYU_PUBLIC_URL:'https://elyu.example.com',MODEL_PROVIDER:'deepseek',MODEL_API_KEY:'fixture-only-not-a-key',FEATURE_ACCESS_TOKEN:randomBytes(32).toString('hex'),RATE_SALT:randomBytes(32).toString('hex'),MONTHLY_BUDGET_USD:'5',INPUT_PRICE_USD_PER_MILLION:'0.5',OUTPUT_PRICE_USD_PER_MILLION:'1'},'24.24.0',{});
 assert.equal(c.PUBLIC_ORIGIN,'https://elyu.example.com');
 assert.equal(c.BUDGET_ENABLED,'true');
 assert.equal(c.ALLOW_INSECURE_HTTP,'false');
 assert.throws(()=>dockerConfig({...c,ELYU_PUBLIC_URL:'http://elyu.example.com'},'24.24.0',{}));
});

test('approved compatibility request passes through the shared model handler and budget ledger using a synthetic transport',async()=>{
 const dir=temp(), creds=credentials(),nativeFetch=globalThis.fetch;
 const cap={dailyTokens:100000,monthlyMicroUsd:10000000,callTokens:20000,callMicroUsd:1000000};
 const rules={global:cap,pools:{general:cap,voice:cap,health:cap},rates:{'https://api.openai.com|gpt-4.1-mini':{unit:'tokens',inputMicroUsdPerMillion:1000000,outputMicroUsdPerMillion:1000000}}};
 const conf={...creds,ELYU_COMPAT_DATA_DIR:dir,DEFAULT_CHAT_PROVIDER:'openai',OPENAI_API_KEY:'fixture-only-not-a-key',OPENAI_MODEL:'gpt-4.1-mini',BUDGET_CONFIG_JSON:JSON.stringify(rules),LOCAL_COGNITION_ENABLED:'false'};let app,calls=0;
 try{
  app=await startCompatibility({environment:conf});
  globalThis.fetch=(url,options)=>String(url)==='https://api.openai.com/v1/responses'?(calls++,Promise.resolve(Response.json({output_text:'模拟回复',usage:{input_tokens:8,output_tokens:3}}))):nativeFetch(url,options);
  const headers={'Content-Type':'application/json','Origin':app.url,'X-Feature-Access':creds.FEATURE_ACCESS_TOKEN};
  const res=await fetch(app.url+'/api/chat',{method:'POST',headers,body:JSON.stringify({persona:{name:'测试角色',speaking:'自然',relationship:'朋友'},memory:{summary:''},history:[{role:'user',content:'你好'}]})});
  const reply=await res.json();assert.equal(res.status,200,JSON.stringify({status:res.status,code:reply?.error?.code}));assert.equal(reply.reply,'模拟回复');assert.equal(calls,1);
  const status=await fetch(app.url+'/api/budget/status',{headers});assert.equal(status.status,200);
 }finally{globalThis.fetch=nativeFetch;await app?.close();fs.rmSync(dir,{recursive:true,force:true})}
});
