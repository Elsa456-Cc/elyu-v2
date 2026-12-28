// RFC 8291 aes128gcm Web Push + RFC 8292 VAPID, built on Workers WebCrypto.
// The VAPID private key never leaves the server. No third-party JS needed.
const enc=new TextEncoder();
const b64url=bytes=>btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
export function decodeUrl(s){
 const normalized=String(s).replace(/-/g,'+').replace(/_/g,'/');
 const binary=atob(normalized.padEnd(Math.ceil(normalized.length/4)*4,'='));
 return Uint8Array.from(binary,ch=>ch.charCodeAt(0));
}
function join(...parts){const n=parts.reduce((x,p)=>x+p.length,0),out=new Uint8Array(n);let i=0;for(const p of parts){out.set(p,i);i+=p.length}return out}
async function hkdfExtract(salt,ikm){const key=await crypto.subtle.importKey('raw',salt,{name:'HMAC',hash:'SHA-256'},false,['sign']);return new Uint8Array(await crypto.subtle.sign('HMAC',key,ikm))}
async function hkdfExpand(prk,info,length){const key=await crypto.subtle.importKey('raw',prk,{name:'HMAC',hash:'SHA-256'},false,['sign']);let previous=new Uint8Array(),output=new Uint8Array();for(let i=1;output.length<length;i++){previous=new Uint8Array(await crypto.subtle.sign('HMAC',key,join(previous,info,new Uint8Array([i]))));output=join(output,previous)}return output.slice(0,length)}
const str=s=>enc.encode(s+'\0');
async function encrypt(subscription,content){
 const receiver=decodeUrl(subscription.keys.p256dh),auth=decodeUrl(subscription.keys.auth);
 if(receiver.length!==65||receiver[0]!==4||auth.length!==16)throw Error('不合法的订阅密钥');
 const pair=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},true,['deriveBits']);
 const localPublic=new Uint8Array(await crypto.subtle.exportKey('raw',pair.publicKey));
 const receiverKey=await crypto.subtle.importKey('raw',receiver,{name:'ECDH',namedCurve:'P-256'},false,[]);
 const secret=new Uint8Array(await crypto.subtle.deriveBits({name:'ECDH',public:receiverKey},pair.privateKey,256));
 const prk=await hkdfExtract(auth,secret);
 const ikm=await hkdfExpand(prk,join(str('WebPush: info'),receiver,localPublic),32);
 const salt=crypto.getRandomValues(new Uint8Array(16));
 const keyPrk=await hkdfExtract(salt,ikm);
 const cek=await hkdfExpand(keyPrk,str('Content-Encoding: aes128gcm'),16);
 const nonce=await hkdfExpand(keyPrk,str('Content-Encoding: nonce'),12);
 const plaintext=join(enc.encode(content),new Uint8Array([2]));
 if(plaintext.length>3993)throw Error('推送文本过长');
 const aes=await crypto.subtle.importKey('raw',cek,'AES-GCM',false,['encrypt']);
 const cipher=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv:nonce,tagLength:128},aes,plaintext));
 const header=new Uint8Array(21);header.set(salt,0);new DataView(header.buffer).setUint32(16,4096);header[20]=65;
 return join(header,localPublic,cipher);
}
async function vapid(endpoint,env){
 const pub=decodeUrl(env.VAPID_PUBLIC_KEY),priv=decodeUrl(env.VAPID_PRIVATE_KEY);
 if(pub.length!==65||priv.length!==32)throw Error('服务端VAPID配置不合法');
 const subject=env.VAPID_SUBJECT;
 if(!/^mailto:[^\s@]+@[^\s@]+$|^https:\/\//.test(subject||''))throw Error('服务端VAPID联系地址未配置');
 const key=await crypto.subtle.importKey('jwk',{kty:'EC',crv:'P-256',x:b64url(pub.slice(1,33)),y:b64url(pub.slice(33)),d:b64url(priv),ext:false},{name:'ECDSA',namedCurve:'P-256'},false,['sign']);
 const aud=new URL(endpoint).origin;
 const input=b64url(enc.encode(JSON.stringify({typ:'JWT',alg:'ES256'})))+'.'+b64url(enc.encode(JSON.stringify({aud,exp:Math.floor(Date.now()/1000)+3600,sub:subject})));
 const sig=new Uint8Array(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},key,enc.encode(input)));
 return `vapid t=${input}.${b64url(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}
// In-process evidence, not a status/body field an upstream can declare.
// A gateway response (including 502/503/504) cannot prove non-delivery.
export const PROVEN_PUSH_NOT_SENT=Symbol('proven-push-not-sent');
const PRE_CONNECT_FAILURES=new Set(['ENOTFOUND','EAI_AGAIN','ECONNREFUSED']);
export async function sendPush(subscription,message,env,fetchFn=fetch,{signal}={}){
 signal?.throwIfAborted();
 const endpoint=new URL(subscription.endpoint);
 // Prevent turning subscriptions into an SSRF gadget, even if DB is compromised.
 const h=endpoint.hostname.toLowerCase();
 if(endpoint.protocol!=='https:' || !(h==='fcm.googleapis.com'||h==='updates.push.services.mozilla.com'||h==='web.push.apple.com'||h.endsWith('.push.apple.com')||h.endsWith('.notify.windows.com')))throw Error('不支持的推送服务端点');
 const body=await encrypt(subscription,JSON.stringify(message));
 const authorization=await vapid(subscription.endpoint,env);
 signal?.throwIfAborted();
 const deadline=AbortSignal.timeout(10000);
 let response;
 try{response=await fetchFn(subscription.endpoint,{method:'POST',headers:{'TTL':'3600','Urgency':'normal','Content-Encoding':'aes128gcm','Content-Type':'application/octet-stream','Authorization':authorization},body,redirect:'error',signal:signal?AbortSignal.any([signal,deadline]):deadline});}
 catch(error){
  const code=error?.cause?.code||error?.code;
  if(PRE_CONNECT_FAILURES.has(code))return {ok:false,status:0,[PROVEN_PUSH_NOT_SENT]:true};
  throw error;
 }
 // No caller uses the body. Drop it without holding up the next stage.
 void response.body?.cancel().catch(()=>{});
 return {ok:response.ok,status:response.status};
}
