import pathlib,json,subprocess,tempfile,uuid,shutil,os,time,argparse
parser=argparse.ArgumentParser();parser.add_argument('--templates',required=True);parser.add_argument('--evidence-dir',required=True);options=parser.parse_args();source=pathlib.Path(options.templates).resolve();qa=pathlib.Path('/var/tmp')/('eremite-cloud-maintenance-template-'+str(uuid.uuid4()));qa.mkdir(mode=0o700);evidence=pathlib.Path(options.evidence_dir).resolve();evidence.mkdir(mode=0o700,exist_ok=False)
names=['eremite-cloud-'+kind+'.'+suffix for kind in ['snapshot','transfer','check','restore-exercise'] for suffix in ['service','timer']]+['eremite-cloud-maintenance.slice'];records=[]
for name in names:
 text=(source/name).read_text();(qa/name).write_text(text);(qa/name).chmod(0o600)
result=subprocess.run(['systemd-analyze','verify',*[str(qa/name) for name in names]],capture_output=True,timeout=30);(evidence/'unit-syntax.log').write_bytes(result.stdout+result.stderr);records.append({'kind':'unit-syntax','exitCode':result.returncode,'files':names});
if result.returncode!=0:raise RuntimeError('maintenance template syntax failed')
for name in names:
 if not name.endswith('.timer'):continue
 calendar=next(line.split('=',1)[1] for line in (source/name).read_text().splitlines() if line.startswith('OnCalendar='));result=subprocess.run(['systemd-analyze','calendar','--iterations=3',calendar],capture_output=True,timeout=15);(evidence/(name+'.calendar.log')).write_bytes(result.stdout+result.stderr);records.append({'kind':'calendar','file':name,'expression':calendar,'exitCode':result.returncode});
 if result.returncode!=0:raise RuntimeError('calendar failed')
lock=qa/'.maintenance.lock';events=qa/'events.jsonl';marker=qa/'marker.py';marker.write_text("import pathlib,time,sys,json,os\nlog=pathlib.Path(sys.argv[1]);name=sys.argv[2]\ndef write(event):\n with log.open('a') as output:output.write(json.dumps({'name':name,'event':event,'monotonicNs':time.monotonic_ns(),'pid':os.getpid()})+'\\n')\nwrite('enter');time.sleep(.3);write('exit')\n")
def job(name):return subprocess.Popen(['/usr/bin/flock','--no-fork','--wait','5',str(lock),'/usr/bin/python3',str(marker),str(events),name],env={'PATH':'/usr/bin:/bin'},cwd=qa,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
a=job('A');deadline=time.monotonic()+5
while not events.exists() and time.monotonic()<deadline:time.sleep(.01)
b=job('B');a_out=a.communicate(timeout=10);b_out=b.communicate(timeout=10);rows=[json.loads(line) for line in events.read_text().splitlines()];(evidence/'flock-events.json').write_text(json.dumps(rows,indent=2));
if a.returncode!=0 or b.returncode!=0 or [row['name']+':'+row['event'] for row in rows]!=['A:enter','A:exit','B:enter','B:exit']:raise RuntimeError('real flock execution overlapped')
record={'verification':'PASS','records':records,'realFlockExecSerialized':True,'flockRows':rows,'productionUnitsInstalled':False,'timersEnabled':False,'backupCliExecuted':False,'resourceSlice':'static syntax validated; actual maintenance load belongs to separate CLI gates','localBackendPermissionIsolation':'PRODUCTION BLOCKER remains; local filesystem transfer can delete its repository'};(evidence/'result.json').write_text(json.dumps(record,indent=2));print(json.dumps(record))
