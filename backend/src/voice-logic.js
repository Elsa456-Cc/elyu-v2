// Provider-neutral text-to-speech contract. No provider credentials may come from the browser.
import {voiceAccessConfigured} from './origin-policy.js';
export class VoiceInputError extends Error {}
export const VOICE_MAX_CHARS = 500;
export const VOICE_MAX_AUDIO_BYTES = 3 * 1024 * 1024;
export const VOICE_TIMEOUT_MS = 22000;
const OPENAI_VOICES = ['alloy','ash','ballad','coral','echo','fable','onyx','nova','sage','shimmer','verse','marin','cedar'];
const clean = value => typeof value === 'string' ? value.trim() : '';
export const isOpenAIRealtimeSpeechModel = model => /(?:^|-)realtime(?:-|$)/i.test(clean(model));

function configuredCustomUrl(value) {
  if(typeof value!=='string'||!/^https:\/\//i.test(value))return false;
  try{const url=new URL(value);return url.protocol==='https:'&&Boolean(url.hostname)}catch{return false}
}

export function voiceConfig(env,{includeIncompatible=false}={}) {
  // Never return tokens, custom endpoints, or other secrets to the client.
  if (env.VOICE_ENABLED !== 'true') return {enabled:false, providers:[], maxChars:VOICE_MAX_CHARS};
  const providers=[];
  if (clean(env.VOICE_OPENAI_API_KEY)) providers.push({id:'openai',label:'OpenAI',voices:OPENAI_VOICES});
  if (clean(env.VOICE_ELEVENLABS_API_KEY)) {
    const ids=clean(env.ELEVENLABS_VOICE_IDS).split(',').map(x=>x.trim()).filter(x=>/^[\w-]{8,80}$/.test(x)).slice(0,25);
    if (ids.length) providers.push({id:'elevenlabs',label:'ElevenLabs',voices:ids});
  }
  if (configuredCustomUrl(env.VOICE_CUSTOM_URL) && clean(env.VOICE_CUSTOM_API_KEY)) {
    const ids=clean(env.VOICE_CUSTOM_VOICE_IDS).split(',').map(x=>x.trim()).filter(x=>/^[\w-]{1,80}$/.test(x)).slice(0,25);
    if (ids.length) providers.push({id:'custom',label:'自定义 TTS',voices:ids});
  }
  const idList=(v,re=/^[\w.-]{1,80}$/)=>clean(v).split(',').map(x=>x.trim()).filter(x=>re.test(x)).slice(0,25);
  if (clean(env.VOICE_MINIMAX_API_KEY)){const ids=idList(env.MINIMAX_VOICE_IDS);if(ids.length)providers.push({id:'minimax',label:'MiniMax',voices:ids})}
  if (clean(env.VOICE_FISH_API_KEY)){const ids=idList(env.FISH_VOICE_IDS,/^[\w-]{8,80}$/);if(ids.length)providers.push({id:'fish',label:'Fish Audio',voices:ids})}
  const preferred=clean(env.VOICE_PROVIDER);
  const configuredDefault=providers.some(p=>p.id===preferred)?preferred:providers[0]?.id??null;
  // Keep the old explicit/implicit POST choice for an actionable incompatibility
  // error; public selection must not offer an adapter known not to support it.
  // Do not choose a different provider on behalf of an unsupported default.
  const incompatible=!includeIncompatible&&isOpenAIRealtimeSpeechModel(env.OPENAI_TTS_MODEL)&&providers.some(p=>p.id==='openai');
  const available=incompatible?providers.filter(p=>p.id!=='openai'):providers;
  return {enabled:available.length>0,providers:available,defaultProvider:available.some(p=>p.id===configuredDefault)?configuredDefault:null,maxChars:VOICE_MAX_CHARS,...(incompatible?{incompatibleProviders:['openai']}:{})};
}
// Public availability requires the independent operator credential as well as provider configuration.
// Keep provider enumeration separate for the owner-scoped voice profile contract.
export function voiceAvailabilityConfig(env){
 if(env.VOICE_ENABLED==='true'&&!voiceAccessConfigured(env))
  return {enabled:false,providers:[],maxChars:VOICE_MAX_CHARS};
 return voiceConfig(env);
}
export function validateVoiceRequest(payload, config) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new VoiceInputError('语音参数格式不正确');
  if (typeof payload.text !== 'string') throw new VoiceInputError('缺少要朗读的文字');
  const text=payload.text.trim();
  if (!text || text.replace(/\[[a-z ]{2,24}\]/gi,'').length>VOICE_MAX_CHARS || text.length>VOICE_MAX_CHARS+120) throw new VoiceInputError(`语音文字长度需在 1–${VOICE_MAX_CHARS} 字之间`);
  const providerId=payload.provider || config.defaultProvider;
  const provider=config.providers.find(p=>p.id===providerId);
  if (!provider) throw new VoiceInputError('此语音服务商尚未配置');
  const voice=payload.voice || provider.voices[0];
  if (!provider.voices.includes(voice)) throw new VoiceInputError('音色不在服务端允许范围内');
  const mode=payload.mode==='call'?'call':'message';
  const st=payload.style&&typeof payload.style==='object'&&!Array.isArray(payload.style)?payload.style:{};
  const style={laugh:[0,1,2].includes(st.laugh)?st.laugh:1,pace:[-1,0,1].includes(st.pace)?st.pace:0,expressiveness:[0,1,2].includes(st.expressiveness)?st.expressiveness:1};
  return {text,provider:provider.id,voice,mode,style};
}

/* ---------- 语音表达规划层 ----------
   语言模型 → 这里 → TTS。决定：用哪个模型、保留哪些表演标签、语速和稳定度。
   通话（call）要低延迟：默认 Flash v2.5，它不认标签，标签全部去掉，只靠标点和参数。
   语音条（message）不赶时间：默认 eleven_v3，保留白名单标签，按角色「笑点」限量。
   模型 ID 由部署者用环境变量覆盖，不在代码里写死成唯一方案。 */
export const VOICE_TAGS=['laughs','laughs softly','chuckles','sighs','whispers','curious','excited','sad','happily','clears throat','exhales'];
const TAG_RE=/\[([a-z ]{2,24})\]/gi;
const NONVERBAL=new Set(['laughs','laughs softly','chuckles','sighs','clears throat','exhales']);
export function stripTags(text){return text.replace(TAG_RE,'').replace(/[ \t]{2,}/g,' ').trim()}
export function elevenModel(mode,env){return mode==='call'?(env.ELEVENLABS_REALTIME_MODEL||'eleven_flash_v2_5'):(env.ELEVENLABS_EXPRESSIVE_MODEL||env.ELEVENLABS_TTS_MODEL||'eleven_v3')}
export const supportsTags=model=>/^eleven_v3/.test(model||'');
const SERIOUS_CONTEXT=/(?:自杀|自残|伤害自己|急救|求救|报警|死亡|葬礼|癌症|确诊|抢救|事故|被骚扰|被威胁|被跟踪|隐私泄露|性侵|家暴)/i;
const EXPLICIT_LAUGHTER=/(?:哈哈+|呵呵+|笑死|笑出声|太逗了|有点好笑)/i;
const EXPLICIT_SOFT=/(?:我很难过|我害怕|我好累|我很失望|我有点委屈|我很担心|对不起|真的抱歉)/i;
const EXPLICIT_EXCITED=/(?:太棒了|太好了|好耶|我好期待|太喜欢了|简直绝了)/i;
function normalizeSpeechText(value){
 return String(value)
  .replace(/\x60{3}[\w-]*\s*[\s\S]*?\x60{3}/g,'代码块')
  .replace(/\x60([^\x60\n]+)\x60/g,'$1')
  .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)]+\)/g,'$1')
  .replace(/https?:\/\/[^\s)）。，、！？；：]+/g,'链接')
  .replace(/^\s{0,3}#{1,6}\s*/gm,'')
  .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm,'')
  .replace(/^\s*>\s?/gm,'')
  .replace(/\*\*([^*]+)\*\*/g,'$1')
  .replace(/\*([^*]+)\*/g,'$1')
  .replace(/__([^_]+)__/g,'$1')
  .replace(/_([^_]+)_/g,'$1')
  .replace(/~~([^~]+)~~/g,'$1')
  .replace(/[\t ]{2,}/g,' ')
  .replace(/([！!？?])\1{1,}/g,'$1')
  .replace(/。{2,}/g,'。')
  .replace(/\.{4,}/g,'……')
  .replace(/\s+([，。！？；：、])/g,'$1')
  .trim();
}
export function planExpression({text,mode='message',style={laugh:1,pace:0,expressiveness:1}},{tags=false}={}){
 if(typeof text!=='string')throw new VoiceInputError('语音文字必须是字符串');
 const profile={laugh:[0,1,2].includes(style?.laugh)?style.laugh:1,pace:[-1,0,1].includes(style?.pace)?style.pace:0,expressiveness:[0,1,2].includes(style?.expressiveness)?style.expressiveness:1};
 const serious=SERIOUS_CONTEXT.test(stripTags(text)),plainInput=normalizeSpeechText(stripTags(text));let nonverbal=0;
 let out=String(text).replace(TAG_RE,(match,name)=>{
  const tag=name.toLowerCase().trim();if(!tags||!VOICE_TAGS.includes(tag)||serious)return '';
  if(NONVERBAL.has(tag)){if(nonverbal>=1)return '';if(['laughs','laughs softly','chuckles'].includes(tag)&& (profile.laugh===0||!EXPLICIT_LAUGHTER.test(plainInput)))return '';if(tag==='sighs'&&!/(?:唉|哎|呼|算了|终于|松了口气)/.test(plainInput))return '';nonverbal++}
  return '['+tag+']';
 });
 out=normalizeSpeechText(out);const plain=normalizeSpeechText(stripTags(out)||plainInput);
 const lively=!serious&&(EXPLICIT_LAUGHTER.test(plain)||EXPLICIT_EXCITED.test(plain)),soft=!serious&&!lively&&EXPLICIT_SOFT.test(plain),expressive=profile.expressiveness;
 const speed=Math.min(1.15,Math.max(0.85,1+0.07*profile.pace+(mode==='call'?0.02:0)));
 const stability=expressive===0?0.65:expressive===2?0.38:0.5;
 const styleValue=expressive===0?0.05:expressive===2?(lively?0.38:soft?0.3:0.22):(lively?0.28:soft?0.2:0.12);
 return {text:out||plain,plain,speed,stability,style:styleValue,mood:lively?'lively':soft?'soft':'plain',nonverbal,serious,expressiveness:expressive};
}
export function providerRequest({text,provider,voice,mode='message',style={laugh:1,pace:0}},env) {
  const args={text,provider,voice,mode,style};
  if(provider==='openai'){if(isOpenAIRealtimeSpeechModel(env.OPENAI_TTS_MODEL))throw new VoiceInputError('OpenAI Realtime 模型不能使用原语音合成接口');const plan=planExpression(args);const tone=plan.mood==='lively'?'语气轻快自然，带一点笑意':plan.mood==='soft'?'语气放慢放轻，温和':'像日常聊天一样自然，不要朗读腔';return {
    url:'https://api.openai.com/v1/audio/speech',
    headers:{Authorization:`Bearer ${env.VOICE_OPENAI_API_KEY}`,'Content-Type':'application/json'},
    body:{model:env.OPENAI_TTS_MODEL||'gpt-4o-mini-tts',input:plan.plain,voice,response_format:'mp3',instructions:tone,speed:plan.speed}
  }}
  if(provider==='elevenlabs'){const model=elevenModel(mode,env);const plan=planExpression(args,{tags:supportsTags(model)});return {
    url:`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`,
    headers:{'xi-api-key':env.VOICE_ELEVENLABS_API_KEY,'Content-Type':'application/json'},
    body:{text:plan.text,model_id:model,voice_settings:{stability:plan.stability,similarity_boost:0.75,style:plan.style,speed:plan.speed}}
  }}
  // MiniMax T2A v2（官方文档 /v1/t2a_v2）：Bearer 鉴权，非流式返回 JSON，音频在 data.audio，十六进制。
  // speech-2.8 支持 (laughs) 这类括号语气词，把白名单标签换成括号形式；情绪走 voice_setting.emotion。
  if(provider==='minimax'){const model=mode==='call'?(env.MINIMAX_REALTIME_MODEL||'speech-2.8-turbo'):(env.MINIMAX_EXPRESSIVE_MODEL||'speech-2.8-hd');
    const plan=planExpression(args,{tags:true});const text2=plan.text.replace(/\[(laughs|sighs|chuckles|clears throat|exhales)\]/g,(m,t)=>({laughs:'(laughs)',chuckles:'(chuckle)',sighs:'(sighs)','clears throat':'(clear-throat)',exhales:'(breath)'}[t])).replace(/\[[a-z ]+\]/g,'');
    const host=/^https:\/\/api(-[a-z]+)?\.minimaxi?\.(com|io)$/.test(env.MINIMAX_API_HOST||'')?env.MINIMAX_API_HOST:'https://api.minimaxi.com';
    const vs={voice_id:voice,speed:plan.speed,vol:1,pitch:0};if(plan.mood==='lively')vs.emotion='happy';else if(plan.mood==='soft')vs.emotion='sad';
    return {url:host+'/v1/t2a_v2',headers:{Authorization:`Bearer ${env.VOICE_MINIMAX_API_KEY}`,'Content-Type':'application/json'},
      body:{model,text:text2,stream:false,voice_setting:vs,audio_setting:{sample_rate:32000,bitrate:128000,format:'mp3',channel:1},output_format:'hex'},decode:'minimax-hex'}}
  // Fish Audio（官方文档 POST /v1/tts）：Bearer 鉴权，模型用请求头 model 指定，reference_id 是音色，直接返回音频。
  if(provider==='fish'){const plan=planExpression(args);const h={Authorization:`Bearer ${env.VOICE_FISH_API_KEY}`,'Content-Type':'application/json'};if(env.FISH_TTS_MODEL)h.model=env.FISH_TTS_MODEL;
    return {url:'https://api.fish.audio/v1/tts',headers:h,body:{text:plan.plain,reference_id:voice,format:'mp3',prosody:{speed:plan.speed}}}}
  if(provider==='custom') return {
    // Only the server operator can configure this URL; the client cannot choose a destination.
    url:env.VOICE_CUSTOM_URL,
    headers:{Authorization:`Bearer ${env.VOICE_CUSTOM_API_KEY}`,'Content-Type':'application/json'},
    body:{text:stripTags(text),voice,format:'mp3'}
  };
  throw new VoiceInputError('未知语音服务商');
}

export function decodeMinimax(json){
  if(json?.base_resp?.status_code!==0)throw new Error('PROVIDER_REJECTED');
  const hex=json?.data?.audio;if(typeof hex!=='string'||!hex||hex.length%2||!/^[0-9a-f]+$/i.test(hex))throw new Error('AUDIO_EMPTY');
  if(hex.length/2>VOICE_MAX_AUDIO_BYTES)throw new Error('AUDIO_TOO_BIG');
  const out=new Uint8Array(hex.length/2);for(let i=0;i<out.length;i++)out[i]=parseInt(hex.substr(i*2,2),16);return out;
}
export async function readBoundedAudio(upstream) {
  const ct=(upstream.headers.get('Content-Type')||'').toLowerCase();
  const type=ct.split(';')[0].trim();
  // The existing synthesis contract requests and serves MP3, not other declared codecs.
  if (!['audio/mpeg','audio/mp3','audio/x-mpeg','audio/x-mp3','application/octet-stream'].includes(type)) throw new Error('PROVIDER_NOT_AUDIO');
  const announced=Number(upstream.headers.get('Content-Length')||0);
  if(announced>VOICE_MAX_AUDIO_BYTES) throw new Error('AUDIO_TOO_BIG');
  if(!upstream.body) throw new Error('AUDIO_EMPTY');
  const reader=upstream.body.getReader(),parts=[];
  let total=0;
  try {
    while(true){
      const {done,value}=await reader.read();if(done)break;
      total+=value.byteLength;
      if(total>VOICE_MAX_AUDIO_BYTES){await reader.cancel();throw new Error('AUDIO_TOO_BIG');}
      parts.push(value);
    }
  } finally {try{reader.releaseLock()}catch{}}
  if(!total)throw new Error('AUDIO_EMPTY');
  const bytes=new Uint8Array(total);let pos=0;
  for(const part of parts){bytes.set(part,pos);pos+=part.length}
  return bytes;
}
