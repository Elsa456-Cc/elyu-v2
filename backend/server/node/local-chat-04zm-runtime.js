import {realpathSync,mkdirSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {SqliteStorage} from './sqlite.js';
import {acquireInstanceLock} from './instance-lock.js';
import {createLocalChat04zm} from './local-chat-04zm.js';
const scope=JSON.stringify(['local-fixture','fixture-owner','lin','one']);
export function startLocalChat04zm({directory,factory=createLocalChat04zm,...options}){
 mkdirSync(directory,{recursive:true,mode:0o700});const root=realpathSync(directory);
 for(const name of ['instance-lock.sqlite','fixture.sqlite']){try{const st=lstatSync(join(root,name));if(!st.isFile()||st.nlink!==1)throw Error('UNSAFE_LOCAL_DB_PATH')}catch(e){if(e.code!=='ENOENT')throw e}}
 const release=acquireInstanceLock(root);let store;
 try{
  store=new SqliteStorage(join(root,'fixture.sqlite'));
  const adapter=factory({...options,store,acquireEpoch(){
   return store.transactionSync(()=>{
    store.sql.exec('CREATE TABLE IF NOT EXISTS local_04zm_boot(slot INTEGER PRIMARY KEY CHECK(slot=1), epoch INTEGER NOT NULL CHECK(epoch>0)) STRICT');
    const before=store.sql.exec('SELECT epoch FROM local_04zm_boot WHERE slot=1').toArray()[0]?.epoch??0;
    if(!Number.isSafeInteger(before)||before<0||before===Number.MAX_SAFE_INTEGER)throw Error('INVALID_FIXTURE_EPOCH');
    const mine=before+1;
    store.sql.exec('INSERT INTO local_04zm_boot VALUES(1,?) ON CONFLICT(slot) DO UPDATE SET epoch=excluded.epoch',mine);
    store.sql.exec("UPDATE chat_budget_ops SET state='unknown' WHERE scope=? AND state='pending'",scope);
    return Object.freeze({epoch:mine,current:()=>store.sql.exec('SELECT epoch FROM local_04zm_boot WHERE slot=1').toArray()[0]?.epoch===mine});
   });
  }});
  let closed;return Object.freeze({adapter,close(){return closed??=(async()=>{try{await adapter.drain()}finally{try{store.close()}finally{release()}}})();}});
 }catch(error){try{store?.close()}finally{release()}throw error}
}
