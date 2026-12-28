import fs from 'node:fs';import path from 'node:path';import {DatabaseSync} from 'node:sqlite';
// A separate SQLite connection holds an OS-backed exclusive lock for this process.
// OS locks release on process death; no stale PID guessing or unsafe lock-file deletion.
export function acquireInstanceLock(dataDir){
 if(fs.existsSync(path.join(dataDir,'server.lock')))throw Error('LEGACY_LOCK_PRESENT: stop old server before migrating');
 let db;try{db=new DatabaseSync(path.join(dataDir,'instance-lock.sqlite'));db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;');return ()=>{db.exec('ROLLBACK');db.close()}}catch{try{db?.close()}catch{}throw Error('INSTANCE_LOCKED_OR_UNAVAILABLE')}
}
