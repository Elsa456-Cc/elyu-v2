// HTTP boundaries must never copy arbitrary native, database or dependency
// exception text to clients. Only exact application-authored messages may pass.
// No loose prefix/pattern matches against arbitrary exception content.
export function allowedMessage(error, messages, fallback){
 try{
  const message=typeof error?.message==='string'?error.message:null;
  return messages.find(value=>value===message)??fallback;
 }catch{return fallback}
}
export const SUBSCRIPTION_ERRORS=Object.freeze([
 '订阅数据无效','推送地址无效','推送地址格式错误','推送地址必须是标准 HTTPS',
 '不支持的推送服务地址','推送加密密钥无效',
]);
export const PUSH_CONFIG_ERRORS=Object.freeze([
 '推送未配置VAPID密钥','服务端VAPID配置不合法','服务端VAPID联系地址未配置',
]);
export const PUSH_ERRORS=Object.freeze([
 '不合法的订阅密钥','推送文本过长','不支持的推送服务端点',
 '推送服务返回 0',
 ...Array.from({length:500},(_,i)=>'推送服务返回 '+(100+i)),
]);
export const SENSITIVE_ERRORS=Object.freeze([
 '检测到密钥、凭据或高风险个人信息，请先移除后再发送。',
 '敏感信息检查未完成，尚未发送，请缩短内容后重试。',
]);
