// Mandatory predicates are application code, independent of UI assets, customer JSON,
// and the optional second model review. This module is only loaded for official cognition.
import fs from 'node:fs';
import path from 'node:path';
import {containsPolicyDisclosure} from './policy.mjs';
import {scanSensitive} from '../../src/shared/sensitive-core.js';

export const mustBlockOfficialOutput = draft =>
  containsPolicyDisclosure(draft) || scanSensitive(draft).length > 0;

const invalid = () => Error('LOCAL_COGNITION_FILTER_UNAVAILABLE');
const MAX_BYTES=65536;
function only(obj, keys) {
  return obj && typeof obj==='object' && !Array.isArray(obj) &&
    Object.getPrototypeOf(obj) === Object.prototype && Object.keys(obj).every(k=>keys.includes(k));
}
export function additionalOutputTerms(config) {
  if (!only(config,['version','rules']) || config.version!==1 || !Array.isArray(config.rules) ||
      config.rules.length>100) throw invalid();
  const seen=new Set(), terms=[];
  for (const rule of config.rules) {
    if (!only(rule,['id','text','enabled']) || typeof rule.id!=='string' || !rule.id.trim() ||
        rule.id.length>80 || seen.has(rule.id) || typeof rule.text!=='string' || !rule.text.trim() ||
        rule.text.length>80 || ('enabled' in rule && typeof rule.enabled!=='boolean')) throw invalid();
    seen.add(rule.id);
    if (rule.enabled!==false) terms.push(rule.text);
  }
  return Object.freeze(terms);
}

// A fixed local file, not an executable plugin and not an HTTP-supplied path.
// Absence means no extra restrictions; a damaged file does NOT silently turn off its rules.
export function readExtraOutputRules(dataDir) {
  const file=path.join(dataDir,'cognition-output-rules.json');
  let fd;
  try {
    let before;
    try {before=fs.lstatSync(file)} catch(e) {if(e.code==='ENOENT')return {version:1,rules:[]}; throw e}
    if(!before.isFile()||before.size>MAX_BYTES)throw invalid();
    fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0));
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.ino!==before.ino||stat.dev!==before.dev||stat.size>MAX_BYTES)throw invalid();
    const bytes=Buffer.alloc(MAX_BYTES+1);let used=0;
    while(used<bytes.length) {const n=fs.readSync(fd,bytes,used,bytes.length-used,null);if(!n)break;used+=n}
    if(used>MAX_BYTES || used!==stat.size)throw invalid();
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,used)));
  } catch {throw invalid()} finally {if(fd!==undefined)fs.closeSync(fd)}
}
