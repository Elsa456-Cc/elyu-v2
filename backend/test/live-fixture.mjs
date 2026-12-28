// Fixture executes only when preloaded by the local integration test.
// Never reads environment keys or forwards a network request.
import {appendFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
if(process.env.ELYU_FIXTURE==='1'){
 globalThis.fetch=async(url,options)=>{
  assert.equal(url,'https://api.deepseek.com/chat/completions');
  assert.equal(options.headers.Authorization,'Bearer synthetic-fixture-only');
  assert.equal(options.redirect,'error');
  const body=JSON.parse(options.body);
  assert.deepEqual(body.stream_options,{include_usage:true});
  assert.equal(body.thinking.type,'disabled');assert.equal(body.model,'deepseek-flash');
  assert.equal(body.max_tokens,256);
  appendFileSync(join(homedir(),'dispatches'),'1');
  async function* stream(){
   const frame=(delta,finish_reason=null,usage=null)=>Buffer.from('data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}],usage})+'\r\n\r\n');
   yield frame({content:'你好'});
   await wait(25,undefined,{signal:options.signal});
   yield frame({content:'。'});
   yield frame({},'stop',{prompt_tokens:20,prompt_cache_hit_tokens:5,prompt_cache_miss_tokens:15,completion_tokens:4,total_tokens:24});
   yield Buffer.from('data: [DONE]\r\n\r\n');
  }
  return new Response(stream(),{headers:{'Content-Type':'text/event-stream'}});
 };
}
