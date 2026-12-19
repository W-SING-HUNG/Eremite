import argparse,pathlib,tempfile,subprocess,threading,http.server,ssl,secrets,base64,json,hashlib,os,sys
parser=argparse.ArgumentParser()
for name in ['source','node','restic-binary','evidence-dir']:parser.add_argument('--'+name,required=True)
options=parser.parse_args();source=pathlib.Path(options.source).resolve();evidence=pathlib.Path(options.evidence_dir).resolve();evidence.mkdir(mode=0o700,exist_ok=False)
qa=pathlib.Path(tempfile.mkdtemp(prefix='eremite-cloud-p5-restic-redirect-',dir='/var/tmp'));qa.chmod(0o700)
restic=pathlib.Path(options.restic_binary).resolve();assert hashlib.sha256(restic.read_bytes()).hexdigest()=='20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639'
password=secrets.token_hex(32);expected='Basic '+base64.b64encode(('backup:'+password).encode()).decode();plaintext=[];tls_requests=[]
class Sink(http.server.BaseHTTPRequestHandler):
 def do_GET(self):
  plaintext.append({'path':self.path,'authorizationPresent':bool(self.headers.get('Authorization')),'authorizationMatched':self.headers.get('Authorization')==expected,'method':self.command});self.send_response(404);self.end_headers()
 do_HEAD=do_GET
 do_POST=do_GET
 def log_message(self,*args):pass
sink=http.server.ThreadingHTTPServer(('127.0.0.1',0),Sink)
class TLS(http.server.BaseHTTPRequestHandler):
 def dispatch(self):
  length=min(int(self.headers.get('Content-Length','0')),1048576)
  if length:self.rfile.read(length)
  tls_requests.append({'path':self.path,'method':self.command,'host':self.headers.get('Host'),'range':self.headers.get('Range'),'authorizationMatched':self.headers.get('Authorization')==expected})
  if self.path=='/backup/gated/range':
   if self.headers.get('Range')!='bytes=2-5':self.send_response(400);self.end_headers();return
   self.send_response(206);self.send_header('Content-Length','4');self.send_header('Content-Range','bytes 2-5/10');self.end_headers();self.wfile.write(b'2345');return
  self.send_response(307 if self.command=='POST' else 302);self.send_header('Location','http://127.0.0.1:'+str(sink.server_port)+('/baseline' if self.path.startswith('/backup/direct/') else '/gated'));self.end_headers()
 do_GET=dispatch
 do_HEAD=dispatch
 do_POST=dispatch
 def log_message(self,*args):pass
cert=qa/'cert.pem';key=qa/'key.pem';generated=subprocess.run(['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',str(key),'-out',str(cert)],capture_output=True,timeout=30);assert generated.returncode==0
cert.chmod(0o600);key.chmod(0o600);secure=http.server.ThreadingHTTPServer(('127.0.0.1',0),TLS);context=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);context.minimum_version=ssl.TLSVersion.TLSv1_3;context.load_cert_chain(cert,key);secure.socket=context.wrap_socket(secure.socket,server_side=True)
direct=qa/'direct-repository';direct.write_text('rest:' + 'https://' + 'backup:' + password + '@127.0.0.1:'+str(secure.server_port)+'/backup/direct/');direct.chmod(0o600)
repository_password=qa/'repository-password';repository_password.write_text(secrets.token_hex(32));repository_password.chmod(0o600)
job=qa/'job.json';job.write_text(json.dumps({'restic':str(restic),'caFile':str(cert),'passwordFile':str(repository_password),'directRepositoryFile':str(direct),'gatedRepositoryUrl':'rest:' + 'https://' + 'backup:' + password + '@127.0.0.1:'+str(secure.server_port)+'/backup/gated/','remotePassword':password,'evidence':str(evidence)}));job.chmod(0o600)
servers=[sink,secure]
for server in servers:threading.Thread(target=server.serve_forever,daemon=True).start()
result=None
try:
 with (evidence/'controller.stdout.log').open('xb') as output,(evidence/'controller.stderr.log').open('xb') as error:result=subprocess.run([options.node,str(source/'tests/cloud-p5-restic-redirect.test.mjs'),str(job)],env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'},stdout=output,stderr=error,timeout=40)
 leaks=[str(p.name) for p in evidence.rglob('*') if p.is_file() and password.encode() in p.read_bytes()]
 baseline=[row for row in plaintext if row['path']=='/baseline'];gated=[row for row in plaintext if row['path']=='/gated'];record={'event':'p5-restic-redirect-boundary','exitCode':result.returncode,'oldDirectPlaintextRequests':len(baseline),'oldDirectPlaintextAuthorizationPresent':any(row['authorizationPresent'] for row in baseline),'gatedPlaintextRequests':len(gated),'plaintextRequests':plaintext,'tlsRequests':tls_requests,'secretLeaks':leaks,'realResticVersion':'0.19.1','realTLSAndHTTP':True,'databaseOrStorageMockUsed':False,'storagePermissionsClaimed':False,'qaRoot':str(qa)}
 (evidence/'result.json').write_text(json.dumps(record,indent=2));print(json.dumps(record),flush=True)
 assert result.returncode==0,'worker failed; original stderr retained'
 assert baseline,'old native URL must actually follow downgrade redirect'
 assert not gated,'HTTPS gate must prevent every redirected plaintext request'
 assert all(row['authorizationMatched'] for row in tls_requests),'configured remote credential reaches only fixed TLS endpoint'
 assert not leaks,'credentials entered evidence'
finally:
 for server in servers:server.shutdown();server.server_close()
sys.exit(result.returncode if result else 1)
