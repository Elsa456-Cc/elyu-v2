// Official-only durable replay protection. Contains no operator configuration or credentials.
import {DatabaseSync} from 'node:sqlite';
export class ExecutionStore {
 constructor(file,{clock=()=>Date.now(),maxEntries=100000}={}){this.clock=clock;this.maxEntries=maxEntries;this.db=new DatabaseSync(file);this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS behavior_executions (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, state TEXT NOT NULL)');}
 claim(id){const now=this.clock();this.db.exec('BEGIN IMMEDIATE');try{this.db.prepare('DELETE FROM behavior_executions WHERE created_at<?').run(now-7*86400000);if(this.db.prepare('SELECT 1 FROM behavior_executions WHERE id=?').get(id)){this.db.exec('COMMIT');return false}if(this.db.prepare('SELECT COUNT(*) AS n FROM behavior_executions').get().n>=this.maxEntries)throw Error('EXECUTION_CAPACITY');this.db.prepare('INSERT INTO behavior_executions VALUES (?, ?, ?)').run(id,now,'claimed');this.db.exec('COMMIT');return true}catch(e){this.db.exec('ROLLBACK');throw e}}
 finish(id){this.db.prepare('UPDATE behavior_executions SET state=? WHERE id=?').run('finished',id)}
 close(){this.db.close()}
}
