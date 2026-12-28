import fs from 'node:fs';
import path from 'node:path';
import {isIP} from 'node:net';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {siteGateConfig} from '../../src/site-gate.js';
import {budgetConfig} from '../../src/budget-core.js';
import {DEEPSEEK_DEFAULT_MODEL} from '../../src/group-models.js';
import {READER_TOKEN_BUDGET} from '../../src/tool-handler.js';

function fail(message){throw new Error(message)}
function money(value,label){
 if(!/^(?:0|[1-9]\d{0,5})(?:\.\d{1,6})?$/.test(value||''))fail(`${label}未填写或格式不正确，请按模型服务商的美元价格填写数字。`);
 const [whole,fraction='']=value.split('.');const result=Number(whole)*1000000+Number(fraction.padEnd(6,'0'));
 if(!Number.isSafeInteger(result)||result<=0)fail(`${label}必须大于零，请检查 .env。`);return result;
}
// 容器所在的 Docker 网段：随包的 Caddy 和宿主机网关都在这里面；应用端口不对外发布，外面的访客只能经 Caddy 进来。
// Caddy 默认丢掉访客自带的 X-Forwarded-For、只写真实来源，所以信任这个网段不会让访客伪造地址。只认私有网段，用 host 网络时不会把公网邻居当成代理。
export function dockerNetworks(interfaces){if(interfaces===undefined){try{interfaces=os.networkInterfaces()}catch{interfaces={}}}const out=[];for(const list of Object.values(interfaces||{}))for(const a of list||[]){if(a.internal||(a.family!=='IPv4'&&a.family!==4)||typeof a.cidr!=='string')continue;const [ip,bits]=a.cidr.split('/');const [x,y]=ip.split('.').map(Number),privateNet=x===10||(x===172&&y>=16&&y<=31)||(x===192&&y===168);if(privateNet&&isIP(ip)===4&&/^\d{1,2}$/.test(bits)&&Number(bits)>=8&&Number(bits)<=32&&!out.includes(a.cidr))out.push(a.cidr)}return out}
// 可选项：自部署者在 .env 里填了才生效，留空等于没填（不覆盖代码默认值）。docker-compose.yml 原样传进容器。
export const OPTIONAL_PASSTHROUGH=['ALLOWED_ORIGINS','MODEL_TIMEOUT_MS','AUTO_MEMORY_DEFAULT','VOICE_ENABLED','VOICE_PROVIDER','VOICE_ACCESS_TOKEN','VOICE_OPENAI_API_KEY','OPENAI_TTS_MODEL','VOICE_ELEVENLABS_API_KEY','ELEVENLABS_VOICE_IDS','ELEVENLABS_TTS_MODEL','ELEVENLABS_REALTIME_MODEL','ELEVENLABS_EXPRESSIVE_MODEL','VOICE_MINIMAX_API_KEY','MINIMAX_API_HOST','MINIMAX_VOICE_IDS','MINIMAX_REALTIME_MODEL','MINIMAX_EXPRESSIVE_MODEL','VOICE_FISH_API_KEY','FISH_VOICE_IDS','FISH_TTS_MODEL','VOICE_CUSTOM_URL','VOICE_CUSTOM_API_KEY','VOICE_CUSTOM_VOICE_IDS','VOICE_STT_API_KEY','VOICE_STT_URL','VOICE_STT_MODEL','TOOLS_ENABLED','BRAVE_SEARCH_API_KEY','JINA_API_KEY','OPEN_METEO_API_KEY','TOOLS_WEATHER_NONCOMMERCIAL','TOOLS_READER_HOSTS','GROUP_MODEL_PROFILES','GROUP_MODEL_1_KEY','GROUP_MODEL_2_KEY','GROUP_MODEL_3_KEY','GROUP_MODEL_4_KEY','VAPID_PUBLIC_KEY','VAPID_PRIVATE_KEY','VAPID_SUBJECT','HABIT_PUSH_ENABLED','LIFE_ENABLED','LOCAL_COGNITION','DEVICES_ENABLED','PROACTIVE_ENABLED','AUTONOMY_PROACTIVE','AUTONOMY_DIARY','AUTONOMY_HABIT','AUTONOMY_FREQUENCY','AUTONOMY_QUIET_START','AUTONOMY_QUIET_END','AUTO_VAPID'];
function count(value,label,fallback,min,max){if(value===undefined||value==='')return fallback;if(!/^[1-9]\d{0,9}$/.test(value)||Number(value)<min||Number(value)>max)fail(`${label}格式不正确，请填 ${min} 到 ${max} 之间的整数，或留空使用默认值 ${fallback}。`);return Number(value)}
const blank=v=>v===undefined||String(v).trim()==='';
export function dockerConfig(env=process.env,version=process.versions.node,interfaces){
 if(Number(version.split('.')[0])!==24)fail('Node 版本不是 24。请使用 node:24-slim 重新构建镜像。');
 let origin;try{origin=new URL(env.ELYU_PUBLIC_URL)}catch{fail('ELYU_PUBLIC_URL 未填写或格式不正确。请在 .env 中填写域名的 HTTPS 地址。')}
 if(origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash||origin.port)fail('ELYU_PUBLIC_URL 只能填写地址，不要带路径、自定义端口、用户名或密码。');
 const secure=origin.protocol==='https:'&&!isIP(origin.hostname)&&/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(origin.hostname);
 if(!secure)fail('ELYU_PUBLIC_URL 必须使用 HTTPS 域名，部署版不支持 HTTP。');
 if(!['deepseek','openai'].includes(env.MODEL_PROVIDER))fail('MODEL_PROVIDER 未填写或不受支持，请在 .env 中填 deepseek 或 openai。');
 if(typeof env.MODEL_API_KEY!=='string'||!env.MODEL_API_KEY.trim())fail('缺少模型 API key。请从所选模型服务商的控制台创建密钥，填入 .env 的 MODEL_API_KEY。');
 if(typeof env.FEATURE_ACCESS_TOKEN!=='string'||env.FEATURE_ACCESS_TOKEN.trim().length<16)fail('FEATURE_ACCESS_TOKEN 未填写或少于 16 位。请在 .env 中设置专用的长访问口令。');
 if(typeof env.RATE_SALT!=='string'||env.RATE_SALT.trim().length<32)fail('RATE_SALT 未填写或少于 32 位。请在服务器执行 openssl rand -hex 32，并填入 .env。');
 siteGateConfig(env);
 const monthly=money(env.MONTHLY_BUDGET_USD,'MONTHLY_BUDGET_USD 每月预算');
 const input=money(env.INPUT_PRICE_USD_PER_MILLION,'INPUT_PRICE_USD_PER_MILLION 输入价格');
 const output=money(env.OUTPUT_PRICE_USD_PER_MILLION,'OUTPUT_PRICE_USD_PER_MILLION 输出价格');
 const cacheHit=blank(env.CACHE_HIT_PRICE_USD_PER_MILLION)?undefined:money(env.CACHE_HIT_PRICE_USD_PER_MILLION,'CACHE_HIT_PRICE_USD_PER_MILLION 缓存命中价格');
 if(cacheHit!==undefined&&cacheHit>input)fail('CACHE_HIT_PRICE_USD_PER_MILLION 缓存命中价格不应高于输入价格，请按服务商价格页核对。');
 const dailyTokens=count(env.DAILY_TOKEN_LIMIT,'DAILY_TOKEN_LIMIT 每日 token 上限',500000,1000,1000000000);
 const callTokens=count(env.CALL_TOKEN_LIMIT,'CALL_TOKEN_LIMIT 单次 token 上限',120000,1000,10000000);
 if(!blank(env.MODEL_NAME)&&!/^[A-Za-z0-9._:-]{1,80}$/.test(env.MODEL_NAME.trim()))fail('MODEL_NAME 只能填模型名（字母、数字、点、横线、下划线、冒号），或留空使用默认模型。');
 if(!blank(env.AUTO_MEMORY_DEFAULT)&&!/^(on|off)$/i.test(env.AUTO_MEMORY_DEFAULT.trim()))fail('AUTO_MEMORY_DEFAULT 只能填 on 或 off，或留空（默认 on）。');
 if(!blank(env.MODEL_TIMEOUT_MS))count(env.MODEL_TIMEOUT_MS,'MODEL_TIMEOUT_MS 模型超时（毫秒）',0,5000,300000);
 const chatModel=blank(env.MODEL_NAME)?(env.MODEL_PROVIDER==='deepseek'?DEEPSEEK_DEFAULT_MODEL:'gpt-4.1-mini'):env.MODEL_NAME.trim();
 const chatOrigin=env.MODEL_PROVIDER==='deepseek'?'https://api.deepseek.com':'https://api.openai.com';
 const cap={dailyTokens,monthlyMicroUsd:monthly,callTokens,callMicroUsd:monthly};
 const rates={[chatOrigin+'|'+chatModel]:{unit:'tokens',inputMicroUsdPerMillion:input,outputMicroUsdPerMillion:output,...(cacheHit!==undefined?{cachedInputMicroUsdPerMillion:cacheHit}:{})}};
 // 识图和表情包识别要能看图的模型（目前走 OpenAI）。选 openai 时默认就用 MODEL_API_KEY；选 deepseek 时另填 VISION_API_KEY 才有。
 const visionKey=!blank(env.VISION_API_KEY)?env.VISION_API_KEY.trim():env.MODEL_PROVIDER==='openai'?env.MODEL_API_KEY:'';
 if(!blank(env.VISION_MODEL)&&!/^[A-Za-z0-9._:-]{1,80}$/.test(env.VISION_MODEL.trim()))fail('VISION_MODEL 只能填模型名，或留空使用默认的 gpt-4.1-mini。');
 const visionModel=!blank(env.VISION_MODEL)?env.VISION_MODEL.trim():env.MODEL_PROVIDER==='openai'?chatModel:'gpt-4.1-mini';
 if(visionKey&&!rates['https://api.openai.com|'+visionModel]){
  if(blank(env.VISION_INPUT_PRICE_USD_PER_MILLION)||blank(env.VISION_OUTPUT_PRICE_USD_PER_MILLION))fail(`填了识图密钥，但没填识图模型（${visionModel}）的价格。请在 .env 填 VISION_INPUT_PRICE_USD_PER_MILLION 和 VISION_OUTPUT_PRICE_USD_PER_MILLION（OpenAI 价格页 https://platform.openai.com/docs/pricing）。`);
  rates['https://api.openai.com|'+visionModel]={unit:'tokens',inputMicroUsdPerMillion:money(env.VISION_INPUT_PRICE_USD_PER_MILLION,'VISION_INPUT_PRICE_USD_PER_MILLION 识图输入价格'),outputMicroUsdPerMillion:money(env.VISION_OUTPUT_PRICE_USD_PER_MILLION,'VISION_OUTPUT_PRICE_USD_PER_MILLION 识图输出价格')};
 }
 // 联网工具（搜索、网页读取、天气）按次计价。默认值取自各家官网公开价格（2026-11-24 查看），.env 里可改：
 // - 搜索 Brave Search API：每 1000 次 5 美元（brave.com/blog/most-powerful-search-api-for-ai，Search 套餐）。
 // - 网页读取 Jina Reader：每百万 token 0.05 美元（jina.ai/reader 定价，10 亿 token 50 美元档），按输出 token 计费；
 //   每次请求带 X-Token-Budget=READER_TOKEN_BUDGET（20 万），所以单次最多花 20 万 token 的钱，按这个上限预留。
 // - 天气 Open-Meteo：商用标准版每月 29 美元含 100 万次（open-meteo.com/en/pricing）→ 每次约 0.000029 美元；查一次天气调两次接口（地名 + 天气）。
 //   没填 OPEN_METEO_API_KEY、用免费非商用接口时不花钱，按 0 计。
 if(env.TOOLS_ENABLED==='true'){
  const per1000=(v,fallback,label)=>Math.ceil((blank(v)?fallback:money(String(v).trim(),label))/1000);
  const search=per1000(env.SEARCH_PRICE_USD_PER_1000,5000000,'SEARCH_PRICE_USD_PER_1000 搜索每 1000 次价格');
  const readerPerMillion=blank(env.READER_PRICE_USD_PER_MILLION_TOKENS)?50000:money(String(env.READER_PRICE_USD_PER_MILLION_TOKENS).trim(),'READER_PRICE_USD_PER_MILLION_TOKENS 网页读取每百万 token 价格');
  const weather=blank(env.OPEN_METEO_API_KEY)?0:per1000(env.WEATHER_PRICE_USD_PER_1000,29000,'WEATHER_PRICE_USD_PER_1000 天气每 1000 次价格');
  rates['tool:search']={unit:'fixed',reserveMicroUsd:search};
  rates['tool:summary']={unit:'fixed',reserveMicroUsd:Math.ceil(readerPerMillion*READER_TOKEN_BUDGET/1000000)};
  rates['tool:weather']={unit:'fixed',reserveMicroUsd:weather};
 }
 let budget={global:cap,pools:{general:cap,voice:cap,health:cap},rates};
 // 高级：自己写完整预算 JSON（例如要给语音、额外模型计价）。填了就整份替换上面生成的预算，格式同 budget-config.example.json。
 if(!blank(env.BUDGET_CONFIG_JSON)){try{budget=JSON.parse(env.BUDGET_CONFIG_JSON)}catch{fail('BUDGET_CONFIG_JSON 不是有效的 JSON。不需要自定义预算时请留空。')}if(!budget||typeof budget!=='object'||Array.isArray(budget)||!budget.global||!budget.pools||!budget.rates)fail('BUDGET_CONFIG_JSON 缺少 global、pools 或 rates，请参照 server/node/budget-config.example.json。');try{budgetConfig({BUDGET_ENABLED:'true',BUDGET_CONFIG_JSON:JSON.stringify(budget)})}catch{fail('BUDGET_CONFIG_JSON 的上限或计价格式不对：每个上限都要是非负整数，请参照 server/node/budget-config.example.json。')}}
 // 角色生活的 AI 生成：默认关闭，LIFE_ENABLED=true 打开。价格沿用上面的模型价格。
 // 生活预算按请求大小保守预留（不是实际花费），默认每天可预留每月预算的 1/5；实际花费仍受每月预算限制。
 let life={LIFE_ENABLED:'false'};
 if(env.LIFE_ENABLED==='true'){const daily=env.LIFE_DAILY_BUDGET_USD?money(env.LIFE_DAILY_BUDGET_USD,'LIFE_DAILY_BUDGET_USD 角色生活每日预算'):Math.max(1,Math.floor(monthly/5));if(daily>monthly)fail('LIFE_DAILY_BUDGET_USD 不能超过 MONTHLY_BUDGET_USD，请检查 .env。');life={LIFE_ENABLED:'true',LIFE_DAILY_MICRO_USD:String(daily),LIFE_INPUT_MICRO_USD_PER_MILLION:String(input),LIFE_OUTPUT_MICRO_USD_PER_MILLION:String(output)}}
 else if(env.LIFE_ENABLED&&env.LIFE_ENABLED!=='false')fail('LIFE_ENABLED 只能填 true 或 false，请检查 .env。');
 const trusted=[...String(env.TRUSTED_PROXY_IPS||'').split(',').map(x=>x.trim()).filter(Boolean),...dockerNetworks(interfaces)].join(',');
 const optional={};for(const k of OPTIONAL_PASSTHROUGH)if(!blank(env[k]))optional[k]=String(env[k]).trim();
 const base={...env};for(const k of OPTIONAL_PASSTHROUGH)if(blank(env[k]))delete base[k];
 return {...base,...optional,TRUSTED_PROXY_IPS:trusted,HOST:'0.0.0.0',PORT:'8787',DATA_DIR:'/data',ELYU_DEPLOYMENT_MODE:'true',PRIVATE_TEST:'true',BUDGET_ENABLED:'true',PUBLIC_ORIGIN:origin.origin,ALLOW_INSECURE_HTTP:'false',DEFAULT_CHAT_PROVIDER:env.MODEL_PROVIDER,OPENAI_API_KEY:env.MODEL_PROVIDER==='openai'?env.MODEL_API_KEY:'',OPENAI_MODEL:env.MODEL_PROVIDER==='openai'?chatModel:'',DEEPSEEK_MODEL:env.MODEL_PROVIDER==='deepseek'?chatModel:'',GROUP_DEEPSEEK_KEY:env.MODEL_PROVIDER==='deepseek'?env.MODEL_API_KEY:'',VISION_API_KEY:visionKey,VISION_MODEL:visionKey?visionModel:'',BUDGET_CONFIG_JSON:JSON.stringify(budget),...life};
}
export function checkDataDirectory(dir){
 try{fs.mkdirSync(dir,{recursive:true});const probe=fs.mkdtempSync(path.join(dir,'.elyu-write-check-'));fs.rmdirSync(probe)}catch{fail('数据目录不可写（容器内为 /data）。请检查 Docker 数据卷权限和磁盘空间，修复后重新启动。')}
}
// Configuration validation is available for offline review. Deployment is deliberately not enabled.
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 console.error('正式容器部署暂未验收。请使用本机开发预览入口。');process.exitCode=2;
}
