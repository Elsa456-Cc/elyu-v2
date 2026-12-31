// Private child of the optional development-only watchdog. No new HTTP routes.
import {startCompatibility} from './server/node/compatibility-entry.mjs';
import {loadServerConfig} from './server/node/config.js';
import {startupReason} from './watchdog-diagnostics.mjs';
if (!process.send || !process.connected) throw Error('WATCHDOG_IPC_REQUIRED');
const mode=process.argv[2];
let app, stopping=false;
const stop=async()=>{
 if(stopping)return; stopping=true;
 if(app){try{await app.close()}catch{process.exitCode=1}}
 else process.kill(process.pid,'SIGTERM'); // existing backend.mjs owns its shutdown
};
process.once('disconnect',stop);
try{
 let port;
 if(mode==='health'){
  await import('./backend.mjs'); // same validation, lock, loopback and disabled business routes
  port=Number(process.env.PORT??8787);
 }else if(mode==='compat'){
  const configFile=new URL('./.env',import.meta.url);
  const configured=Number(loadServerConfig(process.env,configFile).PORT??8787);
  if(!Number.isInteger(configured)||configured<1||configured>65535)throw Error('WATCHDOG_FIXED_PORT_REQUIRED');
  app=await startCompatibility({configFile});
  port=Number(new URL(app.url).port||80);
  if(port!==configured){await app.close();throw Error('WATCHDOG_PORT_CHANGED')}
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
 }else throw Error('WATCHDOG_MODE_INVALID');
 if(stopping||!process.connected){await stop();process.exitCode=1}
 else{
  process.on('message',m=>{
   if(!stopping&&m?.type==='ping'&&Number.isSafeInteger(m.seq)&&process.connected)
    process.send({type:'pong',seq:m.seq},()=>{});
  });
  process.send({type:'ready',port},()=>{});
  process.channel.unref();
 }
}catch(error){
 process.exitCode=1;
 if(process.connected)process.send({type:'start-failed',reason:startupReason(error)},()=>{if(process.connected)process.disconnect()});
}
