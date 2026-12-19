import pathlib,subprocess,os,socket,json,hashlib,tarfile,bcrypt,time,uuid,sys,shutil
import argparse,tempfile
parser=argparse.ArgumentParser()
for name in ['source','artifact','node','restic-binary','rest-server-binary','evidence-dir']:parser.add_argument('--'+name,required=True)
options=parser.parse_args()
if os.geteuid()!=0:raise RuntimeError('Linux root controller required; clients and server are nonroot')
e=pathlib.Path(options.evidence_dir).resolve();e.mkdir(mode=0o700,exist_ok=False)
base=pathlib.Path(tempfile.mkdtemp(prefix='eremite-cloud-p5-remote-',dir='/var/tmp'));base.chmod(0o711)
tools=base/'tools';tools.mkdir(mode=0o755);label='isolated'
for supplied,name,digest in [(options.restic_binary,'restic-0.19.1','20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639'),(options.rest_server_binary,'rest-server-0.14.0','ec4fa7c3472bdc1cde6bfa994d1ee3344bb6e9dc3d9c10c8ff5316e3e77af6fd')]:
 candidate=pathlib.Path(supplied).resolve();assert hashlib.sha256(candidate.read_bytes()).hexdigest()==digest
 shutil.copyfile(candidate,tools/name);(tools/name).chmod(0o755)
node=base/'node/bin';node.mkdir(parents=True,mode=0o755);shutil.copyfile(options.node,node/'node');(node/'node').chmod(0o755)
source=pathlib.Path(options.source).resolve();local_source=base/'source';local_source.mkdir(mode=0o755)
for name in ['tests/cloud-p5-remote.test.mjs','tests/cloud-restic-fixture.mjs','tests/cloud-restic-host-fixture.mjs','scripts/cloud-start.mjs','src/platform/runtime/target.mjs']:
 dst=local_source/name;dst.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(source/name,dst)
shutil.copytree(pathlib.Path(options.artifact).resolve(),local_source/'.next-cloud')
qa=base/('remote-'+label);qa.mkdir(mode=0o711);server=qa/'server';server.mkdir(mode=0o700);os.chown(server,33,33)
client=qa/'client';client.mkdir(mode=0o700);os.chown(client,61031,61031);logs=e/('remote-'+label);logs.mkdir(mode=0o700)
# Public source/artifact bytes only. Generated credentials stay outside source.
for folder in [base/'source']:
 for parent,dirs,files in os.walk(folder):
  pathlib.Path(parent).chmod(0o755)
  for name in files:
   p=pathlib.Path(parent)/name
   if not p.is_symlink():p.chmod(0o644)
sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close()
password=os.urandom(32).hex();(server/'htpasswd').write_text('backup:'+bcrypt.hashpw(password.encode(),bcrypt.gensalt()).decode()+'\n')
key=server/'tls.key';cert=server/'tls.crt'
certgen=subprocess.run(['openssl','req','-newkey','rsa:2048','-nodes','-x509','-days','2','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',str(key),'-out',str(cert)],capture_output=True,timeout=30);assert certgen.returncode==0
for p in [server/'htpasswd',key,cert]:p.chmod(0o600);os.chown(p,33,33)
storage=server/'storage';storage.mkdir(mode=0o700);os.chown(storage,33,33)
maintenance=server/'maintenance';maintenance.mkdir(mode=0o700);(maintenance/'authority.txt').write_text('independent maintenance canary');(maintenance/'authority.txt').chmod(0o600)
repoFile=client/'repository-url';repoFile.write_text('rest:' + 'https://' + 'backup:' + password + '@127.0.0.1:'+str(port)+'/backup/synthetic/');repoFile.chmod(0o600);os.chown(repoFile,61031,61031)
ca=client/'ca.crt';shutil.copyfile(cert,ca);ca.chmod(0o600);os.chown(ca,61031,61031)
profile=client/'profile.json';profile.write_text(json.dumps({'formatVersion':1,'backend':'rest-append-only','repositoryFile':str(repoFile),'caFile':str(ca),'passwordFile':'/will/be/overridden','executable':str(tools/'restic-0.19.1'),'executableSha256':'20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639','role':'transfer'}));profile.chmod(0o600);os.chown(profile,61031,61031)
job=client/'job.json';job.write_text(json.dumps({'artifact':str(base/'source/.next-cloud'),'restic':str(tools/'restic-0.19.1'),'repositoryFile':str(repoFile),'caFile':str(ca),'profileFile':str(profile),'storageDirectory':str(storage),'maintenanceCanary':str(maintenance),'resultFile':str(client/'result.json')}));job.chmod(0o600);os.chown(job,61031,61031)
server_args=[str(tools/'rest-server-0.14.0'),'--append-only','--private-repos','--tls','--tls-min-ver','1.3','--tls-cert',str(cert),'--tls-key',str(key),'--htpasswd-file',str(server/'htpasswd'),'--path',str(storage),'--listen','127.0.0.1:'+str(port),'--max-size','268435456']
def seal_storage():return {str(p.relative_to(storage)):hashlib.sha256(p.read_bytes()).hexdigest() for p in storage.rglob('*') if p.is_file() and '/locks/' not in str(p)}
start=time.time();server_log=(logs/'server.log').open('xb');proc=subprocess.Popen(server_args,user=33,group=33,extra_groups=[],cwd=server,env={'PATH':'/usr/bin:/bin','GOMAXPROCS':'2'},stdout=server_log,stderr=subprocess.STDOUT)
try:
 for attempt in range(100):
  try:test=socket.create_connection(('127.0.0.1',port),timeout=.1);test.close();break
  except OSError:
   if proc.poll() is not None:raise RuntimeError('rest-server exited')
   time.sleep(.05)
 before={};out_path=logs/'client.stdout.log';err_path=logs/'client.stderr.log'
 with out_path.open('xb') as out,err_path.open('xb') as err:
  child=subprocess.Popen([str(base/'node/bin/node'),str(base/'source/tests/cloud-p5-remote.test.mjs'),str(job)],user=61031,group=61031,extra_groups=[],cwd=client,env={'PATH':'/usr/bin:/bin','HOME':str(client),'TMPDIR':str(client),'TMP':str(client),'TEMP':str(client)},stdout=subprocess.PIPE,stderr=err)
  for line in iter(child.stdout.readline,b''):
   out.write(line);out.flush()
   try:row=json.loads(line)
   except:continue
   if row.get('event')=='trusted-point':
    before=seal_storage();(logs/'independent-trusted-point.json').write_text(json.dumps({'receipt':row,'immutableInventory':before,'controllerUid':0,'clientUid':61031,'storageUid':33},indent=2))
   if row.get('event')=='primary-destroyed':
    after=seal_storage();assert all(after.get(name)==sha for name,sha in before.items());(logs/'attack-preservation.json').write_text(json.dumps({'trustedObjects':len(before),'allOriginalObjectBytesPreserved':True,'independentControllerObserved':True},indent=2))
  result=child.wait(timeout=300)
 if (client/'result.json').exists():shutil.copyfile(client/'result.json',logs/'result.json')
 leaks=[str(p) for p in logs.rglob('*') if p.is_file() and password.encode() in p.read_bytes()]
 record={'command':['node','tests/cloud-p5-remote.test.mjs','<private-job-file>'],'exitCode':result,'durationMs':round((time.time()-start)*1000),'clientUid':61031,'storageUid':33,'nativeTLS':True,'secretLeaks':leaks,'sameWSLHost':True,'independentProductionFailureDomain':'BLOCKER','qaRoot':str(qa)}
 (logs/'controller.json').write_text(json.dumps(record,indent=2));print(json.dumps(record),flush=True);assert not leaks
 if result:print(err_path.read_text()[-3500:]);print(out_path.read_text()[-3500:])
 sys.exit(result)
finally:
 proc.terminate()
 try:proc.wait(timeout=5)
 except subprocess.TimeoutExpired:proc.kill();proc.wait()
 server_log.close()
