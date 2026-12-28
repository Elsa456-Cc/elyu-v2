import {groupModels} from '../../src/group-models.js';
import fs from 'node:fs';import {parseEnv} from 'node:util';import {budgetConfig} from '../../src/budget-core.js';import {siteGateConfig} from '../../src/site-gate.js';import {FEATURE_ACCESS_TOKEN_MIN_LENGTH} from '../../src/origin-policy.js';
function boundedFile(file){const fd=fs.openSync(file,'r');try{const stat=fs.fstatSync(fd);if(!stat.isFile()||stat.size>131072)throw Error('CONFIG_FILE_INVALID');const b=Buffer.alloc(131073);const n=fs.readSync(fd,b);if(n>131072)throw Error('CONFIG_FILE_TOO_LARGE');return b.subarray(0,n).toString('utf8').replace(/^\uFEFF/,'')}finally{fs.closeSync(fd)}}
export function loadServerConfig(environment=process.env, defaultFile){let config={};const explicit=environment.ELYU_CONFIG_FILE; if(explicit||defaultFile){try{config=parseEnv(boundedFile(explicit||defaultFile))}catch(error){if(explicit||error.code!=='ENOENT')throw error;}}config={...config,...environment};
 if(config.ELYU_BUDGET_CONFIG_FILE){if(config.BUDGET_CONFIG_JSON?.trim())throw Error('AMBIGUOUS_BUDGET_CONFIG');config.BUDGET_CONFIG_JSON=boundedFile(config.ELYU_BUDGET_CONFIG_FILE)}
 return config;
}
export function validateDeploymentConfig(config){
 siteGateConfig(config);
 if(config.PRIVATE_TEST!=='true')throw Error('DEPLOYMENT_PRIVATE_ACCESS_REQUIRED');
 if(typeof config.FEATURE_ACCESS_TOKEN!=='string'||config.FEATURE_ACCESS_TOKEN.trim().length<FEATURE_ACCESS_TOKEN_MIN_LENGTH)throw Error('DEPLOYMENT_ACCESS_TOKEN_REQUIRED');
 if(typeof config.RATE_SALT!=='string'||config.RATE_SALT.trim().length<32)throw Error('DEPLOYMENT_RATE_SALT_REQUIRED');
 if(config.BUDGET_ENABLED!=='true')throw Error('DEPLOYMENT_BUDGET_GUARD_REQUIRED');budgetConfig(config);
 if (config.ELYU_DEPLOYMENT_MODE === 'true' || config.PUBLIC_ORIGIN) {
   let u; try { u = new URL(config.PUBLIC_ORIGIN); } catch { throw Error('DEPLOYMENT_HTTPS_ORIGIN_REQUIRED'); }
   if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.pathname !== '/') throw Error('DEPLOYMENT_HTTPS_ORIGIN_REQUIRED');
 }
 let paidModelConfigured=false;
 // Diagnostic only: match the ordinary model selector; do not add a startup gate or probe a provider.
 try{paidModelConfigured=groupModels(config).some(m=>typeof m.key==='string'&&!!m.key.trim())}catch{}
 return {configured:true,paidModelConfigured,budgetGuard:true};
}
