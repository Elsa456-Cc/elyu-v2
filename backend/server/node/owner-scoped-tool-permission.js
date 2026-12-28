import {handleTools} from '../../src/tool-handler.js';
import {OBSERVE_PROVIDER_DISPATCH} from '../../src/budget-fetch.js';
// Explicit host-only, isolated permission observation. No request endpoint,
// chat lease, new grant or authoritative execution receipt. The separate
// private synthetic weather composition exercises the ordinary handler.
// The independent host must map a current approved product owner/device/role
// to the separately provisioned tool owner AND execution account. This module
// never invents that mapping or treats account/device membership as tool consent.
const unavailable=Object.freeze({status:'unavailable'});
const identityKeys=['domainId','ownerId','deploymentId'];
const idKeys=[...identityKeys,'roleId','deviceId','toolAccountId','requestId'];
const keys=[...idKeys,'revision','tool','byAI','sessionToken','deviceToken','roleFrame','deviceFrame','toolOwnerKey','toolExecution'];
const id=x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(x);
const text=(x,max)=>typeof x==='string'&&x.length>0&&x.length<=max;
const frame=x=>!!x&&typeof x==='object';
const tools=new Set(['weather','search','summary']);
const execKeys=[...keys,'query','featureAccess','signal'];
const same=(a,b)=>a&&b&&(Object.hasOwn(a,'query')?execKeys:keys).every(k=>a[k]===b[k]);
const matchIdentity=(o,a)=>o&&identityKeys.every(k=>o[k]===a[k]);
const allowedEnv=env=>env?.PRIVATE_TEST==='true'&&env?.ELYU_DEPLOYMENT_MODE!=='true'&&!env?.PUBLIC_ORIGIN;
function exact(raw,weather=false){
 const expected=weather?execKeys:keys;
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length!==expected.length||!expected.every(k=>Object.hasOwn(raw,k)))return null;
 const r=Object.freeze(Object.fromEntries(expected.map(k=>[k,raw[k]])));
 if(!idKeys.every(k=>id(r[k]))||!Number.isSafeInteger(r.revision)||r.revision<0||!tools.has(r.tool)||typeof r.byAI!=='boolean'||
  !text(r.sessionToken,256)||!text(r.deviceToken,256)||!frame(r.roleFrame)||!frame(r.deviceFrame)||
  typeof r.toolOwnerKey!=='string'||! /^[a-f0-9]{64}$/.test(r.toolOwnerKey)||!text(r.toolExecution,120))return null;
 if(weather&&(!Object.isFrozen(raw)||r.tool!=='weather'||r.byAI!==false||!text(r.query,600)||!r.query.trim()||!text(r.featureAccess,256)||!(r.signal instanceof AbortSignal)))return null;
 return r;
}
export function createOwnerScopedToolPermission(options){return createHost(options,false)}
// Actual existing normal weather consumer, only when an isolated host provides
// an explicit current manual weather decision and a local fixture reader.
export function createOwnerScopedWeatherTool(options){return createHost(options,true)}
function createHost({runtime,isolated,resolveApprovedPermission,readWeatherFixture}={},weather=false){
 const env=runtime?.env,account=runtime?.localProductOwnerAccount;
 const coordinator=env?.CHECKIN_COORDINATOR;
 const ledger=coordinator?.getByName?.('checkin-global');
 if(isolated!==true||!allowedEnv(env)||typeof runtime?.ready!=='function'||typeof resolveApprovedPermission!=='function'||
  typeof account?.roleStatus!=='function'||typeof account.deviceStatus!=='function'||typeof ledger?.toolPermission!=='function')throw Error('ISOLATED_OWNER_TOOL_PERMISSION_HOST_REQUIRED');
 if(weather&&(env.BUDGET_ENABLED!=='true'||!runtime.localOwnerDeviceCredentials||typeof readWeatherFixture!=='function'))throw Error('ISOLATED_WEATHER_FIXTURE_REQUIRED');
 let closed=false;
 const active=new Set(),spent=new WeakSet();
 const live=()=>!closed&&runtime.env===env&&allowedEnv(env)&&runtime.localProductOwnerAccount===account&&env.CHECKIN_COORDINATOR===coordinator&&coordinator.getByName('checkin-global')===ledger&&runtime.ready()===true;
 function resolve(approval){
  if(!live()||!frame(approval))return null;
  const raw=resolveApprovedPermission(approval);
  if(raw instanceof Promise){void raw.catch(()=>{});return null}
  return live()?exact(raw,weather):null;
 }
 function current(approval,a){
  if(!same(a,resolve(approval)))return false;
  const role=account.roleStatus(a.roleFrame,a.sessionToken,a.roleId);
  if(role?.status!=='OBSERVED'||!matchIdentity(role.observation,a)||role.role?.roleId!==a.roleId||role.role?.status!=='RECORDED')return false;
  const device=account.deviceStatus(a.deviceFrame,a.sessionToken,a.deviceId,a.deviceToken);
  return device?.status==='OBSERVED'&&matchIdentity(device.observation,a)&&device.device?.deviceId===a.deviceId&&device.device?.state==='ACTIVE'&&same(a,resolve(approval));
 }
 const matches=(row,a)=>row?.id===a.toolAccountId&&row.revision===a.revision;
 async function observe(approval){
  try{
   const a=resolve(approval);
   if(!a||!current(approval,a))return unavailable;
   // Owner status independently authenticates the tool-management credential;
   // check independently authenticates the execution credential and the exact
   // existing role/tool/AI grant at the expected owner-managed revision.
   const status=await ledger.toolPermission('status',a.toolOwnerKey);
   if(!matches(status,a)||!current(approval,a))return unavailable;
   const check=await ledger.toolPermission('check',a.toolExecution,{call:{tool:a.tool,roleId:a.roleId,byAI:a.byAI,requestId:a.requestId},revision:a.revision});
   if(!matches(check,a)||!current(approval,a))return unavailable;
   const after=await ledger.toolPermission('status',a.toolOwnerKey);
   if(!matches(after,a)||!current(approval,a))return unavailable;
   // Point-in-time observation only. A later execution must independently
   // revalidate every authority, its budget and the existing request guards.
   return Object.freeze({status:'permission_current_observed',accountId:a.toolAccountId,revision:a.revision,tool:a.tool,byAI:a.byAI});
  }catch{return unavailable}
 }
 if(!weather)return Object.freeze({observe,close(){closed=true}});
 const safeCurrent=(approval,a)=>{try{return current(approval,a)}catch{return false}};
 function onAuthorityChange(){for(const task of active)if(!safeCurrent(task.approval,task.a))task.controller.abort()}
 const unsubscribe=runtime.localOwnerAuthorityEvents?.subscribe(onAuthorityChange);
 function close(){closed=true;unsubscribe?.();onAuthorityChange()}
 async function submit(approval){
  let a;try{a=resolve(approval)}catch{return unavailable}
  if(!a||spent.has(approval)||!safeCurrent(approval,a))return unavailable;
  spent.add(approval);
  const ctrl=new AbortController(),task={approval,a,controller:ctrl};let dispatched=false;
  const cancel=()=>ctrl.abort(),assertLive=()=>{if(!safeCurrent(approval,a)||ctrl.signal.aborted){cancel();throw new DOMException('Withdrawn','AbortError')}};
  const guard=async(row)=>{
   assertLive();if(row&&!matches(row,a))throw Error('TOOL_PERMISSION_DENIED');
   const status=await ledger.toolPermission('status',a.toolOwnerKey);
   if(!matches(status,a))throw Error('TOOL_PERMISSION_DENIED');
   const checked=await ledger.toolPermission('check',a.toolExecution,{call:{tool:a.tool,roleId:a.roleId,byAI:false,requestId:a.requestId},revision:a.revision});
   if(!matches(checked,a))throw Error('TOOL_PERMISSION_DENIED');assertLive();
  };
  active.add(task);a.signal.addEventListener('abort',cancel,{once:true});if(a.signal.aborted)cancel();
  let response;
  try{
   await guard();
   const req=new Request('http://127.0.0.1/api/tools',{method:'POST',headers:{Origin:'http://127.0.0.1','Content-Type':'application/json','X-Feature-Access':a.featureAccess,'X-Tool-Auth':a.toolExecution},signal:ctrl.signal,
    body:JSON.stringify({tool:'weather',query:a.query,call:{tool:'weather',roleId:a.roleId,byAI:false,requestId:a.requestId}})});
   let n=0;const scopedEnv={...env,[OBSERVE_PROVIDER_DISPATCH](){assertLive();dispatched=true}};
   response=await handleTools(req,scopedEnv,{
    guard,
    // Only weather's two ordinary fixed provider stages may reach a fixture.
    // No URL, credential, or generic network fetch escapes this composition.
    async fixtureFetch(url,{signal}){
     const u=new URL(url),stage=n===0?'geocode':n===1?'forecast':null;
     if(!stage||!(stage==='geocode'?['geocoding-api.open-meteo.com','customer-geocoding-api.open-meteo.com'].includes(u.hostname)&&u.pathname==='/v1/search':['api.open-meteo.com','customer-api.open-meteo.com'].includes(u.hostname)&&u.pathname==='/v1/forecast'))throw Error('FIXTURE_STAGE');
     assertLive();n++;
     return readWeatherFixture(stage,{signal});
    }
   });
   await guard();
   return {status:'response',response};
  }catch{
   if(response?.body)try{await response.body.cancel()}catch{}
   return {status:dispatched?'unknown':'not_dispatched'};
  }finally{a.signal.removeEventListener('abort',cancel);active.delete(task)}
 }
 return Object.freeze({submit,onAuthorityChange,close});
}
