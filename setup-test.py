"""Terminal tests in temporary HOME only. No external calls."""
import os,pexpect,subprocess,secrets,tempfile
from pathlib import Path
with tempfile.TemporaryDirectory() as home:
 env={'HOME':home,'PATH':os.environ['PATH']}
 path=Path(home)/'.config/elyu/deepseek.env'
 args=['backend/setup.mjs']
 sample='fixture-'+secrets.token_hex(24)
 def launch():
  return pexpect.spawn('node',args,env=env,encoding='utf8',timeout=5)
 def finish(p,code):
  p.expect(pexpect.EOF);p.close()
  assert sample not in p.before and p.exitstatus==code
 def start():
  p=launch();p.expect('隐藏输入');return p
 result=subprocess.run(['node',*args],env=env,input=sample,text=True,capture_output=True)
 assert result.returncode==2 and sample not in result.stderr+result.stdout and not path.exists()
 print('pipe rejected OK')
 for value,status in [('',0),('abc',2),('broken\tvalue',2),(None,130)]:
  p=start()
  if value is None:p.sendcontrol('c')
  else:p.sendline(value)
  finish(p,status);assert not path.exists()
 print('empty, malformed, Ctrl+C OK')
 p=start();q=start();p.sendline(sample);finish(p,0)
 assert path.stat().st_mode&0o777==0o600 and path.parent.stat().st_mode&0o777==0o700
 assert path.read_text().splitlines()==['ELYU_LIVE=deepseek-flash','ELYU_LIMIT_FEN=150','GROUP_DEEPSEEK_KEY='+sample]
 before=path.read_bytes();q.sendline('another-test-value');finish(q,1)
 assert path.read_bytes()==before and list(path.parent.iterdir())==[path]
 print('hidden input, permissions, no overwrite on concurrent creation OK')
 path.write_text(path.read_text().replace('FEN=150','FEN=2'))
 before=path.read_bytes();finish(launch(),0);assert path.read_bytes()==before
 path.chmod(0o644);finish(launch(),2);assert path.read_bytes()==before
 print('existing custom budget preserved, unsafe permissions rejected OK')
