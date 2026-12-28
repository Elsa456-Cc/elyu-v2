// Node-only caller creates a private, one-shot authorization for a reserved
// management request. No wire header can create or consume this capability.
import {checkFeatureAccess,checkFeatureAccessProtected,isAllowedOrigin} from './origin-policy.js';
const reserved=new WeakMap();
const isManagement=(r,e)=>r.method==='POST'&&new URL(r.url).pathname==='/api/tools/permissions'&&new URL(r.url).search===''&&
 !r.signal.aborted&&e.TOOLS_ENABLED==='true'&&isAllowedOrigin(r,e)&&!r.headers.has('X-Tool-Auth')&&/^[a-f0-9]{64}$/.test(r.headers.get('X-Tool-Owner')||'');
const snapshot=r=>JSON.stringify([r.url,r.method,...r.headers.entries()]);
const denied=(status,code)=>Object.freeze({ok:false,status,code});
export async function prepareReservedManagement({url,headers,signal,env,verifyOwner,clock=()=>performance.now(),ttl=15000}){
 // The server supplies the original AbortSignal and a locally normalized IP.
 // The final Request is constructed in this closure, never supplied by a client.
 const request=new Request(url,{method:'POST',headers,signal}),expires=clock()+ttl,initial=snapshot(request);
 const fresh=()=>clock()<expires&&!signal.aborted&&isManagement(request,env)&&snapshot(request)===initial;
 if(!fresh())return denied(403,'CONTROL_PERMISSION_DENIED');
 try{if(!await verifyOwner(request.headers.get('X-Tool-Owner'))||!fresh())return denied(403,'CONTROL_PERMISSION_DENIED')}catch{return denied(403,'CONTROL_PERMISSION_DENIED')}
 const a=await checkFeatureAccessProtected(request,env);
 if(a.limiterUnavailable||!a.configured)return denied(503,'ACCESS_LIMITER_UNAVAILABLE');
 if(a.rateLimited)return denied(429,'ACCESS_RATE_LIMITED');
 if(!a.authorized||!fresh())return denied(403,'CONTROL_PERMISSION_DENIED');
 let built=false;
 return Object.freeze({ok:true,build(body){
  if(built||!fresh())return null;built=true;
  const final=new Request(request.url,{method:'POST',headers:new Headers(request.headers),signal,body});
  if(snapshot(final)!==initial||!isManagement(final,env))return null;
  reserved.set(final,{env,signal,initial,expires,clock,used:false});
  return final;
 }});
}
export function consumeReservedManagement(request,env){
 const record=reserved.get(request);
 if(!record)return 'ordinary';
 if(record.used)return 'denied';
 record.used=true;
 if(!activeRecord(record,request,env))return 'denied';
 record.admitted=true;return 'authorized';
}
function activeRecord(record,request,env){
 return record.env===env&&!record.signal.aborted&&record.clock()<record.expires&&snapshot(request)===record.initial&&
  isManagement(request,env)&&checkFeatureAccess(request,env).authorized;
}
// Checked again at the actual synchronous mutation boundary, after async owner
// verification. Committed mutations are never undone solely because the reply was lost.
export function assertReservedManagementActive(request,env){
 const record=reserved.get(request);
 if(!record?.admitted||record.writeClaimed||!activeRecord(record,request,env))throw Error('TOOL_PERMISSION_DENIED');
 record.writeClaimed=true;
}
