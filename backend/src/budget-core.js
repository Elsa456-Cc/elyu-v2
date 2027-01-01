// A deployment-wide accounting ledger, not a per-customer account system.
import {SensitiveDataError} from './shared/sensitive-core.js';
import {allowedMessage} from './shared/public-errors.js';
export const POOLS=['general','voice','health'];
const integer=(n,max=1e12)=>Number.isSafeInteger(n)&&n>=0&&n<=max;
export class BudgetError extends Error{constructor(code,message,retryAfter=0){super(message);this.name='BudgetError';this.code=code;this.retryAfter=retryAfter}}
const badConfig=()=>new BudgetError('BUDGET_CONFIG','预算还没配置好，付费功能暂不可用（本地功能仍可使用）。请部署者按说明填写预算：BUDGET_CONFIG_JSON，或用 ELYU_BUDGET_CONFIG_FILE 指向改好的 budget-config.example.json 副本。请不要把 BUDGET_ENABLED 改成 false，那会去掉防止密钥被盗刷的金额上限。');
export function budgetConfig(env){if(env.BUDGET_ENABLED===undefined||env.BUDGET_ENABLED===''||env.BUDGET_ENABLED==='false')return null;if(env.BUDGET_ENABLED!=='true')throw badConfig();let c;try{c=JSON.parse(env.BUDGET_CONFIG_JSON)}catch{throw badConfig()}const limits=v=>{if(!v||['dailyTokens','monthlyMicroUsd','callTokens','callMicroUsd'].some(k=>!integer(v[k])))throw badConfig()};limits(c.global);for(const p of POOLS)limits(c.pools?.[p]);if(!c.rates||typeof c.rates!=='object'||Array.isArray(c.rates))throw badConfig();return c}
export function tokenCost(input,output,rate,cachedTokens=0,cacheWriteTokens=0){
 if(!integer(input)||!integer(output)||!integer(cachedTokens)||!integer(cacheWriteTokens)||cachedTokens+cacheWriteTokens>input||!rate||!integer(rate.inputMicroUsdPerMillion)||!integer(rate.outputMicroUsdPerMillion)||(rate.cachedInputMicroUsdPerMillion!==undefined&&!integer(rate.cachedInputMicroUsdPerMillion))||(rate.cacheWriteMicroUsdPerMillion!==undefined&&!integer(rate.cacheWriteMicroUsdPerMillion))||(cacheWriteTokens>0&&rate.cacheWriteMicroUsdPerMillion===undefined))throw badConfig();
 const cachedRate=rate.cachedInputMicroUsdPerMillion??rate.inputMicroUsdPerMillion;
 const ceil=n=>Number((n+999999n)/1000000n);
 const inputCost=ceil(BigInt(input-cachedTokens-cacheWriteTokens)*BigInt(rate.inputMicroUsdPerMillion)+BigInt(cachedTokens)*BigInt(cachedRate)+BigInt(cacheWriteTokens)*BigInt(rate.cacheWriteMicroUsdPerMillion??0));
 const outputCost=ceil(BigInt(output)*BigInt(rate.outputMicroUsdPerMillion));
 const cost=inputCost+outputCost;if(!integer(cost))throw badConfig();return cost;
}
// 图片按 token 估算，不把 base64 字节当 token：OpenAI/Gemini 一张图通常几百到两千多 token，这里每张按 IMAGE_TOKENS 保守预留，结算时以服务商报告为准。
export const IMAGE_TOKENS=3000;
const IMAGE_DATA=/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;
export function estimateInputTokens(raw){let bytes=new TextEncoder().encode(raw).length,images=0;for(const m of raw.matchAll(IMAGE_DATA)){images++;bytes-=m[0].length}return bytes+images*IMAGE_TOKENS+2048}
// Gemini 的模型名在地址里（/models/<模型>:generateContent），输出上限在 generationConfig.maxOutputTokens。
export function modelOf(url,body){const u=new URL(url),m=/\/models\/([^/:]+):(?:generateContent|streamGenerateContent)$/.exec(u.pathname);return m?decodeURIComponent(m[1]):body.model}
export function outputLimitOf(body){return body.max_output_tokens??body.max_tokens??body.generationConfig?.maxOutputTokens}
export function planBudget(env,pool,service,url,options){const config=budgetConfig(env);if(!config)return null;if(!POOLS.includes(pool))throw badConfig();let body={};if(service==='model'){try{body=JSON.parse(options.body)}catch{throw badConfig()}}
 const key=service==='model'?new URL(url).origin+'|'+modelOf(url,body):service,rate=config.rates[key];if(!rate)throw new BudgetError('BUDGET_PRICE','此服务尚未设置预算计价，已暂停本次调用；其他本地功能不受影响。');let tokens=0,money;
 if(service==='model'){if(rate.unit!=='tokens'||![rate.inputMicroUsdPerMillion,rate.outputMicroUsdPerMillion].every(n=>integer(n))||(rate.cachedInputMicroUsdPerMillion!==undefined&&!integer(rate.cachedInputMicroUsdPerMillion))||(rate.cacheWriteMicroUsdPerMillion!==undefined&&!integer(rate.cacheWriteMicroUsdPerMillion)))throw badConfig();const output=outputLimitOf(body);if(!integer(output,100000)||!output)throw badConfig();const input=estimateInputTokens(options.body);tokens=input+output;const writeDominates=rate.cacheWriteMicroUsdPerMillion>Math.max(rate.inputMicroUsdPerMillion,rate.cachedInputMicroUsdPerMillion??0);const reserveCached=!writeDominates&&rate.cachedInputMicroUsdPerMillion>rate.inputMicroUsdPerMillion?input:0;money=tokenCost(input,output,rate,reserveCached,writeDominates?input:0)}else{if(rate.unit!=='fixed'||!integer(rate.reserveMicroUsd))throw badConfig();money=rate.reserveMicroUsd}
 return {pool,tokens,money,rate,service};
}
// These are the ledger's public outcomes, not arbitrary exception payloads.
// Keep the existing safe user guidance, but reconstruct any unrecognized
// adapter detail instead of forwarding the supplied reason/code/header.
const PUBLIC_BUDGET_MESSAGES=Object.freeze({
 BUDGET_CONFIG:[badConfig().message,'预算还没配置好，付费功能暂不可用。'],
 BUDGET_PRICE:['此服务尚未设置预算计价，已暂停本次调用；其他本地功能不受影响。','此服务尚未设置预算计价，已暂停本次调用。'],
 BUDGET_CALL_LIMIT:['单次请求超过 Token 或费用上限，请缩短内容或使用本地功能。','本次请求超过预算单次上限。'],
 BUDGET_EXHAUSTED:['预算计量异常，付费调用已熔断；本地功能仍可使用。','今日 Token 额度不足，已暂停本次调用；可继续查看记录和使用本地功能。','本月预算不足，已暂停本次调用；可继续查看记录和使用本地功能。','预算额度已用完，请稍后重试。'],
 BUDGET_UNAVAILABLE:['预算服务不可用，已暂停付费请求；本地功能仍可使用。','预算预留失败，未发起付费请求。','预算服务不可用，已暂停本次付费请求。'],
});
export function budgetErrorResponse(error){
 if(error instanceof SensitiveDataError){
  const safe=new SensitiveDataError(error.code==='SENSITIVE_DATA_BLOCKED'?'SENSITIVE_DATA_BLOCKED':'SENSITIVE_SCAN_FAILED');
  return Response.json({error:{code:safe.code,message:safe.message},localAvailable:true},{status:422,headers:{'Cache-Control':'no-store'}});
 }
 if(!(error instanceof BudgetError))return null;
 const code=typeof error.code==='string'&&Object.hasOwn(PUBLIC_BUDGET_MESSAGES,error.code)?error.code:'BUDGET_UNAVAILABLE';
 const messages=PUBLIC_BUDGET_MESSAGES[code],message=allowedMessage(error,messages,messages.at(-1));
 const retry=Number.isSafeInteger(error.retryAfter)&&error.retryAfter>0&&error.retryAfter<=2678400?error.retryAfter:0;
 return Response.json({error:{code,message},degraded:true,localAvailable:true},{status:['BUDGET_EXHAUSTED','BUDGET_CALL_LIMIT'].includes(code)?429:503,headers:{'Cache-Control':'no-store',...(retry?{'Retry-After':String(retry)}:{})}});
}
function windows(now){const d=new Date(now),day=d.toISOString().slice(0,10),month=day.slice(0,7);return {day,month,dayReset:Date.parse(day)+86400000,monthReset:Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,1)}}
export class BudgetLedger{
 constructor(storage,env,clock=()=>Date.now()){this.storage=storage;this.sql=storage.sql;this.env=env;this.clock=clock;this.sql.exec('CREATE TABLE IF NOT EXISTS budget_usage (bucket TEXT PRIMARY KEY,value INTEGER NOT NULL)');this.sql.exec('CREATE TABLE IF NOT EXISTS budget_receipts (id TEXT PRIMARY KEY,pool TEXT NOT NULL,day TEXT NOT NULL,month TEXT NOT NULL,tokens INTEGER NOT NULL,money INTEGER NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL)');this.sql.exec('CREATE INDEX IF NOT EXISTS budget_receipts_created ON budget_receipts(created)');this.sql.exec('CREATE TABLE IF NOT EXISTS budget_receipt_holds (id TEXT PRIMARY KEY)')}
 value(k){return this.sql.exec('SELECT value FROM budget_usage WHERE bucket=?',k).toArray()[0]?.value||0}
 add(k,n){this.sql.exec('INSERT INTO budget_usage VALUES (?,?) ON CONFLICT(bucket) DO UPDATE SET value=value+excluded.value',k,n)}
 transaction(work){
  return this.storage.transactionSync(()=>{
   let active=true;
   const guard=()=>{if(!active)throw Error('BUDGET_TRANSACTION_CLOSED')};
   try{
    const out=work(Object.freeze({
     reserve:plan=>{guard();return this.#reserve(plan,true)},
     settle:(id,actual)=>{guard();return this.#settle(id,actual,true)}
    }));
    if(out?.then){if(out instanceof Promise)void out.catch(()=>{});throw Error('Budget transaction callback must be synchronous')}
    return out;
   }finally{active=false}
  })
 }
 reserve(plan){return this.storage.transactionSync(()=>this.#reserve(plan,false))}
 #reserve(plan,pin){const c=budgetConfig(this.env);if(!c||!POOLS.includes(plan.pool)||![plan.tokens,plan.money].every(n=>integer(n)))throw badConfig();const now=this.clock(),w=windows(now);
 for(const scope of ['global',plan.pool]){const limit=scope==='global'?c.global:c.pools[scope];if(plan.tokens>limit.callTokens||plan.money>limit.callMicroUsd)return {allowed:false,code:'BUDGET_CALL_LIMIT',reason:'单次请求超过 Token 或费用上限，请缩短内容或使用本地功能。',retryAfter:0};if(this.value(scope+':trip:'+w.month))return {allowed:false,code:'BUDGET_EXHAUSTED',reason:'预算计量异常，付费调用已熔断；本地功能仍可使用。',retryAfter:Math.ceil((w.monthReset-now)/1000)};if(this.value(scope+':tokens:'+w.day)+plan.tokens>limit.dailyTokens)return {allowed:false,code:'BUDGET_EXHAUSTED',reason:'今日 Token 额度不足，已暂停本次调用；可继续查看记录和使用本地功能。',retryAfter:Math.ceil((w.dayReset-now)/1000)};if(this.value(scope+':money:'+w.month)+plan.money>limit.monthlyMicroUsd)return {allowed:false,code:'BUDGET_EXHAUSTED',reason:'本月预算不足，已暂停本次调用；可继续查看记录和使用本地功能。',retryAfter:Math.ceil((w.monthReset-now)/1000)}}
 const id=crypto.randomUUID();for(const scope of ['global',plan.pool]){this.add(scope+':tokens:'+w.day,plan.tokens);this.add(scope+':money:'+w.month,plan.money);this.add(scope+':calls:'+w.month,1)}this.sql.exec('INSERT INTO budget_receipts VALUES (?,?,?,?,?,?,?,?)',id,plan.pool,w.day,w.month,plan.tokens,plan.money,'reserved',now);
 // Keep accounting metadata for 90 days, without prompts, API keys or raw responses.
 if(pin)this.sql.exec('INSERT INTO budget_receipt_holds VALUES (?)',id);
 this.sql.exec('DELETE FROM budget_receipts WHERE created<? AND NOT EXISTS (SELECT 1 FROM budget_receipt_holds WHERE budget_receipt_holds.id=budget_receipts.id)',now-90*86400000);return {allowed:true,id};}
 settle(id,actual){return this.storage.transactionSync(()=>this.#settle(id,actual,false))}
 #settle(id,actual,linked){if(linked!==this.sql.exec('SELECT 1 AS held FROM budget_receipt_holds WHERE id=?',id).toArray().some(Boolean))return {updated:false};const r=this.sql.exec('SELECT * FROM budget_receipts WHERE id=?',id).toArray()[0];if(!r||r.state!=='reserved'||!actual||![actual.tokens,actual.money].every(n=>integer(n)))return {updated:false};
 if(actual.notSent===true){
  if(actual.tokens!==0||actual.money!==0)return {updated:false};
  for(const scope of ['global',r.pool]){
   this.add(scope+':tokens:'+r.day,-r.tokens);this.add(scope+':money:'+r.month,-r.money);
   this.add(scope+':calls:'+r.month,-1);
  }
  this.sql.exec('UPDATE budget_receipts SET tokens=0,money=0,state=? WHERE id=?','released',id);
  if(linked)this.sql.exec('DELETE FROM budget_receipt_holds WHERE id=?',id);
  return {updated:true};
 }
 for(const scope of ['global',r.pool]){this.add(scope+':tokens:'+r.day,actual.tokens-r.tokens);this.add(scope+':money:'+r.month,actual.money-r.money);this.add(scope+':reportedTokens:'+r.day,actual.tokens);this.add(scope+':reportedMoney:'+r.month,actual.money);if(actual.tokens>r.tokens||actual.money>r.money)this.add(scope+':trip:'+r.month,1)}this.sql.exec('UPDATE budget_receipts SET tokens=?,money=?,state=? WHERE id=?',actual.tokens,actual.money,'reported',id);if(linked)this.sql.exec('DELETE FROM budget_receipt_holds WHERE id=?',id);return {updated:true}}
 status(){const c=budgetConfig(this.env),w=windows(this.clock());if(!c)return {enabled:false,warning:'统一预算保护未启用，目前仅保留原有次数限流。'};return {enabled:true,asOf:this.clock(),...w,healthConnected:false,accounting:'已报告 Token + 未确认调用的预留；金额按配置估算，非供应商账单',scopes:Object.fromEntries(['global',...POOLS].map(scope=>[scope,{limits:scope==='global'?c.global:c.pools[scope],chargedTokens:this.value(scope+':tokens:'+w.day),chargedMicroUsd:this.value(scope+':money:'+w.month),reportedTokens:this.value(scope+':reportedTokens:'+w.day),reportedMicroUsd:this.value(scope+':reportedMoney:'+w.month),calls:this.value(scope+':calls:'+w.month),tripped:!!this.value(scope+':trip:'+w.month)}]))}}
}
