import {assertRestoredAccessReady,bindRestorationKeyring} from './restoration.mjs';
import {revokeReadLeases} from './read-leases.mjs';
import { assertCloudContext } from './identity.mjs';
const fail=(code,status=403)=>{throw Object.assign(new Error(code),{code,status});};
function ready(db){if(db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)fail('identity_foreign_keys_required',503);assertRestoredAccessReady(db);}
const transaction=(db,work)=>{ready(db);if(db.isTransaction)fail('identity_nested_transaction',503);db.exec('BEGIN IMMEDIATE');try{const value=work();if(value?.then)fail('identity_async_transaction',503);db.exec('COMMIT');return value;}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}};
function reasonValue(reason){if(typeof reason!=='string'||!reason.trim()||reason.length>1000)fail('invalid_request',400);return reason.trim();}
function userIdValue(value){if(typeof value!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value))fail('invalid_request',400);return value;}
function active(db,userId){return db.prepare("SELECT 1 FROM accounts a JOIN identity_account_access x ON x.user_id=a.id WHERE a.id=? AND a.status='active' AND x.suspended_at IS NULL").get(userId);}
function audit(db,event,userId,actorId,reason,now){db.prepare('INSERT INTO identity_platform_audit(event,user_id,actor_id,reason,occurred_at) VALUES(?,?,?,?,?)').run(event,userId,actorId,reason,now());}
export function assertPlatformAdmin(db,context,{recent=false,now=Date.now}={}){
 assertCloudContext(context,db);
 ready(db);
 if(!db.prepare("SELECT 1 FROM identity_platform_roles WHERE user_id=? AND role='admin'").get(context.userId))fail('platform_admin_required');
 if(recent){const row=db.prepare('SELECT verified_at FROM identity_sessions WHERE id=? AND user_id=? AND revoked_at IS NULL').get(context.sessionId,context.userId);if(!row||row.verified_at<=now()-600000)fail('identity_reauthentication_required');}
 return context;
}
/** Controlled offline composition only. Never import this factory in HTTP. */
export function createPlatformMaintenance(db,{now=Date.now,keyring}={}){
 if(keyring)bindRestorationKeyring(db,keyring);
 return Object.freeze({
  grantAdmin({userId,reason}){userIdValue(userId);const note=reasonValue(reason);return transaction(db,()=>{if(!active(db,userId))fail('identity_required',401);if(db.prepare('SELECT 1 FROM identity_platform_roles WHERE user_id=?').get(userId))return{changed:false};db.prepare("INSERT INTO identity_platform_roles(user_id,role) VALUES(?,'admin')").run(userId);audit(db,'platform_admin_granted',userId,null,note,now);return{changed:true};});},
  revokeAdmin({userId,reason}){userIdValue(userId);const note=reasonValue(reason);return transaction(db,()=>{if(!db.prepare('SELECT 1 FROM identity_platform_roles WHERE user_id=?').get(userId))return{changed:false};const count=db.prepare("SELECT COUNT(*) n FROM identity_platform_roles r JOIN identity_account_access x ON x.user_id=r.user_id JOIN accounts a ON a.id=r.user_id WHERE x.suspended_at IS NULL AND a.status='active'").get().n;if(active(db,userId)&&count<=1)fail('last_platform_admin');db.prepare('DELETE FROM identity_platform_roles WHERE user_id=?').run(userId);db.prepare('UPDATE identity_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(now(),userId);audit(db,'platform_admin_revoked',userId,null,note,now);return{changed:true};});}
 });
}
export function createAccountAdministration(db,identity,{now=Date.now}={}){
 return Object.freeze({
  listAccounts(context,{limit=20,cursor=''}={}){assertPlatformAdmin(db,context,{now});if(!Number.isInteger(limit)||limit<1||limit>100||typeof cursor!=='string'||cursor.length>128)fail('invalid_request',400);const rows=db.prepare('SELECT a.id AS userId,a.login,c.email,a.status,x.suspended_at AS suspendedAt,x.revision FROM accounts a JOIN identity_account_access x ON x.user_id=a.id LEFT JOIN identity_account_contacts c ON c.user_id=a.id WHERE a.id>? ORDER BY a.id LIMIT ?').all(cursor,limit+1);const hasMore=rows.length>limit;const items=rows.slice(0,limit).map(row=>({...row,suspended:row.suspendedAt!==null}));return{items,nextCursor:hasMore?items.at(-1).userId:null};},
  changeAccountAccess(context,{userId,expectedRevision,action,reason}){
   const note=reasonValue(reason);if(!['suspend','resume','revokeSessions'].includes(action)||typeof userId!=='string'||userId.length>128||!Number.isInteger(expectedRevision)||expectedRevision<0)fail('invalid_request',400);
   const result=transaction(db,()=>{assertPlatformAdmin(db,context,{recent:true,now});identity.requireRecent(context);const row=db.prepare('SELECT suspended_at,revision FROM identity_account_access WHERE user_id=?').get(userId);if(!row)fail('not_found',404);if(row.revision!==expectedRevision)fail('revision_conflict',409);
    if(action==='suspend'&&db.prepare('SELECT 1 FROM identity_platform_roles WHERE user_id=?').get(userId)&&row.suspended_at===null){const count=db.prepare("SELECT COUNT(*) n FROM identity_platform_roles r JOIN identity_account_access x ON x.user_id=r.user_id JOIN accounts a ON a.id=r.user_id WHERE x.suspended_at IS NULL AND a.status='active'").get().n;if(count<=1)fail('last_platform_admin');}
    if(action!=='revokeSessions')db.prepare('UPDATE identity_account_access SET suspended_at=?,revision=revision+1 WHERE user_id=? AND revision=?').run(action==='suspend'?now():null,userId,expectedRevision);else db.prepare('UPDATE identity_account_access SET revision=revision+1 WHERE user_id=? AND revision=?').run(userId,expectedRevision);
    if(action!=='resume'){
     db.prepare('UPDATE identity_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(now(),userId);
     db.prepare('UPDATE identity_challenges SET used_at=? WHERE user_id=? AND used_at IS NULL').run(now(),userId);
     db.prepare('UPDATE identity_enrollments SET used_at=?,mfa_cipher=NULL,recovery_digests=NULL WHERE user_id=? AND used_at IS NULL').run(now(),userId);
     db.prepare('UPDATE identity_capabilities SET revoked_at=? WHERE subject_id=? AND used_at IS NULL AND revoked_at IS NULL').run(now(),userId);
    }
    audit(db,'account_'+action,userId,context.userId,note,now);return{changed:true,revision:expectedRevision+1};
   });if(action!=='resume')revokeReadLeases(db,{userId});return result;
  }
 });
}
