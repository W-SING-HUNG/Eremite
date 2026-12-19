import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';

const keyrings=new WeakMap();
const fail=(code='identity_restored_access_blocked')=>{throw Object.assign(new Error(code),{code,status:503});};
const hash=value=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');
const table=(db,name)=>Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
const fk=db=>{if(db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)fail('identity_foreign_keys_required');};
function keys(keyring){
 const id=keyring?.activeKeyId??keyring?.currentKeyVersion;
 const values=new Map([...(keyring?.keys instanceof Map?keyring.keys:Object.entries(keyring?.keys??{}))].map(([name,key])=>[name,Buffer.from(key)]));
 if(!/^[A-Za-z0-9_-]{1,40}$/u.test(id??'')||!values.has(id)||[...values.values()].some(key=>key.length!==32))fail('identity_restoration_key_invalid');
 return{id,values};
}
export function bindRestorationKeyring(database,keyring){fk(database);keys(keyring);keyrings.set(database,keyring);}
function restoration(db){
 if(!table(db,'cloud_restoration_identity'))return null;
 return db.prepare('SELECT instance_id,source_backup_id FROM cloud_restoration_identity WHERE singleton=1').get()??null;
}
function settlementHash(db,restoreId){
 const q=db.prepare('SELECT restore_id,source_backup_id,state,reason,created_at FROM identity_restore_quarantine WHERE restore_id=?').get(restoreId);
 const s=db.prepare('SELECT restore_id,version,details_json,settled_at FROM identity_restore_settlements WHERE restore_id=?').get(restoreId);
 if(!q||!s||q.state!=='quarantined'||s.version!==1)fail();
 return hash([q,s]);
}
/** Read-only check used by Identity and owner services; no maintenance authority. */
export function assertRestoredAccessReady(db,keyring){
 fk(db);if(table(db,'identity_primary_retirements')&&db.prepare('SELECT 1 FROM identity_primary_retirements LIMIT 1').get())fail('identity_primary_retired');const restore=restoration(db);
 const quarantine=table(db,'identity_restore_quarantine')?db.prepare('SELECT 1 FROM identity_restore_quarantine LIMIT 1').get():null;
 if(!restore){if(quarantine)fail();return true;}
 if(!table(db,'identity_restore_releases')||!table(db,'identity_restore_settlements'))fail();
 const row=db.prepare('SELECT * FROM identity_restore_releases WHERE restore_id=?').get(restore.instance_id);if(!row)fail();
 const ring=keys(keyring??keyrings.get(db));let cert;
 try{cert=JSON.parse(row.certificate_json);}catch{fail();}
 const dataset=table(db,'cloud_dataset_identity')?db.prepare('SELECT dataset_id FROM cloud_dataset_identity WHERE singleton=1').get()?.dataset_id:null;
 if(cert.version!==1||cert.restoreId!==restore.instance_id||cert.backupId!==restore.source_backup_id||cert.datasetId!==dataset||cert.settlementSha256!==settlementHash(db,restore.instance_id)||cert.releasedAt!==row.released_at||!ring.values.has(row.key_id)||typeof row.mac!=='string'||!/^[a-f0-9]{64}$/u.test(row.mac))fail();
 const expected=createHmac('sha256',ring.values.get(row.key_id)).update('eremite-restoration-release-v1:'+row.certificate_json).digest();
 if(!timingSafeEqual(expected,Buffer.from(row.mac,'hex')))fail();
 return true;
}

// Exact tables whose ephemeral authority may change during restoration. Account,
// membership, private-pairing and business tables remain in the full fingerprint.
export const restorationCapabilityTables=Object.freeze([
 'access_invitation_capabilities','identity_capabilities','identity_recovery_codes',
 'identity_mail_outbox','identity_mail_sender','identity_restore_quarantine',
 'identity_restore_settlements','identity_restore_releases','identity_restore_release_audit'
]);
/** Staging-only operation; caller owns the existing restoration transaction. */
export function settleRestoredCapabilities(db,{restoreId,backupId,now=Date.now}={}){
 fk(db);if(!db.isTransaction)fail('identity_restore_transaction_required');
 if(!table(db,'identity_private_spaces'))return{version:0,legacy:true};
 if(!table(db,'identity_restore_settlements')||!table(db,'identity_restore_quarantine'))fail('identity_restore_schema_required');
 if(!/^[0-9a-f-]{36}$/u.test(restoreId??'')||!/^[0-9a-f-]{36}$/u.test(backupId??''))fail('identity_restore_identity_invalid');
 const time=now(),counts={};
 counts.invitations=db.prepare('UPDATE access_invitation_capabilities SET revoked_at=? WHERE used_at IS NULL AND revoked_at IS NULL').run(time).changes;
 counts.capabilities=db.prepare('UPDATE identity_capabilities SET revoked_at=? WHERE used_at IS NULL AND revoked_at IS NULL').run(time).changes;
 db.prepare("UPDATE identity_capabilities SET binding_digest=NULL WHERE purpose IN ('registration_email','email_change','login_code','security_code') AND binding_digest IS NOT NULL").run();
 counts.recoveryCodes=db.prepare('UPDATE identity_recovery_codes SET used_at=? WHERE used_at IS NULL').run(time).changes;
 counts.enrollmentPayloads=db.prepare('UPDATE identity_enrollments SET used_at=COALESCE(used_at,?),mfa_cipher=NULL,recovery_digests=NULL').run(time).changes;
 counts.mail=db.prepare("UPDATE identity_mail_outbox SET state=CASE WHEN state IN('pending','retry','sending','failed') THEN 'cancelled' ELSE state END,payload_cipher=NULL,lease_owner=NULL,lease_expires_at=NULL,last_code=CASE WHEN state IN('pending','retry','sending','failed') THEN 'restoration_revoked' ELSE last_code END").run().changes;
 db.prepare('UPDATE identity_mail_sender SET lease_owner=NULL,lease_expires_at=0').run();
 db.prepare('DELETE FROM identity_restore_releases').run();db.prepare('DELETE FROM identity_restore_settlements').run();db.prepare('DELETE FROM identity_restore_quarantine').run();
 db.prepare("INSERT INTO identity_restore_quarantine(restore_id,source_backup_id,state,reason,created_at) VALUES(?,?,'quarantined','security_state_not_current',?)").run(restoreId,backupId,time);
 const details={version:1,restoreId,backupId,counts};
 db.prepare('INSERT INTO identity_restore_settlements VALUES(?,1,?,?)').run(restoreId,JSON.stringify(details),time);
 db.prepare("INSERT INTO identity_restore_release_audit(restore_id,event,reason,occurred_at) VALUES(?,'quarantined','restoration_revoked_all_old_capabilities',?)").run(restoreId,time);
 inspectRestoredCapabilities(db,{restoreId,backupId});return{...details,accessState:'quarantined',productionTakeover:'BLOCKED'};
}
/** Independent post-settlement validation, not a table-exclusion substitute. */
export function inspectRestoredCapabilities(db,{restoreId,backupId}={}){
 fk(db);if(!table(db,'identity_private_spaces'))return true;
 if(!table(db,'identity_restore_settlements'))fail('identity_restored_state_invalid');
 const q=db.prepare('SELECT * FROM identity_restore_quarantine WHERE restore_id=? AND source_backup_id=?').get(restoreId,backupId);
 if(!q||q.state!=='quarantined'||db.prepare('SELECT 1 FROM identity_restore_releases').get()||db.prepare('SELECT 1 FROM access_invitation_capabilities WHERE used_at IS NULL AND revoked_at IS NULL').get()||db.prepare('SELECT 1 FROM identity_capabilities WHERE used_at IS NULL AND revoked_at IS NULL').get()||db.prepare('SELECT 1 FROM identity_recovery_codes WHERE used_at IS NULL').get()||db.prepare('SELECT 1 FROM identity_enrollments WHERE used_at IS NULL OR mfa_cipher IS NOT NULL OR recovery_digests IS NOT NULL').get()||db.prepare("SELECT 1 FROM identity_mail_outbox WHERE state IN('pending','retry','sending','failed') OR payload_cipher IS NOT NULL OR lease_owner IS NOT NULL OR lease_expires_at IS NOT NULL").get()||db.prepare('SELECT 1 FROM identity_mail_sender WHERE lease_owner IS NOT NULL OR lease_expires_at<>0').get())fail('identity_restored_state_invalid');
 settlementHash(db,restoreId);return true;
}

/** Maintenance comparison only. No row or secret may be exposed over HTTP. */
export function captureCurrentSecurityState(db){
 fk(db);if(!db.isTransaction)fail('identity_restore_primary_transaction_required');
 if(!table(db,'identity_private_spaces'))fail('identity_restore_schema_required');
 const marker=db.prepare('SELECT dataset_id FROM cloud_dataset_identity WHERE singleton=1').get();if(!marker)fail('identity_restore_identity_invalid');
 const accounts=db.prepare('SELECT id,login,password_record,status,mfa_cipher,last_totp_step FROM accounts ORDER BY id').all().map(row=>({...row}));
 const pairs=db.prepare('SELECT * FROM identity_private_spaces ORDER BY user_id').all().map(row=>({...row}));
 const members=db.prepare('SELECT id,user_id,workspace_id,active,role FROM memberships ORDER BY user_id').all().map(row=>({...row}));
 const access=db.prepare('SELECT * FROM identity_account_access ORDER BY user_id').all().map(row=>({...row}));
 const roles=db.prepare('SELECT * FROM identity_platform_roles ORDER BY user_id').all().map(row=>({...row}));
 const emailSignIn=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='identity_email_signin'").get()
  ?db.prepare('SELECT user_id FROM identity_email_signin ORDER BY user_id').all().map(row=>row.user_id):[];
 const contacts=db.prepare('SELECT * FROM identity_account_contacts ORDER BY user_id').all().map(row=>({...row}));
 const closures=table(db,'identity_account_closures')?db.prepare('SELECT * FROM identity_account_closures ORDER BY user_id').all().map(row=>({...row})):undefined;
 const revokedDevices=table(db,'workspace_sync_devices')?db.prepare('SELECT device_id,user_id,workspace_id,revoked_at FROM workspace_sync_devices WHERE revoked_at IS NOT NULL ORDER BY device_id').all().map(row=>({...row})):undefined;
 const mailSuppressions=table(db,'identity_mail_suppressions')?db.prepare('SELECT recipient_digest,reason FROM identity_mail_suppressions ORDER BY recipient_digest').all().map(row=>({...row})):undefined;
 return{version:1,datasetId:marker.dataset_id,accounts,pairs,members,access,roles,contacts,...(emailSignIn.length?{emailSignIn}:{}),
  ...(closures?{closures}:{}),...(revokedDevices?{revokedDevices}:{}),...(mailSuppressions?{mailSuppressions}:{})};
}
const comparable=state=>({...state,accounts:state.accounts.map(({last_totp_step,...row})=>row)});
/** Caller must hold both stopped-Host leases and primary BEGIN IMMEDIATE until
 * this target transaction commits. A persisted old receipt is never accepted. */
export function releaseRestoredAccess(targetDb,currentPrimaryState,keyring,{restoreId,reason,now=Date.now,primaryStillLocked}={}){
 fk(targetDb);if(!targetDb.isTransaction)fail('identity_restore_transaction_required');
 if(typeof reason!=='string'||!reason.trim()||reason.length>1000||typeof primaryStillLocked!=='function'||primaryStillLocked()!==true)fail('identity_restore_primary_not_locked');
 const restored=restoration(targetDb);if(!restored||restored.instance_id!==restoreId)fail('identity_restore_identity_invalid');
 inspectRestoredCapabilities(targetDb,{restoreId,backupId:restored.source_backup_id});
 const target=captureCurrentSecurityState(targetDb);
 if(!currentPrimaryState||currentPrimaryState.version!==1||JSON.stringify(comparable(target))!==JSON.stringify(comparable(currentPrimaryState)))fail('identity_restore_current_security_mismatch');
 for(const account of currentPrimaryState.accounts){
  if(!Number.isSafeInteger(account.last_totp_step)||account.last_totp_step< -1)fail('identity_restore_current_security_mismatch');
  targetDb.prepare('UPDATE accounts SET last_totp_step=MAX(last_totp_step,?) WHERE id=?').run(account.last_totp_step,account.id);
 }
 if(primaryStillLocked()!==true)fail('identity_restore_primary_not_locked');
 const ring=keys(keyring),releasedAt=now(),cert={version:1,releaseId:randomUUID(),restoreId,backupId:restored.source_backup_id,datasetId:target.datasetId,settlementSha256:settlementHash(targetDb,restoreId),currentSecuritySha256:hash(currentPrimaryState),releasedAt};
 const json=JSON.stringify(cert),mac=createHmac('sha256',ring.values.get(ring.id)).update('eremite-restoration-release-v1:'+json).digest('hex');
 targetDb.prepare('INSERT INTO identity_restore_releases(restore_id,certificate_json,key_id,mac,released_at) VALUES(?,?,?,?,?)').run(restoreId,json,ring.id,mac,releasedAt);
 targetDb.prepare("INSERT INTO identity_restore_release_audit(restore_id,event,reason,occurred_at) VALUES(?,'released_against_current_primary',?,?)").run(restoreId,reason.trim(),releasedAt);
 assertRestoredAccessReady(targetDb,keyring);return{released:true,restoreId,releaseId:cert.releaseId,currentSecuritySha256:cert.currentSecuritySha256};
}
