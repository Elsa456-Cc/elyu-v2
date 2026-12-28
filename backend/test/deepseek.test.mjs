import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,chmodSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {openLedger,HOLD} from '../live/ledger.mjs';
import {liveChat,settings} from '../live/deepseek.mjs';
const scope='one',usage={prompt_tokens:100,prompt_cache_hit_tokens:25,prompt_cache_miss_tokens:75,completion_tokens:10,total_tokens:110};
const frame=(content,finish_reason=null,usage=null)=>'data: '+JSON.stringify({choices:[{delta:{content},finish_reason}],usage})+'\n\n';
const answer=frame('测试片段'),stop=frame('','stop',usage),end='data: [DONE]\n\n';
function setup(t,cap=HOLD*2){
 const root=mkdtempSync(join(tmpdir(),'elyu-cny-')),path=join(root,'ledger.sqlite');
 const open=()=>openLedger(path,cap);
 const ctx={root,path,open,ledger:open(),calls:0,id:randomUUID()};
 t.after(()=>{ctx.ledger.close();rmSync(root,{recursive:true,force:true})});
 ctx.run=async(data,{requestId=ctx.id,onWrite,current=()=>true,custom}={})=>{
  const out=[];
  const res=Object.assign(new EventEmitter(),{writeHead(){},write(line){
   const obj=JSON.parse(line.split('data: ')[1]);out.push(obj);onWrite?.(obj);return true
  },end(){this.writableEnded=true}});
  const result=await liveChat({ledger:ctx.ledger,scope,requestId,res,settings:{key:'sample-test-only'},message:'合成问题',
   signal:new AbortController().signal,current,transport:async(url,opts)=>{
    ctx.calls++;return custom?custom(opts):new Response(data,{headers:{'content-type':'text/event-stream'}});
   }});
  return {out,result};
 };
 return ctx;
}
test('private config and explicit live cap',t=>{
 const x=setup(t),file=join(x.root,'fixture');
 const raw='ELYU_LIVE=deepseek-flash\nELYU_LIMIT_FEN=150\nGROUP_DEEPSEEK_KEY=synthetic-only-example';
 writeFileSync(file,raw,{mode:0o600});assert.equal(settings(file).cap,1500000);
 writeFileSync(file,raw.replace('150','151'));assert.throws(()=>settings(file));
 writeFileSync(file,raw);chmodSync(file,0o644);assert.throws(()=>settings(file));
});
test('usage on stop plus DONE settles once across restart with no content in ledger',async t=>{
 const x=setup(t);const {out}=await x.run(answer+stop+end);
 assert.deepEqual(out.map(f=>f.type),['start','delta','done']);
 assert.equal(out.at(-1).receipt.cost.micros,231);
 x.ledger.close();const bytes=readFileSync(x.path);
 for(const val of ['sample-test-only','测试片段','合成问题'])assert.equal(bytes.includes(Buffer.from(val)),false);
 x.ledger=x.open();
 assert.equal(x.ledger.lookup('another',x.id).state,'absent');
 assert.deepEqual(x.ledger.lookup(scope,x.id).receipt,out.at(-1).receipt);
 assert.equal((await x.run(answer+stop+end)).result,'DUPLICATE_REQUEST');assert.equal(x.calls,1);
});
for(const [name,wire] of Object.entries({
 'missing DONE':answer+stop,
 'missing usage':answer+frame('','stop')+end,
 'conflicting meter':answer+frame('','stop',{...usage,total_tokens:200})+end,
 'truncated answer':answer+frame('','length',usage)+end,
 'extra usage after stop':answer+stop+stop+end
}))test(name+' leaves unknown hold, no paid retry',async t=>{
 const x=setup(t,HOLD);
 const {out}=await x.run(wire);assert.equal(out.at(-1).type,'error');
 x.ledger.close();x.ledger=x.open();
 assert.equal(x.ledger.lookup(scope,x.id).state,'unknown');
 assert.equal((await x.run(wire)).result,'DUPLICATE_REQUEST');
 assert.equal((await x.run(wire,{requestId:randomUUID()})).result,'BUDGET_LIMIT');
 assert.equal(x.calls,1);
});
test('no authority no dispatch and no reservation',async t=>{
 const x=setup(t);
 assert.equal((await x.run('',{current:()=>false})).result,'SCOPE_UNAVAILABLE');
 assert.equal(x.calls,0);assert.equal(x.ledger.lookup(scope,x.id).state,'absent');
});
test('authority withdrawal stops delivery after first fragment',async t=>{
 const x=setup(t);let ok=true;
 const {out}=await x.run(answer+answer+stop+end,{current:()=>ok,onWrite:m=>{if(m.type==='delta')ok=false}});
 assert.deepEqual(out.map(f=>f.type),['start','delta']);
 assert.equal(x.ledger.lookup(scope,x.id).state,'unknown');
});
test('upstream rejection withholds provider body',async t=>{
 const x=setup(t);
 const {out}=await x.run('',{custom:()=>new Response('non-public-detail',{status:429})});
 assert.equal(out.at(-1).code,'PROVIDER_LIMIT');
 assert.ok(!JSON.stringify(out).includes('non-public-detail'));
 assert.equal(x.calls,1);
});
