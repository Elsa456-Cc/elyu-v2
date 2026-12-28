// Elyu 官方认知行为模块的入口，实现认知模块接口第 1 版。
// 这是内部接口，不是自部署者数据目录的插件接口。
import {createLocalCognition} from './local-runtime.mjs';
import {POLICY_VERSION} from './policy.mjs';
export const interfaceVersion = 1;
export const manifest = Object.freeze({id:'elyu-official', name:'Elyu 官方认知行为模块', version:POLICY_VERSION, interfaceVersion});
export function createCognitionModule({dataFile, loadRules, logger, config = {}, hooks = {}}) {
  const timeoutMs = config.timeoutMs === undefined ? 85000 : config.timeoutMs;
  return createLocalCognition({file:dataFile, loadRules, logger, timeoutMs, onEvent:hooks.onEvent, interactionObservationEnabled:config.interactionObservationEnabled===true});
}
