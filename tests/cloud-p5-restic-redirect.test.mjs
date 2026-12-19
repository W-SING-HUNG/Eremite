// Run the pinned restic client against local TLS and HTTP fixtures
// to verify redirect handling.
import fs from 'node:fs';import path from 'node:path';import http from 'node:http';
import {spawn} from 'node:child_process';import assert from 'node:assert/strict';
import {createResticTransport} from '../cloud/ops/restic-transport.mjs';
const job=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));let checks=0;const records=[];
const eq=(actual,expected,label)=>{assert.deepEqual(actual,expected,label);checks++;};
const record=value=>{records.push(value);console.log(JSON.stringify(value));};
async function native(label,repositoryFile){
 const child=spawn(job.restic,['--repository-file',repositoryFile,'--password-file',job.passwordFile,'--cacert',job.caFile,'--no-cache','cat','config'],{env:{PATH:'/usr/bin:/bin',GOMAXPROCS:'2'},stdio:['ignore','pipe','pipe']});const out=[],err=[];child.stdout.on('data',value=>out.push(value));child.stderr.on('data',value=>err.push(value));let cancelled=false,hard;
 const timer=setTimeout(()=>{cancelled=true;child.kill('SIGTERM');hard=setTimeout(()=>child.kill('SIGKILL'),1000);},10000);
 const result=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(exitCode,signal)=>resolve({exitCode,signal}));});clearTimeout(timer);clearTimeout(hard);
 const stdout=Buffer.concat(out),stderr=Buffer.concat(err);fs.writeFileSync(path.join(job.evidence,label+'.stdout.log'),stdout,{mode:0o600});fs.writeFileSync(path.join(job.evidence,label+'.stderr.log'),stderr,{mode:0o600});
 record({event:'native-restic',label,...result,cancelledAfterDeadline:cancelled});eq(result.exitCode===0,false,label+' must not accept redirected missing config');return result;
}
function request(gate,selected,{method='GET',headers={},body}={}){
 return new Promise((resolve,reject)=>{const req=http.request({socketPath:path.join(path.dirname(gate.repositoryFile),'rest.sock'),path:selected,method,headers},res=>{const chunks=[];res.on('data',value=>chunks.push(value));res.once('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString()}));});req.once('error',reject);req.end(body);});
}
let gate,success=false;
try{
 await native('baseline-direct-https-url',job.directRepositoryFile);
 gate=await createResticTransport({repositoryUrl:job.gatedRepositoryUrl,caFile:job.caFile});
 const local=fs.readFileSync(gate.repositoryFile,'utf8');eq(local.startsWith('rest:http+unix://'),true,'native receives private Unix socket URL');eq(local.includes(job.remotePassword),false,'native repository file has no remote credential');eq(fs.statSync(path.dirname(gate.repositoryFile)).mode&0o777,0o700,'gate directory is private');eq(fs.statSync(gate.repositoryFile).mode&0o777,0o600,'gate input is private');
 await native('gated-native-redirect-rejected',gate.repositoryFile);
 const get=await request(gate,'/backup/gated/config');eq(get.status,502,'GET 302 rejected');eq(get.headers.location,undefined,'Location is never forwarded');
 const post=await request(gate,'/backup/gated/config',{method:'POST',headers:{'Content-Type':'application/octet-stream','Content-Length':'18'},body:'synthetic-pack-123'});eq(post.status,502,'POST 307 rejected');
 const ranged=await request(gate,'/backup/gated/range',{headers:{Range:'bytes=2-5',Host:'attacker.invalid'}});eq(ranged.status,206,'actual upstream Range preserved');eq(ranged.body,'2345','range bytes unchanged');eq(ranged.headers['content-range'],'bytes 2-5/10','Content-Range preserved');
 const before=gate.counters().requests;
 for(const selected of ['/another-user/dataset/config','/backup/gated/%2e%2e/other','http://attacker.invalid/backup/gated/config'])eq((await request(gate,selected)).status,400,'unexpected endpoint path rejected locally');
 const counters=gate.counters();eq(counters.requests,before+3,'all local path negatives accounted');eq(counters.redirectsFollowed,0,'no redirects followed');eq(counters.remoteProtocol,'https','fixed HTTPS transport');eq(counters.minimumTLS,'1.3','TLS floor');eq(counters.redirectsRejected>=3,true,'native and direct redirect refusals observed');record({event:'gate-counters',...counters});
 const filename=gate.repositoryFile,directory=path.dirname(filename);await gate.close();gate=null;eq(fs.existsSync(filename),false,'private repository URL removed');eq(fs.existsSync(directory),false,'private socket directory removed');
 success=true;
}finally{await gate?.close();fs.writeFileSync(path.join(job.evidence,'worker-result.json'),JSON.stringify({success,checks,records,realNativeRestic:true,realTLSServices:true,storagePermissionsTested:false,databaseTested:false},null,2),{mode:0o600});}
