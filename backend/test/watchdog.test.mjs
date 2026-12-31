import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {randomBytes} from 'node:crypto';
import {runWatchdog} from '../watchdog.mjs';
const timing={intervalMs:40,probeMs:180,startupMs:4000,graceMs:250,killMs:2000,backoffMs:40,failures:3,maxRestarts:2};
const getPort=async()=>{const srv=net.createServer();await new Promise(r=>srv.listen(0,'127.0.0.1',r));const p=srv.address().port;await new Promise(r=>srv.close(r));return p};
const dir=()=>fs.mkdtempSync(path.join(os.tmpdir(),'elyu-watchdog-'));
const fixture=async({mode='health',options={},environment={},observe=()=>{},holdPort=false}={})=>{
 const d=dir(),port=await getPort(),ac=new AbortController(),events=[];
 let collision;if(holdPort){collision=net.createServer();await new Promise(r=>collision.listen(port,'127.0.0.1',r))}
 const env={PATH:process.env.PATH,HOME:process.env.HOME,DATA_DIR:d,PORT:String(port),...environment};
 const run=runWatchdog({mode,environment:env,timing:{...timing,...options},signal:ac.signal,report(e){events.push(e);observe(e,ac)}});
 return {d,port,events,run,ac,async close(){ac.abort();await run;await new Promise(r=>collision?collision.close(r):r());fs.rmSync(d,{recursive:true,force:true})}};
};
const until=async(fn,ms=8000)=>{const deadline=Date.now()+ms;while(!fn()){if(Date.now()>deadline)throw Error('test timeout');await new Promise(r=>setTimeout(r,15))}};
const healthy=f=>f.events.filter(e=>e.state==='HEALTHY');
test('real development process becomes healthy and operator stop never restarts',async()=>{
 const f=await fixture();
 try{await until(()=>healthy(f).length);assert.equal((await fetch('http://127.0.0.1:'+f.port+'/_healthz')).status,200);
  assert.equal((await fetch('http://127.0.0.1:'+f.port+'/api/version')).status,404);
  f.ac.abort();assert.equal(await f.run,0);assert.equal(f.events.filter(e=>e.state==='STARTING').length,1);assert.equal(f.events.at(-1).state,'STOPPED')
 }finally{await f.close()}
});
test('process crash restarts same local data once, then stops normally',async()=>{
 const f=await fixture();try{await until(()=>healthy(f).length);const old=healthy(f)[0].pid;
  fs.writeFileSync(path.join(f.d,'sentinel-fixture'),'keep me');
  process.kill(old,'SIGKILL');await until(()=>healthy(f).length===2);assert.notEqual(healthy(f)[1].pid,old);
  assert.equal(fs.readFileSync(path.join(f.d,'sentinel-fixture'),'utf8'),'keep me');
  assert.equal(f.events.filter(e=>e.state==='EXITED').length,1);
  f.ac.abort();assert.equal(await f.run,0);
 }finally{await f.close()}
});
test('real frozen process is detected, terminated and replaced without overlap', {skip:process.platform==='win32'},async()=>{
 const f=await fixture();try{await until(()=>healthy(f).length);const old=healthy(f)[0].pid;process.kill(old,'SIGSTOP');
  await until(()=>healthy(f).length===2);assert.ok(f.events.some(e=>e.state==='UNRESPONSIVE'));
  assert.equal(f.events.filter(e=>e.state==='MISSED').length,3);assert.throws(()=>process.kill(old,0),{code:'ESRCH'});
  assert.notEqual(healthy(f)[1].pid,old);f.ac.abort();assert.equal(await f.run,0);
 }finally{await f.close()}
});
test('restart budget shuts down instead of looping',async()=>{
 const f=await fixture({options:{maxRestarts:1}});try{await until(()=>healthy(f).length);process.kill(healthy(f)[0].pid,'SIGKILL');
  await until(()=>healthy(f).length===2);process.kill(healthy(f)[1].pid,'SIGKILL');assert.equal(await f.run,1);
  assert.equal(f.events.filter(e=>e.state==='STARTING').length,2);assert.ok(f.events.some(e=>e.state==='RESTART_LIMIT'));
 }finally{await f.close()}
});
test('port already in use is a terminal startup failure, not a restart or foreign process kill',async()=>{
 const f=await fixture({holdPort:true});try{assert.equal(await f.run,1);assert.ok(f.events.some(e=>e.state==='START_FAILED'&&e.reason==='PORT_UNAVAILABLE'));assert.equal(f.events.filter(e=>e.state==='STARTING').length,1);assert.equal(healthy(f).length,0)}finally{await f.close()}
});
test('user stop during restart backoff does not spawn another child',async()=>{
 const f=await fixture({options:{backoffMs:1000},observe(e,ac){if(e.state==='BACKOFF')ac.abort()}});
 try{await until(()=>healthy(f).length);process.kill(healthy(f)[0].pid,'SIGKILL');assert.equal(await f.run,0);assert.equal(f.events.filter(e=>e.state==='STARTING').length,1)}finally{await f.close()}
});
test('compatibility entry preserves loopback and protected existing routes',async()=>{
 const d=dir(),budget=fs.readFileSync(new URL('../server/node/budget-config.example.json',import.meta.url),'utf8');
 const f=await fixture({mode:'compat',environment:{PRIVATE_TEST:'true',FEATURE_ACCESS_TOKEN:randomBytes(32).toString('hex'),RATE_SALT:randomBytes(32).toString('hex'),BUDGET_ENABLED:'true',BUDGET_CONFIG_JSON:budget,ELYU_COMPAT_DATA_DIR:d,HOST:'127.0.0.1'}});
 try{await until(()=>healthy(f).length||f.events.some(e=>e.state==='START_FAILED'));assert.equal(healthy(f).length,1);
  assert.equal((await fetch('http://127.0.0.1:'+f.port+'/api/version')).status,200);
  process.kill(healthy(f)[0].pid,'SIGKILL');await until(()=>healthy(f).length===2);
  assert.equal((await fetch('http://127.0.0.1:'+f.port+'/api/version')).status,200);
  f.ac.abort();assert.equal(await f.run,0);
 }finally{await f.close();fs.rmSync(d,{recursive:true,force:true})}
});
test('invalid startup configuration stops without automatically changing settings',async()=>{
 const f=await fixture({environment:{PORT:'0'}});try{assert.equal(await f.run,1);assert.equal(f.events.filter(e=>e.state==='STARTING').length,1);assert.ok(f.events.some(e=>e.state==='START_FAILED'&&e.reason==='CONFIGURATION'));assert.equal(healthy(f).length,0)}finally{await f.close()}
});

test('diagnostics sanitize unrecognized exception text',async()=>{
 const {startupReason}=await import('../watchdog-diagnostics.mjs');
 for(const message of ['synthetic API key: never log me','path=/home/private','arbitrary error'])assert.equal(startupReason(Error(message)),'UNKNOWN');
 assert.equal(startupReason(Object.assign(Error('private path'),{code:'EACCES'})),'STORAGE_OR_PERMISSION');
});
