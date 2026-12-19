import {randomUUID} from 'node:crypto';
import {makePasswordRecord,verifyPassword} from './password.mjs';
import {normalizeMailbox,consumeMailRequestBudget,enqueueMail,cancelCapabilityMail} from '../admission/mail.mjs';
const fail=(code='capability_invalid',status=401)=>{throw Object.assign(new Error(code),{code,status});};

export function accountRecoveryEnabled(policy, mailTarget = 'synthetic') {
 return mailTarget === 'provider' || (mailTarget === 'synthetic' && policy?.mode === 'synthetic' && policy.policyVersion === 'synthetic-v1'
   && (policy.applicationsEnabled === true || policy.registrationEnabled === true));
}

export function createAccountLifecycle(db,keyring,h){
 if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='identity_account_preferences'").get())return{};
 const {now,tx,digest,randomToken,tokenValid,event,revoke,step,decrypt,reservePassword,failure,recent,accountAllowed,mailTarget}=h;
 const mailMode=mailTarget==='provider'?'production':'synthetic';
 const account=id=>db.prepare('SELECT a.*,c.email FROM accounts a JOIN identity_account_contacts c ON c.user_id=a.id WHERE a.id=?').get(id);
 const binding=a=>digest(JSON.stringify([a.id,a.password_record,a.mfa_cipher,a.status,db.prepare('SELECT revision,suspended_at FROM identity_account_access WHERE user_id=?').get(a.id)]));
 const allowed=id=>{if(!accountAllowed(id))fail();};
 const cap=(raw,purpose)=>{if(!tokenValid(raw))fail();const row=db.prepare('SELECT * FROM identity_capabilities WHERE token_digest=? AND purpose=? AND used_at IS NULL AND revoked_at IS NULL AND expires_at>? AND attempts<5').get(digest(raw),purpose,now());if(!row)fail();const a=account(row.subject_id);if(!a||row.binding_digest!==binding(a))fail();allowed(a.id);return{row,a};};
 function invalidate(id, purpose = null) {
  const active = db.prepare(`SELECT token_digest FROM identity_capabilities
    WHERE subject_id=? AND used_at IS NULL AND revoked_at IS NULL
      AND purpose IN('pending_resume','password_recovery','password_reset','email_change','login_code','security_code')
      AND (? IS NULL OR purpose=?)`).all(id,purpose,purpose);
  for (const {token_digest: tokenDigest} of active) {
   db.prepare('UPDATE identity_capabilities SET revoked_at=?,binding_digest=NULL WHERE token_digest=?').run(now(),tokenDigest);
   cancelCapabilityMail(db,tokenDigest);
  }
 }
 const issue=(a,purpose,minutes,proofKind=null)=>{const raw=randomToken();db.prepare('INSERT INTO identity_capabilities(token_digest,purpose,subject_id,email,expires_at,binding_digest,proof_kind) VALUES(?,?,?,?,?,?,?)').run(digest(raw),purpose,a.id,a.email,now()+minutes*60000,binding(a),proofKind);return raw;};
 function request({email,ip,policy},purpose,status){
  if(!accountRecoveryEnabled(policy,mailTarget))fail('access_intake_closed',403);
  email=normalizeMailbox(email,{mode:mailMode});
  return tx(()=>{consumeMailRequestBudget(db,{purpose,email,ip,now:now()});const a=db.prepare('SELECT a.*,c.email FROM accounts a JOIN identity_account_contacts c ON c.user_id=a.id WHERE c.email=?').get(email);if(!a||!(Array.isArray(status)?status:[status]).includes(a.status)||!accountAllowed(a.id))return{accepted:true};
   // Requesting another mailbox link supersedes only the unproved link for that flow.
   // Broader cancellation belongs to the proof and credential-change boundaries.
   invalidate(a.id,purpose);const raw=issue(a,purpose,10);enqueueMail(db,keyring,{to:email,locale:db.prepare('SELECT locale FROM identity_account_preferences WHERE user_id=?').get(a.id)?.locale??'zh',template:purpose,payload:{...(purpose==='pending_resume'?{resumeToken:raw}:{emailToken:raw}),path:purpose==='pending_resume'?'/resume':'/recover'},capabilityKind:purpose,capabilityDigest:digest(raw),now:now(),deliveryTarget:mailTarget});event(purpose+'_requested',a.id);return{accepted:true};});
 }
 const securityNotice=id=>{const a=account(id),raw=issue(a,'security_notice',10);enqueueMail(db,keyring,{to:a.email,locale:db.prepare('SELECT locale FROM identity_account_preferences WHERE user_id=?').get(id)?.locale??'zh',template:'security_notice',payload:{event:'password_changed',occurredAt:now()},capabilityKind:'security_notice',capabilityDigest:digest(raw),now:now(),deliveryTarget:mailTarget});};
 const consume=row=>{if(db.prepare('UPDATE identity_capabilities SET used_at=? WHERE token_digest=? AND used_at IS NULL AND revoked_at IS NULL').run(now(),row.token_digest).changes!==1)fail();};
 const newEnrollment=(a,kind)=>{db.prepare('UPDATE identity_enrollments SET used_at=COALESCE(used_at,?),mfa_cipher=NULL,recovery_digests=NULL WHERE user_id=?').run(now(),a.id);const token=randomToken();db.prepare('INSERT INTO identity_enrollments(token_digest,user_id,kind,expires_at) VALUES(?,?,?,?)').run(digest(token),a.id,kind,now()+600000);return token;};
 const checkRevision=n=>{if(!Number.isSafeInteger(n)||n<0)fail('invalid_request',400);};
 const checkText=(s,max)=>{if(typeof s!=='string'||s.length>max)fail('invalid_request',400);return s.trim();};
 const assertContext=context=>h.assertContext(context);
 return{
  requestPendingResume(input){return request(input,'pending_resume','pending');},
  async provePendingResume({emailToken,resumeToken,password,ip,signal}){emailToken=emailToken??resumeToken;
   const initial=cap(emailToken,'pending_resume');if(initial.a.status!=='pending')fail();const reservation=reservePassword(initial.a.login,ip);
   try{const valid=await verifyPassword(password,initial.a.password_record,{signal});if(!valid){failure(initial.a.login,ip,initial.a.id);fail();}return tx(()=>{const {row,a}=cap(emailToken,'pending_resume');if(a.status!=='pending')fail();consume(row);invalidate(a.id);revoke(a.id);const enrollmentToken=newEnrollment(a,'invited');event('pending_registration_resumed',a.id);return{enrollmentToken};});}
   finally{db.prepare('DELETE FROM identity_password_attempts WHERE id=?').run(reservation);}
  },
  requestPasswordRecovery(input){return request(input,'password_recovery',['active','recovery']);},
  recoveryMethod({emailToken}) {
   const {a}=cap(emailToken,'password_recovery');
   return {method:h.emailAuth.usesEmail(a.id)?'email':'authenticator'};
  },
  provePasswordRecovery({emailToken,totp,recoveryCode,ip}){
   const initial=cap(emailToken,'password_recovery');h.throttle(initial.a.login,ip);
   const result=tx(()=>{const {row,a}=cap(emailToken,'password_recovery');if(!['active','recovery'].includes(a.status))fail();db.prepare('UPDATE identity_capabilities SET attempts=attempts+1 WHERE token_digest=?').run(row.token_digest);
    let proofKind;
    if(h.emailAuth.usesEmail(a.id)){
     if(totp!==undefined||recoveryCode!==undefined)return null;
     proofKind=null;
    }
    else if(typeof totp==='string'&&recoveryCode===undefined){const accepted=step(decrypt(a.mfa_cipher,a.id),totp);if(accepted===null||accepted<=a.last_totp_step)return null;db.prepare('UPDATE accounts SET last_totp_step=? WHERE id=?').run(accepted,a.id);proofKind='totp';}
    else if(typeof recoveryCode==='string'&&totp===undefined){if(db.prepare('UPDATE identity_recovery_codes SET used_at=? WHERE user_id=? AND code_digest=? AND used_at IS NULL').run(now(),a.id,digest(`${a.id}:${recoveryCode}`)).changes!==1)return null;db.prepare("UPDATE accounts SET status='recovery' WHERE id=?").run(a.id);proofKind='recovery';}
    else return null;
    consume(row);invalidate(a.id);revoke(a.id);const resetToken=issue(account(a.id),'password_reset',5,proofKind);event('password_recovery_proven',a.id);return{resetToken};
   });if(!result){failure(initial.a.login,ip,initial.a.id);fail();}return result;
  },
  async completePasswordRecovery({resetToken,newPassword,ip,signal}){
   const initial=cap(resetToken,'password_reset'),reservation=reservePassword(initial.a.login,ip);
   try{const record=await makePasswordRecord(newPassword,{signal});if(signal?.aborted)fail('identity_cancelled',400);return tx(()=>{const {row,a}=cap(resetToken,'password_reset');consume(row);invalidate(a.id);revoke(a.id);db.prepare('UPDATE identity_challenges SET used_at=? WHERE user_id=? AND used_at IS NULL').run(now(),a.id);db.prepare('UPDATE accounts SET password_record=? WHERE id=?').run(record,a.id);event('password_recovered',a.id);securityNotice(a.id);if(row.proof_kind==='recovery'||a.status==='recovery')return{requiresMfaEnrollment:true,enrollmentToken:newEnrollment(a,'recovery')};return{reset:true,requiresLogin:true};});}
   finally{db.prepare('DELETE FROM identity_password_attempts WHERE id=?').run(reservation);}
  },
  readPreferences(context){assertContext(context);const row=db.prepare('SELECT locale,display_name AS displayName,organizing_preference AS organizingPreference,revision FROM identity_account_preferences WHERE user_id=?').get(context.userId);return row??{locale:'zh',displayName:'',organizingPreference:'projects',revision:0};},
  updatePreferences(context,{locale,displayName,organizingPreference,expectedRevision}){assertContext(context);checkRevision(expectedRevision);return tx(()=>{assertContext(context);const current=this.readPreferences(context);locale=locale??current.locale;displayName=checkText(displayName??current.displayName,120);organizingPreference=checkText(organizingPreference??current.organizingPreference,40);if(!['zh','en'].includes(locale))fail('invalid_request',400);const row=db.prepare('SELECT revision FROM identity_account_preferences WHERE user_id=?').get(context.userId);if((row?.revision??0)!==expectedRevision)fail('revision_conflict',409);db.prepare('INSERT INTO identity_account_preferences(user_id,locale,display_name,organizing_preference,revision) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET locale=excluded.locale,display_name=excluded.display_name,organizing_preference=excluded.organizing_preference,revision=excluded.revision').run(context.userId,locale,displayName,organizingPreference,expectedRevision+1);return{locale,displayName,organizingPreference,revision:expectedRevision+1};});},
  readOnboarding(context){assertContext(context);const progress=db.prepare('SELECT version,step,completed,skipped,revision FROM identity_onboarding WHERE user_id=?').get(context.userId)??{version:1,step:0,completed:0,skipped:0,revision:0};return{...progress,workspaceName:db.prepare('SELECT name FROM workspaces WHERE id=?').get(context.workspaceId).name};},
  advanceOnboarding(context,{step:nextStep,action,skip=false,complete=false,workspaceName,expectedRevision}){assertContext(context);checkRevision(expectedRevision);nextStep=nextStep??this.readOnboarding(context).step;if(action==='skip')skip=true;if(action==='complete')complete=true;if(!Number.isInteger(nextStep)||nextStep<0||nextStep>2||typeof skip!=='boolean'||typeof complete!=='boolean'||skip&&complete)fail('invalid_request',400);return tx(()=>{assertContext(context);const row=this.readOnboarding(context);if(row.revision!==expectedRevision)fail('revision_conflict',409);if(nextStep>row.step+1)fail('invalid_request',400);if(workspaceName!==undefined){const name=checkText(workspaceName,120);if(!name)fail('invalid_request',400);db.prepare('UPDATE workspaces SET name=? WHERE id=?').run(name,context.workspaceId);}db.prepare('INSERT INTO identity_onboarding(user_id,step,completed,skipped,revision) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET step=excluded.step,completed=excluded.completed,skipped=excluded.skipped,revision=excluded.revision').run(context.userId,nextStep,complete?1:0,skip?1:0,expectedRevision+1);return this.readOnboarding(context);});},
  listSessions(context){assertContext(context);return{items:db.prepare('SELECT id AS sessionId,created_at AS createdAt,last_seen AS lastSeen,absolute_expires AS expiresAt FROM identity_sessions WHERE user_id=? AND revoked_at IS NULL AND absolute_expires>? ORDER BY created_at DESC').all(context.userId,now()).map(row=>({...row,current:row.sessionId===context.sessionId}))};},
  revokeSession(context,{sessionId}){recent(context);return tx(()=>{recent(context);const row=db.prepare('SELECT id FROM identity_sessions WHERE id=? AND user_id=? AND revoked_at IS NULL').get(sessionId,context.userId);if(!row)fail('not_found',404);db.prepare('UPDATE identity_sessions SET revoked_at=? WHERE id=?').run(now(),sessionId);event('session_revoked',context.userId);return{revoked:true,current:sessionId===context.sessionId};});},
 };
}
