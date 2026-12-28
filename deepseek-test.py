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

 import uuid,json
 p=pexpect.spawn('node',['backend/setup.mjs'],env=env,encoding='utf8',timeout=8)
 enter('粘贴 DeepSeek','synthetic-fixture-only')
 expect('配置已保存');done(0)
 print('setup to default config OK')
 rid=str(uuid.uuid4())
 def client(action,marker,success=True):
  nonlocal p
  p=pexpect.spawn('node',['examples/client.mjs',action,rid],env=env,encoding='utf8',timeout=10)
  enter('口令',pw)
  expect(marker)
  p.expect(pexpect.EOF);p.close()
  assert (p.exitstatus==0)==success
 for i in range(2):
  server=subprocess.Popen(['node','--require','./backend/test/local-only.cjs','--import','./backend/test/live-fixture.mjs','backend/deepseek-api.mjs',key,'first-chat'],env={**env,'ELYU_FIXTURE':'1'},stdout=subprocess.PIPE)
  try:
   assert b'DeepSeek Flash ready' in server.stdout.readline()
   if i==0:
    client('--live','"micros":63')
    print('signed client to local provider fixture, usage and estimate OK')
   client('--receipt','"state":"settled"')
   client('--live','DUPLICATE_REQUEST',False)
   assert (Path(home)/'dispatches').read_text()=='1'
   print('receipt and duplicate suppression OK',i)
  finally:
   server.terminate();assert server.wait(timeout=6)==0
with tempfile.TemporaryDirectory() as home:run(home)
