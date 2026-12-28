// Local privacy/credential heuristics. No moderation or autonomous decision policy.
export const LABELS=Object.freeze(Object.fromEntries([
 ['private_key','私钥'],['api_key','API密钥'],['password','密码或验证码'],
 ['identity','身份证号码'],['bank_card','可能的银行卡号'],['phone','手机号'],['email','邮箱']
]));
const luhn=s=>{let n=0;for(let i=s.length-1,j=0;i>=0;i--,j++){let v=+s[i];if(j%2&& (v*=2)>9)v-=9;n+=v}return n%10===0};
function idCard(s){const w=[7,9,10,5,8,4,2,1,6,3,7,9,10,5,8,4,2];return /^\d{17}[\dX]$/i.test(s)&&'10X98765432'[s.slice(0,17).split('').reduce((sum,c,i)=>sum+(+c)*w[i],0)%11]===s[17].toUpperCase()}
export function scanSensitive(text){
 if(typeof text!=='string'||text.length>300000)throw Error('SENSITIVE_SCAN_LIMIT');
 const s=text.normalize('NFKC'),found=[];const add=(type,severity)=>{if(!found.some(x=>x.type===type))found.push(Object.freeze({type,severity,label:LABELS[type]}))};
 const checks=[['private_key','block',/-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/],['api_key','block',/\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b|\bAKIA[A-Z0-9]{16}\b|\bgh[pousr]_[A-Za-z0-9]{24,}\b/],['api_key','block',/(?:api[_ -]?key|access[_ -]?token|authorization|密钥)\s*["']?\s*[:=：]\s*["']?(?:Bearer\s+)?[A-Za-z0-9_+\/.=-]{20,}/i],['password','block',/(?:password|密码|验证码|otp)\s*["']?\s*[:=：]\s*["']?[^\s"',;{}]{4,128}/i],['phone','warn',/(?:^|\D)(?:\+?86[ -]?)?1[3-9]\d{9}(?!\d)/],['email','warn',/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9.-]*[A-Z0-9])?\.[A-Z]{2,63}/i]];
 for(const [type,severity,re]of checks)if(re.test(s))add(type,severity);
 for(const m of s.matchAll(/(?<!\d)\d{17}[\dXx](?!\d)/g))if(idCard(m[0]))add('identity','block');
 for(const m of s.matchAll(/(?<!\d)\d{16,19}(?!\d)/g))if(!/^(\d)\1+$/.test(m[0])&&luhn(m[0]))add('bank_card','block');
 return Object.freeze(found);
}
export function inspectPayload(value){let strings=[],total=0,nodes=0;function visit(v,depth){if(++nodes>15000||depth>24)throw Error('SENSITIVE_SCAN_LIMIT');if(typeof v==='string'){if(/^data:(?:image|audio)\//i.test(v))return;total+=v.length;if(total>300000)throw Error('SENSITIVE_SCAN_LIMIT');strings.push(v)}else if(Array.isArray(v)){for(const x of v)visit(x,depth+1)}else if(v&&typeof v==='object'){for(const [k,x]of Object.entries(v)){if(/^(?:image|audio|image_url|input_audio)$/i.test(k)&&x&&typeof x==='object')continue;if(typeof x==='string'&&/^(?:password|otp|api[_-]?key|access[_-]?token|authorization|密码|验证码|密钥)$/i.test(k))visit(k+': '+x,depth+1);else visit(x,depth+1)}}}visit(value,0);return scanSensitive(strings.join('\n'))}
// 一条较早的聊天里有密钥、卡号等会被拦的内容时，只把那一条换成占位说明，不让之后每次聊天都整段被拒。
// 正在发的最后一条（keepLast）不动：交给 assertNoHighRisk 拦下并提示用户自己删。人设、记忆等其他字段也不动。
export const REDACTED_HISTORY='（这条较早的消息里有疑似密钥、密码、证件号或卡号，发送前已隐去；原消息还在本机。）';
export function redactHistory(payload,{keepLast=true}={}){
 if(!payload||typeof payload!=='object'||!Array.isArray(payload.history))return {payload,redacted:0};
 let redacted=0;const last=payload.history.length-1;
 const history=payload.history.map((m,i)=>{if((keepLast&&i===last)||!m||typeof m.content!=='string')return m;let found;try{found=scanSensitive(m.content)}catch{return m}if(!found.some(x=>x.severity==='block'))return m;redacted++;return {...m,content:REDACTED_HISTORY}});
 return redacted?{payload:{...payload,history},redacted}:{payload,redacted:0};
}
export class SensitiveDataError extends Error{constructor(code='SENSITIVE_DATA_BLOCKED'){super(code==='SENSITIVE_DATA_BLOCKED'?'检测到密钥、凭据或高风险个人信息，请先移除后再发送。':'敏感信息检查未完成，尚未发送，请缩短内容后重试。');this.name='SensitiveDataError';this.code=code}}
export function assertNoHighRisk(payload){let f;try{f=inspectPayload(payload)}catch{throw new SensitiveDataError('SENSITIVE_SCAN_FAILED')}if(f.some(x=>x.severity==='block'))throw new SensitiveDataError();return f}
