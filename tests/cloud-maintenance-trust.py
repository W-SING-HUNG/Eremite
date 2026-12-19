"""Real isolated three-UID trusted-maintenance acceptance controller.
Only new synthetic roots, real SQLite/restic/rest-server/Host/kernel permissions.
"""
import argparse,bcrypt,datetime,hashlib,json,math,os,pathlib,select,shutil,signal,socket,sqlite3,stat,subprocess,sys,tempfile,threading,time,uuid
p=argparse.ArgumentParser()
for name in ['source','artifact','node','restic-binary','rest-server-binary','evidence-dir']:p.add_argument('--'+name,required=True)
a=p.parse_args();assert os.geteuid()==0 and sys.platform=='linux'
T,S,M=61301,61302,61303;GIB=1073741824;RESTIC_SHA='20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639';SERVER_SHA='ec4fa7c3472bdc1cde6bfa994d1ee3344bb6e9dc3d9c10c8ff5316e3e77af6fd'
e=pathlib.Path(a.evidence_dir).resolve();assert not e.exists();e.mkdir(parents=True,mode=0o700)
base=pathlib.Path(tempfile.mkdtemp(prefix='eremite-cloud-p5-trust-',dir='/var/tmp'));base.chmod(0o711)
checks=0;records=[];actors=set();stop=threading.Event();aborted=[];server_proc=None;server_log=None;authority=None;current_anchor=None;seed_completed=False;permission_cases_completed=False;restored_host_verified=False;expiry_test_completed=False;native_prune_kill_completed=False;finalizer_race_completed=False

def sha(file):return hashlib.sha256(pathlib.Path(file).read_bytes()).hexdigest()
def write(file,value,uid=0,gid=0,mode=0o600):
 file=pathlib.Path(file);assert not file.exists();file.write_text(json.dumps(value,indent=2) if not isinstance(value,str) else value);os.chown(file,uid,gid);file.chmod(mode);return file

def check(condition,label):
 global checks
 assert condition,label;checks+=1

def plain(file):
 file=pathlib.Path(file);st=file.lstat();assert not file.is_symlink() and (stat.S_ISDIR(st.st_mode) or stat.S_ISREG(st.st_mode) and st.st_nlink==1);return st

def owned_tree(root,uid,gid,dm=0o700,fm=0o600):
 root=pathlib.Path(root);assert root.resolve()==root and base in root.parents
 for directory,dirs,files in os.walk(root,followlinks=False):
  directory=pathlib.Path(directory);plain(directory);os.chown(directory,uid,gid);directory.chmod(dm)
  for name in files:
   file=directory/name;st=plain(file);assert stat.S_ISREG(st.st_mode);os.chown(file,uid,gid);file.chmod(fm)
  for name in dirs:assert not (directory/name).is_symlink()

def resources():
 rows=[]
 for label,path in [('C','/mnt/c'),('D','/mnt/d'),('native',str(base))]:
  v=os.statvfs(path);total=v.f_blocks*v.f_frsize;available=v.f_bavail*v.f_frsize;floor=max((1 if label=='native' else 10)*GIB,math.ceil(total*.1))+2*GIB;rows.append({'volume':label,'availableBytes':available,'floorBytes':floor});
 return rows

def guard():
 with (e/'resources.jsonl').open('x') as f:
  while not stop.wait(1):
   rows=resources();f.write(json.dumps({'atMs':round(time.time()*1000),'volumes':rows})+'\n');f.flush()
   if any(x['availableBytes']<x['floorBytes'] for x in rows):
    aborted.append('disk_safety_floor');
    for child in list(actors):
     if child.poll() is None:
      try:os.killpg(child.pid,signal.SIGTERM)
      except ProcessLookupError:pass
    return

def clean_env(home):return {'PATH':'/usr/bin:/bin','HOME':str(home),'TMPDIR':str(home),'TMP':str(home),'TEMP':str(home),'LANG':'C.UTF-8','NEXT_TELEMETRY_DISABLED':'1','GOMAXPROCS':'2'}

def command(label,args,uid=M,cwd=None,expect=0,timeout=900,env=None):
 assert not aborted;out=e/(label+'.stdout.log');err=e/(label+'.stderr.log');assert not out.exists() and not err.exists();started=time.monotonic();home=cwd or (troot if uid==T else mroot);kwargs={'cwd':str(home),'env':env or clean_env(home),'start_new_session':True,'user':uid,'group':uid,'extra_groups':[]}
 with out.open('xb') as stdout,err.open('xb') as stderr:
  actual_args=['/usr/bin/setpriv','--no-new-privs','--',*[str(x) for x in args]];child=subprocess.Popen(actual_args,stdout=stdout,stderr=stderr,**kwargs);actors.add(child);timed_out=False
  try:code=child.wait(timeout=timeout)
  except subprocess.TimeoutExpired:
   timed_out=True;os.killpg(child.pid,signal.SIGKILL);code=child.wait()
  finally:actors.discard(child)
 row={'label':label,'command':actual_args,'uid':uid,'exitCode':code,'elapsedMs':round((time.monotonic()-started)*1000),'stdoutSha256':sha(out),'stderrSha256':sha(err),'timeout':timed_out};records.append(row);(e/'commands.json').write_text(json.dumps(records,indent=2));
 check(not timed_out,'actual command did not exceed unchanged bounded timeout '+label)
 if expect!='any':check(code!=0 if expect=='nonzero' else code==expect,'actual exit '+label)
 values=[]
 for line in out.read_text(errors='replace').splitlines():
  try:values.append(json.loads(line))
  except json.JSONDecodeError:pass
 return {'code':code,'rows':values,'last':values[-1] if values else None,'stdout':out.read_text(errors='replace'),'stderr':err.read_text(errors='replace')}

def job(uid,values):
 root=troot if uid==T else mroot;file=root/('job-'+uuid.uuid4().hex+'.json');return write(file,values,uid,uid)

def worker(label,mode,values,uid=T,expect=0,timeout=900):
 values={'artifact':str(artifact),'restic':str(restic),'repositoryFile':str(trepository if uid==T else mrepository),'caFile':str(tca if uid==T else mca),'privateRoot':str(troot if uid==T else mroot),'stateFile':str(tstate if uid==T else mstate),**values};return command(label,[node,source/'tests/cloud-maintenance-trust.test.mjs',mode,job(uid,values)],uid,expect=expect,timeout=timeout)

def cli(label,verb,*args,configuration=None,uid=M,expect=0):return command(label,[node,artifact/'scripts/cloud-maintenance.mjs',verb,'--configuration',configuration or config,*args],uid,expect=expect)

def local_native(label,args,uid=M,expect=0):return command(label,[restic,'--repo',repo,'--password-file',mpassword,'--no-cache',*args],uid,expect=expect)

def process_uids(uid):
 rows=[]
 for name in os.listdir('/proc'):
  if not name.isdigit():continue
  try:
   text=pathlib.Path('/proc',name,'status').read_text();u=int(next(x for x in text.splitlines() if x.startswith('Uid:')).split()[1])
   if u==uid:rows.append(int(name))
  except (FileNotFoundError,ProcessLookupError):pass
 return rows

def start_server():
 global server_proc,server_log
 assert server_proc is None or server_proc.poll() is not None
 server_log=(e/('server-'+str(len([x for x in e.iterdir() if x.name.startswith('server-')]))+'.log')).open('xb')
 args=[server_binary,'--append-only','--private-repos','--tls','--tls-min-ver','1.3','--tls-cert',cert,'--tls-key',tlskey,'--htpasswd-file',htpasswd,'--path',storage,'--listen','127.0.0.1:'+str(port),'--max-size','268435456']
 server_proc=subprocess.Popen([str(x) for x in args],user=S,group=S,extra_groups=[],cwd=server,env={'PATH':'/usr/bin:/bin','GOMAXPROCS':'2'},stdout=server_log,stderr=subprocess.STDOUT,start_new_session=True,umask=0o077)
 for count in range(200):
  try:sock=socket.create_connection(('127.0.0.1',port),timeout=.1);sock.close();return
  except OSError:
   assert server_proc.poll() is None,'owned rest-server exited';time.sleep(.05)
 raise RuntimeError('owned rest-server did not become ready')

def stop_server():
 global server_proc,server_log
 if server_proc is not None and server_proc.poll() is None:
  server_proc.terminate()
  try:server_proc.wait(timeout=5)
  except subprocess.TimeoutExpired:os.killpg(server_proc.pid,signal.SIGKILL);server_proc.wait(timeout=5)
 if server_log:server_log.close();server_log=None
 check(not process_uids(S),'all dedicated storage UID processes actually stopped')

def ancestors(uid,gid):
 for path in [server,storage,storage/'backup']:
  assert path.resolve()==path and base in path.parents;plain(path);os.chown(path,uid,gid);path.chmod(0o710)

def grant_read():
 owned_tree(repo,S,M,0o750,0o640);ancestors(S,M)

def grant_write(plan,approval,overrun=False):
 stop_server();ancestors(0,M);owned_tree(repo,M,M,0o700,0o600)
 now=round(time.time()*1000);write(window,{'kind':'eremite-cloud-maintenance-window','formatVersion':1,'repositoryId':repository_id,'approvalId':approval['approvalId'],'planSha256':plan['planSha256'],'inventorySha256':plan['inventorySha256'],'issuedAtMs':now,'expiresAtMs':approval['expiresAtMs']+1 if overrun else min(now+300000,approval['expiresAtMs'])},0,M,0o640)
 (e/('switch-'+uuid.uuid4().hex+'.json')).write_text(json.dumps({'event':'real_kernel_maintenance_write_grant','authorityUid':M,'repositoryUid':repo.stat().st_uid,'repositoryMode':oct(repo.stat().st_mode&0o777),'rootWindowUid':window.stat().st_uid,'storageUidProcessCount':len(process_uids(S)),'planSha256':plan['planSha256'],'approvalId':approval['approvalId']},indent=2))

def revoke_write():
 grant_read()
 if window.exists():assert plain(window).st_uid==0;window.unlink()
 start_server()
 (e/('revocation-'+uuid.uuid4().hex+'.json')).write_text(json.dumps({'event':'real_kernel_maintenance_write_revoked','repositoryUid':repo.stat().st_uid,'repositoryMode':oct(repo.stat().st_mode&0o777),'rootWindowAbsent':not window.exists(),'appendOnlyServerStarted':server_proc.poll() is None},indent=2))

def promote(candidate,label):return cli(label,'promote','--candidate-id',candidate['candidateId'],'--confirm-snapshot',candidate['resticSnapshotId'],'--confirm-proof',candidate['proofSha256'])['last']

def verify(point,label):
 result=cli(label,'verify','--backup-id',point['backupId'],'--snapshot-id',point['resticSnapshotId'])['last'];check(isinstance(result,dict) and result.get('resticSnapshotId')==point['resticSnapshotId'] and len(result.get('proofSha256',''))==64,'independent actual restore candidate '+label);return result

def plan_and_approve(label):
 plan=cli(label+'-plan','plan')['last'];check(plan['canExecute'] is True,'clean independent plan can execute');check(plan['protectedSnapshotId']==current_anchor['resticSnapshotId'],'last manual anchor protected');check(current_anchor['resticSnapshotId'] not in plan['deleteSnapshotIds'],'anchor excluded from exact delete IDs')
 cli(label+'-wrong-approval','approve','--plan-id',plan['planId'],'--confirm-plan','0'*64,'--confirm-protected',plan['protectedSnapshotId'],expect='nonzero')
 approval=cli(label+'-approve','approve','--plan-id',plan['planId'],'--confirm-plan',plan['planSha256'],'--confirm-protected',plan['protectedSnapshotId'])['last'];return plan,approval

def phase_start(label,argv,**options):
 file=job(M,{'artifact':str(artifact),'argv':argv,**options});out=e/(label+'.stdout.log');err=e/(label+'.stderr.log');check(not out.exists() and not err.exists(),'new phase evidence destination '+label)
 output=out.open('xb');error=err.open('xb');args=['/usr/bin/setpriv','--no-new-privs','--',str(node),str(source/'tests/cloud-maintenance-trust.test.mjs'),'phase',str(file)]
 child=subprocess.Popen(args,user=M,group=M,extra_groups=[],cwd=mroot,env=clean_env(mroot),stdout=subprocess.PIPE,stderr=error,start_new_session=True,bufsize=0);actors.add(child)
 return {'label':label,'child':child,'output':output,'error':error,'out':out,'err':err,'args':args,'started':time.monotonic()}

def phase_until(handle,predicate,timeout=300):
 child=handle['child'];deadline=time.monotonic()+timeout
 while time.monotonic()<deadline:
  assert not aborted
  readable,_,_=select.select([child.stdout],[],[],1)
  if readable:
   line=child.stdout.readline()
   if line:
    handle['output'].write(line);handle['output'].flush()
    try:row=json.loads(line)
    except json.JSONDecodeError:continue
    if predicate(row):return row
  if child.poll() is not None:break
 raise RuntimeError('actual controlled phase was not reached: '+handle['label'])

def phase_finish(handle,expected):
 child=handle['child'];code=child.wait(timeout=600);actors.discard(child);handle['output'].write(child.stdout.read());handle['output'].close();handle['error'].close();check(code!=0 if expected=='nonzero' else code==expected,'actual phase exit '+handle['label']);row={'label':handle['label'],'command':handle['args'],'uid':M,'exitCode':code,'elapsedMs':round((time.monotonic()-handle['started'])*1000),'stdoutSha256':sha(handle['out']),'stderrSha256':sha(handle['err'])};records.append(row);(e/'commands.json').write_text(json.dumps(records,indent=2));return code

def native_prune_interrupt(plan,approval):
 grant_write(plan,approval);h=phase_start('actual-native-prune-killed',['apply','--configuration',str(config),'--plan-id',plan['planId'],'--approval-id',approval['approvalId'],'--confirm-plan',plan['planSha256']],stopNativeVerb='prune')
 row=phase_until(h,lambda x:x.get('event')=='maintenance-native-child-stopped' and x.get('phase',{}).get('verb')=='prune');pid=row['phase']['pid'];operation_id=row['phase']['operationId'];check(isinstance(pid,int) and pid>1 and pid!=h['child'].pid,'native stopped PID is distinct from authority')
 proc=pathlib.Path('/proc')/str(pid);status=(proc/'status').read_text();parts=(proc/'stat').read_text().rsplit(')',1)[1].split();old_start=parts[19];state=next(x for x in status.splitlines() if x.startswith('State:')).split()[1];uid=int(next(x for x in status.splitlines() if x.startswith('Uid:')).split()[1]);nnp=int(next(x for x in status.splitlines() if x.startswith('NoNewPrivs:')).split()[1]);caps=next(x for x in status.splitlines() if x.startswith('CapEff:')).split()[1];check(state in ['T','t'] and uid==M and nnp==1 and int(caps,16)==0,'real Go child is kernel-stopped with least privileges');check(sha(proc/'exe')==RESTIC_SHA,'actual stopped executable is pinned native restic');check(b'prune' in (proc/'cmdline').read_bytes().split(b'\0'),'actual native child command is prune')
 os.kill(pid,signal.SIGKILL);os.kill(h['child'].pid,signal.SIGUSR2);code=phase_finish(h,'nonzero')
 try:new_start=(proc/'stat').read_text().rsplit(')',1)[1].split()[19];gone=new_start!=old_start
 except FileNotFoundError:gone=True
 check(gone,'actual native prune process is proven dead before manual unlock')
 (e/'native-prune-kill.json').write_text(json.dumps({'operationId':operation_id,'nativePid':pid,'nativeStartTicks':old_start,'nativeStateBeforeKill':state,'nativeUid':uid,'nativeNoNewPrivs':nnp,'nativeExecutableSha256':RESTIC_SHA,'signals':['SIGSTOP','SIGKILL'],'authorityExitCode':code,'nativeProcessProvenDead':gone,'mockProcess':False,'powerLossClaimed':False},indent=2))
 local_native('manual-native-unlock-after-proven-dead-prune',['unlock','--json']);revoke_write();return operation_id

def concurrent_finalizers(operation_id):
 argv=['reconcile','--configuration',str(config),'--operation-id',operation_id,'--confirm-protected',current_anchor['resticSnapshotId']];handles=[phase_start('competing-finalizer-'+str(index),argv,pausePhase='before-finalizer-claim',releasePause=True) for index in range(2)]
 ready=[]
 for h in handles:ready.append(phase_until(h,lambda x:x.get('event')=='maintenance-phase' and x.get('barrierReady') is True and x.get('phase',{}).get('phase')=='before-finalizer-claim'))
 check(all(x['phase']['operationId']==operation_id for x in ready),'two actual M processes read the same dead-owner operation before SQLite CAS')
 for h in handles:os.kill(h['child'].pid,signal.SIGUSR2)
 outcomes=[]
 for h in handles:
  child=h['child'];code=child.wait(timeout=600);actors.discard(child);h['output'].write(child.stdout.read());h['output'].close();h['error'].close();rows=[]
  for line in h['out'].read_text().splitlines():
   try:rows.append(json.loads(line))
   except json.JSONDecodeError:pass
  native_count=sum(x.get('event')=='maintenance-phase' and x.get('phase',{}).get('phase')=='native-started' for x in rows);outcomes.append({'label':h['label'],'exitCode':code,'nativeCommandsStarted':native_count,'results':[x['result'] for x in rows if x.get('event')=='maintenance-phase-result']});records.append({'label':h['label'],'command':h['args'],'uid':M,'exitCode':code,'elapsedMs':round((time.monotonic()-h['started'])*1000),'stdoutSha256':sha(h['out']),'stderrSha256':sha(h['err'])})
 (e/'commands.json').write_text(json.dumps(records,indent=2));check(sum(x['exitCode']==0 for x in outcomes)==1,'only one concurrent finalizer may complete');loser=next(x for x in outcomes if x['exitCode']!=0);check(loser['nativeCommandsStarted']==0,'losing SQLite CAS must not start any native reader');winner=next(x for x in outcomes if x['exitCode']==0);check(winner['results'] and winner['results'][-1].get('actualRecoveryVerified') is True,'winning finalizer performs real complete recovery before settle');(e/'concurrent-finalizer-cas.json').write_text(json.dumps({'operationId':operation_id,'barrier':'both real processes paused after old owner read and before transactional CAS','outcomes':outcomes,'realSQLite':True,'mockDatabase':False},indent=2));return outcomes

def preserve_objects():return {str(x.relative_to(repo)):sha(x) for x in repo.rglob('*') if x.is_file() and '/locks/' not in str(x)}

started=time.monotonic();success=False;thread=None
try:
 for uid in [T,S,M]:check(not process_uids(uid),'test UID is unused before new isolated fixture')
 admission=resources();check(all(x['availableBytes']>x['floorBytes']+GIB for x in admission),'unchanged host/native safety floors plus 1GiB bounded fixture admission');(e/'admission.json').write_text(json.dumps(admission,indent=2))
 for supplied,expected in [(a.restic_binary,RESTIC_SHA),(a.rest_server_binary,SERVER_SHA)]:check(sha(supplied)==expected,'pinned real tool SHA')
 tools=base/'tools';tools.mkdir(mode=0o755);restic=tools/'restic-0.19.1';server_binary=tools/'rest-server-0.14.0';node=tools/'node'
 for src,dst in [(a.restic_binary,restic),(a.rest_server_binary,server_binary),(a.node,node)]:shutil.copyfile(src,dst);dst.chmod(0o755)
 check(subprocess.check_output([str(node),'--version']).decode().strip()=='v24.23.0','fixed actual Node24.23.0')
 source=base/'source';source.mkdir(mode=0o755);original=pathlib.Path(a.source).resolve()
 for name in ['tests/cloud-maintenance-trust.test.mjs','tests/cloud-restic-fixture.mjs','tests/cloud-restic-host-fixture.mjs','scripts/cloud-start.mjs','src/platform/runtime/target.mjs','tests/cloud-maintenance-proc-helper.py']:
  dest=source/name;dest.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(original/name,dest)
 artifact=source/'.next-cloud';shutil.copytree(pathlib.Path(a.artifact).resolve(),artifact)
 for directory,dirs,files in os.walk(source):
  pathlib.Path(directory).chmod(0o755)
  for name in files:plain(pathlib.Path(directory)/name);(pathlib.Path(directory)/name).chmod(0o644)
 troot=base/'transfer';troot.mkdir(mode=0o700);os.chown(troot,T,T);mroot=base/'authority-private';mroot.mkdir(mode=0o700);os.chown(mroot,M,M);authority=mroot/'authority';authority.mkdir(mode=0o700);os.chown(authority,M,M);secrets=mroot/'secrets';secrets.mkdir(mode=0o700);os.chown(secrets,M,M)
 rootcfg=base/'root-config';rootcfg.mkdir(mode=0o750);os.chown(rootcfg,0,M);config=rootcfg/'maintenance.json';window=rootcfg/'write-window.json'
 server=base/'server';server.mkdir(mode=0o700);os.chown(server,S,S);storage=server/'storage';storage.mkdir(mode=0o700);os.chown(storage,S,S)
 sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close();http_password=os.urandom(32).hex();htpasswd=write(server/'htpasswd','backup:'+bcrypt.hashpw(http_password.encode(),bcrypt.gensalt()).decode()+'\n',S,S)
 tlskey=server/'tls.key';cert=server/'tls.crt';generated=subprocess.run(['openssl','req','-newkey','rsa:2048','-nodes','-x509','-days','2','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',str(tlskey),'-out',str(cert)],capture_output=True,timeout=30);check(generated.returncode==0,'new synthetic TLS certificate generation')
 for file in [tlskey,cert]:os.chown(file,S,S);file.chmod(0o600)
 trepository=write(troot/'repository-url','rest:' + 'https://' + 'backup:' + http_password + '@127.0.0.1:'+str(port)+'/backup/synthetic/',T,T);tca=troot/'ca.crt';shutil.copyfile(cert,tca);os.chown(tca,T,T);tca.chmod(0o600)
 template=write(troot/'profile-template.json',{'formatVersion':1,'backend':'rest-append-only','repositoryFile':str(trepository),'caFile':str(tca),'passwordFile':'/synthetic/overridden','executable':str(restic),'executableSha256':RESTIC_SHA,'role':'transfer'},T,T)
 tstate=troot/'state.json';mstate=mroot/'source-assertions.json';mrepository=secrets/'repository-url';mca=secrets/'ca.crt';mpassword=secrets/'restic-password';mkeys=secrets/'cloud-keys.json';mprofile=secrets/'recovery-profile.json'
 thread=threading.Thread(target=guard,daemon=True);thread.start();start_server()
 worker('seed-rich-real-dataset','seed',{'profileTemplate':str(template)});seed_completed=True
 state=json.loads(tstate.read_text());repo=storage/'backup/synthetic';check(repo.is_dir(),'actual private rest-server repository created')
 for src,dst in [(trepository,mrepository),(tca,mca),(pathlib.Path(state['passwordFile']),mpassword),(pathlib.Path(state['keysFile']),mkeys)]:shutil.copyfile(src,dst);os.chown(dst,M,M);dst.chmod(0o600)
 write(mstate,state,M,M);recovery_profile={'formatVersion':1,'backend':'rest-append-only','repositoryFile':str(mrepository),'caFile':str(mca),'passwordFile':str(mpassword),'executable':str(restic),'executableSha256':RESTIC_SHA,'role':'transfer'};write(mprofile,recovery_profile,M,M)
 grant_read();repository_id=json.loads(local_native('independent-repository-identity',['--no-lock','cat','config'])['stdout'])['id']
 configuration={'kind':'eremite-cloud-maintenance','formatVersion':1,'authorityUid':M,'storageUid':S,'transferUid':T,'authorityRoot':str(authority),'repositoryDirectory':str(repo),'repositoryId':repository_id,'datasetId':state['datasetId'],'executable':str(restic),'executableSha256':RESTIC_SHA,'passwordFile':str(mpassword),'recoveryProfileFile':str(mprofile),'keysFile':str(mkeys),'artifactRoot':str(artifact),'storageWindowFile':str(window),'pidNamespace':os.readlink('/proc/self/ns/pid')};write(config,configuration,0,M,0o640)
 cli('authority-init','init')
 for proc_case in ['pid','hidepid']:
  before_mount=pathlib.Path('/proc/1/mountinfo').read_bytes();before_controller_mount=pathlib.Path('/proc/self/mountinfo').read_bytes();parent_mount_namespace=os.readlink('/proc/self/ns/mnt');(e/('proc-'+proc_case+'-controller.before.txt')).write_bytes(before_controller_mount);(e/('proc-'+proc_case+'-global.before.txt')).write_bytes(before_mount);before_ledger=sha(authority/'authority.sqlite');before_repository=preserve_objects();case_root=mroot/('proc-'+proc_case+'-'+uuid.uuid4().hex)
  probejob=job(M,{'artifact':str(artifact),'argv':['inspect','--configuration',str(config)],'storageUid':S,'expectedPidNamespace':configuration['pidNamespace'],'procCase':proc_case})
  result=command('actual-proc-'+proc_case+'-restriction-rejected',['/usr/bin/unshare','--mount','--propagation','private','--pid','--fork','/usr/bin/python3',source/'tests/cloud-maintenance-proc-helper.py','--mode',proc_case,'--configuration',config,'--job-file',probejob,'--case-root',case_root,'--node',node,'--actor',source/'tests/cloud-maintenance-trust.test.mjs','--uid',str(M),'--parent-mount-namespace',parent_mount_namespace],uid=0,cwd=mroot,expect='nonzero')
  actual=next((row for row in result['rows'] if row.get('event')=='maintenance-proc-boundary-result'),None);check(actual is not None and actual['rejected'] is True and any(word in actual.get('error','') for word in ['proc','namespace','process']),'actual M CLI proc guard rejected after real namespace entry, not an unshare setup error')
  context=actual['context'];check(context['uid']==M and context['visibleStorageUidProcesses']==0,'restricted M view really hides the live storage principal');check(context['pidNamespace']!=configuration['pidNamespace'],'actual new PID namespace differs from fixed host')
  check((context['pidNamespace']==context['expectedPidNamespace'])==(proc_case=='hidepid'),'only hidepid-specific test uses root-minted matching private namespace pin')
  after_mount=pathlib.Path('/proc/1/mountinfo').read_bytes();(e/('proc-'+proc_case+'-global.after.txt')).write_bytes(after_mount);check(after_mount==before_mount,'private proc negative does not change global mountinfo');after_controller_mount=pathlib.Path('/proc/self/mountinfo').read_bytes();(e/('proc-'+proc_case+'-controller.after.txt')).write_bytes(after_controller_mount);check(after_controller_mount==before_controller_mount,'private proc negative does not change controller session mountinfo');check(sha(authority/'authority.sqlite')==before_ledger and preserve_objects()==before_repository,'proc guard denial changes neither authority nor encrypted repository');check(server_proc.poll() is None and bool(process_uids(S)),'actual global storage process stays alive outside restricted view')
 for identity_case,group_args in [('extra-root-group',['--regid',str(M),'--groups','0']),('primary-root-group',['--regid','0','--clear-groups'])]:
  identity_job=job(M,{'artifact':str(artifact),'argv':['inspect','--configuration',str(config)],'storageUid':S,'expectedPidNamespace':configuration['pidNamespace'],'procCase':identity_case});before_identity=sha(authority/'authority.sqlite')
  result=command('actual-'+identity_case+'-identity-refused',['/usr/bin/setpriv','--reuid',str(M),*group_args,'--no-new-privs','--',node,source/'tests/cloud-maintenance-trust.test.mjs','proc-boundary',identity_job],uid=0,cwd=mroot,expect='nonzero');actual=next((x for x in result['rows'] if x.get('event')=='maintenance-proc-boundary-result'),None)
  check(actual is not None and actual.get('error')=='maintenance_dedicated_identity_required','real privileged group is rejected by exact identity admission, not unrelated permissions');check(actual['context']['uid']==M and (0 in actual['context']['groups'] or actual['context']['gid']==0),'identity negative actually runs M with privileged group0');check(sha(authority/'authority.sqlite')==before_identity,'identity rejection opens no authority write')
 # Immutable bytes alone do not secure an entry/Node inode if its parent can be renamed.
 code_parent=base/'storage-writable-code-parent';code_parent.mkdir(mode=0o755);os.chown(code_parent,S,S);code_copy=code_parent/'artifact';shutil.copytree(artifact,code_copy)
 for directory,dirs,files in os.walk(code_copy):
  pathlib.Path(directory).chmod(0o755)
  for name in files:(pathlib.Path(directory)/name).chmod(0o644)
 code_config=write(rootcfg/'untrusted-entry-parent.json',{**configuration,'artifactRoot':str(code_copy)},0,M,0o640);entry_before=sha(authority/'authority.sqlite');bad_entry=command('storage-owned-parent-entry-refused',[node,code_copy/'scripts/cloud-maintenance.mjs','inspect','--configuration',code_config],M,expect='nonzero')
 errors=[]
 for line in bad_entry['stderr'].splitlines():
  try:errors.append(json.loads(line).get('error'))
  except json.JSONDecodeError:pass
 check(any(value in ['maintenance_untrusted_parent','maintenance_artifact_permissions'] for value in errors),'copied artifact entry rejected for actual mutable parent, not mismatched release path');entry_errors=list(errors);check(sha(code_copy/'build-info.json')==sha(artifact/'build-info.json'),'untrusted-parent artifact retains identical code bytes');check(sha(authority/'authority.sqlite')==entry_before,'immutable-entry denial leaves authority untouched')
 node_parent=base/'storage-writable-node-parent';node_parent.mkdir(mode=0o755);os.chown(node_parent,S,S);node_copy=node_parent/'node';shutil.copyfile(node,node_copy);node_copy.chmod(0o755);check(node_copy.stat().st_uid==0 and sha(node_copy)==sha(node),'node negative uses root-owned identical binary under a mutable storage ancestor');bad_node=command('storage-owned-parent-node-refused',[node_copy,artifact/'scripts/cloud-maintenance.mjs','inspect','--configuration',config],M,expect='nonzero');errors=[]
 for line in bad_node['stderr'].splitlines():
  try:errors.append(json.loads(line).get('error'))
  except json.JSONDecodeError:pass
 check('maintenance_untrusted_parent' in errors,'Node executable rejected for mutable ancestor rather than exec EACCES');check(sha(authority/'authority.sqlite')==entry_before,'untrusted-Node denial leaves authority untouched')
 (e/'immutable-code-parent-denials.json').write_text(json.dumps({'entryErrors':entry_errors,'nodeErrors':errors,'copiedArtifactSha256':sha(code_copy/'build-info.json'),'trustedArtifactSha256':sha(artifact/'build-info.json'),'copiedNodeSha256':sha(node_copy),'trustedNodeSha256':sha(node),'storageOwnsWritableAncestors':True,'actualCodeBytesUnchanged':True},indent=2))
 worker('transfer-cannot-touch-ledger-or-maintenance-credentials','probe',{'paths':[str(authority/'authority.sqlite'),str(config),str(mpassword)]})
 fake_root=troot/'fake-authority';fake_root.mkdir(mode=0o700);os.chown(fake_root,T,T);fakecfg=write(troot/'fake-config.json',{**configuration,'authorityUid':T,'transferUid':M,'authorityRoot':str(fake_root)},T,T);cli('transfer-self-minted-authority-rejected','init',configuration=fakecfg,uid=T,expect='nonzero');check(not (fake_root/'authority.sqlite').exists(),'fake authority did not open/create SQLite')
 wrongprofile=write(secrets/'wrong-recovery-profile.json',{**recovery_profile,'repositoryFile':str(secrets/'wrong-repository-url')},M,M);wrongurl=trepository.read_text().replace(http_password,'invalid-synthetic-credential');write(secrets/'wrong-repository-url',wrongurl,M,M);badroot=mroot/'bad-credential-authority';badroot.mkdir(mode=0o700);os.chown(badroot,M,M);wrongcfg=write(rootcfg/'wrong-credential-config.json',{**configuration,'authorityRoot':str(badroot),'recoveryProfileFile':str(wrongprofile)},0,M,0o640);cli('wrong-credential-context-init','init',configuration=wrongcfg);cli('wrong-real-rest-credential-rejected','verify','--backup-id',state['points'][0]['backupId'],'--snapshot-id',state['points'][0]['resticSnapshotId'],configuration=wrongcfg,expect='nonzero')
 ca=verify(state['points'][0],'independent-verify-A');promote(ca,'human-promote-A');current_anchor=ca
 blocked=cli('unknown-points-do-not-evict-trusted-A','plan')['last'];check(blocked['canExecute'] is False and blocked['protectedSnapshotId']==ca['resticSnapshotId'],'unknown points block deletion and preserve anchor A')
 cb=verify(state['points'][1],'independent-verify-B');cc=verify(state['points'][2],'independent-verify-C');blocked=cli('unpromoted-restorable-points-not-business-trusted','plan')['last'];check(blocked['canExecute'] is False and blocked['protectedSnapshotId']==ca['resticSnapshotId'],'technical restore cannot auto replace trusted A')
 promote(cb,'human-promote-B');promote(cc,'human-promote-C');current_anchor=cc
 before=preserve_objects();local_native('default-maintenance-identity-has-no-kernel-delete-power',['forget','--prune',cc['resticSnapshotId']],expect='nonzero');check(before==preserve_objects(),'read-only maintenance native attempt preserved every old object')
 worker('real-client-forget-refused','attack',{'attack':'forget'});worker('real-client-delete-overwrite-no-auth-denials','attack',{'attack':'overwrite'});worker('real-client-wrong-encryption-key-refused','attack',{'attack':'wrong-password'});check(before==preserve_objects(),'restricted client attack preserved original object bytes');permission_cases_completed=True
 plan,approval=plan_and_approve('interrupted-maintenance');check(bool(plan['deleteSnapshotIds']),'real older points selected by original same-bucket retention')
 before_overrun=preserve_objects();grant_write(plan,approval,overrun=True);cli('root-window-cannot-extend-human-approval','apply','--plan-id',plan['planId'],'--approval-id',approval['approvalId'],'--confirm-plan',plan['planSha256'],expect='nonzero');check(before_overrun==preserve_objects(),'invalid root window extension performs no repository mutation');revoke_write()
 grant_write(plan,approval)
 phasejob=job(M,{'artifact':str(artifact),'pausePhase':'forget-complete','argv':['apply','--configuration',str(config),'--plan-id',plan['planId'],'--approval-id',approval['approvalId'],'--confirm-plan',plan['planSha256']]})
 out=e/'interrupted-apply.stdout.log';err=e/'interrupted-apply.stderr.log';operation_id=None
 with out.open('xb') as output,err.open('xb') as error:
  child=subprocess.Popen(['/usr/bin/setpriv','--no-new-privs','--',str(node),str(source/'tests/cloud-maintenance-trust.test.mjs'),'phase',str(phasejob)],user=M,group=M,extra_groups=[],cwd=mroot,env=clean_env(mroot),stdout=subprocess.PIPE,stderr=error,start_new_session=True);actors.add(child);deadline=time.monotonic()+300
  while time.monotonic()<deadline:
   if child.poll() is not None:break
   readable,_,_=select.select([child.stdout],[],[],1)
   if not readable:continue
   line=child.stdout.readline();output.write(line);output.flush()
   try:row=json.loads(line)
   except json.JSONDecodeError:continue
   if row.get('event')=='maintenance-phase' and row.get('phase',{}).get('phase')=='forget-complete':operation_id=row['phase']['operationId'];break
  check(operation_id is not None,'actual native forget completed before controlled authority SIGKILL')
  os.killpg(child.pid,signal.SIGKILL);killed=child.wait(timeout=10);actors.discard(child);check(killed==-signal.SIGKILL,'actual maintenance authority killed, not mocked')
 (e/'interruption.json').write_text(json.dumps({'actualSignal':'SIGKILL','authorityExitCode':killed,'operationId':operation_id,'phase':'forget-complete','automaticRetryPerformed':False,'command':['/usr/bin/setpriv','--no-new-privs','--',str(node),str(source/'tests/cloud-maintenance-trust.test.mjs'),'phase',str(phasejob)],'uid':M,'stdoutSha256':sha(out),'stderrSha256':sha(err)},indent=2))
 database=sqlite3.connect('file:'+str(authority/'authority.sqlite')+'?mode=ro',uri=True);database.row_factory=sqlite3.Row;persisted=[]
 try:
  for table in database.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall():
   name=table['name'];quoted='"'+name.replace('"','""')+'"'
   for row in database.execute('SELECT * FROM '+quoted).fetchall():
    if any(isinstance(value,str) and operation_id in value for value in row):
     states=[value for key,value in zip(row.keys(),row) if key=='state'];persisted.append({'table':name,'operationIdentityPresent':True,'states':states})
 finally:database.close()
 check(any('applying' in row['states'] or 'interrupted' in row['states'] or 'uncertain' in row['states'] for row in persisted),'actual committed SQLite journal survives SIGKILL without rollback')
 (e/'independent-sqlite-interruption-proof.json').write_text(json.dumps({'realSQLiteVersion':sqlite3.sqlite_version,'sqliteReadOnlyURI':True,'operationId':operation_id,'records':persisted,'databaseSha256':sha(authority/'authority.sqlite')},indent=2))
 pending=cli('interrupted-journal-blocks-new-plan','plan',expect='any');check(pending['code']!=0 or pending['last'].get('canExecute') is False,'interrupted operation cannot authorize new deletion');revoke_write();reconciled=cli('readonly-reconcile-after-revoke','reconcile','--operation-id',operation_id,'--confirm-protected',current_anchor['resticSnapshotId'])['last'];cli('consumed-interrupted-approval-replay-refused','apply','--plan-id',plan['planId'],'--approval-id',approval['approvalId'],'--confirm-plan',plan['planSha256'],expect='nonzero')
 worker('add-real-replacement-points','add-points',{'count':2});state=json.loads(tstate.read_text());write(mroot/('source-assertions-'+uuid.uuid4().hex+'.json'),state,M,M);grant_read()
 for index,point in enumerate(state['points'][-2:]):
  candidate=verify(point,'replacement-verify-'+str(index));promote(candidate,'replacement-human-promote-'+str(index));current_anchor=candidate
 plan2,approval2=plan_and_approve('complete-maintenance');grant_write(plan2,approval2);applied=cli('actual-exact-forget-and-prune','apply','--plan-id',plan2['planId'],'--approval-id',approval2['approvalId'],'--confirm-plan',plan2['planSha256'])['last'];check(applied['state']=='awaiting-revoke','native destructive success waits for actual permission revocation');revoke_write();cli('actual-post-prune-restore-and-finalize','finalize','--operation-id',applied['operationId'],'--confirm-protected',current_anchor['resticSnapshotId']);cli('completed-approval-replay-refused','apply','--plan-id',plan2['planId'],'--approval-id',approval2['approvalId'],'--confirm-plan',plan2['planSha256'],expect='nonzero')
 worker('add-real-points-for-native-prune-kill','add-points',{'count':2});state=json.loads(tstate.read_text());grant_read()
 for index,point in enumerate(state['points'][-2:]):
  candidate=verify(point,'native-kill-point-verify-'+str(index));promote(candidate,'native-kill-point-human-promote-'+str(index));current_anchor=candidate
 native_plan,native_approval=plan_and_approve('native-prune-interruption');native_operation=native_prune_interrupt(native_plan,native_approval);native_prune_kill_completed=True;concurrent_finalizers(native_operation);finalizer_race_completed=True
 worker('add-real-points-for-expiry','add-points',{'count':2});state=json.loads(tstate.read_text());grant_read()
 for index,point in enumerate(state['points'][-2:]):
  candidate=verify(point,'expiry-point-verify-'+str(index));promote(candidate,'expiry-point-human-promote-'+str(index));current_anchor=candidate
 # Fault injection acts on real storage files, never a replacement database/storage mock.
 proof_dir=pathlib.Path(current_anchor['inputRoot'])/'restore-proofs';proofs=list(proof_dir.glob('*.json'));check(len(proofs)==1,'actual independent restoration evidence exists');proof=proofs[0];saved=proof.read_bytes();held=proof.with_suffix('.preserved');proof.rename(held)
 cli('missing-independent-restore-evidence-refused','proof','--candidate-id',current_anchor['candidateId'],expect='nonzero');held.rename(proof);proof.write_bytes(saved+b'corrupt');cli('corrupt-independent-restore-evidence-refused','proof','--candidate-id',current_anchor['candidateId'],expect='nonzero');proof.write_bytes(saved);check(sha(proof)==hashlib.sha256(saved).hexdigest(),'original restoration evidence restored byte-identically')
 missing=mroot/'missing-authority';missing.mkdir(mode=0o700);os.chown(missing,M,M);missingcfg=write(rootcfg/'missing-ledger-config.json',{**configuration,'authorityRoot':str(missing)},0,M,0o640);cli('missing-independent-ledger-not-recreated','inspect',configuration=missingcfg,expect='nonzero');check(not (missing/'authority.sqlite').exists(),'inspection never self-announces missing authority valid')
 data_files=[x for x in (repo/'data').rglob('*') if x.is_file()];check(bool(data_files),'actual encrypted data pack exists');damaged=data_files[0];contents=damaged.read_bytes();flip=bytearray(contents);flip[len(flip)//2]^=0x80;damaged.write_bytes(flip);corrupt=cli('actual-encrypted-backup-corruption-blocks-plan','plan',expect='any');check(corrupt['code']!=0 or corrupt['last'].get('canExecute') is False,'real corrupt encrypted storage cannot authorize deletion');damaged.write_bytes(contents);check(sha(damaged)==hashlib.sha256(contents).hexdigest(),'synthetic encrypted pack restored exactly after negative case')
 expired_plan,expired_approval=plan_and_approve('real-expiry');until=expired_approval['expiresAtMs'];(e/'real-expiry-wait.json').write_text(json.dumps({'startedAtMs':round(time.time()*1000),'approvalExpiresAtMs':until,'syntheticClockMocked':False},indent=2))
 while round(time.time()*1000)<=until+20:
  assert not aborted;time.sleep(.25)
 grant_write(expired_plan,expired_approval);cli('real-expired-human-approval-refused','apply','--plan-id',expired_plan['planId'],'--approval-id',expired_approval['approvalId'],'--confirm-plan',expired_plan['planSha256'],expect='nonzero');expiry_test_completed=True;revoke_write()
 worker('compromised-primary-catalog-forgery','attack',{'attack':'catalog'});same=cli('primary-catalog-does-not-change-independent-anchor','inspect')['last'];check(same['protectedSnapshotId']==current_anchor['resticSnapshotId'],'host trusted/time forgery cannot reannounce authority anchor')
 stale_plan,stale_approval=plan_and_approve('stale-inventory')
 worker('attacker-adds-future-snapshot','attack',{'attack':'future'});grant_read();blocked=cli('malicious-future-snapshot-pauses-retention','plan')['last'];check(blocked['canExecute'] is False and blocked['protectedSnapshotId']==current_anchor['resticSnapshotId'],'malicious added snapshot never evicts real trusted anchor')
 before_stale=preserve_objects();grant_write(stale_plan,stale_approval);cli('approved-plan-invalidated-by-real-added-snapshot','apply','--plan-id',stale_plan['planId'],'--approval-id',stale_approval['approvalId'],'--confirm-plan',stale_plan['planSha256'],expect='nonzero');check(before_stale==preserve_objects(),'stale approved inventory causes no historical object change');revoke_write()
 # Existing primary and source snapshot trees are genuinely removed, not hidden by an app role.
 worker('synthetic-primary-and-original-snapshots-unavailable','destroy-primary',{});check(not pathlib.Path(state['directory']).exists() and not pathlib.Path(state['backupRoot']).exists(),'actual original Cloud input trees unavailable')
 point=next(x for x in state['points'] if x['resticSnapshotId']==current_anchor['resticSnapshotId']);parent=mroot/'no-primary-recovery';result=worker('independent-no-primary-disaster-recovery','disaster',{'parent':str(parent),'backupId':point['backupId'],'snapshotId':point['resticSnapshotId'],'recoveryProfile':str(mprofile),'keysFile':str(mkeys)},M);target=parent/'restored'
 proxy_token=os.urandom(32).hex();proxy=write(secrets/'restored-proxy-token',proxy_token,M,M);worker('actual-restored-host-password-mfa-history-workspace','check-restored',{'target':str(target),'keysFile':str(mkeys),'proxyFile':str(proxy),'proxyToken':proxy_token,'primaryUnavailable':True},M);restored_host_verified=True
 strings=[http_password,mpassword.read_text().strip(),proxy_token,state['proxyToken'],*sum(([x['token'],x['secret'],x['password']] for x in state['sessions']),[])]
 leaks=[]
 for file in e.rglob('*'):
  if file.is_file():
   payload=file.read_bytes()
   if any(value and value.encode() in payload for value in strings):leaks.append(file.name)
 check(not leaks,'generated secret values absent from raw evidence')
 success=True
finally:
 stop.set()
 if thread:thread.join(timeout=5)
 for child in list(actors):
  if child.poll() is None:
   try:os.killpg(child.pid,signal.SIGKILL);child.wait(timeout=5)
   except ProcessLookupError:pass
 if 'restic' in globals():
  for name in os.listdir('/proc'):
   if not name.isdigit():continue
   try:
    executable=pathlib.Path('/proc',name,'exe').readlink()
    if str(executable)==str(restic):
     status=pathlib.Path('/proc',name,'status').read_text();uid=int(next(x for x in status.splitlines() if x.startswith('Uid:')).split()[1])
     if uid==M:os.kill(int(name),signal.SIGKILL)
   except (FileNotFoundError,ProcessLookupError):pass
 if server_proc is not None:stop_server()
 if 'repo' in globals() and repo.exists():
  owned_tree(repo,S,S,0o700,0o600);ancestors(S,S)
  if window.exists():assert plain(window).st_uid==0;window.unlink()
  (e/'final-kernel-permissions.json').write_text(json.dumps({'repositoryUid':repo.stat().st_uid,'repositoryMode':oct(repo.stat().st_mode&0o777),'windowAbsent':not window.exists(),'ownedServerStopped':server_proc is None or server_proc.poll() is not None},indent=2))
 result={'event':'cloud_maintenance_real_three_uid_pass' if success else 'cloud_maintenance_real_three_uid_failed','exitCode':0 if success else 1,'checks':checks,'elapsedMs':round((time.monotonic()-started)*1000),'actors':{'transfer':T,'storage':S,'authority':M},'realSQLiteFixtureCompleted':seed_completed,'realResticFixtureCompleted':seed_completed,'realRestServerStarted':server_proc is not None,'realKernelPermissionCasesCompleted':permission_cases_completed,'realSourceHostCompleted':seed_completed,'realRestoredHostCompleted':restored_host_verified,'realExpiryTested':expiry_test_completed,'nativePruneKillTested':native_prune_kill_completed,'concurrentFinalizerCASTested':finalizer_race_completed,'spaceAbort':aborted,'qaRoot':str(base),'evidence':str(e),'productionIndependentDevices':'BLOCKER; same physical WSL host','productionReady':False,'artifactBuildInfoSha256':sha(artifact/'build-info.json') if 'artifact' in globals() and (artifact/'build-info.json').exists() else None}
 (e/'result.json').write_text(json.dumps(result,indent=2));print(json.dumps(result),flush=True)
