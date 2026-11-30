/* 三 AI 協同 — 半自動派單
 * 指揮官（Gemini 免費 API 或關鍵字）拆工作 → 每項送進對應 App → 收回答 → 整合
 * GPLv3
 */
'use strict';

// ---------- 原生橋接（瀏覽器測試時用替身） ----------
const N = window.Native || {
  _p: {},
  http(id, m, url, h, b, t) { setTimeout(() => window.__httpDone(id, 0, '瀏覽器測試模式：沒有網路橋接'), 50); },
  getPref(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return this._p[k] || ''; } },
  setPref(k, v) { try { localStorage.setItem(k, v); } catch (e) { this._p[k] = v; } },
  copy(t) { this._clip = t; }, toast(t) { console.log('toast', t); }, share(t) {}, openUrl(u) { console.log('open', u); },
  sendToApp(pkg, t, w) { this._clip = t; this._sent = { pkg, t }; return 'shared'; },
  isInstalled() { return true; }, readClipboard() { return this._clip || ''; }, version() { return 'dev'; },
};

// ---------- 角色 ----------
const ROLES = {
  gemini: { name: 'Gemini', emoji: '🔍', pkg: 'com.google.android.apps.bard', web: 'https://gemini.google.com/app',
    strength: '上網查最新資訊（價格、法規、補助、新聞、評價）、Google 地圖/YouTube 相關、彙整資料並附來源' },
  chatgpt: { name: 'ChatGPT', emoji: '💡', pkg: 'com.openai.chatgpt', web: 'https://chatgpt.com/',
    strength: '創意發想、文案、FB 貼文、口語化說明、給客人看的文字、第二意見' },
  claude: { name: 'Claude', emoji: '🛠', pkg: 'com.anthropic.claude', web: 'https://claude.ai/new',
    strength: '寫程式、除錯、技術步驟、長篇嚴謹文件、規劃與推理' },
};
const ROLE_KEYS = ['gemini', 'chatgpt', 'claude'];

// ---------- 設定 ----------
const DEFAULT_MODELS = {
  planner: 'gemini-2.5-flash', gemini: 'gemini-2.5-flash',
  openai: 'gpt-5.4-mini', anthropic: 'claude-sonnet-5-5',
  or_gemini: 'google/gemini-2.5-flash', or_chatgpt: 'openai/gpt-5.4-mini', or_claude: 'anthropic/claude-sonnet-5.5',
};
const DEFAULT_CFG = {
  keys: { gemini: '', openai: '', anthropic: '', openrouter: '' },
  models: Object.assign({}, DEFAULT_MODELS),
  autoGemini: true, saver: false, context: true, synth: 'claude', autoAll: false,
  aboutMe: '', useAbout: true,
};
function loadJSON(k, d) { try { const v = N.getPref(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
let cfg = Object.assign({}, DEFAULT_CFG, loadJSON('cfg', {}));
cfg.keys = Object.assign({}, DEFAULT_CFG.keys, cfg.keys || {});
for (const k in cfg.keys) cfg.keys[k] = String(cfg.keys[k] || '').replace(/[\s\u200B-\u200D\uFEFF"'`]/g, '');
cfg.models = Object.assign({}, DEFAULT_MODELS, cfg.models || {});
function saveCfg() { N.setPref('cfg', JSON.stringify(cfg)); }

let hist = loadJSON('history', []);
function saveHistory() {
  if (hist.length > 40) hist = hist.slice(0, 40);
  N.setPref('history', JSON.stringify(hist));
}

let mode = 'auto';
let current = null;          // 目前這一題
let lastClipHandled = '';     // 已處理過的剪貼簿內容

// ---------- 小工具 ----------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}
function fmtTime(ts) {
  const d = new Date(ts), p = n => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
/** 去掉複製時夾帶的空白、換行、引號、隱形字元 */
function cleanKey(k) { return String(k || '').replace(/[\s\u200B-\u200D\uFEFF"'`「」『』]/g, ''); }
function clip(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; }

// ---------- 簡易 Markdown ----------
function md(src) {
  src = String(src || '').replace(/\r\n/g, '\n');
  const blocks = [];
  src = src.replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (m, lang, code) => {
    blocks.push(`<pre class="code"><button class="copy-code">複製</button><code>${esc(code.replace(/\n$/, ''))}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  const inline = s => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/(^|[\s(（])(https?:\/\/[^\s<)）]+)/g, '$1<a href="$2">$2</a>');
  const out = []; let list = null;
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const line of src.split('\n')) {
    let m;
    if (/^\u0000\d+\u0000$/.test(line.trim())) { closeList(); out.push(line.trim()); continue; }
    if ((m = line.match(/^(#{1,4})\s+(.*)/))) { closeList(); out.push(`<h4>${inline(m[2])}</h4>`); continue; }
    if ((m = line.match(/^\s*[-*•]\s+(.*)/))) { if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; } out.push(`<li>${inline(m[1])}</li>`); continue; }
    if ((m = line.match(/^\s*\d+[.)、]\s+(.*)/))) { if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; } out.push(`<li>${inline(m[1])}</li>`); continue; }
    if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) { closeList(); out.push('<hr>'); continue; }
    if (!line.trim()) { closeList(); continue; }
    closeList(); out.push(`<p>${inline(line)}</p>`);
  }
  closeList();
  return out.join('').replace(/\u0000(\d+)\u0000/g, (m, i) => blocks[+i]);
}

// ---------- HTTP（經 Java 代發） ----------
const pending = {};
window.__httpDone = (id, status, body) => { const p = pending[id]; if (p) { delete pending[id]; p({ status, body }); } };
function http(method, url, headers, body, timeoutSec = 180) {
  return new Promise(res => {
    const id = uid(); pending[id] = res;
    N.http(id, method, url, JSON.stringify(headers || {}), body ? JSON.stringify(body) : '', timeoutSec);
  });
}
function apiError(provider, r) {
  let detail = '';
  try { const j = JSON.parse(r.body); detail = (j.error && (j.error.message || j.error.type)) || j.message || ''; } catch (e) { detail = clip(r.body, 120); }
  const who = { gemini: 'Gemini', openai: 'OpenAI', anthropic: 'Claude', openrouter: 'OpenRouter' }[provider] || provider;
  const s = r.status;
  let msg;
  if (s === 0) msg = `${who} 連線失敗或逾時，請檢查網路`;
  else if (s === 400 && /api key|API_KEY/i.test(detail)) msg = `${who} 的 API Key 不正確`;
  else if (s === 401 || s === 403) msg = provider === 'gemini' ? 'Gemini 拒絕這把 Key（401/403）。請確認是從 AI Studio 完整複製、而且那個專案有開 Gemini API' : `${who} 的 API Key 錯誤或沒有權限`;
  else if (s === 402 || /insufficient_quota|credit|balance/i.test(detail)) msg = `${who} 帳戶餘額不足，請儲值`;
  else if (s === 404 || /not found|does not exist|not supported/i.test(detail)) msg = `${who} 模型名稱不存在，請到設定按「抓取可用模型清單」`;
  else if (s === 429) msg = provider === 'gemini' ? 'Gemini 免費額度暫時用完（429），等一分鐘再試，或改按「送到 App」' : `${who} 請求太頻繁或額度用完（429）`;
  else if (s >= 500) msg = `${who} 伺服器忙碌（${s}），稍後再試`;
  else msg = `${who} 錯誤 ${s}`;
  const e = new Error(msg); e.status = s; e.detail = detail; return e;
}

// ---------- 各家 API ----------
const GEM_BASE = 'https://generativelanguage.googleapis.com/v1beta';
/** Key 送法：先用標頭，被拒再改 ?key=（新版 AQ. 金鑰兩種都支援） */
let gemKeyMode = 'header';
function gemReq(method, path, body) {
  const key = cfg.keys.gemini;
  const headers = { 'Content-Type': 'application/json' };
  let url = GEM_BASE + path;
  if (gemKeyMode === 'header') headers['x-goog-api-key'] = key;
  else url += (url.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(key);
  return http(method, url, headers, body);
}
async function gemReqAuto(method, path, body) {
  let r = await gemReq(method, path, body);
  if (r.status === 401 || r.status === 403) {
    gemKeyMode = gemKeyMode === 'header' ? 'query' : 'header';
    const r2 = await gemReq(method, path, body);
    if (r2.status === 200) return r2;
    gemKeyMode = 'header';
  }
  return r;
}
/** 從帳號可用的模型裡挑最適合的 flash 模型 */
function pickGeminiModel(names) {
  const ok = names.filter(n => /^gemini-[\d.]+-flash$/.test(n));
  const pool = ok.length ? ok : names.filter(n => /^gemini-.*flash/.test(n) && !/lite|tts|image|audio|live|thinking/i.test(n));
  if (!pool.length) return '';
  const ver = n => (n.match(/gemini-([\d.]+)/) || [0, '0'])[1].split('.').map(Number);
  pool.sort((a, b) => { const x = ver(a), y = ver(b); return (y[0] - x[0]) || ((y[1] || 0) - (x[1] || 0)) || (a.length - b.length); });
  return pool[0];
}
let gemModels = null;
async function listGeminiModels() {
  const r = await gemReqAuto('GET', '/models?pageSize=200');
  if (r.status !== 200) throw apiError('gemini', r);
  gemModels = (JSON.parse(r.body).models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace(/^models\//, '')).filter(n => /^gemini/.test(n) && !/tts|image|audio|live|embedding/i.test(n));
  return gemModels;
}
/** 設定的模型不能用時，自動換成帳號裡可用的；回傳新模型或 '' */
async function autoFixGeminiModel(bad) {
  try {
    const list = gemModels || await listGeminiModels();
    if (list.includes(bad)) return '';
    const m = pickGeminiModel(list); if (!m) return '';
    if (cfg.models.gemini === bad || !list.includes(cfg.models.gemini)) cfg.models.gemini = m;
    if (cfg.models.planner === bad || !list.includes(cfg.models.planner)) cfg.models.planner = m;
    saveCfg(); return m;
  } catch (e) { return ''; }
}
async function callGemini(model, system, prompt, { search = false, json = false } = {}) {
  const body = { contents: [{ role: 'user', parts: [{ text: prompt }] }] };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (search) body.tools = [{ google_search: {} }];
  if (json) body.generationConfig = { responseMimeType: 'application/json' };
  const path = m => `/models/${encodeURIComponent(m)}:generateContent`;
  let r = await gemReqAuto('POST', path(model), body);
  // 模型下架或新金鑰沒開放這個模型（有時會偽裝成 401/403/404）→ 自動換可用模型
  if ([400, 401, 403, 404].includes(r.status) && !/API_KEY_INVALID|API key not valid/i.test(r.body)) {
    const m = await autoFixGeminiModel(model);
    if (m) { model = m; r = await gemReqAuto('POST', path(model), body); }
  }
  if (r.status === 429) { await sleep(6000); r = await gemReqAuto('POST', path(model), body); }
  if (r.status === 400 && search) { // 有些模型/方案不支援搜尋工具 → 不用搜尋再試
    delete body.tools; r = await gemReqAuto('POST', path(model), body);
  }
  if (r.status !== 200) throw apiError('gemini', r);
  const j = JSON.parse(r.body);
  const c = (j.candidates || [])[0];
  if (!c || !c.content) throw new Error('Gemini 沒有回應內容（可能被安全過濾）');
  const text = (c.content.parts || []).map(p => p.text || '').join('');
  const chunks = (c.groundingMetadata && c.groundingMetadata.groundingChunks) || [];
  const src = chunks.filter(x => x.web).map(x => `- [${x.web.title || '來源'}](${x.web.uri})`);
  return src.length ? `${text}\n\n**來源**\n${src.slice(0, 8).join('\n')}` : text;
}
async function callOpenAICompat(provider, model, system, prompt) {
  const url = provider === 'openrouter' ? 'https://openrouter.ai/api/v1/chat/completions' : 'https://api.openai.com/v1/chat/completions';
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.keys[provider] };
  if (provider === 'openrouter') { headers['HTTP-Referer'] = 'https://github.com/steve19860004/ai-trio'; headers['X-Title'] = 'AI Trio'; }
  const messages = []; if (system) messages.push({ role: 'system', content: system }); messages.push({ role: 'user', content: prompt });
  const r = await http('POST', url, headers, { model, messages });
  if (r.status !== 200) throw apiError(provider, r);
  const j = JSON.parse(r.body);
  const m = j.choices && j.choices[0] && j.choices[0].message;
  if (!m) throw new Error('沒有回應內容');
  return typeof m.content === 'string' ? m.content : (m.content || []).map(x => x.text || '').join('');
}
async function callAnthropic(model, system, prompt) {
  const headers = { 'Content-Type': 'application/json', 'x-api-key': cfg.keys.anthropic, 'anthropic-version': '2023-06-01' };
  const body = { model, max_tokens: 8000, messages: [{ role: 'user', content: prompt }] };
  if (system) body.system = system;
  const r = await http('POST', 'https://api.anthropic.com/v1/messages', headers, body);
  if (r.status !== 200) throw apiError('anthropic', r);
  const j = JSON.parse(r.body);
  return (j.content || []).filter(x => x.type === 'text').map(x => x.text).join('');
}
/** 這個角色能不能用 API 跑？回傳 {provider, model} 或 null */
function apiFor(role) {
  const k = cfg.keys, m = cfg.models;
  if (role === 'gemini') { if (k.gemini) return { provider: 'gemini', model: m.gemini }; if (k.openrouter) return { provider: 'openrouter', model: m.or_gemini }; }
  if (role === 'chatgpt') { if (k.openai) return { provider: 'openai', model: m.openai }; if (k.openrouter) return { provider: 'openrouter', model: m.or_chatgpt }; }
  if (role === 'claude') { if (k.anthropic) return { provider: 'anthropic', model: m.anthropic }; if (k.openrouter) return { provider: 'openrouter', model: m.or_claude }; }
  return null;
}
async function runApi(role, prompt, opts = {}) {
  const a = apiFor(role); if (!a) throw new Error('這個角色沒有設定 API Key');
  const sys = '你是協助台灣使用者的助理，一律用繁體中文回答。';
  if (a.provider === 'gemini') return callGemini(a.model, sys, prompt, { search: role === 'gemini' && opts.search !== false });
  if (a.provider === 'anthropic') return callAnthropic(a.model, sys, prompt);
  return callOpenAICompat(a.provider, a.model, sys, prompt);
}

// ---------- 指揮官 ----------
const PLANNER_SYS = `你是「派工指揮官」，把使用者的需求拆給三個 AI。每個 AI 會在各自的 App 裡收到你寫的提示詞，它們看不到原始對話，所以提示詞要完整、可單獨理解。
三個 AI 的強項：
- gemini：${ROLES.gemini.strength}
- chatgpt：${ROLES.chatgpt.strength}
- claude：${ROLES.claude.strength}
規則：
1. 簡單問題只派 1 項給最適合的 AI，不要硬拆。真的有不同性質的工作才拆，最多 3 項，每個 AI 最多 1 項。
2. 需要用到前一步結果的任務設 stage 2（系統會自動把 stage 1 的回答附在它的提示詞後面），其他設 stage 1。
3. prompt 用繁體中文，具體寫出要做什麼、輸出格式、注意事項；不要提到其他 AI 或「分工」。
4. 使用者在台灣，涉及法規、價格、補助時以台灣為準。
只輸出 JSON，格式：
{"summary":"一句話說明怎麼分工","tasks":[{"role":"gemini","title":"6到12字標題","stage":1,"prompt":"給該 AI 的完整提示詞"}]}`;

const KW = {
  search: /最新|今年|明年|目前|現在|最近|價格|多少錢|行情|新聞|補助|規定|法規|政策|查一下|查詢|幫我查|哪裡買|評價|推薦.*(店|品牌|型號)|比較.*(價|款)|20\d\d|地圖|附近|營業時間|YouTube|影片/i,
  code: /程式|程式碼|code|python|javascript|\bjs\b|apk|\bapp\b|bug|除錯|報錯|錯誤訊息|腳本|script|公式|excel|vba|html|css|java|kotlin|sql|api|github|自動化|爬蟲|網頁製作|架站/i,
  write: /貼文|文案|廣告|標題|寫一封|寫信|回覆客人|slogan|口號|介紹文|故事|改寫|潤飾|行銷|宣傳|DM|影片腳本|自我介紹|祝賀|賀詞/i,
};
function localPlan(q) {
  const s = KW.search.test(q), c = KW.code.test(q), w = KW.write.test(q);
  const tasks = [];
  if (s) tasks.push({ role: 'gemini', title: '查最新資料', stage: 1,
    prompt: `請上網查證並回答以下需求中「需要最新資訊」的部分：列出重點、具體數字或規定、資料日期，並附上來源連結。以台灣為準，用繁體中文。\n\n需求：${q}` });
  if (c) tasks.push({ role: 'claude', title: '程式／技術實作', stage: s ? 2 : 1,
    prompt: `請負責以下需求的程式／技術實作：給出完整可執行的程式碼、安裝與使用步驟，說明要白話好懂，用繁體中文。\n\n需求：${q}` });
  if (w) tasks.push({ role: 'chatgpt', title: '文案／說明撰寫', stage: s ? 2 : 1,
    prompt: `請負責以下需求的文字撰寫：口語、好懂、吸引人、可以直接使用，用繁體中文（台灣用語）。\n\n需求：${q}` });
  if (!tasks.length) {
    tasks.push({ role: 'chatgpt', title: '回答問題', stage: 1, prompt: `${q}\n\n請用繁體中文（台灣用語）、白話回答。` });
    return { summary: '一般問題，交給 ChatGPT 回答', tasks, by: 'local' };
  }
  const names = tasks.map(t => ROLES[t.role].name).join('、');
  return { summary: tasks.length === 1 ? `交給 ${names}` : `拆成 ${tasks.length} 項：${names}`, tasks, by: 'local' };
}
function panelPlan(q) {
  const p = `${q}\n\n請用繁體中文（台灣用語）回答，說明理由。`;
  return { summary: '三家各自回答同一題，最後比較整合', by: 'local',
    tasks: ROLE_KEYS.map(r => ({ role: r, title: `${ROLES[r].name} 的看法`, stage: 1, prompt: p })) };
}
function singlePlan(q, role) {
  return { summary: `只問 ${ROLES[role].name}`, by: 'local',
    tasks: [{ role, title: '回答問題', stage: 1, prompt: q }] };
}
function parsePlan(text) {
  let s = String(text || '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('指揮官輸出格式錯誤');
  const j = JSON.parse(s.slice(a, b + 1));
  const seen = new Set();
  const tasks = (j.tasks || []).filter(t => t && ROLES[t.role] && t.prompt && !seen.has(t.role) && seen.add(t.role))
    .slice(0, 3).map(t => ({ role: t.role, title: clip(t.title || '工作', 16), stage: t.stage === 2 ? 2 : 1, prompt: String(t.prompt) }));
  if (!tasks.length) throw new Error('指揮官沒有派出任何工作');
  if (!tasks.some(t => t.stage === 1)) tasks.forEach(t => t.stage = 1);
  return { summary: j.summary || `拆成 ${tasks.length} 項`, tasks, by: 'gemini' };
}
async function makePlan(q) {
  if (mode === 'panel') return panelPlan(q);
  if (ROLES[mode]) return singlePlan(q, mode);
  if (!cfg.keys.gemini || cfg.saver) return localPlan(q);
  try {
    const txt = await callGemini(cfg.models.planner, PLANNER_SYS, (cfg.useAbout && cfg.aboutMe ? `使用者背景（不用寫進提示詞，系統會自動附上）：\n${cfg.aboutMe}\n\n` : '') + `使用者需求：\n${q}`, { json: true });
    return parsePlan(txt);
  } catch (e) {
    const p = localPlan(q); p.note = `指揮官沒回應（${e.message}），先用關鍵字分派`; return p;
  }
}

// ---------- 一輪（run） ----------
function contextPrefix() {
  if (!cfg.context) return '';
  const prev = hist.find(h => h.id !== (current && current.id) && (h.final || h.tasks.some(t => t.answer)));
  if (!prev || Date.now() - prev.t > 6 * 3600e3) return '';
  const ans = prev.final || prev.tasks.filter(t => t.answer).map(t => t.answer).join('\n\n');
  return `（背景：這是接續先前的問題「${clip(prev.q, 120)}」，當時的結論摘要：${clip(ans.replace(/\s+/g, ' '), 600)}）\n\n`;
}
/** 「關於我」：每次送出都帶上，讓三家 AI 一開始就知道你是誰 */
const ABOUT_SAMPLE = `我是台灣的冷氣師傅（安裝、維修、保養），也會自己做免 Root 的 Android 小工具。
- 一律用繁體中文、台灣用語回答
- 寫給客人看的內容要白話、好懂，不要太多專業術語
- 手機／Android 相關只要免 Root 的方法
- 我的手機：iQOO 15（陸版）、小米 14 Pro（陸版）`;
function aboutPrefix() {
  const a = String(cfg.aboutMe || '').trim();
  return cfg.useAbout && a ? `【關於我，回答時請參考】\n${a}\n\n【這次的需求】\n` : '';
}
function promptFor(run, task) {
  let p = aboutPrefix() + (run.ctx || '') + task.prompt;
  if (task.stage === 2) {
    const prior = run.tasks.filter(t => t.stage === 1 && t.answer);
    if (prior.length) p += '\n\n【先前查到／完成的內容，請參考】\n' + prior.map(t => `◆ ${t.title}\n${t.answer}`).join('\n\n');
  }
  return p;
}
function synthPrompt(run) {
  const done = run.tasks.filter(t => t.answer);
  const head = run.mode === 'panel'
    ? '以下是三個不同 AI 對同一個問題的回答。請比較整合：先列出共同結論，再指出彼此不同或可能有錯的地方並判斷哪個較可信，最後給一份完整的最終答案。'
    : '以下是幾個 AI 分工完成的結果。請整合成一份完整、不重複、可以直接使用的最終答案；程式碼要保留完整；如果各部分說法互相矛盾，指出來並判斷哪個較可信。';
  return aboutPrefix() + `${head}\n用繁體中文（台灣用語）。\n\n【原始需求】\n${run.q}\n\n` +
    done.map(t => `【${t.title}】\n${t.answer}`).join('\n\n');
}
function needsSynth(run) { return run.tasks.length > 1; }

async function ask(q) {
  q = q.trim(); if (!q) return;
  $('#welcome') && $('#welcome').classList.add('hidden');
  const run = { id: uid(), t: Date.now(), q, mode, tasks: [], final: '', summary: '', planning: true };
  run.ctx = contextPrefix();
  current = run;
  hist.unshift(run); saveHistory();
  renderAll();
  const plan = await makePlan(q);
  run.planning = false;
  run.summary = plan.summary; run.by = plan.by; run.note = plan.note || '';
  run.tasks = plan.tasks.map(t => Object.assign({ id: uid(), status: 'idle', answer: '', via: '', err: '' }, t));
  saveHistory(); renderAll();
  autoRun(run);
}

/** 依設定自動用 API 跑能跑的工作 */
function autoRun(run) {
  if (run !== current) return;
  const stage1Done = run.tasks.filter(t => t.stage === 1).every(t => t.answer);
  for (const t of run.tasks) {
    if (t.status !== 'idle' || t.answer || t.autoTried) continue;
    if (t.stage === 2 && !stage1Done) continue;
    const a = apiFor(t.role); if (!a) continue;
    const allowed = cfg.autoAll || (t.role === 'gemini' && a.provider === 'gemini' && cfg.autoGemini);
    if (allowed) { t.autoTried = true; runTaskApi(run, t); }
  }
  if (cfg.autoAll && needsSynth(run) && !run.final && !run.synthBusy && run.tasks.every(t => t.answer) && apiFor(cfg.synth)) synthApi(run);
}
async function runTaskApi(run, t) {
  t.status = 'running'; t.err = ''; renderRun(run);
  try {
    const ans = await runApi(t.role, promptFor(run, t));
    t.answer = ans; t.status = 'done'; t.via = ROLES[t.role].name + ' API';
  } catch (e) {
    t.status = 'idle'; t.err = e.message;
  }
  saveHistory(); renderRun(run); autoRun(run);
}
function sendTask(run, t) {
  const r = ROLES[t.role], p = promptFor(run, t);
  if (t.stage === 2 && run.tasks.some(x => x.stage === 1 && !x.answer)) toast('提醒：第 1 步還沒全部回來，這次送出不會附上那些結果', 3500);
  const how = N.sendToApp(r.pkg, p, webUrl(t.role, p));
  lastClipHandled = p;
  t.status = 'sent'; t.via = r.name + ' App'; saveHistory(); renderRun(run);
  if (how === 'opened') toast(`已複製提示詞，在 ${r.name} 輸入框長按「貼上」再送出`, 4000);
  else if (how === 'web') toast(`沒找到 ${r.name} App，改開網頁版；提示詞已複製`, 4000);
  else if (how === 'fail') toast('打不開，提示詞已複製，請自行貼上', 4000);
}
function webUrl(role, p) {
  const short = p.length < 1500;
  if (role === 'chatgpt') return short ? 'https://chatgpt.com/?q=' + encodeURIComponent(p) : 'https://chatgpt.com/';
  if (role === 'claude') return short ? 'https://claude.ai/new?q=' + encodeURIComponent(p) : 'https://claude.ai/new';
  return ROLES[role].web;
}
function sendSynth(run) {
  const role = cfg.synth, r = ROLES[role], p = synthPrompt(run);
  const how = N.sendToApp(r.pkg, p, r.web);
  lastClipHandled = p; run.synthSent = true; saveHistory(); renderRun(run);
  toast(how === 'shared' ? `已送到 ${r.name}，回答後複製回來` : `已複製整合提示詞，在 ${r.name} 貼上送出`, 3500);
}
async function synthApi(run) {
  run.synthBusy = true; run.synthErr = ''; renderRun(run);
  try { run.final = await runApi(cfg.synth, synthPrompt(run), { search: false }); run.finalVia = ROLES[cfg.synth].name + ' API'; }
  catch (e) { run.synthErr = e.message; }
  run.synthBusy = false; saveHistory(); renderRun(run);
}
function setAnswer(run, targetId, text) {
  text = String(text || '').trim(); if (!text) return;
  if (targetId === 'final') { run.final = text; run.finalVia = run.finalVia || ROLES[cfg.synth].name + ' App'; }
  else {
    const t = run.tasks.find(x => x.id === targetId); if (!t) return;
    t.answer = text; t.status = 'done'; t.err = ''; t.via = ROLES[t.role].name + ' App';
  }
  saveHistory(); renderRun(run); autoRun(run);
  toast('已放入');
}
/** 目前在等誰的回答（第一個） */
function waitingTargets(run) {
  if (!run) return [];
  const list = run.tasks.filter(t => !t.answer).map(t => ({ id: t.id, label: `${ROLES[t.role].emoji} ${ROLES[t.role].name}：${t.title}`, sent: t.status === 'sent' }));
  if (needsSynth(run) && !run.final && run.tasks.some(t => t.answer)) list.push({ id: 'final', label: '⭐ 最終整合答案', sent: !!run.synthSent });
  list.sort((a, b) => (b.sent ? 1 : 0) - (a.sent ? 1 : 0));
  return list;
}

// ---------- 剪貼簿偵測 ----------
function isOwnPrompt(text) {
  if (!current) return false;
  if (text === lastClipHandled) return true;
  return current.tasks.some(t => text === promptFor(current, t)) || text === synthPrompt(current);
}
window.onAppFocus = () => {
  if (!current) return;
  const targets = waitingTargets(current);
  if (!targets.some(t => t.sent)) return;          // 沒送出過就不讀剪貼簿（避免系統跳「已讀取剪貼簿」）
  const text = (N.readClipboard() || '').trim();
  if (!text || text.length < 2 || text === lastClipHandled || isOwnPrompt(text)) return;
  showClipBar(text, targets);
};
function showClipBar(text, targets) {
  const bar = $('#clipBar');
  $('#clipPreview').textContent = clip(text.replace(/\s+/g, ' '), 70);
  $('#clipTarget').innerHTML = targets.map(t => `<option value="${t.id}">放進 → ${esc(t.label)}</option>`).join('');
  bar.dataset.text = text; bar.classList.remove('hidden');
}
function hideClipBar(markHandled) {
  const bar = $('#clipBar');
  if (markHandled) lastClipHandled = bar.dataset.text || lastClipHandled;
  bar.classList.add('hidden');
}
window.onSharedText = text => {
  if (current && waitingTargets(current).length) { showClipBar(text, waitingTargets(current)); return; }
  const q = $('#q'); q.value = text; autosize(q); q.focus();
};

// ---------- 畫面 ----------
const STATUS = { idle: '待送出', sent: '等回答', running: 'API 執行中…', done: '已完成' };
function renderAll() {
  const feed = $('#feed');
  $$('.run', feed).forEach(e => e.remove());
  if (current) feed.insertAdjacentHTML('beforeend', `<section class="run" id="run_${current.id}"></section>`), renderRun(current);
  $('#welcome').classList.toggle('hidden', !!current);
  $('#keyHint').classList.toggle('hidden', !!cfg.keys.gemini);
}
function renderRun(run) {
  const el = document.getElementById('run_' + run.id); if (!el) return;
  const stages = new Set(run.tasks.map(t => t.stage));
  let h = `<div class="bubble">${esc(run.q)}</div>`;
  if (run.planning) h += `<div class="plan"><span class="spin"></span>指揮官正在分工…</div>`;
  else {
    h += `<div class="plan"><b>${run.by === 'gemini' ? '🧭 指揮官' : '⚡ 快速分派'}</b>：${esc(run.summary)}${run.ctx ? '<span class="chip">接續上一題</span>' : ''}${aboutPrefix() ? '<span class="chip">已附關於我</span>' : ''}${run.note ? `<div class="warn">${esc(run.note)}</div>` : ''}</div>`;
    for (const t of run.tasks) h += taskCard(run, t, stages.size > 1);
    if (needsSynth(run)) h += synthCard(run);
    else if (run.tasks[0] && run.tasks[0].answer) h += `<div class="done-note">✅ 完成。想再聽聽別家意見？切換到「三家會診」再問一次。</div>`;
  }
  el.innerHTML = h;
  bindRun(run, el);
}
function taskCard(run, t, showStage) {
  const r = ROLES[t.role], api = apiFor(t.role);
  const waitPrev = t.stage === 2 && run.tasks.some(x => x.stage === 1 && !x.answer);
  return `<div class="card r-${t.role}" data-id="${t.id}">
    <div class="card-head">
      <select class="role-sel" title="換人做">${ROLE_KEYS.map(k => `<option value="${k}" ${k === t.role ? 'selected' : ''}>${ROLES[k].emoji} ${ROLES[k].name}</option>`).join('')}</select>
      <span class="task-title">${esc(t.title)}</span>
      ${showStage ? `<span class="chip">第 ${t.stage} 步</span>` : ''}
      <span class="status s-${t.status}">${t.status === 'running' ? '<span class="spin"></span>' : ''}${STATUS[t.status]}</span>
    </div>
    ${waitPrev && !t.answer ? '<div class="hint">建議等第 1 步回來再送，會自動附上它的結果</div>' : ''}
    <details class="prompt" ${t.answer ? '' : 'open'}><summary>提示詞（可修改）</summary><textarea class="prompt-edit" rows="4">${esc(t.prompt)}</textarea></details>
    ${t.err ? `<div class="err">⚠ ${esc(t.err)}</div>` : ''}
    <div class="btns">
      <button class="btn primary act-send">送到 ${r.name} ↗</button>
      <button class="btn act-paste">📋 貼上回答</button>
      ${api ? `<button class="btn act-api" ${t.status === 'running' ? 'disabled' : ''}>API 自動</button>` : ''}
    </div>
    ${t.answer ? `<div class="answer">${md(t.answer)}</div>
      <div class="ans-foot"><span>來自 ${esc(t.via)}</span><button class="text-btn act-copy">複製</button><button class="text-btn act-clear">清除</button></div>` : ''}
  </div>`;
}
function synthCard(run) {
  const got = run.tasks.filter(t => t.answer).length, all = run.tasks.length;
  const r = ROLES[cfg.synth], api = apiFor(cfg.synth);
  let h = `<div class="card synth"><div class="card-head"><span class="task-title">⭐ 整合成最終答案</span><span class="chip">${got}/${all} 已回來</span></div>`;
  if (!run.final) {
    h += `<div class="hint">${got < all ? '還有工作沒回來，也可以先整合現有的。' : '全部回來了，可以整合了！'}</div>
      <div class="btns">
        <button class="btn primary act-synth" ${got ? '' : 'disabled'}>交給 ${r.name} 整合 ↗</button>
        <button class="btn act-paste-final">📋 貼上整合結果</button>
        ${api ? `<button class="btn act-synth-api" ${got && !run.synthBusy ? '' : 'disabled'}>${run.synthBusy ? '整合中…' : 'API 整合'}</button>` : ''}
      </div>${run.synthErr ? `<div class="err">⚠ ${esc(run.synthErr)}</div>` : ''}`;
  } else {
    h += `<div class="answer final">${md(run.final)}</div>
      <div class="ans-foot"><span>來自 ${esc(run.finalVia || '')}</span><button class="text-btn act-copy-final">複製</button><button class="text-btn act-share-final">分享</button><button class="text-btn act-clear-final">重做</button></div>`;
  }
  return h + '</div>';
}
function bindRun(run, el) {
  $$('.card[data-id]', el).forEach(card => {
    const t = run.tasks.find(x => x.id === card.dataset.id); if (!t) return;
    const ta = $('.prompt-edit', card);
    ta.addEventListener('input', () => { t.prompt = ta.value; saveHistory(); });
    $('.role-sel', card).addEventListener('change', e => { t.role = e.target.value; saveHistory(); renderRun(run); });
    $('.act-send', card).addEventListener('click', () => sendTask(run, t));
    $('.act-paste', card).addEventListener('click', () => {
      const txt = (N.readClipboard() || '').trim();
      if (!txt || isOwnPrompt(txt)) return toast('剪貼簿裡沒有新的回答，先到 App 裡複製 AI 的回答');
      lastClipHandled = txt; hideClipBar(false); setAnswer(run, t.id, txt);
    });
    const apiBtn = $('.act-api', card); if (apiBtn) apiBtn.addEventListener('click', () => runTaskApi(run, t));
    const c = $('.act-copy', card); if (c) c.addEventListener('click', () => { N.copy(t.answer); lastClipHandled = t.answer; toast('已複製'); });
    const cl = $('.act-clear', card); if (cl) cl.addEventListener('click', () => { t.answer = ''; t.status = 'idle'; t.autoTried = true; saveHistory(); renderRun(run); });
  });
  const on = (sel, fn) => { const b = $(sel, el); if (b) b.addEventListener('click', fn); };
  on('.act-synth', () => sendSynth(run));
  on('.act-synth-api', () => synthApi(run));
  on('.act-paste-final', () => {
    const txt = (N.readClipboard() || '').trim();
    if (!txt || isOwnPrompt(txt)) return toast('剪貼簿裡沒有新的內容');
    lastClipHandled = txt; hideClipBar(false); setAnswer(run, 'final', txt);
  });
  on('.act-copy-final', () => { N.copy(run.final); lastClipHandled = run.final; toast('已複製'); });
  on('.act-share-final', () => N.share(run.final));
  on('.act-clear-final', () => { run.final = ''; run.synthSent = false; saveHistory(); renderRun(run); });
  $$('.copy-code', el).forEach(b => b.addEventListener('click', () => { const code = b.nextElementSibling.textContent; N.copy(code); lastClipHandled = code; toast('程式碼已複製'); }));
}

// ---------- 歷史 ----------
function renderHistory() {
  const list = $('#historyList');
  if (!hist.length) { list.innerHTML = '<div class="empty">還沒有紀錄</div>'; return; }
  list.innerHTML = hist.map(h => {
    const got = h.tasks.filter(t => t.answer).length;
    const roles = h.tasks.map(t => ROLES[t.role] ? ROLES[t.role].emoji : '').join('');
    return `<div class="h-item" data-id="${h.id}"><div class="h-q">${esc(clip(h.q, 60))}</div>
      <div class="h-meta">${fmtTime(h.t)}　${roles}　${h.final ? '已整合' : `${got}/${h.tasks.length} 回來`}<button class="text-btn h-del">刪除</button></div></div>`;
  }).join('');
  $$('.h-item', list).forEach(it => {
    it.addEventListener('click', e => {
      const h = hist.find(x => x.id === it.dataset.id); if (!h) return;
      if (e.target.classList.contains('h-del')) { hist = hist.filter(x => x !== h); if (current === h) current = null; saveHistory(); renderHistory(); renderAll(); return; }
      current = h; h.planning = false; closePanels(); renderAll();
    });
  });
}

// ---------- 設定 ----------
const MODEL_IDS = ['planner', 'gemini', 'openai', 'anthropic', 'or_gemini', 'or_chatgpt', 'or_claude'];
function fillSettings() {
  for (const k in cfg.keys) $('#k_' + k).value = cfg.keys[k];
  for (const m of MODEL_IDS) $('#m_' + m).value = cfg.models[m];
  ['autoGemini', 'saver', 'context', 'autoAll', 'useAbout'].forEach(o => $('#o_' + o).checked = !!cfg[o]);
  $('#o_aboutMe').value = cfg.aboutMe || '';
  $('#o_synth').value = cfg.synth;
  $('#ver').textContent = 'v' + (N.version() || '');
}
function readSettings() {
  for (const k in cfg.keys) cfg.keys[k] = cleanKey($('#k_' + k).value);
  gemModels = null;
  for (const m of MODEL_IDS) cfg.models[m] = $('#m_' + m).value.trim() || DEFAULT_MODELS[m];
  ['autoGemini', 'saver', 'context', 'autoAll', 'useAbout'].forEach(o => cfg[o] = $('#o_' + o).checked);
  cfg.aboutMe = $('#o_aboutMe').value.trim();
  cfg.synth = $('#o_synth').value;
}
async function testKey(p, btn) {
  readSettings();
  const out = $('#t_' + p);
  if (!cfg.keys[p]) return toast('請先填 Key');
  btn.disabled = true; btn.textContent = '…'; out.className = 'test-out'; out.textContent = '測試中…';
  try {
    let extra = '';
    if (p === 'gemini') {
      const list = await listGeminiModels();
      if (!list.includes(cfg.models.gemini) || !list.includes(cfg.models.planner)) {
        const m = pickGeminiModel(list);
        if (m) {
          if (!list.includes(cfg.models.gemini)) cfg.models.gemini = m;
          if (!list.includes(cfg.models.planner)) cfg.models.planner = m;
          $('#m_gemini').value = cfg.models.gemini; $('#m_planner').value = cfg.models.planner;
          extra = `；已自動改用模型 ${m}`;
        }
      }
      $('#dl_gemini').innerHTML = list.map(x => `<option value="${esc(x)}">`).join('');
      await callGemini(cfg.models.gemini, '', '回覆「OK」兩個字');
      extra += `（模型 ${cfg.models.gemini}）`;
      saveCfg();
    }
    else if (p === 'anthropic') await callAnthropic(cfg.models.anthropic, '', '回覆 OK');
    else await callOpenAICompat(p, p === 'openai' ? cfg.models.openai : cfg.models.or_chatgpt, '', '回覆 OK');
    out.className = 'test-out ok'; out.textContent = '✅ 可以用！' + extra;
  } catch (e) {
    out.className = 'test-out bad';
    out.textContent = '❌ ' + e.message + (e.status != null ? `\n錯誤碼 ${e.status}${e.detail ? '：' + clip(e.detail, 200) : ''}` : '');
  }
  btn.disabled = false; btn.textContent = '測試';
}
async function fetchModels() {
  readSettings();
  const st = $('#modelStatus'); st.textContent = '抓取中…';
  const res = [];
  const fill = (id, arr) => { $('#' + id).innerHTML = arr.map(x => `<option value="${esc(x)}">`).join(''); return arr.length; };
  const jobs = [];
  if (cfg.keys.gemini) jobs.push(listGeminiModels().then(arr => { res.push('Gemini ' + fill('dl_gemini', arr) + ' 個'); }).catch(e => res.push('Gemini 失敗：' + e.message)));
  if (cfg.keys.openai) jobs.push(http('GET', 'https://api.openai.com/v1/models', { Authorization: 'Bearer ' + cfg.keys.openai }).then(r => {
    if (r.status !== 200) throw apiError('openai', r);
    const arr = (JSON.parse(r.body).data || []).map(m => m.id).filter(n => /^(gpt|o\d|chatgpt)/.test(n) && !/audio|realtime|transcribe|tts|image|search/i.test(n)).sort();
    res.push('OpenAI ' + fill('dl_openai', arr) + ' 個');
  }).catch(e => res.push('OpenAI 失敗：' + e.message)));
  if (cfg.keys.anthropic) jobs.push(http('GET', 'https://api.anthropic.com/v1/models?limit=100', { 'x-api-key': cfg.keys.anthropic, 'anthropic-version': '2023-06-01' }).then(r => {
    if (r.status !== 200) throw apiError('anthropic', r);
    res.push('Claude ' + fill('dl_anthropic', (JSON.parse(r.body).data || []).map(m => m.id)) + ' 個');
  }).catch(e => res.push('Claude 失敗：' + e.message)));
  if (cfg.keys.openrouter) jobs.push(http('GET', 'https://openrouter.ai/api/v1/models', {}).then(r => {
    if (r.status !== 200) throw apiError('openrouter', r);
    const arr = (JSON.parse(r.body).data || []).map(m => m.id).filter(n => /^(openai|anthropic|google)\//.test(n)).sort();
    res.push('OpenRouter ' + fill('dl_openrouter', arr) + ' 個');
  }).catch(e => res.push('OpenRouter 失敗：' + e.message)));
  if (!jobs.length) { st.textContent = '請先填至少一把 Key'; return; }
  await Promise.all(jobs);
  st.textContent = res.join('｜') + '　（點模型輸入框就能選）';
}

// ---------- 面板 / 返回鍵 ----------
function openPanel(id) { $('#' + id).classList.remove('hidden'); }
function closePanels() { $$('.panel').forEach(p => p.classList.add('hidden')); }
window.onAndroidBack = () => {
  const open = $$('.panel').find(p => !p.classList.contains('hidden'));
  if (open) { closePanels(); return true; }
  if (!$('#clipBar').classList.contains('hidden')) { hideClipBar(true); return true; }
  return false;
};

function autosize(ta) { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 140) + 'px'; }

// ---------- 啟動 ----------
function init() {
  const q = $('#q');
  q.addEventListener('input', () => autosize(q));
  $('#send').addEventListener('click', () => { const v = q.value; q.value = ''; autosize(q); ask(v); });
  $$('.mode').forEach(b => b.addEventListener('click', () => {
    $$('.mode').forEach(x => x.classList.remove('active')); b.classList.add('active'); mode = b.dataset.mode;
  }));
  $$('.ex').forEach(b => b.addEventListener('click', () => { q.value = b.textContent; autosize(q); q.focus(); }));
  $('#btnNew').addEventListener('click', () => { current = null; renderAll(); hideClipBar(true); q.focus(); });
  $('#btnHistory').addEventListener('click', () => { renderHistory(); openPanel('historyPanel'); });
  $('#btnSettings').addEventListener('click', () => { fillSettings(); openPanel('settingsPanel'); });
  $$('[data-close]').forEach(b => b.addEventListener('click', closePanels));
  $('#btnSave').addEventListener('click', () => { readSettings(); saveCfg(); closePanels(); renderAll(); toast('已儲存'); });
  $('#btnClearHistory').addEventListener('click', () => {
    if (!hist.length) return;
    if (!confirmTwice()) return;
    hist = []; current = null; saveHistory(); renderHistory(); renderAll(); toast('已清除');
  });
  $$('.eye').forEach(b => b.addEventListener('click', () => { const i = b.previousElementSibling; i.type = i.type === 'password' ? 'text' : 'password'; }));
  $$('.test').forEach(b => b.addEventListener('click', () => testKey(b.dataset.p, b)));
  $$('.link').forEach(a => a.addEventListener('click', () => N.openUrl(a.dataset.url)));
  $('#btnFetchModels').addEventListener('click', fetchModels);
  $('#btnAboutSample').addEventListener('click', () => {
    const ta = $('#o_aboutMe');
    if (ta.value.trim() && !confirmTwiceAbout()) return;
    ta.value = ABOUT_SAMPLE; toast('已填入範例，改成你的內容後按「儲存」');
  });
  $('#btnResetModels').addEventListener('click', () => { for (const m of MODEL_IDS) $('#m_' + m).value = DEFAULT_MODELS[m]; toast('已恢復，記得按儲存'); });
  $('#clipPut').addEventListener('click', () => {
    const bar = $('#clipBar'), text = bar.dataset.text, target = $('#clipTarget').value;
    lastClipHandled = text; bar.classList.add('hidden');
    if (current) setAnswer(current, target, text);
  });
  $('#clipNo').addEventListener('click', () => hideClipBar(true));
  // 回答裡的連結用外部瀏覽器開
  document.addEventListener('click', e => {
    const a = e.target.closest('a[href]'); if (!a) return;
    e.preventDefault(); N.openUrl(a.getAttribute('href'));
  });
  // 從歷史回到上次那題
  if (hist[0] && Date.now() - hist[0].t < 6 * 3600e3) { current = hist[0]; current.planning = false; }
  renderAll();
}
let _aboutArm = 0;
function confirmTwiceAbout() {
  if (Date.now() - _aboutArm < 3000) return true;
  _aboutArm = Date.now(); toast('會蓋掉目前內容，再按一次確認'); return false;
}
let _clearArm = 0;
function confirmTwice() {
  if (Date.now() - _clearArm < 3000) return true;
  _clearArm = Date.now(); toast('再按一次「全部清除」確認'); return false;
}
init();
