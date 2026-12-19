import {assertRestoredAccessReady} from '../identity/restoration.mjs';
import {createCipheriv,createDecipheriv,randomBytes,randomUUID,createHash} from 'node:crypto';
import { renderTransactionalMail } from './mail-templates.mjs';
import { normalizeMailbox, normalizeSyntheticEmail } from './mail-address.mjs';
import { isResendMailTransport } from './mail-resend.mjs';

export { normalizeMailbox, normalizeSyntheticEmail } from './mail-address.mjs';

const syntheticTransports=new WeakSet();
const error=(code,status=503,retryAfter)=>Object.assign(new Error(code),{code,status,retryAfter});
export const mailDigest=value=>createHash('sha256').update(value).digest('hex');
export function assertAdmissionDatabase(db){
 if(db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)throw error('identity_foreign_keys_required');
 try{assertRestoredAccessReady(db);}catch{throw error('identity_restoration_quarantined');}
}
export function admissionTransaction(db,work){
 assertAdmissionDatabase(db);if(db.isTransaction)throw error('access_nested_transaction');
 db.exec('BEGIN IMMEDIATE');try{const result=work();if(result&&typeof result.then==='function')throw error('access_async_transaction');db.exec('COMMIT');return result;}catch(cause){if(db.isTransaction)db.exec('ROLLBACK');throw cause;}
}
function encryption(keyring){
 const current=keyring?.currentKeyVersion??keyring?.activeKeyId;
 const keys=new Map([...(keyring?.keys instanceof Map?keyring.keys:Object.entries(keyring?.keys??{}))].map(([name,key])=>[name,Buffer.from(key)]));
 if(!/^[A-Za-z0-9_-]{1,40}$/u.test(current??'')||!keys.has(current)||[...keys.values()].some(key=>key.length!==32))throw error('access_mail_key_invalid');
 return{current,keys};
}
function seal(keyring,id,payload){
 const{current,keys}=encryption(keyring),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',keys.get(current),nonce);
 cipher.setAAD(Buffer.from('eremite-cloud-mail-v1:'+id));const data=Buffer.concat([cipher.update(JSON.stringify(payload),'utf8'),cipher.final()]);
 return JSON.stringify({version:1,key:current,nonce:nonce.toString('base64url'),tag:cipher.getAuthTag().toString('base64url'),data:data.toString('base64url')});
}
function unseal(keyring,id,record){
 try{const{keys}=encryption(keyring),value=JSON.parse(record);if(value.version!==1||!keys.has(value.key))throw error('invalid');
 const nonce=Buffer.from(value.nonce,'base64url'),tag=Buffer.from(value.tag,'base64url'),data=Buffer.from(value.data,'base64url');if(nonce.length!==12||tag.length!==16||data.length>8192)throw error('invalid');
 const cipher=createDecipheriv('aes-256-gcm',keys.get(value.key),nonce);cipher.setAAD(Buffer.from('eremite-cloud-mail-v1:'+id));cipher.setAuthTag(tag);
 return JSON.parse(Buffer.concat([cipher.update(data),cipher.final()]).toString('utf8'));}catch{throw error('access_mail_payload_unavailable');}
}
export function consumeMailRequestBudget(db,{purpose,email,ip,now,siteLimit}){
 if(typeof ip!=='string'||ip.length<1||ip.length>128)throw error('identity_source_invalid',400);
 const emailDigest=mailDigest(email),ipDigest=mailDigest(ip),hour=now-3600000;
 db.prepare('DELETE FROM admission_mail_attempts WHERE occurred_at<=?').run(hour);
 const last=db.prepare("SELECT MAX(occurred_at) AS time,COUNT(*) AS count FROM admission_mail_attempts WHERE kind='request' AND purpose=? AND email_digest=? AND occurred_at>?").get(purpose,emailDigest,hour);
 const ipCount=db.prepare("SELECT COUNT(*) AS count FROM admission_mail_attempts WHERE kind='request' AND ip_digest=? AND occurred_at>?").get(ipDigest,hour).count;
 if((last.time!==null&&last.time>now-60000)||last.count>=5||ipCount>=30)throw error('access_mail_limited',429,60);
 if(siteLimit!==undefined){
  const site=db.prepare("SELECT MIN(occurred_at) AS first,COUNT(*) AS count FROM admission_mail_attempts WHERE kind='request' AND purpose=? AND occurred_at>?").get(purpose,hour);
  if(site.count>=siteLimit)throw error('access_mail_limited',429,Math.max(1,Math.ceil((site.first+3600000-now)/1000)));
 }
 db.prepare("INSERT INTO admission_mail_attempts(kind,purpose,email_digest,ip_digest,occurred_at) VALUES('request',?,?,?,?)").run(purpose,emailDigest,ipDigest,now);
}
export function enqueueMail(db,keyring,{to,locale,template,payload,capabilityKind,capabilityDigest,now,deliveryTarget='synthetic'}){
 if(!db.isTransaction)throw error('access_mail_transaction_required');
 if(!['synthetic','provider'].includes(deliveryTarget))throw error('access_transport_invalid');
 const provider=deliveryTarget==='provider';
 to=normalizeMailbox(to,{mode:provider?'production':'synthetic'});
 const id=randomUUID();
 const columns='id,to_email,locale,template,capability_kind,capability_digest,payload_cipher,state,next_attempt_at,created_at';
 db.prepare(`INSERT INTO identity_mail_outbox(${columns}${provider?',delivery_target':''}) VALUES(?,?,?,?,?,?,?,'pending',?,?${provider?",'provider'":''})`)
   .run(id,to,locale,template,capabilityKind,capabilityDigest,seal(keyring,id,payload),now,now);
 return id;
}

const accountNoticeTemplates=new Set(['security_notice','login_security','email_change_notice','data_export','account_closure']);
export function enqueueAccountNotice(db,keyring,{userId,email,locale,template,payload={},now,deliveryTarget='synthetic'}){
 if(!db.isTransaction)throw error('access_mail_transaction_required');
 if(!accountNoticeTemplates.has(template))throw error('access_mail_notice_invalid');
 const to=normalizeMailbox(email,{mode:deliveryTarget==='provider'?'production':'synthetic'});
 const digest=mailDigest(randomBytes(32));
 db.prepare('INSERT INTO identity_capabilities(token_digest,purpose,subject_id,email,expires_at) VALUES(?,?,?,?,?)')
   .run(digest,template,userId,to,now+86_400_000);
 return enqueueMail(db,keyring,{to,locale,template,payload,capabilityKind:template,capabilityDigest:digest,now,deliveryTarget});
}
// Dispatch, manual retries and queue cleanup must agree on the lifetime of a proof.
const liveCapabilitySql = `c.used_at IS NULL AND c.revoked_at IS NULL AND c.expires_at>?
 AND (c.purpose NOT IN('registration_email','email_change','login_code','security_code') OR c.attempts<5)`;
export function mailCapabilityIsLive(db,row,now){
 if(row.capability_kind==='invitation')return Boolean(db.prepare("SELECT 1 FROM access_invitation_capabilities c JOIN access_invitations i ON i.id=c.invitation_id WHERE c.token_digest=? AND c.email=? AND i.email=c.email AND i.status='issued' AND c.used_at IS NULL AND c.revoked_at IS NULL AND c.expires_at>?").get(row.capability_digest,row.to_email,now));
 return Boolean(db.prepare(`SELECT 1 FROM identity_capabilities c WHERE c.token_digest=? AND c.purpose=? AND c.email=? AND ${liveCapabilitySql}`).get(row.capability_digest,row.capability_kind,row.to_email,now));
}
export function cancelCapabilityMail(db,digest){
 db.prepare("UPDATE identity_mail_outbox SET state='cancelled',payload_cipher=NULL,lease_owner=NULL,lease_expires_at=NULL,last_code='capability_revoked' WHERE capability_digest=? AND state IN('pending','retry','sending','failed')").run(digest);
}
/** Only synthetic reserved-domain messages can reach this process-local mailbox. Never mount it on HTTP. */
export function createSyntheticMailTransport({failures=0}={}){
 if(!Number.isSafeInteger(failures)||failures<0)throw error('access_transport_invalid');
 const messages=[];let left=failures;
 const transport=Object.freeze({messages,async send(message, fixture){normalizeSyntheticEmail(message.to);if(left-->0)return{status:'retryable',code:'synthetic_failure'};messages.push(structuredClone({...message,...fixture}));return{status:'accepted',receipt:'synthetic:'+message.messageId};}});
 syntheticTransports.add(transport);return transport;
}
const maxProviderRetryAge=23*60*60_000; // Stay inside the provider's 24 h idempotency window.
const retryDelays=[60000,300000,1800000,7200000];
function isSuppressed(db,email){
 return Boolean(db.prepare('SELECT 1 FROM identity_mail_suppressions WHERE recipient_digest=?').get(mailDigest(email)));
}

/** Explicit bounded dispatch. Synthetic and external delivery never share a recipient queue. */
export async function drainMail(db,keyring,transport,{now=Date.now,limit=10,origin='https://eremite.test',allowProvider=false,assertWritable=()=>{}}={}){
 const provider=isResendMailTransport(transport);
 if(!(provider&&allowProvider===true)&&!syntheticTransports.has(transport))throw error('access_real_delivery_disabled',403);
 if(!Number.isInteger(limit)||limit<1||limit>10)throw error('access_mail_limit_invalid',400);
 const scoped=Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='identity_mail_suppressions'").get());
 if(provider&&!scoped)throw error('cloud_mail_schema_required');
 const target=provider?'provider':'synthetic';
 assertWritable();
 const owner=randomUUID(),lease=60000;
 const acquired=admissionTransaction(db,()=>db.prepare('UPDATE identity_mail_sender SET lease_owner=?,lease_expires_at=? WHERE id=1 AND (lease_owner IS NULL OR lease_expires_at<=?)').run(owner,now()+lease,now()).changes);
 if(acquired!==1)return{sent:0,failed:0,busy:true};
 let sent=0,failed=0;
 try{
  for(let index=0;index<limit;index++){
   assertWritable();
   const row=admissionTransaction(db,()=>{
    const time=now();
    const leaseValid=db.prepare('UPDATE identity_mail_sender SET lease_expires_at=? WHERE id=1 AND lease_owner=? AND lease_expires_at>?').run(time+lease,owner,time).changes;
    if(leaseValid!==1)return null;
    // Failed messages are not otherwise due: retire their encrypted capability payloads too.
    const expired = db.prepare(`SELECT capability_digest FROM identity_mail_outbox o
        WHERE payload_cipher IS NOT NULL AND state IN('pending','retry','sending','failed') AND (
          (capability_kind='invitation' AND NOT EXISTS(
            SELECT 1 FROM access_invitation_capabilities c JOIN access_invitations i ON i.id=c.invitation_id
            WHERE c.token_digest=o.capability_digest AND c.email=o.to_email AND i.email=c.email AND i.status='issued'
              AND c.used_at IS NULL AND c.revoked_at IS NULL AND c.expires_at>?
          )) OR (capability_kind!='invitation' AND NOT EXISTS(
            SELECT 1 FROM identity_capabilities c
            WHERE c.token_digest=o.capability_digest AND c.purpose=o.capability_kind AND c.email=o.to_email
              AND ${liveCapabilitySql}
          ))) LIMIT 100`).all(time,time);
    for(const item of expired)cancelCapabilityMail(db,item.capability_digest);
    db.prepare("UPDATE identity_mail_outbox SET state='retry',lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=? WHERE state='sending' AND lease_expires_at<=?").run(time,time);
    const due="SELECT * FROM identity_mail_outbox WHERE state IN('pending','retry') AND next_attempt_at<=?";
    const order=' ORDER BY created_at,id LIMIT 1';
    const item=scoped?db.prepare(due+' AND delivery_target=?'+order).get(time,target):db.prepare(due+order).get(time);
    if(!item)return null;
    if(!mailCapabilityIsLive(db,item,time)){cancelCapabilityMail(db,item.capability_digest);return{cancelled:true};}
    if(provider&&(isSuppressed(db,item.to_email)||(item.first_attempt_at!==null&&time-item.first_attempt_at>=maxProviderRetryAge))){
     db.prepare("UPDATE identity_mail_outbox SET state='cancelled',payload_cipher=NULL,lease_owner=NULL,lease_expires_at=NULL,last_code=? WHERE id=?")
       .run(isSuppressed(db,item.to_email)?'recipient_suppressed':'retry_window_expired',item.id);
     return{cancelled:true};
    }
    const count=db.prepare("SELECT COUNT(*) AS count FROM admission_mail_attempts WHERE kind='delivery' AND occurred_at>?").get(time-3600000).count;
    if(count>=100)throw error('access_mail_limited',429,3600);
    db.prepare("INSERT INTO admission_mail_attempts(kind,purpose,email_digest,ip_digest,occurred_at,message_id) VALUES('delivery',?,?,?, ?,?)").run(item.template,mailDigest(item.to_email),mailDigest(target+'-drain'),time,item.id);
    const markSending="UPDATE identity_mail_outbox SET state='sending',attempts=attempts+1,lease_owner=?,lease_expires_at=?";
    if(provider)db.prepare(markSending+',first_attempt_at=COALESCE(first_attempt_at,?) WHERE id=?').run(owner,time+lease,time,item.id);
    else db.prepare(markSending+' WHERE id=?').run(owner,time+lease,item.id);
    return{...item,attempts:item.attempts+1};
   });
   if(!row)break;if(row.cancelled)continue;
   let result;
   try {
    const fixture = {locale:row.locale,template:row.template,payload:unseal(keyring,row.id,row.payload_cipher)};
    const rendered = renderTransactionalMail(fixture,{origin});
    const message={messageId:row.id,to:row.to_email,...rendered};
    result = provider?await transport.send(message):await transport.send(message,fixture);
   } catch {result={status:provider?'permanentFailure':'retryable'};}
   admissionTransaction(db,()=>{
    const current=db.prepare("SELECT * FROM identity_mail_outbox WHERE id=? AND state='sending' AND lease_owner=?").get(row.id,owner);if(!current)return;
    if(!mailCapabilityIsLive(db,current,now())){cancelCapabilityMail(db,current.capability_digest);return;}
    if(result?.status==='accepted'){
     const sentSql="UPDATE identity_mail_outbox SET state='sent',sent_at=?,payload_cipher=NULL,lease_owner=NULL,lease_expires_at=NULL,last_code='accepted'";
     if(provider)db.prepare(sentSql+',provider_message_id=? WHERE id=?').run(now(),result.receipt,row.id);
     else db.prepare(sentSql+' WHERE id=?').run(now(),row.id);
     sent++;
    }else{
     const retry=row.attempts<5&&result?.status!=='permanentFailure';
     const delay=Math.max(retryDelays[row.attempts-1]??7200000,result?.retryAfterMs??0);
     db.prepare('UPDATE identity_mail_outbox SET state=?,next_attempt_at=?,lease_owner=NULL,lease_expires_at=NULL,last_code=?,payload_cipher=CASE WHEN ? THEN NULL ELSE payload_cipher END WHERE id=?')
       .run(retry?'retry':'failed',now()+delay,'delivery_failed',provider&&!retry?1:0,row.id);
     failed++;
    }
   });
  }
  return{sent,failed,busy:false};
 }finally{admissionTransaction(db,()=>db.prepare('UPDATE identity_mail_sender SET lease_owner=NULL,lease_expires_at=0 WHERE id=1 AND lease_owner=?').run(owner));}
}
