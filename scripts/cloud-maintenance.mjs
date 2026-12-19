// Independent maintenance is an explicit operator entry; no timer or HTTP route.
import path from 'node:path';
import {cloudMaintenanceMain} from '../cloud/ops/maintenance.mjs';
export {cloudMaintenanceMain,parseCloudMaintenanceArguments} from '../cloud/ops/maintenance.mjs';
if(process.argv[1]&&path.resolve(process.argv[1])===import.meta.filename){
 const cancelled=new AbortController();let stopCode=0;
 const interrupt=()=>{stopCode=130;cancelled.abort();},terminate=()=>{stopCode=143;cancelled.abort();};
 process.once('SIGINT',interrupt);process.once('SIGTERM',terminate);
 cloudMaintenanceMain(undefined,{signal:cancelled.signal}).then(result=>{console.log(JSON.stringify(result));if(stopCode)process.exitCode=stopCode;}).catch(error=>{console.error(JSON.stringify({error:/^(?:maintenance|backup|cloud|file|identity)_[a-z0-9_]+$/u.test(error.code??'')?error.code:'maintenance_operation_failed'}));process.exitCode=stopCode||1;}).finally(()=>{process.removeListener('SIGINT',interrupt);process.removeListener('SIGTERM',terminate);});
}
