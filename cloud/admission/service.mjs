import {randomBytes,randomUUID} from 'node:crypto';
import {assertPlatformAdmin} from '../identity/access.mjs';
import {admissionTransaction,assertAdmissionDatabase,normalizeSyntheticEmail,mailDigest,consumeMailRequestBudget,enqueueMail,cancelCapabilityMail,mailCapabilityIsLive} from './mail.mjs';

const DAY=86400000;
const error=(code,status=400,retryAfter)=>Object.assign(new Error(code),{code,status,retryAfter});
const token=()=>randomBytes(32).toString('base64url');
const validToken=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{43}$/u.test(value);
const locale=value=>{if(!['zh','en'].includes(value))throw error('access_locale_invalid');return value;};
function text(value,max,{optional=false}={}){if(optional&&value===undefined)return'';if(typeof value!=='string'||value.length>max||(!optional&&!value.trim()))throw error('access_input_invalid');return value.trim();}
function revision(value){if(!Number.isSafeInteger(value)||value<0)throw error('access_revision_invalid');return value;}
function reason(value){return text(value,1000);}
function page(input={}){
 if(!input||typeof input!=='object'||Array.isArray(input))throw error('access_page_invalid');
 const limit=input.limit??20;if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw error('access_page_invalid');
 let cursor=null;if(input.cursor!==undefined&&input.cursor!==null){if(typeof input.cursor!=='string'||input.cursor.length>256)throw error('access_cursor_invalid');try{cursor=JSON.parse(Buffer.from(input.cursor,'base64url').toString('utf8'));}catch{throw error('access_cursor_invalid');}if(!Array.isArray(cursor)||cursor.length!==2||!Number.isSafeInteger(cursor[0])||typeof cursor[1]!=='string'||cursor[1].length!==36)throw error('access_cursor_invalid');}
 return{limit,cursor};
}
function outputPage(rows,limit){const more=rows.length>limit,items=rows.slice(0,limit),last=items.at(-1);return{items,nextCursor:more?Buffer.from(JSON.stringify([last.created_at,last.id])).toString('base64url'):null};}

/** Admission owns application/invitation facts, and composes only public Identity methods. */
export function createAdmission(db,keyring,{identity,now=Date.now,policy={}}={}){
 if(!policy||typeof policy!=='object'||Array.isArray(policy)||Object.keys(policy).some(key=>!['mode','applicationsEnabled','registrationEnabled','policyVersion'].includes(key)))throw error('access_policy_invalid',503);
 if(policy.mode!==undefined&&!['closed','synthetic'].includes(policy.mode))throw error('access_real_intake_disabled',403);
 if((policy.applicationsEnabled===true||policy.registrationEnabled===true)&&(policy.mode!=='synthetic'||policy.policyVersion!=='synthetic-v1'))throw error('access_real_intake_disabled',403);
 const synthetic=policy.mode==='synthetic',open=synthetic&&policy.applicationsEnabled===true;
 const assertSynthetic=()=>{assertAdmissionDatabase(db);if(!synthetic)throw error('access_intake_closed',403);};
 function assertApplicationIntake(){assertSynthetic();if(!open)throw error('access_intake_closed',403);}
 const admin=(ctx,recent=false)=>{assertAdmissionDatabase(db);return assertPlatformAdmin(db,ctx,{recent,now});};
 const registered=email=>{if(typeof identity?.isEmailRegistered!=='function')throw error('access_identity_unavailable',503);return identity.isEmailRegistered(email);};
 const audit=(actor,event,subject,why)=>db.prepare('INSERT INTO access_audit(actor_id,event,subject_id,reason,occurred_at) VALUES(?,?,?,?,?)').run(actor??null,event,subject??null,why,now());
 function expireExisting(email){
  const expired=db.prepare('SELECT token_digest,invitation_id FROM access_invitation_capabilities WHERE email=? AND used_at IS NULL AND revoked_at IS NULL AND expires_at<=?').all(email,now());
  for(const cap of expired){db.prepare('UPDATE access_invitation_capabilities SET revoked_at=? WHERE token_digest=?').run(now(),cap.token_digest);db.prepare("UPDATE access_invitations SET status='revoked',revision=revision+1 WHERE id=? AND status='issued'").run(cap.invitation_id);cancelCapabilityMail(db,cap.token_digest);}
 }
 function issue(email,lang,applicationId,actor,why){
  if(registered(email))throw error('access_account_exists',409);expireExisting(email);
  const existing=db.prepare("SELECT i.id AS invitationId,i.status,i.revision FROM access_invitation_capabilities c JOIN access_invitations i ON i.id=c.invitation_id WHERE c.email=? AND c.used_at IS NULL AND c.revoked_at IS NULL AND c.expires_at>? AND i.status='issued'").get(email,now());
  if(existing)return existing;
  const invitationId=randomUUID(),raw=token(),digest=mailDigest(raw),time=now();
  db.prepare("INSERT INTO access_invitations(id,application_id,email,locale,status,created_at) VALUES(?,?,?,?,'issued',?)").run(invitationId,applicationId,email,lang,time);
  db.prepare('INSERT INTO access_invitation_capabilities(token_digest,invitation_id,email,expires_at) VALUES(?,?,?,?)').run(digest,invitationId,email,time+7*DAY);
  enqueueMail(db,keyring,{to:email,locale:lang,template:'invitation',payload:{invitationToken:raw,expiresAt:time+7*DAY,path:'/register'},capabilityKind:'invitation',capabilityDigest:digest,now:time});
  audit(actor,'invitation_issued',invitationId,why);return{invitationId,status:'issued',revision:0};
 }
 return Object.freeze({
  assertApplicationIntake,
  getPolicy(){return{applicationsEnabled:open,syntheticOnly:true,policyVersion:open?'synthetic-v1':null};},
  submitApplication({email,name,purpose,locale:lang='zh',policyVersion,ip}={}){
   assertApplicationIntake();email=normalizeSyntheticEmail(email);name=text(name,120,{optional:true});purpose=text(purpose,1000,{optional:true});lang=locale(lang);if(policyVersion!=='synthetic-v1')throw error('access_policy_version_invalid');
   return admissionTransaction(db,()=>{
    assertApplicationIntake();consumeMailRequestBudget(db,{purpose:'application_email',email,ip,now:now()});
    if(registered(email))return{accepted:true};
    let application=db.prepare('SELECT id,state FROM access_applications WHERE email=?').get(email);
    if(application&&application.state!=='unverified')return{accepted:true};
    if(!application){application={id:randomUUID()};db.prepare("INSERT INTO access_applications(id,email,name,purpose,locale,policy_version,state,created_at) VALUES(?,?,?,?,?,?,'unverified',?)").run(application.id,email,name,purpose,lang,policyVersion,now());}
    const old=db.prepare("SELECT token_digest FROM identity_capabilities WHERE purpose='application_email' AND email=? AND used_at IS NULL AND revoked_at IS NULL").all(email);
    for(const cap of old){db.prepare('UPDATE identity_capabilities SET revoked_at=? WHERE token_digest=?').run(now(),cap.token_digest);cancelCapabilityMail(db,cap.token_digest);}
    const raw=token(),digest=mailDigest(raw),expiresAt=now()+600000;
    db.prepare("INSERT INTO identity_capabilities(token_digest,purpose,email,expires_at) VALUES(?,'application_email',?,?)").run(digest,email,expiresAt);
    enqueueMail(db,keyring,{to:email,locale:lang,template:'application_verify',payload:{emailToken:raw,expiresAt,path:'/apply'},capabilityKind:'application_email',capabilityDigest:digest,now:now()});
    audit(null,'application_submitted',application.id,'synthetic application');return{accepted:true};
   });
  },
  verifyApplicationEmail({emailToken,ip}={}){
   assertApplicationIntake();if(!validToken(emailToken))throw error('capability_invalid',401);
   return admissionTransaction(db,()=>{
    assertApplicationIntake();const cap=db.prepare("SELECT * FROM identity_capabilities WHERE token_digest=? AND purpose='application_email' AND used_at IS NULL AND revoked_at IS NULL AND expires_at>? AND attempts<5").get(mailDigest(emailToken),now());
    if(!cap)throw error('capability_invalid',401);consumeMailRequestBudget(db,{purpose:'application_verify',email:cap.email,ip,now:now()});
    const updated=db.prepare("UPDATE access_applications SET state='pending',verified_at=?,revision=revision+1 WHERE email=? AND state='unverified'").run(now(),cap.email);
    if(updated.changes!==1)throw error('capability_invalid',401);db.prepare('UPDATE identity_capabilities SET used_at=?,attempts=attempts+1 WHERE token_digest=?').run(now(),cap.token_digest);
    audit(null,'application_email_verified',null,'synthetic mailbox proof');return{verified:true};
   });
  },
  listApplications(ctx,input={}){
   admin(ctx);const{limit,cursor}=page(input);const state=input.status??'pending';if(!['unverified','pending','approved','rejected','all'].includes(state))throw error('access_status_invalid');
   const clauses=[],args=[];if(state!=='all'){clauses.push('state=?');args.push(state);}if(cursor){clauses.push('(created_at>? OR (created_at=? AND id>?))');args.push(cursor[0],cursor[0],cursor[1]);}
   return outputPage(db.prepare('SELECT id,email,name,purpose,locale,state,revision,created_at,verified_at FROM access_applications'+(clauses.length?' WHERE '+clauses.join(' AND '):'')+' ORDER BY created_at,id LIMIT ?').all(...args,limit+1),limit);
  },
  decideApplication(ctx,{applicationId,expectedRevision,decision,reason:why}={}){
   assertSynthetic();admin(ctx,true);revision(expectedRevision);why=reason(why);if(!['approve','reject'].includes(decision))throw error('access_decision_invalid');
   return admissionTransaction(db,()=>{
    admin(ctx,true);const row=db.prepare("SELECT * FROM access_applications WHERE id=? AND state='pending' AND revision=?").get(applicationId,expectedRevision);if(!row)throw error('access_revision_conflict',409);
    const invitation=decision==='approve'?issue(row.email,row.locale,row.id,ctx.userId,why):null;
    const state=decision==='approve'?'approved':'rejected';const result=db.prepare("UPDATE access_applications SET state=?,revision=revision+1 WHERE id=? AND state='pending' AND revision=?").run(state,row.id,expectedRevision);if(result.changes!==1)throw error('access_revision_conflict',409);
    audit(ctx.userId,'application_'+state,row.id,why);return{applicationId:row.id,status:state,revision:expectedRevision+1,...(invitation?{invitationId:invitation.invitationId}:{})};
   });
  },
  createInvitation(ctx,{email,locale:lang='zh',reason:why}={}){
   assertSynthetic();admin(ctx,true);email=normalizeSyntheticEmail(email);lang=locale(lang);why=reason(why);
   return admissionTransaction(db,()=>{admin(ctx,true);return issue(email,lang,null,ctx.userId,why);});
  },
  listInvitations(ctx,input={}){
   admin(ctx);const{limit,cursor}=page(input),args=[],where=cursor?' WHERE (i.created_at>? OR (i.created_at=? AND i.id>?))':'';if(cursor)args.push(cursor[0],cursor[0],cursor[1]);
   const rows=db.prepare("SELECT i.id,i.email,i.locale,i.status,i.revision,i.created_at,(SELECT MAX(expires_at) FROM access_invitation_capabilities WHERE invitation_id=i.id) AS expires_at,(SELECT state FROM identity_mail_outbox WHERE capability_digest IN(SELECT token_digest FROM access_invitation_capabilities WHERE invitation_id=i.id) ORDER BY created_at DESC LIMIT 1) AS delivery_state FROM access_invitations i"+where+' ORDER BY i.created_at,i.id LIMIT ?').all(...args,limit+1);
   return outputPage(rows,limit);
  },
  changeInvitation(ctx,{invitationId,expectedRevision,action,reason:why}={}){
   assertSynthetic();admin(ctx,true);revision(expectedRevision);why=reason(why);if(!['revoke','reissue'].includes(action))throw error('access_action_invalid');
   return admissionTransaction(db,()=>{
    admin(ctx,true);const row=db.prepare("SELECT * FROM access_invitations WHERE id=? AND revision=? AND status!='accepted'").get(invitationId,expectedRevision);if(!row)throw error('access_revision_conflict',409);
    const caps=db.prepare('SELECT token_digest FROM access_invitation_capabilities WHERE invitation_id=? AND used_at IS NULL AND revoked_at IS NULL').all(row.id);
    for(const cap of caps){db.prepare('UPDATE access_invitation_capabilities SET revoked_at=? WHERE token_digest=?').run(now(),cap.token_digest);cancelCapabilityMail(db,cap.token_digest);}
    db.prepare("UPDATE access_invitations SET status='revoked',revision=revision+1 WHERE id=? AND revision=?").run(row.id,expectedRevision);audit(ctx.userId,'invitation_revoked',row.id,why);
    if(action==='reissue')return issue(row.email,row.locale,row.application_id,ctx.userId,why);
    return{invitationId:row.id,status:'revoked',revision:expectedRevision+1};
   });
  },
  inspectInvitation({invitationToken}={}){
   assertSynthetic();if(!validToken(invitationToken))throw error('capability_invalid',401);
   const row=db.prepare("SELECT c.email,c.expires_at AS expiresAt,i.locale FROM access_invitation_capabilities c JOIN access_invitations i ON i.id=c.invitation_id WHERE c.token_digest=? AND c.email=i.email AND c.used_at IS NULL AND c.revoked_at IS NULL AND c.expires_at>? AND i.status='issued'").get(mailDigest(invitationToken),now());if(!row)throw error('capability_invalid',401);return row;
  },
  retryMail(ctx,{messageId}={}){
   assertSynthetic();admin(ctx,true);return admissionTransaction(db,()=>{admin(ctx,true);const row=db.prepare("SELECT * FROM identity_mail_outbox WHERE id=? AND state='failed'").get(messageId);if(!row||row.delivery_target==='provider'||!row.payload_cipher||!mailCapabilityIsLive(db,row,now()))throw error('access_mail_retry_unavailable',409);db.prepare("UPDATE identity_mail_outbox SET state='retry',attempts=0,next_attempt_at=?,last_code=NULL WHERE id=?").run(now(),row.id);audit(ctx.userId,'mail_retry',row.id,'explicit failed-message retry');return{queued:true};});
  }
 });
}
