// Operational transport only. Storage permissions are enforced by rest-server.
// Native restic never receives remote authentication or a redirectable HTTPS URL.
import fs from 'node:fs';import path from 'node:path';import http from 'node:http';import https from 'node:https';
const fail=code=>{throw Object.assign(new Error(code),{code});};
export async function createResticTransport({repositoryUrl,caFile}){
 let endpoint;try{if(!repositoryUrl.startsWith('rest:https://'))fail('backup_remote_url_invalid');endpoint=new URL(repositoryUrl.slice(5));}catch{fail('backup_remote_url_invalid');}
 if(endpoint.protocol!=='https:'||!endpoint.username||!endpoint.password||endpoint.search||endpoint.hash||!/^\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\/$/u.test(endpoint.pathname))fail('backup_remote_url_invalid');
 const authentication=decodeURIComponent(endpoint.username)+':'+decodeURIComponent(endpoint.password),ca=fs.readFileSync(caFile);endpoint.username='';endpoint.password='';
 const directory=fs.mkdtempSync('/tmp/eremite-restic-transport-');fs.chmodSync(directory,0o700);const socket=path.join(directory,'rest.sock'),repositoryFile=path.join(directory,'repository');
 const clients=new Set(),upstreams=new Set(),counts={requests:0,redirectsRejected:0,transportFailures:0};let closed=false;
 const server=http.createServer({maxHeaderSize:16384,requestTimeout:1800000,headersTimeout:30000},(request,response)=>{
  counts.requests++;let target;try{target=new URL(request.url,endpoint.origin);}catch{}
  if(!target||target.origin!==endpoint.origin||!request.url.startsWith(endpoint.pathname)||target.pathname+target.search!==request.url||/[\\]|%(?:2e|2f|5c)/iu.test(request.url)||!['GET','HEAD','POST','DELETE'].includes(request.method)){response.writeHead(400);response.end('backup_remote_request_invalid');request.resume();return;}
  const headers={};for(const name of ['accept','content-type','content-length','range','user-agent'])if(request.headers[name]!==undefined)headers[name]=request.headers[name];
  const upstream=https.request(target,{method:request.method,headers,auth:authentication,ca,minVersion:'TLSv1.3',rejectUnauthorized:true,agent:false},remote=>{
   // Node's HTTPS request does not follow redirects. Never forward Location.
   if(remote.statusCode>=300&&remote.statusCode<400){counts.redirectsRejected++;remote.destroy();response.writeHead(502,{'Content-Type':'text/plain'});response.end('backup_remote_redirect_rejected');request.resume();return;}
   const safe={};for(const name of ['content-type','content-length','content-range','accept-ranges','etag'])if(remote.headers[name]!==undefined)safe[name]=remote.headers[name];response.writeHead(remote.statusCode,safe);remote.on('error',()=>response.destroy());remote.pipe(response);
  });
  upstreams.add(upstream);upstream.once('close',()=>upstreams.delete(upstream));upstream.on('error',()=>{counts.transportFailures++;if(!response.headersSent){response.writeHead(502,{'Content-Type':'text/plain'});response.end('backup_remote_transport_failed');}else response.destroy();});upstream.setTimeout(1800000,()=>upstream.destroy());
  request.on('aborted',()=>upstream.destroy());request.on('error',()=>upstream.destroy());response.on('close',()=>{if(!response.writableFinished)upstream.destroy();});request.pipe(upstream);
 });
 server.maxConnections=8;server.on('connection',client=>{clients.add(client);client.on('close',()=>clients.delete(client));});
 async function close(){if(closed)return;closed=true;for(const client of clients)client.destroy();for(const upstream of upstreams)upstream.destroy();await new Promise(resolve=>server.close(()=>resolve()));for(const name of [socket,repositoryFile])try{fs.unlinkSync(name);}catch{}try{fs.rmdirSync(directory);}catch{}}
 try{
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve);});fs.chmodSync(socket,0o600);
  fs.writeFileSync(repositoryFile,'rest:http+unix://'+socket+':'+endpoint.pathname,{mode:0o600,flag:'wx'});
  return Object.freeze({repositoryFile,close,counters:()=>({...counts,remoteProtocol:'https',minimumTLS:'1.3',redirectsFollowed:0})});
 }catch(error){await close();throw error;}
}
