/* 模型、识图等外部服务出错时，自部署者看到的话：说清是什么原因、下一步怎么做、能不能点重试。
   - 服务商返回的原文不给页面看（可能带配置细节或半截密钥），只用来判断是哪一类；
     原文去掉像密钥的部分后写进服务器日志（docker compose logs 能看到），方便项目反馈渠道排查。
   - 返回给页面：{error:{code,message,hint,retryable}}。message 已经把原因和下一步连在一起，
     老页面只显示 message 也能看到下一步；hint、retryable 给需要分开显示的地方用。
   - code 沿用原来的（PROVIDER_AUTH、PROVIDER_LIMIT、MODEL_CONFIG、PROVIDER_ERROR、UPSTREAM_TIMEOUT、NETWORK_ERROR），
     新增 PROVIDER_BALANCE（余额/额度用完）、PROVIDER_URL（接口地址不对）、MODEL_REFUSED（内容被服务商拦下）。 */

/* 每种服务：叫什么、密钥在 .env 哪一项、接口地址在哪填、超时了怎么办 */
const SERVICES={
 model:{name:'模型服务',key:'到 .env 核对这条线路的密钥',url:'核对模型线路里填的接口地址',timeout:'稍后点重试；推理模型比较慢，可以在 .env 调大 MODEL_TIMEOUT_MS。'},
 vision:{name:'识图服务',key:'到 .env 核对 VISION_API_KEY（没填就用的是 OPENAI_API_KEY）',url:'识图走 OpenAI 官方接口，检查服务器能不能连上 api.openai.com',timeout:'稍后点重试；图片太大时可以先裁小一点再发。'},
 voice:{name:'语音服务商',key:'到 .env 核对所选语音服务商的密钥（VOICE_MINIMAX_API_KEY、VOICE_ELEVENLABS_API_KEY 这类）',url:'用自定义语音服务的话，核对 VOICE_CUSTOM_URL',timeout:'稍后点重试；文字太长时可以分几段。'},
 stt:{name:'语音识别服务',key:'到 .env 核对 VOICE_STT_API_KEY；只有 OpenAI 官方转写地址在未填写时可使用 VOICE_OPENAI_API_KEY，自定义线路须独立配置密钥和 VOICE_STT_MODEL',url:'核对 VOICE_STT_URL 是否为服务商的完整 HTTPS 转写地址；留空仅表示使用 OpenAI 官方转写地址',timeout:'稍后点重试；录音短一点更快。'},
};
const svc=service=>SERVICES[service]||SERVICES.model;
const KEY_LIKE=/\b(?:sk|pk|rk|ak|key|AIza)[-_A-Za-z0-9*.]{6,}|[A-Za-z0-9_\-*]{24,}/g;
export const redactProviderText=text=>String(text||'').replace(KEY_LIKE,'[隐去]').replace(/[\u0000-\u001f\u007f]+/g,' ').replace(/\s+/g,' ').trim().slice(0,200);

/* 读服务商的错误正文（最多 8KB），只拿 code / type / message 来判断 */
export async function readProviderDetail(response){
 let raw='';
 try{
  const reader=response.body?.getReader();
  if(reader){
   const decoder=new TextDecoder();let remaining=8192;let ended=false;
   try{while(remaining>0){const {done,value}=await reader.read();if(done){ended=true;break}const part=value.subarray(0,remaining);raw+=decoder.decode(part,{stream:true});remaining-=part.byteLength}raw+=decoder.decode()}
   finally{if(!ended)void reader.cancel().catch(()=>{});try{reader.releaseLock()}catch{}}
  }
 }catch{}
 let code='',type='',message='';
 try{const j=JSON.parse(raw);const e=Array.isArray(j)?j[0]?.error:j?.error??j;code=String(e?.code??e?.status??'');type=String(e?.type??'');message=String(e?.message??(typeof j?.error==='string'?j.error:'')??'')}catch{message=raw}
 return {code,type,message,text:(code+' '+type+' '+message).toLowerCase()};
}

const BALANCE=/insufficient[_ ]?(?:quota|balance|funds|credit)|exceeded your current quota|billing|payment[_ ]required|credit balance|out of credit|balance (?:is )?(?:not enough|insufficient)|余额不足|欠费|arrearage/;
const RATE=/rate[_ ]?limit|too many requests|requests per|tokens per min|\brpm\b|\btpm\b|overloaded|请求过于频繁|限流/;
const MODEL_MISSING=/model[_ ]?not[_ ]?found|(?:the )?model\b.{0,80}(?:not (?:found|exist|available|supported)|does not exist|is not available|invalid)|unknown model|invalid model|no such model|模型不存在/;
const FILTERED=/content[_ ]?filter|content[_ ]?policy|content exists risk|safety system|blocked (?:due to|by) safety|moderation|data_inspection_failed|inappropriate content|违规|敏感内容|内容审核|审核未通过/;
const CONTEXT_CODE=/^context[_ -]?length(?:[_ -]?(?:exceeded|exceed|error))?$/i;
const CONTEXT_MESSAGE=/maximum context length|context window.{0,80}(?:exceed|too (?:long|large)|maximum|limit)|too many (?:input )?tokens|context.{0,30}too long|(?:input|prompt) tokens.{0,80}exceed|exceed.{0,80}(?:context|input tokens)/i;

function make(status,code,cause,hint,retryable,extra={}){return {status,code,message:hint?cause+hint:cause,cause,hint,retryable,...extra}}

// Shared, informational wait only. A 429/503 does not prove the prior call
// was never dispatched or free. Do not automatically schedule a retry.
const MAX_RETRY_AFTER_SECONDS=3600;
function providerWait(value){
 const raw=String(value??'').trim();
 let seconds;
 if(/^\d+(?:\.\d+)?$/.test(raw)){
  // Preserve decimal-seconds compatibility without rounding a fraction down.
  const [whole,fraction='']=raw.split('.');
  seconds=Number(whole)+(/[1-9]/.test(fraction)?1:0);
 }else if(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(raw)){
  const until=Date.parse(raw);
  if(Number.isFinite(until)&&new Date(until).toUTCString()===raw)seconds=Math.ceil((until-Date.now())/1000);
 }
 if(seconds>MAX_RETRY_AFTER_SECONDS)return {long:true};
 return Number.isSafeInteger(seconds)&&seconds>0?{retryAfter:seconds}:{};
}
function waitHint(wait){
 const fee='原请求费用尚未确认，手动重试可能另产生费用。';
 if(wait.retryAfter)return `服务商建议至少 ${wait.retryAfter} 秒后再手动重试。`+fee;
 if(wait.long)return '服务商给出的等待时间超过 1 小时，暂不建议重试，请以服务商当前状态为准。'+fee;
 return '服务商等待时间未确认，暂时不要反复重试，稍后核对服务商状态。'+fee;
}
function waitExtra(wait){return wait.retryAfter?{retryAfter:wait.retryAfter}:{}}

/* 服务商返回了错误状态码 */
export async function classifyUpstream(response,{service='model'}={}){
 const S=svc(service),name=S.name,s=response.status,d=await readProviderDetail(response),t=d.text;
 const wait=providerWait(response.headers?.get?.('retry-after'));
 const base={upstreamStatus:s};
 if(s===402||BALANCE.test(t))return make(402,'PROVIDER_BALANCE',`${name}账户余额不足或额度用完了。`,'到服务商后台充值或查看额度，充好后点重试。',false,base);
 if(s===401)return make(502,'PROVIDER_AUTH',`${name}密钥无效：服务商说这个密钥不对。`,`${S.key}：完整复制，前后不要有空格或引号，改完重启服务。`,false,base);
 if(s===403)return make(502,'PROVIDER_AUTH',`${name}密钥无效或没有访问权限。`,'确认这个密钥能用当前模型（有的模型要在服务商后台单独开通），或者换一个密钥；改完重启服务。',false,base);
 if(s===429)return make(429,'PROVIDER_LIMIT',RATE.test(t)?`${name}正在限流：请求太频繁或用量到了每分钟上限（额度不足时也会这样）。`:`${name}额度不足或正在限流。`,waitHint(wait)+'一直这样就去服务商后台看看余额和限额。',true,{...base,...waitExtra(wait)});
 if((s===400||s===422)&&(CONTEXT_CODE.test(d.code)||CONTEXT_MESSAGE.test(d.message)))return make(400,'MODEL_CONTEXT_LIMIT','模型报告上下文空间不足，请降低窗口上限或缩短内容后重试。','',true,base);
 if((s===400||s===404||s===422)&&MODEL_MISSING.test(t))return make(502,'MODEL_CONFIG',`模型名称不对：${name}找不到这个模型。`,'核对 .env 里的模型名，大小写和连字符都要和服务商文档一致；改完重启服务。',false,base);
 if((s===400||s===422)&&FILTERED.test(t))return make(422,'MODEL_REFUSED',`${name}拒绝处理这条内容（服务商的内容审核拦下了）。`,'换个说法再发，或者换一个模型线路。',false,base);
 if(s===404||s===405)return make(502,'PROVIDER_URL',`${name}的接口地址不对（服务商返回 ${s}）。`,service==='model'?'核对模型线路里填的接口地址：要填完整地址，比如 https://…/v1/chat/completions，不要只填域名；改完重启服务。':S.url+'；改完重启服务。',false,base);
 if(s===400||s===422)return make(502,'MODEL_CONFIG','模型名称或模型参数配置不正确。','核对 .env 里的模型名和接口格式（format）；改完重启服务。',false,base);
 if(s===408||s===504||s===524)return make(504,'UPSTREAM_TIMEOUT',`${name}响应超时。`,S.timeout,true,base);
 // Preserve the existing public 502 / PROVIDER_ERROR mapping (and voice/STT
 // prefixes); carry timing through the existing shared Retry-After header.
 if(s===503)return make(502,'PROVIDER_ERROR',`${name}暂时不可用（状态 ${s}），服务商那边出错或太忙。`,waitHint(wait),true,{...base,...waitExtra(wait)});
 return make(502,'PROVIDER_ERROR',`${name}暂时不可用（状态 ${s}），服务商那边出错或太忙。`,'稍等一会儿点重试；一直这样可以先换一个模型线路。',true,base);
}

/* 请求根本没拿到回应：超时、连不上、证书、跳转、返回的不是 JSON */
export function classifyThrown(error,{service='model'}={}){
 const S=svc(service),name=S.name,code=String(error?.cause?.code||error?.code||''),msg=String(error?.cause?.message||error?.message||'');
 const base={};
 if(error?.name==='AbortError'||error?.name==='TimeoutError')return make(504,'UPSTREAM_TIMEOUT',service==='model'?'模型响应超时，请重试。':`${name}响应超时。`,service==='model'?'推理模型比较慢的话，可以在 .env 调大 MODEL_TIMEOUT_MS。':S.timeout,true,base);
 if(error instanceof SyntaxError)return make(502,'PROVIDER_URL',`${name}返回的不是接口数据，接口地址可能填成了网页地址。`,service==='model'?'核对模型线路里填的接口地址，要填完整的 API 地址；改完重启服务。':S.url+'，要填完整的 API 地址；改完重启服务。',false,base);
 if(/redirect/i.test(msg))return make(502,'PROVIDER_URL',`${name}的接口地址不对：对方要求跳转到别的地址。`,(service==='model'?'':S.url+'：')+'填最终的完整接口地址（以 https:// 开头）；改完重启服务。',false,base);
 if(code==='ENOTFOUND'||code==='EAI_AGAIN')return make(502,'NETWORK_ERROR',`暂时无法连接${name}：接口地址的域名解析不到。`,'核对接口地址有没有拼错；服务器在国内的话，部分海外服务连不上，需要换国内能用的服务或配置代理。',true,base);
 if(/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code))return make(502,'NETWORK_ERROR',`暂时无法连接${name}：对方的 HTTPS 证书验证不通过。`,'核对接口地址是不是服务商的正式域名。',false,base);
 if(/ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR/.test(code))return make(502,'NETWORK_ERROR',`暂时无法连接${name}：连接被拒绝或中途断开。`,'稍后点重试；一直这样请检查服务器网络（国内服务器连海外服务常会这样）。',true,base);
 return make(502,'NETWORK_ERROR',`暂时无法连接${name}。`,'稍后点重试；一直这样请检查服务器网络和接口地址。',true,base);
}

/* 服务商正常返回了，但没给能用的文字 */
export function refusalOf(result,format){
 if(format==='anthropic-messages')return result?.stop_reason==='refusal';
 if(format==='gemini'){const c=result?.candidates?.[0];return !!result?.promptFeedback?.blockReason||['SAFETY','PROHIBITED_CONTENT','BLOCKLIST','SPII','RECITATION','IMAGE_SAFETY'].includes(c?.finishReason)}
 if(format==='chat-completions'){const c=result?.choices?.[0];return c?.finish_reason==='content_filter'||(typeof c?.message?.refusal==='string'&&!!c.message.refusal.trim())}
 return (Array.isArray(result?.output)?result.output:[]).some(o=>(Array.isArray(o?.content)?o.content:[]).some(c=>c?.type==='refusal'))||result?.incomplete_details?.reason==='content_filter';
}
export const refusedFailure=(service='model')=>make(422,'MODEL_REFUSED',`${svc(service).name}拒绝回答这条内容（服务商的内容审核拦下了）。`,'换个说法再发，或者换一个模型线路。',false);
export const emptyFailure=()=>make(502,'EMPTY_REPLY','模型没有返回可显示的文字。','点重试；经常这样可以换一个模型线路。',true);
export const incompleteFailure=(cause='模型回复未完成。')=>make(502,'INCOMPLETE',cause,'点重试；经常这样可以换一个模型线路。',true);
// Keep legacy and relay response contracts unchanged. The official opt-in
// Responses path must have a completed result, not a draft or a failed review.
export function incompleteModelResponse(result,{format,endpoint,model}){
 return result?.status==='incomplete'||(format==='responses'&&endpoint==='https://api.openai.com/v1/responses'
  &&model==='gpt-6-luna'&&(result?.status!=='completed'||result?.error!=null
   ||(Array.isArray(result.output)&&result.output.some(item=>item?.type==='message'&&item.role==='assistant'
    &&Object.hasOwn(item,'status')&&item.status!=='completed'))));
}

export function logProviderFailure(f,{route='',service='model',logger=console}={}){
 // Provider messages and custom provider codes are not trusted: even tight
 // pattern redaction cannot recognize arbitrary credentials or personal text.
 const tag=(v,fallback)=>typeof v==='string'&&/^[a-z][a-z0-9/_-]{0,31}$/i.test(v)?v:fallback;
 const code=typeof f.code==='string'&&/^[A-Z][A-Z0-9_]{0,50}$/.test(f.code)?f.code:'PROVIDER_ERROR';
 const httpStatus=n=>Number.isInteger(n)&&n>=100&&n<=599?n:undefined;
 try{logger.warn?.('Elyu provider failure '+JSON.stringify({route:tag(route,'unknown'),service:tag(service,'model'),code,status:httpStatus(f.status),upstreamStatus:httpStatus(f.upstreamStatus)}))}catch{}
}
const JSON_HEADERS={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
/* 语音、识别这些接口自己有一套错误码前缀（VOICE_PROVIDER_AUTH、STT_AUTH…），页面按前缀认；说法用同一套 */
export function withCodes(f,map){return {...f,code:map[f.code]||map.default||f.code}}
export function failureResponse(f,extraHeaders={}){
 const headers={...JSON_HEADERS,...extraHeaders,...(f.retryAfter?{'Retry-After':String(f.retryAfter)}:{})};
 return new Response(JSON.stringify({error:{code:f.code,message:f.message,...(f.hint?{hint:f.hint}:{}),retryable:!!f.retryable}}),{status:f.status,headers});
}
