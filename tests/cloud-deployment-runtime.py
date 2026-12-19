import argparse,pathlib,subprocess,os,json,uuid,shutil,hashlib,socket,time,ssl,http.client,urllib.parse,threading,concurrent.futures,base64,hmac,struct,signal
parser=argparse.ArgumentParser();parser.add_argument('--artifact',required=True);parser.add_argument('--node',required=True);parser.add_argument('--caddy',required=True);parser.add_argument('--templates',required=True);parser.add_argument('--evidence-dir',required=True);parser.add_argument('--qa-parent',default='/var/tmp');parser.add_argument('--stress',action='store_true');options=parser.parse_args()
source_artifact=pathlib.Path(options.artifact).resolve();node_origin=pathlib.Path(options.node).resolve();caddy_origin=pathlib.Path(options.caddy).resolve();templates=pathlib.Path(options.templates).resolve();evidence=pathlib.Path(options.evidence_dir).resolve();evidence.mkdir(mode=0o700,parents=True,exist_ok=False)
qa_parent=pathlib.Path(options.qa_parent).resolve()
if qa_parent!=pathlib.Path('/var/tmp') or os.geteuid()!=0:raise RuntimeError('isolated /var/tmp and root transient-unit controller required')
qa=qa_parent/('eremite-cloud-p4-deploy-'+str(uuid.uuid4()));qa.mkdir(mode=0o711)
uid,gid,proxy_uid=65534,65534,33;artifact=qa/'artifact';shutil.copytree(source_artifact,artifact,symlinks=False)
for directory,dirs,files in os.walk(artifact):
 directory=pathlib.Path(directory);os.chown(directory,0,gid);directory.chmod(0o750)
 for name in files:
  file=directory/name
  if file.is_symlink() or not file.is_file():raise RuntimeError('unsafe artifact file')
  os.chown(file,0,gid);file.chmod(0o640)
runtime=qa/'runtime';runtime.mkdir(mode=0o755);os.chown(runtime,0,gid);node=runtime/'node';shutil.copyfile(node_origin,node);node.chmod(0o755);os.chown(node,0,gid)
proxy=qa/'proxy';proxy.mkdir(mode=0o750);os.chown(proxy,0,proxy_uid);caddy=proxy/'caddy';shutil.copyfile(caddy_origin,caddy);caddy.chmod(0o750);os.chown(caddy,0,proxy_uid)
if hashlib.sha256(caddy.read_bytes()).hexdigest()!='678ade3bfc088749c81a681adc603333ee0bb023b6a6cfe3c0f58bef8ff854e9':raise RuntimeError('Caddy identity mismatch')
fixtures=qa/'fixtures';fixtures.mkdir(mode=0o700);os.chown(fixtures,uid,gid);data=fixtures/'data';data.mkdir(mode=0o700)
credentials=qa/'credentials';credentials.mkdir(mode=0o700);observations=fixtures/'observations';observations.mkdir(mode=0o700);os.chown(observations,uid,gid)
proxy_state=qa/'proxy-state';proxy_state.mkdir(mode=0o700);os.chown(proxy_state,proxy_uid,proxy_uid)
checks=0;records=[];units=[];sensitive=[];app_unit='eremite-cloud-qa-'+uuid.uuid4().hex+'.service';proxy_unit='eremite-caddy-qa-'+uuid.uuid4().hex+'.service';result_file=evidence/'result.json'
environment={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8','HOME':str(qa),'TMPDIR':str(fixtures),'TMP':str(fixtures),'TEMP':str(fixtures)}
def record(event,**values):
 row={'event':event,'atMs':int(time.time()*1000),**values};records.append(row);result_file.write_text(json.dumps({'qaRoot':str(qa),'checks':checks,'records':records,'units':units,'privateSyntheticInputsOnly':True},indent=2));print(json.dumps(row),flush=True)
def expect(actual,expected,label):
 global checks
 if actual!=expected:raise AssertionError(label+' actual='+str(actual)+' expected='+str(expected))
 checks+=1
def command(label,args,env=None,expected=0,timeout=60,private=False):
 started=time.monotonic();completed=subprocess.run([str(value) for value in args],env=env or environment,cwd=qa,capture_output=True,timeout=timeout)
 raw=completed.stdout+completed.stderr
 if private:(credentials/(label+'.log')).write_bytes(raw)
 else:
  safe=raw
  for value in sensitive:safe=safe.replace(value.encode(),b'[REDACTED_SYNTHETIC_CREDENTIAL]')
  (evidence/(str(len(records)).zfill(5)+'-'+label+'.log')).write_bytes(safe)
 record('command',label=label,exitCode=completed.returncode,elapsedMs=round((time.monotonic()-started)*1000),rawSha256=hashlib.sha256(raw).hexdigest(),redacted=any(value.encode() in raw for value in sensitive),private=private)
 if expected is not None:expect(completed.returncode,expected,label+' exit')
 return completed
def free_port():
 sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close();return port
app_port,tls_port=free_port(),free_port();origin='https://localhost:'+str(tls_port);dataset=str(uuid.uuid4())
identity=json.loads((artifact/'build-info.json').read_text());release=identity['sourceSha256'];pwa=identity['phase']=='P3-P4'
record('artifact',artifactSha256=identity['artifactSha256'],sourceSha256=release,phase=identity['phase'],caddySha256=hashlib.sha256(caddy.read_bytes()).hexdigest(),preliminary=identity['phase']!='P3-P4')
setup=qa/'setup.mjs';setup.write_text("""import fs from 'node:fs';import {randomBytes} from 'node:crypto';import {createRequire} from 'node:module';import {pathToFileURL} from 'node:url';
const [artifact,credentials]=process.argv.slice(2);const data=await import(pathToFileURL(artifact+'/cloud/runtime/data.mjs'));const {createOwnerMaintenance}=await import(pathToFileURL(artifact+'/cloud/identity/identity.mjs'));const require=createRequire(pathToFileURL(artifact+'/cloud/identity/identity.mjs'));const {TOTP,Secret}=require('otpauth');
const key=randomBytes(32),proxyToken=randomBytes(32).toString('hex'),password='synthetic-'+randomBytes(24).toString('hex'),login='deployment-'+randomBytes(6).toString('hex');fs.writeFileSync(credentials+'/keys.json',JSON.stringify({activeKeyId:'v1',keys:{v1:key.toString('hex')}}),{mode:0o600,flag:'wx'});fs.writeFileSync(credentials+'/proxy-token',proxyToken,{mode:0o600,flag:'wx'});
data.provisionCloudRoot();data.initializeCloudRoot();const runtime=data.openCloudRuntime();try{const owner=createOwnerMaintenance(runtime.database,{activeKeyId:'v1',keys:{v1:key}}),material=await owner.provisionOwner({login,password,workspaceName:'Synthetic deployment'});const totp=new TOTP({secret:Secret.fromBase32(material.secret),digits:6,period:30}).generate({timestamp:Date.now()-30000});owner.activateOwner({activationToken:material.activationToken,totp,recoveryAcknowledged:true});fs.writeFileSync(credentials+'/auth.json',JSON.stringify({login,password,secret:material.secret,userId:material.userId,workspaceId:material.workspaceId}),{mode:0o600,flag:'wx'});console.log(JSON.stringify({event:'synthetic_owner_initialized',sqlite:process.versions.sqlite}));}finally{runtime.close();}
""")
setup_env={**environment,'EREMITE_RUNTIME_TARGET':'cloud','EREMITE_DATA_DIR':str(data),'EREMITE_DATASET_ID':dataset};command('synthetic-setup',[node,setup,artifact,credentials],env=setup_env,timeout=60)
for current,dirs,files in os.walk(data):
 current=pathlib.Path(current);os.chown(current,uid,gid);current.chmod(0o700)
 for name in files:os.chown(current/name,uid,gid);(current/name).chmod(0o600)
auth=json.loads((credentials/'auth.json').read_text());token=(credentials/'proxy-token').read_text();sensitive=[auth['password'],auth['secret'],token,json.loads((credentials/'keys.json').read_text())['keys']['v1']]
app_env=credentials/'app.env';app_env.write_text('EREMITE_RUNTIME_TARGET=cloud\nEREMITE_DATA_DIR='+str(data)+'\nEREMITE_DATASET_ID='+dataset+'\nPUBLIC_ORIGIN='+origin+'\nPORT='+str(app_port)+'\nHOSTNAME=0.0.0.0\n');app_env.chmod(0o600)
precheck=qa/'precheck.mjs';precheck.write_text("""import fs from 'node:fs';import {pathToFileURL} from 'node:url';try{fs.readFileSync('/proc/1/stat');const boot=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();if(!/^[a-f0-9-]{36}$/.test(boot))throw Error('boot_identity_unavailable');const {validateDeployment}=await import(pathToFileURL(process.argv[2]+'/cloud/deploy/validate-deployment.mjs'));validateDeployment({artifactRoot:process.argv[2]});const prepare=await import(pathToFileURL(process.argv[3]));prepare.prepareSystemdCredentials();const data=await import(pathToFileURL(process.argv[2]+'/cloud/runtime/data.mjs'));data.checkCloudRoot();console.log(JSON.stringify({event:'cloud_precheck_pass',uid:process.getuid()}));}catch(error){console.error(JSON.stringify({event:'cloud_precheck_failed',code:error.code??'precheck_failed'}));process.exitCode=1;}
""");precheck.chmod(0o640);os.chown(precheck,0,gid)

prepare_script=qa/'prepare-credentials.mjs';prepare_origin=artifact/'cloud/deploy/prepare-credentials.mjs' if (artifact/'cloud/deploy/prepare-credentials.mjs').exists() else templates/'prepare-credentials.mjs';shutil.copyfile(prepare_origin,prepare_script);prepare_script.chmod(0o640);os.chown(prepare_script,0,gid)
credential_runtime=app_unit[:-8]

credential_probe=qa/'credential-probe.mjs';shutil.copyfile(pathlib.Path(__file__).with_name('cloud-deployment-credentials-probe.mjs'),credential_probe);credential_probe.chmod(0o640);os.chown(credential_probe,0,gid)

metrics=observations/'native.jsonl';metrics.touch(mode=0o600);os.chown(metrics,uid,gid)
observer=qa/'observer.mjs';observer.write_text("""import crypto from 'node:crypto';import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';import {getHeapStatistics} from 'node:v8';let running=0,peak=0,calls=0,unadmitted=0;const native=crypto.scrypt;crypto.scrypt=function(...args){const gate=globalThis[Symbol.for('eremite.cloud.identity.scrypt.v1')];if(!gate||gate.running<1||gate.running>2)unadmitted++;running++;peak=Math.max(peak,running);calls++;const callback=args.pop();try{return native.call(this,...args,(...values)=>{running--;callback(...values);});}catch(error){running--;throw error;}};syncBuiltinESMExports();const file=FILE;const nativeHeaders=Object.getOwnPropertyDescriptor(Request.prototype,'headers');const bodyStreams=new WeakMap(),nativeBody=Object.getOwnPropertyDescriptor(Request.prototype,'body');Object.defineProperty(Request.prototype,'body',{...nativeBody,get(){const stream=nativeBody.get.call(this);if(stream){const key=nativeHeaders.get.call(this).get('idempotency-key');if(key)bodyStreams.set(stream,key);}return stream;}});const nativeGetReader=ReadableStream.prototype.getReader;ReadableStream.prototype.getReader=function(...args){const reader=nativeGetReader.apply(this,args);const key=bodyStreams.get(this);if(key)fs.appendFileSync(file,JSON.stringify({event:'upload-reader',key})+'\\n');return reader;};const timer=setInterval(()=>{const gate=globalThis[Symbol.for('eremite.cloud.identity.scrypt.v1')];fs.appendFileSync(file,JSON.stringify({atMs:Date.now(),pid:process.pid,running,peak,calls,unadmitted,rss:process.memoryUsage().rss,maxRss:process.resourceUsage().maxRSS*1024,heapLimitBytes:getHeapStatistics().heap_size_limit,gate:gate?{running:gate.running,queued:gate.queue.length,peakRunning:gate.peakRunning,peakQueued:gate.peakQueued}:null})+'\\n');},100);timer.unref();
""".replace('FILE',json.dumps(str(metrics))));observer.chmod(0o640);os.chown(observer,0,gid)
common=['Type=exec','StartLimitIntervalSec=60','StartLimitBurst=3','UMask=0077','Restart=on-failure','RestartSec=2','KillMode=control-group','KillSignal=SIGTERM','TimeoutStopSec=45','SuccessExitStatus=130 143','RuntimeMaxSec=1200','StandardOutput=journal','StandardError=journal','NoNewPrivileges=true','CapabilityBoundingSet=','AmbientCapabilities=','ProtectSystem=strict','ProtectHome=true','PrivateTmp=true','PrivateDevices=true','ProtectKernelTunables=true','ProtectKernelModules=true','ProtectControlGroups=true','ProtectClock=true','ProtectHostname=true','RestrictNamespaces=true','RestrictSUIDSGID=true','RestrictRealtime=true','LockPersonality=true','SystemCallArchitectures=native','RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6','MemoryAccounting=true','MemorySwapMax=0','TasksAccounting=true','TasksMax=64','LimitNOFILE=2048']
app_properties=common+['User='+str(uid),'Group='+str(gid),'WorkingDirectory='+str(artifact),'EnvironmentFile='+str(app_env),'LoadCredential=cloud-keys:'+str(credentials/'keys.json'),'LoadCredential=proxy-token:'+str(credentials/'proxy-token'),'RuntimeDirectory='+credential_runtime,'RuntimeDirectoryMode=0700','Environment=EREMITE_CLOUD_KEYS_FILE=/run/'+credential_runtime+'/cloud-keys EREMITE_CLOUD_PROXY_TOKEN_FILE=/run/'+credential_runtime+'/proxy-token','MemoryHigh=640M','MemoryMax=768M','CPUQuota=200%','BindReadOnlyPaths='+str(artifact)+' '+str(runtime)+' '+str(observer)+' '+str(precheck)+' '+str(prepare_script),'BindPaths='+str(data)+' '+str(observations),'ReadWritePaths='+str(data)+' '+str(observations),'InaccessiblePaths=-'+str(credentials),'ExecStartPre='+str(node)+' '+str(precheck)+' '+str(artifact)+' '+str(prepare_script)]
def start_app(unit=app_unit,properties=None):
 args=['systemd-run','--quiet','--collect','--unit='+unit]+['--property='+value for value in (properties or app_properties)]+[node,'--max-old-space-size=128','--max-semi-space-size=8','--import',observer,artifact/'server.js']
 units.append(unit);command('start-'+unit,args,timeout=60)
def unit_state(unit):
 values=subprocess.check_output(['systemctl','show',unit,'-p','MainPID','-p','ActiveState','-p','SubState','-p','Result','-p','ExecMainStatus','-p','ControlGroup','-p','MemoryCurrent','-p','MemoryPeak','-p','TasksCurrent','-p','MemoryMax','-p','MemorySwapMax','-p','CPUQuotaPerSecUSec'],env=environment,text=True)
 return dict(line.split('=',1) for line in values.splitlines() if '=' in line)
def stop_unit(unit,label):
 command(label,['systemctl','stop',unit],timeout=60,expected=None)
def journal(unit,label):
 return command(label,['journalctl','--no-pager','--output=cat','-u',unit],expected=0).stdout
for label,args in [
 ('tls-ca',['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','2','-subj','/CN=Eremite Isolated QA CA','-keyout',credentials/'ca.key','-out',credentials/'ca.crt','-addext','basicConstraints=critical,CA:TRUE,pathlen:0','-addext','keyUsage=critical,keyCertSign,cRLSign']),
 ('tls-request',['openssl','req','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-subj','/CN=localhost','-keyout',credentials/'server.key','-out',credentials/'server.csr'])]:command(label,args)
extensions=credentials/'tls.ext';extensions.write_text('subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n');command('tls-sign',['openssl','x509','-req','-in',credentials/'server.csr','-CA',credentials/'ca.crt','-CAkey',credentials/'ca.key','-CAcreateserial','-days','2','-extfile',extensions,'-out',credentials/'server.crt'])
for file in credentials.iterdir():
 if file.is_file():file.chmod(0o600)
proxy_env=credentials/'proxy.env';proxy_env.write_text('EREMITE_PUBLIC_HOST=localhost:'+str(tls_port)+'\nXDG_DATA_HOME='+str(proxy_state)+'\nXDG_CONFIG_HOME='+str(proxy_state)+'\nGOMAXPROCS=1\nGOMEMLIMIT=96MiB\nGOGC=50\n');proxy_env.chmod(0o600)
caddyfile=proxy/'Caddyfile';caddy_text=(templates/'Caddyfile').read_text().replace('admin off','admin off\n\tauto_https off\n\tskip_install_trust').replace('127.0.0.1:3000','127.0.0.1:'+str(app_port)).replace('header_up X-Forwarded-Port 443','header_up X-Forwarded-Port '+str(tls_port)).replace('{$EREMITE_PUBLIC_HOST} {','{$EREMITE_PUBLIC_HOST} {\n\tbind 127.0.0.1\n\ttls {$CADDY_TLS_CERT} {$CADDY_TLS_KEY}')
caddyfile.write_text(caddy_text);caddyfile.chmod(0o640);os.chown(caddyfile,0,proxy_uid)
validate_env={**environment,'EREMITE_PUBLIC_HOST':'localhost:'+str(tls_port),'EREMITE_PROXY_TOKEN':token,'CADDY_TLS_CERT':str(credentials/'server.crt'),'CADDY_TLS_KEY':str(credentials/'server.key'),'XDG_DATA_HOME':str(proxy_state),'XDG_CONFIG_HOME':str(proxy_state)}
command('caddy-validate',[caddy,'validate','--config',caddyfile,'--adapter','caddyfile'],env=validate_env,timeout=30)
proxy_helper=proxy/'start-proxy.mjs';shutil.copyfile(artifact/'cloud/deploy/start-proxy.mjs',proxy_helper);proxy_helper.chmod(0o640);os.chown(proxy_helper,0,proxy_uid)
proxy_launcher=proxy/'launch-proxy.mjs';proxy_launcher.write_text("import {startProxy} from './start-proxy.mjs';try{process.exitCode=(await startProxy({executable:"+json.dumps(str(caddy))+",configuration:"+json.dumps(str(caddyfile))+"})).exitCode;}catch(error){console.error(JSON.stringify({event:'cloud_proxy_start_failed',code:error.code??'proxy_failed'}));process.exitCode=1;}\n");proxy_launcher.chmod(0o640);os.chown(proxy_launcher,0,proxy_uid)
proxy_properties=common+['User='+str(proxy_uid),'Group='+str(proxy_uid),'WorkingDirectory='+str(proxy),'EnvironmentFile='+str(proxy_env),'LoadCredential=proxy-token:'+str(credentials/'proxy-token'),'LoadCredential=tls-cert:'+str(credentials/'server.crt'),'LoadCredential=tls-key:'+str(credentials/'server.key'),'Environment=CADDY_TLS_CERT=/run/credentials/'+proxy_unit+'/tls-cert CADDY_TLS_KEY=/run/credentials/'+proxy_unit+'/tls-key','MemoryHigh=96M','MemoryMax=128M','CPUQuota=100%','BindReadOnlyPaths='+str(proxy)+' '+str(runtime),'BindPaths='+str(proxy_state),'ReadWritePaths='+str(proxy_state),'InaccessiblePaths=-'+str(fixtures)+' -'+str(credentials)]
def request(route,method='GET',body=None,headers=None,direct=False,timeout=15):
 raw=json.dumps(body).encode() if isinstance(body,dict) else body;values={'Host':'localhost:'+str(tls_port)}
 if direct:values.update({'X-Forwarded-Host':'localhost:'+str(tls_port),'X-Forwarded-Proto':'https','X-Forwarded-Port':str(tls_port),'X-Forwarded-For':'127.0.0.1','X-Eremite-Proxy-Token':token})
 if method=='POST':values['Origin']=origin
 if pwa and method=='POST' and route.startswith(('/api/core/','/api/files/','/api/tools/')):values['X-Eremite-Client-Release']=release
 if isinstance(body,dict):values['Content-Type']='application/json'
 values.update(headers or {});connection=http.client.HTTPConnection('127.0.0.1',app_port,timeout=timeout) if direct else http.client.HTTPSConnection('localhost',tls_port,context=ssl.create_default_context(cafile=str(credentials/'ca.crt')),timeout=timeout)
 started=time.monotonic()
 try:
  connection.request(method,route,raw,values);response=connection.getresponse();data_bytes=response.read();response_headers=dict(response.getheaders());parsed=None
  try:parsed=json.loads(data_bytes)
  except (ValueError,UnicodeError):pass

  if response.status==400:record('unexpected-400',path=route.split('?',1)[0],code=parsed.get('code') if isinstance(parsed,dict) else None)
  return {'status':response.status,'headers':response_headers,'body':data_bytes,'json':parsed,'elapsedMs':(time.monotonic()-started)*1000}
 finally:connection.close()
def ready(direct=False,maximum=45):
 deadline=time.monotonic()+maximum
 while time.monotonic()<deadline:
  try:
   if request('/healthz',direct=direct,timeout=2)['status']==200:return True
  except (OSError,TimeoutError,http.client.HTTPException):pass
  time.sleep(.1)
 return False
def totp(secret):
 decoded=base64.b32decode(secret+'='*((8-len(secret)%8)%8));digest=hmac.new(decoded,struct.pack('>Q',int(time.time())//30),'sha1').digest();offset=digest[-1]&15;return str((int.from_bytes(digest[offset:offset+4],'big')&0x7fffffff)%1000000).zfill(6)

inspector=qa/'inspect.mjs';inspector.write_text("""import {pathToFileURL} from 'node:url';const data=await import(pathToFileURL(process.argv[2]+'/cloud/runtime/data.mjs'));const runtime=data.openCloudOperationalConnection({purpose:'inspect'});try{const db=runtime.database;console.log(JSON.stringify({foreignKeys:db.prepare('PRAGMA foreign_keys').get().foreign_keys,foreignKeyErrors:db.prepare('PRAGMA foreign_key_check').all().length,integrity:db.prepare('PRAGMA integrity_check').get().integrity_check,ipFailures:db.prepare(\"SELECT COUNT(*) AS n FROM identity_failures WHERE kind='ip' AND subject_digest=?\").get(process.argv[3]).n,projects:db.prepare('SELECT COUNT(*) AS n FROM projects').get().n,files:db.prepare('SELECT COUNT(*) AS n FROM file_versions').get().n}));}finally{runtime.close();}
""")
def inspect(label):
 result=command(label,[node,inspector,artifact,hashlib.sha256(b'127.0.0.1').hexdigest()],env=setup_env);return json.loads(result.stdout)
def evidence_count():
 directory=data/'.eremite-cloud-recovery';return len(list(directory.iterdir())) if directory.exists() else 0
def unit_wait_ready(maximum=45):
 expect(ready(direct=True,maximum=maximum),True,'App real Host ready');state=unit_state(app_unit);expect(state['ActiveState'],'active','App unit active');return state
def native_samples():
 return [row for row in (json.loads(line) for line in metrics.read_text().splitlines() if line) if 'rss' in row]
def app_proxy_headers(cookie=None,csrf=None):
 result={}
 if cookie:result['Cookie']=cookie
 if csrf:result['X-Eremite-CSRF']=csrf
 return result
def login():
 begin=request('/api/auth/login','POST',{'login':auth['login'],'password':auth['password']});expect(begin['status'],200,'real password accepted');challenge=request('/api/auth/challenge','POST',{'challengeToken':begin['json']['challengeToken'],'totp':totp(auth['secret'])});expect(challenge['status'],200,'real MFA accepted');cookie=challenge['headers']['Set-Cookie'].split(';',1)[0];return cookie,challenge['json']['csrfToken']
def sample_cgroup(state):
 root=pathlib.Path('/sys/fs/cgroup')/state['ControlGroup'].lstrip('/');result={}
 for name in ['memory.max','memory.high','memory.swap.max','memory.current','memory.peak','memory.events','pids.max','cpu.max']:
  filename=root/name
  if filename.exists():result[name]=filename.read_text().strip()
 return result
failure=None
try:
 command('systemd-version',['systemd-run','--version']);command('pid1',['ps','-p','1','-o','comm=']);rendered=qa/'rendered-units';rendered.mkdir(mode=0o700)
 for name in ['eremite-cloud.service','eremite-caddy.service']:
  text=(templates/name).read_text().replace('/opt/eremite-cloud/node-v24.23.0/bin/node',str(node)).replace('/opt/eremite-cloud/releases/RELEASE_ID',str(artifact)).replace('/opt/eremite-cloud/caddy-2.11.7',str(caddy)).replace('User=eremite-cloud','User='+str(uid)).replace('Group=eremite-cloud','Group='+str(gid)).replace('User=eremite-caddy','User='+str(proxy_uid)).replace('Group=eremite-caddy','Group='+str(proxy_uid))
  (rendered/name).write_text(text);(rendered/name).chmod(0o600)
 command('rendered-template-unit-syntax',['systemd-analyze','verify',rendered/'eremite-cloud.service',rendered/'eremite-caddy.service'])
 credential_unit='eremite-cloud-credential-qa-'+uuid.uuid4().hex+'.service';units.append(credential_unit)
 credential_properties=[value for value in common if not value.startswith('Restart=')]+['Restart=no','User='+str(uid),'Group='+str(gid),'WorkingDirectory='+str(artifact),'RuntimeDirectory='+credential_unit[:-8],'RuntimeDirectoryMode=0700','LoadCredential=cloud-keys:'+str(credentials/'keys.json'),'LoadCredential=proxy-token:'+str(credentials/'proxy-token'),'BindReadOnlyPaths='+str(artifact)+' '+str(runtime)+' '+str(prepare_script)+' '+str(credential_probe),'MemoryMax=64M','CPUQuota=100%']
 credential_result=command('real-systemd-credential-negative',['systemd-run','--quiet','--collect','--wait','--pipe','--unit='+credential_unit]+['--property='+value for value in credential_properties]+[node,credential_probe,prepare_script,artifact],timeout=45)
 credential_evidence=json.loads(credential_result.stdout);expect(credential_evidence['event'],'cloud_systemd_credentials_pass','actual credential negative matrix');record('credentials-negative-pass',matrixChecks=credential_evidence['checks'],actualUid=credential_evidence['uid'],strictLoaderUnchanged=credential_evidence['strictLoaderUnchanged'],sourceBytesUnchanged=credential_evidence['sourceBytesUnchanged'])
 start_app();initial_state=unit_wait_ready();expect(int(initial_state['MainPID'])>0,True,'real unit PID');group=sample_cgroup(initial_state);expect(group.get('memory.max'),str(768*1048576),'kernel memory limit');expect(group.get('memory.swap.max'),'0','kernel swap disabled');expect(group.get('pids.max'),'64','kernel tasks bound');record('real-cgroup',properties=initial_state,kernel=group)
 units.append(proxy_unit);command('start-'+proxy_unit,['systemd-run','--quiet','--collect','--unit='+proxy_unit]+['--property='+value for value in proxy_properties]+[node,'--max-old-space-size=32','--max-semi-space-size=4',proxy_launcher]);expect(ready(),True,'real HTTPS proxy ready')
 page=request('/');expect(page['status'],200,'real HTTPS page');expect(b'Eremite' in page['body'],True,'Cloud page body');expect(page['headers'].get('Strict-Transport-Security'),'max-age=31536000','HTTPS HSTS');expect(page['headers'].get('X-Content-Type-Options'),'nosniff','HTTPS nosniff');expect(page['headers'].get('Referrer-Policy'),'no-referrer','HTTPS no-referrer');expect('Server' in page['headers'],False,'proxy Server signature removed');expect('no-store' in page['headers'].get('Cache-Control',''),True,'page not cached');expect(request('/api/session')['status'],401,'HTTPS session requires identity')
 direct=http.client.HTTPConnection('127.0.0.1',app_port,timeout=3);direct.request('GET','/api/session');untrusted=direct.getresponse();expect(untrusted.status,401,'direct app lacks proxy authority');untrusted.read();direct.close()
 cookie,csrf=login();headers=app_proxy_headers(cookie,csrf);expect(request('/api/session',headers=headers)['status'],200,'HTTPS authenticated session')
 spoof={**headers,'Forwarded':'for=198.51.100.7','X-Forwarded-For':'198.51.100.7, 203.0.113.8','X-Forwarded-Host':'attacker.example','X-Forwarded-Proto':'http','X-Forwarded-Port':'80','X-Forwarded-Anything':'blocked','X-Real-IP':'198.51.100.7','True-Client-IP':'198.51.100.7','Cf-Connecting-Ip':'198.51.100.7','X-Eremite-Proxy-Token':'0'*64}
 expect(request('/api/session',headers=spoof)['status'],200,'all untrusted proxy headers replaced')
 wrong=request('/api/auth/login','POST',{'login':'unknown-'+uuid.uuid4().hex,'password':'synthetic-invalid-'+uuid.uuid4().hex},headers=spoof);expect(wrong['status'],401,'wrong synthetic password')
 observed=inspect('inspect-proxy-ip');expect(observed['ipFailures'],1,'rate limiter records actual socket peer');expect(observed['foreignKeys'],1,'operational FK enabled');expect(observed['foreignKeyErrors'],0,'real FKs valid')
 denied=request('/api/core/projects/create','POST',{'name':'must-not-write'},headers={**headers,'Origin':'https://attacker.example'});expect(denied['status'],403,'foreign origin denied');expect(inspect('inspect-no-origin-write')['projects'],0,'foreign request writes nothing')
 project=request('/api/core/projects/create','POST',{'name':'Synthetic self-host project'},headers=headers);expect(project['status'],200,'core Project write through HTTPS')
 upload=request('/api/files/upload','POST',b'version 1',headers={**headers,'Content-Type':'application/octet-stream','Content-Length':'9','Idempotency-Key':str(uuid.uuid4()),'X-Eremite-File-Name':'self-host.txt','X-Eremite-Project-Id':project['json']['id']});expect(upload['status'],200,'real authenticated HTTPS upload')
 target=upload['json'];query=urllib.parse.urlencode({'contentId':target['contentId'],'versionId':target['versionId']});download=request('/api/files/download?'+query,headers=headers);expect(download['status'],200,'HTTPS fixed version download');expect(download['body'],b'version 1','download exact bytes');expect('no-store' in download['headers'].get('Cache-Control',''),True,'private file not cached');expect('Content-Encoding' not in download['headers'],True,'Range payload not transformed');partial=request('/api/files/content?'+query,headers={**headers,'Range':'bytes=2-5'});expect(partial['status'],206,'real HTTPS Range');expect(partial['body'],b'rsio','Range exact bytes')
 command('listen-app',['ss','-ltn','sport','=',':'+str(app_port)]);listeners=subprocess.check_output(['ss','-ltn','sport','=',':'+str(app_port)],env=environment,text=True);expect('127.0.0.1:'+str(app_port) in listeners,True,'App listener loopback');expect('0.0.0.0:'+str(app_port) in listeners,False,'forged HOSTNAME ignored')
 command('app-cannot-write-artifact',['setpriv','--reuid='+str(uid),'--regid='+str(gid),'--clear-groups',node,'-e',"require('node:fs').writeFileSync(process.argv[1],'blocked')",artifact/'untrusted-write'],expected=1);expect((artifact/'untrusted-write').exists(),False,'immutable code not modified')
 command('app-cannot-read-proxy-secret',['setpriv','--reuid='+str(uid),'--regid='+str(gid),'--clear-groups','test','-r',proxy_env],expected=1);command('proxy-cannot-read-data',['setpriv','--reuid='+str(proxy_uid),'--regid='+str(proxy_uid),'--clear-groups','test','-r',data/'cloud.sqlite'],expected=1)
 record('https-business-and-boundaries-pass',checks=checks,realCaddy=True,realHost=True,realSQLite=True,privateCustomCA=True,systemTrustChanged=False)

 samples_before=native_samples();baseline_rss=samples_before[-1]['rss'];stress_start=time.monotonic();stress_end=stress_start+(600 if options.stress else 15);statuses={};metadata=[];metadata_rows=[];sampling_stop=threading.Event();sampling_errors=[]
 def sample_metadata():
  while not sampling_stop.is_set():
   try:
    value=request('/api/core/inbox/list?limit=10',headers=headers,direct=True);metadata.append(value['elapsedMs']);metadata_rows.append({'atMs':int(time.time()*1000),'status':value['status'],'elapsedMs':value['elapsedMs']})
    if value['status']!=200:sampling_errors.append(value['status'])
   except Exception as error:sampling_errors.append(type(error).__name__)
   sampling_stop.wait(.1)
 sampler=threading.Thread(target=sample_metadata);sampler.start();batches=0
 try:
  with concurrent.futures.ThreadPoolExecutor(max_workers=100) as pool:
   while time.monotonic()<stress_end:
    futures=[pool.submit(request,'/api/auth/login','POST',{'login':auth['login'],'password':auth['password']},None,True) for index in range(100)]
    for future in futures:
     value=future.result();statuses[value['status']]=statuses.get(value['status'],0)+1
    batches+=1
 finally:
  sampling_stop.set();sampler.join();(evidence/'metadata-samples.json').write_text(json.dumps(metadata_rows,indent=2))
 elapsed=time.monotonic()-stress_start;measured=[row for row in native_samples() if row['atMs']>=int((time.time()-elapsed)*1000)-1000]
 p95=sorted(metadata)[(len(metadata)*95+99)//100-1] if metadata else None
 measurement={'durationSeconds':elapsed,'requiredTenMinutes':options.stress,'concurrentClients':100,'batches':batches,'statuses':statuses,'nativePeakRunning':max(row['peak'] for row in measured),'nativePeakQueued':max((row['gate'] or {}).get('peakQueued',0) for row in measured),'unadmittedCalls':max(row['unadmitted'] for row in measured),'nativeCallsInWindow':max(row['calls'] for row in measured)-samples_before[-1]['calls'],'baselineRss':baseline_rss,'nativePeakRss':max(row['maxRss'] for row in measured),'metadataSamples':len(metadata),'metadataP95Ms':p95,'metadataRawFile':'metadata-samples.json','kernel':sample_cgroup(unit_state(app_unit)),'artifactSha256':identity['artifactSha256'],'sourceSha256':release}
 record('real-auth-resource-measured',**measurement)
 expect(statuses.get(200,0)>0,True,'actual admitted password work');expect(set(statuses).issubset({200,429}),True,'100 concurrent bounded admission');expect(sampling_errors,[],'business metadata remains available');expect(measurement['nativePeakRunning'],2,'two actual native scrypt callbacks');expect(measurement['unadmittedCalls'],0,'no unadmitted native scrypt');expect(measurement['nativePeakQueued']<=4,True,'bounded admission queue');expect(measurement['nativePeakRss']-baseline_rss<=512*1048576,True,'measured KDF native RSS increment fits512MiB');expect(int(unit_state(app_unit)['MainPID']),int(initial_state['MainPID']),'no hidden process replacement');expect(len(metadata)>0,True,'real metadata timing samples');expect(p95<=300,True,'metadata p95 under auth load300ms');expect(elapsed>=600 if options.stress else elapsed>=15,True,'real requested stress duration');expect(all(row['heapLimitBytes']==159383552 for row in measured),True,'actual V8 limit')
 record('real-auth-resource-window',**measurement)
 # A real partially received request is admitted before SIGTERM. It must finish
 # before Next closes SQLite and the dataset lease; no manual exit hook is used.
 slow_key=str(uuid.uuid4());sent=threading.Event();finish_body=threading.Event();slow_result={}
 def slow_upload():
  connection=http.client.HTTPConnection('127.0.0.1',app_port,timeout=20)
  values={**headers,'Host':'localhost:'+str(tls_port),'Origin':origin,'X-Forwarded-Host':'localhost:'+str(tls_port),'X-Forwarded-Proto':'https','X-Forwarded-Port':str(tls_port),'X-Forwarded-For':'127.0.0.1','X-Eremite-Proxy-Token':token,'Content-Type':'application/octet-stream','Content-Length':'9','Idempotency-Key':slow_key,'X-Eremite-File-Name':'during-stop.txt'}
  if pwa:values['X-Eremite-Client-Release']=release
  try:
   connection.putrequest('POST','/api/files/upload',skip_host=True)
   for name,value in values.items():connection.putheader(name,value)
   connection.endheaders();connection.send(b'ver');sent.set();finish_body.wait(10);connection.send(b'sion 3');response=connection.getresponse();slow_result.update({'status':response.status,'json':json.loads(response.read())})
  except Exception as error:slow_result['error']=type(error).__name__
  finally:connection.close()
 # Observe the live operation through its real SQLite journal, using the
 # separate controlled connection. This never invents request completion.
 before_clean=evidence_count();uploader=threading.Thread(target=slow_upload);uploader.start();expect(sent.wait(5),True,'partial body sent');admitted=False
 for index in range(50):
  for line in metrics.read_text().splitlines():
   row=json.loads(line)
   if row.get('event')=='upload-reader' and row.get('key')==slow_key:admitted=True;break
  if admitted:break
  time.sleep(.1)
 expect(admitted,True,'actual admitted body reader before SIGTERM');stop_result={}
 def stop_app():stop_result['result']=command('graceful-app-stop',['systemctl','stop',app_unit],timeout=60)
 stopper=threading.Thread(target=stop_app);stopper.start();time.sleep(.5);expect(uploader.is_alive(),True,'body still pending while stop drains');finish_body.set();uploader.join(20);stopper.join(60);expect(slow_result.get('status'),200,'in-flight upload confirmed during graceful stop');expect((data/'.eremite-cloud-lease.json').exists(),False,'graceful exit released root lease');expect((data/'cloud.sqlite-wal').exists(),False,'graceful exit closed WAL');expect((data/'cloud.sqlite-shm').exists(),False,'graceful exit closed SHM');expect(evidence_count(),before_clean,'normal shutdown adds no recovery history')
 app_log=journal(app_unit,'journal-graceful-app');expect(b'SIGKILL' in app_log,False,'normal stop used no forced kill');record('graceful-inflight-upload-pass',uploadCommitted=True,leaseReleased=True,sidecarsClosed=True,recoveryHistoryUnchanged=True)
 start_app();unit_wait_ready();slow_target=slow_result['json'];fixed=urllib.parse.urlencode({'contentId':slow_target['contentId'],'versionId':slow_target['versionId']});expect(request('/api/files/download?'+fixed,headers=headers)['body'],b'version 3','graceful result survives actual restart')
 for index in range(2):
  count=evidence_count();command('normal-restart-'+str(index),['systemctl','restart',app_unit],timeout=60);unit_wait_ready();expect(evidence_count(),count,'consecutive clean restart has no recovery growth');expect(request('/api/session',headers=headers)['status'],200,'server session persists restart')
 stop_unit(app_unit,'app-stop-between-independent-cases');start_app();unit_wait_ready();before_kill=int(unit_state(app_unit)['MainPID']);command('app-real-kill',['systemctl','kill','--kill-whom=main','--signal=SIGKILL',app_unit]);time.sleep(2.5);unit_wait_ready();expect(int(unit_state(app_unit)['MainPID'])!=before_kill,True,'systemd actually restarted killed process');expect(request('/api/files/download?'+fixed,headers=headers)['body'],b'version 3','committed bytes survive forced restart');record('systemd-restart-recovery-pass',realSIGKILL=True,newPid=True,committedFileUnchanged=True)

 # Backpressure keeps the real authenticated response active while Caddy drains.
 large=(b'isolated-cloud-deployment-bytes\n'*2300000)[:64*1048576];large_sha=hashlib.sha256(large).hexdigest();large_size=len(large)
 big=request('/api/files/upload','POST',large,headers={**headers,'Content-Type':'application/octet-stream','Content-Length':str(len(large)),'Idempotency-Key':str(uuid.uuid4()),'X-Eremite-File-Name':'streaming-stop.bin'},timeout=60);expect(big['status'],200,'bounded large HTTPS upload');del large
 big_query=urllib.parse.urlencode({'contentId':big['json']['contentId'],'versionId':big['json']['versionId']});download_ready=threading.Event();read_download=threading.Event();download_result={}
 def slow_download():
  connection=http.client.HTTPSConnection('localhost',tls_port,context=ssl.create_default_context(cafile=str(credentials/'ca.crt')),timeout=45)
  try:
   connection.request('GET','/api/files/download?'+big_query,headers=headers);response=connection.getresponse();download_result['status']=response.status;download_ready.set();read_download.wait(10);digest=hashlib.sha256();size=0
   while True:
    block=response.read(65536)
    if not block:break
    digest.update(block);size+=len(block)
   download_result.update({'sha256':digest.hexdigest(),'bytes':size})
  except Exception as error:download_result['error']=type(error).__name__;download_ready.set()
  finally:connection.close()
 reader=threading.Thread(target=slow_download);reader.start();expect(download_ready.wait(10),True,'download headers received');expect(download_result.get('status'),200,'real download started');held=False
 for index in range(50):
  pid=int(unit_state(app_unit)['MainPID'])
  for entry in pathlib.Path('/proc/'+str(pid)+'/fd').iterdir():
   try:
    if os.readlink(entry).endswith('/blobs/'+large_sha):held=True
   except FileNotFoundError:pass
  if held:break
  time.sleep(.1)
 expect(held,True,'real Blob handle remains open under backpressure')
 proxy_stopper=threading.Thread(target=lambda:command('graceful-proxy-stop',['systemctl','stop',proxy_unit],timeout=50));proxy_stopper.start();time.sleep(.5);read_download.set();reader.join(45);proxy_stopper.join(50);expect(download_result.get('bytes'),large_size,'Caddy drain returns complete body');expect(download_result.get('sha256'),large_sha,'Caddy drain preserves SHA256');record('caddy-graceful-stream-pass',actualBodyBytes=large_size,sha256=large_sha,realOpenBlobBeforeStop=True,completeBodyAfterSIGTERM=True)
 stop_unit(app_unit,'app-stop-before-compatibility');expect((data/'.eremite-cloud-lease.json').exists(),False,'closed before compatibility fixture');source_hash=hashlib.sha256((data/'cloud.sqlite').read_bytes()).hexdigest();bad=fixtures/'bad-schema';shutil.copytree(data,bad,symlinks=False)
 for current,dirs,files in os.walk(bad):
  current=pathlib.Path(current);os.chown(current,uid,gid);current.chmod(0o700)
  for name in files:os.chown(current/name,uid,gid);(current/name).chmod(0o600)
 corrupt=qa/'corrupt-fixture.mjs';corrupt.write_text("import {DatabaseSync} from 'node:sqlite';const db=new DatabaseSync(process.argv[2]);try{db.exec('PRAGMA foreign_keys=ON');db.prepare('UPDATE cloud_schema_migrations SET checksum=? WHERE version=(SELECT MAX(version) FROM cloud_schema_migrations)').run('0'.repeat(64));}finally{db.close();}");command('synthetic-wrong-ledger',[node,corrupt,bad/'cloud.sqlite'])
 bad_port=free_port();bad_env=credentials/'bad-app.env';bad_env.write_text(app_env.read_text().replace(str(data),str(bad)).replace('PORT='+str(app_port),'PORT='+str(bad_port)));bad_env.chmod(0o600);bad_unit='eremite-cloud-bad-qa-'+uuid.uuid4().hex+'.service';bad_properties=[value.replace(str(data),str(bad)).replace(str(app_env),str(bad_env)).replace(credential_runtime,bad_unit[:-8]) for value in app_properties if not value.startswith('Restart=')]+['Restart=no'];units.append(bad_unit)
 blocked=command('wrong-migration-start',['systemd-run','--quiet','--collect','--unit='+bad_unit]+['--property='+value for value in bad_properties]+[node,'--max-old-space-size=128','--max-semi-space-size=8',artifact/'server.js'],expected=None)
 time.sleep(.5);bad_log=journal(bad_unit,'journal-wrong-migration');expect(b'cloud_migration_identity_mismatch' in bad_log,True,'wrong migration rejected before listen');sock=socket.socket();sock.settimeout(1);expect(sock.connect_ex(('127.0.0.1',bad_port))!=0,True,'wrong migration never listens');sock.close();expect(hashlib.sha256((data/'cloud.sqlite').read_bytes()).hexdigest(),source_hash,'original synthetic DB unchanged');record('compatibility-failure-pass',realWrongLedger=True,neverListened=True,sourceDatabaseUnchanged=True)
 verify=qa/'verify-final.mjs';verify.write_text("import {pathToFileURL} from 'node:url';const {verifyCloudArtifact}=await import(pathToFileURL(process.argv[2]+'/scripts/cloud-start.mjs'));const v=verifyCloudArtifact(process.argv[2]);console.log(JSON.stringify({artifactSha256:v.artifactSha256,sourceSha256:v.sourceSha256}));");verified=json.loads(command('artifact-unchanged',[node,verify,artifact]).stdout);expect(verified['artifactSha256'],identity['artifactSha256'],'read-only artifact bytes unchanged')
 record('cloud-deployment-pass',checks=checks,realSystemd=True,realCaddy=True,realHost=True,realSQLite=True,nonRootUid=uid,resourceStressTenMinutes=options.stress,realLinux=True,iPhone='NOT VERIFIED',publicOriginCertificateRenewal='NOT VERIFIED',independentFailureDomain='NOT VERIFIED',physicalPowerLoss='NOT VERIFIED')
except Exception as error:
 failure=error;record('cloud-deployment-fail',errorType=type(error).__name__,message=str(error)[:1000])
finally:
 for unit in dict.fromkeys(reversed(units)):
  try:stop_unit(unit,'cleanup-'+unit)
  except Exception as cleanup:record('unit-cleanup-failure',unit=unit,errorType=type(cleanup).__name__)
  try:journal(unit,'final-journal-'+unit)
  except Exception as journal_error:record('journal-capture-failure',unit=unit,errorType=type(journal_error).__name__)
 remaining=[]
 for unit in set(units):
  if subprocess.run(['systemctl','is-active','--quiet',unit],env=environment).returncode==0:remaining.append(unit)
 record('cleanup-complete',activeOwnedUnits=remaining,systemUsersCreated=False,systemTrustChanged=False,productionDeployed=False,fixturesPreserved=True)
 if remaining and failure is None:failure=RuntimeError('owned test unit still active')
if failure is not None:raise failure
