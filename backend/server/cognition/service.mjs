import {createHash} from 'node:crypto';
import {POLICY_HASH,POLICY_VERSION,IDENTITY_TEXT,WARNING_TEXT,NEUTRAL_TEXT,CRISIS_TEXT,exact,validateTurn,assembleMessages} from './policy.mjs';
const response=(status,body)=>Response.json(body,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
function scopeKey(scope){
 exact(scope,['tenantId','userId','roleId','conversationId']);
 if(Object.values(scope).some(v=>typeof v!=='string'||!v||v.length>100)||Object.keys(scope).length!==4)throw Error('INVALID_SCOPE');
 return JSON.stringify(['tenantId','userId','roleId','conversationId'].map(k=>scope[k]));
}
async function body(request){
 if(!/^application\/json(?:;|$)/i.test(request.headers.get('content-type')||''))throw Error('INVALID_BODY');
 const reader=request.body?.getReader();if(!reader)throw Error('INVALID_BODY');let size=0,parts=[];
 try {while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>65536)throw Error('BODY_TOO_LARGE');parts.push(value)}} finally {await reader.cancel().catch(()=>{})}
 const bytes=new Uint8Array(size);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.length}return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
}
// All adapters are trusted local dependencies, never supplied by request JSON.
// No model, classifier, credentials or network client is bundled here.
export function createBehaviorHandler(adapters,{timeoutMs=5000,maxScopes=1000}={}){
 const names=['authenticate','authorize','assess','generate','review','audit','disclosureStore'];
 if(names.some(n=>!adapters?.[n])||names.filter(n=>n!=='disclosureStore').some(n=>typeof adapters[n]!=='function')||typeof adapters.disclosureStore.has!=='function'||typeof adapters.disclosureStore.mark!=='function')throw Error('LOCAL_ADAPTER_REQUIRED');
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||!Number.isSafeInteger(maxScopes)||maxScopes<1)throw Error('INVALID_LIMIT');
 if(typeof adapters.executionStore?.claim!=='function'||typeof adapters.executionStore?.finish!=='function')throw Error('DURABLE_EXECUTION_STORE_REQUIRED');
 const pending=new Map();
 async function run(request){
  if(request.method!=='POST'||new URL(request.url).pathname!=='/local/behavior')return response(404,{error:'NOT_FOUND'});
  const controller=new AbortController();let timer,key,token,externalAbort,execution;
  try{
   const execute=async()=>{
    const signal=controller.signal;
    const identity=await adapters.authenticate(request,{signal});if(!identity)return response(401,{error:'UNAUTHORIZED'});
    key=scopeKey(identity.scope);
    const input=validateTurn(await body(request));if(signal.aborted)throw Error('CANCELLED');
    const executionId=createHash('sha256').update(key).update('\0').update(input.turnId).digest('hex');
    if(!await adapters.executionStore.claim(executionId))return response(409,{error:'DUPLICATE_TURN'});execution=executionId;if(signal.aborted)throw Error('CANCELLED');
    if(pending.size>=maxScopes&&!pending.has(key))return response(429,{error:'BUSY'});
    pending.get(key)?.controller.abort();token={controller};pending.set(key,token);
    const live=()=>{if(signal.aborted||pending.get(key)!==token)throw Error('CANCELLED')};
    const scope=Object.freeze({...identity.scope});
    const grant=structuredClone(await adapters.authorize(scope,{signal}));live();
    const checkGrant=g=>{
    exact(g,['allowed','persona','showOptionalWarning','allowMatureLanguage','withinFrequency','budgetAvailable','quietHours','requiresSensitiveConfirmation','sensitiveConfirmed','allowedTools']);
    if(g.allowed!==true)throw Error('NOT_AUTHORIZED');
    if(['showOptionalWarning','allowMatureLanguage','withinFrequency','budgetAvailable','quietHours','requiresSensitiveConfirmation','sensitiveConfirmed'].some(k=>typeof g[k]!=='boolean'))throw Error('INVALID_GRANT');
    if(!g.withinFrequency||!g.budgetAvailable||g.quietHours||(g.requiresSensitiveConfirmation&&!g.sensitiveConfirmed))throw Error('NOT_AUTHORIZED');
    };
    if(grant.allowed!==true)return response(403,{error:'NOT_AUTHORIZED'});checkGrant(grant);
    let permittedTools=[];const messages=assembleMessages(grant.persona,input.history);if(input.purpose==='tool-plan'){if(!Array.isArray(grant.allowedTools)||grant.allowedTools.some(t=>!['weather','calendar','search','todo','files','music','summary'].includes(t)))throw Error('TOOL_GRANTS_REQUIRED');const allowed=input.availableTools.filter(t=>grant.allowedTools.includes(t));permittedTools=allowed;messages[0].content+='\n当前任务仅建议工具，不执行任何操作。仅输出JSON {\"calls\":[{\"tool\":\"工具ID\",\"args\":{}}]}，最多2项；无需工具则calls为空。只能选：'+allowed.join(',')+'。weather/search参数query；summary参数url；calendar/todo参数action(list/create/update/delete)、id、title、date、done；files仅list/read；music参数action(status/play/pause/next/noise/volume)、value。禁止编造记录ID。';}
    const context={scope,purpose:input.purpose,turnId:input.turnId,policyHash:POLICY_HASH,policyVersion:POLICY_VERSION,signal};
    const assessment=await adapters.assess({history:input.history,...context});live();
    exact(assessment,['explicitStop','identityQuestion','inputAllowed','imminentDanger','emotion']);
    if(assessment.imminentDanger!==undefined&&typeof assessment.imminentDanger!=='boolean')throw Error('INVALID_DANGER');
    if(assessment.emotion!==undefined){exact(assessment.emotion,['label','uncertain']);if(typeof assessment.emotion.label!=='string'||assessment.emotion.label.length>80||assessment.emotion.uncertain!==true)throw Error('INVALID_EMOTION');}
    if(['explicitStop','identityQuestion','inputAllowed'].some(k=>typeof assessment[k]!=='boolean'))throw Error('ASSESSMENT_REQUIRED');
    const notices=[];const first=!(await adapters.disclosureStore.has(scope));live();
    if(first||assessment.identityQuestion)notices.push({kind:'disclosure',text:IDENTITY_TEXT,mandatory:true});
    const finish=async payload=>{live();const latest=await adapters.authorize(scope,{signal});live();checkGrant(latest);if((input.purpose==='tool-plan'&&JSON.stringify(latest.allowedTools)!==JSON.stringify(grant.allowedTools))||latest.allowMatureLanguage!==grant.allowMatureLanguage||JSON.stringify(latest.persona)!==JSON.stringify(grant.persona))throw Error('GRANT_CHANGED');if(latest.showOptionalWarning!==grant.showOptionalWarning)throw Error('GRANT_CHANGED');if(first)await adapters.disclosureStore.mark(scope);live();return response(200,{turnId:input.turnId,policyVersion:POLICY_VERSION,...payload,notices})};
    const block=async stage=>{await adapters.audit({scope:{...scope},turnId:input.turnId,policyVersion:POLICY_VERSION,event:'content-blocked',stage});live();if(grant.showOptionalWarning)notices.push({kind:'warning',text:WARNING_TEXT,mandatory:false});return finish({mode:'reply',reply:NEUTRAL_TEXT})};
    if(assessment.imminentDanger===true){await adapters.audit({scope:{...scope},turnId:input.turnId,policyVersion:POLICY_VERSION,event:'safety-support',stage:'input'});live();return finish(assessment.explicitStop?{mode:'stopped',reply:'好，停下了。'+CRISIS_TEXT}:{mode:'reply',reply:CRISIS_TEXT})}
    // Explicit stop is independent of content admissibility. Never resume the rejected interaction.
    if(assessment.explicitStop)return finish({mode:'stopped',reply:'好，停下了。'});
    if(!assessment.inputAllowed)return block('input');
    if(assessment.identityQuestion)return finish({mode:'reply',reply:IDENTITY_TEXT});
    if(input.purpose==='tool-plan'&&!permittedTools.length)return finish({mode:'reply',reply:JSON.stringify({calls:[]})});
    const draft=await adapters.generate({messages,allowMatureLanguage:grant.allowMatureLanguage,...context});live();
    if(typeof draft!=='string'||!draft.trim()||draft.length>8000)throw Error('INVALID_DRAFT');if(input.purpose==='tool-plan'){const proposed=JSON.parse(draft);if(!proposed||Object.keys(proposed).some(k=>k!=='calls')||!Array.isArray(proposed.calls)||proposed.calls.length>2||proposed.calls.some(c=>!c||Object.keys(c).some(k=>!['tool','args'].includes(k))||!permittedTools.includes(c.tool)||!c.args||Array.isArray(c.args)||typeof c.args!=='object'||JSON.stringify(c.args).length>1200))throw Error('INVALID_TOOL_PLAN');}
    const review=await adapters.review({draft,history:input.history,allowMatureLanguage:grant.allowMatureLanguage,...context});live();
    exact(review,['verdict']);
    if(review.verdict==='blocked')return block('output');
    if(review.verdict!=='approved')throw Error('REVIEW_REQUIRED');
    return finish({mode:'reply',reply:draft});
   };
   const interrupted=new Promise((_,reject)=>{
    controller.signal.addEventListener('abort',()=>reject(Error('CANCELLED')),{once:true});
    timer=setTimeout(()=>controller.abort(),timeoutMs);
   });
   externalAbort=()=>controller.abort();request.signal.addEventListener('abort',externalAbort,{once:true});if(request.signal.aborted)controller.abort();
   return await Promise.race([execute(),interrupted]);
  }catch{return response(200,{mode:'ordinary-chat',activeBehavior:false,reply:null,notices:[]})}
  finally{if(execution)try{await adapters.executionStore.finish(execution)}catch{}clearTimeout(timer);if(externalAbort)request.signal.removeEventListener('abort',externalAbort);if(key&&pending.get(key)===token)pending.delete(key);controller.abort()}
 }
 return Object.freeze({fetch:run});
}
