import assert from 'node:assert/strict';
import {DatabaseSync,backup} from 'node:sqlite';
import {mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {TOTP,Secret} from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import {createIdentity,createOwnerMaintenance,createIdentityRestoration} from '../cloud/identity/identity.mjs';
import {settleRestoredCapabilities,inspectRestoredCapabilities,captureCurrentSecurityState,releaseRestoredAccess,assertRestoredAccessReady} from '../cloud/identity/restoration.mjs';
import {enqueueMail,createSyntheticMailTransport,drainMail} from '../cloud/admission/mail.mjs';
const root=mkdtempSync(path.join(tmpdir(),'p3-restore-')),source=new DatabaseSync(path.join(root,'primary.sqlite'));
const keys={activeKeyId:'v1',keys:{v1:Buffer.alloc(32,91)}},password='Synthetic restoration password 2026';
let clock=Date.now(),checks=0,target;const now=()=>clock;
const otp=secret=>new TOTP({algorithm:'SHA1',digits:6,period:30,secret:Secret.fromBase32(secret)}).generate({timestamp:clock});
const eq=(a,b)=>{assert.deepEqual(a,b);checks++;};const denied=(fn,code)=>{assert.throws(fn,e=>!code||e.code===code);checks++;};
const tx=(db,fn)=>{db.exec('BEGIN IMMEDIATE');try{const value=fn();db.exec('COMMIT');return value;}catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}};
try{
 source.exec('PRAGMA foreign_keys=ON');for(const f of readdirSync(new URL('../cloud/migrations/',import.meta.url)).sort())source.exec(readFileSync(new URL('../cloud/migrations/'+f,import.meta.url),'utf8'));
 const dataset=randomUUID(),restoreId=randomUUID(),backupId=randomUUID();source.prepare("INSERT INTO cloud_dataset_identity VALUES(1,'cloud',?,'eremite-cloud-v1','synthetic')").run(dataset);
 const identity=createIdentity(source,keys,{now}),owner=createOwnerMaintenance(source,keys,{now}),setup=await owner.provisionOwner({login:'owner',password});owner.activateOwner({activationToken:setup.activationToken,totp:otp(setup.secret),recoveryAcknowledged:true});clock+=30000;
 const ch=await identity.beginLogin({login:'owner',password,ip:'192.0.2.91'}),session=identity.completeChallenge({...ch,totp:otp(setup.secret),ip:'192.0.2.91'});
 source.prepare('INSERT INTO identity_account_contacts(user_id,email,verified_at) VALUES(?,?,?)').run(setup.userId,'owner@restore.test',clock);
 identity.requestPasswordRecovery({email:'owner@restore.test',ip:'192.0.2.91',policy:{mode:'synthetic',applicationsEnabled:true,policyVersion:'synthetic-v1'}});
 const mailbox=createSyntheticMailTransport();await drainMail(source,keys,mailbox,{now});
 const oldCapabilities=new Map([['password_recovery',mailbox.messages[0].payload.emailToken]]);
 eq(source.prepare("SELECT COUNT(*) n FROM identity_capabilities WHERE purpose='password_recovery' AND binding_digest IS NOT NULL AND used_at IS NULL AND revoked_at IS NULL").get().n,1);
 const raw=randomBytes(32).toString('base64url'),digest=createHash('sha256').update(raw).digest('hex');
 source.prepare("INSERT INTO identity_capabilities(token_digest,purpose,subject_id,email,expires_at) VALUES(?,'pending_resume',?,'owner@restore.test',?)").run(digest,setup.userId,clock+600000);
 // Seed every lifecycle capability and each encrypted delivery state before the
 // backup, including already-used enrollments that can still retain payloads.
 for(const purpose of ['application_email','password_reset','security_notice']){
  const token=randomBytes(32).toString('base64url'),tokenDigest=createHash('sha256').update(token).digest('hex');oldCapabilities.set(purpose,token);
  source.prepare('INSERT INTO identity_capabilities(token_digest,purpose,subject_id,email,expires_at) VALUES(?,?,?,?,?)').run(tokenDigest,purpose,setup.userId,'owner@restore.test',clock+600000);
 }
 const encryptedMfa=source.prepare('SELECT mfa_cipher FROM accounts WHERE id=?').get(setup.userId).mfa_cipher;
 for(const [index,kind] of ['offline','recovery','invited'].entries())source.prepare('INSERT INTO identity_enrollments(token_digest,user_id,kind,expires_at,mfa_cipher,recovery_digests,used_at) VALUES(?,?,?,?,?,?,?)').run(createHash('sha256').update('synthetic-enrollment-'+kind).digest('hex'),setup.userId,kind,clock+600000,encryptedMfa,'["synthetic-recovery-digest"]',index===0?clock:null);
 const deliveryStates=['pending','retry','sending','failed','sent','cancelled'];
 const templates=['application_verify','invitation','pending_resume','password_recovery','security_notice','invitation'];
 const capabilityKinds=['application_email','invitation','pending_resume','password_recovery','security_notice','invitation'];
 tx(source,()=>{for(let i=0;i<deliveryStates.length;i++){
  const message=enqueueMail(source,keys,{to:'owner@restore.test',locale:'en',template:templates[i],payload:{syntheticSecret:'retired-delivery-'+i},capabilityKind:capabilityKinds[i],capabilityDigest:createHash('sha256').update('synthetic-delivery-'+i).digest('hex'),now:clock});
  source.prepare('UPDATE identity_mail_outbox SET state=?,lease_owner=?,lease_expires_at=? WHERE id=?').run(deliveryStates[i],'synthetic-sender',clock+600000,message);
 }});
 source.prepare("UPDATE identity_mail_sender SET lease_owner='synthetic-sender',lease_expires_at=?").run(clock+600000);
 eq(source.prepare('SELECT COUNT(*) n FROM identity_capabilities WHERE revoked_at IS NULL AND used_at IS NULL').get().n,5);
 eq(source.prepare('SELECT COUNT(*) n FROM identity_mail_outbox WHERE payload_cipher IS NOT NULL').get().n,6);
 const oldChallenge=await identity.beginLogin({login:'owner',password,ip:'192.0.2.91'});
 const invite=randomUUID();source.prepare("INSERT INTO access_invitations(id,email,locale,status,created_at) VALUES(?,'future@restore.test','en','issued',?)").run(invite,clock);source.prepare("INSERT INTO access_invitation_capabilities VALUES(?,?,'future@restore.test',?,NULL,NULL)").run(digest,invite,clock+600000);
 await backup(source,path.join(root,'restored.sqlite'));target=new DatabaseSync(path.join(root,'restored.sqlite'));target.exec('PRAGMA foreign_keys=ON');target.prepare('INSERT INTO cloud_restoration_identity VALUES(1,?,?,?,?,?)').run(restoreId,backupId,'a'.repeat(64),clock,'b'.repeat(64));
 const restored=createIdentity(target,keys,{now});denied(()=>restored.resolveSession(session.sessionToken),'identity_required');
 tx(target,()=>{createIdentityRestoration(target,keys,{now}).settleRestoration();settleRestoredCapabilities(target,{restoreId,backupId,now});});inspectRestoredCapabilities(target,{restoreId,backupId});checks++;
 eq(target.prepare('SELECT COUNT(*) n FROM identity_recovery_codes WHERE used_at IS NULL').get().n,0);eq(target.prepare('SELECT COUNT(*) n FROM access_invitation_capabilities WHERE revoked_at IS NULL AND used_at IS NULL').get().n,0);
 eq(target.prepare('SELECT COUNT(*) n FROM identity_capabilities WHERE revoked_at IS NULL AND used_at IS NULL').get().n,0);
 eq(target.prepare('SELECT COUNT(*) n FROM identity_enrollments WHERE used_at IS NULL OR mfa_cipher IS NOT NULL OR recovery_digests IS NOT NULL').get().n,0);
 eq(target.prepare('SELECT COUNT(*) n FROM identity_challenges WHERE used_at IS NULL').get().n,0);
 eq(target.prepare('SELECT COUNT(*) n FROM identity_mail_outbox WHERE payload_cipher IS NOT NULL OR lease_owner IS NOT NULL OR lease_expires_at IS NOT NULL').get().n,0);
 eq(target.prepare("SELECT COUNT(*) n FROM identity_mail_outbox WHERE state='cancelled'").get().n,5);
 eq({...target.prepare('SELECT lease_owner,lease_expires_at FROM identity_mail_sender').get()},{lease_owner:null,lease_expires_at:0});
 source.exec('BEGIN IMMEDIATE');const current=captureCurrentSecurityState(source);
 denied(()=>tx(target,()=>releaseRestoredAccess(target,current,keys,{restoreId,reason:'No lock proof',primaryStillLocked:()=>false,now})),'identity_restore_primary_not_locked');
 const changed=structuredClone(current);changed.accounts[0].password_record='different-current-password';denied(()=>tx(target,()=>releaseRestoredAccess(target,changed,keys,{restoreId,reason:'Mismatch',primaryStillLocked:()=>source.isTransaction,now})),'identity_restore_current_security_mismatch');
 const wrong=structuredClone(current);wrong.roles.push({user_id:setup.userId,role:'admin',revision:0});denied(()=>tx(target,()=>releaseRestoredAccess(target,wrong,keys,{restoreId,reason:'Role rollback',primaryStillLocked:()=>source.isTransaction,now})),'identity_restore_current_security_mismatch');
 const result=tx(target,()=>releaseRestoredAccess(target,current,keys,{restoreId,reason:'Synthetic controlled release',primaryStillLocked:()=>source.isTransaction,now}));eq(result.released,true);source.exec('ROLLBACK');
 assertRestoredAccessReady(target,keys);checks++;denied(()=>restored.resolveSession(session.sessionToken),'identity_required');
 denied(()=>restored.completeChallenge({...oldChallenge,totp:otp(setup.secret),ip:'192.0.2.91'}),'identity_invalid');
 denied(()=>restored.provePasswordRecovery({emailToken:oldCapabilities.get('password_recovery'),totp:otp(setup.secret),ip:'192.0.2.91'}),'capability_invalid');
 await assert.rejects(()=>restored.completePasswordRecovery({resetToken:oldCapabilities.get('password_reset'),newPassword:password,ip:'192.0.2.91'}),error=>error.code==='capability_invalid');checks++;
 const login=await restored.beginLogin({login:'owner',password,ip:'192.0.2.92'});denied(()=>restored.completeChallenge({...login,totp:otp(setup.secret),ip:'192.0.2.92'}),'identity_invalid');clock+=30000;
 const live=restored.completeChallenge({...login,totp:otp(setup.secret),ip:'192.0.2.92'});eq(restored.resolveSession(live.sessionToken).userId,setup.userId);
 const row=target.prepare('SELECT certificate_json FROM identity_restore_releases').get();target.prepare("UPDATE identity_restore_releases SET certificate_json=certificate_json||' '").run();denied(()=>assertRestoredAccessReady(target,keys));target.prepare('UPDATE identity_restore_releases SET certificate_json=?').run(row.certificate_json);
 target.prepare("UPDATE identity_restore_settlements SET details_json='tampered'").run();denied(()=>assertRestoredAccessReady(target,keys));eq(target.prepare('PRAGMA foreign_key_check').all(),[]);
 console.log(JSON.stringify({test:'P3 restoration',checks,oldCapabilitiesRevoked:true,staleProofRejected:true,currentStateRequired:true}));
}finally{if(source.isTransaction)source.exec('ROLLBACK');target?.close();source.close();rmSync(root,{recursive:true,force:true});}
