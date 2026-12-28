import {profiles} from './providers.mjs';
import {mkdirSync,writeFileSync} from 'node:fs';
const folder=new URL('../../examples/providers/',import.meta.url);
mkdirSync(folder,{recursive:true});
for(const {name,format,keyEnv} of [...Object.values(profiles),{name:'custom',format:'chat-completions',keyEnv:'ELYU_CUSTOM_KEY'}]){
 const rows=['# Offline template. Replace model before enabling a host transport.',
 'ELYU_PROVIDER='+name,'ELYU_FORMAT='+format,'ELYU_MODEL='+(name==='deepseek'?'deepseek-flash':'replace-with-your-model'),
 'ELYU_MAX_OUTPUT=256','ELYU_KEY_ENV='+keyEnv];
 if(name==='deepseek')rows.push('ELYU_THINKING=disabled');
 if(name==='custom')rows.push('ELYU_ENDPOINT=https://example.invalid/v1/chat/completions');
 writeFileSync(new URL(name+'.env.example',folder),rows.join('\n')+'\n');
}
