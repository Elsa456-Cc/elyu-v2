// Pinned profiles are deployment choices, never client-controlled request fields.
const chat='chat-completions';
const rows=[
 ['openai','responses','https://api.openai.com/v1/responses','OPENAI_API_KEY'],
 ['claude','anthropic-messages','https://api.anthropic.com/v1/messages','ANTHROPIC_API_KEY'],
 ['gemini','gemini','https://generativelanguage.googleapis.com/v1beta','GEMINI_API_KEY'],
 ['deepseek',chat,'https://api.deepseek.com/chat/completions','GROUP_DEEPSEEK_KEY'],
 ['grok','responses','https://api.x.ai/v1/responses','XAI_API_KEY'],
 ['kimi',chat,'https://api.moonshot.cn/v1/chat/completions','MOONSHOT_API_KEY'],
 ['qwen',chat,'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions','DASHSCOPE_API_KEY'],
 ['doubao',chat,'https://ark.cn-beijing.volces.com/api/v3/chat/completions','ARK_API_KEY'],
 ['glm',chat,'https://open.bigmodel.cn/api/paas/v4/chat/completions','GLM_API_KEY'],
 ['minimax',chat,'https://api.minimax.cn/v1/chat/completions','MINIMAX_API_KEY'],
 ['openrouter',chat,'https://openrouter.ai/api/v1/chat/completions','OPENROUTER_API_KEY'],
 ['siliconflow',chat,'https://api.siliconflow.cn/v1/chat/completions','SILICONFLOW_API_KEY'],
 ['ollama',chat,'http://127.0.0.1:11434/v1/chat/completions','OLLAMA_API_KEY',true],
 ['lmstudio',chat,'http://127.0.0.1:1234/v1/chat/completions','LMSTUDIO_API_KEY',true]
];
export const profiles=Object.freeze(Object.fromEntries(rows.map(([name,format,endpoint,keyEnv,local=false])=>
 [name,Object.freeze({name,format,endpoint,keyEnv,local})])));
export const providerNames=Object.freeze([...Object.keys(profiles),'custom']);
export function resolveProfile(c){
 const name=c.ELYU_PROVIDER;
 if(!name){
  if(c.ELYU_ENDPOINT!==undefined||c.ELYU_THINKING!==undefined)throw Error('PROVIDER_REQUIRED');
  return null;
 }
 if(c.ELYU_THINKING!==undefined&&name!=='deepseek')throw Error('THINKING_OPTION_UNAVAILABLE');
 if(name==='custom'){
  if(c.ELYU_FORMAT==='mock'||c.ELYU_KEY_ENV!=='ELYU_CUSTOM_KEY'||!c.ELYU_ENDPOINT)throw Error('CUSTOM_SETTINGS_REQUIRED');
  let u;
  try{u=new URL(c.ELYU_ENDPOINT)}catch{throw Error('INVALID_ENDPOINT')}
  if(u.protocol!=='https:'||u.username||u.password||u.href!==c.ELYU_ENDPOINT||/[?#]/.test(u.href)||u.pathname==='/')throw Error('INVALID_ENDPOINT');
  return {name,format:c.ELYU_FORMAT,endpoint:u.href,keyEnv:c.ELYU_KEY_ENV,local:false};
 }
 const p=profiles[name];
 if(!Object.hasOwn(profiles,name)||p.format!==c.ELYU_FORMAT||p.keyEnv!==c.ELYU_KEY_ENV||c.ELYU_ENDPOINT!==undefined)throw Error('PROFILE_MISMATCH');
 return p;
}
