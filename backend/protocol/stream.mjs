import {receipt,events} from './adapters.mjs';
import {FORMATS} from '../src/group-models.js';
import {providerError} from './transport.mjs';

// Parse incremental UTF-8, including CRLF split across reads. Ignore SSE comments.
async function* packets(body){
 const decoder=new TextDecoder('utf-8',{fatal:true});
 let buf='',total=0;
 for await(const bytes of body){
  total+=bytes.byteLength;if(total>8*1024*1024)throw Error('STREAM_SIZE');
  buf+=decoder.decode(bytes,{stream:true});
  let sep;
  while((sep=/\r?\n\r?\n/.exec(buf))){
   const block=buf.slice(0,sep.index);buf=buf.slice(sep.index+sep[0].length);
   if(block.length>524288)throw Error('FRAME_SIZE');
   const data=block.split(/\r?\n/).filter(x=>x.startsWith('data:')).map(x=>x.slice(5).trimStart()).join('\n');
   if(data)yield data;
  }
  if(buf.length>524288)throw Error('FRAME_SIZE');
 }
 buf+=decoder.decode();
 if(buf.trim())throw Error('INCOMPLETE_FRAME');
}
// Own the response from first iteration until completion, even while waiting
// for a silent upstream. A hostile or stuck cancel promise must not stall exit.
export async function* decodeStream(format,response,{requestId,signal,current,source='provider',idleMs=30000,totalMs=180000,strictDeepSeek=false,encode}={}){
 let reader,deadline,idle,stopped,terminal;
 const stop=reason=>{
  if(stopped)return;
  stopped=reason;
  clearTimeout(idle);clearTimeout(deadline);
  signal?.removeEventListener('abort',abort);
  try{void (reader?reader.cancel(reason):response.body?.cancel(reason))?.catch(()=>{})}catch{}
  reader?.releaseLock();
 };
 const abort=()=>stop(signal.reason??new DOMException('Aborted','AbortError'));
 const timeout=()=>stop(new Error('STREAM_TIMEOUT'));
 async function* bytes(){
  while(true){
   if(stopped)throw stopped;
   idle=setTimeout(timeout,idleMs);
   const packet=await reader.read();
   clearTimeout(idle);
   if(stopped)throw stopped;
   if(packet.done)return;
   yield packet.value;
  }
 }
 try{
 if(![idleMs,totalMs].every(n=>Number.isInteger(n)&&n>0&&n<=2147483647))throw Error('INVALID_TIMEOUT');
 reader=response.body?.getReader();
 signal?.addEventListener('abort',abort,{once:true});
 deadline=setTimeout(timeout,totalMs);
 if(!FORMATS.includes(format)||typeof current!=='function')throw Error('STREAM_HOST_REQUIRED');
 const check=()=>{signal?.throwIfAborted();if(current()!==true)throw Error('AUTHORITY_REQUIRED')};
 check();
 if(!response.ok)throw Error(providerError(response.status));
 if(!/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type')??''))throw Error('SSE_REQUIRED');
 const emit=encode??events(requestId,source);
 yield emit('start');
 let result={},stop=false,finished=false,output=false;
 try{
  for await(const raw of packets(bytes())){
   check();if(stopped)throw stopped;
   if(raw.trim()==='[DONE]'){
    if(format==='chat-completions'&&stop)finished=true;
    break;
   }
   const x=JSON.parse(raw);
   if(x.error||x.type==='error')throw Error('UPSTREAM_ERROR');
   let text='';
   if(format==='chat-completions'){
    const choice=x.choices?.[0];
    if(strictDeepSeek&&(stop||x.choices?.length!==1||!choice||x.usage!=null&&!choice.finish_reason))throw Error('INVALID_FINAL_CHUNK');
    if(x.usage)result.usage=x.usage;
    if(choice?.delta?.tool_calls||choice?.delta?.function_call||choice?.delta?.refusal)throw Error('NON_TEXT');
    text=choice?.delta?.content??'';
    if(choice?.finish_reason){
     if(choice.finish_reason!=='stop')throw Error('INCOMPLETE');
     stop=true;
    }
   }else if(format==='responses'){
    if(x.type==='response.output_text.delta')text=x.delta;
    if(['response.failed','response.incomplete','response.refusal.delta'].includes(x.type)||x.item?.type==='function_call')throw Error('INCOMPLETE');
    if(x.type==='response.completed'){
     if(x.response?.status!=='completed')throw Error('INCOMPLETE');
     result=x.response;finished=true;
    }
   }else if(format==='anthropic-messages'){
    if(x.type==='content_block_start'&&x.content_block?.type==='tool_use')throw Error('NON_TEXT');
    if(x.type==='message_start')result.usage=x.message?.usage;
    if(x.type==='content_block_delta'&&x.delta?.type==='text_delta')text=x.delta.text;
    if(x.type==='message_delta'){
     result.usage={...result.usage,...x.usage};
     stop=['end_turn','stop_sequence'].includes(x.delta?.stop_reason);
    }
    if(x.type==='message_stop'){if(!stop)throw Error('INCOMPLETE');finished=true}
   }else{
    const c=x.candidates?.[0];
    if(x.usageMetadata)result.usageMetadata=x.usageMetadata;
    const parts=c?.content?.parts??[];
    if(parts.some(p=>p.functionCall))throw Error('NON_TEXT');
    text=parts.filter(p=>!p.thought).map(p=>p.text??'').join('');
    if(c?.finishReason){if(c.finishReason!=='STOP')throw Error('INCOMPLETE');finished=true}
   }
   if(text){check();output=true;yield emit('delta',{text})}
   if(finished)break;
  }
  check();
  if(stopped)throw stopped;
  if(!finished||!output)throw Error('INCOMPLETE');
  terminal=emit('done',{receipt:receipt(requestId,format,result)});
 }catch{
  check();
  terminal=emit('error',{code:stopped?.message==='STREAM_TIMEOUT'?'PROVIDER_STREAM_TIMEOUT':'PROVIDER_STREAM_INCOMPLETE'});
 }
 }finally{
  stop(new Error('STREAM_CLOSED'));
 }
 yield terminal;
}
