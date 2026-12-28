// Trusted in-process bootstrap only. The installer supplies an independently
// pinned verifier and the actual installed artifact. Never accept HTTP inputs.
import fs from 'node:fs';
import {siteGateConfig} from '../../src/site-gate.js';
import {isVerifiedOfficialRelease} from './release-proof.js';
import {initializeOwnerInstallationRecord,openOwnerInstallationRecord} from './owner-installation-record.js';
import {createOwnerHostComposition} from './owner-host-composition.js';
import {startServer} from './server.js';

const consumed=new WeakSet();
const required=()=>{throw Error('INSTALLER_APPROVAL_REQUIRED')};
export async function startInstalledOwner({
 mode,frame,file,dataDir,releaseVerifier,release,approvals,scopeHost,config,port=0,logger
}={}){
 const initialize=mode==='initialize';
 if(!initialize&&mode!=='resume')required();
 if(!frame||typeof frame!=='object'||consumed.has(frame))required();
 const {isOpen,resolveInstallerApproval,requestOwnerApproval,resolveOwnerApproval,
  resolveDeviceApproval,resolveDeviceCredentialApproval}=approvals??{};
 if(![isOpen,resolveInstallerApproval,requestOwnerApproval,resolveOwnerApproval,
   resolveDeviceApproval,resolveDeviceCredentialApproval].every(fn=>typeof fn==='function')||
   !['isOpen','resolveScopeApproval','hasCurrentScope','onAuthorityChange'].every(k=>typeof scopeHost?.[k]==='function'))required();
 const settings=Object.freeze({...config,AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false'});
 if(!siteGateConfig(settings)||settings.PUBLIC_ORIGIN||settings.ELYU_DEPLOYMENT_MODE==='true'||
    !Number.isInteger(port)||port<0||port>65535)required();
 const directory=fs.lstatSync(dataDir);
 if(!directory.isDirectory()||directory.uid!==process.getuid()||(directory.mode&0o077)||fs.realpathSync(dataDir)!==dataDir)required();
 consumed.add(frame);
 let live=true;
 const open=()=>{
  if(!live)return false;
  try{
   const current=fs.lstatSync(dataDir);
   if(current.dev===directory.dev&&current.ino===directory.ino&&
      current.uid===directory.uid&&!(current.mode&0o077)&&fs.realpathSync(dataDir)===dataDir&&
      isOpen()===true)return true;
  }catch{}
  live=false;
  return false;
 };
 if(!open()||scopeHost.isOpen()!==true)required();
 const verifiedRelease=await releaseVerifier.verifyOfficialRelease(release);
 if(!isVerifiedOfficialRelease(releaseVerifier,verifiedRelease)||consumed.has(verifiedRelease))throw Error('RELEASE_VERIFICATION_REQUIRED');
 consumed.add(verifiedRelease);
 if(!open()||scopeHost.isOpen()!==true)required();
 const proof={releaseVerifier,verifiedRelease};
 const attach=initialize?initializeOwnerInstallationRecord:openOwnerInstallationRecord;
 const record=attach({...proof,file,dataDir,frame,isOpen:open,resolveInstallerApproval});
 const binding=createOwnerHostComposition({...proof,isOpen:open,installationScope:record.scope,
   resolveInstallation:record.resolveInstallation,resolveInstallerApproval,requestOwnerApproval,
   resolveOwnerApproval,resolveDeviceApproval,resolveDeviceCredentialApproval});
 let app;
 try{
  app=await startServer({config:settings,host:'127.0.0.1',port,backendOnly:true,startScheduler:false,
    dataDir,logger,localOwnerHost:binding,localOwnerScopeHost:scopeHost});
  if(!record.resolveInstallation()||scopeHost.isOpen()!==true)required();
  const stop=app.close.bind(app);
  app.close=()=>{live=false;return stop()};
  app.server.once('close',()=>{live=false});
  return Object.freeze({binding,server:app});
 }catch(error){
  live=false;
  await app?.close();
  throw error;
 }
}
