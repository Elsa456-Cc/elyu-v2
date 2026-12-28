import {resolveProfile} from './providers.mjs';
import {formatRequest,formatReply} from './adapters.mjs';
import {groupHeaders,groupUrl} from '../src/group-models.js';
import {budgetFetch} from '../src/budget-fetch.js';

export function prepareRequest(config,body,{env={},instructions='',stream=false,signal}={}){
 const payload=formatRequest(config,body,instructions);
 const profile=resolveProfile(config);
 if(!profile)throw Error('PROVIDER_REQUIRED');
 const key=env[profile.keyEnv]?.trim();
 if(!profile.local&&!key)throw Error('KEY_REQUIRED');
 if(key&&/[\r\n]/.test(key))throw Error('KEY_INVALID');
 const selected={...profile,key,model:config.ELYU_MODEL};
 let url=groupUrl(selected);
 if(stream){
  if(profile.format==='gemini')url=url.replace(/:generateContent$/,':streamGenerateContent?alt=sse');
  else payload.stream=true;
 }
 const headers=key?groupHeaders(selected):{'Content-Type':'application/json'};
 if(stream)headers.Accept='text/event-stream';
 const options={method:'POST',headers,body:JSON.stringify(payload),redirect:'error',signal};
 return {url,options,format:profile.format};
}
export function providerError(status){
 if([401,403].includes(status))return 'PROVIDER_AUTH';
 if(status===429)return 'PROVIDER_LIMIT';
 if(status===408||status===504)return 'PROVIDER_TIMEOUT';
 if(status>=500)return 'PROVIDER_UNAVAILABLE';
 return 'PROVIDER_REQUEST';
}
// Server-only integration point. Call after the host obtains the current grant.
// Non-streaming calls reuse budget reservation and settlement from the same runtime.
export async function complete(config,body,{runtime,requestId,signal,assertAuthorized,transport,instructions,timeoutMs=180000}={}){
 if(!runtime?.ready?.()||runtime.env.BUDGET_ENABLED!=='true'||typeof assertAuthorized!=='function'||typeof transport!=='function')throw Error('HOST_REQUIRED');
 if(typeof requestId!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(requestId))throw Error('INVALID_REQUEST_ID');
 if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>2147483647)throw Error('INVALID_TIMEOUT');
 const deadline=AbortSignal.timeout(timeoutMs);
 signal=signal?AbortSignal.any([signal,deadline]):deadline;
 const check=()=>{
  signal?.throwIfAborted();
  if(!runtime.ready()||assertAuthorized()!==true)throw Error('AUTHORITY_REQUIRED');
 };
 check();
 const env=runtime.env;
 const {url,options,format}=prepareRequest(config,body,{env,signal,instructions});
 const scoped={...env,async TOOL_REQUEST_GUARD(){check();await env.TOOL_REQUEST_GUARD?.();check()}};
 const response=await budgetFetch(scoped,'general','model',url,{...options,usageFormat:format},(url,opts)=>{check();return transport(url,opts)});
 if(!response.ok){await response.body?.cancel();throw Error(providerError(response.status))}
 const data=await response.json();
 check();
 return formatReply(requestId,format,data);
}
