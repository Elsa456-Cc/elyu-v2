// Declarative checkin wire validation only. No generation, authorization decisions or runtime wiring.
const SCHEMA='elyu.checkin.v1';
const fail=()=>{throw Error('INVALID_CHECKIN_CONTRACT')};
const plain=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.getPrototypeOf(x)===Object.prototype;
function exact(x,keys){if(!plain(x)||Reflect.ownKeys(x).length!==keys.length||keys.some(k=>!Object.hasOwn(x,k)))fail()}
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const uint=x=>Number.isSafeInteger(x)&&x>=0;
const positive=x=>uint(x)&&x>0;
function size(x,max){let s;try{s=JSON.stringify(x)}catch{fail()}if(typeof s!=='string'||new TextEncoder().encode(s).length>max)fail()}
// Parse bounded raw UTF-8 before validation; JSON.parse alone silently accepts duplicate keys.
export function parseCheckinJson(raw,max=8192){
 if(!Number.isSafeInteger(max)||max<1||max>8192)fail();let s;if(typeof raw==='string'){if(!raw.isWellFormed())fail();s=raw}else if(raw instanceof Uint8Array){if(raw.byteLength>max)fail();try{s=new TextDecoder('utf-8',{fatal:true}).decode(raw)}catch{fail()}}else fail();
 if(new TextEncoder().encode(s).length>max)fail();let value;try{value=JSON.parse(s)}catch{fail()}
 const tokens=s.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)||[];let n=0;
 function walk(depth){if(depth>16)fail();const token=tokens[n++];if(token==='{'){const seen=new Set();if(tokens[n]==='}'){n++;return}while(true){const key=JSON.parse(tokens[n++]);if(seen.has(key)||['__proto__','constructor','prototype'].includes(key))fail();seen.add(key);if(tokens[n++]!==':')fail();walk(depth+1);const sep=tokens[n++];if(sep==='}')return;if(sep!==',')fail()}}else if(token==='['){if(tokens[n]===']'){n++;return}while(true){walk(depth+1);const sep=tokens[n++];if(sep===']')return;if(sep!==',')fail()}}else if(token===undefined)fail()}
 try{walk(0)}catch{fail()}if(n!==tokens.length)fail();return value;
}
const binding=['requestId','subjectId','roleId','registrationEpoch','taskRevision','grantId','grantRevision'];
export function validateCheckinRequest(x,now=Date.now()){
 exact(x,['schema',...binding,'issuedAt','expiresAt','idleMinutesBucket','preferences','context']);size(x,8192);
 if(x.schema!==SCHEMA||binding.slice(0,4).some(k=>!id(x[k]))||!id(x.grantId)||!positive(x.taskRevision)||!positive(x.grantRevision)||!uint(now)||!uint(x.issuedAt)||!uint(x.expiresAt)||x.issuedAt>now+5000||x.expiresAt<=now||x.expiresAt<=x.issuedAt||x.expiresAt-x.issuedAt>30000||![5,15,30,60,120,360,720,1440].includes(x.idleMinutesBucket))fail();
 exact(x.preferences,['proactivity','frequency','toneStyle']);const p=x.preferences;if(!Number.isFinite(p.proactivity)||p.proactivity<0||p.proactivity>1||!['low','standard','high'].includes(p.frequency)||!['gentle','neutral','playful'].includes(p.toneStyle))fail();
 // Phase 3A deliberately accepts no persona, memory or conversation fields.
 exact(x.context,[]);return structuredClone(x);
}
export function validateCheckinResponse(x,request,now=Date.now()){
 const r=validateCheckinRequest(request,now);const base=['schema',...binding,'expiresAt','status'];
 if(!plain(x)||!['generated','skip','denied'].includes(x.status))fail();
 exact(x,[...base,...(x.status==='generated'?['text','usage']:['code'])]);size(x,4096);
 if(x.schema!==SCHEMA||binding.some(k=>x[k]!==r[k])||!uint(x.expiresAt)||x.expiresAt<=now||x.expiresAt>r.expiresAt)fail();
 if(x.status==='generated'){
 if(typeof x.text!=='string'||!x.text.isWellFormed()||!x.text.trim()||[...x.text].length>100||/[<>\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(x.text))fail();
 exact(x.usage,['inputTokens','outputTokens','costMicroUsd']);if(!uint(x.usage.inputTokens)||!uint(x.usage.outputTokens)||(x.usage.costMicroUsd!==null&&!uint(x.usage.costMicroUsd)))fail();
 }else if(!(x.status==='skip'?['NO_MESSAGE','CANCELLED','EXPIRED']:['AUTH_DENIED','QUOTA_DENIED','INVALID_REQUEST']).includes(x.code))fail();
 return structuredClone(x);
}
