import fs from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {Writable} from 'node:stream';
import {createInterface} from 'node:readline/promises';
import {createRuntime} from './server/node/runtime.js';

const command=process.argv[2];
const usage='node owner.mjs init | check | recover | replace-code | confirm | logout-all';
if(process.argv.length!==3||!['init','check','recover','replace-code','confirm','logout-all'].includes(command)){
 console.log(usage);
 process.exit(command==='--help'?0:2);
}
if(!process.stdin.isTTY||!process.stdout.isTTY||process.platform!=='linux'){
 console.error('请在 Linux 私人交互终端执行，不接受管道或输出重定向。');process.exit(2);
}
process.umask(0o077);
const rl=createInterface({input:process.stdin,output:new Writable({write(_,enc,cb){cb()}}),terminal:true,historySize:0});
rl.on('SIGINT',()=>rl.close());
const ask=async text=>{
 process.stdout.write(text+'（隐藏输入） ');
 try{return await rl.question('')}finally{console.log()}
};
const stop=message=>{throw Object.assign(new Error(),{notice:message})};
const root=join(homedir(),'.elyu-selfhost'),dataDir=join(root,'data'),file=join(root,'scope.json');
const enrolled=join(root,'enrolled');
function privatePath(path,directory){
 const st=fs.lstatSync(path);
 if(st.uid!==process.getuid()||(st.mode&0o077)||(directory?!st.isDirectory():!st.isFile()||st.nlink!==1)||fs.realpathSync(path)!==path)
  stop('请核对本机目录所有者与私有权限。');
}
function installation(){
 if(command==='init'&&!fs.existsSync(root)){
  fs.mkdirSync(root,{mode:0o700});
  privatePath(root,true);
  fs.writeFileSync(file,JSON.stringify({domainId:randomUUID(),deploymentId:randomUUID(),roleId:'default'}),{flag:'wx',mode:0o600});
  fs.mkdirSync(dataDir,{mode:0o700});
 }
 if(!fs.existsSync(root))stop('尚未初始化，请先执行 node owner.mjs init。');
 privatePath(root,true);privatePath(file,false);privatePath(dataDir,true);
 if(command==='init'&&fs.existsSync(enrolled))stop('无法再次初始化。请使用 check 核对账户。');
 const scope=JSON.parse(fs.readFileSync(file,'utf8'));
 if(scope.roleId!=='default'||Object.keys(scope).length!==3||![scope.domainId,scope.deploymentId].every(v=>typeof v==='string'&&/^[a-f0-9-]{36}$/.test(v)))
  stop('安装信息不完整，请检查备份。');
 if(command!=='init'&&!fs.existsSync(join(dataDir,'owner-domain.sqlite')))stop('尚未完成账户认领。');
 return Object.freeze(scope);
}
async function newPassword(){
 const pw=await ask('新口令 15–128 字符');
 if([...pw.normalize('NFC')].length<15||[...pw.normalize('NFC')].length>128||pw!==await ask('重复口令'))stop('长度不符或两次输入不一致，未提交。');
 return pw;
}
async function main(){
 const scope=installation();
 const admin=Object.freeze({});
 let grant,active=true;
 const runtime=createRuntime({AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false'},{
  dataDir,enableLocalOwnerClaimCodes:true,enableLocalOwnerRecoveryCodes:true,enableLocalProductSessions:true,
  resolveLocalAdministrator:(frame,action,intent)=>active&&command==='init'&&frame===admin&&action==='start'&&intent===null?scope:null,
  resolveLocalOwnerHandoff:(frame,action,intent)=>active&&grant&&grant.frame===frame&&grant.action===action&&grant.intent===intent?scope:null
 });
 const account=runtime.localProductOwnerAccount;
 async function call(action,intent,...args){
  const frame=Object.freeze({});
  grant={frame,action,intent};
  try{return await account[action](frame,...args)}finally{grant=null}
 }
 try{
  let result,password;
  if(command==='init'){
   const pending=account.start(admin);
   if(!pending.claimCode)stop('无法再次初始化。已有账户请用 check，未完成安装请核对数据。');
   console.log('本机认领码（15 分钟内有效，仅本次进程） '+pending.claimCode);
   const code=await ask('输入认领码');
   password=await newPassword();
   result=await call('confirmRegistration',pending.intent,pending.intent,password,password,code);
  }else if(command==='recover'){
   const code=await ask('原恢复码');
   password=await newPassword();
   result=await call('recoverAccount',null,code,password,password);
  }else{
   password=await ask('账户口令');
   if(command==='logout-all'){
    if(await ask('将注销此账户的全部会话，输入 LOGOUT 继续')!=='LOGOUT')stop('已取消。');
    const closed=await call('logoutAll',null,password);
    if(closed.status!=='SESSION_CLOSED')stop('未能确认注销。');
    console.log('全部账户会话已注销。');return;
   }
   if(command==='check'){
    const login=await call('signIn',null,password);
    if(!login.sessionToken)stop('登录未通过。');
    const logout=await call('logout',null,login.sessionToken);
    if(logout.status!=='SESSION_CLOSED')stop('登录成功，注销状态待核对。');
    console.log('登录验证成功，已注销。',login.recoverySaveStatus==='SAVED_CONFIRMED'?'恢复码已确认。':'恢复码待确认。');
    return;
   }
   if(command==='replace-code'){
    if(await ask('旧码将失效，输入 REPLACE 继续')!=='REPLACE')stop('已取消。');
    result=await call('replaceRecoveryCode',null,password);
   }
  }
  if(command!=='confirm'){
   if(!result?.recoveryCode)stop('操作未确认，请用 check 核对，勿删除数据。');
   if(command==='init')fs.writeFileSync(enrolled,'1\n',{flag:'wx',mode:0o600});
   console.log('账户已写入，请私下保存新恢复码 '+result.recoveryCode);
  }
  const code=await ask('输入已保存的新恢复码');
  const saved=await call('confirmRecoverySaved',null,password,code);
  if(saved.recoverySaveStatus!=='SAVED_CONFIRMED')stop('未确认保存。账户已存在，可用 confirm 重试或 replace-code 换码。');
  console.log('恢复码已确认。');
 }finally{active=false;await runtime.close()}
}
try{await main()}catch(e){console.error(e.notice??'操作中止，请核对本机权限、安装记录和账户状态。');process.exitCode=1}finally{rl.close()}
