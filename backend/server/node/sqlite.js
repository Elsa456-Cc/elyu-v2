import {DatabaseSync} from 'node:sqlite';
export class SqliteStorage {
 constructor(file){this.db=new DatabaseSync(file);try{const version=this.db.prepare('PRAGMA user_version').get().user_version;if(version>1)throw Error('Unsupported database schema');this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA user_version=1;');this.sql={exec:(query,...args)=>{const stmt=this.db.prepare(query);const rows=stmt.columns().length?stmt.all(...args):(stmt.run(...args),[]);return {toArray:()=>rows,[Symbol.iterator]:()=>rows[Symbol.iterator]()}}}}catch(e){this.db.close();throw e}}
 transactionSync(fn){this.db.exec('BEGIN IMMEDIATE');try{const result=fn();if(result?.then)throw Error('SQLite transaction callback must be synchronous');this.db.exec('COMMIT');return result}catch(e){this.db.exec('ROLLBACK');throw e}}
 close(){this.db.close()}
}
