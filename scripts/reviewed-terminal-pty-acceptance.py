import unittest, os, pty, subprocess, select, time, tempfile, threading, json, re, errno
from http.server import HTTPServer, BaseHTTPRequestHandler
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
CLI=ROOT/'src/reviewed-terminal-cli.mjs'
class Model(BaseHTTPRequestHandler):
 def log_message(self,*args): pass
 def do_POST(self):
  self.rfile.read(int(self.headers['Content-Length']))
  body=json.dumps(dict(done=True,model='fixture:local',message=dict(role='assistant',content=json.dumps(dict(status='planned',tasks=[dict(id='sum',tool='math.sum',input=dict(values=[2,3]))]))))).encode()
  self.send_response(200); self.send_header('Content-Length',str(len(body))); self.end_headers(); self.wfile.write(body)

class TerminalTests(unittest.TestCase):
 def invoke(self,args,enabled=True,approve=True,publish=True):
  master,slave=pty.openpty()
  env={**os.environ,'ETERNYX_LOCAL_MODEL':'1' if enabled else '0','ETERNYX_MODEL':'fixture:local'}
  proc=subprocess.Popen(['node',str(CLI),*args],stdin=slave,stdout=slave,stderr=slave,env=env,cwd=ROOT)
  os.close(slave)
  data=b''; sent=set(); deadline=time.monotonic()+12
  try:
   while time.monotonic()<deadline:
    if not select.select([master],[],[],0.1)[0]:
     if proc.poll() is not None: break
     continue
    try: chunk=os.read(master,65536)
    except OSError as e:
     if e.errno==errno.EIO: break
     raise
    if not chunk: break
    data+=chunk
    if len(data)>1048576: self.fail('terminal output limit')
    for kind,allow in [('APPROVE',approve),('EXPORT',publish)]:
     match=re.search(rb'Type ('+kind.encode()+rb' [a-f0-9]{64}) to continue:',data)
     if match and kind not in sent:
      sent.add(kind); os.write(master,(match[1] if allow else b'decline')+b'\n')
   return proc.wait(timeout=2),data.decode(errors='replace'),sent
  finally:
   if proc.poll() is None: proc.kill(); proc.wait()
   os.close(master)
 def test_help(self):
  code,out,_=self.invoke(['--help']); self.assertEqual(code,0); self.assertIn('Usage:',out)
 def test_arity(self): self.assertEqual(self.invoke([])[0],2)
 def test_scope(self): self.assertEqual(self.invoke(['../x','tenant','sum'])[0],2)
 def test_objective_bound(self): self.assertEqual(self.invoke(['actor','tenant','x'*2001])[0],2)
 def test_destination(self): self.assertEqual(self.invoke(['actor','tenant','sum','x.txt'])[0],2)
 def test_disabled(self):
  code,out,_=self.invoke(['actor','tenant','sum'],enabled=False); self.assertEqual(code,2); self.assertIn('LOCAL_MODEL_DISABLED',out)
 def test_pipe(self):
  p=subprocess.run(['node',str(CLI),'actor','tenant','sum'],capture_output=True,timeout=5); self.assertEqual(p.returncode,2); self.assertIn(b'INTERACTIVE_TERMINAL_REQUIRED',p.stderr)
 def model_case(self,approve,publish):
  # Dedicated isolated test runner only; never reuse an occupied local model port.
  server=HTTPServer(('127.0.0.1',11434),Model)
  thread=threading.Thread(target=server.serve_forever,daemon=True); thread.start()
  try:
   with tempfile.TemporaryDirectory() as d:
    path=Path(d)/'record.json'
    code,out,sent=self.invoke(['actor','tenant','sum 2 and 3',str(path)],approve=approve,publish=publish)
    self.assertEqual(code,0 if approve and publish else 3,out)
    self.assertEqual(path.exists(),approve and publish)
    self.assertEqual(sent,{'APPROVE','EXPORT'} if approve else {'APPROVE'})
  finally: server.shutdown(); server.server_close(); thread.join(timeout=2)
 def test_complete(self): self.model_case(True,True)
 def test_decline_execution(self): self.model_case(False,False)
 def test_decline_publication(self): self.model_case(True,False)

if __name__=='__main__': unittest.main()
