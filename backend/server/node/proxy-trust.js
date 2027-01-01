import {isIP} from 'node:net';

// Canonicalize IPv6 spellings as well as mapped IPv4 before source accounting.
// Scoped addresses are not suitable forwarding-chain identities.
export function normalizeIp(value){
 const raw=String(value||'').trim();
 if(raw.includes('%')||!isIP(raw))return raw;
 if(isIP(raw)===4)return raw;
 if(raw.toLowerCase().startsWith('::ffff:')&&isIP(raw.slice(7))===4)return raw.slice(7);
 const canonical=new URL('http://['+raw+']/').hostname.slice(1,-1);
 const mapped=/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(canonical);
 if(mapped){const a=parseInt(mapped[1],16),b=parseInt(mapped[2],16);return [a>>8,a&255,b>>8,b&255].join('.')}
 return canonical;
}
export function trustedProxyAddresses(list){
 const addresses=new Set();
 for(const raw of String(list||'').split(',')){
  const item=raw.trim();if(!item)continue;
  const ip=normalizeIp(item);
  // Explicit single addresses only. No surrounding network or wildcard may
  // silently become a proxy identity.
  if(!isIP(ip)||ip.includes('%')||ip==='0.0.0.0'||ip==='::')throw Error('TRUSTED_PROXY_IPS_INVALID');
  addresses.add(ip);
 }
 return Object.freeze([...addresses]);
}
export function trustedProxies(list){
 const exact=new Set(trustedProxyAddresses(list));
 return Object.freeze({size:exact.size,has:value=>exact.has(normalizeIp(value))});
}
export function clientIp(peer,forwardedHeader,trusted){
 const self=normalizeIp(peer)||'unknown';
 if(!trusted.has(self))return self;
 if(typeof forwardedHeader!=='string'||!forwardedHeader.trim())return null;
 const chain=forwardedHeader.split(',').map(normalizeIp);
 // Only a known direct proxy can establish a forwarding chain. Traverse trusted
 // suffixes from the right; never let untrusted entries farther left override
 // the actual boundary. Unknown or malformed trusted chains are rejected.
 for(let i=chain.length-1;i>=0;i--){
  if(chain[i].includes('%')||!isIP(chain[i])||chain[i]==='0.0.0.0'||chain[i]==='::')return null;
  if(!trusted.has(chain[i]))return chain[i];
 }
 return null;
}
