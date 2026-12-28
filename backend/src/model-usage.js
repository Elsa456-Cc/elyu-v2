const limit=1e9;
const count=n=>Number.isSafeInteger(n)&&n>=0&&n<=limit;
const obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const has=(x,key)=>obj(x)&&Object.hasOwn(x,key);
// Some compatible providers send both spellings. An ambiguous meter is not a
// confirmed vendor receipt: do not silently select one of two disagreeing values.
function consistentCount(fields){
 const values=fields.filter(([parent,key])=>has(parent,key)).map(([parent,key])=>parent[key]);
 if(!values.length)return undefined;
 return values.every(value=>count(value)&&value===values[0])?values[0]:null;
}
export function usageFormatOf(url){const p=new URL(url).pathname;return /:generateContent$/.test(p)?'gemini':/\/messages\/?$/.test(p)?'anthropic-messages':undefined;}
export function normalizeModelUsage(result,format){
 if(!obj(result))return null;
 let input,output,cached,cacheWrite,reasoning;
 if(format==='gemini'||(!format&&has(result,'usageMetadata'))){
  const u=result.usageMetadata;if(!obj(u)||!count(u.promptTokenCount))return null;
  cached=u.cachedContentTokenCount;if(cached!==undefined&&!count(cached)||cached>u.promptTokenCount)return null;
  const tool=has(u,'toolUsePromptTokenCount')?u.toolUsePromptTokenCount:0;if(!count(tool))return null;
  const answer=u.candidatesTokenCount,thought=u.thoughtsTokenCount,total=u.totalTokenCount;
  if([answer,thought,total].some(x=>x!==undefined&&!count(x)))return null;
  input=u.promptTokenCount+tool;if(answer===undefined&&thought===undefined)return null;
  if((answer===undefined||thought===undefined)&&(total===undefined||total!==input+(answer??0)+(thought??0)))return null;
  output=(answer??0)+(thought??0);reasoning=thought;
  if(total!==undefined&&total!==input+output)return null;
 }else{
  const u=result.usage;if(!obj(u))return null;
  input=consistentCount([[u,'prompt_tokens'],[u,'input_tokens']]);output=consistentCount([[u,'completion_tokens'],[u,'output_tokens']]);
  if(!count(input)||!count(output))return null;
  if(format==='anthropic-messages'){
   const read=u.cache_read_input_tokens,write=u.cache_creation_input_tokens;
   if(read!=null&&!count(read)||write!=null&&!count(write))return null;
   const split=u.cache_creation;if(split!=null){
    if(!obj(split)||!count(split.ephemeral_5m_input_tokens??0)||!count(split.ephemeral_1h_input_tokens??0))return null;
    const sum=(split.ephemeral_5m_input_tokens??0)+(split.ephemeral_1h_input_tokens??0);
    if(write!=null&&write!==sum)return null;cacheWrite=write??sum;
   }else{cacheWrite=write??undefined;}
   if(read!=null)cached=read;input+=(cached??0)+(cacheWrite??0);
  }else{
   if(has(u,'cache_read_input_tokens')||has(u,'cache_creation_input_tokens')||has(u,'cache_creation'))return null;
   const candidates=[u.prompt_tokens_details,u.input_tokens_details].filter(d=>has(d,'cached_tokens')).map(d=>d.cached_tokens);
   if(has(u,'prompt_cache_hit_tokens'))candidates.push(u.prompt_cache_hit_tokens);
   if(has(u,'prompt_cache_miss_tokens')){if(!count(u.prompt_cache_miss_tokens)||u.prompt_cache_miss_tokens>input)return null;candidates.push(input-u.prompt_cache_miss_tokens);}
   if(candidates.some(x=>!count(x)||x!==candidates[0]))return null;
   cached=candidates[0];
  }
  reasoning=consistentCount([[u.output_tokens_details,'reasoning_tokens'],[u.completion_tokens_details,'reasoning_tokens'],[u,'reasoning_tokens']]);
  if(reasoning!==undefined&&(!count(reasoning)||reasoning>output))return null;
  if(has(u,'total_tokens')&&(!count(u.total_tokens)||u.total_tokens!==input+output))return null;
 }
 if(!count(input)||!count(output)||!count(input+output)||(cached??0)+(cacheWrite??0)>input)return null;
 return {inputTokens:input,outputTokens:output,totalTokens:input+output,...(cached!==undefined?{cachedTokens:cached}:{}),...(cacheWrite!==undefined?{cacheWriteTokens:cacheWrite}:{}),...(reasoning!==undefined?{reasoningTokens:reasoning}:{})};
}

