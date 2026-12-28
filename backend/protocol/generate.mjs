import {writeFileSync} from 'node:fs';
import {schemas,routes} from './contracts.mjs';
const dir=new URL('../../docs/',import.meta.url);
const save=(p,obj)=>writeFileSync(new URL(p,dir),JSON.stringify(obj,null,2)+'\n');
const dialect='https://json-schema.org/draft/2020-12/schema';
save('contracts.schema.json',{$schema:dialect,oneOf:['Message','Memory','Archive','Receipt','Event','Config','Chat'].map(k=>({$ref:'#/$defs/'+k})),$defs:schemas});
const ref=k=>({$ref:'#/components/schemas/'+k});
const json=k=>({'application/json':{schema:typeof k==='string'?ref(k):k}});
const paths={};
const errors={400:'字段缺失或版本不支持',401:'请登录',403:'来源、设备或范围不符',404:'入口不存在',405:'只接受 POST',409:'需检查账户、设备或正在进行的请求',413:'超过 8192 字节',415:'需要 JSON',429:'请稍后再试',500:'服务异常'};
for(const [method,path,input,output,summary] of routes){
 const login=input==='Login',stream=input==='Chat';
 const op={summary,security:login||!input?[]:[{owner:[]}],responses:{
  200:{description:summary,content:stream?{'text/event-stream':{schema:{type:'string'},'x-event-schema':ref('Event'),example:'event: delta\ndata: {"text":"你好","source":"mock"}\n\n'}}:json(output)},
  default:{description:'请求失败，读取 error.code',content:json('ErrorBody')}
 }};
 if(!input)op.responses[503]={description:'存储未就绪',content:json('Health')};
 if(input){
  op.parameters=[{in:'header',name:'Origin',required:true,schema:{enum:['http://127.0.0.1:5173']},description:'浏览器自动添加'}];
  op.requestBody={required:true,content:json(stream?{oneOf:[ref('Chat'),ref('Legacy'),ref('LiveChat')]}:input)};
  for(const [code,description] of Object.entries(errors))op.responses[code]={description,content:json('ErrorBody')};
 }
 paths[path]={[method.toLowerCase()]:op};
 if(input)paths[path].options={summary:'本机跨域预检',parameters:op.parameters,responses:{204:{description:'允许 POST、Authorization 与 Content-Type'},403:op.responses[403]}};
}
save('openapi.json',{openapi:'3.1.0',jsonSchemaDialect:dialect,info:{title:'ELYU Local Integration',version:'1.0.0',description:'B09 本机入口，默认模拟，独立付费入口仅接受 LiveChat。未开放媒体、工具、记忆和账本写入。'},servers:[{url:'http://127.0.0.1:8787'}],paths,components:{securitySchemes:{owner:{type:'http',scheme:'bearer'}},schemas}});
writeFileSync(new URL('routes.md',dir),'# B09 接口索引\n\n| 方法 | 路径 | 请求 | 返回 | 功能 |\n|---|---|---|---|---|\n'+routes.map(([m,p,i,o,t])=>[m,p,i==='Chat'?'Chat / Legacy / LiveChat':i??'无',o==='Event'?'SSE':o,t].join(' | ')).map(x=>'| '+x+' |').join('\n')+'\n');
