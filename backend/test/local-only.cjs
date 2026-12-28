// Review-only loopback transport, no external network or provider keys.
const deny=()=>{throw Error('REVIEW_EXTERNAL_NETWORK_DISABLED')};
const local=h=>['127.0.0.1','::1','[::1]','localhost'].includes(h);
const nativeFetch=global.fetch;global.fetch=(input,init)=>{const u=new URL(typeof input==='string'||input instanceof URL?String(input):input.url);if(!['http:','https:'].includes(u.protocol)||!local(u.hostname)||u.username||u.password)return deny();return nativeFetch(input,{...init,redirect:'error'})};
const net=require('node:net'),connect=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args){const o=Array.isArray(args[0])?args[0][0]:args[0];if(!o||typeof o!=='object'||!local(o.host)||o.path)return deny();return connect.apply(this,args)};
const dns=require('node:dns'),lookup=dns.lookup;dns.lookup=(name,...args)=>local(name)?lookup(name==='localhost'?'127.0.0.1':name,...args):deny();dns.resolve=deny;const promises=require('node:dns/promises'),plook=promises.lookup;promises.resolve=deny;promises.lookup=(name,...args)=>local(name)?plook(name==='localhost'?'127.0.0.1':name,...args):deny();require('node:dgram').createSocket=deny;
