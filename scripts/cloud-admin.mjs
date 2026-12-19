// Offline platform-role maintenance. The stopped-Host lease and protected input
// boundary are the same as the existing owner ceremony; no HTTP composition.
import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {openCloudRuntime} from '../cloud/runtime/data.mjs';
import {validateCloudConfiguration} from '../src/platform/runtime/target.mjs';
import {createPlatformMaintenance} from '../cloud/identity/access.mjs';
import {loadCloudKeyring} from '../cloud/runtime/secrets.mjs';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const artifactRoot=fileURLToPath(new URL('../',import.meta.url));
let runtime;
try{
 const [command,flag,filename,...extra]=process.argv.slice(2);
 if(!['grant','revoke'].includes(command)||flag!=='--input'||extra.length||!filename||!path.isAbsolute(filename))fail('cloud_admin_arguments');
 const config=validateCloudConfiguration(),absolute=path.resolve(filename);
 for(const root of [config.dataDirectory,artifactRoot]){const rel=path.relative(root,absolute);if(!rel||(!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel)))fail('cloud_admin_input_location');}
 for(let current=absolute;;current=path.dirname(current)){if(lstatSync(current).isSymbolicLink())fail('cloud_admin_input_invalid');if(path.dirname(current)===current)break;}
 const info=lstatSync(absolute);
 if(!info.isFile()||info.nlink!==1||info.size>8192||realpathSync(absolute)!==absolute||(process.platform!=='win32'&&(info.mode&0o077)!==0))fail('cloud_admin_input_invalid');
 const input=JSON.parse(readFileSync(absolute,'utf8'));
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['userId','reason'].includes(key)))fail('cloud_admin_input_invalid');
 runtime=openCloudRuntime();
 const restored=runtime.database.prepare('SELECT 1 FROM cloud_restoration_identity LIMIT 1').get();
 const keyring=restored?loadCloudKeyring(process.env.EREMITE_CLOUD_KEYS_FILE,{dataRoot:config.dataDirectory,artifactRoot}):undefined;
 const service=createPlatformMaintenance(runtime.database,{keyring});
 const result=command==='grant'?service.grantAdmin(input):service.revokeAdmin(input);
 console.log(JSON.stringify({command,changed:result.changed}));
}catch(error){console.error(JSON.stringify({code:/^[a-z][a-z0-9_]{0,79}$/u.test(error.code??'')?error.code:'cloud_admin_failed'}));process.exitCode=1;}
finally{runtime?.close();}
