// Synthetic protocol experiment only. Not an ELYU API or data migration.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
export class Journal {
  constructor(path){
    this.db=new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS op(id TEXT NOT NULL,scope TEXT NOT NULL,intent TEXT NOT NULL,attempt TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK(state IN ('reserved','pending','unknown','committed','not_sent')),text TEXT NOT NULL,result TEXT,PRIMARY KEY(scope,id)) STRICT;
      CREATE TABLE IF NOT EXISTS budget(op TEXT NOT NULL,scope TEXT NOT NULL,id TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK(state IN ('held','settled','released')),reserved INTEGER NOT NULL CHECK(reserved>=0),
        actual INTEGER CHECK(actual>=0),CHECK((state='held')=(actual IS NULL)),PRIMARY KEY(scope,op),FOREIGN KEY(scope,op) REFERENCES op(scope,id)) STRICT;
    `);
  }
  close(){this.db.close();}
  tx(f){
    this.db.exec('BEGIN IMMEDIATE');
    try{const result=f();assert.ok(!result?.then,'transaction callback must be synchronous');this.db.exec('COMMIT');return result}
    catch(e){this.db.exec('ROLLBACK');throw e}
  }
  lookup(scope,id){
    return this.db.prepare('SELECT op.id,op.scope,op.intent,op.attempt,op.state,op.text,op.result,budget.id AS reservation,budget.state AS balance,budget.reserved,budget.actual FROM op JOIN budget ON op.id=budget.op AND op.scope=budget.scope WHERE op.id=? AND op.scope=?').get(id,scope)??null;
  }
  totals(){
    return this.db.prepare("SELECT count(*) n, coalesce(sum(CASE WHEN state='held' THEN reserved ELSE 0 END),0) held,coalesce(sum(CASE WHEN state='settled' THEN actual ELSE 0 END),0) charged FROM budget").get();
  }
  admit(scope,{id,intent,text,reserved},fault=()=>{}){
    assert.ok([id,scope,intent,text].every(s=>typeof s==='string'&&s.length>0));
    assert.ok(Number.isSafeInteger(reserved)&&reserved>=0);
    return this.tx(()=>{
      const existing=this.lookup(scope,id);
      if(existing)return (existing.intent===intent&&existing.text===text)?{created:false,...existing}:{conflict:true};
      // Not a real authorization check: scope provided by trusted test harness, not HTTP.
      const attempt=randomUUID(),reservation=randomUUID();
      this.db.prepare("INSERT INTO op VALUES (?,?,?,?,'reserved',?,NULL)").run(id,scope,intent,attempt,text);
      fault('after_op');
      this.db.prepare("INSERT INTO budget VALUES (?,?,?,'held',?,NULL)").run(id,scope,reservation,reserved);
      fault('after_reservation');
      return {created:true,...this.lookup(scope,id)};
    });
  }
  claim(scope,id,attempt){
    // An admitted operation must be claimed durably before crossing the network.
    return this.db.prepare("UPDATE op SET state='pending' WHERE id=? AND scope=? AND attempt=? AND state='reserved'").run(id,scope,attempt).changes===1;
  }
  unknown(scope,id,attempt){
    return this.db.prepare("UPDATE op SET state='unknown' WHERE id=? AND scope=? AND attempt=? AND state='pending'").run(id,scope,attempt).changes===1;
  }
  commit(scope,id,attempt,{result,actual},fault=()=>{}){
    // Fixture only: caller supplies trusted synthetic result/usage, never caller JSON.
    assert.ok(typeof result==='string'&&result.length>0&&Number.isSafeInteger(actual)&&actual>=0);
    return this.tx(()=>{
      const row=this.lookup(scope,id);
      if(!row||row.attempt!==attempt||!['pending','unknown'].includes(row.state))return false;
      assert.equal(this.db.prepare("UPDATE op SET state='committed',result=? WHERE id=? AND scope=? AND attempt=?").run(result,id,scope,attempt).changes,1);
      fault('after_result');
      assert.equal(this.db.prepare("UPDATE budget SET state='settled',actual=? WHERE id=? AND state='held'").run(actual,row.reservation).changes,1);
      fault('after_settlement');
      return true;
    });
  }
  confirmedNotDispatched(scope,id,attempt,evidence){
    if(!['never_claimed','authoritative_not_dispatched'].includes(evidence))return false;
    return this.tx(()=>{
      const row=this.lookup(scope,id);
      if(!row||row.attempt!==attempt||!(row.state==='reserved'||(evidence==='authoritative_not_dispatched'&&['pending','unknown'].includes(row.state))))return false;
      this.db.prepare("UPDATE op SET state='not_sent' WHERE id=? AND scope=? AND attempt=?").run(id,scope,attempt);
      assert.equal(this.db.prepare("UPDATE budget SET state='released',actual=0 WHERE id=? AND state='held'").run(row.reservation).changes,1);
      return true;
    });
  }
}
