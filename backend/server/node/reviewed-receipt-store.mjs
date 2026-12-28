// The existing reviewed 04zm reply schema, shared by isolated owner-bound
// consumers. Writes are called only from the same budget-ledger transaction.
export const reviewedReceiptScopeKey=scope=>JSON.stringify([scope.deploy,scope.owner,scope.role,scope.thread]);
export function createReviewedReceiptStore(sql){
 sql.exec('CREATE TABLE IF NOT EXISTS reviewed_04zm_reply(scope TEXT NOT NULL, generation INTEGER NOT NULL, op TEXT NOT NULL, reply TEXT NOT NULL, notices TEXT NOT NULL, PRIMARY KEY(scope,generation,op)) STRICT');
 return Object.freeze({
  write(transactionSql,{scope,id,reply,notices}){
   if(transactionSql!==sql||typeof reply!=='string'||!Array.isArray(notices))throw Error('REVIEWED_RECEIPT_INVALID');
   transactionSql.exec('INSERT INTO reviewed_04zm_reply VALUES (?,?,?,?,?)',reviewedReceiptScopeKey(scope),scope.generation,id,reply,JSON.stringify(notices));
   return id;
  },
  remove(transactionSql,scope,id){
   if(transactionSql!==sql||typeof scope!=='string')throw Error('REVIEWED_RECEIPT_INVALID');
   transactionSql.exec('DELETE FROM reviewed_04zm_reply WHERE scope=? AND op=?',scope,id);
   return !transactionSql.exec('SELECT 1 FROM reviewed_04zm_reply WHERE scope=? AND op=?',scope,id).toArray().length;
  },
  read(scope,generation,id){
   const row=sql.exec('SELECT reply,notices FROM reviewed_04zm_reply WHERE scope=? AND generation=? AND op=?',scope,generation,id).toArray()[0];
   if(!row)return null;
   const notices=JSON.parse(row.notices);
   if(typeof row.reply!=='string'||!Array.isArray(notices))return null;
   return {reply:row.reply,notices};
  }
 });
}
