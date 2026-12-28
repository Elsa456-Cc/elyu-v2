import {providerNames} from './providers.mjs';
// JSON Schema 2020-12. Keep schemas self-contained for non-Node clients.
const str=(maxLength=128,pattern)=>({type:'string',minLength:1,maxLength,...(pattern?{pattern}:{})});
const id=str(100,'^[A-Za-z0-9_-]+$'),text=str(65536,'\\S');
const one=(...values)=>({enum:values});
const num=(minimum=0,maximum=Number.MAX_SAFE_INTEGER)=>({type:'integer',minimum,maximum});
const array=(items,maxItems=10000)=>({type:'array',items,maxItems});
const obj=(properties,optional=[])=>({type:'object',properties,required:Object.keys(properties).filter(k=>!optional.includes(k)),additionalProperties:false});
const timestamp={...str(24,'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$'),format:'date-time'};
const v=one(1);
const Scope=obj({deploymentId:id,ownerId:id,roleId:id,conversationId:id});
const media={assetId:id,mime:str(128,'^[a-z0-9.+-]+/[a-z0-9.+-]+$'),bytes:num(1)};
const Part={oneOf:[
 obj({type:one('text'),text}),
 obj({...media,type:one('image'),mime:str(128,'^image/[a-z0-9.+-]+$')}),
 obj({...media,type:one('voice'),mime:str(128,'^audio/[a-z0-9.+-]+$'),durationMs:num(1)}),
 obj({...media,type:one('file'),name:str(255,'^[^/\\\\\\u0000-\\u001F]+$')}),
 obj({type:one('quote'),messageId:id})
]};
const base={v,id,scope:Scope,at:timestamp,revision:num(1)};
const Message={oneOf:[
 obj({...base,state:one('active'),role:one('user','assistant'),parts:{...array(Part,32),minItems:1}}),
 obj({...base,state:one('retracted'),role:one('user','assistant')})
]};
const provenance={...base,source:obj({kind:one('user','conversation','import'),id})};
const Memory={oneOf:[obj({...provenance,state:one('active'),text}),obj({...provenance,state:one('deleted')})]};
const Archive=obj({v,scope:Scope,exportedAt:timestamp,messages:array(Message),memories:array(Memory)});
const Usage=obj({inputTokens:num(),outputTokens:num(),totalTokens:num(),cachedTokens:num(),cacheWriteTokens:num(),reasoningTokens:num()},['cachedTokens','cacheWriteTokens','reasoningTokens']);
const Money=obj({currency:one('CNY','USD'),micros:num(),basis:one('estimate','reported')});
const Receipt=obj({v,requestId:id,at:timestamp,usage:{oneOf:[Usage,{type:'null'}]},cost:{oneOf:[Money,{type:'null'}]}});
const header={v,requestId:id,seq:num(),at:timestamp,source:one('mock','provider')};
const event=(type,fields={})=>obj({...header,type:one(type),...fields});
const Event={oneOf:[event('start'),event('delta',{text:str(65536)}),event('tool_call',{callId:id,name:id}),event('interrupted',{reason:id}),event('done',{receipt:Receipt}),event('error',{code:id})]};
const Config=obj({ELYU_FORMAT:one('mock','chat-completions','responses','anthropic-messages','gemini'),ELYU_MODEL:str(120,'^\\S+$'),ELYU_MAX_OUTPUT:num(1,8192),ELYU_KEY_ENV:str(80,'^[A-Z][A-Z0-9_]*$'),
 ELYU_PROVIDER:one(...providerNames),ELYU_ENDPOINT:str(512,'^https://'),ELYU_THINKING:one('enabled','disabled')},['ELYU_PROVIDER','ELYU_ENDPOINT','ELYU_THINKING']);
const Login=obj({password:str(512)});
const Proof=obj({challengeId:id,signature:str(86,'^[A-Za-z0-9_-]{86}$')});
const challenge={action:one('enroll','lease'),challengeId:id,challenge:str(4096)};
const Renewal=obj({...challenge,action:one('lease')});
const LoginResult=obj({...challenge,sessionToken:str()});
const ProofResult={oneOf:[obj(challenge),obj({status:one('READY'),conversationId:id})]};
const Chat=obj({v,message:obj({type:one('text'),text:str(1000,'\\S')})});
const requestId=str(36,'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$');
const LiveChat=obj({...Chat.properties,requestId});
const ReceiptQuery=obj({requestId});
const ReceiptStatus={oneOf:[obj({state:one('absent')}),obj({state:one('unknown'),reservedMicros:num()}),obj({state:one('settled'),receipt:Receipt})]};
const Legacy=obj({message:str(1000,'\\S')});
const ErrorBody=obj({error:obj({code:id})});
const Health=obj({status:one('ok','unavailable'),source:one('mock','provider')});
const RenewalRequest=obj({}),Logout=obj({}),Closed=obj({status:one('SESSION_CLOSED')});
export const schemas={Scope,Part,Message,Memory,Archive,Usage,Money,Receipt,Event,Config,Login,Proof,RenewalRequest,Renewal,LoginResult,ProofResult,Chat,Legacy,LiveChat,ReceiptQuery,ReceiptStatus,ErrorBody,Health,Logout,Closed};

// Only the keywords emitted above. No loading or evaluation of external schemas.
function matches(s,x){
 if(s.oneOf)return s.oneOf.filter(y=>matches(y,x)).length===1;
 if(s.enum)return s.enum.includes(x);
 switch(s.type){
  case 'null':return x===null;
  case 'integer':return Number.isSafeInteger(x)&&x>=s.minimum&&x<=s.maximum;
  case 'string':return typeof x==='string'&&x.isWellFormed()&&x.length<=2*s.maxLength&&[...x].length>=s.minLength&&[...x].length<=s.maxLength&&
   (!s.pattern||new RegExp(s.pattern,'u').test(x))&&(!s.format||(Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x));
  case 'array':return Array.isArray(x)&&x.length>=(s.minItems??0)&&x.length<=s.maxItems&&Array.from(x).every(t=>matches(s.items,t));
  case 'object':return !!x&&typeof x==='object'&&!Array.isArray(x)&&s.required.every(k=>Object.hasOwn(x,k))&&
   Object.keys(x).every(k=>Object.hasOwn(s.properties,k)&&matches(s.properties[k],x[k]));
  default:return false;
 }
}
export function validate(name,x){
 if(!Object.hasOwn(schemas,name)||!matches(schemas[name],x))throw Error('INVALID_'+name);
 return x;
}
export const routes=[
 ['GET','/_healthz',null,'Health','健康检查'],
 ['POST','/api/owner-local/sign-in','Login','LoginResult','账户登录'],
 ['POST','/api/device/renew','RenewalRequest','Renewal','申请同一设备续期挑战'],
 ['POST','/api/device/prove','Proof','ProofResult','设备签名及窗口授权'],
 ['POST','/api/chat','Chat','Event','模拟或 DeepSeek 文本流'],
 ['POST','/api/chat/receipt','ReceiptQuery','ReceiptStatus','仅真实入口，查询原请求费用状态'],
 ['POST','/api/owner-local/logout','Logout','Closed','注销']
];
