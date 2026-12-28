import fs from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {Writable} from 'node:stream';
import {createInterface} from 'node:readline/promises';
import {settings} from './live/deepseek.mjs';

process.umask(0o077);
const home=homedir(),parent=join(home,'.config'),dir=join(parent,'elyu'),file=join(dir,'deepseek.env');
function ensureDir(path,privateDir){
 try{fs.mkdirSync(path,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
 const st=fs.lstatSync(path);
 if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&(privateDir?0o077:0o022))!==0)throw Error('DIRECTORY');
}
async function prompt(){
 const input=process.stdin;
 const rl=createInterface({input,terminal:true,historySize:0,output:new Writable({write(chunk,enc,done){done()}})});
 const cancel=new AbortController();
 rl.once('SIGINT',()=>cancel.abort());
 rl.once('close',()=>cancel.abort());
 try{
  process.stdout.write('粘贴 DeepSeek API Key 后回车（隐藏输入） ');
  return (await rl.question('',{signal:cancel.signal})).trim();
 }finally{rl.close();console.log()}
}
async function main(){
 if(process.platform!=='linux'||process.argv.length!==2||!process.stdin.isTTY||!process.stdout.isTTY){
  console.error('请在 Linux 私人终端执行 node backend/setup.mjs，不要附加密钥或使用管道。');
  process.exitCode=2;return;
 }
 ensureDir(parent,false);ensureDir(dir,true);
 if(fs.lstatSync(file,{throwIfNoEntry:false})){
  try{
   const {cap}=settings(file);
   console.log('配置已存在，原文件未改动。当前累计估算限额 '+(cap/1e6).toFixed(2)+' 元。');
  }catch{
   console.error('已有配置无法读取或格式不正确，未覆盖。请检查 ~/.config/elyu/deepseek.env 和权限。');
   process.exitCode=2;
  }
  return;
 }
 console.log('DeepSeek Flash · 本地累计估算限额 1.50 元 · 本次不联网');
 console.log('密钥将以明文保存在 ~/.config/elyu/deepseek.env，仅当前用户可读写。Ctrl+C 取消。');
 const key=await prompt();
 if(!key){console.log('已取消，未写入配置。');return}
 if(!/^[A-Za-z0-9._-]{12,256}$/.test(key)||key==='replace-this-value'){
  console.error('输入格式不符，未写入。请只粘贴密钥本身。');process.exitCode=2;return;
 }
 const tmp=join(dir,'.setup-'+randomUUID());
 const fd=fs.openSync(tmp,'wx',0o600);
 try{
  try{
   fs.writeFileSync(fd,'ELYU_LIVE=deepseek-flash\nELYU_LIMIT_FEN=150\nGROUP_DEEPSEEK_KEY='+key+'\n');
   fs.fsyncSync(fd);
  }finally{fs.closeSync(fd)}
  const parsed=settings(tmp);
  if(parsed.key!==key||parsed.cap!==1500000)throw Error('CONFIG');
  // Publish only if the destination is still absent. Never overwrite a concurrent setup.
  fs.linkSync(tmp,file);
 }finally{fs.unlinkSync(tmp)}
 console.log('配置已保存。已检查本地格式，未验证余额或调用权限。');
}
try{await main()}catch(e){
 if(e.name==='AbortError'){console.log('已取消，未写入配置。');process.exitCode=130}
 else{console.error('未能确认保存，请检查配置目录、文件权限和剩余空间。原有配置不会被覆盖。');process.exitCode=1}
}
