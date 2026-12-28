import {randomUUID} from 'node:crypto';
import {generateKeyPairSync,createPrivateKey,createPublicKey,sign} from 'node:crypto';
import fs from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {Writable} from 'node:stream';
import {createInterface} from 'node:readline/promises';
import assert from 'node:assert/strict';
const path=join(homedir(),'.elyu-example-device.pem');
if(process.argv[2]==='key'&&!fs.existsSync(path)){
 const {privateKey}=generateKeyPairSync('ed25519');
 fs.writeFileSync(path,privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600,flag:'wx'});
}
const stat=fs.lstatSync(path);
if(!stat.isFile()||stat.uid!==process.getuid()||stat.nlink!==1||(stat.mode&0o077))throw Error('Private key permissions');
const privateKey=createPrivateKey(fs.readFileSync(path));
const publicKey=createPublicKey(privateKey).export({type:'spki',format:'der'}).toString('base64url');
if(process.argv[2]==='key'){console.log(publicKey);process.exit(0)}
const origin='http://127.0.0.1:5173',base=process.argv[3]==='--proxy'?origin+'/api/':'http://127.0.0.1:8787/api/';
const login='owner-local/sign-in',proof='device/prove',logout='owner-local/logout';
let token;
function post(route,body,signal){
 return fetch(base+route,{method:'POST',redirect:'error',headers:{Origin:origin,'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body),signal});
}
async function json(route,body){
 const r=await post(route,body),data=await r.json();
 if(!r.ok)throw Error(data.error.code);
 return data;
}
export async function connect(password){
 const next=await json(login,{password});token=next.sessionToken;
 if(process.argv[2]==='--test'){
  const before=await post('chat',{message:'hello'});
  assert.equal(before.status,403);await before.text();
  console.log('account only: no chat OK');
 }
 await prove(next);
}
export async function renew(){
 const next=await json('device/renew',{});
 assert.equal(next.action,'lease');
 await prove(next);
}
async function prove(next){
 for(let i=0;i<2&&next.challenge;i++){
  const bytes=Buffer.from(next.challenge,'base64url'),fields=JSON.parse(bytes);
  assert.equal(fields[0],'ELYU_OWNER_DEVICE_V1');assert.equal(fields[4],next.action);
  assert.ok(['enroll','lease'].includes(next.action));assert.equal(fields[7],publicKey);
  assert.equal(fields.at(-1),next.challengeId);
  const signature=sign(null,bytes,privateKey).toString('base64url');
  const action=next.action;
  next=await json(proof,{challengeId:next.challengeId,signature});console.log(action,'OK');
 }
 assert.equal(next.status,'READY');
}
async function* events(response){
 if(!response.ok)throw Error((await response.json()).error.code);
 assert.match(response.headers.get('content-type'),/^text\/event-stream/);
 let pending='';
 for await(const chunk of response.body.pipeThrough(new TextDecoderStream())){
  pending+=chunk;
  let i;
  while((i=pending.indexOf('\n\n'))!==-1){
   const [event,data]=pending.slice(0,i).split('\n');pending=pending.slice(i+2);
   yield {type:event.slice(7),...JSON.parse(data.slice(6))};
  }
 }
}
async function run(){
 const testing=process.argv[2]==='--test';
 if(testing){
  for(const route of [login,proof,'device/renew','chat',logout]){
   const r=await fetch(base+route,{method:'OPTIONS',headers:{Origin:origin,'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'authorization,content-type'}});
   assert.equal(r.status,204);assert.equal(r.headers.get('access-control-allow-origin'),origin);
   assert.match(r.headers.get('access-control-allow-headers'),/Authorization/);
  }
  console.log('preflight OK');
  assert.equal((await (await post('chat',{message:'hello'})).json()).error.code,'LOGIN_REQUIRED');
 }
 if(!process.stdin.isTTY)throw Error('Interactive terminal required');
 const rl=createInterface({terminal:true,historySize:0,input:process.stdin,output:new Writable({write(c,e,cb){cb()}})});
 process.stdout.write('口令（隐藏输入） ');
 let password;
 try{password=await rl.question('')}finally{rl.close();console.log()}
 try{
  await connect(password);
  if(process.argv[2]==='--receipt'){
   const value=await json('chat/receipt',{requestId:process.argv[3]});
   console.log(JSON.stringify(value));return;
  }
  if(process.argv[2]==='--live'){
   const requestId=process.argv[3]||randomUUID();
   console.log('requestId '+requestId);
   const message={type:'text',text:'你好，请用一句话打个招呼。'};
   let seq=0,done=false;
   for await(const frame of events(await post('chat',{v:1,requestId,message}))){
    assert.ok(frame.requestId===requestId&&frame.seq===seq++&&frame.source==='provider');
    if(frame.type==='delta')process.stdout.write(frame.text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g,''));
    if(frame.type==='error')throw Error(frame.code);
    if(frame.type==='done'){done=true;console.log('\nreceipt '+JSON.stringify(frame.receipt))}
   }
   if(!done)throw Error('STREAM_UNCONFIRMED');
   return;
  }
  if(testing){await renew();console.log('renew OK')}
  const message='你好，ELYU';
  const received=[];
  if(testing){
   const frames=[];
   for await(const event of events(await post('chat',{v:1,message:{type:'text',text:message}})))frames.push(event);
   assert.deepEqual(frames.map(x=>x.type),['start','delta','delta','delta','done']);
   frames.forEach((x,i)=>{assert.equal(x.seq,i);assert.equal(x.requestId,frames[0].requestId);assert.equal(x.v,1)});
   assert.equal(frames.at(-1).receipt.requestId,frames[0].requestId);
   assert.equal(frames.at(-1).receipt.cost,null);
   assert.equal((await post('chat',{v:2,message})).status,400);
   console.log('v1 SSE OK');
  }
  for await(const event of events(await post('chat',{message}))){
   received.push(event.type);if(event.type==='delta')process.stdout.write(event.text);
  }
  console.log();assert.deepEqual(received,['delta','delta','delta','done']);
  console.log('SSE complete');
  if(testing){
   const stop=new AbortController();
   try{for await(const event of events(await post('chat',{message},stop.signal))){
    assert.equal(event.type,'delta');stop.abort();break;
   }}catch(e){if(!stop.signal.aborted||e.name!=='AbortError')throw e}
   assert.ok(stop.signal.aborted);
   await new Promise(resolve=>setTimeout(resolve,400));
   console.log('client abort OK');
   const interrupted=[];
   for await(const event of events(await post('chat',{message}))){
    interrupted.push(event.type);
    if(interrupted.length===1)assert.equal((await json(logout,{})).status,'SESSION_CLOSED');
   }
   assert.deepEqual(interrupted,['delta']);
   const after=await post('chat',{message});
   assert.equal(after.status,401);await after.text();
   console.log('logout during stream OK');
   token=null;
  }
 }finally{if(token)await json(logout,{})}
}
await run();
