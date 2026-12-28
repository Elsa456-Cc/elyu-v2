// 等模型回复的上限。普通对话模型 28 秒足够；推理模型（DeepSeek reasoner、OpenAI o 系列等）先想再答，常要一两分钟，默认放宽到 90 秒。
// 部署者可以用 MODEL_TIMEOUT_MS 自己定（5000 到 300000 毫秒）。
export const CHAT_MODEL_TIMEOUT_MS=28_000,REASONING_MODEL_TIMEOUT_MS=90_000;
export const isReasoningModel=model=>/reason|thinking|(^|[-/])r1($|[-:])|(^|[-/])o[1-9](-|$)|^gpt-5/i.test(String(model||''));
export function modelTimeoutMs(env={},model=''){const raw=env.MODEL_TIMEOUT_MS;if(typeof raw==='string'&&/^\d{4,6}$/.test(raw.trim())){const n=Number(raw.trim());if(n>=5000&&n<=300000)return n}return isReasoningModel(model)?REASONING_MODEL_TIMEOUT_MS:CHAT_MODEL_TIMEOUT_MS}
