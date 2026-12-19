import {assertCurrentRestoreData,verifyCloudRestorationProof} from '../cloud/ops/restore.mjs';
// Human-invoked stopped-Host cutover. There is no HTTP unlock or old receipt input.
import {existsSync,lstatSync,realpathSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {openStoppedPrimaryRuntime,openRestoredAccessTarget} from '../cloud/runtime/data.mjs';
import {captureCurrentSecurityState,releaseRestoredAccess} from '../cloud/identity/restoration.mjs';
import {loadCloudKeyring} from '../cloud/runtime/secrets.mjs';
import {validateCloudConfiguration} from '../src/platform/runtime/target.mjs';
const fail=code=>{throw Object.assign(new Error(code),{code});};
let primary,target;
try{
 const [command,flag,filename,...extra]=process.argv.slice(2);
 if(command!=='release'||flag!=='--input'||extra.length||!filename||!path.isAbsolute(filename))fail('restore_release_arguments');
 const config=validateCloudConfiguration(),codeRoot=fileURLToPath(new URL('../',import.meta.url)),artifactRoot=existsSync(path.join(codeRoot,'build-info.json'))?codeRoot:path.join(codeRoot,'.next-cloud'),absolute=path.resolve(filename);
 for(const root of [config.dataDirectory,artifactRoot]){const rel=path.relative(root,absolute);if(!rel||(!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel)))fail('restore_release_input_location');}
 for(let current=absolute;;current=path.dirname(current)){if(lstatSync(current).isSymbolicLink())fail('restore_release_input_invalid');if(path.dirname(current)===current)break;}
 const stat=lstatSync(absolute);if(!stat.isFile()||stat.nlink!==1||stat.size>8192||realpathSync(absolute)!==absolute||(process.platform!=='win32'&&(stat.mode&0o077)!==0))fail('restore_release_input_invalid');
 const input=JSON.parse(readFileSync(absolute,'utf8'));if(!input||Array.isArray(input)||Object.keys(input).some(key=>!['targetDirectory','restoreId','reason','retirePrimaryAcknowledged','backupRoot','backupId','expectedProofSha256'].includes(key))||input.retirePrimaryAcknowledged!==true)fail('restore_release_input_invalid');
 const keyring=loadCloudKeyring(process.env.EREMITE_CLOUD_KEYS_FILE,{dataRoot:config.dataDirectory,artifactRoot});
 primary=openStoppedPrimaryRuntime();
 verifyCloudRestorationProof(primary,{backupRoot:input.backupRoot,backupId:input.backupId,restoreInstanceId:input.restoreId,expectedProofSha256:input.expectedProofSha256,artifactRoot});
 const proof=JSON.parse(readFileSync(path.join(input.backupRoot,'restore-proofs',input.restoreId+'.json'),'utf8'));if(path.resolve(proof.targetDirectory)!==path.resolve(input.targetDirectory))fail('restore_target_proof_mismatch');
 target=openRestoredAccessTarget({targetDirectory:input.targetDirectory,expectedDatabaseSha256:proof.restoredDatabaseSha256});
 primary.database.exec('BEGIN IMMEDIATE');target.database.exec('BEGIN IMMEDIATE');
 const oldRetirement=primary.database.prepare('SELECT * FROM identity_primary_retirements WHERE singleton=1').get();
 const rootHash=createHash('sha256').update(realpathSync(input.targetDirectory)).digest('hex');
 if(oldRetirement&&(oldRetirement.restore_id!==input.restoreId||oldRetirement.target_root_sha256!==rootHash))fail('restore_primary_already_retired');
 assertCurrentRestoreData(primary.database,target.database,primary.datasetId);
 const current=captureCurrentSecurityState(primary.database);
 const result=releaseRestoredAccess(target.database,current,keyring,{restoreId:input.restoreId,reason:input.reason,primaryStillLocked:()=>primary.database.isTransaction});
 primary.database.prepare('INSERT INTO identity_primary_retirements VALUES(1,?,?,?) ON CONFLICT(singleton) DO NOTHING').run(input.restoreId,rootHash,Date.now());
 // Commit retirement first. A crash can leave both roots unavailable, never two
 // writable/authenticating primaries. Retrying requires the same live primary
 // state and designated target; no stale snapshot receipt can unlock another root.
 primary.database.exec('COMMIT');target.database.exec('COMMIT');
 console.log(JSON.stringify({...result,primaryRetired:true}));
}catch(error){if(target?.database.isTransaction)target.database.exec('ROLLBACK');if(primary?.database.isTransaction)primary.database.exec('ROLLBACK');console.error(JSON.stringify({code:/^[a-z][a-z0-9_]{0,79}$/u.test(error.code??'')?error.code:'restore_release_failed'}));process.exitCode=1;}
finally{target?.close();primary?.close();}
