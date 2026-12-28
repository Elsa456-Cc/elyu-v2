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
 p=launch('init');expect('无法再次初始化');done(1)
 check(pw,True);print('restart, refuse duplicate, login and logout OK')
 p=launch('recover');enter('原恢复码',first);password(new);second=save();assert first!=second
 check(new,True);print('recovery and login OK')
 p=launch('replace-code');enter('账户口令',new);enter('旧码将失效','REPLACE')
 expect('请私下保存新恢复码 ([A-Za-z0-9_-]{43})');third=p.match[1]
 enter('输入已保存','');expect('未确认保存');done(1)
 p=launch('confirm');enter('账户口令',new);enter('输入已保存',third);expect('恢复码已确认');done(0)
 check(new,True);print('replace and delayed confirmation OK')
 for path in Path(home).rglob('*'):
  if path.is_file():assert all(v.encode() not in path.read_bytes() for v in [pw,new,first,second,third,claim])
 print('no literal test secrets in remaining files')
with tempfile.TemporaryDirectory() as home:run(home)
