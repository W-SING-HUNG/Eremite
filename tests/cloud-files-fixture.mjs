import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createIdentity} from '../cloud/identity/identity.mjs';
import {createCoreServices} from '../cloud/modules/core.mjs';
import {createCloudFiles,createCloudFileMaintenance} from '../cloud/modules/files.mjs';
export async function fileFixture({existingAuth,applicationIdentity}={}){
 let auth,temporary,directory,datasetId;
 if(existingAuth){auth=JSON.parse(readFileSync(existingAuth,'utf8'));({temporary,directory,datasetId}=auth);}else{temporary=mkdtempSync(path.join(tmpdir(),'eremite-cloud-files-safety-'));directory=path.join(temporary,'cloud');mkdirSync(directory);datasetId=randomUUID();}
 Object.assign(process.env,{EREMITE_RUNTIME_TARGET:'cloud',EREMITE_DATA_DIR:directory,EREMITE_DATASET_ID:datasetId});const data=await import('../cloud/runtime/data.mjs');
 if(!existingAuth){data.provisionCloudRoot();data.initializeCloudRoot();}
 let runtime,identity,contexts,services,clock=Date.now(),hook=null;
 function open(){
  runtime=data.openCloudRuntime({applicationIdentity});const db=runtime.database;identity=createIdentity(db,{activeKeyId:'v1',keys:{v1:Buffer.alloc(32,19)}});
  if(!auth){const tokens=[];for(let index=0;index<3;index++){const user=randomUUID(),workspace=randomUUID(),membership=randomUUID(),token=randomBytes(32).toString('base64url'),time=Date.now();db.exec('BEGIN IMMEDIATE');try{db.prepare('INSERT INTO identity_private_spaces(user_id,workspace_id) VALUES(?,?)').run(user,workspace);db.prepare("INSERT INTO accounts(id,login,password_record,status,mfa_cipher,created_at) VALUES(?,?,?,'active',?,?)").run(user,'file-fixture-'+index,'synthetic-no-password','synthetic-no-mfa',time);db.prepare('INSERT INTO workspaces VALUES(?,?,?)').run(workspace,'Fixture '+index,time);db.prepare("INSERT INTO memberships VALUES(?,?,?,1,'owner')").run(membership,user,workspace);db.prepare('INSERT INTO identity_account_access(user_id) VALUES(?)').run(user);db.exec('COMMIT');}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}db.prepare('INSERT INTO identity_sessions(id,user_id,membership_id,token_digest,csrf_salt,key_version,created_at,last_seen,absolute_expires,verified_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),user,membership,createHash('sha256').update(token).digest('hex'),'synthetic-salt','v1',time,time,time+604800000,time);tokens.push(token);}auth={temporary,directory,datasetId,tokens};writeFileSync(path.join(temporary,'auth.json'),JSON.stringify(auth),{mode:0o600,flag:'wx'});}
  contexts=auth.tokens.map(token=>identity.resolveSession(token));const wrapped={...runtime,fileClock:()=>clock,fileFault:(...args)=>hook?.(...args)};services=contexts.map(context=>({context,core:createCoreServices(db,context),files:createCloudFiles(wrapped,context,{identity})}));return runtime;
 }
 open();
 return{temporary,directory,datasetId,get authFile(){return path.join(temporary,'auth.json');},get runtime(){return runtime;},get db(){return runtime.database;},get identity(){return identity;},get sessions(){return services;},get clock(){return clock;},set clock(value){clock=value;},set fault(callback){hook=callback;},get maintenance(){return createCloudFileMaintenance({...runtime,fileClock:()=>clock,fileFault:(...args)=>hook?.(...args)});},open,close(){if(runtime)runtime.close();},cleanup(){if(runtime)runtime.close();const resolved=path.resolve(temporary);if(path.dirname(resolved)!==path.resolve(tmpdir())||!path.basename(resolved).startsWith('eremite-cloud-files-safety-'))throw Error('unsafe cleanup');rmSync(resolved,{recursive:true,force:true});}};
}
