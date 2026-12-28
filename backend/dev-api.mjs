import {startLocal} from './local-api.mjs';
if(process.argv.length!==4)throw Error('Usage: node dev-api.mjs APPROVED_DEVICE_PUBLIC_KEY first-chat');
startLocal();
