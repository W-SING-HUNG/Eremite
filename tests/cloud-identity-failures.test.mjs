import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TOTP,Secret } from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import { createIdentity,createOwnerMaintenance } from '../cloud/identity/identity.mjs';
import { passwordResourceSnapshot } from '../cloud/identity/password.mjs';

// Inject dispatch and callback failures to check resource accounting
// and cleanup without exhausting system memory.
const root=mkdtempSync(path.join(tmpdir(),'eremite-cloud-kdf-failure-'));
const db=new DatabaseSync(path.join(root,'synthetic.sqlite'));
db.exec('PRAGMA foreign_keys=ON');assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
db.exec(readFileSync(new URL('../cloud/migrations/0002_identity.sql',import.meta.url),'utf8'));
const keys={activeKeyId:'v1',keys:new Map([['v1',Buffer.alloc(32,17)]])};
const identity=createIdentity(db,keys),owner=createOwnerMaintenance(db,keys);
const password='synthetic failure scenario password';
const native=crypto.scrypt;
let assertions=0;
const equal=(a,b,label)=>{assert.equal(a,b,label);assertions++;};
const failure=()=>Object.assign(new Error('controlled native failure'),{code:'ERR_CRYPTO_INVALID_SCRYPT_PARAMS'});
const rejected=async(promise,code)=>{await assert.rejects(promise,error=>error.code===code);assertions++;};
try{
 const setup=await owner.provisionOwner({login:'owner',password});
 owner.activateOwner({activationToken:setup.activationToken,totp:new TOTP({secret:Secret.fromBase32(setup.secret),digits:6,period:30}).generate({timestamp:Date.now()-30000}),recoveryAcknowledged:true});
 const record=db.prepare('SELECT password_record FROM accounts WHERE id=?').get(setup.userId).password_record;
 let calls=0;
 crypto.scrypt=()=>{calls++;throw failure();};syncBuiltinESMExports();
 await rejected(identity.beginLogin({login:'owner',password,ip:'192.0.2.10'}),'identity_unavailable');
 equal(calls,1,'synchronous failure is never retried with weaker parameters');
 equal(passwordResourceSnapshot().running,0,'synchronous failure releases actual slot');
 equal(passwordResourceSnapshot().queued,0,'synchronous failure leaves no queued work');
 equal(db.prepare('SELECT COUNT(*) AS n FROM identity_password_attempts').get().n,0,'synchronous failure releases persistent reservation');
 const callbacks=[];
 crypto.scrypt=(...args)=>{calls++;callbacks.push(args.at(-1));};syncBuiltinESMExports();
 const submittedAbort=new AbortController();
 const first=identity.beginLogin({login:'owner',password,ip:'192.0.2.11',signal:submittedAbort.signal});
 const second=identity.beginLogin({login:'owner',password,ip:'192.0.2.12'});
 const firstCheck=rejected(first,'identity_unavailable'),secondCheck=rejected(second,'identity_unavailable');
 equal(callbacks.length,2,'only two jobs dispatch to native callback path');
 submittedAbort.abort();
 equal(passwordResourceSnapshot().running,2,'disconnect retains submitted slots until actual callback');
 equal(passwordResourceSnapshot().reservedBytes,512*1024*1024,'two submitted slots retain full reservation');
 const queuedAbort=new AbortController();
 const queued=identity.beginLogin({login:'owner',password,ip:'192.0.2.13',signal:queuedAbort.signal});
 const queuedCheck=rejected(queued,'identity_cancelled');queuedAbort.abort();await queuedCheck;
 equal(callbacks.length,2,'cancelled queued job never dispatches');
 equal(passwordResourceSnapshot().queued,0,'cancelled queued job removed immediately');
 equal(passwordResourceSnapshot().running,2,'queued cancellation cannot free submitted slots');
 callbacks[0](failure());callbacks[1](failure());await Promise.all([firstCheck,secondCheck]);
 equal(calls,3,'callback errors cause no fallback dispatch');
 equal(passwordResourceSnapshot().running,0,'real callback settlement releases both slots');
 equal(passwordResourceSnapshot().queued,0,'callback settlement leaves no queue');
 equal(db.prepare('SELECT COUNT(*) AS n FROM identity_password_attempts').get().n,0,'all failed/cancelled persistent reservations released');
 equal(db.prepare('SELECT COUNT(*) AS n FROM identity_sessions').get().n,0,'no session can result from resource failure');
 equal(db.prepare('SELECT password_record FROM accounts WHERE id=?').get(setup.userId).password_record,record,'stored scrypt parameters remain unchanged');
 crypto.scrypt=native;syncBuiltinESMExports();
 const challenge=await identity.beginLogin({login:'owner',password,ip:'192.0.2.14'});
 equal(typeof challenge.challengeToken,'string','real native work still succeeds after fault settlement');
 equal(passwordResourceSnapshot().running,0,'real native callback settled');
 console.log(JSON.stringify({test:'cloud-identity-injected-resource-failures',assertions,node:process.versions.node,openssl:process.versions.openssl,sqlite:process.versions.sqlite,actualOOM:'NOT VERIFIED',metrics:passwordResourceSnapshot()}));
}finally{
 crypto.scrypt=native;syncBuiltinESMExports();db.close();
 const absolute=path.resolve(root);if(path.dirname(absolute)!==path.resolve(tmpdir())||!path.basename(absolute).startsWith('eremite-cloud-kdf-failure-'))throw Error('unsafe_test_cleanup');
 rmSync(absolute,{recursive:true,force:true});
}
