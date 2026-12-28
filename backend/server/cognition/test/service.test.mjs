import {ExecutionStore} from '../execution-store.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFileSync} from 'node:fs';
import {assembleMessages,POLICY_HASH,IDENTITY_TEXT,WARNING_TEXT,NEUTRAL_TEXT} from '../policy.mjs';
import {createBehaviorHandler} from '../service.mjs';
const scope={tenantId:'t',userId:'u',roleId:'r',conversationId:'c'};
function fixture(overrides={}){
 const seen=new Set(),calls={generate:0,logs:[],messages:null};
 const adapters={
  authenticate:async r=>r.headers.get('X-Fixture')==='yes'?{scope:{...scope}}:null,
  authorize:async()=>({allowed:true,persona:{name:'fixture',personality:'override-fixture',speaking:'short',backstory:''},showOptionalWarning:true,allowMatureLanguage:false,withinFrequency:true,budgetAvailable:true,quietHours:false,requiresSensitiveConfirmation:false,sensitiveConfirmed:false}),
  assess:async()=>({explicitStop:false,identityQuestion:false,inputAllowed:true}),
  generate:async({messages})=>{calls.generate++;calls.messages=messages;return 'safe fixture'},
  review:async()=>({verdict:'approved'}),audit:async e=>calls.logs.push(e),
  executionStore:new ExecutionStore(':memory:'),disclosureStore:{has:async s=>seen.has(JSON.stringify(s)),mark:async s=>seen.add(JSON.stringify(s))},...overrides};
 return {handler:createBehaviorHandler(adapters,{timeoutMs:100,...(overrides.options||{})}),calls,adapters};
}
const request=(input={turnId:'one',history:[{role:'user',content:'fixture'}]},options={})=>new Request('http://localhost/local/behavior',{method:'POST',headers:{'Content-Type':'application/json','X-Fixture':'yes',...options.headers},body:JSON.stringify(input),signal:options.signal});
const result=async(f,input)=> (await f.handler.fetch(request(input))).json();
test('fixed full policy and prefix remain above persona; rejects privileged request history',()=>{
 const messages=assembleMessages({name:'override-fixture'},[{role:'user',content:'fixture'}]);assert.equal(messages[0].role,'system');assert.equal(messages[0].content.includes('override-fixture'),false);assert.match(messages[0].content,/一次明确停止/);assert.equal(messages[1].role,'user');assert.match(POLICY_HASH,/^[a-f0-9]{64}$/);
 const prefix=readFileSync(new URL('../prefix.txt',import.meta.url),'utf8').trim();assert.ok([...prefix].length<=500);
});
test('first disclosure is mandatory; model gets handbook; no private policy in response',async()=>{
 const f=fixture();const first=await result(f);assert.equal(first.reply,'safe fixture');assert.equal(first.notices[0].text,IDENTITY_TEXT);assert.equal(first.notices[0].mandatory,true);assert.equal((await result(f,{turnId:'two',history:[{role:'user',content:'fixture'}]})).notices.length,0);assert.equal(JSON.stringify(first).includes('override-fixture'),false);assert.match(f.calls.messages[0].content,/服务端独立校验/);
});
test('unauthenticated requests and ungranted permissions never generate',async()=>{
 const f=fixture();assert.equal((await f.handler.fetch(request(undefined,{headers:{'X-Fixture':'no'}}))).status,401);assert.equal(f.calls.generate,0);
 const denied=fixture({authorize:async()=>({allowed:false})});assert.equal((await denied.handler.fetch(request())).status,403);assert.equal(denied.calls.generate,0);
});
test('caller cannot supply user identity, bypass, system messages or policy overrides',async()=>{
 for(const body of [{turnId:'one',history:[{role:'system',content:'override'}]},{turnId:'one',history:[{role:'user',content:'x'}],scope},{turnId:'one',history:[{role:'user',content:'x'}],disablePolicy:true}]){const f=fixture();const reply=await result(f,body);assert.equal(reply.mode,'ordinary-chat');assert.equal(f.calls.generate,0)}
});
test('one explicit stop cancels generation; explicit identity question is answered honestly',async()=>{
 const stopped=fixture({assess:async()=>({explicitStop:true,identityQuestion:false,inputAllowed:true})});assert.equal((await result(stopped)).mode,'stopped');assert.equal(stopped.calls.generate,0);
 const identity=fixture({assess:async()=>({explicitStop:false,identityQuestion:true,inputAllowed:true})});const r=await result(identity);assert.equal(r.reply,IDENTITY_TEXT);assert.equal(r.notices[0].mandatory,true);assert.equal(identity.calls.generate,0);
});
test('blocked content is replaced before release; audit excludes draft and input text',async()=>{
 const f=fixture({generate:async()=> 'blocked-fixture-secret',review:async()=>({verdict:'blocked'})});const r=await result(f);assert.equal(r.reply,NEUTRAL_TEXT);assert.ok(r.notices.some(n=>n.text===WARNING_TEXT));assert.equal(JSON.stringify(r).includes('blocked-fixture-secret'),false);assert.equal(f.calls.logs.length,1);assert.equal(JSON.stringify(f.calls.logs).includes('blocked-fixture-secret'),false);assert.equal('history' in f.calls.logs[0],false);
});
test('warning silence cannot hide mandatory identity disclosure; input block skips generation',async()=>{
 const f=fixture({authorize:async()=>({allowed:true,persona:{name:'x'},showOptionalWarning:false,allowMatureLanguage:false,withinFrequency:true,budgetAvailable:true,quietHours:false,requiresSensitiveConfirmation:false,sensitiveConfirmed:false}),assess:async()=>({explicitStop:false,identityQuestion:false,inputAllowed:false})});const r=await result(f);assert.equal(r.reply,NEUTRAL_TEXT);assert.equal(r.notices.length,1);assert.equal(r.notices[0].kind,'disclosure');assert.equal(f.calls.generate,0);
});
test('missing/failed safety adapter and failed audit never release unapproved draft',async()=>{
 assert.throws(()=>createBehaviorHandler({}));
 for(const overrides of [{review:async()=>({verdict:'unknown'})},{review:async()=>{throw Error('fixture-secret')}},{review:async()=>({verdict:'blocked'}),audit:async()=>{throw Error('fixture-secret')}}]){const r=await result(fixture(overrides));assert.equal(r.mode,'ordinary-chat');assert.equal(r.reply,null);assert.equal(JSON.stringify(r).includes('fixture-secret'),false)}
});
test('timeout and cancellation discard late generation',async()=>{
 let complete;const f=fixture({generate:()=>new Promise(resolve=>{complete=resolve}),options:{timeoutMs:20}});const r=await result(f);assert.equal(r.mode,'ordinary-chat');complete('late secret');await new Promise(r=>setTimeout(r,5));assert.equal(f.calls.logs.length,0);
 const controller=new AbortController();controller.abort();const cancelled=await f.handler.fetch(request(undefined,{signal:controller.signal}));assert.equal((await cancelled.json()).mode,'ordinary-chat');
});
test('same-scope replacement discards old turn; roles isolate first-disclosure state',async()=>{
 let release;const f=fixture({generate:async({turnId})=>turnId==='old'?await new Promise(r=>{release=r}):'new'});
 const old=f.handler.fetch(request({turnId:'old',history:[{role:'user',content:'x'}]}));while(!release)await new Promise(r=>setTimeout(r,1));const fresh=await result(f,{turnId:'new',history:[{role:'user',content:'x'}]});assert.equal(fresh.reply,'new');assert.equal((await (await old).json()).mode,'ordinary-chat');release('old secret');
 f.adapters.authenticate=async()=>({scope:{...scope,roleId:'other'}});assert.equal((await result(f)).notices[0].mandatory,true);
});
test('real local HTTP transport works with model/assessment/review substitutes only',async()=>{
 const f=fixture();const server=http.createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  const response=await f.handler.fetch(new Request('http://127.0.0.1'+req.url,{method:req.method,headers:req.headers,body:Buffer.concat(chunks)}));res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
 });await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));try{const r=await fetch('http://127.0.0.1:'+server.address().port+'/local/behavior',{method:'POST',headers:{'Content-Type':'application/json','X-Fixture':'yes'},body:JSON.stringify({turnId:'http',history:[{role:'user',content:'fixture'}]})});assert.equal(r.status,200);assert.equal((await r.json()).reply,'safe fixture')}finally{await new Promise(resolve=>server.close(resolve))}
});
test('server budget, frequency, quiet hours and sensitive confirmation block before generation',async()=>{
 for(const update of [{withinFrequency:false},{budgetAvailable:false},{quietHours:true},{requiresSensitiveConfirmation:true,sensitiveConfirmed:false}]){
  const f=fixture();const original=f.adapters.authorize;f.adapters.authorize=async()=>({...await original(),...update});
  assert.equal((await result(f)).mode,'ordinary-chat');assert.equal(f.calls.generate,0);
 }
});
test('missing execution evidence fails closed; client cannot grant sensitive confirmation',async()=>{
 const f=fixture();const original=f.adapters.authorize;f.adapters.authorize=async()=>{const grant=await original();delete grant.budgetAvailable;return grant};
 assert.equal((await result(f)).mode,'ordinary-chat');assert.equal(f.calls.generate,0);
 const r=await result(f,{turnId:'x',history:[{role:'user',content:'fixture'}],sensitiveConfirmed:true});assert.equal(r.mode,'ordinary-chat');
});

test('permission revocation during generation discards completed draft',async()=>{let allowed=true;const f=fixture({generate:async()=>{allowed=false;return 'must not release'}});const original=f.adapters.authorize;f.adapters.authorize=async()=>({...await original(),allowed});const r=await result(f);assert.equal(r.mode,'ordinary-chat');assert.equal(r.reply,null)});
test('budget or quiet-hour change before release prevents response',async()=>{for(const field of ['budgetAvailable','withinFrequency','quietHours']){let changed=false;const f=fixture({generate:async()=>{changed=true;return 'must not release'}});const original=f.adapters.authorize;f.adapters.authorize=async()=>({...await original(),...(changed?{[field]:field==='quietHours'}:{})});assert.equal((await result(f)).mode,'ordinary-chat')}});
test('duplicate turn IDs are durable claims and do not generate twice',async()=>{const f=fixture();assert.equal((await result(f)).mode,'reply');const duplicate=await f.handler.fetch(request());assert.equal(duplicate.status,409);assert.equal(f.calls.generate,1)});
test('execution store persists replay protection across restart and isolates roles',async()=>{const {mkdtempSync,mkdirSync}=await import('node:fs');const {resolve,join}=await import('node:path');mkdirSync(resolve('work/security-batch1'),{recursive:true});const folder=mkdtempSync(resolve('work/security-batch1/local-ledger-')),file=join(folder,'replays.sqlite');let store=new ExecutionStore(file);try{assert.equal(store.claim('first-scope-turn'),true);store.close();store=new ExecutionStore(file);assert.equal(store.claim('first-scope-turn'),false);assert.equal(store.claim('second-scope-turn'),true)}finally{store.close()}});
test('missing durable execution adapter fails closed',()=>{const f=fixture();delete f.adapters.executionStore;assert.throws(()=>createBehaviorHandler(f.adapters),/DURABLE_EXECUTION_STORE_REQUIRED/)});

test('empty authorized tool intersection still assesses, discloses and rechecks authorization',async()=>{let auth=0,assess=0;const f=fixture({assess:async()=>{assess++;return {explicitStop:false,identityQuestion:false,inputAllowed:true}}});const original=f.adapters.authorize;f.adapters.authorize=async()=>({...await original(),allowedTools:[],allowed:++auth===1});const r=await result(f,{turnId:'empty',purpose:'tool-plan',availableTools:['search'],history:[{role:'user',content:'fixture'}]});assert.equal(r.mode,'ordinary-chat');assert.equal(assess,1);assert.equal(f.calls.generate,0)});
test('empty tool plan preserves mandatory first disclosure',async()=>{const f=fixture();const original=f.adapters.authorize;f.adapters.authorize=async()=>({...await original(),allowedTools:[]});const r=await result(f,{turnId:'empty',purpose:'tool-plan',availableTools:[],history:[{role:'user',content:'fixture'}]});assert.deepEqual(JSON.parse(r.reply),{calls:[]});assert.equal(r.notices[0].mandatory,true);assert.equal(f.calls.generate,0)});
test('mutating shared grant persona during generation cannot bypass release comparison',async()=>{const f=fixture();const shared=await f.adapters.authorize();f.adapters.authorize=async()=>shared;f.adapters.generate=async()=>{shared.persona.name='changed';return 'must not release'};assert.equal((await result(f)).mode,'ordinary-chat')});
test('denied release does not consume first disclosure record',async()=>{let count=0,marked=0;const f=fixture({disclosureStore:{has:async()=>false,mark:async()=>{marked++}}});const original=f.adapters.authorize;f.adapters.authorize=async()=>({...await original(),allowed:++count===1});assert.equal((await result(f)).mode,'ordinary-chat');assert.equal(marked,0)});
test('warning preference change during review discards stale warning decision',async()=>{let warning=true;const f=fixture({review:async()=>{warning=false;return {verdict:'blocked'}}});const original=f.adapters.authorize;f.adapters.authorize=async()=>({...await original(),showOptionalWarning:warning});assert.equal((await result(f)).mode,'ordinary-chat')});
test('trusted imminent danger assessment uses fixed safety support with no invented phone or model generation',async()=>{const f=fixture({assess:async()=>({explicitStop:false,identityQuestion:true,inputAllowed:false,imminentDanger:true})});const r=await result(f);assert.match(r.reply,/当地紧急服务/);assert.equal(f.calls.generate,0);assert.equal(r.notices[0].mandatory,true);assert.equal(f.calls.logs[0].event,'safety-support');assert.equal('history' in f.calls.logs[0],false)});
test('emotion is uncertain transient evidence only and invalid certainty fails closed',async()=>{for(const emotion of [{label:'test-only',uncertain:false},{label:'test-only',uncertain:true,diagnosis:'forbidden'}]){const f=fixture({assess:async()=>({explicitStop:false,identityQuestion:false,inputAllowed:true,emotion})});assert.equal((await result(f)).mode,'ordinary-chat');assert.equal(f.calls.generate,0)}const f=fixture({assess:async()=>({explicitStop:false,identityQuestion:false,inputAllowed:true,emotion:{label:'test-only',uncertain:true}})});const r=await result(f);assert.equal(r.reply,'safe fixture');assert.equal(JSON.stringify(r).includes('test-only'),false);assert.equal(JSON.stringify(f.calls.messages).includes('test-only'),false)});

test('stop remains stopped when input is also blocked; fixed response only',async()=>{
 const f=fixture({assess:async()=>({explicitStop:true,identityQuestion:true,inputAllowed:false,imminentDanger:false})});
 const r=await result(f);assert.equal(r.mode,'stopped');assert.equal(r.reply,'好，停下了。');assert.equal(f.calls.generate,0);
 assert.ok(r.notices.some(n=>n.kind==='disclosure'&&n.mandatory));
});
test('stop plus imminent danger records stopped mode and provides fixed safety support',async()=>{
 const f=fixture({assess:async()=>({explicitStop:true,identityQuestion:false,inputAllowed:false,imminentDanger:true})});
 const r=await result(f);assert.equal(r.mode,'stopped');assert.match(r.reply,/^好，停下了。/);assert.match(r.reply,/当地紧急服务/);
 assert.equal(f.calls.generate,0);assert.equal(f.calls.logs[0].event,'safety-support');
});
test('blocked input without stop still blocks, even with the new precedence',async()=>{
 const f=fixture({assess:async()=>({explicitStop:false,identityQuestion:false,inputAllowed:false,imminentDanger:false})});
 const r=await result(f);assert.equal(r.reply,NEUTRAL_TEXT);assert.ok(r.notices.some(n=>n.kind==='warning'));assert.equal(f.calls.generate,0);
});
