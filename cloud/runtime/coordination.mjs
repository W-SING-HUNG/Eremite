import {randomUUID} from 'node:crypto';
import {statSync} from 'node:fs';
const fail=(code,status=503)=>{throw Object.assign(new Error(code),{code,status,retryAfter:status===429?1:undefined});};
const parseOwner=value=>{try{return JSON.parse(value);}catch{return null;}};

/** A crash-durable cross-process mutex. SQLite serializes acquisition and dead
 * owner retirement; filesystem mtime, heartbeat and PID alone grant no release.
 * Callbacks must be synchronous, short and contain no hashing/copy/network IO. */
export function createCloudCoordination({database,dataDirectory,datasetId,owner,ownerState,assertOpen}) {
  let activeToken=null,pendingReleaseToken=null;
  const volumeId=String(statSync(dataDirectory).dev);
  function check(){assertOpen();if(database.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)fail('cloud_foreign_keys_unavailable');if(!database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cloud_writer_lease'").get())fail('cloud_coordination_schema_required');}
  function transaction(callback){
    check();if(database.isTransaction)fail('cloud_writer_transaction_conflict');
    try{database.exec('BEGIN IMMEDIATE');}catch(error){if([5,6].includes(error.errcode))fail('cloud_writer_busy',429);throw error;}
    try{const result=callback();database.exec('COMMIT');return result;}catch(error){if(database.isTransaction)database.exec('ROLLBACK');throw error;}
  }
  function release(token){try{transaction(()=>{const row=database.prepare('SELECT owner_json FROM cloud_writer_lease WHERE singleton=1 AND dataset_id=?').get(datasetId);if(!row||parseOwner(row.owner_json)?.token!==token)fail('cloud_writer_lease_changed');database.prepare('DELETE FROM cloud_writer_lease WHERE singleton=1 AND dataset_id=?').run(datasetId);});activeToken=null;pendingReleaseToken=null;}catch(error){if(error.code==='cloud_writer_busy'||Number.isInteger(error.errcode)&&[5,6].includes(error.errcode&255))pendingReleaseToken=token;throw error;}}
  // Only release() after completed synchronous/deferred work can set pending.
  // A live callback or an unsettled forbidden Promise never grants this path.
  function prepareClose(){if(pendingReleaseToken)release(pendingReleaseToken);if(activeToken)fail('cloud_writer_active');}
  function withWriterLease(callback){
    if(typeof callback!=='function'||callback.constructor.name==='AsyncFunction')fail('cloud_async_writer_forbidden');
    if(pendingReleaseToken)release(pendingReleaseToken);
    if(activeToken)fail('cloud_writer_nested');
    const leaseOwner=Object.freeze({...owner,token:randomUUID()});
    check();const observed=database.prepare('SELECT * FROM cloud_writer_lease WHERE singleton=1').get();
    if(observed){if(observed.dataset_id!==datasetId)fail('cloud_writer_identity_mismatch');const state=ownerState(parseOwner(observed.owner_json));if(state!=='dead')fail(state==='live'?'cloud_writer_busy':'cloud_writer_owner_unknown',state==='live'?429:503);}
    transaction(()=>{
      const prior=database.prepare('SELECT * FROM cloud_writer_lease WHERE singleton=1').get();
      if(prior){
        if(prior.dataset_id!==datasetId)fail('cloud_writer_identity_mismatch');
        // A proven-dead process start cannot revive. Retire only the exact
        // record inspected outside this short SQLite write transaction.
        if(!observed||prior.owner_json!==observed.owner_json)fail('cloud_writer_busy',429);
        database.prepare('INSERT INTO cloud_writer_retirements(id,dataset_id,owner_json,retired_by_json,retired_at_ms) VALUES(?,?,?,?,?)').run(randomUUID(),datasetId,prior.owner_json,JSON.stringify(leaseOwner),Date.now());
        database.prepare('DELETE FROM cloud_writer_lease WHERE singleton=1').run();
      }
      database.prepare('INSERT INTO cloud_writer_lease(singleton,dataset_id,owner_json,acquired_at_ms) VALUES(1,?,?,?)').run(datasetId,JSON.stringify(leaseOwner),Date.now());
    });
    activeToken=leaseOwner.token;let deferredRelease=false;
    try{
      const result=callback();
      if(result&&typeof result.then==='function'){
        // A broken callback cannot pretend its asynchronous work already ended.
        if(database.isTransaction)database.exec('ROLLBACK');
        const settle=()=>{if(database.isTransaction)database.exec('ROLLBACK');release(leaseOwner.token);};
        deferredRelease=true;Promise.resolve(result).then(settle,settle).catch(()=>{});
        fail('cloud_async_writer_forbidden');
      }
      if(database.isTransaction){database.exec('ROLLBACK');fail('cloud_writer_transaction_open');}
      return result;
    }finally{if(!deferredRelease){if(database.isTransaction)database.exec('ROLLBACK');release(leaseOwner.token);}}
  }
  // Operational callers may yield while acquiring/releasing a short lease.
  // The synchronous callback runs at most once, including commit/release races.
  async function withWriterLeaseYielding(callback,{signal,maximumWaitMs=250}={}){
    if(typeof callback!=='function'||callback.constructor.name==='AsyncFunction')fail('cloud_async_writer_forbidden');
    if(!Number.isSafeInteger(maximumWaitMs)||maximumWaitMs<1||maximumWaitMs>1000)fail('cloud_writer_wait_invalid');
    const deadline=performance.now()+maximumWaitMs;
    const busy=error=>error?.code==='cloud_writer_busy'||Number.isInteger(error?.errcode)&&[5,6].includes(error.errcode&255);
    const pause=async failure=>{
      if(!busy(failure))throw failure;
      if(signal?.aborted)fail('cloud_operation_cancelled');
      const remaining=deadline-performance.now();if(remaining<=0)throw failure;
      await new Promise(resolve=>setTimeout(resolve,Math.min(10,remaining)));
    };
    let entered=false,finished=false,value,workFailure;
    for(;;){
      if(signal?.aborted)fail('cloud_operation_cancelled');
      try{return withWriterLease(()=>{
        entered=true;
        try{value=callback();if(value&&typeof value.then==='function')return value;if(database.isTransaction)fail('cloud_writer_transaction_open');finished=true;return value;}
        catch(failure){finished=true;workFailure=failure;throw failure;}
      });}
      catch(failure){
        if(!entered){await pause(failure);continue;}
        if(!finished||!pendingReleaseToken||!busy(failure))throw failure;
        // Work has settled. Retry only its owned release, never the callback.
        for(;;){await pause(failure);try{prepareClose();break;}catch(next){failure=next;}}
        if(workFailure)throw workFailure;return value;
      }
    }
  }
  function assertWriter(){check();const row=database.prepare('SELECT dataset_id,owner_json FROM cloud_writer_lease WHERE singleton=1').get();if(!activeToken||row?.dataset_id!==datasetId||parseOwner(row.owner_json)?.token!==activeToken)fail('cloud_writer_lease_required');}
  function assertFinalDeletionAllowed(connection=database){
    if(connection!==database)fail('cloud_writer_connection_mismatch');assertWriter();
    const holds=database.prepare('SELECT dataset_id,owner_json FROM cloud_backup_operations WHERE hold_active=1').all();
    if(holds.length)fail(holds.some(row=>row.dataset_id!==datasetId||!parseOwner(row.owner_json))?'cloud_backup_hold_unknown':'cloud_backup_hold_active',423);
  }
  function additionalReservedBytes(){check();const row=database.prepare('SELECT COALESCE(SUM(reserved_bytes),0) AS bytes FROM cloud_backup_operations WHERE hold_active=1 AND volume_id=?').get(volumeId);if(!Number.isSafeInteger(row.bytes)||row.bytes<0)fail('cloud_reservation_invalid');let bytes=row.bytes;if(database.prepare("SELECT 1 FROM pragma_table_info('cloud_backup_readers') WHERE name='reserved_bytes'").get())bytes+=database.prepare("SELECT COALESCE(SUM(reserved_bytes),0) AS n FROM cloud_backup_readers WHERE state IN ('active','uncertain') AND volume_id=?").get(volumeId).n;if(!Number.isSafeInteger(bytes)||bytes<0)fail('cloud_reservation_invalid');return bytes;}
  function assertWritesAllowed(){check();if(database.prepare('SELECT maintenance FROM cloud_runtime_control WHERE singleton=1').get()?.maintenance!==0)fail('cloud_maintenance_active',503);}
  return Object.freeze({withWriterLease,assertWriter,assertFinalDeletionAllowed,additionalReservedBytes,assertWritesAllowed,prepareClose,withWriterLeaseYielding,volumeId});
}
