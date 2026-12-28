import {normalizeModelUsage,usageFormatOf} from './model-usage.js';
import {BudgetError,planBudget,tokenCost} from './budget-core.js';
import {assertNoHighRisk} from './shared/sensitive-core.js';
// In-process only. A final HTTP status cannot prove a multi-stage request
// never used its provider. The scheduled caller observes actual dispatches.
export const OBSERVE_PROVIDER_DISPATCH=Symbol('observe-provider-dispatch');
export const PROVEN_NO_PROVIDER_DISPATCH=Symbol('proven-no-provider-dispatch');
// Every billable request reserves first. Unknown failures retain their reservation.
export async function budgetFetch(env,pool,service,url,{usageFormat,...options}={},fetchFn=fetch){
 if(options.signal?.aborted)throw options.signal.reason||new DOMException('Cancelled','AbortError');
 if(typeof options.body==='string'){let payload;try{payload=JSON.parse(options.body)}catch{payload=options.body}assertNoHighRisk(payload)}
 const query=new URL(url).searchParams;for(const key of ['q','query','text','input','url'])if(query.has(key))assertNoHighRisk(query.get(key));
 const send=options=>{env[OBSERVE_PROVIDER_DISPATCH]?.();return fetchFn(url,options);};
 const plan=planBudget(env,pool,service,url,options);if(!plan)return send(options);
 const ledger=env.CHAT_LIMITER?.getByName('chat-global');if(!ledger?.reserveBudget)throw new BudgetError('BUDGET_UNAVAILABLE','预算服务不可用，已暂停付费请求；本地功能仍可使用。');
 let reservation;try{reservation=await ledger.reserveBudget({pool:plan.pool,tokens:plan.tokens,money:plan.money})}catch{throw new BudgetError('BUDGET_UNAVAILABLE','预算预留失败，未发起付费请求。')}
 if(!reservation.allowed)throw new BudgetError(reservation.code,reservation.reason,reservation.retryAfter);
 // 只有确认请求未发出（连不上、解析失败）才退预留。HTTP 状态不能证明中转未请求上游；
 // 超时、断开或不明费用保留独立预算预留，不计为服务商实报，也不自动重试。
 const release=async()=>{try{await ledger.settleBudget(reservation.id,{tokens:0,money:0,notSent:true})}catch{/* 记账不可用时保留保守预留 */}};
 // Reservation may have waited behind other work. Check the live grant immediately before dispatch.
 try{
  if(options.signal?.aborted)throw options.signal.reason||new DOMException('Cancelled','AbortError');
  if(env.TOOL_REQUEST_GUARD)await env.TOOL_REQUEST_GUARD();
  if(options.signal?.aborted)throw options.signal.reason||new DOMException('Cancelled','AbortError');
  // The internal observer executes before the transport; if it rejects,
  // this reservation is provably not sent, just like a guard cancellation.
  env[OBSERVE_PROVIDER_DISPATCH]?.();
  if(options.signal?.aborted)throw options.signal.reason||new DOMException('Cancelled','AbortError');
 }catch(error){await release();throw error}
 let response;try{response=await fetchFn(url,{...options,redirect:'error'})}catch(error){if(NOT_SENT.has(error?.cause?.code)||NOT_SENT.has(error?.code))await release();throw error}
 if(!response.ok||service!=='model')return response;
 return new Proxy(response,{get(target,key){if(key==='json')return async()=>{const result=await target.json();const u=normalizeModelUsage(result,usageFormat||usageFormatOf(url));if(u){try{await ledger.settleBudget(reservation.id,{tokens:u.totalTokens,money:tokenCost(u.inputTokens,u.outputTokens,plan.rate,u.cachedTokens??0,u.cacheWriteTokens??0)})}catch{/* Keep reservation when pricing or accounting is unconfirmed. */}}return result};const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value}});
}
const NOT_SENT=new Set(['ECONNREFUSED','ENOTFOUND','EAI_AGAIN']);
export function usageOf(result,format){const u=normalizeModelUsage(result,format);return u?{input:u.inputTokens,output:u.outputTokens,cached:u.cachedTokens??0,...(u.cacheWriteTokens!==undefined?{cacheWrite:u.cacheWriteTokens}:{})}:null;}
