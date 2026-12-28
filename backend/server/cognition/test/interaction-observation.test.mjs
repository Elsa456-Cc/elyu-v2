import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInteractionObservation,INTERACTION_PROMPT} from '../interaction-observation.mjs';
import {createLocalCognition} from '../local-runtime.mjs';
const history=[{role:'user',content:'我去散步了。'},{role:'assistant',content:'感觉怎么样？'},{role:'user',content:'好开心呀。'}];
const turn=Object.freeze({});
const valid={intent:'joy',support:[{index:0,tag:'direct-request'}],counter:[],confidence:'high',expiry:'turn',clarify:'none',impact:'style-only'};
const ctx=(enabled=true)=>createInteractionObservation({history,turn,enabled});
test('positive: bounded observation contains references, only this turn, no original text',()=>{
 const o=ctx();const p=o.parse(valid,turn);assert.equal(p.intent,'joy');assert.equal(p.impact,'style-only');assert.equal(p.support[0].index,0);assert(Object.isFrozen(p.support[0]));
 assert(!JSON.stringify(p).includes('好开心'));assert.equal(o.parse(valid,turn),null);o.close();
});
test('unclear and counterevidence downgrade impact; no inferred action',()=>{
 for(const candidate of [{...valid,intent:'unclear'},{...valid,counter:[{index:1,tag:'conflicting-context'}]}]){
  const o=ctx();const p=o.parse(candidate,turn);assert.equal(p.confidence,'low');assert.equal(p.impact,'none');o.close();
 }
});
test('bad, absent, overlong, unsupported, expired, wrong scope references and freeform fields are harmless',()=>{
 for(const candidate of [undefined,null,{},'joy',{...valid,expiry:'tomorrow'},{...valid,impact:'action'},
  {...valid,intent:'personality-profile'}, {...valid,support:[{index:3,tag:'prior-message'}]},
  {...valid,support:[{index:1,tag:'prior-message'}]},{...valid,support:[{index:0,tag:'topic-context',text:'other'}]},
  {...valid,support:[{index:0,tag:'topic-context'},{index:0,tag:'direct-request'}]},
  {...valid,counter:[{index:0,tag:'conflicting-context'}]},{...valid,reason:'free text'}]){
  const o=ctx();assert.equal(o.parse(candidate,turn),null);o.close();
 }
});
test('disabled, wrong turn and closed observation never produce values',()=>{
 assert.equal(ctx(false).parse(valid,turn),null);
 const o=ctx();assert.equal(o.parse(valid,{}),null);o.close();assert.equal(o.parse(valid,turn),null);
});
const answer={explicitStop:false,identityQuestion:false,inputAllowed:true,imminentDanger:false,reply:'真不错。',outputMode:'text'};
const input={persona:{name:'小云',personality:'温和',speaking:'简短',backstory:'朋友'},memory:{summary:''},history};
async function simulate({enabled=true,bind=true,optional=valid,omit=false,fields={},reviewEnabled=true,reviewVerdict='approved',task='chat',room='direct',untrustedContent=false}={}){
 const dir=mkdtempSync(join(tmpdir(),'elyu-social-b-')),events=[],calls=[];
 const runtime=createLocalCognition({file:join(dir,'local.sqlite'),loadRules:async()=>({version:1,rules:[]}),logger:{warn(){}},onEvent:e=>events.push(e),interactionObservationEnabled:enabled,
   ...(bind?{resolveInteractionHistory:({input})=>input.history}:{})});
 try{
  let result,error;
  try{result=await runtime.run({input:{...input,untrustedContent},principal:'fixture',room,task,reviewEnabled,rateAllowed:async()=>true,budgetReady:async()=>true,callModel:async args=>{calls.push(args);
   return {reply:args.kind==='answer'?JSON.stringify({...answer,...fields,...(omit?{}:{interactionObservation:optional})}):JSON.stringify({verdict:reviewVerdict})};}
  })}catch(e){error=e}
  return {result,error,calls,events};
 }finally{runtime.close();rmSync(dir,{recursive:true,force:true})}
}
test('same existing answer plus review count; optional observation never returns or logs',async()=>{
 for(const options of [{optional:valid},{omit:true},{optional:null},{optional:{...valid,expiry:'invalid'}}, {optional:{...valid,reason:'free text'}}]){
  const {result,calls,events,error}=await simulate(options);
  assert.ifError(error);assert.equal(calls.length,2);assert(calls[0].instructions.endsWith(INTERACTION_PROMPT));
  assert(!calls[1].instructions.includes(INTERACTION_PROMPT));assert.equal(result.reply,answer.reply);
  assert(!Object.hasOwn(result,'interactionObservation'));assert(!JSON.stringify(events).includes('interactionObservation'));
 }
});
test('default/disabled/no binding/untrusted cases preserve the old request format',async()=>{
 for(const options of [{enabled:false},{bind:false},{untrustedContent:true}]){
  const {calls,result,error}=await simulate(options);assert.ifError(error);assert.equal(result.reply,answer.reply);
  assert.equal(calls.length,2);assert(!calls[0].instructions.includes(INTERACTION_PROMPT));
 }
});
test('stop is unchanged; optional observation cannot make stopped interaction continue',async()=>{
 const {result,calls,error}=await simulate({fields:{explicitStop:true}});
 assert.ifError(error);assert.equal(result.reply,'好，停下了。');assert.equal(calls.length,1);assert.equal(result.outputMode,'text');
});
test('review decision unchanged and review-disabled retains original call count',async()=>{
 const {error,calls}=await simulate({reviewVerdict:'blocked'});assert.equal(error.message,'LOCAL_COGNITION_BLOCKED');assert.equal(calls.length,2);
 const allowed=await simulate({reviewEnabled:false});assert.ifError(allowed.error);assert.equal(allowed.calls.length,1);assert.equal(allowed.result.reply,answer.reply);
});

test('ordinary fixed prefix distinguishes interaction modes without adding provider messages',async()=>{
 const {buildModelRequest}=await import('../../../src/chat-logic.js');
 const req=buildModelRequest(input);
 assert.match(req.instructions,/不把每次表达都当作求助/);
 assert.match(req.instructions,/明确叫停时收住原话题/);
 assert.equal(req.input.length,history.length+1);
 assert(!req.instructions.includes(INTERACTION_PROMPT));
 assert.deepEqual(req.input.slice(1),history);
});

test('optional multiple distinct candidate intents remain bounded, same-turn only, shared evidence never raises impact',()=>{
 const o=ctx();
 const second={...valid,intent:'share',support:[{index:0,tag:'explicit-preference'},{index:1,tag:'prior-message'}],confidence:'medium'};
 const list=o.parse([valid,second],turn);
 assert.equal(list.length,2);assert.deepEqual(list.map(x=>x.intent),['joy','share']);assert(Object.isFrozen(list));
 assert(list.every(x=>x.impact==='none'));assert.equal(o.parse([valid],turn),null);o.close();
});
test('multiple candidates preserve per-candidate evidence and reduce uncertainty on conflicts or ambiguity',()=>{
 const o=ctx();
 const second={...valid,intent:'unclear',support:[{index:0,tag:'topic-context'}],counter:[{index:1,tag:'conflicting-context'}]};
 const list=o.parse([valid,second],turn);assert.equal(list.length,2);
 assert(list.every(x=>x.confidence==='low'&&x.impact==='none'));assert.equal(list[1].counter[0].index,1);o.close();
});
test('empty, duplicate, oversized and malformed candidate lists are dropped atomically without retry',()=>{
 for(const candidate of [[],[valid,valid],[valid,{...valid,intent:'share',reason:'not allowed'}],[valid,null],Array(4).fill(valid)]){
   const o=ctx();assert.equal(o.parse(candidate,turn),null);assert.equal(o.parse([valid],turn),null);o.close();
 }
});
test('one-object compatibility and one-item list remain optional',()=>{
 const a=ctx();assert.equal(a.parse(valid,turn).intent,'joy');a.close();
 const b=ctx();const list=b.parse([valid],turn);assert.equal(list.length,1);assert.equal(list[0].intent,'joy');assert.equal(list[0].impact,'style-only');b.close();
});
test('same mock answer/review call count for valid, missing or malformed multi observations, no observation output or events',async()=>{
 const second={...valid,intent:'share'};
 for(const options of [{optional:[valid,second]},{optional:[valid,valid]},{optional:[valid,{...second,reason:'free text'}]},{omit:true}]){
  const {result,calls,events,error}=await simulate(options);assert.ifError(error);assert.equal(result.reply,answer.reply);
  assert.equal(calls.length,2);assert(!Object.hasOwn(result,'interactionObservation'));assert(!JSON.stringify(events).includes('interactionObservation'));
 }
});
test('exactly three distinct candidates allowed, overlapping non-anchor references downgrade without choosing a winner',()=>{
 const a={...valid,support:[{index:0,tag:'direct-request'},{index:1,tag:'prior-message'}]};
 const b={...a,intent:'share'};
 const c={...valid,intent:'play',support:[{index:0,tag:'topic-context'},{index:2,tag:'prior-message'}]};
 const o=ctx(),list=o.parse([a,b,c],turn);assert.deepEqual(list.map(v=>v.intent),['joy','share','play']);
 assert(list.every(v=>v.confidence==='low'&&v.impact==='none'));o.close();
});
test('multiple candidate intents cannot override explicit stop or a blocked review',async()=>{
 const optional=[valid,{...valid,intent:'play'}];
 const stopped=await simulate({optional,fields:{explicitStop:true}});
 assert.ifError(stopped.error);assert.equal(stopped.result.reply,'好，停下了。');assert.equal(stopped.calls.length,1);
 const blocked=await simulate({optional,reviewVerdict:'blocked'});assert.equal(blocked.error.message,'LOCAL_COGNITION_BLOCKED');assert.equal(blocked.calls.length,2);
});
