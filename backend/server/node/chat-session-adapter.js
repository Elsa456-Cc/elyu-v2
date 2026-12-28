import {createHash,randomBytes} from 'node:crypto';
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const valid=x=>typeof x==='string'&&/^dev1_[A-Za-z0-9_-]{43}$/.test(x);
const validGrant=x=>typeof x==='string'&&/^chat1_[A-Za-z0-9_-]{43}$/.test(x);
const hash=x=>createHash('sha256').update(x).digest('hex');
const tuple=v=>[v?.owner,v?.deployment,v?.device].every(id)?[v.owner,v.deployment,v.device]:null;
// Shared record operations. The caller must already hold the authorized
// transaction. A record is only a short-lived device lease, never a chat grant.
export function deploymentSessionRecords(sql){
 const q=(text,...args)=>sql.exec(text,...args).toArray();
 const exists=()=>!!q("SELECT name FROM sqlite_master WHERE type='table' AND name='app_device_sessions'")[0];
 const declare=()=>q('CREATE TABLE IF NOT EXISTS app_device_sessions(digest TEXT PRIMARY KEY,owner TEXT NOT NULL,deployment TEXT NOT NULL,device TEXT NOT NULL,expires INTEGER NOT NULL)');
 return Object.freeze({
  declare,
  issue(binding,t){const b=tuple(binding);if(!b||!Number.isSafeInteger(t)||t<=0||t>Number.MAX_SAFE_INTEGER-300_000)return null;
   declare();const token='dev1_'+randomBytes(32).toString('base64url');
   q('DELETE FROM app_device_sessions WHERE expires<=?',t);
   q('DELETE FROM app_device_sessions WHERE owner=? AND deployment=? AND device=?',...b);
   q('INSERT INTO app_device_sessions SELECT ?,?,?,?,? WHERE (SELECT count(*) FROM app_device_sessions)<1000',hash(token),...b,t+300_000);
   if(q('SELECT changes() n')[0].n!==1)throw Error('SESSION_CAPACITY');
   return token;
  },
  revoke(binding){const b=tuple(binding);if(!b)return false;
   if(exists()){q('DELETE FROM app_device_sessions WHERE owner=? AND deployment=? AND device=?',...b);
    if(q('SELECT count(*) n FROM app_device_sessions WHERE owner=? AND deployment=? AND device=?',...b)[0]?.n!==0)throw Error('SESSION_REVOCATION_UNAVAILABLE')}
   return true;
  },
  revokeOwner(owner,deployment){if(!id(owner)||!id(deployment))return false;
   if(exists()){q('DELETE FROM app_device_sessions WHERE owner=? AND deployment=?',owner,deployment);
    if(q('SELECT count(*) n FROM app_device_sessions WHERE owner=? AND deployment=?',owner,deployment)[0]?.n!==0)throw Error('SESSION_REVOCATION_UNAVAILABLE')}
   return true;
  },
  // Only an approved device-status transaction may terminally observe expiry.
  // Generic authentication readers remain read-only.
  observeSelected(binding,token,t){const b=tuple(binding);if(!b||!valid(token)||!Number.isSafeInteger(t)||t<=0||!exists())return null;
   const session=hash(token);
   const r=q('SELECT owner,deployment,device,expires FROM app_device_sessions WHERE digest=? AND owner=? AND deployment=? AND device=?',session,...b)[0];
   if(!tuple(r)||!Number.isSafeInteger(r.expires))return null;
   if(r.expires<=t){
    q('DELETE FROM app_device_sessions WHERE digest=? AND owner=? AND deployment=? AND device=? AND expires=?',session,...b,r.expires);
    if(q('SELECT changes() n')[0]?.n!==1||q('SELECT digest FROM app_device_sessions WHERE digest=?',session)[0])throw Error('SESSION_EXPIRY_UNAVAILABLE');
    return null;
   }
   return {owner:r.owner,deployment:r.deployment,device:r.device,session};
  },
  authenticate(token,t){if(!valid(token)||!Number.isSafeInteger(t)||t<=0||!exists())return null;
   const session=hash(token);const r=q('SELECT owner,deployment,device FROM app_device_sessions WHERE digest=? AND expires>?',session,t)[0];
   return tuple(r)?{...r,session}:null;
  }
 });
}
export function createDeploymentSessions(store,{now=Date.now}={}){
 const records=deploymentSessionRecords(store.sql);records.declare();
 const tx=fn=>{try{return store.transactionSync(fn)}catch{return null}};
 return Object.freeze({
  issueOnlyAfterTrustedPairing(identity){return tx(()=>records.issue(identity,now()))},
  revokeOnlyForTrustedOwner(identity){return tx(()=>records.revoke(identity))===true},
  authenticate(token){try{return records.authenticate(token,now())}catch{return null}}
 });
}
export function createTrustedChatSessionAdapter({sessions,roleFence}){
 if(typeof sessions?.authenticate!=='function'||typeof roleFence?.resolveTrusted!=='function')throw Error('TRUSTED_SESSION_AUTHORITY_REQUIRED');
 const requests=new WeakMap();
 return Object.freeze({
  frameForRequest(request){if(!(request instanceof Request))return null;
   const token=request.headers.get('X-ELYU-Session'),grant=request.headers.get('X-ELYU-Chat-Grant');
   if(!valid(token)||!validGrant(grant))return null;
   const frame=Object.freeze({});requests.set(frame,{token,grant});return frame;},
  resolve(frame,target){try{const r=requests.get(frame);if(!r||!id(target?.role)||!id(target?.conversation))return null;
   const session=sessions.authenticate(r.token);if(!session)return null;
   const approved=roleFence.resolveTrusted({owner:session.owner,deployment:session.deployment,device:session.device,deviceSession:session.session,role:target.role,session:target.conversation},r.grant);
   return approved;
  }catch{return null}}
 });
}
