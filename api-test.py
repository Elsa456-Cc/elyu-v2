import pexpect, tempfile, os, secrets, pathlib
from pathlib import Path
def run(home):
 def launch(command):
  return pexpect.spawn('node',['owner.mjs',command],cwd='backend',env={'HOME':home,'PATH':os.environ['PATH']},encoding='utf8',timeout=8)
 def expect(pattern):
  if p.expect([pattern,pexpect.EOF,pexpect.TIMEOUT])!=0:raise AssertionError('missing prompt '+pattern)
 def enter(prompt,value):
  expect(prompt+'.*?（隐藏输入） '); p.sendline(value)
 def done(status):
  p.expect(pexpect.EOF);p.close();assert p.exitstatus==status
 def check(password,ok):
  nonlocal p
  p=launch('check');enter('账户口令',password);expect('已注销' if ok else '登录未通过');done(0 if ok else 1)
 def password(value):
  enter('新口令',value);enter('重复口令',value)
 def save():
  expect('请私下保存新恢复码 ([A-Za-z0-9_-]{43})');code=p.match[1]
  enter('输入已保存',code);expect('恢复码已确认');done(0);return code
 pw=secrets.token_hex(14); new=secrets.token_hex(14)
 p=launch('init');expect('仅本次进程） ([A-Za-z0-9_-]{24})');claim=p.match[1]
 enter('输入认领码',claim);password(pw);first=save();print('init and confirmation OK')

 import subprocess
 env={'HOME':home,'PATH':os.environ['PATH']}
 key=subprocess.check_output(['node','examples/client.mjs','key'],env=env,text=True).strip()
 import http.server, http.client, threading
 class Proxy(http.server.BaseHTTPRequestHandler):
  def log_message(self,*args):pass
  def forward(self):
   upstream=http.client.HTTPConnection('127.0.0.1',8787,timeout=5)
   try:
    headers={k:v for k,v in self.headers.items() if k.lower() not in ['host','connection']}
    upstream.request(self.command,self.path,self.rfile.read(int(self.headers.get('content-length','0'))),headers)
    res=upstream.getresponse()
    self.send_response(res.status)
    for k,v in res.getheaders():
     if k.lower() not in ('connection','transfer-encoding','keep-alive'):self.send_header(k,v)
    self.end_headers()
    while True:
     block=res.read1(4096)
     if not block:break
     self.wfile.write(block)
   except (ConnectionResetError,BrokenPipeError):pass
   finally:upstream.close()
  do_POST=do_OPTIONS=forward
 for i in range(2):
  if os.getenv('REPLAY_TEST'):
   name=('deepseek','gemini')[i]
   print('offline replay',name)
   env['ELYU_REPLAY_FILE']='examples/providers/'+name+'.env.example'
  server=subprocess.Popen(['node','backend/dev-api.mjs',key,'first-chat'],env=env,stdout=subprocess.PIPE)
  try:
   assert b'ready' in server.stdout.readline()
   if i:
    proxy=http.server.ThreadingHTTPServer(('127.0.0.1',5173),Proxy)
    threading.Thread(target=proxy.serve_forever,daemon=True).start()
   print('proxy after restart' if i else 'direct client')
   p=pexpect.spawn('node',['examples/client.mjs','--test']+(['--proxy'] if i else []),env=env,encoding='utf8',timeout=12)
   expect('preflight OK');print('five preflights OK')
   enter('口令',pw);p.expect(pexpect.EOF);p.close()
   for marker in ['account only: no chat OK','lease OK','renew OK','v1 SSE OK','SSE complete','client abort OK','logout during stream OK']:
    assert marker in p.before,marker
    print(marker)
   assert ('enroll OK' in p.before)==(i==0)
   assert p.exitstatus==0
  finally:
   if i:proxy.shutdown();proxy.server_close()
   server.terminate();assert server.wait(timeout=10)==0
 check(pw,True)
with tempfile.TemporaryDirectory() as home:run(home)
