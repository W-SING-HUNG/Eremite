"""Root-only helper inside a NEW PID + private mount namespace.
Never remounts the host proc superblock. Test config copy is root managed.
"""
import argparse,json,os,pathlib,stat,subprocess,sys,uuid
p=argparse.ArgumentParser();p.add_argument('--mode',choices=['pid','hidepid'],required=True);p.add_argument('--configuration',required=True);p.add_argument('--job-file',required=True);p.add_argument('--case-root',required=True);p.add_argument('--node',required=True);p.add_argument('--actor',required=True);p.add_argument('--uid',required=True,type=int);p.add_argument('--parent-mount-namespace',required=True);a=p.parse_args()
assert os.geteuid()==0 and os.getpid()==1,'helper must be root PID1 of a new PID namespace'
assert os.readlink('/proc/self/ns/mnt')!=a.parent_mount_namespace,'helper must not share the controller mount namespace before replacing proc'
assert pathlib.Path('/proc/self/ns/mnt').readlink()!=pathlib.Path('/proc/1/ns/mnt').readlink(),'helper must have a private mount namespace before replacing proc'
configuration=pathlib.Path(a.configuration);base=configuration.parent.parent;assert base.name.startswith('eremite-cloud-p5-trust-') and base.resolve()==base and configuration.parent.name=='root-config'
for value in [a.job_file,a.case_root,a.actor,a.node]:assert base in pathlib.Path(value).resolve().parents
original=json.loads(configuration.read_text());uid=a.uid;assert uid==original['authorityUid']
# A new PID namespace guarantees a different proc instance even with hidepid.
initial_namespace=os.readlink('/proc/self/ns/pid');assert initial_namespace!=original['pidNamespace']
# Detach only this private namespace's inherited mount, never remount the host proc.
detached=subprocess.run(['/usr/bin/umount','-l','/proc'],capture_output=True,timeout=30)
if detached.returncode:sys.stderr.buffer.write(detached.stderr);raise SystemExit(detached.returncode)
args=['/usr/bin/mount','-t','proc','-o','nosuid,nodev,noexec,hidepid='+('2' if a.mode=='hidepid' else '0'),'proc','/proc'];mounted=subprocess.run(args,capture_output=True,timeout=30)
if mounted.returncode:sys.stderr.buffer.write(mounted.stderr);raise SystemExit(mounted.returncode)
namespace=os.readlink('/proc/self/ns/pid');assert namespace!=original['pidNamespace'],'test actually entered a new PID namespace'
root=pathlib.Path(a.case_root);assert not root.exists();root.mkdir(mode=0o700);os.chown(root,uid,uid)
job=json.loads(pathlib.Path(a.job_file).read_text());job['expectedPidNamespace']=original['pidNamespace'];job['procCase']=a.mode
if a.mode=='hidepid':
 authority=root/'authority';authority.mkdir(mode=0o700);os.chown(authority,uid,uid)
 target=configuration.parent/('proc-case-'+uuid.uuid4().hex+'.json');target.write_text(json.dumps({**original,'pidNamespace':namespace,'authorityRoot':str(authority)}));os.chown(target,0,uid);target.chmod(0o640)
 job['argv']=['inspect','--configuration',str(target)];job['expectedPidNamespace']=namespace
jobfile=root/'job.json';jobfile.write_text(json.dumps(job));os.chown(jobfile,uid,uid);jobfile.chmod(0o600)
print(json.dumps({'event':'actual_private_proc_context','mode':a.mode,'helperPid':os.getpid(),'helperUid':os.getuid(),'pidNamespace':namespace,'hostPidNamespace':original['pidNamespace'],'newPIDNamespace':True,'privateMountNamespace':True,'procMountCommand':args,'rootManagedConfigCopy':a.mode=='hidepid'}),flush=True)
result=subprocess.run(['/usr/bin/setpriv','--reuid',str(uid),'--regid',str(uid),'--clear-groups','--no-new-privs','--',a.node,a.actor,'proc-boundary',str(jobfile)],cwd=root,env={'PATH':'/usr/bin:/bin','HOME':str(root),'TMPDIR':str(root),'TMP':str(root),'TEMP':str(root),'LANG':'C.UTF-8'})
raise SystemExit(result.returncode)
