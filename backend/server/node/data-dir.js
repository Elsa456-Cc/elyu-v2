// Node 直接部署的数据目录：没设 DATA_DIR 时，默认放在程序目录外面，替换程序目录（升级）不会把数据一起删掉。
//   Linux：$XDG_DATA_HOME/elyu，没设就是 ~/.local/share/elyu
//   macOS：~/Library/Application Support/Elyu
//   Windows：%LOCALAPPDATA%\Elyu
// 以前的版本默认放在程序目录里的 server/node/data。那里有数据、新位置还没有时：先拿到旧目录的实例锁（确认没有别的进程在用），
// 把整个目录复制到新位置，逐个核对内容哈希，再改用新位置。旧目录原样保留，从不删除。
// 复制失败或无家目录时保留旧目录；旧目录被其他进程持有时暂停启动。
// DATA_DIR 指向程序目录里的 server/node/data（旧示例配置照抄的写法）也按没设置处理。
// Docker 部署固定 DATA_DIR=/data，不走这里。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {acquireInstanceLock} from './instance-lock.js';

const SKIP = /^instance-lock\.sqlite(?:-(?:journal|wal|shm))?$/;
const MIGRATED = '.elyu-node-data-migration-v1';

export function defaultDataDir({platform = process.platform, env = process.env, home} = {}) {
  let h = home;
  if (h === undefined) { try { h = os.homedir(); } catch { h = ''; } }
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || (h ? path.join(h, 'AppData', 'Local') : '');
    return base ? path.join(base, 'Elyu') : null;
  }
  const xdg=platform!=='darwin'&&path.isAbsolute(env.XDG_DATA_HOME||'')?env.XDG_DATA_HOME:null;
  if (!h && !xdg) return null;
  if (platform === 'darwin') return path.join(h, 'Library', 'Application Support', 'Elyu');
  return path.join(xdg || path.join(h, '.local', 'share'), 'elyu');
}

function hasData(dir) {
  try { return fs.readdirSync(dir).some(name => !SKIP.test(name) && name !== MIGRATED); }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

function fileHash(file) {
  const fd=fs.openSync(file,'r'), hash=createHash('sha256'), chunk=Buffer.alloc(64*1024);
  try { for(let n;(n=fs.readSync(fd,chunk,0,chunk.length,null));)hash.update(chunk.subarray(0,n)); }
  finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
const fingerprint=rows=>createHash('sha256').update(JSON.stringify(rows)).digest('hex');
function listFiles(root, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, rel), {withFileTypes: true})) {
    if (!rel && (SKIP.test(entry.name) || entry.name === MIGRATED)) continue;
    const r = path.join(rel, entry.name);
    if (entry.isDirectory()){out.push([r,'directory']);for(const item of listFiles(root,r))out.push(item);}
    else if (entry.isFile()) out.push([r,fileHash(path.join(root,r))]);
    else throw Error('DATA_DIR_UNSUPPORTED_ENTRY');
  }
  return out.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
}

// 返回 {dir, note}；note 是要打印到日志的一句话（没有就是 null）。
export function resolveDataDir({configured, programDataDir, platform, env, home, lock = acquireInstanceLock} = {}) {
  const legacy = path.resolve(programDataDir);
  // 旧的示例配置写的是 DATA_DIR=./server/node/data，照抄的自部署者等于没选位置；这种情况按没设置处理，走下面的默认位置和搬迁。
  if (configured && path.resolve(configured) !== legacy) return {dir: path.resolve(configured), note: null};
  const target = defaultDataDir({platform, env, home});
  const keepLegacy = why => ({dir: legacy, note: `数据目录：继续使用程序目录里的 ${legacy}（${why}）。替换或删除程序目录会把数据一起删掉：停止服务后把这个目录复制到程序目录外，再设置 DATA_DIR 指向新位置。`});
  if (!target) return hasData(legacy) ? keepLegacy('找不到用户数据目录') : {dir: legacy, note: `数据目录：${legacy}（找不到用户数据目录）。建议设置 DATA_DIR 到程序目录外。`};
  if (hasData(target)) {
    if (!hasData(legacy)) return {dir:target,note:null};
    let stamp;
    let targetFiles;
    try { stamp=JSON.parse(fs.readFileSync(path.join(target,MIGRATED),'utf8')); }
    catch(e) { if(e.code&&e.code!=='ENOENT')throw e; }
    if(stamp?.source!==legacy||stamp.sourceFingerprint!==fingerprint(listFiles(legacy))||!Array.isArray(stamp.required)||!stamp.required.every(r=>(targetFiles??=new Set(listFiles(target).map(row=>row[0]))).has(r)))throw Object.assign(Error('DATA_DIR_AMBIGUOUS'),{code:'DATA_DIR_AMBIGUOUS'});
    return {dir:target,note:`数据目录：${target}。旧目录仍保留，本次不再使用；请核对现有数据。`};
  }
  if (!hasData(legacy)) {
    fs.mkdirSync(target, {recursive: true, mode:0o700});
    return {dir: target, note: `数据目录：${target}（新建）。如果以前的服务器数据在旧程序目录的 server/node/data，停止服务后把它整个复制到这里再启动。`};
  }
  // 旧位置有数据、新位置没有：搬过去
  const release=lock(legacy);
  let stageDir;
  try {
    fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
    const before=JSON.stringify(listFiles(legacy));
    stageDir=fs.mkdtempSync(target+'.moving-');
    const staging=path.join(stageDir,'data');
    fs.cpSync(legacy,staging,{recursive:true,errorOnExist:true,force:false,filter:src=>!(path.dirname(src)===legacy&&(SKIP.test(path.basename(src))||path.basename(src)===MIGRATED))});
    if(before!==JSON.stringify(listFiles(staging))||before!==JSON.stringify(listFiles(legacy)))throw Error('COPY_MISMATCH');
    fs.writeFileSync(path.join(staging,MIGRATED),JSON.stringify({source:legacy,sourceFingerprint:fingerprint(JSON.parse(before)),required:JSON.parse(before).filter(([name,kind])=>kind!=='directory'&&!/[-](?:journal|wal|shm)$/.test(name)).map(([name])=>name)}),{flag:'wx',mode:0o600});
    fs.chmodSync(staging,0o700);
    fs.renameSync(staging,target);
    try{fs.rmdirSync(stageDir)}catch{}
  } catch(e) {
    try {if(stageDir)fs.rmSync(stageDir,{recursive:true,force:true});} catch {}
    if(e?.code==='ENOTDIR')throw e;
    if(hasData(target))throw Object.assign(Error('DATA_DIR_AMBIGUOUS'),{code:'DATA_DIR_AMBIGUOUS'});
    return keepLegacy('复制到 ' + target + ' 没有成功');
  } finally { try{release();}catch{} }
  return {dir: target, note: `数据目录：已把程序目录里的 ${legacy} 复制到 ${target}，以后用新位置。旧目录原样保留没有删除；请核对新目录实际数据。`};
}
