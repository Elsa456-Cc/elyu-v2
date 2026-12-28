// Only the application-bundled cognitive module is executable. The writable
// data directory may contain settings and state, never runtime JavaScript.
import fs from 'node:fs';import path from 'node:path';
import * as official from './index.mjs';
import {readExtraOutputRules} from './output-policy.mjs';
export const INTERFACE_VERSION = 1;
const CONFIG_LIMIT = 65536;
function readConfig(dataDir) {
  const file = path.join(dataDir, 'cognition-config.json');
  if (!fs.existsSync(file)) return {};
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > CONFIG_LIMIT) throw Error('COGNITION_CONFIG_INVALID');
  const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('COGNITION_CONFIG_INVALID');
  return value;
}
export async function loadCognitionModule({dataDir, setting, loadRules=()=>readExtraOutputRules(dataDir), logger = console, hooks = {}}) {
  const dataFile = path.join(dataDir, 'local-cognition.sqlite');
  try { if (fs.lstatSync(dataFile).isSymbolicLink()) throw Error('LINKED_COGNITION_FILE'); }
  catch (e) { if (e?.code !== 'ENOENT') throw e; }
  let config = {};
  try { config = readConfig(dataDir); } catch { logger?.warn?.('Elyu 认知配置无效，按默认配置运行。'); }
  const ignored = Boolean((setting && setting !== 'official') || fs.existsSync(path.join(dataDir,'cognition-module')));
  if (ignored) logger?.warn?.('Elyu 已停用数据目录内的第三方认知模块，只加载内置模块。');
  let instance;
  try { instance = official.createCognitionModule({dataFile, loadRules, logger, config, hooks}); }
  catch (e) { if (e?.message !== 'LOCAL_COGNITION_INVALID_CONFIG') throw e; logger?.warn?.('Elyu 认知模块配置 cognition-config.json 里的 timeoutMs 要在 5000 到 85000 之间，已按默认值运行。'); instance = official.createCognitionModule({dataFile, loadRules, logger, config:{}, hooks}); }
  return {instance, manifest:official.manifest, source:'official', ...(ignored ? {fallback:'CUSTOM_MODULE_DISABLED'} : {})};
}
