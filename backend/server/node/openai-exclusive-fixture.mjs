import {lstatSync,mkdirSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {SqliteStorage} from './sqlite.js';
import {acquireInstanceLock} from './instance-lock.js';
const OWNED=new WeakMap();
// Internal fixture only. The same canonical directory and ledger filename must
// be used by every attempt and every boot; no choose-your-own lock/database pair.
export function openExclusiveOpenAIFixture(directory){
 mkdirSync(directory,{recursive:true,mode:0o700});
 const root=realpathSync(directory);
 for(const f of ['instance-lock.sqlite','fixture.sqlite','fixture.sqlite-wal','fixture.sqlite-shm']){
  try{const info=lstatSync(join(root,f));if(!info.isFile()||info.nlink!==1)throw Error('UNSAFE_FIXTURE_LEDGER_PATH');}
  catch(e){if(e.code!=='ENOENT')throw e;}
 }
 const release=acquireInstanceLock(root);
 let store;
 try{
  store=new SqliteStorage(join(root,'fixture.sqlite'));
  const epoch=store.transactionSync(()=>{
   store.sql.exec('CREATE TABLE IF NOT EXISTS openai_exclusive_epochs(slot INTEGER PRIMARY KEY CHECK(slot=1),epoch INTEGER NOT NULL CHECK(epoch>0)) STRICT');
   const prior=store.sql.exec('SELECT epoch FROM openai_exclusive_epochs WHERE slot=1').toArray()[0]?.epoch??0;
   if(!Number.isSafeInteger(prior)||prior<0||prior===Number.MAX_SAFE_INTEGER)throw Error('INVALID_EXCLUSIVE_EPOCH');
   const next=prior+1;
   store.sql.exec('INSERT INTO openai_exclusive_epochs VALUES(1,?) ON CONFLICT(slot) DO UPDATE SET epoch=excluded.epoch',next);
   return next;
  });
  const ownership=Object.freeze({});OWNED.set(ownership,{store,epoch});
  return Object.freeze({store,ownership,close(){if(!OWNED.delete(ownership))return;try{store.close()}finally{release()}}});
 }catch(e){try{store?.close()}finally{release()}throw e}
}
export function exclusiveOpenAIEpoch(ownership,ledger){
 const who=OWNED.get(ownership);
 if(!who||ledger?.storage!==who.store)return null;
 return who.store.sql.exec('SELECT epoch FROM openai_exclusive_epochs WHERE slot=1').toArray()[0]?.epoch===who.epoch?who.epoch:null;
}
