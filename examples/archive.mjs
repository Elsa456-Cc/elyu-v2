// Synthetic snapshot, no production database access.
import {exportArchive,importArchive,mergeArchive} from '../backend/protocol/adapters.mjs';
const scope={deploymentId:'demo',ownerId:'local',roleId:'default',conversationId:'first-chat'};
const at='2026-12-27T01:00:00.000Z';
const item={v:1,scope,revision:1,at,state:'active'};
const example={v:1,scope,exportedAt:at,
 messages:[{...item,id:'m1',role:'user',parts:[{type:'text',text:'记住我喜欢阴天'}]}],
 memories:[{...item,id:'r1',source:{kind:'conversation',id:'m1'},text:'喜欢阴天'}]};
const restored=importArchive(exportArchive(example,scope),scope);
console.log(exportArchive(mergeArchive({...example,messages:[],memories:[]},restored,scope),scope));
