import fs from 'node:fs';
import {isAbsolute} from 'node:path';
import {parseEnv} from 'node:util';
import {once} from 'node:events';
import {prepareRequest,providerError} from '../protocol/transport.mjs';
import {decodeStream} from '../protocol/stream.mjs';
import {events} from '../protocol/adapters.mjs';
import {assertNoHighRisk} from '../src/shared/sensitive-core.js';

const profile=Object.freeze({ELYU_PROVIDER:'deepseek',ELYU_MODEL:'deepseek-flash',ELYU_MAX_OUTPUT:256,
 ELYU_FORMAT:'chat-completions',ELYU_THINKING:'disabled',ELYU_KEY_ENV:'GROUP_DEEPSEEK_KEY'});
export function settings(path){
 if(!isAbsolute(path))throw Error('PRIVATE_CONFIG_REQUIRED');
 const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{
  const st=fs.fstatSync(fd);
  if(!st.isFile()||st.uid!==process.getuid()||st.nlink!==1||(st.mode&0o077)||st.size>4096)throw Error('PRIVATE_CONFIG_REQUIRED');
  const raw=fs.readFileSync(fd,'utf8'),e=parseEnv(raw);
  const fields=raw.split(/\r?\n/).filter(s=>s.trim()&&!s.trim().startsWith('#'));
  if(fields.length!==3||Object.keys(e).length!==3||e.ELYU_LIVE!=='deepseek-flash'||
   !/^[0-9]{1,3}$/.test(e.ELYU_LIMIT_FEN)||Number(e.ELYU_LIMIT_FEN)<2||Number(e.ELYU_LIMIT_FEN)>150||
   !/^[\x21-\x7e]{12,256}$/.test(e.GROUP_DEEPSEEK_KEY??'')||e.GROUP_DEEPSEEK_KEY==='replace-this-value')throw Error('LIVE_CONFIG_INVALID');
  return Object.freeze({cap:Number(e.ELYU_LIMIT_FEN)*10000,key:e.GROUP_DEEPSEEK_KEY});
 }finally{fs.closeSync(fd)}
}
export function dispatchPlan(message,key,signal){
 const r=prepareRequest(profile,{message},{stream:true,env:{GROUP_DEEPSEEK_KEY:key},signal});
 const payload=JSON.parse(r.options.body);
 payload.stream_options={include_usage:true};
 assertNoHighRisk(payload);
 r.options.body=JSON.stringify(payload);
 return r;
}
// The caller has authenticated the device and obtained the current window lease.
export async function liveChat({ledger,settings,scope,requestId,message,current,res,signal,transport=fetch}){
 const incoming=AbortSignal.any([signal,AbortSignal.timeout(120000)]);
 const plan=dispatchPlan(message,settings.key,incoming);
 if(!current()||incoming.aborted)return 'SCOPE_UNAVAILABLE';
 const state=ledger.begin(scope,requestId);
 if(state!=='RESERVED')return state;
 const authorized=()=>!res.destroyed&&current();
 const emit=events(requestId,'provider');
 const write=async packet=>{
  if(!authorized())throw Error('REVOKED');
  if(!res.write(packet))await once(res,'drain',{signal:incoming});
 };
 res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'});
 try{
  await write(emit('start'));
  if(!authorized()||incoming.aborted)throw Error('REVOKED');
  const response=await transport(plan.url,plan.options);
  if(!response.ok){
   void response.body?.cancel().catch(()=>{});
   await write(emit('error',{code:providerError(response.status)}));return;
  }
  for await(const packet of decodeStream(plan.format,response,{
   current:authorized,requestId,signal:incoming,strictDeepSeek:true,
   encode:(type,fields)=>{
    if(type==='start')return null;
    if(type==='done'){
     if(!authorized()||incoming.aborted)throw Error('REVOKED');
     return emit('done',{receipt:ledger.settle(scope,fields.receipt)});
    }
    return emit(type,fields);
   }
  }))if(packet)await write(packet);
 }catch{
  if(authorized()&&!res.writableEnded){
   try{res.write(emit('error',{code:'PROVIDER_UNCONFIRMED'}))}catch{}
  }
 }finally{if(!res.destroyed)res.end()}
}
