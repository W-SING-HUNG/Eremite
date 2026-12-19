import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {TOTP,Secret} from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import {createIdentity,createOwnerMaintenance,assertCloudContext} from '../cloud/identity/identity.mjs';
import {createPlatformMaintenance,createAccountAdministration} from '../cloud/identity/access.mjs';
import {createAdmission} from '../cloud/admission/service.mjs';
import {createSyntheticMailTransport,drainMail} from '../cloud/admission/mail.mjs';
import {createCoreServices} from '../cloud/modules/core.mjs';

const root=mkdtempSync(path.join(tmpdir(),'eremite-p2-registration-isolation-'));
const db=new DatabaseSync(path.join(root,'synthetic.sqlite'));
let clock=Date.now(),checks=0;
const now=()=>clock,ip='192.0.2.41';
const keys={activeKeyId:'v1',keys:new Map([['v1',Buffer.alloc(32,43)]])};
const password='Synthetic personal workspace password 2026';
const otp=secret=>new TOTP({algorithm:'SHA1',digits:6,period:30,secret:Secret.fromBase32(secret)}).generate({timestamp:clock});
const eq=(a,b)=>{assert.deepEqual(a,b);checks++;};
const denied=(fn,code)=>{assert.throws(fn,e=>e.code===code);checks++;};
try{
 db.exec('PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF;');
 for(const name of readdirSync(new URL('../cloud/migrations/',import.meta.url)).sort()){
  db.exec('BEGIN IMMEDIATE');try{db.exec(readFileSync(new URL('../cloud/migrations/'+name,import.meta.url),'utf8'));db.exec('COMMIT');}catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}
 }
 const identity=createIdentity(db,keys,{now}),owner=createOwnerMaintenance(db,keys,{now});
 const setup=await owner.provisionOwner({login:'operator',password});
 owner.activateOwner({activationToken:setup.activationToken,totp:otp(setup.secret),recoveryAcknowledged:true});clock+=30000;
 const login=async(name,secret)=>{const challenge=await identity.beginLogin({login:name,password,ip});const session=identity.completeChallenge({...challenge,totp:otp(secret),ip});return{session,ctx:identity.resolveSession(session.sessionToken)};};
 const operator=await login('operator',setup.secret);
 createPlatformMaintenance(db,{now}).grantAdmin({userId:setup.userId,reason:'Synthetic operator bootstrap'});
 const admission=createAdmission(db,keys,{identity,now,policy:{mode:'synthetic',applicationsEnabled:true,policyVersion:'synthetic-v1'}});
 const transport=createSyntheticMailTransport();
 async function register(email){
  // These are genuine product application/approval/invitation/registration calls.
  // No account, membership, token or business session fixture insertion is used.
  admission.submitApplication({email,locale:'en',policyVersion:'synthetic-v1',ip});
  await drainMail(db,keys,transport,{now});
  const proof=transport.messages.findLast(m=>m.to===email&&m.template==='application_verify').payload.emailToken;
  admission.verifyApplicationEmail({emailToken:proof,ip});
  const application=admission.listApplications(operator.ctx).items.find(a=>a.email===email);
  admission.decideApplication(operator.ctx,{applicationId:application.id,expectedRevision:application.revision,decision:'approve',reason:'Synthetic invitation approval'});
  await drainMail(db,keys,transport,{now});
  const invitationToken=transport.messages.findLast(m=>m.to===email&&m.template==='invitation').payload.invitationToken;
  const created=await identity.registerInvitedAccount({invitationToken,password,ip,locale:'en'});
  const material=identity.beginMfaEnrollment({enrollmentToken:created.enrollmentToken});
  identity.completeMfaEnrollment({enrollmentToken:created.enrollmentToken,totp:otp(material.secret),recoveryAcknowledged:true});
  clock+=30000;const signed=await login(email,material.secret);
  return{...created,...signed,secret:material.secret};
 }
 const a=await register('a@registration.test'),b=await register('b@registration.test');
 assert.notEqual(a.ctx.workspaceId,b.ctx.workspaceId);checks++;
 const ca=createCoreServices(db,a.ctx),cb=createCoreServices(db,b.ctx),co=createCoreServices(db,operator.ctx);
 const pa=ca.transaction(unit=>ca.projects.create(unit,{name:'Shared name'}));
 const pb=cb.transaction(unit=>cb.projects.create(unit,{name:'Shared name'}));
 eq(ca.projects.list().total,1);eq(cb.projects.list().total,1);eq(co.projects.list().total,0);
 eq(ca.projects.get({id:pb.id}),null);eq(cb.projects.get({id:pa.id}),null);
 const ia=ca.transaction(unit=>ca.inbox.create(unit,{title:'Unique private A',url:'https://example.test/a',projectId:pa.id}));
 const ib=cb.transaction(unit=>cb.inbox.create(unit,{title:'Unique private B',url:'https://example.test/b',projectId:pb.id}));
 eq(cb.inbox.get({id:ia.id}),null);eq(ca.inbox.get({id:ib.id}),null);
 denied(()=>cb.transaction(unit=>cb.inbox.update(unit,{id:ia.id,title:'stolen',expectedRevision:1})),'not_found');
 denied(()=>cb.transaction(unit=>cb.inbox.create(unit,{title:'foreign',url:'https://example.test/bad',projectId:pa.id})),'not_found');
 eq(cb.inbox.list().total,1);eq(ca.inbox.get({id:ia.id}).title,'Unique private A');
 eq(ca.search.search({query:'private'}).total,1);eq(cb.search.search({query:'private'}).total,1);eq(co.search.search({query:'private'}).total,0);
 eq(cb.search.search({query:'Unique private A'}).total,0);
 denied(()=>cb.search.search({query:'private',projectId:pa.id}),'not_found');
 const extra=ca.transaction(unit=>ca.inbox.create(unit,{title:'private extra A',url:'https://example.test/extra'}));
 const pageA=ca.search.search({query:'private',limit:1});assert.ok(pageA.nextCursor);checks++;
 denied(()=>cb.search.search({query:'private',limit:1,cursor:pageA.nextCursor}),'invalid_pagination');
 const action=ca.transaction(unit=>ca.actions.create(unit,{title:'Private action A',priority:'normal',contentItemIds:[ia.id]}));
 denied(()=>cb.actions.get({id:action.id}),'not_found');
 denied(()=>cb.transaction(unit=>cb.actions.create(unit,{title:'foreign source',priority:'normal',contentItemIds:[ia.id]})),'not_found');
 eq(cb.actions.list().total,0);
 // Foreign objects are rejected before business side effects; the caller's
 // unrelated writes in the same failed unit also roll back.
 const count=cb.projects.list().total;
 denied(()=>cb.transaction(unit=>{cb.projects.create(unit,{name:'must roll back'});cb.inbox.update(unit,{id:ia.id,title:'forged',expectedRevision:1});}),'not_found');
 eq(cb.projects.list().total,count);
 const administration=createAccountAdministration(db,identity,{now});
 denied(()=>administration.listAccounts(a.ctx),'platform_admin_required');
 administration.changeAccountAccess(operator.ctx,{userId:a.userId,expectedRevision:0,action:'suspend',reason:'Synthetic suspension'});
 denied(()=>assertCloudContext(a.ctx,db),'identity_required');denied(()=>ca.inbox.get({id:extra.id}),'identity_required');
 eq(cb.inbox.get({id:ib.id}).title,'Unique private B');eq(co.inbox.list().total,0);
 eq(db.prepare('PRAGMA foreign_key_check').all(),[]);
 eq(db.prepare('SELECT COUNT(*) n FROM identity_private_spaces').get().n,3);
 console.log(JSON.stringify({test:'cloud-p2-isolation',checks,node:process.version,scope:'two product-registered users, real SQLite, real scrypt/TOTP/session/context and owner services'}));
}finally{db.close();if(path.dirname(path.resolve(root))!==path.resolve(tmpdir()))throw Error('unsafe cleanup');rmSync(root,{recursive:true,force:true});}
