// Developer preview: one shared backend core, local legacy HTTP API, no assets.
// Do not start with the persistent owner-account directory or a production configuration.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {startServer} from './server.js';
import {loadServerConfig,validateDeploymentConfig} from './config.js';
const marker='.elyu-compatibility-local-v1';
const markerText='ELYU compatibility-local v1\n';

function isolatedDirectory(dir) {
 if(typeof dir!=='string'||!path.isAbsolute(dir))throw Error('COMPAT_PRIVATE_DATA_DIR_REQUIRED');
 const resolved=path.resolve(dir);
 if(!fs.existsSync(resolved))fs.mkdirSync(resolved,{recursive:true,mode:0o700});
 const st=fs.lstatSync(resolved);
 if(!st.isDirectory()||fs.realpathSync(resolved)!==resolved||(st.mode&0o077)||(typeof process.getuid==='function'&&st.uid!==process.getuid()))throw Error('COMPAT_PRIVATE_DATA_DIR_REQUIRED');
 const entries=fs.readdirSync(resolved);
 if(entries.some(n=>n==='owner-domain.sqlite'||n==='scope.json'||n==='enrolled'||n=== 'owner-installation.sqlite'))throw Error('COMPAT_OWNER_DATA_FORBIDDEN');
 const file=path.join(resolved,marker);
 if(!entries.includes(marker)){
  if(entries.length)throw Error('COMPAT_EMPTY_DATA_DIR_REQUIRED');
  fs.writeFileSync(file,markerText,{flag:'wx',mode:0o600});
 }else{
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.nlink!==1||(st.mode&0o077)||fs.readFileSync(file,'utf8')!==markerText)throw Error('COMPAT_MARKER_INVALID');
 }
 return resolved;
}
export async function startCompatibility({environment=process.env,configFile,logger=console}={}) {
 const config=loadServerConfig(environment,configFile);
 if(config.ELYU_DEPLOYMENT_MODE==='true'||config.PUBLIC_ORIGIN||config.TRUSTED_PROXY_IPS||config.HOST&&config.HOST!=='127.0.0.1')throw Error('COMPAT_LOOPBACK_ONLY');
 // Require the existing access and budget protections; the legacy path is never
 // a substitute for an independently approved product-account or device grant.
 validateDeploymentConfig(config);
 const port=Number(config.PORT??8787);
 if(!Number.isInteger(port)||port<0||port>65535)throw Error('INVALID_PORT');
 const dataDir=isolatedDirectory(config.ELYU_COMPAT_DATA_DIR);
 return startServer({config:{...config,AUTO_VAPID:'false'},host:'127.0.0.1',port,dataDir,apiOnly:true,startScheduler:false,logger});
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{
  const app=await startCompatibility({configFile:new URL('../../.env',import.meta.url)});
  console.log('ELYU local compatibility API:',app.url);
  let stopping=false;const stop=async()=>{if(stopping)return;stopping=true;try{await app.close()}catch{process.exitCode=1}};
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
 }catch(e){console.error('兼容服务未启动：'+(typeof e?.message==='string'&&/^[A-Z0-9_]+$/.test(e.message)?e.message:'CONFIGURATION_OR_DATA_ERROR'));process.exitCode=1}
}
