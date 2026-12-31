// Optional local development supervisor. Fixed entry points only; no shell, no API replay.
import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import http from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {START_REASONS} from './watchdog-diagnostics.mjs';
const worker=fileURLToPath(new URL('./watchdog-worker.mjs',import.meta.url));
const defaults={intervalMs:2000,probeMs:1000,startupMs:15000,graceMs:5000,killMs:5000,backoffMs:2000,failures:3,maxRestarts:3};
const wait=(ms,signal)=>delay(ms,null,{signal}).catch(e=>{if(e.name!=='AbortError')throw e});
function health(port,ms){
 return new Promise(resolve=>{
  let done=false;const finish=x=>{if(done)return;done=true;clearTimeout(timer);resolve(x)};
  const req=http.get({hostname:'127.0.0.1',port,path:'/_healthz',agent:false},res=>{
   let body='';res.setEncoding('utf8');res.on('data',chunk=>{body+=chunk;if(body.length>1024){finish('unknown');req.destroy()}});
   res.on('error',()=>finish('unknown'));res.on('end',()=>{try{const r=JSON.parse(body);
    finish(res.statusCode===200&&r.status==='ok'?'ok':res.statusCode===503&&r.error?.code==='BUSY'?'busy':res.statusCode===503&&r.status==='unavailable'?'unavailable':'unknown');
   }catch{finish('unknown')}});
  });
  const timer=setTimeout(()=>{finish('unknown');req.destroy()},ms);req.on('error',()=>finish('unknown'));
 });
}
function childRun(mode,environment){
 const child=fork(worker,[mode],{env:environment,stdio:['ignore','ignore','ignore','ipc']});
 let exited=false, readyPort, seq=0, reason='UNKNOWN';
 const pongs=new Map();let resolveReady,resolveExit;
 const ready=new Promise(r=>resolveReady=r),exit=new Promise(r=>resolveExit=r);
 const finish=()=>{if(exited)return;exited=true;resolveReady(null);resolveExit(true);for(const f of pongs.values())f(false);pongs.clear()};
 child.once('exit',finish);child.once('error',()=>{if(!child.pid)finish()});
 child.on('message',m=>{
  if(m?.type==='ready'&&!readyPort&&Number.isInteger(m.port)&&m.port>0&&m.port<=65535){readyPort=m.port;resolveReady(readyPort)}
  if(m?.type==='start-failed'&&START_REASONS.includes(m.reason)){reason=m.reason;resolveReady(null)}
  if(m?.type==='pong')pongs.get(m.seq)?.(true);
 });
 const bounded=(p,ms,value)=>new Promise(resolve=>{const t=setTimeout(()=>resolve(value),ms);p.then(x=>{clearTimeout(t);resolve(x)})});
 return {child,exit,ready:ms=>bounded(ready,ms,null),get exited(){return exited},get reason(){return reason},
  ping(ms){if(exited||!child.connected)return Promise.resolve(false);const key=++seq;return new Promise(resolve=>{
   const timer=setTimeout(()=>finishPing(false),ms);
   const finishPing=ok=>{clearTimeout(timer);pongs.delete(key);resolve(ok)};
   pongs.set(key,finishPing);try{child.send({type:'ping',seq:key},err=>{if(err)finishPing(false)})}catch{finishPing(false)}
  })},
  async stop(graceMs,killMs){
   if(exited)return true;try{child.kill('SIGTERM')}catch{}
   if(await bounded(exit,graceMs,false))return true;
   try{child.kill('SIGKILL')}catch{}
   return bounded(exit,killMs,false); // never overlap old/new processes
  }
 };
}
export async function runWatchdog({mode='health',environment=process.env,timing={},signal=new AbortController().signal,report=()=>{}}={}){
 if(!['health','compat'].includes(mode))throw Error('WATCHDOG_MODE_INVALID');
 const t={...defaults,...timing};
 for(const [key,n] of Object.entries(t))if(!Number.isSafeInteger(n)||n<(key==='maxRestarts'?0:1))throw Error('WATCHDOG_TIMING_INVALID');
 let restarts=0,current;
 const event=(state,detail={})=>report({state,restarts,...detail});
 try{
  while(!signal.aborted){
   current=childRun(mode,environment);event('STARTING',{pid:current.child.pid});
   let onAbort;
   const cancelled=new Promise(r=>{onAbort=()=>r(null);if(signal.aborted)onAbort();else signal.addEventListener('abort',onAbort,{once:true})});
   const port=await Promise.race([current.ready(t.startupMs),cancelled]);
   signal.removeEventListener('abort',onAbort);
   if(signal.aborted)break;
   if(!port||current.exited){event('START_FAILED',{reason:current.reason});return 1} // configuration/port/lock errors never get a retry loop
   let misses=0,previous='';event('LISTENING',{pid:current.child.pid,port});
   while(!signal.aborted&&!current.exited){
    const [httpState,alive]=await Promise.all([health(port,t.probeMs),current.ping(t.probeMs)]);
    if(signal.aborted||current.exited)break;
    // BUSY is pressure, not death. An answering event loop with an ambiguous HTTP failure is degraded, never killed.
    const state=httpState==='ok'&&alive?'HEALTHY':httpState==='busy'&&alive?'BUSY':alive&&httpState==='unknown'?'DEGRADED':'MISSED';
    misses=state==='MISSED'?misses+1:0;
    if(state!==previous||state==='MISSED'){event(state,{misses,pid:current.child.pid,port});previous=state}
    if(misses>=t.failures)break;
    await Promise.race([wait(t.intervalMs,signal),current.exit]);
   }
   if(signal.aborted)break;
   event(current.exited?'EXITED':'UNRESPONSIVE');
   if(!(await current.stop(t.graceMs,t.killMs))){event('STOP_FAILED');return 1}
   if(signal.aborted)break;
   if(restarts>=t.maxRestarts){event('RESTART_LIMIT');return 1}
   restarts++;event('BACKOFF');await wait(t.backoffMs*restarts,signal);
  }
  event('STOPPING');return 0;
 }finally{
  if(current&&!(await current.stop(t.graceMs,t.killMs))){event('STOP_FAILED');return 1}
  event('STOPPED');
 }
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 const mode=process.argv[2]??'health';
 if(process.argv.length>3||!['health','compat'].includes(mode)){console.error('Usage: node watchdog.mjs [health|compat]');process.exitCode=1}
 else{
  const controller=new AbortController();
  process.once('SIGINT',()=>controller.abort());process.once('SIGTERM',()=>controller.abort());
  try{process.exitCode=await runWatchdog({mode,signal:controller.signal,report:e=>console.log(JSON.stringify(e))})}
  catch{console.error('WATCHDOG_FAILED');process.exitCode=1}
 }
}
