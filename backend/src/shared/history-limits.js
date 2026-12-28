/* The one source of the chat-history limits. The history window (client) and the request validator (server) both derive from here.
   ES module so the server can import it; in the browser it is loaded as <script type="module"> and also published on globalThis. */
export const HISTORY_KEEP = 12;                                   // window is cut back to this many messages
export const HISTORY_WINDOW_MAX = 22;                             // window may grow to this many before it is cut
export const HISTORY_EXTRA_SLOTS = 9;                             // tool result + tail notes (summary x2, device, listening, emoji menu, reaction feedback, world book x2)
export const HISTORY_SERVER_MAX = HISTORY_WINDOW_MAX + HISTORY_EXTRA_SLOTS;
export const MESSAGE_MAX_CHARS = 1200;                            // one history message, also the limit of one tail note
// Whole-request limits the server enforces, measured the way the server measures them: JSON.stringify(...).length (UTF-16 units) for
// the context, UTF-8 bytes for the memory summary and the raw body. The client checks against these same numbers before sending.
export const CHAT_CONTEXT_MAX_CHARS = 16000;                      // JSON of {persona, memory, history} for /api/chat and /api/voice/chat
export const COMPRESS_CONTEXT_MAX_CHARS = 24000;                  // JSON of {persona, memory, history} for /api/compress
export const MEMORY_SUMMARY_MAX_BYTES = 6000;                     // memory.summary, UTF-8
export const REQUEST_BODY_MAX_BYTES = 96000;                      // raw request body, UTF-8 (Chinese is 3 bytes a character)
// @browser-bind:History
// Persona fields the server keeps (and their length caps). The server fills every one (missing = ''), trims them, and drops anything else.
// Caps match the role card's input maxlength (public/index.html), so a full persona never gets 「不能超过」 on chat.
// look: the avatar's appearance description (vision or hand-written), kept with the avatar, sent in the stable persona part.
export const PERSONA_FIELD_LIMITS = Object.freeze({name: 80, nick: 80, personality: 1400, speaking: 1400, relation: 160, initiative: 200, backstory: 3000, rules: 3000, look: 300});
// @browser-bind:Persona
// The context size exactly as the server counts it: JSON of the {persona, memory, history} it builds after validation.
export function serverContextChars({persona, memory, history} = {}) {
  const str = v => typeof v === 'string' ? v.trim() : '';
  const p = {};
  for (const k of Object.keys(PERSONA_FIELD_LIMITS)) p[k] = str(persona?.[k]);
  return JSON.stringify({persona: p, memory: {summary: str(memory?.summary)}, history: (history || []).map(m => ({role: m?.role, content: str(m?.content)}))}).length;
}
// @browser-bind:Context
