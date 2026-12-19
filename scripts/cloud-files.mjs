import {openCloudOperationalConnection} from '../cloud/runtime/data.mjs';
import {createCloudFileMaintenance} from '../cloud/modules/files.mjs';
const fail=()=>{throw Object.assign(new Error('cloud_file_command_invalid'),{code:'cloud_file_command_invalid'});};
let runtime;
try{
 const [command,...args]=process.argv.slice(2);if(!['reconcile','gc','quota'].includes(command))fail();
 const input={};for(let index=0;index<args.length;index+=2){const key=args[index],value=args[index+1];if(!['--workspace','--bytes'].includes(key)||value===undefined||Object.hasOwn(input,key))fail();input[key]=value;}
 if(command!=='quota'&&args.length)fail();
 if(command==='quota'&&(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(input['--workspace']??'')||!/^\d+$/u.test(input['--bytes']??'')||!Number.isSafeInteger(Number(input['--bytes']))))fail();
 runtime=openCloudOperationalConnection({purpose:'gc'});const maintenance=createCloudFileMaintenance(runtime);
 const result=command==='gc'?await maintenance.gc():command==='quota'?maintenance.configureQuota({workspaceId:input['--workspace'],quotaBytes:Number(input['--bytes'])}):maintenance.reconcile();
 console.log(JSON.stringify({command,...result}));
 if(command==='reconcile'&&[result.blocked,result.integrityErrors,result.unknownEntries].some(value=>value!==0))process.exitCode=1;
}catch(error){console.error(JSON.stringify({error:/^[a-z0-9_]+$/u.test(error.code??'')?error.code:'cloud_file_maintenance_failed'}));process.exitCode=1;}
finally{runtime?.close();}
