"""Run actual restore faults on a bounded tmpfs in a private mount namespace."""
import argparse,pathlib,subprocess,tempfile,os,json,hashlib,sys
p=argparse.ArgumentParser();p.add_argument('--node',required=True);p.add_argument('--source',required=True);p.add_argument('--artifact',required=True);p.add_argument('--restic-binary',required=True);p.add_argument('--evidence-dir',required=True);p.add_argument('--inside',action='store_true');p.add_argument('--mount-root');a=p.parse_args()
if os.geteuid()!=0:raise RuntimeError('isolated root controller required')
args=['--node',a.node,'--source',a.source,'--artifact',a.artifact,'--restic-binary',a.restic_binary,'--evidence-dir',a.evidence_dir]
if not a.inside:
 evidence=pathlib.Path(a.evidence_dir).resolve();evidence.mkdir(mode=0o700,exist_ok=False)
 mount=pathlib.Path(tempfile.mkdtemp(prefix='eremite-cloud-p5-restore-space-',dir='/var/tmp'));mount.chmod(0o700)
 before=pathlib.Path('/proc/self/mountinfo').read_bytes()
 command=['/usr/bin/unshare','--mount','--propagation','private','/usr/bin/python3',str(pathlib.Path(__file__).resolve()),*args,'--inside','--mount-root',str(mount)]
 with (evidence/'driver.stdout.log').open('wb') as out,(evidence/'driver.stderr.log').open('wb') as err:result=subprocess.run(command,stdout=out,stderr=err,timeout=420,env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'})
 after=pathlib.Path('/proc/self/mountinfo').read_bytes();assert (' '+str(mount)+' ').encode() not in after,'test mount escaped private namespace'
 actual_file=evidence/'actual/result.json';actual=json.loads(actual_file.read_text()) if actual_file.exists() else {}
 record={'command':command,'exitCode':result.returncode,'beforeMountinfoSha256':hashlib.sha256(before).hexdigest(),'afterMountinfoSha256':hashlib.sha256(after).hexdigest(),'globalMountinfoUnchanged':before==after,'testMountNeverPublishedInOuterNamespace':True,'privateMountRoot':str(mount),'realWriteEnospcRequested':True,'realWriteEnospc':any(row.get('case')=='actual restore write ENOSPC' and row.get('status')=='PASS' and row.get('errorCode')=='ENOSPC' for row in actual.get('rows',[]))}
 (evidence/'driver-result.json').write_text(json.dumps(record,indent=2)+'\n');print(json.dumps(record));sys.exit(result.returncode)
else:
 mount=pathlib.Path(a.mount_root).resolve();assert mount.parent==pathlib.Path('/var/tmp') and mount.name.startswith('eremite-cloud-p5-restore-space-') and not mount.is_symlink()
 subprocess.run(['/usr/bin/mount','-t','tmpfs','-o','size=2147483648,mode=0700','eremite-p5-restore',str(mount)],check=True)
 try:
  command=[a.node,str(pathlib.Path(a.source)/'tests/cloud-p5-restore-faults.test.mjs'),'--artifact',a.artifact,'--restic-binary',a.restic_binary,'--evidence-dir',str(pathlib.Path(a.evidence_dir)/'actual'),'--mount-root',str(mount)]
  result=subprocess.run(command,cwd=a.source,timeout=360,env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8','HOME':str(mount),'TMPDIR':'/var/tmp'});sys.exit(result.returncode)
 finally:subprocess.run(['/usr/bin/umount',str(mount)],check=True)
