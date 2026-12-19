import assert from 'node:assert/strict';
import {copyFileSync,writeFileSync,readFileSync,mkdirSync,lstatSync,chmodSync,renameSync,symlinkSync,unlinkSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileFixture} from './cloud-files-fixture.mjs';
const fixture=await fileFixture();let checks=0;
const equal=(a,b,label)=>{assert.deepEqual(a,b,label);checks++;};
try{
 const runtime=fixture.runtime,privateTemporary=runtime.prepareTemporaryDirectory();
 equal(privateTemporary,path.join(fixture.directory,'.eremite-cloud-tmp'));equal(lstatSync(privateTemporary).isDirectory(),true);equal(runtime.prepareTemporaryDirectory(),privateTemporary);
 if(process.platform!=='win32'){chmodSync(privateTemporary,0o755);assert.throws(()=>runtime.prepareTemporaryDirectory(),error=>error.code==='cloud_temporary_permissions_required');checks++;chmodSync(privateTemporary,0o700);equal(lstatSync(privateTemporary).mode&0o077,0);}
 const saved=path.join(fixture.temporary,'saved-temporary'),external=path.join(fixture.temporary,'outside-temporary');mkdirSync(external,{mode:0o700});renameSync(privateTemporary,saved);
 let linked=false;try{symlinkSync(external,privateTemporary,process.platform==='win32'?'junction':'dir');linked=true;assert.throws(()=>runtime.prepareTemporaryDirectory(),error=>error.code==='cloud_unsafe_directory');checks++;}catch(error){if(!linked&&process.platform==='win32'&&['EPERM','EACCES'].includes(error.code))console.log(JSON.stringify({event:'runtime_tmp_link_test',status:'NOT VERIFIED',reason:error.code}));else throw error;}finally{if(linked)unlinkSync(privateTemporary);renameSync(saved,privateTemporary);}
 const service=fixture.sessions[0],file=await service.files.upload({idempotencyKey:randomUUID(),fileName:'journal-spill.txt',byteSize:1},(async function*(){yield Buffer.from('x');})());
 const db=fixture.db,workspace=service.context.workspaceId;
 db.exec('BEGIN IMMEDIATE');try{const blob=db.prepare('SELECT blob_id FROM file_versions WHERE workspace_id=? AND id=?').get(workspace,file.versionId).blob_id,insert=db.prepare('INSERT INTO file_versions(workspace_id,id,asset_id,blob_id,version_number,source_version_id,file_name,mime_type,text_metadata,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)');let latest;for(let n=2;n<=600;n++){latest=randomUUID();insert.run(workspace,latest,file.assetId,blob,n,file.versionId,'journal-'+String(n)+'x'.repeat(190)+'.txt','text/plain',JSON.stringify({encoding:'utf-8',bom:'none',newline:'lf',trailingNewline:false}),new Date().toISOString());}db.prepare('UPDATE file_assets SET current_version_id=?,revision=600 WHERE workspace_id=? AND id=?').run(latest,workspace,file.assetId);db.exec('COMMIT');}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
 fixture.close();
 const source=path.join(fixture.directory,'cloud.sqlite'),hash=filename=>createHash('sha256').update(readFileSync(filename)).digest('hex'),before=hash(source);
 const script=path.join(fixture.temporary,'delete-after-environment-isolation.mjs');
 writeFileSync(script,String.raw`
import {DatabaseSync} from 'node:sqlite';
const [file,workspace,content,temporary]=process.argv.slice(2);
const system={SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,ComSpec:process.env.ComSpec};
for(const key of Object.keys(process.env))delete process.env[key];
Object.assign(process.env,system);
if(temporary)Object.assign(process.env,{TEMP:temporary,TMP:temporary,TMPDIR:temporary,SQLITE_TMPDIR:temporary});
const db=new DatabaseSync(file);
try{
 db.exec('PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF;PRAGMA journal_mode=WAL');
 db.exec('BEGIN IMMEDIATE');
 try{
  db.prepare('DELETE FROM content_items WHERE workspace_id=? AND id=?').run(workspace,content);
  db.exec('COMMIT');
  console.log(JSON.stringify({ok:true,versions:db.prepare('SELECT COUNT(*) AS n FROM file_versions').get().n,fk:db.prepare('PRAGMA foreign_key_check').all()}));
 }catch(error){
  if(db.isTransaction)db.exec('ROLLBACK');
  console.log(JSON.stringify({ok:false,code:error.code,errcode:error.errcode,versions:db.prepare('SELECT COUNT(*) AS n FROM file_versions').get().n}));
  process.exitCode=1;
 }
}finally{db.close();}
`);
// Windows can select a writable OS fallback after environment clearing.
 // Point the negative child at a fixture file, so no temporary directory can
 // be opened there even by an elevated runner.
 const unusableTemporary=process.platform==='win32'?path.join(fixture.temporary,'unusable-temporary'):undefined;
 if(unusableTemporary)writeFileSync(unusableTemporary,'not a directory',{flag:'wx',mode:0o600});
 const cases=[
  {mode:unusableTemporary?'unusable-temporary':'isolated-environment',temporary:unusableTemporary},
  {mode:'private-derived-temporary',temporary:privateTemporary},
 ];
 const outcomes=[];
 for(const {mode,temporary} of cases){
  const target=path.join(fixture.temporary,mode+'.sqlite');
  copyFileSync(source,target);
  const result=spawnSync(process.execPath,[script,target,workspace,file.contentId,...(temporary?[temporary]:[])],
   {env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,ComSpec:process.env.ComSpec},
    encoding:'utf8',windowsHide:true,timeout:30000});
  assert.equal(result.error,undefined);checks++;
  const outcome={mode,exitCode:result.status,result:JSON.parse(result.stdout),stderr:result.stderr};
  outcomes.push(outcome);
  if(mode==='private-derived-temporary'){
   equal(result.status,0);equal(outcome.result.ok,true);equal(outcome.result.versions,0);equal(outcome.result.fk,[]);
  }else if(process.platform==='win32'){
   equal(result.status,1,'negative reproduces actual SQLite spill failure with an unusable directory');
   equal(outcome.result.errcode,14);
   equal(outcome.result.versions,600,'failed cascading delete rolls back the synthetic copy');
  }
 }
 equal(hash(source),before,'original synthetic data remains byte-identical');fixture.open();equal(fixture.db.prepare('PRAGMA foreign_key_check').all(),[]);
 console.log(JSON.stringify({event:'cloud_private_runtime_temp_pass',checks,platform:process.platform,realSQLite:process.versions.sqlite,realDiskDatabase:true,versionsInCascadingDelete:600,outcomes,realDataAccess:false,windowsPrivateAcl:'NOT VERIFIED'}));
}finally{fixture.cleanup();}
