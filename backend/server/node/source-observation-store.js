// Internal host observation journal. Observations are not source, lifecycle,
// permission, trusted-time, or history verdicts. No content or external API.
const identifier=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const version=x=>Number.isSafeInteger(x)&&x>0;
const exact=(x,keys)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
function identity(value){
 if(!exact(value,['scope','sourceId','version','observationRef']))return null;
 const {scope,sourceId,version:v,observationRef}=value;
 if(!exact(scope,['deployment','owner','role'])||![scope.deployment,scope.owner,scope.role,sourceId,observationRef].every(identifier)||!version(v))return null;
 return [scope.deployment,scope.owner,scope.role,sourceId,v,observationRef];
}
const result=(status,reason,observation=null)=>({status,reason,observation,currentUse:'HOLD',historyAccess:'HOLD',sourceAuthority:'UNVERIFIED',timeAuthority:'UNVERIFIED'});
const unknown=reason=>result('UNKNOWN',reason);
export function createSourceObservationStore({openStore,withReadStore,clock=Date.now}={}){
 if(typeof openStore!=='function'||typeof clock!=='function'||(withReadStore!==undefined&&typeof withReadStore!=='function'))throw Error('HOST_OBSERVATION_STORE_REQUIRED');
 const read=withReadStore??(fn=>{const store=openStore(false);return store?fn(store.sql):null});
 const declare=sql=>sql.exec(`CREATE TABLE IF NOT EXISTS source_observations (
  deployment TEXT NOT NULL, owner TEXT NOT NULL, role TEXT NOT NULL,
  source_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
  observation_ref TEXT NOT NULL, server_observed_at INTEGER,
  PRIMARY KEY(deployment,owner,role,observation_ref,source_id,version)
 ) STRICT`);
 const lookup=(sql,k)=>{
  // One SELECT establishes exact presence and reference conflict from the same
  // snapshot. An unobserved exact version stays unknown even if its ref is disputed.
  const row=sql.exec(`SELECT q.server_observed_at,
    EXISTS(SELECT 1 FROM source_observations c
      WHERE c.deployment=q.deployment AND c.owner=q.owner AND c.role=q.role
        AND c.observation_ref=q.observation_ref
        AND (c.source_id<>q.source_id OR c.version<>q.version)) AS disputed
    FROM source_observations q
    WHERE q.deployment=? AND q.owner=? AND q.role=? AND q.source_id=?
      AND q.version=? AND q.observation_ref=?`,...k).toArray()[0];
  if(!row)return unknown('NO_MATCHING_OBSERVATION');
  if(row.disputed)return result('WAIT_REVIEW','OBSERVATION_REFERENCE_CONFLICT');
  return result('OBSERVED','UPSTREAM_AUTHORITY_NOT_CONNECTED',{
   scope:{deployment:k[0],owner:k[1],role:k[2]},sourceId:k[3],version:k[4],observationRef:k[5],serverObservedAt:row.server_observed_at
  });
 };
 return Object.freeze({
  lookup(value){
   const k=identity(value);if(!k)return unknown('OBSERVATION_IDENTITY_UNKNOWN');
   try{return read(sql=>lookup(sql,k))??unknown('NO_OBSERVATION_STORE')}
   catch{return unknown('OBSERVATION_STORE_UNAVAILABLE')}
  },
  recordObservation(value){
   const k=identity(value);if(!k)return unknown('OBSERVATION_IDENTITY_UNKNOWN');
   try{const store=openStore(true);if(!store)return unknown('NO_OBSERVATION_STORE');
    return store.transactionSync(()=>{
     declare(store.sql);
     let wall=null;try{const now=clock();if(Number.isSafeInteger(now)&&now>=0)wall=now}catch{}
     store.sql.exec('INSERT INTO source_observations(deployment,owner,role,source_id,version,observation_ref,server_observed_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',...k,wall);
     return lookup(store.sql,k);
    });
   }catch{return unknown('OBSERVATION_STORE_UNAVAILABLE')}
  }
 });
}
