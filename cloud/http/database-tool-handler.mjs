import {createCloudDatabaseTool} from '../modules/database-tool.mjs';
import {readBoundedJson,securityHeaders} from './security.mjs';
import {assertSyncDevice,checkEpoch} from '../sync/service.mjs';
const fail=()=>{throw Object.assign(new Error('invalid_request'),{code:'invalid_request',status:400});};
export async function handleDatabaseToolRequest(request,entry,host,context){
  let input;
  const device = request.headers.get('x-eremite-sync-device');
  const epoch = request.headers.get('x-eremite-sync-epoch');
  if ((device === null) !== (epoch === null)) fail();
  const assertBinding = device === null ? undefined : () => {
    assertSyncDevice(host.database, context, device);
    checkEpoch(host.database, epoch);
  };
  assertBinding?.();
  if(request.method==='POST'){
    if(new URL(request.url).searchParams.size!==0)fail();
    input=await readBoundedJson(request,{maxBytes:8192,timeoutMs:10000});
    if(!input||Object.getPrototypeOf(input)!==Object.prototype||Object.keys(input).some(name=>!entry.fields.includes(name)))fail();
    // Reauthorize after body IO immediately before the request-bound transaction.
    host.identity.assertContext(context);
  }else{
    input={};for(const[name,value]of new URL(request.url).searchParams){if(!entry.fields.includes(name)||Object.hasOwn(input,name))fail();if(name==='limit'){if(!/^[1-9][0-9]{0,2}$/u.test(value))fail();input[name]=Number(value);}else input[name]=value;}
  }
  const tool=createCloudDatabaseTool(host.state.runtime,context,{assertBinding});
  const result=entry.operation==='execute'?tool.execute({...input,toolId:'core.content-to-action-drafts',toolVersion:1}):entry.operation==='get'?tool.get(input):tool.list(input);
  return Response.json(result,{headers:securityHeaders()});
}
