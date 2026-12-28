// Optional, request-local expression assistance. This deliberately is not a
// source/identity/time authority, user profile, permission or task contract.
const INTENTS = new Set(['share','joy','vent','comfort','practical-help','advice','play','quiet','end','unclear']);
const TAGS = new Set(['direct-request','explicit-preference','topic-context','prior-message','conflicting-context']);
const CONFIDENCE = new Set(['low','medium','high']);
const CLARIFY = new Set(['none','optional']);
const IMPACT = new Set(['none','style-only']);
const exact=(v,fields)=>!!v&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===fields.length&&fields.every(k=>Object.hasOwn(v,k));
export const INTERACTION_PROMPT =
  '\n可选当轮互动观察：如果明确有帮助，可在原JSON额外包含interactionObservation（不需要就省略；不改变原字段）。不必凑候选：允许一个对象，或1至3个不同意图的对象数组。' +
  ' 它只帮助选择当轮自然表达；不得分析人格、诊断心理、推测关系、推断许可或代用户行动；不输出自由文本解释。' +
  ' 可用意图 share/joy/vent/comfort/practical-help/advice/play/quiet/end/unclear。' +
  ' 每个候选对象固定字段 intent、support、counter、confidence、expiry、clarify、impact。' +
  ' support/counter各最多3项，每项为{index,tag}，index从本轮最后一段真实聊天历史倒数起，0为最新用户消息，最多向前11条；不引用人设、摘要、附注或非聊天资料。' +
  ' tag仅 direct-request/explicit-preference/topic-context/prior-message/conflicting-context；不复制消息文本。' +
  ' confidence仅low/medium/high；expiry固定turn；clarify仅none/optional；impact仅none/style-only。' +
  ' 至少一条支持引用当前用户消息；反证或模糊时只能低置信。多候选不是多个独立证据，共用当前消息时不叠加影响；候选有实质冲突、证据重合或不确定时，降低置信且不作表达影响。只有表达倾向，不改变事实、关系、权限、停止、拒绝或其他安全规则；停止、安全、明确当前要求优先。' +
  ' 区分分享、玩笑、倾诉、安慰、建议、做事和想结束；不要凭标点或一个词判定，别硬找潜台词。' +
  ' 如用户愿意分享就自然接话，不机械追问、安抚或输出观察字段给用户。';
export function createInteractionObservation({history,turn,enabled=false}={}){
  // Snapshot roles only. Never retain message content; no reference survives a turn.
  const roles=enabled===true&&turn!==null&&typeof turn==='object'&&Array.isArray(history)&&history.length&&history.at(-1)?.role==='user'
    ? history.slice(-12).reverse().map(m=>m?.role) : [];
  let open=roles.length>0, used=false;
  return Object.freeze({
    parse(value,currentTurn){
      if(!open||used||currentTurn!==turn)return null;
      used=true;
      try{
        const one=value=>{
          if(!exact(value,['intent','support','counter','confidence','expiry','clarify','impact'])||
             !INTENTS.has(value.intent)||!CONFIDENCE.has(value.confidence)||value.expiry!=='turn'||
             !CLARIFY.has(value.clarify)||!IMPACT.has(value.impact))return null;
          const refs=entries=>{
            if(!Array.isArray(entries)||entries.length>3)return null;
            const seen=new Set(),out=[];
            for(const ref of entries){
              if(!exact(ref,['index','tag'])||!Number.isInteger(ref.index)||ref.index<0||ref.index>=roles.length||
                 !['user','assistant'].includes(roles[ref.index])||!TAGS.has(ref.tag)||seen.has(ref.index))return null;
              seen.add(ref.index);out.push(Object.freeze({index:ref.index,tag:ref.tag}));
            }
            return Object.freeze(out);
          };
          const support=refs(value.support),counter=refs(value.counter);
          if(!support||!counter||!support.some(r=>r.index===0)||counter.some(r=>support.some(s=>r.index===s.index)))return null;
          // Structural references alone never establish what the user meant.
          // Counterevidence or ambiguity can only reduce confidence, not promote it.
          const confidence=counter.length||value.intent==='unclear'?'low':value.confidence;
          return Object.freeze({intent:value.intent,support,counter,confidence,expiry:'turn',
            clarify:value.clarify,impact:confidence==='low'?'none':value.impact});
        };
        // Keep the existing optional single-object result shape. An explicitly
        // supplied array is atomic: malformed or duplicate candidate invalidates it.
        if(!Array.isArray(value))return one(value);
        if(value.length<1||value.length>3)return null;
        const candidates=value.map(one);
        if(candidates.some(v=>!v)||new Set(candidates.map(v=>v.intent)).size!==candidates.length)return null;
        if(candidates.length===1)return Object.freeze(candidates);
        // Every candidate must reference the current user turn; shared anchor is
        // not independent evidence. Multiple candidates can never increase impact.
        // A genuinely ambiguous/countered candidate or repeated additional source
        // reduces the whole set's confidence; otherwise preserve individual values.
        const seen=new Set();let ambiguous=candidates.some(c=>c.confidence==='low'||c.counter.length>0);
        for(const c of candidates)for(const ref of [...c.support,...c.counter]){
          if(ref.index===0)continue;
          if(seen.has(ref.index))ambiguous=true;
          seen.add(ref.index);
        }
        return Object.freeze(candidates.map(c=>Object.freeze({...c,confidence:ambiguous?'low':c.confidence,impact:'none'})));
      }catch{return null;}
    },
    close(){open=false;roles.length=0;}
  });
}
