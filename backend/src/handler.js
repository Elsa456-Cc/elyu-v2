import {normalizeModelUsage} from './model-usage.js';
import {allowedMessage} from './shared/public-errors.js';
import {REQUEST_BODY_MAX_BYTES} from './shared/history-limits.js';
import {handleDevices} from './device-bridge.js';
import {budgetFetch} from './budget-fetch.js';
import {budgetErrorResponse} from './budget-core.js';
import {corsGate, corsResponse, isAllowedOrigin, checkFeatureAccess, checkFeatureAccessProtected} from './origin-policy.js';
import {handleTools} from './tool-handler.js';
import {handleHabitPush} from './habit-push.js';
import {lifeBudgetConfig,lifeReservation} from './life-budget.js';
import {groupModels,publicGroupModels,groupSelectedPayload,groupReply,groupUrl,groupHeaders} from './group-models.js';
import {handleCheckin} from './checkin-handler.js';
import {handleProactive} from './proactive-handler.js';
import { handleVoice } from './voice-handler.js';
import { handleExtra } from './extra-handler.js';
import { handleTranscribe } from './transcribe-handler.js';
import {visionStatus,visionModel} from './extra-handler.js';
import { buildModelRequest, extractModelReply, extractModelThinking, InputError, validateChatRequest, CONTEXT_CONTRACT_VERSION, CONTEXT_MAX_BYTES, applyVoiceSpeechRules } from './chat-logic.js';
import {validateMemoryRequest, buildMemoryModelRequest, parseMemoryResponse, validateCompressRequest, buildCompressModelRequest} from './memory-logic.js';
import {LAB_BOUNDARY,laboratoryRequest} from './laboratory.js';
// 文字上下文按字符限（聊天 16000、前情提要 24000，见 chat-logic / memory-logic），中文一字 3 字节，字节上限要留够 3 倍以上，否则中文长人设、长聊天会直接 413。
const MAX_BODY_BYTES = REQUEST_BODY_MAX_BYTES;
import {modelTimeoutMs} from './model-timeout.js';
import {validateFeedback,serverDiagnostics,buildFeedbackReport,APP_VERSION} from './feedback.js';
import {classifyUpstream,classifyThrown,refusalOf,refusedFailure,emptyFailure,incompleteFailure,incompleteModelResponse,logProviderFailure} from './provider-errors.js';
/* AUTO_MEMORY_DEFAULT=off：页面上没动过「自动整理记忆」开关的角色默认关；不填或填 on 就是默认开 */
const autoMemoryOff=env=>/^(off|false|0|no)$/i.test(String(env?.AUTO_MEMORY_DEFAULT??'').trim());
const groupModelsSafe=env=>{try{return groupModels(env)}catch{return []}};
const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
class RequestBodyTooLarge extends Error {}
// Read at most the allowed bytes, even when the caller omits Content-Length.
// request.text() would otherwise buffer an unbounded chunked request first.
async function readBoundedBody(request) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new RequestBodyTooLarge('请求内容过大');
      }
      chunks.push(value);
    }
  } catch (error) {const budgetFailure=budgetErrorResponse(error);if(budgetFailure)return budgetFailure;
    try { await reader.cancel(); } catch {}
    throw error;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
}

function response(status, payload, extra = {}) {
  return new Response(JSON.stringify(payload), { status, headers: { ...JSON_HEADERS, ...extra } });
}
// Missing and wrong tokens get different messages: self-hosters deploy for themselves, and an
// identical "please fill in" for a typo sends them hunting in the wrong place.
async function accessDenied(request, env) {
  const access = await checkFeatureAccessProtected(request, env, {trimHeader:true});
  if (!access.configured) return rejectSetup(503, 'PRIVATE_TEST_NOT_CONFIGURED', '访问口令尚未配置', '在 .env 里给 FEATURE_ACCESS_TOKEN 填一串 16 位以上的口令，'+RESTART_HINT+'然后在设置里填同样的口令。');
  if (access.limiterUnavailable) return reject(503, 'ACCESS_LIMITER_UNAVAILABLE', '访问保护暂不可用，请检查限流配置。');
  if (access.rateLimited) return reject(429, 'ACCESS_RATE_LIMITED', '访问口令尝试次数过多，请稍后再试。', {'Retry-After':String(access.retryAfter)});
  if (!access.provided) return reject(403, 'PRIVATE_TEST_ACCESS', '请先在设置填写访问口令');
  if (!access.authorized) return reject(403, 'PRIVATE_TEST_ACCESS_WRONG', '访问口令不对：请核对 .env 里 FEATURE_ACCESS_TOKEN 等号后面的内容');
  return null;
}
function reject(status, code, message, extra = {}) {
  return response(status, { error: { code, message } }, extra);
}
// 配置类问题（第一次运行没填好）：message 说缺什么，hint 说改哪、改完怎么生效；不是点重试能好的。
function rejectSetup(status, code, message, hint, extra = {}) {
  return response(status, { error: { code, message, hint, retryable: false } }, extra);
}
const RESTART_HINT='改好 .env 后重启服务：Docker 部署运行 docker compose up -d，Node 部署重新运行启动命令。';
// 外部服务出错：原因 + 下一步写进 message，hint、retryable 单独给页面用；服务商原文只进日志。
function providerFail(f, route) {
  logProviderFailure(f, { route });
  return response(f.status, { error: { code: f.code, message: f.message, ...(f.hint ? { hint: f.hint } : {}), retryable: !!f.retryable } }, f.retryAfter ? { 'Retry-After': String(f.retryAfter) } : {});
}

async function privacyPreservingIpKey(request, salt) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const input = new TextEncoder().encode(`${salt}:${ip}`);
  const digest = await crypto.subtle.digest('SHA-256', input);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function lifeChannel(env,options={}) {
 const local=options.localCognition===true;
 const modelId=options.localCognitionModelId;
 const fail=(status,code,reason)=>({status,code,reason});
 if(!env.RATE_SALT||typeof env.CHAT_LIMITER?.getByName!=='function')return fail(503,'LIFE_LIMITER_NOT_READY','限流组件尚未配置，请检查部署设置');
 if(!local){
  if(typeof env.OPENAI_API_KEY!=='string'||!env.OPENAI_API_KEY.trim())return fail(503,'LIFE_KEY_REQUIRED','普通生活生成需要配置 OpenAI 线路，或在模型设置中开启已配置的本地认知');
  return {model:env.OPENAI_MODEL||'gpt-4.1-mini'};
 }
 if(env.PRIVATE_TEST!=='true')return fail(403,'LOCAL_COGNITION_AUTH_REQUIRED','本地认知需要启用访问保护');
 if(typeof env.LOCAL_COGNITION?.run!=='function'||typeof env.LOCAL_COGNITION?.policyBytes!=='function')return fail(503,'LOCAL_COGNITION_UNAVAILABLE','本地认知模块不可用，未发送');
 if(env.BUDGET_ENABLED!=='true')return fail(503,'LOCAL_COGNITION_BUDGET','请先启用并配置预算保护');
 if(modelId!==undefined&&(typeof modelId!=='string'||!/^[a-zA-Z0-9_-]{1,40}$/.test(modelId)))return fail(400,'LIFE_MODEL_INVALID','本地认知模型无效');
 const selected=groupModels(env).find(m=>m.id===(modelId||env.LOCAL_COGNITION_MODEL_ID||'default'));
 if(typeof selected?.key!=='string'||!selected.key.trim())return fail(503,'LOCAL_COGNITION_MODEL','所选本地认知线路未配置密钥，请在模型设置检查此线路');
 return {model:selected.model};
}
async function handleChat(request, env, kind = 'chat', budgetPool = 'general', laboratory = false) {
  // Single-origin deployment: do not permit cross-origin browser requests to this billable API.
  const origin = request.headers.get('Origin');
  if (!isAllowedOrigin(request, env)) return reject(403, 'BAD_ORIGIN', '只能从本小手机网站发送聊天请求');
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    return reject(415, 'BAD_CONTENT_TYPE', '请求必须是 JSON');
  }
  if (Number(request.headers.get('Content-Length') || 0) > MAX_BODY_BYTES) return reject(413, 'TOO_LARGE', '请求内容过大');
  let bodyText;
  try { bodyText = await readBoundedBody(request); }
  catch (error) {const budgetFailure=budgetErrorResponse(error);if(budgetFailure)return budgetFailure; return error instanceof RequestBodyTooLarge
    ? reject(413, 'TOO_LARGE', '请求内容过大') : reject(400, 'BAD_BODY', '无法读取请求'); }
  let input;
  let selected;
  let autoOutput=false;
  let localCognition=false, localReview=true, localRoom='direct', localSelected, localPurpose='chat', localTools=[];
  try { const body=JSON.parse(bodyText); autoOutput=kind==='chat'&&body.replyMode==='auto'; input = validateChatRequest(body); if(kind==='chat'){if(body.modelId!==undefined&&(typeof body.modelId!=='string'||!/^[a-zA-Z0-9_-]{1,40}$/.test(body.modelId)))throw new InputError('单聊模型线路无效');const modelId=body.modelId||(body.localCognition===true?(body.localCognitionModelId||env.LOCAL_COGNITION_MODEL_ID):'')||'default';selected=groupModels(env).find(m=>m.id===modelId);if(!selected)return reject(400,'UNKNOWN_MODEL','所选模型线路不可用，请到设置 → 模型选择已在服务端生效的线路。');} if(body.localCognition!==undefined&&typeof body.localCognition!=='boolean')throw new InputError('本地认知开关无效');if(body.localCognitionReview!==undefined&&typeof body.localCognitionReview!=='boolean')throw new InputError('本地认知审核开关无效');localCognition=body.localCognition===true;localReview=body.localCognitionReview!==false;if(localCognition){if(env.PRIVATE_TEST!=='true')return reject(403,'LOCAL_COGNITION_AUTH_REQUIRED','本地认知需要启用访问保护。');if(!['chat','life'].includes(kind)||typeof env.LOCAL_COGNITION?.run!=='function')return reject(503,'LOCAL_COGNITION_UNAVAILABLE','本地认知模块不可用，未发送。');if(body.localCognitionModelId!==undefined&&(typeof body.localCognitionModelId!=='string'||!/^[a-zA-Z0-9_-]{1,40}$/.test(body.localCognitionModelId)))throw new InputError('本地认知模型无效');localSelected=kind==='chat'?selected:groupModels(env).find(m=>m.id===(body.localCognitionModelId||env.LOCAL_COGNITION_MODEL_ID||'default'));if(typeof localSelected?.key!=='string'||!localSelected.key.trim())return reject(503,'LOCAL_COGNITION_MODEL','所选模型没有配置 API 密钥，请到设置 → 模型查看密钥变量名，在部署平台填写密钥并重启服务。');if(env.BUDGET_ENABLED!=='true')return reject(503,'LOCAL_COGNITION_BUDGET','请先启用并配置预算保护。');if(body.localCognitionPurpose!==undefined){if(body.localCognitionPurpose!=='tool-plan')throw new InputError('本地认知用途无效');if(kind!=='chat')throw new InputError('此请求不支持工具规划');if(!Array.isArray(body.localCognitionTools)||body.localCognitionTools.length>7||new Set(body.localCognitionTools).size!==body.localCognitionTools.length||body.localCognitionTools.some(t=>!['weather','calendar','search','todo','files','music','summary'].includes(t)))throw new InputError('工具列表无效');localPurpose='tool-plan';localTools=body.localCognitionTools}if(body.localCognitionRoom!==undefined){if(typeof body.localCognitionRoom!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(body.localCognitionRoom))throw new InputError('会话范围无效');localRoom=body.localCognitionRoom}else localRoom=kind==='life'?'life':'direct';} }
  catch (error) {const budgetFailure=budgetErrorResponse(error);if(budgetFailure)return budgetFailure; return reject(400, 'INVALID_REQUEST', error instanceof InputError ? error.message : '请求不是有效 JSON'); }
  if(kind==='life'){const checked=lifeChannel(env,{localCognition,localCognitionModelId:localSelected?.id});if(checked.code)return reject(checked.status,checked.code,checked.reason);}
  const configuredKey=localCognition?localSelected?.key:kind==='chat'?selected?.key:env.OPENAI_API_KEY;
  if(typeof configuredKey!=='string'||!configuredKey.trim())return rejectSetup(503,'NOT_CONFIGURED','所选模型没有配置 API 密钥，请到设置 → 模型查看密钥变量名，在部署平台填写密钥并重启服务。','在 .env 里填好这条线路的密钥（等号后面直接贴，不要加引号）。'+RESTART_HINT);
  if(!env.RATE_SALT)return rejectSetup(503,'NOT_CONFIGURED','服务端缺少限流配置，请在部署环境设置 RATE_SALT 后重启服务。','在 .env 里给 RATE_SALT 填一串随便打的长字母数字（16 位以上）。'+RESTART_HINT);
  if (!env.CHAT_LIMITER) return rejectSetup(503, 'LIMITER_UNAVAILABLE', '服务端限流组件尚未配置', '服务没有完整启动：请按部署教程重启服务（Docker 部署运行 docker compose up -d，Node 部署重新运行启动命令）；还不行就在设置 → 问题反馈生成报告发给项目反馈渠道。');

  let reserved=0;if(kind==='life'){try{const base=buildModelRequest(input,localSelected?.model||env.OPENAI_MODEL||'gpt-4.1-mini');if(localCognition){const policyBytes=await env.LOCAL_COGNITION.policyBytes?.();if(!Number.isSafeInteger(policyBytes)||policyBytes<0||policyBytes>1000000)throw Error('LIFE_BUDGET_UNAVAILABLE');const bound=new TextEncoder().encode(JSON.stringify(base)).length*6+policyBytes*2+100000;const maxRequest={instructions:'x'.repeat(bound),max_output_tokens:base.max_output_tokens};reserved=lifeReservation(env,maxRequest)*(localReview?2:1);if(!Number.isSafeInteger(reserved)||reserved>lifeBudgetConfig(env).dailyBudget)throw Error('LIFE_BUDGET_EXCEEDED')}else reserved=lifeReservation(env,base)}catch(e){if(e?.message==='LOCAL_COGNITION_CORE_UNAVAILABLE')return reject(503,'LOCAL_COGNITION_CORE_UNAVAILABLE','官方认知模块未通过加载检查，未发起模型请求。请核对安装包后重启服务。');const budgetFailure=budgetErrorResponse(e);if(budgetFailure)return budgetFailure;return reject(503,e.message==='LIFE_DISABLED'?'LIFE_DISABLED':'LIFE_BUDGET','角色生活生成未开启、预算配置缺失或单次预留超出预算')}}
  let limit;
  try {
    const ipHash = await privacyPreservingIpKey(request, env.RATE_SALT);
    limit = await env.CHAT_LIMITER.getByName('chat-global').consume(ipHash,kind,reserved);
  } catch {
    return reject(503, 'LIMITER_UNAVAILABLE', '限流组件暂时不可用，请稍后再试');
  }
  if (!limit.allowed) {
    return reject(429, 'RATE_LIMIT', '请求过于频繁，或今天的体验额度已经用完', { 'Retry-After': String(limit.retryAfter) });
  }

  const controller = new AbortController();
  const abortFromRequest=()=>controller.abort();request.signal.addEventListener('abort',abortFromRequest,{once:true});if(request.signal.aborted)controller.abort();
  const timeout = setTimeout(() => controller.abort(), localCognition ? Math.max(85000,modelTimeoutMs(env,localSelected?.model)) : modelTimeoutMs(env,(localSelected||selected)?.model||env.OPENAI_MODEL));
  try {
    if(localCognition){
      const localBase=buildModelRequest(input,localSelected.model);
      // 提示词由认知模块拼好（见 server/cognition/prompts.mjs），这里只负责发给所选模型线路。
      const callModel=async({instructions,input:messages,signal})=>{
        if(typeof instructions!=='string'||!instructions.trim()||(!Array.isArray(messages)||!messages.length||messages.some(m=>!m||!['user','assistant'].includes(m.role)||typeof m.content!=='string')))throw Error('LOCAL_MODEL_FAILED');
        const modelRequest={...localBase,instructions,input:messages};
        // 连不上、地址返回的不是 JSON：带上分类好的说法往外抛；超时、预算、敏感内容保持原样，交给原来的处理。
        const tag=e=>{if(e&&e.name!=='AbortError'&&e.name!=='BudgetError'&&e.name!=='SensitiveDataError'&&!e.failure){const f=classifyThrown(e);try{e.failure=f;if(!e.code)e.code=f.code}catch{}}return e};
        let upstream;try{upstream=await budgetFetch(env,budgetPool,'model',groupUrl(localSelected),{usageFormat:localSelected.format,method:'POST',headers:groupHeaders(localSelected),body:JSON.stringify(groupSelectedPayload(modelRequest,localSelected)),signal,redirect:'error'})}catch(e){throw tag(e)}
        if(!upstream.ok){const f=await classifyUpstream(upstream);const e=Error('provider '+f.code);e.code=f.code;e.failure=f;throw e}
        let data;try{data=await upstream.json()}catch(e){throw tag(e)}if(refusalOf(data,localSelected.format)){const f=refusedFailure();const e=Error('provider refused');e.code=f.code;e.failure=f;throw e}if(incompleteModelResponse(data,localSelected))throw Error('LOCAL_MODEL_INCOMPLETE');
        const reply=localSelected.format==='responses'?extractModelReply(data):groupReply(data,localSelected.format);if(!reply)throw Error('LOCAL_MODEL_EMPTY');
        const usage=normalizeModelUsage(data,localSelected.format);const model=typeof data.model==='string'&&data.model.trim()&&data.model.length<=200&&!/[\u0000-\u001f\u007f]/.test(data.model)?data.model.trim():undefined;
        return {reply,usage,model};
      };
      const result=await env.LOCAL_COGNITION.run({input,principal:env.LOCAL_COGNITION_PRINCIPAL||'single-user',room:localRoom,reviewEnabled:localReview,task:kind==='life'?'life':localPurpose,voice:budgetPool==='voice'||autoOutput,availableTools:localTools,rateAllowed:async()=>!!limit.allowed&&!request.signal.aborted,budgetReady:async()=>{const status=await env.CHAT_LIMITER.getByName('chat-global').budgetStatus();return status?.enabled===true&&status.scopes?.global?.tripped===false&&status.scopes?.[budgetPool]?.tripped===false},callModel,signal:controller.signal});
      return response(200,{reply:result.reply.slice(0,3000),...(autoOutput?{outputMode:result.outputMode}:{}),...(result.model?{model:result.model}:{}),...(result.usage?{usage:result.usage}:{}),cognitionNotices:result.notices||[]});
    }
    const useProfile=kind==='chat';
    const modelRequest=applyVoiceSpeechRules(buildModelRequest(input,useProfile?selected.model:env.OPENAI_MODEL||'gpt-4.1-mini'),budgetPool==='voice'||autoOutput);
    if(laboratory)modelRequest.instructions+='\n'+LAB_BOUNDARY;
    if(autoOutput)modelRequest.instructions+='\n根据角色性格、关系及当前对话选择文字或语音。仅输出JSON对象：{"reply":"回复正文","outputMode":"text或voice"}。需要表达语气或口语陪伴时可以选voice，信息条目优先text。不要声称拥有真实自主意识。';
    if(kind==='chat')modelRequest.instructions+='\n回复像发微信一样，按意思分成1到4段，段与段之间空一行，每段一两句话。';
    const upstream = await budgetFetch(env,budgetPool,'model',useProfile?groupUrl(selected):'https://api.openai.com/v1/responses', {usageFormat:useProfile?selected.format:'responses',
      method: 'POST',
      headers: useProfile?groupHeaders(selected):{ 'Authorization': `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(useProfile?groupSelectedPayload(modelRequest,selected):modelRequest),
      signal: controller.signal,
      ...(useProfile?{redirect:'error'}:{}),
    });
    // 服务商原文不给页面（可能带配置细节），只用来分类，脱敏后进日志。
    if (!upstream.ok) return providerFail(await classifyUpstream(upstream), kind);
    const result = await upstream.json();
    const replyFormat=useProfile?selected.format:'responses';
    if (refusalOf(result,replyFormat)) return providerFail(refusedFailure(), kind);
    if (incompleteModelResponse(result,{format:replyFormat,endpoint:useProfile?groupUrl(selected):'https://api.openai.com/v1/responses',model:modelRequest.model})) return providerFail(incompleteFailure('模型回复未完成。'), kind);
    let reply;try{reply=useProfile&&selected.format!=='responses'?groupReply(result,selected.format):extractModelReply(result)}catch{return providerFail(incompleteFailure('模型回复未完成。'), kind)}
    if (!reply) return providerFail(emptyFailure(), kind);
    const usage = kind === 'chat' ? normalizeModelUsage(result,useProfile?selected.format:'responses') : undefined;
    const thinking = kind === 'chat' ? extractModelThinking(result) : undefined;
    const model = typeof result.model === 'string' && result.model.trim() && result.model.length <= 200 && !/[\u0000-\u001f\u007f]/.test(result.model) ? result.model.trim() : undefined;
    if(autoOutput){let outputMode='text';try{const structured=JSON.parse(reply.replace(/^```(?:json)?\s*|\s*```$/g,''));if(typeof structured.reply!=='string'||!structured.reply.trim()||!['text','voice'].includes(structured.outputMode))throw Error('invalid');reply=structured.reply.trim();outputMode=structured.outputMode;}catch{if(/^\s*(?:```|[\{\[])/.test(reply))return reject(502,'INVALID_OUTPUT','模型回复格式无效，请重试');}return response(200,{reply:reply.slice(0,3000),outputMode,...(thinking ? {thinking} : {}),...(model ? {model} : {}),...(usage ? {usage} : {})});}
    return response(200, { reply: reply.slice(0, 3000), ...(thinking ? {thinking} : {}), ...(model ? {model} : {}), ...(usage ? {usage} : {}) });
  } catch (error) {const budgetFailure=budgetErrorResponse(error);if(budgetFailure)return budgetFailure;
    if(localCognition){if(error?.message==='LOCAL_COGNITION_CORE_UNAVAILABLE')return reject(503,'LOCAL_COGNITION_CORE_UNAVAILABLE','官方认知模块未通过加载检查，未发起模型请求。请核对安装包后重启服务。');if(error?.failure&&typeof error.failure.code==='string')return providerFail(error.failure,kind);/* 认知模块可能只返回标准错误码。 */if(error?.code==='PROVIDER_AUTH')return reject(502,'PROVIDER_AUTH','模型服务密钥无效或没有访问权限');if(error?.code==='PROVIDER_LIMIT')return reject(429,'PROVIDER_LIMIT','模型服务额度不足或正在限流');if(error?.code==='MODEL_CONTEXT_LIMIT')return reject(400,'MODEL_CONTEXT_LIMIT','模型报告上下文空间不足，请降低窗口上限或缩短内容后重试。');if(error?.name==='AbortError')return reject(504,'UPSTREAM_TIMEOUT','本地认知请求已停止或超时。');if(error?.message==='LOCAL_COGNITION_BLOCKED')return reject(422,'LOCAL_COGNITION_BLOCKED','回复未通过本地检查，已停止。');if(error?.message==='LOCAL_COGNITION_BUSY')return reject(409,'LOCAL_COGNITION_BUSY','这个角色上一条回复还在生成，请等它回完再发。');return reject(503,'LOCAL_COGNITION_FAILED','本地认知处理或审核未完成，已停止回复；请检查模型、预算和配置。');}
    return providerFail(classifyThrown(error), kind);
  } finally { clearTimeout(timeout);request.signal.removeEventListener('abort',abortFromRequest); }
}

// Chat handlers do not persist content server-side. Opt-in Stage 6 checkin
// separately stores role settings and a memory summary to generate authorized push messages.
// Every model call shares the same
// IP/global Durable Object limiter; /api/memory additionally has a per-feature cap.
async function handleExtension(request, env, kind) {
  const origin = request.headers.get('Origin');
  if (!isAllowedOrigin(request, env)) return reject(403, 'BAD_ORIGIN', '只能从本小手机网站发起请求');
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    return reject(415,'BAD_CONTENT_TYPE','请求必须是 JSON');
  if (Number(request.headers.get('Content-Length')||0) > MAX_BODY_BYTES) return reject(413,'TOO_LARGE','请求内容过大');
  let raw;
  try { raw=await readBoundedBody(request); }
  catch(error) {const budgetFailure=budgetErrorResponse(error);if(budgetFailure)return budgetFailure; return error instanceof RequestBodyTooLarge
    ? reject(413,'TOO_LARGE','请求内容过大') : reject(400,'BAD_BODY','无法读取请求'); }
  let data,initialSummary;
  try {const body=JSON.parse(raw); data=kind==='compress'?validateCompressRequest(body):validateMemoryRequest(body);
    // 只有显式提供旧摘要的长期记忆请求才可证明初始为空；手写锁定事实仍须保留。压缩、缺失或未知旧摘要不得走空结果例外。
    if(kind==='memory'&&typeof body.memory?.summary==='string'&&!data.locked.length)initialSummary=data.memory.summary;
  }
  catch(error){const budgetFailure=budgetErrorResponse(error);if(budgetFailure)return budgetFailure;return reject(400,'INVALID_REQUEST',error instanceof InputError?error.message:'请求格式不正确');}
  // 记忆整理和前情提要默认走 OpenAI；只配了 DeepSeek（Docker 选 deepseek）时改用默认聊天线路，否则这两项功能会一直 503、角色悄悄失忆。
  const hasOpenAi=typeof env.OPENAI_API_KEY==='string'&&!!env.OPENAI_API_KEY.trim();
  let fallback=null;if(!hasOpenAi){try{const d=groupModels(env)[0];if(d&&d.format!=='responses'&&typeof d.key==='string'&&d.key.trim())fallback=d}catch{}}
  if ((!hasOpenAi&&!fallback) || !env.RATE_SALT) return rejectSetup(503,'NOT_CONFIGURED','服务端尚未配置 AI 密钥或限流盐值','在 .env 里填好 OPENAI_API_KEY（或默认聊天线路的密钥）和 RATE_SALT。'+RESTART_HINT);
  if (!env.CHAT_LIMITER) return rejectSetup(503,'LIMITER_UNAVAILABLE','服务端限流组件尚未配置','服务没有完整启动：请按部署教程重启服务（Docker 部署运行 docker compose up -d，Node 部署重新运行启动命令）；还不行就在设置 → 问题反馈生成报告发给项目反馈渠道。');
  let quota;
  try {
    const hash=await privacyPreservingIpKey(request,env.RATE_SALT);
    quota=await env.CHAT_LIMITER.getByName('chat-global').consume(hash,kind);
  }catch{return reject(503,'LIMITER_UNAVAILABLE','限流组件暂时不可用，请稍后再试');}
  if(!quota.allowed) return reject(429,'RATE_LIMIT','AI 请求过于频繁或今日额度已用完',{'Retry-After':String(quota.retryAfter)});
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),modelTimeoutMs(env,fallback?fallback.model:env.OPENAI_MODEL));
  const abortFromRequest=()=>controller.abort();request.signal.addEventListener('abort',abortFromRequest,{once:true});if(request.signal.aborted)controller.abort();
  try {
    const model=fallback?fallback.model:env.OPENAI_MODEL||'gpt-4.1-mini';
    const payload=kind==='compress'?buildCompressModelRequest(data,model):buildMemoryModelRequest(data,model);
    const upstream=fallback
      ?await budgetFetch(env,'general','model',groupUrl(fallback),{usageFormat:fallback.format,method:'POST',headers:groupHeaders(fallback),body:JSON.stringify({...groupSelectedPayload(payload,fallback),...(fallback.format==='chat-completions'?{response_format:{type:'json_object'}}:{})}),signal:controller.signal,redirect:'error'})
      :await budgetFetch(env,'general','model','https://api.openai.com/v1/responses',{
      method:'POST',headers:{Authorization:`Bearer ${env.OPENAI_API_KEY}`,'Content-Type':'application/json'},
      body:JSON.stringify(payload),signal:controller.signal,
    });
    if(!upstream.ok) return providerFail(await classifyUpstream(upstream), kind);
    let result=await upstream.json();
    if(refusalOf(result,fallback?fallback.format:'responses')) return providerFail(refusedFailure(), kind);
    if(result.status==='incomplete'||result.status==='failed') return providerFail(incompleteFailure('模型返回未完成，未执行本次操作。'), kind);
    if(fallback){let text;try{text=groupReply(result,fallback.format)}catch{return providerFail(incompleteFailure('模型返回未完成，未执行本次操作。'), kind)}result={output_text:String(text||'').replace(/^\s*```(?:json)?\s*|\s*```\s*$/g,'')}}
    let output;
    try{output=parseMemoryResponse(result,{initialSummary});}
    catch(e){const budgetFailure=budgetErrorResponse(e);if(budgetFailure)return budgetFailure;return reject(502,'INVALID_MODEL_OUTPUT',e instanceof InputError?allowedMessage(e,['模型拒绝了记忆总结请求','模型返回的记忆格式不正确','记忆摘要为空或超出上限；原摘要不会被覆盖'],'模型返回格式错误'):'模型返回格式错误');}
    return response(200,output);
  }catch(error){const budgetFailure=budgetErrorResponse(error);if(budgetFailure)return budgetFailure;
    return providerFail(classifyThrown(error), kind);
  }finally{clearTimeout(timer);request.signal.removeEventListener('abort',abortFromRequest);}
}
const handler = {
  async fetch(request, env) {
    const gate=corsGate(request,env);if(gate)return gate;
    return corsResponse(request,env,await handler.route(request,env));
  },
  async route(request, env) {
    const path = new URL(request.url).pathname;
    // Lets the settings page tell "connected" from "wrong token" without spending model quota.
    if(path==='/api/access/check'){if(request.method!=='GET')return reject(405,'METHOD_NOT_ALLOWED','请使用 GET');if(env.PRIVATE_TEST!=='true')return response(200,{ok:true,required:false});return (await accessDenied(request,env))||response(200,{ok:true,required:true})}
    // 主屏幕网页版据此发现「服务器已经升级、页面还是旧的」，提示刷新（public/app-shell.js）。只有版本号，不需要口令。
    if(path==='/api/version'){if(request.method!=='GET')return reject(405,'METHOD_NOT_ALLOWED','请使用 GET');return response(200,{version:APP_VERSION})}
    if(path==='/api/context-contract'){if(request.method!=='GET')return reject(405,'METHOD_NOT_ALLOWED','请使用 GET');return response(200,{version:Number(CONTEXT_CONTRACT_VERSION),unit:'utf8-bytes',maxBytes:CONTEXT_MAX_BYTES})}
    if(request.method==='POST'&&['/api/chat','/api/voice/chat','/api/memory','/api/compress','/api/life','/api/vision','/api/sticker/tag','/api/avatar/describe'].includes(path)){const version=request.headers.get('X-Elyu-Context-Version');if(version!==null&&version!==CONTEXT_CONTRACT_VERSION)return reject(409,'CONTEXT_VERSION_MISMATCH','客户端与后端的设定预算版本不一致，请更新后重试。')}
    if(path==='/api/budget/status'){
      if(request.method!=='GET')return reject(405,'METHOD_NOT_ALLOWED','请使用 GET');
      const access=await checkFeatureAccessProtected(request,env);if(access.limiterUnavailable)return reject(503,'ACCESS_LIMITER_UNAVAILABLE','访问保护暂不可用');if(access.rateLimited)return reject(429,'ACCESS_RATE_LIMITED','访问口令尝试次数过多，请稍后再试。',{'Retry-After':String(access.retryAfter)});if(!access.authorized)return reject(403,'BUDGET_ACCESS','请先在设置填写有效的访问口令');
      try{const ledger=env.CHAT_LIMITER?.getByName('chat-global');if(!ledger?.budgetStatus)throw Error('unavailable');return response(200,await ledger.budgetStatus())}catch(error){return budgetErrorResponse(error)||reject(503,'BUDGET_UNAVAILABLE','消耗统计暂不可用')}
    }
    // 问题反馈：把用户写的问题、页面情况和服务器配置概况整理成一份报告还给页面（不存、不外发、不带密钥和聊天内容）
    if(path==='/api/feedback'){
      if(request.method!=='POST')return reject(405,'METHOD_NOT_ALLOWED','请使用 POST 请求');
      if(!isAllowedOrigin(request,env))return reject(403,'BAD_ORIGIN','只能从本应用发起请求');
      if(request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase()!=='application/json')return reject(415,'BAD_CONTENT_TYPE','请求必须是 JSON');
      if(env.PRIVATE_TEST==='true'){const denied=await accessDenied(request,env);if(denied)return denied}
      let input;try{input=validateFeedback(JSON.parse(await readBoundedBody(request)))}catch(e){const sensitive=budgetErrorResponse(e);if(sensitive)return sensitive;return reject(e instanceof RequestBodyTooLarge?413:400,'INVALID_REQUEST',e instanceof InputError?e.message:'反馈内容不是有效 JSON')}
      let budget='skipped';if(checkFeatureAccess(request,env,{trimHeader:true}).authorized){budget=null;try{const ledger=env.CHAT_LIMITER?.getByName('chat-global');if(ledger?.budgetStatus)budget=await ledger.budgetStatus()}catch{}}
      return response(200,buildFeedbackReport(input,serverDiagnostics(env,{models:groupModelsSafe(env),vision:visionStatus(env),budget})));
    }
    if(path==='/api/tools'||path==='/api/tools/permissions')return handleTools(request,env);
    if(path==='/api/devices'||path.startsWith('/api/devices/'))return handleDevices(request,env);
    if(path==='/api/emotion'||path==='/api/emotion/status')return reject(410,'FEATURE_REMOVED','AI 应用锁定功能已撤除');
    // Private deployments protect every billable text/social route before quota or upstream calls.
    if (env.PRIVATE_TEST === 'true' && ['/api/chat', '/api/voice/chat',  '/api/memory', '/api/compress','/api/group/models','/api/life','/api/life/status','/api/lab/run'].includes(path)) {
      const denied = await accessDenied(request, env);
      if (denied) return denied;
    }
    if(path==='/api/lab/run'){
      if(request.method!=='POST')return reject(405,'METHOD_NOT_ALLOWED','请使用 POST 请求');
      if(!isAllowedOrigin(request,env))return reject(403,'BAD_ORIGIN','只能从本应用发起请求');
      if(request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase()!=='application/json')return reject(415,'BAD_CONTENT_TYPE','请求必须是 JSON');
      let body;try{body=laboratoryRequest(JSON.parse(await readBoundedBody(request)))}catch(e){return reject(e instanceof RequestBodyTooLarge?413:400,'INVALID_REQUEST',e instanceof InputError?e.message:'实验室请求格式错误')}
      const headers=new Headers(request.headers);headers.delete('Content-Length');
      return handleChat(new Request(request.url,{method:'POST',headers,body:JSON.stringify(body),signal:request.signal}),env,'chat','general',true);
    }
    if(path==='/api/life/status'){
      if(!['GET','POST'].includes(request.method))return reject(405,'METHOD_NOT_ALLOWED','请使用 GET 或 POST 请求',{Allow:'GET, POST'});
      let options={};
      if(request.method==='POST'){
        try{options=JSON.parse(await readBoundedBody(request));if(!options||typeof options!=='object'||Array.isArray(options)||(options.localCognition!==undefined&&typeof options.localCognition!=='boolean'))throw Error();}
        catch{return reject(400,'INVALID_REQUEST','生活服务检查参数无效');}
      }
      try{
        const c=lifeBudgetConfig(env),checked=lifeChannel(env,options);
        if(checked.code)return response(200,{enabled:false,reason:checked.reason,code:checked.code});
        return response(200,{enabled:true,model:checked.model,dailyBudgetMicroUSD:c.dailyBudget,perIpDailyCalls:6,globalDailyCalls:30,maxOutputTokens:350});
      }catch{return response(200,{enabled:false,reason:'需在服务端开启生活生成并配置价格与每日预留预算'});}
    }
    if(path==='/api/life'){if(request.method!=='POST')return reject(405,'METHOD_NOT_ALLOWED','请使用 POST 请求');return handleChat(request,env,'life')}
    if(path==='/api/group/models'){if(request.method!=='GET')return reject(405,'METHOD_NOT_ALLOWED','请使用 GET 请求',{Allow:'GET'});try{return response(200,{models:publicGroupModels(env)})}catch{return reject(503,'MODEL_CONFIG','群聊模型配置无效，请检查服务端设置')}}
    if (path.startsWith('/api/habits/')) return handleHabitPush(request,env);
    if (path.startsWith('/api/checkin/')) return handleCheckin(request,env);
    if (path.startsWith('/api/proactive/')) return handleProactive(request,env);
    if(path==='/api/voice/chat'){if(request.method!=='POST')return reject(405,'METHOD_NOT_ALLOWED','请使用 POST');return handleChat(request,env,'chat','voice')}
    if (path === '/api/voice') return handleVoice(request, env);
    // 页面要知道的部署能力：能不能识图（不能时给出原因）、服务端等模型最多多久。只有布尔值和说明，不含任何密钥或模型地址。
    if(path==='/api/capabilities'){if(request.method!=='GET')return reject(405,'METHOD_NOT_ALLOWED','请使用 GET');return response(200,{vision:visionStatus(env),...(autoMemoryOff(env)?{autoMemoryDefault:false}:{}),modelTimeoutMs:Math.max(...groupModelsSafe(env).map(m=>modelTimeoutMs(env,m.model)),modelTimeoutMs(env,env.OPENAI_MODEL),modelTimeoutMs(env,visionModel(env)))})}
    if (path === '/api/vision') return handleExtra(request,env,'vision');
    if (path === '/api/sticker/tag') return handleExtra(request,env,'sticker');
    if (path === '/api/avatar/describe') return handleExtra(request,env,'avatar');
    if (path === '/api/transcribe') return handleTranscribe(request, env);
    if (path === '/api/chat') {
      if (request.method !== 'POST') return reject(405, 'METHOD_NOT_ALLOWED', '请使用 POST 请求', { Allow: 'POST' });
      return handleChat(request, env);
    }
    if (path === '/api/compress') {
      if(request.method !== 'POST') return reject(405,'METHOD_NOT_ALLOWED','请使用 POST 请求',{Allow:'POST'});
      return handleExtension(request,env,'compress');
    }
    if (path === '/api/memory') {
      if(request.method !== 'POST') return reject(405,'METHOD_NOT_ALLOWED','请使用 POST 请求',{Allow:'POST'});
      return handleExtension(request,env,'memory');
    }
    if (path.startsWith('/api/')) return reject(404, 'NOT_FOUND', '接口不存在');
    const asset=await env.ASSETS.fetch(request);const headers=new Headers(asset.headers);headers.set('X-Frame-Options','DENY');headers.set('Content-Security-Policy',"frame-ancestors 'none'");return new Response(asset.body,{status:asset.status,statusText:asset.statusText,headers});
  },
  async scheduled(controller,env,ctx) {
    if(!env.CHECKIN_COORDINATOR)return;
    await env.CHECKIN_COORDINATOR.getByName('checkin-global').scheduled();
  },
};


export default handler;
