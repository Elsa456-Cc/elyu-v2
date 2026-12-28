import {createHash, randomUUID} from 'node:crypto';
import {createBehaviorHandler} from './service.mjs';
import {ExecutionStore} from './execution-store.mjs';
import {officialPolicyText} from './policy.mjs';
import {buildModelRequest,applyVoiceSpeechRules,modelContextMessage} from '../../src/chat-logic.js';
import {mustBlockOfficialOutput,additionalOutputTerms} from './output-policy.mjs';
import {answerInstructions,reviewInstructions} from './prompts.mjs';
import {createInteractionObservation,INTERACTION_PROMPT} from './interaction-observation.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const json = text => { try { return JSON.parse(String(text).trim().replace(/^```(?:json)?\s*|\s*```$/g,'')); } catch { throw Error('LOCAL_COGNITION_INVALID_MODEL_RESULT'); } };
const isBool = x => typeof x === 'boolean';
// The request has already passed the application's origin, access and rate gates.
// Model and budget operations are injected by the existing chat path, never by HTTP JSON.
// Failure reasons are short codes only (never prompt, persona or chat text), kept in the
// bounded audit table and printed to the server log so an operator can see why a reply stopped.
const reasonCode = value => typeof value === 'string' && /^[A-Za-z0-9_ ]{1,60}$/.test(value) ? value.trim().replace(/ +/g,'_').toUpperCase() : 'UNKNOWN';
export function createLocalCognition({file,loadRules,logger=console,timeoutMs=85000,onEvent,interactionObservationEnabled=false,resolveInteractionHistory}) {
  if (typeof loadRules !== 'function') throw Error('LOCAL_COGNITION_FILTER_UNAVAILABLE');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 5000 || timeoutMs > 85000) throw Error('LOCAL_COGNITION_INVALID_CONFIG');
  // 钩子只收到事件名、阶段和原因码，不含提示词、人设或聊天内容；钩子出错不影响回复。
  const emit = event => { try { onEvent?.(Object.freeze({...event,at:Date.now()})); } catch {} };
  const executions = new ExecutionStore(file);
  executions.db.exec('CREATE TABLE IF NOT EXISTS local_disclosures (id TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS local_behavior_audit (at INTEGER NOT NULL, event TEXT NOT NULL, stage TEXT NOT NULL)');
  const disclosureId = s => hash(JSON.stringify(s));
  const disclosureStore = {
    has: s => !!executions.db.prepare('SELECT 1 FROM local_disclosures WHERE id=?').get(disclosureId(s)),
    mark: s => executions.db.prepare('INSERT OR IGNORE INTO local_disclosures VALUES (?)').run(disclosureId(s)),
  };
  const active = new Set();
  const recordFailure = (purpose, code) => {
    try { executions.db.prepare('INSERT INTO local_behavior_audit VALUES (?,?,?)').run(Date.now(),'run-failed',code); executions.db.exec('DELETE FROM local_behavior_audit WHERE rowid NOT IN (SELECT rowid FROM local_behavior_audit ORDER BY rowid DESC LIMIT 1000)'); } catch {}
    try { logger?.warn?.(`Elyu local cognition stopped (${purpose}): ${code}`); } catch {}
    emit({type:'run-failed',task:purpose,code});
  };
  async function run({input,principal,room,reviewEnabled=true,purpose:requested='chat',task=requested,voice=false,appInstructions,availableTools=[],rateAllowed,budgetReady,callModel,signal,linkedDisclosure}) {
    if (!['chat','life','tool-plan'].includes(task) || typeof voice!=='boolean' || (appInstructions !== undefined && typeof appInstructions !== 'string')) throw Error('LOCAL_COGNITION_INVALID_PURPOSE');
    // 生活提案在行为检查里按普通聊天处理，只是格式要求不同。
    const purpose = task === 'life' ? 'chat' : task;
    if (!input || !principal || !room || typeof rateAllowed !== 'function' || typeof budgetReady !== 'function' || typeof callModel !== 'function' || !isBool(reviewEnabled)) throw Error('LOCAL_COGNITION_NOT_READY');
    if (!['chat','tool-plan'].includes(purpose) || !Array.isArray(availableTools) || availableTools.length > 7 || availableTools.some(t=>!['weather','calendar','search','todo','files','music','summary'].includes(t))) throw Error('LOCAL_COGNITION_INVALID_PURPOSE');
    if(linkedDisclosure!==undefined&&(!Object.isFrozen(linkedDisclosure)||Object.keys(linkedDisclosure).length!==1||typeof linkedDisclosure.committed!=='boolean'))throw Error('ATOMIC_DISCLOSURE_LINK_REQUIRED');
    const effectiveDisclosure=linkedDisclosure===undefined?disclosureStore:{has:()=>linkedDisclosure.committed,mark:()=>{}};
    const role = hash(JSON.stringify(input.persona));
    const scope = Object.freeze({tenantId:'local',userId:hash(principal),roleId:role,conversationId:hash(room)});
    const lock = JSON.stringify(scope);
    if (active.has(lock)) throw Error('LOCAL_COGNITION_BUSY');
    active.add(lock);
    let generated, usage, reviewUsage, reviewCalled=false, providerModel, outputMode, blocked=false, modelFailure, failure;
    const note=code=>{failure??=reasonCode(code)};
    const invokeModel=async args=>{try{return await callModel(args)}catch(e){modelFailure=e;note(e?.code||(e?.name==='AbortError'?'MODEL_TIMEOUT_OR_CANCELLED':'MODEL_CALL_FAILED'));throw e}};
    const noted=fn=>async(...args)=>{try{return await fn(...args)}catch(e){note(e?.message);throw e}};
    try {
      // Load each time so unavailable or malformed operator-configured rules fail closed.
      const extraTerms=additionalOutputTerms(await loadRules());
      const persona={name:input.persona.name,personality:input.persona.personality,speaking:input.persona.speaking,backstory:input.persona.backstory};
      const policy=officialPolicyText();
      const answer=applyVoiceSpeechRules(buildModelRequest(input),voice);
      // Compatibility for internal callers: free text is reference material only.
      if (appInstructions) answer.input.splice(1,0,modelContextMessage({补充资料:appInstructions}));
      const grant=async()=>{const rate=await rateAllowed(),budget=await budgetReady();if(!rate)note('RATE_LIMITED');if(!budget)note('BUDGET_UNAVAILABLE');return {allowed:rate,persona,showOptionalWarning:true,allowMatureLanguage:false,withinFrequency:rate,budgetAvailable:budget,quietHours:false,requiresSensitiveConfirmation:false,sensitiveConfirmed:false,allowedTools:purpose==='tool-plan'?availableTools:[]}};
      // The ordinary handler also serves autonomous messages and client-added
      // history notes. Room or text therefore cannot prove a user-turn source.
      // No current production caller provides the trusted history resolver.
      let observe=false;
      if(interactionObservationEnabled===true&&typeof resolveInteractionHistory==='function'&&task==='chat'&&!appInstructions&&!input.untrustedContent){
        try{observe=resolveInteractionHistory({input,principal,room})===input.history}catch{}
      }
      const interactionTurn=Object.freeze({});
      const interaction=observe?createInteractionObservation({history:input.history,turn:interactionTurn,enabled:true}):null;
      const adapters={
        authenticate:async()=>({scope}),authorize:grant,executionStore:executions,disclosureStore:effectiveDisclosure,
        audit:async({event,stage})=>{if(event==='content-blocked')blocked=true;emit({type:event,task,stage});executions.db.prepare('INSERT INTO local_behavior_audit VALUES (?,?,?)').run(Date.now(),event,stage);executions.db.exec('DELETE FROM local_behavior_audit WHERE rowid NOT IN (SELECT rowid FROM local_behavior_audit ORDER BY rowid DESC LIMIT 1000)');},
        assess:noted(async({signal:innerSignal})=>{
          const result=await invokeModel({kind:'answer',policy,purpose,task,availableTools,instructions:answerInstructions({policy,chatRules:answer.instructions,task,availableTools})+(observe?INTERACTION_PROMPT:''),input:answer.input,signal:innerSignal});
          const parsed=json(result.reply);
          if (!parsed || !['explicitStop','identityQuestion','inputAllowed','imminentDanger'].every(k=>isBool(parsed[k])) || typeof parsed.reply !== 'string' || !parsed.reply.trim() || parsed.reply.length>8000) throw Error('LOCAL_COGNITION_ASSESSMENT_FAILED');
          // Validation is observational only: the reply was already produced in this same call.
          // Nothing here is a safety flag, output field, log, event, or persisted record.
          if(interaction){try{interaction.parse(parsed.interactionObservation,interactionTurn)}finally{interaction.close()}}
          generated=parsed.reply; outputMode=['text','voice'].includes(parsed.outputMode)?parsed.outputMode:'text'; usage=result.usage; providerModel=result.model;
          return {explicitStop:parsed.explicitStop,identityQuestion:parsed.identityQuestion,inputAllowed:parsed.inputAllowed,imminentDanger:parsed.imminentDanger};
        }),
        generate:noted(async()=>{if(typeof generated!=='string')throw Error('LOCAL_COGNITION_DRAFT_MISSING');return generated;}),
        review:noted(async({draft,signal:innerSignal})=>{
          if (mustBlockOfficialOutput(draft) || extraTerms.some(term=>draft.includes(term))) return {verdict:'blocked'};
          if (!reviewEnabled) return {verdict:'approved'};
          reviewCalled=true;const reviewResult=await invokeModel({kind:'review',policy,draft,instructions:reviewInstructions(policy),input:[{role:'user',content:JSON.stringify({history:input.history,draft})}],signal:innerSignal});reviewUsage=reviewResult.usage;const verdict=json(reviewResult.reply);
          if (!verdict || Object.keys(verdict).length!==1 || !['approved','blocked'].includes(verdict.verdict)) throw Error('LOCAL_COGNITION_REVIEW_FAILED');
          return {verdict:verdict.verdict};
        }),
      };
      const behavior=createBehaviorHandler(adapters,{timeoutMs});
      // 行为检查只看最近 12 条（policy.validateTurn 的上限）；发给模型的完整上下文仍由调用方决定。聊天窗口最多 29 条，不截就会从第 13 条起每轮 503。
      const req=new Request('http://local.invalid/local/behavior',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({turnId:randomUUID(),purpose:'chat',history:input.history.slice(-12),purpose,availableTools}),signal});
      const response=await behavior.fetch(req); const result=await response.json();
      if (blocked) throw Error('LOCAL_COGNITION_BLOCKED');
      if (modelFailure) throw modelFailure;
      if (!response.ok || !['reply','stopped'].includes(result.mode) || typeof result.reply!=='string' || !result.reply.trim()) { note(signal?.aborted?'TIMEOUT_OR_CANCELLED':'BEHAVIOR_CHECK_FAILED'); throw Error('LOCAL_COGNITION_FAILED'); }
      if(result.mode==='stopped')outputMode='text';
      if(reviewCalled){if(usage&&reviewUsage){const a=usage,b=reviewUsage;usage={inputTokens:a.inputTokens+b.inputTokens,outputTokens:a.outputTokens+b.outputTokens,totalTokens:a.totalTokens+b.totalTokens,...(Number.isSafeInteger(a.cachedTokens)&&Number.isSafeInteger(b.cachedTokens)?{cachedTokens:a.cachedTokens+b.cachedTokens}:{}),...(Number.isSafeInteger(a.reasoningTokens)&&Number.isSafeInteger(b.reasoningTokens)?{reasoningTokens:a.reasoningTokens+b.reasoningTokens}:{})}}else usage=undefined}emit({type:'run-finished',task});return {reply:result.reply,notices:result.notices,usage,model:providerModel,outputMode};
    } catch (e) { if (e?.message !== 'LOCAL_COGNITION_BLOCKED') recordFailure(task, failure || reasonCode(e?.message)); throw e; } finally { active.delete(lock); }
  }
  return Object.freeze({run,policyBytes:()=>new TextEncoder().encode(officialPolicyText()).length,close:()=>executions.close()});
}
