import argparse,pathlib,subprocess,shutil,json,os,uuid,socket,time,http.client,ssl,hashlib,signal
parser=argparse.ArgumentParser()
for name in ['artifact','node','caddy','rest-server','templates','evidence-dir']:parser.add_argument('--'+name,required=True)
options=parser.parse_args();evidence=pathlib.Path(options.evidence_dir).resolve();evidence.mkdir(mode=0o700,exist_ok=False)
qa=pathlib.Path('/var/tmp')/('eremite-cloud-p5-security-'+str(uuid.uuid4()));qa.mkdir(mode=0o711)
templates=pathlib.Path(options.templates).resolve();artifact=qa/'artifact';shutil.copytree(options.artifact,artifact)
uid,gid,proxy_uid=65534,65534,33;checks=0;records=[];units=[];secrets=[]
def expect(value,expected,label):
 global checks
 if value!=expected:raise AssertionError(label+' actual='+str(value)+' expected='+str(expected))
 checks+=1
def safe(raw):
 for value in secrets:raw=raw.replace(value.encode(),b'[REDACTED_SYNTHETIC_SECRET]')
 return raw
def run(label,args,expected=0,env=None,timeout=45,input=None):
 start=time.monotonic();result=subprocess.run([str(value) for value in args],input=input,capture_output=True,env=env or {'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'},cwd=qa,timeout=timeout)
 raw=result.stdout+result.stderr;(evidence/(str(len(records)).zfill(3)+'-'+label+'.log')).write_bytes(safe(raw));records.append({'command':label,'argv':[str(value) for value in args],'exitCode':result.returncode,'elapsedMs':round((time.monotonic()-start)*1000),'rawSha256':hashlib.sha256(raw).hexdigest(),'redacted':safe(raw)!=raw})
 print(json.dumps(records[-1]),flush=True)
 if expected is not None:expect(result.returncode,expected,label)
 return result
def set_modes(root,owner,group,directory_mode,file_mode):
 for folder,dirs,files in os.walk(root):
  folder=pathlib.Path(folder);os.chown(folder,owner,group);folder.chmod(directory_mode)
  for name in files:
   file=folder/name;assert not file.is_symlink();os.chown(file,owner,group);file.chmod(file_mode)
set_modes(artifact,0,gid,0o750,0o640)
runtime=qa/'runtime';runtime.mkdir(mode=0o755);node=runtime/'node';shutil.copyfile(options.node,node);node.chmod(0o755)
data=qa/'data';data.mkdir(mode=0o700);os.chown(data,uid,gid)
proxy_helper=qa/'start-proxy.mjs';shutil.copyfile(templates/'start-proxy.mjs',proxy_helper);proxy_helper.chmod(0o644)
private=qa/'private';private.mkdir(mode=0o700)
token=os.urandom(32).hex();secrets.append(token);(private/'proxy-token').write_text(token);(private/'proxy-token').chmod(0o600)
probe=qa/'admission.mjs';probe.write_text("import {pathToFileURL} from 'node:url';const {validateDeployment}=await import(pathToFileURL(process.argv[2]));try{console.log(JSON.stringify(validateDeployment({artifactRoot:process.argv[3]})));}catch(error){console.error(JSON.stringify({code:error.code??'admission_failed'}));process.exitCode=1;}");probe.chmod(0o644)
env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8','EREMITE_RUNTIME_TARGET':'cloud','EREMITE_DATA_DIR':str(data),'EREMITE_DATASET_ID':str(uuid.uuid4()),'PUBLIC_ORIGIN':'https://localhost:8443','PORT':'3000'}
admission=['setpriv','--reuid='+str(uid),'--regid='+str(gid),'--clear-groups',node,probe,artifact/'cloud/deploy/validate-deployment.mjs',artifact]
common=['Type=exec','NoNewPrivileges=true','CapabilityBoundingSet=','AmbientCapabilities=','ProtectSystem=strict','ProtectHome=true','PrivateTmp=true','PrivateDevices=true','ProtectKernelTunables=true','ProtectKernelModules=true','ProtectControlGroups=true','RestrictNamespaces=true','RestrictSUIDSGID=true','LockPersonality=true','SystemCallArchitectures=native','MemoryMax=128M','MemorySwapMax=0','TasksMax=64','UMask=0077','KillMode=control-group','TimeoutStopSec=15','SuccessExitStatus=130 143','StandardOutput=journal','StandardError=journal','BindReadOnlyPaths='+str(qa)]
def transient(label,args,properties,expected=0,wait=True):
 name='eremite-p5-'+label+'-'+uuid.uuid4().hex+'.service';units.append(name)
 command=['systemd-run','--quiet','--collect','--unit='+name]+(['--wait','--pipe'] if wait else [])+['--property='+prop for prop in common+properties]+[str(value) for value in args]
 result=run(label,command,expected=expected);return name,result
success=False
try:
 admitted=run('admission-valid',admission,env=env);value=json.loads(admitted.stdout);expect(value['databaseOpened'],False,'admission never opens database');expect(value['credentialsRead'],False,'admission never reads secrets')
 run('admission-http-origin',admission,expected=1,env={**env,'PUBLIC_ORIGIN':'http://localhost:8443'});run('admission-privileged-port',admission,expected=1,env={**env,'PORT':'80'})
 data.chmod(0o755);run('admission-public-data-root',admission,expected=1,env=env);data.chmod(0o700)
 original_mode=(artifact/'server.js').stat().st_mode&0o777;(artifact/'server.js').chmod(0o666);run('admission-writable-program',admission,expected=1,env=env);(artifact/'server.js').chmod(original_mode)
 expect(list(data.iterdir()),[],'preflight failure never creates database or files')
 # Real systemd ExecStartPre failure must prevent the main command from running.
 marker=qa/'must-not-start'
 _,refused=transient('failed-preflight',['/usr/bin/printf','P5_MAIN_MUST_NOT_EXECUTE'],['User='+str(uid),'Group='+str(gid),'Environment=EREMITE_DATA_DIR='+str(data)+' PUBLIC_ORIGIN=http://localhost:8443 PORT=3000','ExecStartPre='+str(node)+' '+str(probe)+' '+str(artifact/'cloud/deploy/validate-deployment.mjs')+' '+str(artifact)],expected=1);expect(b'cloud_deployment_origin_invalid' in refused.stdout+refused.stderr,True,'actual deployment validator refused systemd startup');expect(b'P5_MAIN_MUST_NOT_EXECUTE' in refused.stdout,False,'failed admission prevents ExecStart')
 # The actual logger is exercised with a token divided across native stream writes.
 log_probe=qa/'log-probe.mjs';log_probe.write_text("import {PassThrough} from 'node:stream';import {pathToFileURL} from 'node:url';const {redactedProxyLog,readProxyCredential}=await import(pathToFileURL(process.argv[2]));const token=readProxyCredential(),stream=new PassThrough();redactedProxyLog(stream,process.stdout,token);stream.write(token.slice(0,17));stream.write(token.slice(17)+'\\n');stream.end('safe-log\\n');");log_probe.chmod(0o644)
 prop=['User='+str(proxy_uid),'Group='+str(proxy_uid),'LoadCredential=proxy-token:'+str(private/'proxy-token')]
 _,logged=transient('log-redaction',[node,log_probe,proxy_helper],prop);expect(token.encode() in logged.stdout,False,'split credential absent from logs');expect(b'[REDACTED_PROXY_TOKEN]' in logged.stdout,True,'split credential redacted');expect(b'safe-log' in logged.stdout,True,'ordinary diagnostics retained')
 _,missing=transient('missing-credential',[node,log_probe,proxy_helper],['User='+str(proxy_uid),'Group='+str(proxy_uid)],expected=1)
 # Root-only files remain inaccessible to the app and proxy UIDs.
 for actor in [uid,proxy_uid]:run('secret-denied-'+str(actor),['setpriv','--reuid='+str(actor),'--regid='+str(actor),'--clear-groups','test','-r',private/'proxy-token'],expected=1)
 proxy=qa/'proxy';proxy.mkdir(mode=0o750);os.chown(proxy,0,proxy_uid);state=qa/'proxy-state';state.mkdir(mode=0o700);os.chown(state,proxy_uid,proxy_uid)
 caddy=proxy/'caddy';shutil.copyfile(options.caddy,caddy);caddy.chmod(0o750);os.chown(caddy,0,proxy_uid)
 cert=private/'cert.pem';key=private/'key.pem';run('qa-tls',['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',key,'-out',cert]);key.chmod(0o600);cert.chmod(0o600)
 sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close()
 config=proxy/'Caddyfile';config.write_text('{\n admin off\n persist_config off\n auto_https off\n skip_install_trust\n}\nhttps://localhost:'+str(port)+' {\n bind 127.0.0.1\n tls {$CADDY_TLS_CERT} {$CADDY_TLS_KEY}\n header X-Eremite-QA proxy-running\n reverse_proxy 127.0.0.1:1 {\n header_up X-Eremite-Proxy-Token {$EREMITE_PROXY_TOKEN}\n }\n}\n');config.chmod(0o640);os.chown(config,0,proxy_uid)
 proxy_probe=qa/'proxy-probe.mjs';proxy_probe.write_text("import {pathToFileURL} from 'node:url';const {startProxy}=await import(pathToFileURL(process.argv[2]));try{process.exitCode=(await startProxy({executable:process.argv[3],configuration:process.argv[4]})).exitCode;}catch(error){console.error(JSON.stringify({code:error.code??'proxy_failed'}));process.exitCode=1;}");proxy_probe.chmod(0o644)
 # Systemd credential paths are known from the selected unique unit name.
 name='eremite-p5-proxy-'+uuid.uuid4().hex+'.service';units.append(name);props=common+prop+['Restart=on-failure','RestartSec=1','LoadCredential=tls-cert:'+str(cert),'LoadCredential=tls-key:'+str(key),'Environment=EREMITE_PUBLIC_HOST=localhost:'+str(port)+' XDG_DATA_HOME='+str(state)+' XDG_CONFIG_HOME='+str(state)+' CADDY_TLS_CERT=/run/credentials/'+name+'/tls-cert CADDY_TLS_KEY=/run/credentials/'+name+'/tls-key','BindPaths='+str(state),'ReadWritePaths='+str(state)]
 run('proxy-actual-start',['systemd-run','--quiet','--collect','--unit='+name]+['--property='+value for value in props]+[node,proxy_probe,proxy_helper,caddy,config])
 deadline=time.monotonic()+20;response=None
 while time.monotonic()<deadline:
  try:
   connection=http.client.HTTPSConnection('localhost',port,context=ssl.create_default_context(cafile=str(cert)),timeout=2);connection.request('GET','/');response=connection.getresponse();body=response.read();headers={key.lower():value for key,value in response.getheaders()};connection.close();break
  except (OSError,TimeoutError):time.sleep(.1)
 expect(response.status if response else None,502,'actual fixed Caddy handles TLS and bounded unavailable upstream');expect(headers.get('x-eremite-qa'),'proxy-running','actual proxy response')
 state_result=run('proxy-unit-properties',['systemctl','show',name,'-p','MainPID','-p','User','-p','NoNewPrivileges','-p','CapabilityBoundingSet','-p','MemoryMax','-p','MemorySwapMax']);properties=dict(line.split('=',1) for line in state_result.stdout.decode().splitlines());expect(properties['User'],str(proxy_uid),'proxy actual nonroot UID');expect(properties['NoNewPrivileges'],'yes','proxy cannot gain privilege');expect(properties['CapabilityBoundingSet'],'','proxy high test port needs no capability')
 # Kill only the verified Go child, preserving the Node wrapper so its exit
 # mapping must cause systemd Restart=on-failure rather than accepted 130.
 wrapper_pid=int(properties['MainPID']);child_file=pathlib.Path('/proc')/str(wrapper_pid)/'task'/str(wrapper_pid)/'children';candidate_pids=[int(value) for value in child_file.read_text().split()];caddy_pids=[]
 for candidate in candidate_pids:
  try:
   if os.readlink('/proc/'+str(candidate)+'/exe')==str(caddy):caddy_pids.append(candidate)
  except FileNotFoundError:pass
 expect(len(caddy_pids),1,'only the actual verified Go child selected for fault');expect(pathlib.Path('/proc/'+str(caddy_pids[0])).stat().st_uid,proxy_uid,'fault target belongs to proxy UID')
 os.kill(caddy_pids[0],signal.SIGKILL);replacement=None;deadline=time.monotonic()+20
 while time.monotonic()<deadline:
  observed=subprocess.run(['systemctl','show',name,'-p','MainPID','-p','NRestarts'],capture_output=True,text=True);values=dict(line.split('=',1) for line in observed.stdout.splitlines() if '=' in line);next_pid=int(values.get('MainPID','0'))
  if next_pid>0 and next_pid!=wrapper_pid:
   try:
    check=http.client.HTTPSConnection('localhost',port,context=ssl.create_default_context(cafile=str(cert)),timeout=2);check.request('GET','/');res=check.getresponse();res.read();check.close()
    if res.status==502:replacement=values;break
   except (OSError,TimeoutError):pass
  time.sleep(.1)
 expect(replacement is not None,True,'unexpected Go SIGKILL causes systemd wrapper and proxy restart');expect(int(replacement['NRestarts'])>=1,True,'kernel service restart recorded')
 records.append({'event':'real-caddy-child-sigkill-restart','oldWrapperPid':wrapper_pid,'killedGoPid':caddy_pids[0],'newWrapperPid':int(replacement['MainPID']),'nRestarts':int(replacement['NRestarts']),'realUnexpectedSignal':'SIGKILL'});print(json.dumps(records[-1]),flush=True)
 run('proxy-stop',['systemctl','stop',name]);journal=run('proxy-journal',['journalctl','--no-pager','--output=cat','-u',name]);expect(token.encode() in journal.stdout,False,'actual proxy journal contains no token');expect(b'status=1/FAILURE' in journal.stdout,True,'wrapper exposes unexpected child signal as failure')
 # Render deployment templates for native systemd syntax validation only.
 rendered=qa/'units';rendered.mkdir(mode=0o700);names=['eremite-cloud.service','eremite-caddy.service','eremite-rest-server.service','eremite-cloud-remote-transfer.service']
 for filename in names:
  text=(templates/filename).read_text().replace('/opt/eremite-cloud/node-v24.23.0/bin/node',str(node)).replace('/opt/eremite-cloud/releases/RELEASE_ID',str(artifact)).replace('/opt/eremite-cloud/caddy-2.11.7',str(caddy)).replace('/opt/eremite-backup/rest-server-0.14.0',options.rest_server).replace('User=eremite-cloud','User='+str(uid)).replace('Group=eremite-cloud','Group='+str(gid)).replace('User=eremite-caddy','User='+str(proxy_uid)).replace('Group=eremite-caddy','Group='+str(proxy_uid)).replace('User=eremite-rest-server','User='+str(proxy_uid)).replace('Group=eremite-rest-server','Group='+str(proxy_uid))
  (rendered/filename).write_text(text)
 run('unit-template-verify',['systemd-analyze','verify',*[rendered/name for name in names]])
 success=True
finally:
 for unit in units:run('cleanup-'+unit,['systemctl','stop',unit],expected=None)
 result={'event':'cloud_p5_deployment_pass' if success else 'cloud_p5_deployment_failed','checks':checks,'records':records,'qaRoot':str(qa),'artifact':json.loads((artifact/'build-info.json').read_text()),'realSystemd':True,'realNonrootCaddy':success,'systemTrustModified':False,'publicServiceDeployed':False,'productionReady':False,'secretFilesIncluded':False,'faultDomain':'same WSL host; independent production host NOT VERIFIED'}
 (evidence/'result.json').write_text(json.dumps(result,indent=2));print(json.dumps({key:result[key] for key in ['event','checks','qaRoot','productionReady']}),flush=True)
