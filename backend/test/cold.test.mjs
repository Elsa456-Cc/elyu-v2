import test from 'node:test';
import assert from 'node:assert/strict';
import {startServer} from '../server/node/server.js';
import {DatabaseSync} from 'node:sqlite';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
const manifest=dir=>fs.readdirSync(dir).sort().map(name=>[name,createHash('sha256').update(fs.readFileSync(join(dir,name))).digest('hex')]);
test('offline snapshot, verified restore and corruption rejection',async t=>{
 const root=fs.mkdtempSync(join(tmpdir(),'elyu-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const data=join(root,'data'), backup=join(root,'backup'), restored=join(root,'restored');
 async function boot(dataDir){
  const app=await startServer({dataDir,port:0,backendOnly:true,startScheduler:false,config:{AUTO_VAPID:'false',LOCAL_COGNITION_ENABLED:'false'}});
  try{
   assert.equal((await fetch(app.url+'/_healthz')).status,200);
   for(const path of ['/','/api/chat','/api/voice/chat','/api/tools','/api/owner-local/status','/api/life'])
    assert.equal((await fetch(app.url+path,{method:path==='/'?'GET':'POST'})).status,404);
  }finally{await app.close()}
 }
 await boot(data);
 const db=new DatabaseSync(join(data,'coordinator.sqlite')), tag=randomUUID();
 db.exec('CREATE TABLE review_probe(v TEXT)');db.prepare('INSERT INTO review_probe VALUES(?)').run(tag);db.close();
 const expected=manifest(data);
 fs.cpSync(data,backup,{recursive:true});assert.deepEqual(manifest(backup),expected);
 await boot(data);
 fs.cpSync(backup,restored,{recursive:true});assert.deepEqual(manifest(restored),expected);
 await boot(restored);
 for(const file of fs.readdirSync(restored).filter(x=>x.endsWith('.sqlite'))){
  const check=new DatabaseSync(join(restored,file),{readOnly:true});
  assert.equal(check.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  if(file==='coordinator.sqlite')assert.equal(check.prepare('SELECT v FROM review_probe').get().v,tag);
  check.close();
 }
 fs.appendFileSync(join(backup,'coordinator.sqlite'),'damage');
 assert.throws(()=>assert.deepEqual(manifest(backup),expected),assert.AssertionError);
});
