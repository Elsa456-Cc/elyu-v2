/* 问题反馈：自部署者自己部署，没有中央服务器收反馈。这里把「用户写的问题 + 页面情况 + 服务器配置概况」
   拼成一份报告还给页面，由用户复制或下载后发给项目反馈渠道。
   - 只放「配了没有」这类开关和公开的模型名，不放任何密钥、口令、盐、地址里的凭据，也不放聊天内容。
   - 用户写的问题和页面带来的内容都要过高风险检查（密钥、卡号、证件号），有就拒收，请用户先删掉。
   - 不写盘、不外发：服务器只是整理，报告只回给发起的页面。 */
import {assertNoHighRisk} from './shared/sensitive-core.js';
import {InputError} from './chat-logic.js';
import {voiceAvailabilityConfig} from './voice-logic.js';
import {transcriptionConfig} from './transcribe-handler.js';
import {feedbackText,feedbackId,cleanFeedbackInput,FeedbackInputError} from './shared/feedback-core.js';

export const APP_VERSION='3.8.0';// 跟 package.json 的 version 一致（test/feedback.test.js 会对）
const filled=v=>typeof v==='string'&&v.trim().length>0;
const short=(v,n)=>typeof v==='string'?v.replace(/\s+/g,' ').trim().slice(0,n):'';
const safeName=v=>{const s=short(v,120);return /^[\p{L}\p{N} ._:/@-]+$/u.test(s)?s:''};
export {FEEDBACK_MESSAGE_MAX} from './shared/feedback-core.js';

export function validateFeedback(body,now=Date.now()){
 let input;try{input=cleanFeedbackInput(body,now)}catch(e){if(e instanceof FeedbackInputError)throw new InputError(e.message);throw e}
 assertNoHighRisk(input);// 密钥、卡号、证件号：拒收，请用户删掉再生成
 return input;
}

const scopeSummary=s=>{const out={};for(const [k,v] of Object.entries(s||{})){if(typeof v==='number'&&Number.isFinite(v)||typeof v==='boolean')out[k]=v;else if(v&&typeof v==='object'&&!Array.isArray(v))out[k]=scopeSummary(v)}return out};

/* 服务器这边的概况：都是「有没有配」，不带值 */
export function serverDiagnostics(env={},{models=[],vision={available:false},budget=null,nodeVersion=globalThis.process?.versions?.node||''}={}){
 const selected=models.find(m=>m.id==='default');
 const provider=selected?.format==='responses'?'openai':selected?.format==='chat-completions'?'deepseek':'';
 return {
  version:APP_VERSION,
  node:short(nodeVersion,20),
  deployment:env.ELYU_DEPLOYMENT_MODE==='true'?'docker':'node',
  https:env.ALLOW_INSECURE_HTTP!=='true',
  privateAccess:env.PRIVATE_TEST==='true',
  accessTokenSet:filled(env.FEATURE_ACCESS_TOKEN),
  chat:{provider,model:safeName(selected?.model),keySet:filled(selected?.key),lines:models.length,linesWithKey:models.filter(m=>filled(m?.key)).length},
  rateSaltSet:filled(env.RATE_SALT),
  vision:vision?.available===true,
  voice:voiceAvailabilityConfig(env).enabled||transcriptionConfig(env).enabled,
  tools:env.TOOLS_ENABLED==='true',
  life:env.LIFE_ENABLED==='true',
  devices:env.DEVICES_ENABLED==='true',
  push:filled(env.VAPID_PUBLIC_KEY)&&filled(env.VAPID_PRIVATE_KEY),
  localCognition:!!env.LOCAL_COGNITION,
  budget:budget==='skipped'?{enabled:false,skipped:true}:budget?{enabled:budget.enabled===true,scopes:budget.enabled?Object.fromEntries(Object.entries(budget.scopes||{}).map(([k,v])=>[k,scopeSummary(v)])):{}}:{enabled:false,unavailable:true}
 };
}

export function buildFeedbackReport(input,diagnostics,{now=Date.now(),id}={}){
 const report={id:id||feedbackId(now),createdAt:new Date(now).toISOString(),message:input.message,client:input.client,recent:input.recent,server:diagnostics};
 return {...report,text:feedbackText(report)};
}
