import {readFileSync} from 'node:fs';
import {configStatus,readConfig} from './protocol/adapters.mjs';
try{
 const status=configStatus(readConfig(readFileSync(process.argv[2]??new URL('./.env.example',import.meta.url),'utf8')),process.env);
 console.log(JSON.stringify({provider:status.provider,format:status.format,limit:status.limit,keyState:status.keyState}));
 if(status.keyState==='missing')process.exitCode=2;
}catch{console.error('INVALID_CONFIG');process.exitCode=1}
