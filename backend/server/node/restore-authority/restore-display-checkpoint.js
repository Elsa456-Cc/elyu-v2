const valid=x=>x&&typeof x.scope==='string'&&x.scope.length>0&&x.scope.length<=256&&Number.isSafeInteger(x.revision)&&x.revision>=0&&/^[a-f0-9]{64}$/.test(x.root);
export function createRestoreDisplayCheckpoint({db,verifyProvision}={}){
 if(typeof db?.prepare!=='function'||typeof verifyProvision!=='function')throw Error('RESTORE_CHECKPOINT_UNAVAILABLE');
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v}catch(e){try{db.exec('ROLLBACK')}catch{}throw e}};
 function provision(proof,x){
  if(!valid(x)||verifyProvision(proof,Object.freeze({...x}))!==true)throw Error('RESTORE_CHECKPOINT_UNAVAILABLE');
  return tx(()=>{db.exec('CREATE TABLE IF NOT EXISTS display_checkpoint(scope TEXT PRIMARY KEY,revision INTEGER NOT NULL CHECK(revision>=0),root TEXT NOT NULL) STRICT');return db.prepare('INSERT INTO display_checkpoint VALUES (?,?,?)').run(x.scope,x.revision,x.root).changes===1});
 }
 function retain(x){
  if(!valid(x))return false;
  return tx(()=>{const p=db.prepare('SELECT revision,root FROM display_checkpoint WHERE scope=?').get(x.scope);
   if(!p||x.revision<p.revision||(x.revision===p.revision&&x.root!==p.root))return false;
   return x.revision===p.revision||db.prepare('UPDATE display_checkpoint SET revision=?,root=? WHERE scope=? AND revision=? AND root=?').run(x.revision,x.root,x.scope,p.revision,p.root).changes===1;
  });
 }
 return Object.freeze({provision,retain});
}
