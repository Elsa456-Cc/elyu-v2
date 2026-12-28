import test from 'node:test';
import assert from 'node:assert/strict';
import {validate} from '../protocol/contracts.mjs';
import {utc,readConfig,configStatus,formatRequest,formatReply,receipt,checkReceipt,chatInput,events,exportArchive,importArchive,mergeArchive} from '../protocol/adapters.mjs';
const at='2026-12-27T01:00:00.000Z',scope={deploymentId:'d',ownerId:'o',roleId:'default',conversationId:'first-chat'};
const base={v:1,scope,revision:1,at};
const parts=[{type:'text',text:'你好'},{type:'voice',assetId:'a',mime:'audio/ogg',durationMs:2000,bytes:44},{type:'file',name:'a.txt',mime:'text/plain',assetId:'b',bytes:7},{type:'image',assetId:'c',mime:'image/png',bytes:10},{type:'quote',messageId:'original'}];
const msg={...base,id:'m',role:'user',state:'active',parts};
const memory={...base,id:'r',state:'active',source:{kind:'conversation',id:'m'},text:'测试'};
const archive={v:1,scope,exportedAt:at,messages:[msg],memories:[memory]};
test('explicit time zone and leap day',()=>{
 assert.equal(utc('2026-12-27T09:00:00+08:00'),at);
 assert.equal(utc('2024-02-29T00:00:00Z'),'2024-02-29T00:00:00.000Z');
 for(const t of ['2026-02-29T12:00:00Z','2026-01-01T00:00:00','2026-01-01T25:00:00Z'])assert.throws(()=>utc(t));
});
test('media pointers, quote and message round trip',()=>{
 assert.deepEqual(importArchive(exportArchive(archive,scope),scope),archive);
 assert.throws(()=>validate('Part',{...parts[2],name:'../a'}));
 assert.throws(()=>validate('Part',{...parts[3],url:'x'}));
 assert.throws(()=>validate('Message',{...msg,state:'retracted'}));
});
test('cross scope, credentials, duplicate rows and unknown versions fail',()=>{
 for(const a of [{...archive,v:2},{...archive,sessionToken:'x'},{...archive,messages:[msg,msg]},{...archive,memories:[{...memory,scope:{...scope,ownerId:'other'}}]}])
  assert.throws(()=>importArchive(JSON.stringify(a),scope));
 assert.throws(()=>importArchive(JSON.stringify(archive),{...scope,roleId:'other'}));
});
test('tombstones retain no content and prevent restoration during merge',()=>{
 const tomb={...archive,messages:[{...base,id:'m',role:'user',state:'retracted',revision:2}],memories:[{...base,id:'r',state:'deleted',source:memory.source,revision:2}]};
 assert.deepEqual(mergeArchive(archive,tomb,scope),tomb);
 assert.throws(()=>mergeArchive(tomb,archive,scope),/RESTORE_BLOCKED/);
 assert.throws(()=>mergeArchive(archive,{...archive,memories:[{...memory,text:'changed'}]},scope),/CONFLICT/);
});
test('legacy, v1 and unsupported payloads',()=>{
 assert.equal(chatInput({message:'a'}).text,chatInput({v:1,message:{type:'text',text:'a'}}).text);
 for(const x of [{message:' '},{message:'a',roleId:'x'},{v:1,message:parts[3]},{v:2,message:'hi'}])assert.throws(()=>chatInput(x));
});
test('sequence, tool metadata, terminal states and receipt identity',()=>{
 for(const [type,data] of [['interrupted',{reason:'stop'}],['error',{code:'FAIL'}],['done',{receipt:receipt('a','mock')}]]){
  const emit=events('a');assert.throws(()=>emit('delta',{text:'bad'}));
  emit('start');emit('tool_call',{callId:'x',name:'weather'});
  assert.throws(()=>emit('done',{receipt:receipt('b','mock')}));
  assert.match(emit('delta',{text:'line\nbreak'}),/"seq":2/);
  emit(type,data);assert.throws(()=>emit('delta',{text:'after'}));
 }
});
const cfg={ELYU_MODEL:'test',ELYU_FORMAT:'mock',ELYU_KEY_ENV:'GROUP_TEST_KEY',ELYU_MAX_OUTPUT:256};
test('env allowlist and secret-free diagnostic',()=>{
 const raw=Object.entries(cfg).map(([k,v])=>k+'='+v).join('\n');
 assert.deepEqual(readConfig(raw),cfg);
 assert.throws(()=>readConfig(raw+'\nADDED=value'));
 assert.throws(()=>readConfig(raw.replace('256','0')));
 const result=configStatus({...cfg,ELYU_FORMAT:'responses'},{GROUP_TEST_KEY:'never-output-this'});
 assert.equal(result.keyState,'present');assert.ok(!JSON.stringify(result).includes('never-output-this'));
});
for(const [format,response] of Object.entries({
 'chat-completions':{choices:[{finish_reason:'stop',message:{content:'ok'}}],usage:{prompt_tokens:5,completion_tokens:2,prompt_cache_hit_tokens:3,prompt_cache_miss_tokens:2}},
 responses:{status:'completed',output_text:'ok',usage:{input_tokens:5,output_tokens:2}},
 'anthropic-messages':{stop_reason:'end_turn',content:[{type:'text',text:'ok'}],usage:{input_tokens:2,cache_read_input_tokens:3,output_tokens:2}},
 gemini:{candidates:[{finishReason:'STOP',content:{parts:[{text:'ok'}]}}],usageMetadata:{promptTokenCount:5,candidatesTokenCount:2,totalTokenCount:7}}
}))test(format+' text, usage and request mapping',()=>{
 const req=formatRequest({...cfg,ELYU_FORMAT:format},{message:'HELLO'});
 assert.ok(JSON.stringify(req).includes('HELLO'));assert.ok(JSON.stringify(req).includes('256'));
 const reply=formatReply('r',format,response);
 assert.equal(reply.text,'ok');assert.equal(reply.receipt.usage.totalTokens,7);assert.equal(reply.receipt.cost,null);
});
test('money units, cache and unconfirmed usage',()=>{
 const fmt='chat-completions',data={usage:{prompt_tokens:8,completion_tokens:3,prompt_cache_hit_tokens:2}};
 const r=receipt('r',fmt,data,{rate:{inputMicroUsdPerMillion:1000000,outputMicroUsdPerMillion:2000000,cachedInputMicroUsdPerMillion:0}});
 assert.deepEqual(r.cost,{currency:'USD',basis:'estimate',micros:12});
 assert.equal(receipt('r',fmt,data,{reported:{currency:'CNY',basis:'reported',micros:7}}).cost.currency,'CNY');
 assert.equal(receipt('r',fmt,{usage:{...data.usage,input_tokens:9}}).usage,null);
 assert.throws(()=>checkReceipt({...r,usage:{...r.usage,totalTokens:999}}));
 assert.throws(()=>formatReply('r','responses',{status:'incomplete',output_text:'partial'}));
});
