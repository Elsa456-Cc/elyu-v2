import {isAllowedOrigin,checkFeatureAccessProtected} from './origin-policy.js';
import {CheckinCoordinatorCore} from './checkin-coordinator.js';
const JSON_HEADERS={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
const output=(status,data)=>new Response(JSON.stringify(data),{status,headers:JSON_HEADERS});
async function readSmallJson(request,max=15000){
 if(Number(request.headers.get('Content-Length')||0)>max)throw Error('TOO_LARGE');
 const reader=request.body?.getReader();if(!reader)return {};
 const pieces=[];let n=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;n+=value.length;if(n>max)throw Error('TOO_LARGE');pieces.push(value)}}
 finally{try{await reader.cancel()}catch{}}
 const buf=new Uint8Array(n);let i=0;for(const p of pieces){buf.set(p,i);i+=p.length}
 return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf));
}
export function handleCheckin(request,env){
 const url=new URL(request.url),path=url.pathname;
 if(!path.startsWith('/api/checkin/'))return null;
 if(path==='/api/checkin/key')return request.method==='GET'?output(200,{publicKey:env.VAPID_PUBLIC_KEY||null}):output(405,{error:'只能GET'});
 if(!env.CHECKIN_COORDINATOR)return output(503,{error:'尚未配置查岗模式存储'});
 const origin=request.headers.get('Origin');if(!isAllowedOrigin(request,env))return output(403,{error:'不允许跨站请求'});
 const actions={register:'register',enable:'enable',settings:'update',activity:'activity',inbox:'inbox',ack:'ack',disable:'disable',test:'test',status:'status'};
 const name=path.split('/')[3],action=actions[name];if(!action)return output(404,{error:'接口不存在'});
 const method=(name==='inbox'||name==='status')?'GET':'POST';if(request.method!==method)return output(405,{error:`请使用${method}`});
 return (async()=>{
  let body={};if(method==='POST'&&name!=='activity'&&name!=='disable'&&name!=='test'){
   if(!request.headers.get('Content-Type')?.startsWith('application/json'))return output(415,{error:'只接受JSON'});
   try{body=await readSmallJson(request)}catch(error){return output(error.message==='TOO_LARGE'?413:400,{error:error.message==='TOO_LARGE'?'请求体过长':'请求数据格式错误'})}
  }
  if(name==='register'){
   const access=await checkFeatureAccessProtected(request,env);if(access.limiterUnavailable)return output(503,{error:'访问保护暂不可用'});if(access.rateLimited)return new Response(JSON.stringify({error:'访问口令尝试次数过多，请稍后再试。'}),{status:429,headers:{...JSON_HEADERS,'Retry-After':String(access.retryAfter)}});if(!access.authorized)return output(401,{error:'请先在设置填写访问口令'});
  }
  try{
   const coordinator=env.CHECKIN_COORDINATOR.getByName('checkin-global');
   const auth=request.headers.get('X-Checkin-Auth');
   const data=name==='register'?await coordinator.register():name==='enable'?await coordinator.enable(auth,body):name==='settings'?await coordinator.update(auth,body):name==='activity'?await coordinator.activity(auth):name==='inbox'?await coordinator.inbox(auth):name==='ack'?await coordinator.ack(auth,body.id):name==='disable'?await coordinator.disable(auth):name==='test'?await coordinator.test(auth):await coordinator.status(auth);
   return output(200,data);
  }catch(error){const msg=error?.message||'服务端发生错误';return output(msg==='UNAUTHORIZED'?401:/尚未配置|VAPID/.test(msg)?503:400,msg==='UNAUTHORIZED'?{error:'查岗凭据无效，请关闭后重新开启',code:'CHECKIN_UNAUTHORIZED'}:{error:msg})}
 })();
}
