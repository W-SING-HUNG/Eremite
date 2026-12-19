import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
if(process.argv[2]==='hold'){
 const {openCloudOperationalConnection}=await import('../cloud/runtime/data.mjs');
 const runtime=openCloudOperationalConnection({purpose:'inspect'});
 process.send({ready:true,owner:runtime.owner});
 process.on('message',message=>{if(message==='close'){runtime.close();process.exit(0);}});
}else{
 const {fileFixture}=await import('./cloud-files-fixture.mjs');const fixture=await fileFixture();
 try{
  const data=await import('../cloud/runtime/data.mjs');
  const owner={...fixture.runtime.owner,token:randomUUID(),pid:-1};
  fixture.db.prepare("INSERT INTO cloud_operational_connections(id,dataset_id,owner_json,application_owner_token,purpose,state,started_at_ms) VALUES(?,?,?,?,'inspect','active',0)").run(randomUUID(),fixture.datasetId,JSON.stringify(owner),fixture.runtime.owner.token);
  fixture.close();assert.throws(()=>data.migrateCloudRoot(),error=>error.code==='cloud_operational_owner_unknown');assert.throws(()=>data.openCloudRuntime(),error=>error.code==='cloud_operational_owner_unknown');
  console.log(JSON.stringify({event:'unknown_operational_owner_blocks',migration:true,startup:true,noTtlRelease:true}));
 }finally{fixture.cleanup();}
}
