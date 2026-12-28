// Provider endpoints and secrets come exclusively from deployment configuration.
// Formats: responses (OpenAI), chat-completions (OpenAI-compatible), anthropic-messages (Anthropic native /v1/messages),
// gemini (Google native generateContent; endpoint is the API base, e.g. https://generativelanguage.googleapis.com/v1beta).
export const DEEPSEEK_DEFAULT_MODEL='deepseek-flash';
export const FORMATS=['responses','chat-completions','anthropic-messages','gemini'];
export function groupModels(env){
 const models=env.DEFAULT_CHAT_PROVIDER==='deepseek'
  ?[{id:'default',name:'DeepSeek',model:(typeof env.DEEPSEEK_MODEL==='string'&&env.DEEPSEEK_MODEL.trim()?env.DEEPSEEK_MODEL:DEEPSEEK_DEFAULT_MODEL),endpoint:'https://api.deepseek.com/chat/completions',format:'chat-completions',key:env.GROUP_DEEPSEEK_KEY}]
  :[{id:'default',name:'当前默认模型',model:env.OPENAI_MODEL||'gpt-4.1-mini',endpoint:'https://api.openai.com/v1/responses',format:'responses',key:env.OPENAI_API_KEY}];
 let entries=[];try{entries=JSON.parse(env.GROUP_MODEL_PROFILES||'[]')}catch{throw Error('群聊模型配置不是有效 JSON')}
 if(!Array.isArray(entries)||entries.length>20)throw Error('群聊模型配置应为最多20项的数组');
 for(const item of entries){if(!item||!/^[a-zA-Z0-9_-]{1,40}$/.test(item.id)||models.some(m=>m.id===item.id)||typeof item.model!=='string'||!item.model.trim()||item.model.length>120||!FORMATS.includes(item.format)||typeof item.apiKeyEnv!=='string'||!/^GROUP_[A-Z0-9_]+_KEY$/.test(item.apiKeyEnv))throw Error('群聊模型配置字段无效');let url;try{url=new URL(item.endpoint)}catch{throw Error('群聊模型地址无效')}if(url.protocol!=='https:'||url.username||url.password||url.hash||url.search)throw Error('群聊模型地址必须为无凭据的 HTTPS 地址');models.push({id:item.id,name:String(item.name||item.id).slice(0,60),model:item.model,endpoint:url.href,format:item.format,key:env[item.apiKeyEnv]})}return models;
}
export function publicGroupModels(env){return groupModels(env).map(({id,name,model,key})=>({id,name,model,available:typeof key==='string'&&!!key.trim()}))}
const textOf=c=>typeof c==='string'?c:Array.isArray(c)?c.map(p=>typeof p==='string'?p:(p?.text||'')).join('\n'):String(c??'');
// Native APIs require strictly user/assistant turns: drop system rows, merge consecutive turns of the same role, start with user.
function turns(input){const out=[];for(const m of input||[]){const role=m.role==='assistant'?'assistant':m.role==='user'?'user':null;if(!role)continue;const t=textOf(m.content);if(!t.trim())continue;const last=out[out.length-1];if(last&&last.role===role)last.text+='\n'+t;else out.push({role,text:t})}if(out[0]?.role!=='user')out.unshift({role:'user',text:'（继续）'});return out}
export function groupUrl(selected){if(selected.format!=='gemini')return selected.endpoint;return selected.endpoint.replace(/\/+$/,'')+'/models/'+encodeURIComponent(selected.model)+':generateContent'}
export function groupHeaders(selected){const h={'Content-Type':'application/json'};if(selected.format==='anthropic-messages'){h['x-api-key']=selected.key;h['anthropic-version']='2023-06-01'}else if(selected.format==='gemini'){h['x-goog-api-key']=selected.key}else h.Authorization=`Bearer ${selected.key}`;return h}
export function groupPayload(payload,format){
 if(format==='anthropic-messages')return {model:payload.model,max_tokens:payload.max_output_tokens,system:payload.instructions,messages:turns(payload.input).map(t=>({role:t.role,content:t.text}))};
 if(format==='gemini')return {systemInstruction:{parts:[{text:payload.instructions}]},contents:turns(payload.input).map(t=>({role:t.role==='assistant'?'model':'user',parts:[{text:t.text}]})),generationConfig:{maxOutputTokens:payload.max_output_tokens}};
 return format==='chat-completions'?{model:payload.model,messages:[{role:'system',content:payload.instructions},...payload.input],max_tokens:payload.max_output_tokens,stream:false}:payload}
// Only the built-in official Flash line preserves the original non-thinking default.
export function groupSelectedPayload(payload,selected){
 const body=groupPayload(payload,selected.format);
 if(selected.id==='default'&&selected.endpoint==='https://api.deepseek.com/chat/completions'&&selected.format==='chat-completions'&&selected.model===DEEPSEEK_DEFAULT_MODEL)body.thinking={type:'disabled'};
 return body;
}
export function groupReply(result,format){
 if(format==='anthropic-messages'){if(!['end_turn','stop_sequence'].includes(result?.stop_reason))throw Error('模型回复未完成');return (Array.isArray(result?.content)?result.content:[]).filter(b=>b?.type==='text'&&typeof b.text==='string').map(b=>b.text).join('\n').trim()}
 if(format==='gemini'){const c=result?.candidates?.[0];if(c?.finishReason!=='STOP')throw Error('模型回复未完成');return (c?.content?.parts||[]).map(p=>typeof p?.text==='string'?p.text:'').join('').trim()}
 if(format!=='chat-completions')return null;const choice=result?.choices?.[0];if(choice?.finish_reason!=='stop')throw Error('模型回复未完成');return typeof choice.message?.content==='string'?choice.message.content.trim():''}
