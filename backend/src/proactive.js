// 主动消息（第 2 版）：角色自己找你。
// 旧的「查岗」只看「你多少分钟没说话」，提示词只有人设和记忆摘要，写死 OpenAI，重启后整批跳过，所以总是一句「你在干嘛」。
// 这一版：
// - 该不该发由确定的条件判断（开关、免打扰、每日上限、最小间隔、你刚在聊、连续两条没回就停、角色按作息在睡觉），条件不满足一律不调模型。
// - 生成走普通单聊那条路（handler 的 /api/chat）：同一模型线路、同一预算、同一本地认知审核、同一外貌和表情包，系统前缀和聊天时一字不差，缓存能命中。
// - 素材是角色自己的：最近聊天、最近生活经历和日记、此刻时间、距离上次聊天多久、你今天的打卡。模型觉得没什么自然想说的可以回 [[不发]]。
// - 消息存在 SQLite，推送失败按 1 分钟、5 分钟、30 分钟重试；推送不到也留在收件箱，下次打开应用时进聊天。重启后按时间戳接着算。
import {validateSubscription} from './checkin-logic.js';
import {sendPush,PROVEN_PUSH_NOT_SENT} from './webpush.js';
import {PROVEN_NO_PROVIDER_DISPATCH} from './budget-fetch.js';
import {MESSAGE_MAX_CHARS} from './shared/history-limits.js';

export const FREQUENCIES = Object.freeze({
  low: Object.freeze({cap: 1, gapHours: 8, idleHours: 4}),
  mid: Object.freeze({cap: 2, gapHours: 4, idleHours: 2}),
  high: Object.freeze({cap: 4, gapHours: 2, idleHours: 1}),
});
export const MAX_UNANSWERED = 2;
const HOUR = 3600000, DAY = 86400000;
const PACK_MAX_AGE = 3 * DAY, INBOX_KEEP = 7 * DAY, DEVICE_KEEP = 30 * DAY;
const PUSH_RETRY = [60000, 300000, 1800000];
const ROLE_ID = /^[a-zA-Z0-9_-]{1,64}$/, CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const SKIP = '[[不发]]';

const b64 = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha = async s => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), n => n.toString(16).padStart(2, '0')).join('');
const minuteOf = v => Number(v.slice(0, 2)) * 60 + Number(v.slice(3));
const text = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
// Match the existing delivery boundary: receipt time is local observation,
// not proof of a client's original observation or a trusted global clock.
const currentPackReceipt = (at, now) => Number.isSafeInteger(at) && at > 0 && at <= now && now - at <= PACK_MAX_AGE;

// 用户所在时区的日期、星期、分钟数
export function localClock(now, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23'}).formatToParts(new Date(now)).map(p => [p.type, p.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return {date, minute: Number(parts.hour) * 60 + Number(parts.minute), weekday: new Date(date + 'T12:00:00Z').getUTCDay(), hour: Number(parts.hour), month: Number(parts.month), day: Number(parts.day)};
}
const inWindow = (minute, start, end) => start === end ? false : start < end ? minute >= start && minute < end : minute >= start || minute < end;
export function inQuiet(now, timeZone, quiet) { return inWindow(localClock(now, timeZone).minute, minuteOf(quiet.start), minuteOf(quiet.end)); }

export function validateSync(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('同步数据无效');
  const timeZone = body.timeZone;
  if (typeof timeZone !== 'string' || timeZone.length > 80) throw Error('时区无效');
  try{new Intl.DateTimeFormat('en', {timeZone}).format()}catch{throw Error('时区无效')}
  const quiet = body.quiet || {};
  if (!CLOCK.test(quiet.start || '') || !CLOCK.test(quiet.end || '')) throw Error('免打扰时间无效');
  const subscription = body.subscription == null ? null : validateSubscription(body.subscription);
  if (!Array.isArray(body.roles) || body.roles.length > 20) throw Error('角色数量无效');
  const seen = new Set();
  const roles = body.roles.map(r => {
    if (!r || !ROLE_ID.test(r.id) || seen.has(r.id)) throw Error('角色编号无效');
    seen.add(r.id);
    if (!['off', 'ai'].includes(r.mode) || !Object.hasOwn(FREQUENCIES, r.freq)) throw Error('主动消息设置无效');
    const lastUserAt = Number.isSafeInteger(r.lastUserAt) && r.lastUserAt >= 0 ? r.lastUserAt : 0;
    let pack = null;
    if (r.mode === 'ai') {
      const p = r.pack;
      if (!p || typeof p !== 'object' || !p.persona || typeof p.persona !== 'object' || !p.memory || typeof p.memory !== 'object') throw Error('角色资料缺失');
      if (!Array.isArray(p.history) || p.history.length > 12 || p.history.some(m => !m || !['user', 'assistant'].includes(m.role) || typeof m.content !== 'string' || !m.content.trim() || m.content.length > MESSAGE_MAX_CHARS)) throw Error('最近聊天格式无效');
      const life = Array.isArray(p.life) ? p.life.slice(-3).map(e => ({at: Number.isSafeInteger(e?.at) ? e.at : 0, title: text(e?.title, 40), description: text(e?.description, 120), mood: text(e?.mood, 8), diary: text(e?.diary, 160)})).filter(e => e.title) : [];
      const habits = Array.isArray(p.habits) ? p.habits.slice(0, 8).map(h => ({name: text(h?.name, 40), done: h?.done === true, ...(h?.mine && typeof h.mine === 'object' && typeof h.mine.done === 'boolean' ? {mine: {done: h.mine.done, note: text(h.mine.note, 60)}} : {})})).filter(h => h.name) : [];
      const schedule = p.schedule && CLOCK.test(p.schedule.wake || '') && CLOCK.test(p.schedule.sleep || '') ? {wake: p.schedule.wake, sleep: p.schedule.sleep} : null;
      const modelId = typeof p.modelId === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(p.modelId) ? p.modelId : undefined;
      const chatLanguage = ['auto', 'zh-CN', 'zh-TW', 'en'].includes(p.chatLanguage) ? p.chatLanguage : 'auto';
      pack = {persona: p.persona, memory: p.memory, history: p.history.map(m => ({role: m.role, content: m.content})), life, habits, schedule, modelId, chatLanguage, localCognition: p.localCognition === true, localCognitionReview: p.localCognitionReview !== false, ...(Array.isArray(p.stickers) && p.stickers.length ? {stickers: p.stickers} : {})};
    }
    if (r.revision !== undefined && (typeof r.revision !== 'string' || !/^[a-f0-9]{32}$/.test(r.revision))) throw Error('主动消息设置版本无效');
    return {id: r.id, mode: r.mode, freq: r.freq, lastUserAt, pack, revision: r.revision};
  });
  return {timeZone, quiet: {start: quiet.start, end: quiet.end}, subscription, roles};
}

// 每个角色每天的随机偏移（同一天同一角色固定），让消息不总在整点、不像闹钟
function jitter(seed, maxMs) { let h = 2166136261; for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0; return h % Math.max(1, maxMs); }

// 不调模型的判断：返回 null 表示可以发，否则返回不发的原因（写进 last_result，方便排查）
export function blockReason(row, device, now) {
  if (row.mode !== 'ai') return 'OFF';
  if (!row.pack || !currentPackReceipt(row.pack_at, now)) return 'STALE';
  if (row.busy_until > now) return 'BUSY';
  const f = FREQUENCIES[row.freq] || FREQUENCIES.mid, clock = localClock(now, device.time_zone), quiet = JSON.parse(device.quiet);
  if (inWindow(clock.minute, minuteOf(quiet.start), minuteOf(quiet.end))) return 'QUIET';
  const pack = JSON.parse(row.pack);
  if (pack.schedule && !inWindow(clock.minute, minuteOf(pack.schedule.wake), minuteOf(pack.schedule.sleep)) && minuteOf(pack.schedule.wake) !== minuteOf(pack.schedule.sleep)) return 'ASLEEP';
  if ((row.day === clock.date ? row.day_count : 0) >= f.cap) return 'DAILY_CAP';
  const answered = row.last_user_at > row.last_sent_at;
  if (!answered && row.unanswered >= MAX_UNANSWERED) return 'UNANSWERED';
  if (now - row.last_user_at < f.idleHours * HOUR) return 'CHATTING';
  if (now - row.last_sent_at < f.gapHours * HOUR) return 'GAP';
  if (now < row.next_at) return 'WAIT';
  return null;
}

const W = '日一二三四五六';
const period = h => h < 5 ? '深夜' : h < 8 ? '清晨' : h < 11 ? '上午' : h < 13 ? '中午' : h < 17 ? '下午' : h < 19 ? '傍晚' : h < 23 ? '晚上' : '深夜';
function gapText(ms) { if (!(ms > 0)) return ''; const h = ms / HOUR; return h < 1 ? '不到一小时' : h < 24 ? `大约${Math.round(h)}小时` : `大约${Math.round(h / 24)}天`; }

// 最后一条「附注」：动态内容都在这里，放在最后，前面的系统前缀和聊天记录不动，缓存能命中。
export function proactiveNote(pack, {now, timeZone, lastUserAt, habitsCurrent = true}) {
  const c = localClock(now, timeZone);
  // Time, the non-user label and the behavioral instructions are mandatory.
  // Fit optional material as whole facts, using the normal chat validator's unit.
  const head = [`【附注 · 这不是对方发来的消息】对方那边现在是${c.month}月${c.day}日 周${W[c.weekday]} ${period(c.hour)} ${String(c.hour).padStart(2, '0')}:${String(c.minute % 60).padStart(2, '0')}。`];
  const gap = lastUserAt ? gapText(now - lastUserAt) : '';
  if (gap) head.push(`距离对方上次给你发消息${gap}。`);
  const tail = `你想到对方了，决定主动发一条消息。从你自己的生活、此刻的时间、你们最近聊过的事里找一个具体、自然的由头，像本人随手发的微信，一两句就好。不要查岗，不要问“在干嘛”“怎么不理我”，不抱怨对方没回，不说空泛的“想你了”。前面聊过的话题别重复开头。如果此刻真的没有自然想说的，只回 ${SKIP}。`;
  const life = (pack.life || []).map(e => {
    const c2 = e.at ? localClock(e.at, timeZone) : null, when = c2 ? `${c2.month}月${c2.day}日` : '';
    return `${when}${e.title}（${e.description}${e.mood ? '，心情' + e.mood : ''}）`;
  });
  const diary = pack.life?.at(-1)?.diary || '';
  const habits = habitsCurrent ? pack.habits || [] : [];
  if (!habitsCurrent && (pack.habits || []).length) head.push('今天的打卡情况未知；不要根据之前的资料推断。');
  const render = (events, diaryText, checkins, omitted = false) => {
    const lines = [...head];
    if (events.length) lines.push('你自己最近的经历：' + events.join('；') + '。');
    if (diaryText) lines.push(`你最近一篇日记里写：${diaryText}`);
    if (checkins.length) lines.push('对方今天的打卡：' + checkins.map(h => h.name + (h.done ? '已完成' : '还没打')).join('、') + '。只有自然时才提，别像提醒软件。');
    const together = checkins.filter(h => h.mine);
    if (together.length) lines.push('你们一起打卡的项目里，你自己今天：' + together.map(h => h.name + (h.mine.done ? '做了' : '没做') + (h.mine.note ? '（' + h.mine.note + '）' : '')).join('、') + '。说起来要和这个一致。');
    if (omitted) lines.push('这里只列部分资料，未列出的内容不要推断。');
    return [...lines, tail].join('\n');
  };
  const full = render(life, diary, habits);
  if (full.length <= MESSAGE_MAX_CHARS) return full;

  // Keep the latest experience and diary first. Then fill from check-ins in
  // their supplied order (both sides of a shared habit are inseparable).
  // Remaining room can hold older experiences, newest first; render chronologically.
  let events = [], diaryText = '', checkins = [];
  const fits = (e, d, h) => render(e, d, h, true).length <= MESSAGE_MAX_CHARS;
  if (life.length && fits([life.at(-1)], diaryText, checkins)) events = [life.at(-1)];
  if (diary && fits(events, diary, checkins)) diaryText = diary;
  for (const h of habits) if (fits(events, diaryText, [...checkins, h])) checkins = [...checkins, h];
  for (let i = life.length - 2; i >= 0; i--) {
    if (fits([life[i], ...events], diaryText, checkins)) events = [life[i], ...events];
  }
  return render(events, diaryText, checkins, true);
}

export class ProactiveCore {
  constructor(sql, env, {clock = () => Date.now(), push = sendPush, chat} = {}) {
    Object.assign(this, {sql, env, clock, push, chat});
    sql.exec(`CREATE TABLE IF NOT EXISTS proactive_devices (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, time_zone TEXT NOT NULL, quiet TEXT NOT NULL, subscription TEXT, updated INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS proactive_roles (device_id TEXT NOT NULL, role_id TEXT NOT NULL, mode TEXT NOT NULL, freq TEXT NOT NULL, pack TEXT, pack_at INTEGER NOT NULL DEFAULT 0, last_user_at INTEGER NOT NULL DEFAULT 0, last_sent_at INTEGER NOT NULL DEFAULT 0, unanswered INTEGER NOT NULL DEFAULT 0, day TEXT NOT NULL DEFAULT '', day_count INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, busy_until INTEGER NOT NULL DEFAULT 0, last_result TEXT NOT NULL DEFAULT '', PRIMARY KEY (device_id, role_id))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS proactive_messages (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, role_id TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL, push_state INTEGER NOT NULL DEFAULT 0, push_attempts INTEGER NOT NULL DEFAULT 0, next_push_at INTEGER NOT NULL DEFAULT 0)`);
    // Separate metadata keeps the original tables readable/writable by the prior binary.
    sql.exec("CREATE TABLE IF NOT EXISTS proactive_device_revisions (id TEXT PRIMARY KEY, revision TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS proactive_role_revisions (device_id TEXT NOT NULL, role_id TEXT NOT NULL, revision TEXT NOT NULL, client_revision TEXT NOT NULL DEFAULT '', generation_claim TEXT NOT NULL DEFAULT '', PRIMARY KEY (device_id,role_id))");
    // Book each logical model attempt separately from delivered messages. The
    // side table keeps the sent count and the prior binary's schema unchanged.
    sql.exec("CREATE TABLE IF NOT EXISTS proactive_attempts (device_id TEXT NOT NULL, role_id TEXT NOT NULL, day TEXT NOT NULL, attempt_count INTEGER NOT NULL, PRIMARY KEY (device_id,role_id,day))");
    sql.exec("CREATE INDEX IF NOT EXISTS proactive_attempts_day ON proactive_attempts (day)");
    // An older binary may have removed rows without touching these side tables.
    sql.exec('DELETE FROM proactive_attempts WHERE NOT EXISTS (SELECT 1 FROM proactive_devices d WHERE d.id=proactive_attempts.device_id)');
    sql.exec('DELETE FROM proactive_device_revisions WHERE NOT EXISTS (SELECT 1 FROM proactive_devices d WHERE d.id=proactive_device_revisions.id)');
    sql.exec('DELETE FROM proactive_role_revisions WHERE NOT EXISTS (SELECT 1 FROM proactive_roles r WHERE r.device_id=proactive_role_revisions.device_id AND r.role_id=proactive_role_revisions.role_id)');
    sql.exec("INSERT OR IGNORE INTO proactive_device_revisions SELECT id,'' FROM proactive_devices");
    sql.exec("INSERT OR IGNORE INTO proactive_role_revisions (device_id,role_id,revision) SELECT device_id,role_id,'' FROM proactive_roles");
  }
  get enabled() { return this.env.PROACTIVE_ENABLED !== 'false'; }
  get pushReady() { return !!(this.env.VAPID_PUBLIC_KEY && this.env.VAPID_PRIVATE_KEY && this.env.VAPID_SUBJECT); }
  status() { return {enabled: this.enabled, push: this.pushReady, publicKey: this.pushReady ? this.env.VAPID_PUBLIC_KEY : '', frequencies: FREQUENCIES, maxUnanswered: MAX_UNANSWERED}; }
  async device(auth) {
    if (typeof auth !== 'string' || auth.length > 160) return null;
    const [id, token] = auth.split('.');
    if (!/^[0-9a-f-]{36}$/.test(id || '') || !/^[A-Za-z0-9_-]{43}$/.test(token || '')) return null;
    const row = this.sql.exec('SELECT * FROM proactive_devices WHERE id=?', id).toArray()[0];
    return row && row.token_hash === await sha(token) ? row : null;
  }
  async register(body) {
    if (!this.enabled) throw Error('DISABLED');
    const config = validateSync(body);
    if (this.sql.exec('SELECT COUNT(*) AS n FROM proactive_devices').toArray()[0].n >= 200) throw Error('设备数量已满');
    const id = crypto.randomUUID(), token = b64(crypto.getRandomValues(new Uint8Array(32)));
    this.sql.exec('INSERT INTO proactive_devices (id,token_hash,time_zone,quiet,subscription,updated) VALUES (?,?,?,?,?,?)', id, await sha(token), config.timeZone, JSON.stringify(config.quiet), config.subscription ? JSON.stringify(config.subscription) : null, this.clock());
    this.sql.exec('INSERT INTO proactive_device_revisions VALUES (?,?)', id, crypto.randomUUID());
    this.store(id, config);
    return {id, token};
  }
  async sync(auth, body) {
    const device = await this.device(auth); if (!device) throw Error('UNAUTHORIZED');
    const config = validateSync(body);
    const live = this.getDevice(device.id);
    if (!live || live.token_hash !== device.token_hash) throw Error('UNAUTHORIZED');
    const quiet = JSON.stringify(config.quiet), subscription = config.subscription ? JSON.stringify(config.subscription) : null;
    const changed = live.time_zone !== config.timeZone || live.quiet !== quiet || live.subscription !== subscription;
    this.sql.exec('UPDATE proactive_devices SET time_zone=?, quiet=?, subscription=?, updated=? WHERE id=?', config.timeZone, quiet, subscription, this.clock(), device.id);
    if (changed) this.sql.exec('UPDATE proactive_device_revisions SET revision=? WHERE id=?', crypto.randomUUID(), device.id);
    if (live.subscription !== subscription) this.stopPushes(device.id);
    else if (live.time_zone !== config.timeZone) this.sql.exec('UPDATE proactive_messages SET push_state=2 WHERE device_id=? AND push_state=0', device.id);
    this.store(device.id, config);
    return {ok: true};
  }
  getDevice(id) { return this.sql.exec('SELECT d.*,r.revision AS settings_revision FROM proactive_devices d JOIN proactive_device_revisions r ON r.id=d.id WHERE d.id=?', id).toArray()[0]; }
  getRole(deviceId, roleId) { return this.sql.exec('SELECT r.*,v.revision AS settings_revision,v.client_revision,v.generation_claim FROM proactive_roles r JOIN proactive_role_revisions v USING (device_id,role_id) WHERE r.device_id=? AND r.role_id=?', deviceId, roleId).toArray()[0]; }
  stopPushes(deviceId) { this.sql.exec('UPDATE proactive_messages SET push_state=2 WHERE device_id=? AND push_state IN (0,3)', deviceId); }
  store(deviceId, config) {
    const now = this.clock(), keep = new Set(config.roles.map(r => r.id));
    for (const old of this.sql.exec('SELECT role_id FROM proactive_roles WHERE device_id=?', deviceId).toArray()) if (!keep.has(old.role_id)) {
      this.sql.exec('DELETE FROM proactive_roles WHERE device_id=? AND role_id=?', deviceId, old.role_id);
      this.sql.exec('DELETE FROM proactive_role_revisions WHERE device_id=? AND role_id=?', deviceId, old.role_id);
      this.sql.exec('DELETE FROM proactive_messages WHERE device_id=? AND role_id=?', deviceId, old.role_id);
    }
    for (const r of config.roles) {
      const row = this.getRole(deviceId, r.id), pack = r.pack ? JSON.stringify(r.pack) : null;
      const consentChanged = r.revision !== undefined && r.revision !== row?.client_revision;
      if (r.mode !== 'ai' || consentChanged) this.sql.exec('DELETE FROM proactive_messages WHERE device_id=? AND role_id=?', deviceId, r.id);
      if (!row) { this.sql.exec('INSERT INTO proactive_roles (device_id,role_id,mode,freq,pack,pack_at,last_user_at,next_at) VALUES (?,?,?,?,?,?,?,?)', deviceId, r.id, r.mode, r.freq, pack, pack ? now : 0, r.lastUserAt, now + jitter(deviceId + r.id, HOUR));
        this.sql.exec('INSERT INTO proactive_role_revisions (device_id,role_id,revision,client_revision) VALUES (?,?,?,?)',deviceId,r.id,crypto.randomUUID(),r.revision||''); continue; }
      // 对方回过消息：连续未回清零，下一次时间往后排
      const replied = r.lastUserAt > row.last_user_at;
      const lastUser = Math.max(row.last_user_at, r.lastUserAt);
      const changed = consentChanged || row.mode !== r.mode || row.freq !== r.freq || row.pack !== pack || replied;
      this.sql.exec('UPDATE proactive_roles SET mode=?,freq=?,pack=?,pack_at=?,last_user_at=?,unanswered=?,next_at=? WHERE device_id=? AND role_id=?', r.mode, r.freq, pack, pack ? now : 0, lastUser, replied ? 0 : row.unanswered, replied ? lastUser + jitter(deviceId + r.id + lastUser, HOUR) : row.next_at, deviceId, r.id);
      if (changed) {
        this.sql.exec('UPDATE proactive_role_revisions SET revision=?,client_revision=? WHERE device_id=? AND role_id=?',crypto.randomUUID(),r.revision ?? row.client_revision,deviceId,r.id);
        // Already committed messages remain in the inbox. Only obsolete,
        // not-yet-dispatched notifications cease to be eligible for retry.
        this.sql.exec('UPDATE proactive_messages SET push_state=2 WHERE device_id=? AND role_id=? AND push_state=0',deviceId,r.id);
      }
      // A new user message is a new idle event, not a replay.
      if (replied) this.sql.exec("UPDATE proactive_role_revisions SET generation_claim='' WHERE device_id=? AND role_id=?",deviceId,r.id);
    }
  }
  async inbox(auth) {
    const device = await this.device(auth); if (!device) throw Error('UNAUTHORIZED');
    return {messages: this.sql.exec('SELECT m.id,m.role_id AS roleId,m.text,m.created AS at,q.client_revision AS revision FROM proactive_messages m JOIN proactive_roles r ON r.device_id=m.device_id AND r.role_id=m.role_id JOIN proactive_role_revisions q ON q.device_id=r.device_id AND q.role_id=r.role_id WHERE m.device_id=? AND r.mode=\'ai\' ORDER BY m.created LIMIT 50', device.id).toArray()};
  }
  async ack(auth, body) {
    const device = await this.device(auth); if (!device) throw Error('UNAUTHORIZED');
    const ids = Array.isArray(body?.ids) ? body.ids.filter(x => typeof x === 'string' && x.length <= 40).slice(0, 50) : [];
    let removed = 0;
    for (const id of ids) removed += this.sql.exec('DELETE FROM proactive_messages WHERE id=? AND device_id=? RETURNING id', id, device.id).toArray().length;
    return {ok: true, removed};
  }
  async disable(auth) {
    const device = await this.device(auth); if (!device) throw Error('UNAUTHORIZED');
    for (const t of ['proactive_messages', 'proactive_roles', 'proactive_role_revisions', 'proactive_attempts']) this.sql.exec(`DELETE FROM ${t} WHERE device_id=?`, device.id);
    this.sql.exec('DELETE FROM proactive_devices WHERE id=?', device.id);
    this.sql.exec('DELETE FROM proactive_device_revisions WHERE id=?', device.id);
    return {ok: true};
  }
  // 发给普通单聊那条路：和你平时聊天用同一条模型线路、预算、审核和系统前缀
  body(pack, note) {
    const history = [...pack.history, {role: 'user', content: note}].slice(-12);
    return {persona: pack.persona, memory: pack.memory, history, chatLanguage: pack.chatLanguage, ...(pack.stickers ? {stickers: pack.stickers} : {}), ...(pack.modelId ? {modelId: pack.modelId} : {}), ...(pack.localCognition ? {localCognition: true, localCognitionReview: pack.localCognitionReview, ...(pack.modelId ? {localCognitionModelId: pack.modelId} : {})} : {})};
  }
  async generate(row, device, now, signal) {
    const pack = JSON.parse(row.pack);
    // The existing server sync receipt can disqualify yesterday’s undated
    // daily facts, not prove when a client observed them. Keep a future or
    // unknown receipt out of today’s check-ins too; do not reset the facts.
    const habitsCurrent = currentPackReceipt(row.pack_at, now) && localClock(row.pack_at, device.time_zone).date === localClock(now, device.time_zone).date;
    const note = proactiveNote(pack, {now, timeZone: device.time_zone, lastUserAt: row.last_user_at, habitsCurrent});
    let reply = '';
    signal?.throwIfAborted();
    try {
      const result=await this.chat(this.body(pack,note),{signal});
      // A denial from a later stage does not establish that an earlier
      // model call was never paid. Only request-local dispatch evidence can
      // release the generation claim automatically.
      if(!result?.ok){
        return result?.[PROVEN_NO_PROVIDER_DISPATCH]===true?{code:'MODEL_NOT_DISPATCHED'}:{code:'MODEL_OUTCOME_UNKNOWN',uncertain:true};
      }
      reply=String(result.reply||'').trim();
    }catch{return {code:'MODEL_OUTCOME_UNKNOWN',uncertain:true};}
    if (!reply || reply.includes(SKIP)) return {code: 'NOTHING_TO_SAY'};
    return {reply: reply.slice(0, 2000)};
  }
  reserveAttempt(row, day, cap, claim) {
    // Seed cautiously with known sends when an installation upgrades mid-day.
    // The single SQLite statement makes the admission/count update indivisible.
    const sent = row.day === day ? row.day_count : 0;
    return this.sql.exec(`
      INSERT INTO proactive_attempts (device_id,role_id,day,attempt_count)
      SELECT ?,?,?,? + 1
      WHERE ? < ? AND EXISTS (
        SELECT 1 FROM proactive_role_revisions
        WHERE device_id=? AND role_id=? AND generation_claim=?
      )
      ON CONFLICT(device_id,role_id,day) DO UPDATE
        SET attempt_count=MAX(attempt_count,?) + 1
        WHERE MAX(attempt_count,?) < ?
      RETURNING attempt_count
    `, row.device_id,row.role_id,day,sent,sent,cap,row.device_id,row.role_id,claim,sent,sent,cap).toArray().length > 0;
  }
  async scheduled({signal}={}) {
    signal?.throwIfAborted();
    if (!this.enabled || typeof this.chat !== 'function') return {skipped: true};
    const now = this.clock();
    this.sql.exec('DELETE FROM proactive_messages WHERE created<?', now - INBOX_KEEP);
    // Keep recent dates even if a role is removed and re-added or the
    // device changes timezone. A local date can differ from UTC by a day.
    this.sql.exec('DELETE FROM proactive_attempts WHERE day<?', new Date(now - 32 * DAY).toISOString().slice(0,10));
    for (const d of this.sql.exec('SELECT id FROM proactive_devices WHERE updated<?', now - DEVICE_KEEP).toArray()) for (const t of ['proactive_messages', 'proactive_roles', 'proactive_role_revisions', 'proactive_attempts']) this.sql.exec(`DELETE FROM ${t} WHERE device_id=?`, d.id);
    this.sql.exec('DELETE FROM proactive_devices WHERE updated<?', now - DEVICE_KEEP);
    this.sql.exec('DELETE FROM proactive_device_revisions WHERE NOT EXISTS (SELECT 1 FROM proactive_devices d WHERE d.id=proactive_device_revisions.id)');
    let generated = 0, skipped = 0;
    for (const queued of this.sql.exec("SELECT device_id,role_id FROM proactive_roles WHERE mode='ai' ORDER BY next_at LIMIT 200").toArray()) {
      signal?.throwIfAborted();
      if (generated >= 4) break;
      const row = this.getRole(queued.device_id, queued.role_id), device = this.getDevice(queued.device_id), startedAt = this.clock();
      if (!row || !device || row.generation_claim) continue;
      const reason = blockReason(row, device, startedAt);
      if (reason) { if (row.last_result !== reason) this.sql.exec('UPDATE proactive_roles SET last_result=? WHERE device_id=? AND role_id=?', reason, row.device_id, row.role_id); continue; }
      const claim = crypto.randomUUID();
      const claimed = this.sql.exec('UPDATE proactive_roles SET busy_until=? WHERE device_id=? AND role_id=? AND busy_until<=? RETURNING role_id', startedAt + 5 * 60000, row.device_id, row.role_id, startedAt).toArray().length;
      if (!claimed) continue;
      this.sql.exec('UPDATE proactive_role_revisions SET generation_claim=? WHERE device_id=? AND role_id=?',claim,row.device_id,row.role_id);
      const day = localClock(startedAt,device.time_zone).date;
      const cap = (FREQUENCIES[row.freq] || FREQUENCIES.mid).cap;
      if (!this.reserveAttempt(row,day,cap,claim)) {
        this.sql.exec("UPDATE proactive_roles SET busy_until=0,last_result='DAILY_CAP' WHERE device_id=? AND role_id=? AND EXISTS (SELECT 1 FROM proactive_role_revisions WHERE device_id=? AND role_id=? AND generation_claim=?)", row.device_id,row.role_id,row.device_id,row.role_id,claim);
        this.clearClaim(row,claim);
        continue;
      }
      generated++;
      const out = await this.generate(row, device, startedAt, signal);
      if (out.code === 'MODEL_NOT_DISPATCHED') {
        this.sql.exec('UPDATE proactive_attempts SET attempt_count=attempt_count-1 WHERE device_id=? AND role_id=? AND day=? AND attempt_count>0', row.device_id,row.role_id,day);
      }
      const live = this.getRole(row.device_id,row.role_id), currentDevice = this.getDevice(row.device_id), finishedAt = this.clock();
      if (!live || live.generation_claim !== claim) continue;
      // Cancellation cannot reverse a provider dispatch or prove its bill.
      // Keep the generation fence for this idle window, and discard even a
      // successful reply that arrives after the deadline/stop. Only verified
      // no-dispatch may release the fence and the reserved attempt.
      if(signal?.aborted){
        skipped++;
        const notDispatched=out.code==='MODEL_NOT_DISPATCHED';
        const reason=out.uncertain?'MODEL_OUTCOME_UNKNOWN':notDispatched?'MODEL_NOT_DISPATCHED':'MODEL_RESULT_DISCARDED';
        this.sql.exec('UPDATE proactive_roles SET busy_until=0,last_result=? WHERE device_id=? AND role_id=?',reason,row.device_id,row.role_id);
        if(notDispatched)this.clearClaim(row,claim);
        continue;
      }
      if(out.uncertain){
        skipped++;
        // Persist the claim, including across a restart. Wait for a new
        // user interaction; a timer alone cannot resolve an unknown bill.
        this.sql.exec("UPDATE proactive_roles SET busy_until=0,last_result='MODEL_OUTCOME_UNKNOWN' WHERE device_id=? AND role_id=?",row.device_id,row.role_id);
        continue;
      }
      if (!this.enabled || !currentDevice || currentDevice.settings_revision !== device.settings_revision ||
          live.settings_revision !== row.settings_revision || finishedAt < startedAt ||
          localClock(finishedAt, currentDevice.time_zone).date !== day ||
          blockReason({...live,busy_until:0}, currentDevice, finishedAt)) {
        skipped++;
        this.sql.exec("UPDATE proactive_roles SET busy_until=0,last_result='STALE' WHERE device_id=? AND role_id=?", row.device_id,row.role_id);
        this.clearClaim(row, claim);
        continue;
      }
      const f = FREQUENCIES[live.freq] || FREQUENCIES.mid, clock = localClock(finishedAt, currentDevice.time_zone);
      if (!out.reply) {
        skipped++;
        const wait = out.code === 'NOTHING_TO_SAY' ? f.gapHours * HOUR / 2 : 30 * 60000;
        this.sql.exec('UPDATE proactive_roles SET busy_until=0,next_at=?,last_result=? WHERE device_id=? AND role_id=?',finishedAt+wait,out.code||'MODEL_FAILED',row.device_id,row.role_id);
        this.clearClaim(row, claim);
        continue;
      }
      const id = crypto.randomUUID(), count = (live.day === clock.date ? live.day_count : 0) + 1;
      this.sql.exec('INSERT INTO proactive_messages (id,device_id,role_id,text,created,push_state,next_push_at) VALUES (?,?,?,?,?,?,?)', id, row.device_id, row.role_id, out.reply, finishedAt, currentDevice.subscription ? 0 : 2, finishedAt);
      this.sql.exec('UPDATE proactive_roles SET busy_until=0,last_sent_at=?,unanswered=?,day=?,day_count=?,next_at=?,last_result=? WHERE device_id=? AND role_id=?',finishedAt,live.last_user_at>live.last_sent_at?1:live.unanswered+1,clock.date,count,finishedAt+f.gapHours*HOUR+jitter(id,f.gapHours*HOUR/2),'SENT',row.device_id,row.role_id);
      this.clearClaim(row, claim);
    }
    const pushed = await this.deliver(this.clock(),{signal});
    return {generated, skipped, ...pushed};
  }
  clearClaim(row, claim) { this.sql.exec("UPDATE proactive_role_revisions SET generation_claim='' WHERE device_id=? AND role_id=? AND generation_claim=?",row.device_id,row.role_id,claim); }
  // 已交给外部推送的请求无法撤回。发出前认领；中途重启时不重投结果未知的请求，收件箱仍保留。
  async deliver(now,{signal}={}) {
    signal?.throwIfAborted();
    if (!this.enabled || !this.pushReady) return {pushed: 0, errors: 0};
    let pushed = 0, errors = 0;
    for (const m of this.sql.exec('SELECT * FROM proactive_messages WHERE push_state=0 AND next_push_at<=? ORDER BY created LIMIT 20', now).toArray()) {
      signal?.throwIfAborted();
      const device = this.getDevice(m.device_id), role = this.getRole(m.device_id,m.role_id), at = this.clock();
      if (!this.enabled) break;
      if (!device?.subscription || role?.mode !== 'ai') { this.sql.exec('UPDATE proactive_messages SET push_state=2 WHERE id=? AND push_state=0', m.id); continue; }
      const pack = JSON.parse(role.pack || 'null'), currentClock = localClock(at, device.time_zone);
      if (!pack || role.last_user_at > m.created || at < m.created || at - m.created > PACK_MAX_AGE ||
          !currentPackReceipt(role.pack_at, at) ||
          currentClock.date !== localClock(m.created, device.time_zone).date) {
        this.sql.exec('UPDATE proactive_messages SET push_state=2 WHERE id=? AND push_state=0', m.id); continue;
      }
      const minute = currentClock.minute, quiet = JSON.parse(device.quiet);
      const sleeping = pack.schedule && minuteOf(pack.schedule.wake) !== minuteOf(pack.schedule.sleep) &&
        !inWindow(minute, minuteOf(pack.schedule.wake), minuteOf(pack.schedule.sleep));
      // A push is delivery of an already committed inbox message, not another
      // generation. Don't reapply its own sent-count/gap; recheck present quiet,
      // sleep and busy windows before using the existing retry schedule.
      if (inWindow(minute, minuteOf(quiet.start), minuteOf(quiet.end)) || sleeping || role.busy_until > at) {
        this.sql.exec('UPDATE proactive_messages SET next_push_at=? WHERE id=? AND push_state=0', at + PUSH_RETRY[0], m.id);
        continue;
      }
      const claim = this.sql.exec('UPDATE proactive_messages SET push_state=3 WHERE id=? AND push_state=0 AND next_push_at<=? RETURNING id', m.id, at).toArray().length;
      if (!claim) continue;
      const title = text(pack.persona?.name, 40) || '角色';
      const body = m.text.replace(/\[\[表情:[^\]]*\]\]/g, '[表情]').replace(/\s+/g, ' ').trim().slice(0, 200) || '发来一条消息';
      let ok = false, gone = false, notSent = false;
      try { const r = await this.push(JSON.parse(device.subscription), {title, body, url: '/?chat=1', kind: 'proactive', tag: 'elyu-proactive-' + m.role_id}, this.env,undefined,{signal}); ok = r.ok; gone = [404, 410].includes(r.status); notSent=r[PROVEN_PUSH_NOT_SENT]===true; }catch{}
      if (!ok&&!gone&&!notSent) {errors++;continue;} // Unknown push outcome: leave claimed, keep inbox.

      if (ok) { pushed++; this.sql.exec('UPDATE proactive_messages SET push_state=1 WHERE id=? AND push_state=3', m.id); continue; }
      errors++;
      const liveDevice = this.getDevice(device.id), liveRole = this.getRole(m.device_id,m.role_id);
      if (!liveDevice || liveDevice.settings_revision !== device.settings_revision || liveDevice.subscription !== device.subscription ||
          liveRole?.mode !== 'ai' || (!gone && liveRole.settings_revision !== role.settings_revision)) {
        this.sql.exec('UPDATE proactive_messages SET push_state=2 WHERE id=? AND push_state=3', m.id);
        continue;
      }
      if (gone) {
        const cleared = this.sql.exec('UPDATE proactive_devices SET subscription=NULL WHERE id=? AND subscription=? AND EXISTS (SELECT 1 FROM proactive_device_revisions WHERE id=? AND revision=?) RETURNING id',device.id,device.subscription,device.id,device.settings_revision).toArray().length;
        if (cleared) { this.sql.exec('UPDATE proactive_device_revisions SET revision=? WHERE id=?',crypto.randomUUID(),device.id); this.stopPushes(device.id); }
        continue;
      }
      const attempts = m.push_attempts + 1;
      this.sql.exec('UPDATE proactive_messages SET push_attempts=?,push_state=?,next_push_at=? WHERE id=? AND push_state=3', attempts, attempts > PUSH_RETRY.length ? 2 : 0, this.clock() + (PUSH_RETRY[attempts - 1] || 0), m.id);
    }
    return {pushed, errors};
  }
  async test(auth) {
    const device = await this.device(auth); if (!device) throw Error('UNAUTHORIZED');
    if (!this.pushReady) throw Error('服务端没有配置推送（VAPID）');
    if (!device.subscription) throw Error('这台设备还没开通知');
    const r = await this.push(JSON.parse(device.subscription), {title: 'Elyu', body: '通知正常，角色想找你的时候会从这里出现。', url: '/?chat=1', kind: 'proactive', tag: 'elyu-proactive-test'}, this.env);
    if (!r.ok) throw Error('推送服务返回 ' + r.status);
    return {ok: true};
  }
}
