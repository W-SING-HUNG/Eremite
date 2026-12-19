// The proxy obtains only its own token through systemd credentials. Caddy's
// runtime header placeholder needs a child environment value; no secret enters
// argv, a persistent environment file, configuration output, or this logger.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';
import {fileURLToPath} from 'node:url';
const CADDY_SHA256='678ade3bfc088749c81a681adc603333ee0bb023b6a6cfe3c0f58bef8ff854e9';
const fail=code=>{throw Object.assign(Error(code),{code});};
function canonical(filename){
 if(typeof filename!=='string'||!path.isAbsolute(filename)||path.resolve(filename)!==filename||fs.realpathSync(filename)!==filename)fail('cloud_proxy_path_invalid');
 for(let current=filename;;current=path.dirname(current)){if(fs.lstatSync(current).isSymbolicLink())fail('cloud_proxy_path_invalid');if(path.dirname(current)===current)break;}
 return filename;
}
export function readProxyCredential(environment=process.env){
 if(process.platform!=='linux'||process.getuid?.()===0)fail('cloud_proxy_nonroot_required');
 const source=canonical(environment.CREDENTIALS_DIRECTORY);
 if(!source.startsWith('/run/credentials/'))fail('cloud_proxy_credential_directory_invalid');
 const filename=canonical(path.join(source,'proxy-token')),info=fs.lstatSync(filename);
 if(!info.isFile()||info.nlink!==1||(info.mode&0o037)!==0||![0,process.getuid()].includes(info.uid)||info.size<64||info.size>65)fail('cloud_proxy_credential_invalid');
 const token=fs.readFileSync(filename,'utf8').trim();if(!/^[0-9a-f]{64}$/u.test(token))fail('cloud_proxy_credential_invalid');return token;
}
// Buffer complete lines so even a token split across child writes is redacted.
export function redactedProxyLog(stream,destination,token){
 const decoder=new StringDecoder('utf8');let pending='',omitted=false;
 const emit=value=>destination.write(value.split(token).join('[REDACTED_PROXY_TOKEN]')+'\n');
 stream.on('data',bytes=>{const value=decoder.write(bytes);for(const part of value.split(/(?<=\n)/u)){
  const ended=part.endsWith('\n');if(!omitted)pending+=ended?part.slice(0,-1):part;
  if(pending.length>65536){pending='';omitted=true;}
  if(ended){if(omitted)destination.write('[cloud_proxy_log_line_omitted]\n');else emit(pending);pending='';omitted=false;}
 }});
 stream.on('end',()=>{pending+=decoder.end();if(omitted)destination.write('[cloud_proxy_log_line_omitted]\n');else if(pending)emit(pending);});
}
export async function startProxy({environment=process.env,executable='/opt/eremite-cloud/caddy-2.11.7',configuration='/etc/eremite-cloud/Caddyfile'}={}){
 const token=readProxyCredential(environment),host=environment.EREMITE_PUBLIC_HOST;
 let origin;try{origin=new URL('https://'+host);}catch{fail('cloud_proxy_host_invalid');}
 if(origin.host!==host||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash)fail('cloud_proxy_host_invalid');
 canonical(executable);canonical(configuration);const info=fs.lstatSync(executable),configInfo=fs.lstatSync(configuration);
 if(!info.isFile()||info.nlink!==1||info.uid!==0||(info.mode&0o022)!==0||!configInfo.isFile()||configInfo.nlink!==1||configInfo.uid!==0||(configInfo.mode&0o022)!==0)fail('cloud_proxy_program_permissions_invalid');
 const fd=fs.openSync(executable,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 let child;try{const current=fs.fstatSync(fd);if(current.dev!==info.dev||current.ino!==info.ino||createHash('sha256').update(fs.readFileSync(fd)).digest('hex')!==CADDY_SHA256)fail('cloud_proxy_program_identity_invalid');
  const childEnvironment={PATH:'/usr/bin:/bin',LANG:'C.UTF-8',HOME:environment.XDG_DATA_HOME,XDG_DATA_HOME:environment.XDG_DATA_HOME,XDG_CONFIG_HOME:environment.XDG_CONFIG_HOME,EREMITE_PUBLIC_HOST:host,EREMITE_PROXY_TOKEN:token,GOMAXPROCS:'1',GOMEMLIMIT:'96MiB',GOGC:'50'};
  // Test certificates are paths, never bodies. Production Caddy uses ACME state.
  for(const name of ['CADDY_TLS_CERT','CADDY_TLS_KEY'])if(environment[name])childEnvironment[name]=environment[name];
  child=spawn('/proc/self/fd/3',['run','--config',configuration,'--adapter','caddyfile'],{env:childEnvironment,stdio:['ignore','pipe','pipe',fd]});
 }finally{fs.closeSync(fd);}
 redactedProxyLog(child.stdout,process.stdout,token);redactedProxyLog(child.stderr,process.stderr,token);
 const signals=['SIGTERM','SIGINT'],handlers=signals.map(signal=>{const handler=()=>{if(!environment.INVOCATION_ID&&child.exitCode===null)child.kill(signal);};process.on(signal,handler);return handler;});
 try{return await new Promise((resolve,reject)=>{child.once('error',()=>reject(Object.assign(Error('cloud_proxy_start_failed'),{code:'cloud_proxy_start_failed'})));child.once('close',(exitCode,signal)=>resolve({exitCode:exitCode??(signal==='SIGTERM'?143:signal==='SIGINT'?130:1),signal}));});}
 finally{signals.forEach((signal,index)=>process.off(signal,handlers[index]));}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{if(process.argv.length!==2)fail('cloud_proxy_arguments_invalid');process.exitCode=(await startProxy()).exitCode;}
 catch(error){console.error(JSON.stringify({event:'cloud_proxy_start_failed',code:/^cloud_proxy_[a-z_]+$/u.test(error.code??'')?error.code:'cloud_proxy_start_failed'}));process.exitCode=1;}
}
