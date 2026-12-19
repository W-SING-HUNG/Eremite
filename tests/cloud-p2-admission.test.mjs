import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {TOTP,Secret} from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import {createIdentity,createOwnerMaintenance} from '../cloud/identity/identity.mjs';
import {createPlatformMaintenance,createAccountAdministration} from '../cloud/identity/access.mjs';
import {createAdmission} from '../cloud/admission/service.mjs';
import {createSyntheticMailTransport,drainMail,normalizeSyntheticEmail,assertAdmissionDatabase} from '../cloud/admission/mail.mjs';

const root=mkdtempSync(path.join(process.env.EREMITE_TEST_TMPDIR||tmpdir(),'eremite-p2-admission-'));
const schema=readFileSync(new URL('../cloud/identity/schema.sql',import.meta.url),'utf8');
const migration=readFileSync(new URL('../cloud/migrations/0011_admission_delivery.sql',import.meta.url),'utf8');
const keyring={activeKeyId:'v1',keys:new Map([['v1',Buffer.alloc(32,53)]])};
const password='Synthetic admission password 2026';
const policy={mode:'synthetic',applicationsEnabled:true,policyVersion:'synthetic-v1'};
let checks=0;const dbs=[];
const eq=(a,b)=>{assert.deepEqual(a,b);checks++;};
const ok=value=>{assert.ok(value);checks++;};
const throws=(fn,code)=>{assert.throws(fn,code?error=>error.code===code:undefined);checks++;};
const rejects=async(fn,code)=>{await assert.rejects(fn,code?error=>error.code===code:undefined);checks++;};
async function fixture(name){
 const db=new DatabaseSync(path.join(root,name+'.sqlite'));dbs.push(db);db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;');db.exec(schema);db.exec('BEGIN IMMEDIATE');db.exec(migration);db.exec('COMMIT');
 let time=Date.UTC(2026,9,31);const now=()=>time,advance=ms=>{time+=ms;};
 const otp=secret=>new TOTP({algorithm:'SHA1',digits:6,period:30,secret:Secret.fromBase32(secret)}).generate({timestamp:time});
 const identity=createIdentity(db,keyring,{now}),owner=createOwnerMaintenance(db,keyring,{now});
 const setup=await owner.provisionOwner({login:'admin@fixture.test',password});owner.activateOwner({activationToken:setup.activationToken,totp:otp(setup.secret),recoveryAcknowledged:true});
 createPlatformMaintenance(db,{now}).grantAdmin({userId:setup.userId,reason:'synthetic admission administrator'});
 let context;
 async function login(){advance(30000);const challenge=await identity.beginLogin({login:'admin@fixture.test',password,ip:'192.0.2.1'});const session=identity.completeChallenge({...challenge,totp:otp(setup.secret),ip:'192.0.2.1'});context=identity.resolveSession(session.sessionToken);return context;}
 await login();const admission=createAdmission(db,keyring,{identity,now,policy}),transport=createSyntheticMailTransport();
 return{db,identity,admission,transport,setup,now,advance,otp,login,get context(){return context;}};
}
async function application(f,email){
 eq(f.admission.submitApplication({email,name:'Synthetic visitor',purpose:'Synthetic review',locale:'en',policyVersion:'synthetic-v1',ip:'192.0.2.2'}),{accepted:true});
 await drainMail(f.db,keyring,f.transport,{now:f.now});const message=f.transport.messages.findLast(message=>message.to===email&&message.template==='application_verify');ok(message);
 eq(f.admission.verifyApplicationEmail({emailToken:message.payload.emailToken,ip:'192.0.2.2'}),{verified:true});
 return{row:f.admission.listApplications(f.context).items.find(row=>row.email===email),message};
}
try{
 const f=await fixture('policy');const closed=createAdmission(f.db,keyring,{identity:f.identity,now:f.now});
 eq(closed.getPolicy(),{applicationsEnabled:false,syntheticOnly:true,policyVersion:null});
 throws(()=>closed.submitApplication({email:'real@example.com'}),'access_intake_closed');
 eq(f.db.prepare('SELECT COUNT(*) n FROM access_applications').get().n,0);
 throws(()=>createAdmission(f.db,keyring,{identity:f.identity,policy:{mode:'production',applicationsEnabled:true}}),'access_real_intake_disabled');
 throws(()=>f.admission.submitApplication({email:'real@example.com',policyVersion:'synthetic-v1',ip:'192.0.2.2'}),'access_synthetic_email_required');
 for(const email of ['user@test','user@a..test','user@-a.test','a@@example.test',' a@example.test','a@example.test\n'])throws(()=>normalizeSyntheticEmail(email));
 eq(normalizeSyntheticEmail('Visitor+tag@Example.test'),'visitor+tag@example.test');
 await rejects(()=>drainMail(f.db,keyring,{async send(){throw Error('must never run');}}),'access_real_delivery_disabled');
 await rejects(()=>drainMail(f.db,keyring,f.transport,{limit:11}),'access_mail_limit_invalid');
 await rejects(()=>f.transport.send({messageId:'not-real',to:'real@example.com',payload:{}}),'access_synthetic_email_required');eq(f.transport.messages.length,0);
 const app=await application(f,'visitor@example.test');
 eq(app.row.state,'pending');eq(app.row.revision,1);
 throws(()=>f.admission.verifyApplicationEmail({emailToken:app.message.payload.emailToken,ip:'192.0.2.2'}),'capability_invalid');
 eq(f.admission.listApplications(f.context,{limit:1,status:'pending'}).items.length,1);
 throws(()=>f.admission.listApplications({...f.context}),'identity_required');
 throws(()=>f.admission.listApplications(f.context,{cursor:'broken'}),'access_cursor_invalid');
 const serialized=JSON.stringify(f.db.prepare('SELECT * FROM identity_mail_outbox').all());ok(!serialized.includes(app.message.payload.emailToken));
 // Two racing approvals with one observed revision produce one decision and one invitation.
 const races=await Promise.allSettled([1,2].map(()=>Promise.resolve().then(()=>f.admission.decideApplication(f.context,{applicationId:app.row.id,expectedRevision:1,decision:'approve',reason:'synthetic approve'}))));
 eq(races.filter(x=>x.status==='fulfilled').length,1);eq(races.filter(x=>x.status==='rejected'&&x.reason.code==='access_revision_conflict').length,1);
 eq(f.db.prepare('SELECT COUNT(*) n FROM access_invitations').get().n,1);
 const approved=races.find(x=>x.status==='fulfilled').value;
 const delivery=await drainMail(f.db,keyring,f.transport,{now:f.now});eq(delivery.sent,1);
 const invite=f.transport.messages.findLast(message=>message.template==='invitation');ok(invite);
 eq(f.admission.inspectInvitation({invitationToken:invite.payload.invitationToken}).email,'visitor@example.test');
 eq(invite.payload.expiresAt-f.now(),7*86400000);
 // Same-email administrator retry is idempotent; listing never contains tokens.
 eq(f.admission.createInvitation(f.context,{email:'visitor@example.test',reason:'repeat approved invitation'}).invitationId,approved.invitationId);
 eq(f.db.prepare('SELECT COUNT(*) n FROM identity_mail_outbox').get().n,2);
 ok(!JSON.stringify(f.admission.listInvitations(f.context)).includes(invite.payload.invitationToken));
 const reissued=f.admission.changeInvitation(f.context,{invitationId:approved.invitationId,expectedRevision:0,action:'reissue',reason:'synthetic reissue'});
 throws(()=>f.admission.inspectInvitation({invitationToken:invite.payload.invitationToken}),'capability_invalid');
 await drainMail(f.db,keyring,f.transport,{now:f.now});const replacement=f.transport.messages.at(-1);
 ok(replacement.payload.invitationToken!==invite.payload.invitationToken);eq(f.admission.inspectInvitation({invitationToken:replacement.payload.invitationToken}).email,'visitor@example.test');
 f.admission.changeInvitation(f.context,{invitationId:reissued.invitationId,expectedRevision:0,action:'revoke',reason:'synthetic revoke'});
 throws(()=>f.admission.inspectInvitation({invitationToken:replacement.payload.invitationToken}),'capability_invalid');
 // Reissue, then register through the real Identity service; consumed invitation cannot replay.
 f.admission.createInvitation(f.context,{email:'normal@example.test',reason:'ordinary user'});await drainMail(f.db,keyring,f.transport,{now:f.now});
 const ordinaryToken=f.transport.messages.at(-1).payload.invitationToken;
 const ordinary=await f.identity.registerInvitedAccount({invitationToken:ordinaryToken,password,ip:'192.0.2.3'});
 const material=f.identity.beginMfaEnrollment(ordinary);f.identity.completeMfaEnrollment({...ordinary,totp:f.otp(material.secret),recoveryAcknowledged:true});f.advance(30000);
 const challenge=await f.identity.beginLogin({login:'normal@example.test',password,ip:'192.0.2.3'}),session=f.identity.completeChallenge({...challenge,totp:f.otp(material.secret),ip:'192.0.2.3'}),ordinaryContext=f.identity.resolveSession(session.sessionToken);
 throws(()=>f.admission.listApplications(ordinaryContext),'platform_admin_required');
 throws(()=>f.admission.createInvitation(ordinaryContext,{email:'thief@example.test',reason:'not permitted'}),'platform_admin_required');
 throws(()=>f.admission.inspectInvitation({invitationToken:ordinaryToken}),'capability_invalid');
 await rejects(()=>f.identity.registerInvitedAccount({invitationToken:ordinaryToken,password,ip:'192.0.2.3'}),'capability_invalid');
 eq(f.db.prepare('SELECT COUNT(*) n FROM accounts').get().n,2);
 throws(()=>f.admission.createInvitation(f.context,{email:'normal@example.test',reason:'existing account'}),'access_account_exists');
 // Permission must be read live, not cached when the service was constructed.
 f.db.prepare('DELETE FROM identity_platform_roles WHERE user_id=?').run(f.setup.userId);
 throws(()=>f.admission.listInvitations(f.context),'platform_admin_required');

 const atomic=await fixture('atomic');const pending=await application(atomic,'rollback@example.test');
 const beforeAudit=atomic.db.prepare('SELECT COUNT(*) n FROM access_audit').get().n;
 atomic.db.exec("CREATE TRIGGER synthetic_delivery_failure BEFORE INSERT ON identity_mail_outbox WHEN NEW.template='invitation' BEGIN SELECT RAISE(ABORT,'synthetic_delivery_failure'); END;");
 throws(()=>atomic.admission.decideApplication(atomic.context,{applicationId:pending.row.id,expectedRevision:1,decision:'approve',reason:'forced transaction failure'}));
 eq(atomic.db.prepare('SELECT state FROM access_applications').get().state,'pending');eq(atomic.db.prepare('SELECT COUNT(*) n FROM access_invitations').get().n,0);eq(atomic.db.prepare('SELECT COUNT(*) n FROM access_invitation_capabilities').get().n,0);eq(atomic.db.prepare('SELECT COUNT(*) n FROM access_audit').get().n,beforeAudit);
 atomic.db.exec('DROP TRIGGER synthetic_delivery_failure');
 const reject=atomic.admission.decideApplication(atomic.context,{applicationId:pending.row.id,expectedRevision:1,decision:'reject',reason:'synthetic decline'});eq(reject.status,'rejected');eq(atomic.db.prepare('SELECT COUNT(*) n FROM access_invitations').get().n,0);

 const quotas=await fixture('quotas');
 quotas.admission.submitApplication({email:'same@example.test',policyVersion:'synthetic-v1',ip:'192.0.2.4'});
 throws(()=>quotas.admission.submitApplication({email:'same@example.test',policyVersion:'synthetic-v1',ip:'192.0.2.4'}),'access_mail_limited');
 for(let i=1;i<5;i++){quotas.advance(60000);quotas.admission.submitApplication({email:'same@example.test',policyVersion:'synthetic-v1',ip:'192.0.2.4'});}
 quotas.advance(60000);throws(()=>quotas.admission.submitApplication({email:'same@example.test',policyVersion:'synthetic-v1',ip:'192.0.2.4'}),'access_mail_limited');
 eq(quotas.db.prepare('SELECT COUNT(*) n FROM access_applications').get().n,1);eq(quotas.db.prepare("SELECT COUNT(*) n FROM identity_capabilities WHERE revoked_at IS NULL").get().n,1);
 const quotaMailer=createSyntheticMailTransport();await drainMail(quotas.db,keyring,quotaMailer,{now:quotas.now});eq(quotaMailer.messages.length,1);eq(quotas.db.prepare("SELECT COUNT(*) n FROM identity_mail_outbox WHERE state='cancelled' AND payload_cipher IS NULL").get().n,4);
 for(let i=0;i<30;i++)quotas.admission.submitApplication({email:`ip-${i}@example.test`,policyVersion:'synthetic-v1',ip:'192.0.2.9'});
 throws(()=>quotas.admission.submitApplication({email:'ip-denied@example.test',policyVersion:'synthetic-v1',ip:'192.0.2.9'}),'access_mail_limited');

 const mail=await fixture('delivery');mail.admission.createInvitation(mail.context,{email:'retry@example.test',reason:'delivery failures'});
 const failing=createSyntheticMailTransport({failures:5});
 for(const delay of [0,60000,300000,1800000,7200000]){mail.advance(delay);const result=await drainMail(mail.db,keyring,failing,{now:mail.now});eq(result.failed,1);}
 eq(mail.db.prepare('SELECT state FROM identity_mail_outbox').get().state,'failed');eq(failing.messages.length,0);
 await mail.login();const failedMessage=mail.db.prepare('SELECT id FROM identity_mail_outbox').get();eq(mail.admission.retryMail(mail.context,{messageId:failedMessage.id}),{queued:true});
 const success=createSyntheticMailTransport();eq((await drainMail(mail.db,keyring,success,{now:mail.now})).sent,1);eq(success.messages.length,1);eq(mail.db.prepare('SELECT payload_cipher FROM identity_mail_outbox').get().payload_cipher,null);
 // A stale sender lease blocks delivery until expiry; recovery preserves the message ID.
 mail.admission.createInvitation(mail.context,{email:'lease@example.test',reason:'lease fixture'});const leaseMessage=mail.db.prepare("SELECT id FROM identity_mail_outbox WHERE state='pending'").get();
 mail.db.prepare('UPDATE identity_mail_sender SET lease_owner=?,lease_expires_at=? WHERE id=1').run('crashed',mail.now()+1000);
 eq((await drainMail(mail.db,keyring,success,{now:mail.now})).busy,true);mail.advance(1001);eq((await drainMail(mail.db,keyring,success,{now:mail.now})).sent,1);eq(success.messages.at(-1).messageId,leaseMessage.id);
 mail.admission.createInvitation(mail.context,{email:'overlap@example.test',reason:'overlap fixture'});
 const overlapping=await Promise.all([drainMail(mail.db,keyring,success,{now:mail.now}),drainMail(mail.db,keyring,success,{now:mail.now})]);
 eq(overlapping.filter(result=>result.busy).length,1);eq(overlapping.reduce((sum,result)=>sum+result.sent,0),1);eq(success.messages.filter(message=>message.to==='overlap@example.test').length,1);
 mail.admission.createInvitation(mail.context,{email:'crash@example.test',reason:'in-flight crash fixture'});
 const inFlight=mail.db.prepare("SELECT id FROM identity_mail_outbox WHERE state='pending'").get();
 mail.db.prepare("UPDATE identity_mail_outbox SET state='sending',attempts=1,lease_owner='dead-sender',lease_expires_at=? WHERE id=?").run(mail.now()-1,inFlight.id);
 eq((await drainMail(mail.db,keyring,success,{now:mail.now})).sent,1);eq(success.messages.at(-1).messageId,inFlight.id);eq(mail.db.prepare('SELECT attempts FROM identity_mail_outbox WHERE id=?').get(inFlight.id).attempts,2);
 // Revocation/expiry cancel even an exhausted failed message and destroy its sensitive payload.
 mail.admission.createInvitation(mail.context,{email:'expired@example.test',reason:'expired failure'});const expired=mail.db.prepare("SELECT id,capability_digest FROM identity_mail_outbox WHERE state='pending'").get();
 mail.db.prepare("UPDATE identity_mail_outbox SET state='failed' WHERE id=?").run(expired.id);mail.db.prepare('UPDATE access_invitation_capabilities SET expires_at=? WHERE token_digest=?').run(mail.now()-1,expired.capability_digest);
 await drainMail(mail.db,keyring,success,{now:mail.now});eq(mail.db.prepare('SELECT state,payload_cipher FROM identity_mail_outbox WHERE id=?').get(expired.id),Object.assign(Object.create(null),{state:'cancelled',payload_cipher:null}));
 // Global delivery quota also applies to administrator retries.
 mail.admission.createInvitation(mail.context,{email:'global@example.test',reason:'global limit'});
 mail.db.prepare("DELETE FROM admission_mail_attempts WHERE kind='delivery'").run();
 const add=mail.db.prepare("INSERT INTO admission_mail_attempts(kind,purpose,email_digest,ip_digest,occurred_at) VALUES('delivery','fixture','digest','digest',?)");for(let i=0;i<100;i++)add.run(mail.now());
 const sentBefore=success.messages.length;await rejects(()=>drainMail(mail.db,keyring,success,{now:mail.now}),'access_mail_limited');eq(success.messages.length,sentBefore);eq(mail.db.prepare('SELECT lease_owner FROM identity_mail_sender').get().lease_owner,null);

 const restored=await fixture('restored');restored.db.exec("CREATE TABLE cloud_restoration_identity(id TEXT PRIMARY KEY) STRICT;INSERT INTO cloud_restoration_identity VALUES('old-restore-marker')");
 throws(()=>assertAdmissionDatabase(restored.db),'identity_restoration_quarantined');
 throws(()=>restored.admission.submitApplication({email:'blocked@example.test',policyVersion:'synthetic-v1',ip:'192.0.2.7'}),'identity_restoration_quarantined');
 await rejects(()=>drainMail(restored.db,keyring,restored.transport,{now:restored.now}),'identity_restoration_quarantined');eq(restored.transport.messages.length,0);
 restored.db.exec("DROP TABLE cloud_restoration_identity;INSERT INTO identity_restore_quarantine VALUES('r','b','quarantined','security_state_not_current',0)");
 throws(()=>restored.admission.inspectInvitation({invitationToken:'x'.repeat(43)}),'identity_restoration_quarantined');
 for(const db of dbs)eq(db.prepare('PRAGMA foreign_key_check').all(),[]);
 console.log(`Cloud P2 admission/mail: ${checks} assertions passed; synthetic .test delivery only; no network transport.`);
}finally{for(const db of dbs)db.close();}
