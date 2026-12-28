// Ordinary access-control state; never contains official intent or moderation policies.
const tools=['weather','search','summary'];
const role=x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(x);
async function hash(value){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))].map(n=>n.toString(16).padStart(2,'0')).join('')}
const failure=()=>{throw Error('TOOL_PERMISSION_DENIED')};
const conflict=()=>{throw Error('TOOL_PERMISSION_CONFLICT')};
const keyFormat=/^[a-f0-9]{64}$/;
const mint=()=>crypto.randomUUID()+crypto.randomUUID();
// One independent, deployment-provisioned key per owner. No legacy fallback.
export function ownerKeys(env){
 let keys;
 try{keys=JSON.parse(env.TOOL_OWNER_KEYS||'[]')}catch{return []}
 if(!Array.isArray(keys)||keys.length>1000||new Set(keys).size!==keys.length)return [];
 const other=Object.entries(env).filter(([k,v])=>k!=='TOOL_OWNER_KEYS'&&typeof v==='string').map(([,v])=>v);
 if(keys.some(k=>typeof k!=='string'||!keyFormat.test(k)||other.includes(k)))return [];
 return keys;
}
export class ToolPermissions {
 constructor(sql,clock=()=>Date.now(),env={}){
  this.sql=sql;this.clock=clock;
  this.allowed=Promise.all(ownerKeys(env).map(hash)).then(keys=>new Set(keys));
  // Separate namespace. Old token_hash values cannot become owner or execution credentials.
  sql.exec('CREATE TABLE IF NOT EXISTS tool_accounts_v2 (id TEXT PRIMARY KEY, owner_hash TEXT UNIQUE NOT NULL, execution_hash TEXT NOT NULL, issued INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL, grants TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS tool_calls (id TEXT PRIMARY KEY, owner TEXT NOT NULL, created_at INTEGER NOT NULL)');
  sql.exec('CREATE TRIGGER IF NOT EXISTS tool_account_cleanup_v2 AFTER DELETE ON tool_accounts_v2 BEGIN DELETE FROM tool_calls WHERE owner=OLD.id; END');
 }
 async ownerHash(key){
  if(typeof key!=='string'||!keyFormat.test(key))return failure();
  const digest=await hash(key);
  if(!(await this.allowed).has(digest))return failure();
  return digest;
 }
 async register(key){
  const owner=await this.ownerHash(key),id=crypto.randomUUID(),token=mint(),digest=await hash(token);
  this.sql.exec('INSERT OR IGNORE INTO tool_accounts_v2 (id,owner_hash,execution_hash,revision,grants,updated_at) VALUES (?,?,?,0,?,?)',id,owner,digest,'[]',this.clock());
  this.changed();
  return {id,token,revision:0};
 }
 changed(){if(this.sql.exec('SELECT changes() AS n').toArray()[0].n!==1)conflict()}
 async status(key){
  const owner=await this.ownerHash(key);
  return this.sql.exec('SELECT id,revision,issued FROM tool_accounts_v2 WHERE owner_hash=?',owner).toArray()[0]||{id:null,revision:0};
 }
 async target(key,body){
  const owner=await this.ownerHash(key);
  if(!role(body?.id)||!Number.isSafeInteger(body.revision)||body.revision<0)return failure();
  return [body.id,owner,body.revision];
 }
 async rotate(key,body,beforeMutation){
  const binding=await this.target(key,body),token=mint(),digest=await hash(token);
  beforeMutation?.();this.sql.exec('UPDATE tool_accounts_v2 SET execution_hash=?,issued=revision+1,revision=revision+1,updated_at=? WHERE id=? AND owner_hash=? AND revision=?',digest,this.clock(),...binding);
  this.changed();return {id:binding[0],token,revision:binding[2]+1};
 }
 async revoke(key,body,beforeMutation){
  const binding=await this.target(key,body);
  beforeMutation?.();this.sql.exec('DELETE FROM tool_accounts_v2 WHERE id=? AND owner_hash=? AND revision=?',...binding);
  this.changed();return {revoked:true};
 }
 async update(key,body,beforeMutation){
  const binding=await this.target(key,body);
  if(!body||!Number.isSafeInteger(body.revision)||!Array.isArray(body.grants)||body.grants.length>300||Object.keys(body).some(k=>!['id','revision','grants'].includes(k)))return failure();const seen=new Set();for(const g of body.grants){if(!g||Object.keys(g).some(k=>!['tool','roleId','enabled','ai'].includes(k))||!tools.includes(g.tool)||!role(g.roleId)||typeof g.enabled!=='boolean'||typeof g.ai!=='boolean')return failure();const k=g.tool+':'+g.roleId;if(seen.has(k))return failure();seen.add(k)}
  beforeMutation?.();this.sql.exec('UPDATE tool_accounts_v2 SET grants=?,revision=revision+1,updated_at=? WHERE id=? AND owner_hash=? AND revision=?',JSON.stringify(body.grants),this.clock(),...binding);
  this.changed();return {revision:binding[2]+1};
 }
 async execution(auth){
  if(typeof auth!=='string'||auth.length>120)return failure();
  const [id,token,...extra]=auth.split('.');
  if(extra.length||!role(id)||!token)return failure();
  const digest=await hash(token),allowed=await this.allowed;
  const row=this.sql.exec('SELECT * FROM tool_accounts_v2 WHERE id=? AND execution_hash=?',id,digest).toArray()[0];
  if(!row||!allowed.has(row.owner_hash))return failure();
  return row;
 }
 async check(auth,call,revision){
  const r=await this.execution(auth);
  if(!call||!tools.includes(call.tool)||!role(call.roleId)||typeof call.byAI!=='boolean'||!role(call.requestId)||Object.keys(call).some(k=>!['tool','roleId','byAI','requestId'].includes(k)))return failure();const g=JSON.parse(r.grants).find(g=>g.tool===call.tool&&g.roleId===call.roleId);if(!g?.enabled||(call.byAI&&!g.ai)||(revision!==undefined&&revision!==r.revision))return failure();return {id:r.id,revision:r.revision};}
 async begin(auth,call){const r=await this.check(auth,call);const id=r.id+':'+call.requestId;this.sql.exec('DELETE FROM tool_calls WHERE created_at<?',this.clock()-7*86400000);this.sql.exec('INSERT OR IGNORE INTO tool_calls SELECT ?,?,? WHERE (SELECT COUNT(*) FROM tool_calls)<100000',id,r.id,this.clock());if(this.sql.exec('SELECT changes() AS n').toArray()[0].n!==1){if(this.sql.exec('SELECT 1 AS n FROM tool_calls WHERE id=?',id).toArray().length)throw Error('TOOL_DUPLICATE_REQUEST');throw Error('TOOL_PERMISSION_CAPACITY')}return r;}
}
