// Offline wire-format exercise. No environment credentials, URLs or HTTP transport.
import {prepareRequest} from './transport.mjs';
import {decodeStream} from './stream.mjs';
function delta(format,text){
 switch(format){
  case 'chat-completions':return {choices:[{delta:{content:text}}]};
  case 'gemini':return {candidates:[{content:{parts:[{text}]}}]};
  case 'responses':return {type:'response.output_text.delta',delta:text};
  case 'anthropic-messages':return {type:'content_block_delta',delta:{type:'text_delta',text}};
 }
}
const ends={
 'chat-completions':[{choices:[{delta:{},finish_reason:'stop'}]},'[DONE]'],
 gemini:[{candidates:[{finishReason:'STOP'}]}],
 responses:[{type:'response.completed',response:{status:'completed'}}],
 'anthropic-messages':[{type:'message_delta',delta:{stop_reason:'end_turn'}},{type:'message_stop'}]
};
export function replay(config,message,chunks,options){
 const {format}=prepareRequest(config,{message},{env:{[config.ELYU_KEY_ENV]:'offline-sample'},stream:true});
 const encode=x=>Buffer.from('data: '+(typeof x==='string'?x:JSON.stringify(x))+'\n\n');
 async function* wire(){
  for await(const text of chunks)yield encode(delta(format,text));
  for(const end of ends[format])yield encode(end);
 }
 return decodeStream(format,new Response(wire(),{headers:{'Content-Type':'text/event-stream'}}),{...options,source:'mock'});
}
