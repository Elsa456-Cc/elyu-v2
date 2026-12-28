import {homedir} from 'node:os';
import {join} from 'node:path';
import {settings} from './live/deepseek.mjs';
import {startLocal} from './local-api.mjs';
if(![4,5].includes(process.argv.length)||process.env.ELYU_REPLAY_FILE)throw Error('Usage: node deepseek-api.mjs PUBLIC_KEY first-chat [/absolute/private.env]');
let live;
try{live=settings(process.argv[4]??join(homedir(),'.config','elyu','deepseek.env'))}catch{console.error('请先运行 node backend/setup.mjs，或检查已有配置路径、权限、预算及密钥。');process.exit(2)}
startLocal({live});
