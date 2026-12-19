import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createIdentity } from '../cloud/identity/identity.mjs';
import { createWorkspaceRepository, withWorkspaceTransaction, assertUnitOfWork } from '../cloud/runtime/workspace.mjs';
const root=mkdtempSync(path.join(tmpdir(),'eremite-cloud-workspace-auth-'));
const file=path.join(root,'synthetic.sqlite'); const db=new DatabaseSync(file); let now=Date.now();
const keys={activeKeyId:'v1',keys:new Map([['v1',Buffer.alloc(32,7)]])};
const setup=database=>{database.exec('PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF');database.exec(readFileSync(new URL('../cloud/migrations/0002_identity.sql',import.meta.url),'utf8'));database.exec(readFileSync(new URL('../cloud/migrations/0003_workspace.sql',import.meta.url),'utf8'));};
let assertions=0;
function reject(fn,code){assert.throws(fn,error=>error.code===code);assertions++;}
try {
 setup(db);
 const identity=createIdentity(db,keys,{now:()=>now}); const contexts=[];
 for(let n=1;n<=2;n++) {
  const token=randomBytes(32).toString('base64url');
  db.prepare("INSERT INTO accounts(id,login,password_record,status,mfa_cipher,created_at) VALUES(?,?,?,'active',?,?)").run('u'+n,'owner'+n,'synthetic-no-auth','synthetic-no-auth',now);
  db.prepare('INSERT INTO workspaces VALUES(?,?,?)').run('w'+n,'Workspace '+n,now);
  db.prepare("INSERT INTO memberships VALUES(?,?,?,1,'owner')").run('m'+n,'u'+n,'w'+n);
  db.prepare('INSERT INTO identity_sessions(id,user_id,membership_id,token_digest,csrf_salt,key_version,created_at,last_seen,absolute_expires,verified_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run('s'+n,'u'+n,'m'+n,createHash('sha256').update(token).digest('hex'),'salt','v1',now,now,now+86400000,now);
  contexts.push(identity.resolveSession(token,{requestId:'fixture-'+n}));
 }
 const [a,b]=contexts;
 db.exec('PRAGMA foreign_keys=OFF');
 reject(()=>createWorkspaceRepository(db,a,'projects','projects'),'identity_foreign_keys_required');
 db.exec('PRAGMA foreign_keys=ON');
 assert.ok(Object.isFrozen(a)); assertions++;
 reject(()=>createWorkspaceRepository(db,{...a},'projects','projects'),'identity_required');
 reject(()=>createWorkspaceRepository(db,Object.freeze({...a,workspaceId:'w2'}),'projects','projects'),'identity_required');
 reject(()=>createWorkspaceRepository(db,null,'projects','projects'),'identity_required');
 reject(()=>createWorkspaceRepository(db,a,'inbox','projects'),'invalid_repository_owner');
 const pa=createWorkspaceRepository(db,a,'projects','projects');const pb=createWorkspaceRepository(db,b,'projects','projects');
 let stale;
 withWorkspaceTransaction(db,a,unit=>{stale=unit;pa.insert(unit,{id:'shared-id',name:'A secret',name_key:'same-name',created_at:'now',updated_at:'now'});});
 withWorkspaceTransaction(db,b,unit=>pb.insert(unit,{id:'shared-id',name:'B secret',name_key:'same-name',created_at:'now',updated_at:'now'}));
 assert.equal(pa.get('shared-id').name,'A secret');assert.equal(pb.get('shared-id').name,'B secret');assert.equal(pa.count(),1);assert.equal(pa.list({limit:1})[0].name,'A secret');assertions+=4;
 reject(()=>pa.insert(stale,{id:'stale'}),'invalid_unit_of_work');
 reject(()=>assertUnitOfWork({},db,a),'invalid_unit_of_work');
 withWorkspaceTransaction(db,a,unit=>{
  reject(()=>pb.insert(unit,{id:'foreign'}),'invalid_unit_of_work');
  reject(()=>withWorkspaceTransaction(db,b,()=>{}),'nested_transaction_forbidden');
  reject(()=>pa.insert(unit,{workspace_id:'w2',id:'forged'}),'invalid_repository_column');
  reject(()=>pa.update(unit,{id:'new-id'},[{column:'id',op:'eq',value:'shared-id'}]),'immutable_object_id');
 });
 reject(()=>pa.list({filters:[{column:'name; SELECT 1',op:'eq',value:'A secret'}]}),'invalid_repository_column');
 reject(()=>pa.list({order:[{column:'name',direction:'desc; SELECT 1'}]}),'invalid_repository_order');
 reject(()=>pa.list({limit:100000}),'invalid_pagination');
 reject(()=>pa.list({offset:-1}),'invalid_pagination');
 reject(()=>pa.list({filters:[{column:'name',op:'raw',value:'1=1'}]}),'invalid_repository_filter');
 reject(()=>withWorkspaceTransaction(db,a,async()=>{}),'async_transaction_forbidden');
 reject(()=>withWorkspaceTransaction(db,a,unit=>{pa.insert(unit,{id:'rollback',name:'Rollback',name_key:'rollback',created_at:'now',updated_at:'now'});return Promise.resolve();}),'async_transaction_forbidden');
 assert.equal(pa.get('rollback'),null);assert.equal(db.isTransaction,false);assertions+=2;
 reject(()=>withWorkspaceTransaction(db,a,unit=>{pa.insert(unit,{id:'failed',name:'Failed',name_key:'failed',created_at:'now',updated_at:'now'});throw Object.assign(new Error('failure'),{code:'synthetic_failure'});}),'synthetic_failure');
 assert.equal(pa.get('failed'),null);assertions++;
 const second=new DatabaseSync(file);second.exec('PRAGMA foreign_keys=ON');
 reject(()=>createWorkspaceRepository(second,a,'projects','projects'),'identity_required');second.close();
 // An async continuation receives only an expired unit after rollback.
 let delayed;
 reject(()=>withWorkspaceTransaction(db,a,unit=>{delayed=Promise.resolve().then(()=>{reject(()=>pa.insert(unit,{id:'later'}),'invalid_unit_of_work');});return delayed;}),'async_transaction_forbidden');
 await delayed;
 // Live revalidation occurs at every repository access and before commit, including revocation inside a transaction.
 reject(()=>withWorkspaceTransaction(db,a,unit=>{pa.update(unit,{name:'must rollback'},[{column:'id',op:'eq',value:'shared-id'}]);db.prepare("UPDATE identity_sessions SET revoked_at=? WHERE id='s1'").run(now); }),'identity_required');
 assert.equal(pa.get('shared-id').name,'A secret');assertions++;
 db.prepare("UPDATE memberships SET active=0 WHERE id='m1'").run();reject(()=>pa.get('shared-id'),'identity_required');
 db.prepare("UPDATE memberships SET active=1 WHERE id='m1'").run();
 db.prepare("UPDATE accounts SET status='recovery' WHERE id='u1'").run();reject(()=>pa.count(),'identity_required');db.prepare("UPDATE accounts SET status='active' WHERE id='u1'").run();
 identity.logout(a);reject(()=>pa.list(),'identity_required');
 now+=86400000;reject(()=>pb.get('shared-id'),'identity_required');
 db.exec('PRAGMA foreign_keys=OFF');
 // Provenance remains mandatory even if the storage connection's enforcement is lost.
 reject(()=>createWorkspaceRepository(db,{...b},'projects','projects'),'identity_required');
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);assertions++;
 console.log(`Cloud Workspace authorization: PASS (${assertions} assertions, real disk SQLite, session-resolved contexts, 2 accounts / Workspaces).`);
} finally {db.close();rmSync(root,{recursive:true,force:true});}



