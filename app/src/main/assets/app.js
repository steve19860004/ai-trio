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
  pickImages() {}, takePhoto() {}, imageBase64() { return ''; }, cleanImages() {},
  sendToAppImages(pkg, t, ids) { this._clip = t; this._sentImg = { pkg, t, ids }; return 'shared'; },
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
  aboutMe: '', useAbout: true, autoPut: false, gemLimit: 200,
};
function loadJSON(k, d) { try { const v = N.getPref(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
let cfg = Object.assign({}, DEFAULT_CFG, loadJSON('cfg', {}));
cfg.keys = Object.assign({}, DEFAULT_CFG.keys, cfg.keys || {});
for (const k in cfg.keys) cfg.keys[k] = String(cfg.keys[k] || '').replace(/[\s\u200B-\u200D\uFEFF"'`]/g, '');
cfg.models = Object.assign({}, DEFAULT_MODELS, cfg.models || {});
function saveCfg() { N.setPref('cfg', JSON.stringify(cfg)); }

let hist = loadJSON('history', []);
function saveHistory() {
  if (hist.length > 40) { // 收藏的不算在 40 筆上限裡
    let n = 0; hist = hist.filter(h => h.star || (n++ < 40));
  }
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
  return http(method, url, headers, body).then(r => { if (method === 'POST') countGemini(r.status); return r; });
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
/** 圖片 id → base64（從手機讀出來） */
function imgData(ids) { return (ids || []).map(id => N.imageBase64(id)).filter(Boolean); }
async function callGemini(model, system, prompt, { search = false, json = false, images = [] } = {}) {
  const parts = imgData(images).map(d => ({ inline_data: { mime_type: 'image/jpeg', data: d } }));
  parts.push({ text: prompt });
  const body = { contents: [{ role: 'user', parts }] };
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
async function callOpenAICompat(provider, model, system, prompt, images = []) {
  const url = provider === 'openrouter' ? 'https://openrouter.ai/api/v1/chat/completions' : 'https://api.openai.com/v1/chat/completions';
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.keys[provider] };
  if (provider === 'openrouter') { headers['HTTP-Referer'] = 'https://github.com/steve19860004/ai-trio'; headers['X-Title'] = 'AI Trio'; }
  const messages = []; if (system) messages.push({ role: 'system', content: system }); const imgs = imgData(images);
  messages.push({ role: 'user', content: imgs.length ? [{ type: 'text', text: prompt }, ...imgs.map(d => ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + d } }))] : prompt });
  const r = await http('POST', url, headers, { model, messages });
  if (r.status !== 200) throw apiError(provider, r);
  const j = JSON.parse(r.body);
  const m = j.choices && j.choices[0] && j.choices[0].message;
  if (!m) throw new Error('沒有回應內容');
  return typeof m.content === 'string' ? m.content : (m.content || []).map(x => x.text || '').join('');
}
async function callAnthropic(model, system, prompt, images = []) {
  const headers = { 'Content-Type': 'application/json', 'x-api-key': cfg.keys.anthropic, 'anthropic-version': '2023-06-01' };
  const imgs = imgData(images);
  const content = imgs.length ? [...imgs.map(d => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: d } })), { type: 'text', text: prompt }] : prompt;
  const body = { model, max_tokens: 8000, messages: [{ role: 'user', content }] };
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
  const images = opts.images || [];
  if (a.provider === 'gemini') return callGemini(a.model, sys, prompt, { search: role === 'gemini' && opts.search !== false, images });
  if (a.provider === 'anthropic') return callAnthropic(a.model, sys, prompt, images);
  return callOpenAICompat(a.provider, a.model, sys, prompt, images);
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
5. 使用者有附圖片時，你也看得到。需要看圖的任務設 "image": true（系統會把圖片一起送給那個 AI），不需要的設 false；提示詞裡用「附上的圖片」稱呼它。
只輸出 JSON，格式：
{"summary":"一句話說明怎麼分工","tasks":[{"role":"gemini","title":"6到12字標題","stage":1,"image":false,"prompt":"給該 AI 的完整提示詞"}]}`;

const KW = {
  search: /最新|今年|明年|目前|現在|最近|價格|多少錢|行情|新聞|補助|規定|法規|政策|查一下|查詢|幫我查|哪裡買|評價|推薦.*(店|品牌|型號)|比較.*(價|款)|20\d\d|地圖|附近|營業時間|YouTube|影片/i,
  code: /程式|程式碼|code|python|javascript|\bjs\b|apk|\bapp\b|bug|除錯|報錯|錯誤訊息|腳本|script|公式|excel|vba|html|css|java|kotlin|sql|api|github|自動化|爬蟲|網頁製作|架站/i,
  write: /貼文|文案|廣告|標題|寫一封|寫信|回覆客人|slogan|口號|介紹文|故事|改寫|潤飾|行銷|宣傳|DM|影片腳本|自我介紹|祝賀|賀詞/i,
};
function localPlan(q, nImg = 0) {
  const s = KW.search.test(q), c = KW.code.test(q), w = KW.write.test(q);
  const tasks = [];
  if (s) tasks.push({ role: 'gemini', title: '查最新資料', stage: 1,
    prompt: `請上網查證並回答以下需求中「需要最新資訊」的部分：列出重點、具體數字或規定、資料日期，並附上來源連結。以台灣為準，用繁體中文。\n\n需求：${q}` });
  if (c) tasks.push({ role: 'claude', title: '程式／技術實作', stage: s ? 2 : 1,
    prompt: `請負責以下需求的程式／技術實作：給出完整可執行的程式碼、安裝與使用步驟，說明要白話好懂，用繁體中文。\n\n需求：${q}` });
  if (w) tasks.push({ role: 'chatgpt', title: '文案／說明撰寫', stage: s ? 2 : 1,
    prompt: `請負責以下需求的文字撰寫：口語、好懂、吸引人、可以直接使用，用繁體中文（台灣用語）。\n\n需求：${q}` });
  if (!tasks.length) {
    const role = nImg ? 'gemini' : 'chatgpt';
    tasks.push({ role, title: nImg ? '看圖回答' : '回答問題', stage: 1, prompt: `${q}${nImg ? '\n\n（請參考附上的圖片）' : ''}\n\n請用繁體中文（台灣用語）、白話回答。` });
    return { summary: nImg ? '有附圖片，交給 Gemini 看圖回答' : '一般問題，交給 ChatGPT 回答', tasks, by: 'local' };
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
    .slice(0, 3).map(t => ({ role: t.role, title: clip(t.title || '工作', 16), stage: t.stage === 2 ? 2 : 1, prompt: String(t.prompt), img: t.image !== false }));
  if (!tasks.length) throw new Error('指揮官沒有派出任何工作');
  if (!tasks.some(t => t.stage === 1)) tasks.forEach(t => t.stage = 1);
  return { summary: j.summary || `拆成 ${tasks.length} 項`, tasks, by: 'gemini' };
}
async function makePlan(q, images = []) {
  if (mode === 'panel') return panelPlan(q);
  if (ROLES[mode]) return singlePlan(q, mode);
  if (!cfg.keys.gemini || cfg.saver) return localPlan(q, images.length);
  try {
    const txt = await callGemini(cfg.models.planner, PLANNER_SYS, (cfg.useAbout && cfg.aboutMe ? `使用者背景（不用寫進提示詞，系統會自動附上）：\n${cfg.aboutMe}\n\n` : '') +
      (images.length ? `（使用者附了 ${images.length} 張圖片，如上）\n` : '') + `使用者需求：\n${q}`, { json: true, images });
    return parsePlan(txt);
  } catch (e) {
    const p = localPlan(q, images.length); p.note = `指揮官沒回應（${e.message}），先用關鍵字分派`; return p;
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
function aboutPrefix(run) {
  if (run && run.noAbout) return '';
  const a = String(cfg.aboutMe || '').trim();
  return cfg.useAbout && a ? `【關於我，回答時請參考】\n${a}\n\n【這次的需求】\n` : '';
}
/** 前面步驟（stage 比它小的）是否都回來了 */
function earlierDone(run, task) { return !!task.noPrev || run.tasks.filter(t => t.stage < task.stage).every(t => t.answer); }
function promptFor(run, task) {
  let body = task.prompt;
  if (!task.noPrev && task.stage > 1) {
    const prior = run.tasks.filter(t => t.stage < task.stage && t.answer);
    const txt = prior.map(t => `◆ ${t.title}\n${t.answer}`).join('\n\n');
    if (body.includes('{prev}')) body = body.split('{prev}').join(txt || '（前面的步驟還沒完成）');
    else if (prior.length) body += '\n\n【先前查到／完成的內容，請參考】\n' + txt;
  }
  return aboutPrefix(run) + (run.ctx || '') + body;
}
function synthPrompt(run) {
  const done = run.tasks.filter(t => t.answer);
  const head = run.mode === 'panel'
    ? '以下是三個不同 AI 對同一個問題的回答。請比較整合：先列出共同結論，再指出彼此不同或可能有錯的地方並判斷哪個較可信，最後給一份完整的最終答案。'
    : '以下是幾個 AI 分工完成的結果。請整合成一份完整、不重複、可以直接使用的最終答案；程式碼要保留完整；如果各部分說法互相矛盾，指出來並判斷哪個較可信。';
  return aboutPrefix(run) + `${head}\n用繁體中文（台灣用語）。\n\n【原始需求】\n${run.q}\n\n` +
    done.map(t => `【${t.title}】\n${t.answer}`).join('\n\n');
}
function needsSynth(run) { return run.tasks.length > 1 && !run.noSynth; }

async function ask(q, opts = {}) {
  q = q.trim();
  const images = takeAttached();
  if (!q && images.length) q = '請看附上的圖片，說明你看到什麼、重點是什麼。';
  if (!q) return;
  $('#welcome') && $('#welcome').classList.add('hidden');
  const run = { id: uid(), t: Date.now(), q, mode, tasks: [], final: '', summary: '', planning: true, images };
  run.ctx = opts.ctx != null ? opts.ctx : contextPrefix();
  if (opts.resumed) run.resumed = true;
  current = run;
  hist.unshift(run); saveHistory();
  renderAll();
  const plan = await makePlan(opts.ctx ? `${q}\n\n（以下是上次的交接摘要，系統會自動附在每個提示詞前面，你只要依「待辦」分工）\n${opts.ctx}` : q, runImgIds(run));
  run.planning = false;
  run.summary = plan.summary; run.by = plan.by; run.note = plan.note || '';
  run.tasks = plan.tasks.map(t => Object.assign({ id: uid(), status: 'idle', answer: '', via: '', err: '' }, t, { img: images.length > 0 && t.img !== false }));
  saveHistory(); renderAll();
  autoRun(run);
}

/** 依設定自動用 API 跑能跑的工作 */
function autoRun(run) {
  if (run !== current) return;
  for (const t of run.tasks) {
    if (t.status !== 'idle' || t.answer || t.autoTried) continue;
    if (!earlierDone(run, t)) continue;
    const a = apiFor(t.role); if (!a) continue;
    const allowed = cfg.autoAll || (t.role === 'gemini' && a.provider === 'gemini' && cfg.autoGemini);
    if (allowed) { t.autoTried = true; runTaskApi(run, t); }
  }
  if (cfg.autoAll && needsSynth(run) && !run.final && !run.synthBusy && run.tasks.every(t => t.answer) && apiFor(cfg.synth)) synthApi(run);
}
async function runTaskApi(run, t) {
  t.status = 'running'; t.err = ''; renderRun(run);
  try {
    const ans = await runApi(t.role, promptFor(run, t), { images: taskImgs(run, t) });
    t.answer = ans; t.status = 'done'; t.via = ROLES[t.role].name + ' API';
  } catch (e) {
    t.status = 'idle'; t.err = e.message;
  }
  saveHistory(); renderRun(run); autoRun(run);
}
function sendTask(run, t) {
  const r = ROLES[t.role], p = promptFor(run, t);
  if (!earlierDone(run, t)) toast('提醒：前面的步驟還沒全部回來，這次送出不會附上那些結果', 3500);
  const imgs = taskImgs(run, t);
  if (imgs.length) {
    const res = N.sendToAppImages(r.pkg, p, JSON.stringify(imgs));
    lastClipHandled = p;
    if (res === 'shared') {
      t.status = 'sent'; t.via = r.name + ' App'; saveHistory(); renderRun(run);
      toast(`已把 ${imgs.length} 張圖片送到 ${r.name}。提示詞已複製，輸入框如果是空的，長按「貼上」再送出`, 5000);
      return;
    }
    toast(`${r.name} 不接受分享圖片，改成只送文字；圖片請在 ${r.name} 裡用「＋」從相簿附上`, 5000);
  }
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
function setAnswer(run, targetId, text, quiet) {
  text = String(text || '').trim(); if (!text) return;
  if (targetId === 'final') { run.final = text; run.finalVia = run.finalVia || ROLES[cfg.synth].name + ' App'; }
  else {
    const t = run.tasks.find(x => x.id === targetId); if (!t) return;
    t.answer = text; t.status = 'done'; t.err = ''; t.via = ROLES[t.role].name + ' App';
  }
  saveHistory(); renderRun(run); autoRun(run);
  if (!quiet) toast('已放入');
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
  if (!text || text.length < 2 || text === lastClipHandled || isOwnPrompt(text) || /AITRIO-SKILL:/.test(text)) return;
  const sent = targets.filter(t => t.sent);
  if (cfg.autoPut && sent.length === 1) { // 只在等一個回答 → 直接放進去
    lastClipHandled = text; setAnswer(current, sent[0].id, text, true);
    toast(`已自動放入「${sent[0].label}」，放錯可按該卡的「清除」`, 3500); return;
  }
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
window.onSharedText = text => onShared(text);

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
  let h = `<div class="bubble">${(run.images || []).length ? `<div class="b-imgs">${run.images.map(i => `<img src="${esc(i.thumb)}">`).join('')}</div>` : ''}${esc(run.q)}</div>`;
  if (run.planning) h += `<div class="plan"><span class="spin"></span>指揮官正在分工…</div>`;
  else {
    h += `<div class="plan"><b>${run.by === 'gemini' ? '🧭 指揮官' : run.by === 'skill' ? '🧩 技能' : '⚡ 快速分派'}</b>：${esc(run.summary)}${run.resumed ? '<span class="chip">接續進度</span>' : run.ctx ? '<span class="chip">接續上一題</span>' : ''}${aboutPrefix(run) ? '<span class="chip">已附關於我</span>' : ''}${run.note ? `<div class="warn">${esc(run.note)}</div>` : ''}</div>`;
    for (const t of run.tasks) h += taskCard(run, t, stages.size > 1);
    if (needsSynth(run)) h += synthCard(run);
    else if (run.tasks.length && run.tasks.every(t => t.answer)) h += `<div class="done-note">✅ 完成。想確認對不對？按答案下方的「🔎 挑錯」請別家審查。</div>`;
    h += `<div class="run-foot"><button class="btn act-handoff">📝 交接摘要</button><button class="btn act-skillify">🧩 存成技能</button><button class="btn act-star">${run.star ? '★ 已收藏' : '☆ 收藏'}</button></div>`;
  }
  el.innerHTML = h;
  bindRun(run, el);
}
function taskCard(run, t, showStage) {
  const r = ROLES[t.role], api = apiFor(t.role);
  const waitPrev = !earlierDone(run, t);
  return `<div class="card r-${t.role}" data-id="${t.id}">
    <div class="card-head">
      <select class="role-sel" title="換人做">${ROLE_KEYS.map(k => `<option value="${k}" ${k === t.role ? 'selected' : ''}>${ROLES[k].emoji} ${ROLES[k].name}</option>`).join('')}</select>
      <span class="task-title">${esc(t.title)}</span>
      ${showStage ? `<span class="chip">第 ${t.stage} 步</span>` : ''}
      ${(run.images || []).length ? `<button class="chip img-toggle ${t.img ? 'on' : ''}" title="這一步要不要附圖片">🖼 ${t.img ? '附圖' : '不附圖'}</button>` : ''}
      <span class="status s-${t.status}">${t.status === 'running' ? '<span class="spin"></span>' : ''}${STATUS[t.status]}</span>
    </div>
    ${waitPrev && !t.answer ? '<div class="hint">建議等前面的步驟回來再送，會自動附上它們的結果</div>' : ''}
    <details class="prompt" ${t.answer ? '' : 'open'}><summary>提示詞（可修改）</summary><textarea class="prompt-edit" rows="4">${esc(t.prompt)}</textarea></details>
    ${t.err ? `<div class="err">⚠ ${esc(t.err)}</div>` : ''}
    <div class="btns">
      <button class="btn primary act-send">送到 ${r.name} ↗</button>
      <button class="btn act-paste">📋 貼上回答</button>
      ${api ? `<button class="btn act-api" ${t.status === 'running' ? 'disabled' : ''}>API 自動</button>` : ''}
    </div>
    ${t.answer ? `<div class="answer">${md(t.answer)}</div>
      <div class="ans-foot"><span>來自 ${esc(t.via)}</span><button class="text-btn act-review">🔎 挑錯</button><button class="text-btn act-copy">複製</button><button class="text-btn act-clear">清除</button></div>` : ''}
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
    const it = $('.img-toggle', card); if (it) it.addEventListener('click', () => { t.img = !t.img; saveHistory(); renderRun(run); });
    $('.act-send', card).addEventListener('click', () => sendTask(run, t));
    $('.act-paste', card).addEventListener('click', () => {
      const txt = (N.readClipboard() || '').trim();
      if (!txt || isOwnPrompt(txt)) return toast('剪貼簿裡沒有新的回答，先到 App 裡複製 AI 的回答');
      lastClipHandled = txt; hideClipBar(false); setAnswer(run, t.id, txt);
    });
    const apiBtn = $('.act-api', card); if (apiBtn) apiBtn.addEventListener('click', () => runTaskApi(run, t));
    const c = $('.act-copy', card); if (c) c.addEventListener('click', () => { N.copy(t.answer); lastClipHandled = t.answer; toast('已複製'); });
    const rv = $('.act-review', card); if (rv) rv.addEventListener('click', () => openReview(run, t));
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
  on('.act-handoff', () => openHandoff(run));
  on('.act-skillify', () => skillFromRun(run));
  on('.act-star', () => { run.star = !run.star; saveHistory(); renderRun(run); toast(run.star ? '已收藏，不會被自動清掉' : '已取消收藏'); });
  $$('.copy-code', el).forEach(b => b.addEventListener('click', () => { const code = b.nextElementSibling.textContent; N.copy(code); lastClipHandled = code; toast('程式碼已複製'); }));
}

// ---------- 歷史 ----------
let histStarOnly = false;
function runText(h) { return [h.q, h.final, ...h.tasks.map(t => t.answer + ' ' + t.title)].join(' ').toLowerCase(); }
function renderHistory() {
  const list = $('#historyList');
  const kw = ($('#histSearch').value || '').trim().toLowerCase();
  $('#histStar').classList.toggle('on', histStarOnly);
  const items = hist.filter(h => (!histStarOnly || h.star) && (!kw || kw.split(/\s+/).every(w => runText(h).includes(w))));
  if (!items.length) { list.innerHTML = `<div class="empty">${hist.length ? '找不到符合的紀錄' : '還沒有紀錄'}</div>`; return; }
  list.innerHTML = items.map(h => {
    const got = h.tasks.filter(t => t.answer).length;
    const roles = h.tasks.map(t => ROLES[t.role] ? ROLES[t.role].emoji : '').join('');
    return `<div class="h-item" data-id="${h.id}"><div class="h-q">${h.star ? '★ ' : ''}${esc(clip(h.q, 60))}</div>
      <div class="h-meta">${fmtTime(h.t)}　${roles}　${h.final ? '已整合' : `${got}/${h.tasks.length} 回來`}<button class="text-btn h-star">${h.star ? '取消收藏' : '收藏'}</button><button class="text-btn h-del">刪除</button></div></div>`;
  }).join('');
  $$('.h-item', list).forEach(it => {
    it.addEventListener('click', e => {
      const h = hist.find(x => x.id === it.dataset.id); if (!h) return;
      if (e.target.classList.contains('h-del')) { hist = hist.filter(x => x !== h); if (current === h) current = null; saveHistory(); renderHistory(); renderAll(); return; }
      if (e.target.classList.contains('h-star')) { h.star = !h.star; saveHistory(); renderHistory(); return; }
      current = h; h.planning = false; closePanels(); renderAll();
    });
  });
}

// ---------- 設定 ----------
const MODEL_IDS = ['planner', 'gemini', 'openai', 'anthropic', 'or_gemini', 'or_chatgpt', 'or_claude'];
function fillSettings() {
  for (const k in cfg.keys) $('#k_' + k).value = cfg.keys[k];
  for (const m of MODEL_IDS) $('#m_' + m).value = cfg.models[m];
  ['autoGemini', 'saver', 'context', 'autoAll', 'useAbout', 'autoPut'].forEach(o => $('#o_' + o).checked = !!cfg[o]);
  $('#o_aboutMe').value = cfg.aboutMe || '';
  $('#o_gemLimit').value = cfg.gemLimit || 200;
  showGemUse();
  $('#o_synth').value = cfg.synth;
  $('#ver').textContent = 'v' + (N.version() || '');
}
function readSettings() {
  for (const k in cfg.keys) cfg.keys[k] = cleanKey($('#k_' + k).value);
  gemModels = null;
  for (const m of MODEL_IDS) cfg.models[m] = $('#m_' + m).value.trim() || DEFAULT_MODELS[m];
  ['autoGemini', 'saver', 'context', 'autoAll', 'useAbout', 'autoPut'].forEach(o => cfg[o] = $('#o_' + o).checked);
  cfg.aboutMe = $('#o_aboutMe').value.trim();
  cfg.gemLimit = Math.max(10, parseInt($('#o_gemLimit').value, 10) || 200);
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

// ---------- 技能 ----------
/* 技能 = 一套寫好的流程：每一步指定哪家 AI、提示詞。
 * 提示詞裡的 {主題}、{語氣=親切口語} 會變成要填的欄位（= 後面是預設值）；
 * {prev} 代表前面步驟的回答（不寫的話也會自動附在最後）。 */
const BUILTIN_SKILLS = [
  { id: 'b_fbpost', icon: '📣', name: '寫臉書貼文', pinned: true, about: true, synth: false,
    desc: 'Gemini 查重點 → Claude 寫文 → ChatGPT 下標題與 hashtag',
    steps: [
      { role: 'gemini', title: '查重點', prompt: '請上網查證「{主題}」的重點與最新資訊，條列整理，附上資料日期與來源。以台灣為準。' },
      { role: 'claude', title: '寫貼文', prompt: '根據下面整理的重點，用「{語氣=親切口語}」的語氣寫一篇臉書貼文，300 字內，段落短、好讀，不要誇大不實。\n\n{prev}' },
      { role: 'chatgpt', title: '標題與 hashtag', prompt: '幫下面這篇臉書貼文想 5 個吸睛的開頭第一句，再給 8 個適合的 hashtag（台灣常用）。\n\n{prev}' },
    ] },
  { id: 'b_acquote', icon: '❄️', name: '冷氣報價說明', pinned: true, about: true, synth: false,
    desc: 'Claude 寫給客人的白話說明 → ChatGPT 檢查語氣',
    steps: [
      { role: 'claude', title: '寫白話說明', prompt: '我是冷氣師傅，要傳 LINE 給客人說明報價。\n客人狀況：{客人狀況}\n報價內容：{報價內容}\n請寫一段給客人看的說明：為什麼要做這些、每項大概多少、有什麼保固，白話好懂，不要太多術語，結尾禮貌邀請客人確認。' },
      { role: 'chatgpt', title: '檢查語氣', prompt: '下面是要傳給客人的報價說明。請幫忙檢查：語氣是否親切專業、有沒有容易讓客人誤會或覺得被坑的說法，然後給一份修改後可以直接傳的版本。\n\n{prev}' },
    ] },
  { id: 'b_research', icon: '🔍', name: '查資料＋整理', pinned: true, about: true, synth: false,
    desc: 'Gemini 上網查 → Claude 整理成重點',
    steps: [
      { role: 'gemini', title: '上網查證', prompt: '請上網查證：{要查的事}\n列出具體數字、規定、日期，並附來源連結。以台灣為準。' },
      { role: 'claude', title: '整理重點', prompt: '把下面查到的資料整理成：一句話結論、重點條列、要注意的地方、還不確定需要再確認的事。保留來源連結。\n\n{prev}' },
    ] },
  { id: 'b_review', icon: '🔎', name: '交叉審查', pinned: true, about: true, synth: false,
    desc: 'Claude 回答 → ChatGPT 挑錯 → Claude 依審查修正',
    steps: [
      { role: 'claude', title: '先回答', prompt: '{問題}' },
      { role: 'chatgpt', title: '挑錯', prompt: '請擔任嚴格的審查者，檢查下面這份回答：找出錯誤、遺漏、過時或不適用台灣的地方，逐點列出並說明理由。\n\n原始問題：{問題}\n\n{prev}' },
      { role: 'claude', title: '依審查修正', prompt: '下面有一份回答和別人對它的審查意見。請判斷哪些意見正確，採納後給出修正後的完整最終版本；不同意的意見也說明為什麼。\n\n原始問題：{問題}\n\n{prev}' },
    ] },
  { id: 'b_panel', icon: '⚖️', name: '三家同題比較', pinned: true, about: true, synth: true,
    desc: '同一題三家各答，最後整合比較',
    steps: [
      { role: 'gemini', title: 'Gemini 的看法', prompt: '{問題}\n\n請說明理由。' },
      { role: 'chatgpt', title: 'ChatGPT 的看法', prompt: '{問題}\n\n請說明理由。', together: true },
      { role: 'claude', title: 'Claude 的看法', prompt: '{問題}\n\n請說明理由。', together: true },
    ] },
  { id: 'b_debug', icon: '🐞', name: 'App 除錯', pinned: false, about: true, synth: false,
    desc: 'Claude 分析修正 → ChatGPT 給第二意見',
    steps: [
      { role: 'claude', title: '分析與修正', prompt: '我的 App／程式出問題了。\n問題描述：{問題描述}\n錯誤訊息或程式碼：{錯誤訊息=（沒有）}\n請找出最可能的原因，給出修正後的程式碼與一步一步的修正方法。只用免 Root 的做法。' },
      { role: 'chatgpt', title: '第二意見', prompt: '下面是別人對一個程式問題的分析和修正。請給第二意見：有沒有漏掉的可能原因、修正方式有沒有副作用、有沒有更簡單的做法。\n\n{prev}' },
    ] },
  { id: 'b_translate', icon: '🌐', name: '翻譯潤稿', pinned: false, about: false, synth: false,
    desc: 'ChatGPT 翻譯潤稿 → Claude 檢查',
    steps: [
      { role: 'chatgpt', title: '翻譯潤稿', prompt: '請把下面的內容翻譯／潤飾成「{目標語言=繁體中文（台灣用語）}」，自然通順、意思不變。\n\n{原文}' },
      { role: 'claude', title: '檢查', prompt: '請檢查下面的翻譯有沒有誤譯、漏譯或不自然的地方，列出修改處，最後給定稿。\n\n原文：\n{原文}\n\n{prev}' },
    ] },
];
const deepCopy = o => JSON.parse(JSON.stringify(o));
let skills = loadJSON('skills', null);
if (!Array.isArray(skills)) skills = deepCopy(BUILTIN_SKILLS);
function saveSkills() { N.setPref('skills', JSON.stringify(skills)); renderQuick(); syncShortcuts(); }

const VAR_RE = /\{([^{}=\n]{1,16})(?:=([^{}\n]*))?\}/g;
/** 從所有步驟的提示詞找出要填的欄位 */
function skillVars(sk) {
  const out = [], seen = new Set();
  for (const st of sk.steps || []) {
    for (const m of String(st.prompt || '').matchAll(VAR_RE)) {
      const name = m[1].trim(); if (name === 'prev' || seen.has(name)) continue;
      seen.add(name); out.push({ name, def: (m[2] || '').trim() });
    }
  }
  return out;
}
function fillVars(text, values) {
  return String(text || '').replace(VAR_RE, (all, name, def) => {
    name = name.trim(); if (name === 'prev') return all;
    const v = values[name]; return v && v.trim() ? v.trim() : (def || '').trim();
  });
}
function stepStages(steps) {
  let st = 0; return steps.map((s, i) => (i === 0 || !s.together) ? ++st : st);
}
function runSkill(sk, values) {
  const stages = stepStages(sk.steps);
  const images = takeAttached();
  const vars = skillVars(sk);
  const filled = vars.map(v => `${v.name}：${(values[v.name] || v.def || '').trim()}`).filter(x => !/：$/.test(x));
  const run = {
    id: uid(), t: Date.now(), mode: 'skill', by: 'skill', planning: false, final: '',
    q: `${sk.icon || '🧩'} ${sk.name}` + (filled.length ? '\n' + filled.join('\n') : ''),
    summary: sk.desc || `技能「${sk.name}」`, ctx: '',
    skill: { id: sk.id, name: sk.name, icon: sk.icon }, noSynth: !sk.synth, noAbout: sk.about === false, images,
    tasks: sk.steps.map((s, i) => ({ id: uid(), role: ROLES[s.role] ? s.role : 'chatgpt', title: s.title || `第 ${i + 1} 步`, stage: stages[i],
      prompt: fillVars(s.prompt, values) + (images.length && i === 0 ? '\n\n（請參考附上的圖片）' : ''), img: images.length > 0,
      status: 'idle', answer: '', via: '', err: '' })),
  };
  current = run; hist.unshift(run); saveHistory(); renderAll(); autoRun(run);
  $('#feed').scrollTop = 0;
}

// ---------- 底部彈出視窗（共用） ----------
function openSheet(title, html, bind) {
  const sh = $('#sheet');
  $('#sheetTitle').textContent = title; $('#sheetBody').innerHTML = html;
  sh.classList.remove('hidden');
  if (bind) bind($('#sheetBody'));
}
function closeSheet() { $('#sheet').classList.add('hidden'); $('#sheetBody').innerHTML = ''; }

/** 點技能 → 填欄位 → 開始 */
function openSkillForm(sk, prefill) {
  const vars = skillVars(sk);
  const typed = $('#q').value.trim();
  const first = prefill != null ? prefill : typed;
  if (!vars.length && !attached.length) { runSkill(sk, {}); return; }
  const html = `<div class="note">${esc(sk.desc || '')}</div>` + vars.map((v, i) => `
    <label class="f-label">${esc(v.name)}${v.def ? `<small>（不填 = ${esc(v.def)}）</small>` : ''}</label>
    <textarea class="f-input" data-var="${esc(v.name)}" rows="${i === 0 ? 3 : 2}">${i === 0 && first ? esc(first) : ''}</textarea>`).join('') +
    `<div class="f-label">圖片（可不附）</div><div class="attach-strip hidden" id="skAttach"></div>
    <div class="btns"><button class="btn" id="skPick">🖼 相簿</button><button class="btn" id="skCam">📷 拍照</button></div>
    <div class="btns"><button class="btn primary" id="skGo">開始</button><button class="btn" id="skEdit">編輯技能</button></div>`;
  openSheet(`${sk.icon || '🧩'} ${sk.name}`, html, body => {
    const f = $('.f-input', body); if (f) setTimeout(() => f.focus(), 50);
    $('#skGo', body).addEventListener('click', () => {
      const values = {}; $$('.f-input', body).forEach(t => values[t.dataset.var] = t.value);
      const need = vars.filter(v => !v.def && !String(values[v.name] || '').trim());
      if (need.length) return toast(`請填「${need[0].name}」`);
      closeSheet(); if (first && first === typed) { $('#q').value = ''; autosize($('#q')); }
      runSkill(sk, values);
    });
    $('#skEdit', body).addEventListener('click', () => { closeSheet(); openSkillEditor(sk.id); });
    $('#skPick', body).addEventListener('click', pickImages);
    $('#skCam', body).addEventListener('click', takePhoto);
    renderAttach();
  });
}

// ---------- 快捷按鈕 ----------
function renderQuick() {
  const box = $('#quick'); if (!box) return;
  const pinned = skills.filter(s => s.pinned);
  box.innerHTML = pinned.map(s => `<button class="qchip" data-id="${esc(s.id)}">${esc(s.icon || '🧩')} ${esc(s.name)}</button>`).join('') +
    `<button class="qchip sys" data-act="resume">↩ 接續進度</button><button class="qchip sys" data-act="skills">🧩 技能…</button>`;
  $$('.qchip', box).forEach(b => {
    let timer = null, long = false;
    const start = () => { long = false; timer = setTimeout(() => { long = true; if (b.dataset.id) openSkillEditor(b.dataset.id); }, 600); };
    const stop = () => clearTimeout(timer);
    b.addEventListener('touchstart', start, { passive: true });
    b.addEventListener('touchend', stop); b.addEventListener('touchmove', stop); b.addEventListener('touchcancel', stop);
    b.addEventListener('contextmenu', e => e.preventDefault());
    b.addEventListener('click', () => {
      if (long) return;
      if (b.dataset.act === 'resume') return openResume();
      if (b.dataset.act === 'skills') return openSkillManager();
      const sk = skills.find(s => s.id === b.dataset.id); if (sk) openSkillForm(sk);
    });
  });
}

// ---------- 技能管理 ----------
function openSkillManager() { renderSkillList(); openPanel('skillsPanel'); }
function renderSkillList() {
  const list = $('#skillList');
  if (!skills.length) { list.innerHTML = '<div class="empty">沒有技能，按右上「新增」或「恢復內建」</div>'; return; }
  list.innerHTML = skills.map((s, i) => `<div class="sk-item" data-i="${i}">
      <div class="sk-main"><div class="sk-name">${esc(s.icon || '🧩')} ${esc(s.name)} ${s.pinned ? '<span class="chip">快捷</span>' : ''}</div>
      <div class="sk-desc">${esc(s.desc || '')}</div>
      <div class="sk-steps">${(s.steps || []).map(st => ROLES[st.role] ? ROLES[st.role].emoji : '').join(' → ')}</div></div>
      <div class="sk-btns">
        <button class="text-btn" data-a="run">使用</button>
        <button class="text-btn" data-a="pin">${s.pinned ? '取消快捷' : '設為快捷'}</button>
        <button class="text-btn" data-a="up">↑</button><button class="text-btn" data-a="down">↓</button>
        <button class="text-btn" data-a="edit">編輯</button><button class="text-btn" data-a="dup">複製</button>
        <button class="text-btn" data-a="share">分享碼</button><button class="text-btn danger" data-a="del">刪除</button>
      </div></div>`).join('');
  $$('.sk-item', list).forEach(it => it.addEventListener('click', e => {
    const a = e.target.dataset.a; if (!a) return;
    const i = +it.dataset.i, s = skills[i];
    if (a === 'run') { closePanels(); openSkillForm(s); return; }
    if (a === 'pin') s.pinned = !s.pinned;
    if (a === 'up' && i > 0) [skills[i - 1], skills[i]] = [skills[i], skills[i - 1]];
    if (a === 'down' && i < skills.length - 1) [skills[i + 1], skills[i]] = [skills[i], skills[i + 1]];
    if (a === 'edit') return openSkillEditor(s.id);
    if (a === 'dup') { const c = deepCopy(s); c.id = 'u_' + uid(); c.name += '（複製）'; c.pinned = false; skills.splice(i + 1, 0, c); }
    if (a === 'share') return shareSkill(s);
    if (a === 'del') {
      if (Date.now() - (it._arm || 0) > 3000) { it._arm = Date.now(); toast(`再按一次「刪除」確認刪掉「${s.name}」`); return; }
      skills.splice(i, 1);
    }
    saveSkills(); renderSkillList();
  }));
}
function restoreBuiltins() {
  let n = 0;
  for (const b of BUILTIN_SKILLS) if (!skills.some(s => s.id === b.id)) { skills.push(deepCopy(b)); n++; }
  saveSkills(); renderSkillList(); toast(n ? `已加回 ${n} 個內建技能` : '內建技能都還在');
}

// ---------- 技能編輯器 ----------
let editing = null;
function openSkillEditor(id) {
  const src = id && skills.find(s => s.id === id);
  editing = src ? deepCopy(src) : { id: 'u_' + uid(), icon: '🧩', name: '', desc: '', pinned: true, about: true, synth: false,
    steps: [{ role: 'claude', title: '第 1 步', prompt: '{問題}' }] };
  editing._new = !src;
  closeSheet(); renderSkillEditor(); $('#skillEditPanel').classList.remove('hidden');
}
function renderSkillEditor() {
  const e = editing, body = $('#skillEditBody');
  body.innerHTML = `
    <div class="key-block">
      <div class="ed-row"><input id="ed_icon" class="ed-icon" maxlength="4" value="${esc(e.icon)}"><input id="ed_name" placeholder="技能名稱（例：寫臉書貼文）" value="${esc(e.name)}"></div>
      <input id="ed_desc" class="ed-full" placeholder="一句話說明（可不填）" value="${esc(e.desc || '')}">
    </div>
    <label class="switch-row"><span>放在首頁當快捷按鈕</span><input type="checkbox" id="ed_pinned" ${e.pinned ? 'checked' : ''}></label>
    <label class="switch-row"><span>附上「關於我」</span><input type="checkbox" id="ed_about" ${e.about !== false ? 'checked' : ''}></label>
    <label class="switch-row"><span>最後整合成一份答案<small>適合「三家各答」這種平行的技能</small></span><input type="checkbox" id="ed_synth" ${e.synth ? 'checked' : ''}></label>
    <div class="note ed-help">提示詞小技巧：<br>・<b>{主題}</b> 會變成使用時要填的欄位；<b>{語氣=親切口語}</b> 是有預設值的欄位<br>・<b>{prev}</b> 會換成前面步驟的回答（不寫也會自動附在最後）</div>
    ${e.steps.map((st, i) => `<div class="key-block step" data-i="${i}">
      <div class="ed-row"><b>第 ${i + 1} 步</b>
        <select class="role-sel st-role">${ROLE_KEYS.map(k => `<option value="${k}" ${k === st.role ? 'selected' : ''}>${ROLES[k].emoji} ${ROLES[k].name}</option>`).join('')}</select>
        <span class="sp"></span><button class="text-btn" data-a="up">↑</button><button class="text-btn" data-a="down">↓</button><button class="text-btn danger" data-a="del">✕</button></div>
      <input class="ed-full st-title" placeholder="這一步的標題" value="${esc(st.title || '')}">
      <textarea class="prompt-edit st-prompt" rows="5" placeholder="給這家 AI 的提示詞">${esc(st.prompt || '')}</textarea>
      ${i > 0 ? `<label class="mini-check"><input type="checkbox" class="st-together" ${st.together ? 'checked' : ''}> 跟上一步同時進行（不等上一步的回答）</label>` : ''}
    </div>`).join('')}
    <button class="wide-btn ghost" id="ed_add">＋ 新增一步</button>
    <div class="note" id="ed_vars"></div>`;
  const collect = () => {
    e.icon = $('#ed_icon').value.trim() || '🧩'; e.name = $('#ed_name').value.trim(); e.desc = $('#ed_desc').value.trim();
    e.pinned = $('#ed_pinned').checked; e.about = $('#ed_about').checked; e.synth = $('#ed_synth').checked;
    $$('.step', body).forEach(el => {
      const st = e.steps[+el.dataset.i];
      st.role = $('.st-role', el).value; st.title = $('.st-title', el).value.trim(); st.prompt = $('.st-prompt', el).value;
      const tg = $('.st-together', el); st.together = tg ? tg.checked : false;
    });
    const vars = skillVars(e);
    $('#ed_vars').textContent = vars.length ? '使用時要填：' + vars.map(v => v.name + (v.def ? `（預設 ${v.def}）` : '')).join('、') : '這個技能不需要填欄位，點了就直接開始';
  };
  body.oninput = collect; body.onchange = collect; collect();
  $$('.step', body).forEach(el => el.addEventListener('click', ev => {
    const a = ev.target.dataset.a; if (!a) return;
    collect(); const i = +el.dataset.i, S = e.steps;
    if (a === 'up' && i > 0) [S[i - 1], S[i]] = [S[i], S[i - 1]];
    if (a === 'down' && i < S.length - 1) [S[i + 1], S[i]] = [S[i], S[i + 1]];
    if (a === 'del') { if (S.length === 1) return toast('至少要有一步'); S.splice(i, 1); }
    renderSkillEditor();
  }));
  $('#ed_add').addEventListener('click', () => {
    collect(); const used = new Set(e.steps.map(s => s.role));
    e.steps.push({ role: ROLE_KEYS.find(k => !used.has(k)) || 'chatgpt', title: `第 ${e.steps.length + 1} 步`, prompt: '{prev}' });
    renderSkillEditor();
  });
  editing._collect = collect;
}
function saveSkillEditor() {
  const e = editing; e._collect();
  if (!e.name) return toast('請取個技能名稱');
  if (e.steps.some(s => !s.prompt.trim())) return toast('每一步都要有提示詞');
  const isNew = e._new; delete e._new; delete e._collect;
  const i = skills.findIndex(s => s.id === e.id);
  if (i >= 0) skills[i] = e; else skills.push(e);
  saveSkills(); $('#skillEditPanel').classList.add('hidden');
  if (!$('#skillsPanel').classList.contains('hidden')) renderSkillList();
  toast(isNew ? `已新增技能「${e.name}」` : '已儲存');
}
/** 把這一題的分工存成技能 */
function skillFromRun(run) {
  if (!run.tasks.length) return toast('這一題還沒有分工');
  const sorted = run.tasks.slice().sort((a, b) => a.stage - b.stage);
  editing = { id: 'u_' + uid(), icon: '🧩', name: clip(run.q.replace(/\s+/g, ' '), 12), desc: '', pinned: true, about: !run.noAbout,
    synth: needsSynth(run), _new: true,
    steps: sorted.map((t, i) => ({ role: t.role, title: t.title, prompt: t.prompt, together: i > 0 && t.stage === sorted[i - 1].stage })) };
  renderSkillEditor(); $('#skillEditPanel').classList.remove('hidden');
  toast('提示詞裡要每次換的字，改成 {欄位名稱} 就能重複使用', 4500);
}

// ---------- 技能分享碼 ----------
const b64e = s => btoa(unescape(encodeURIComponent(s)));
const b64d = s => decodeURIComponent(escape(atob(s)));
function shareSkill(s) {
  const data = { v: 1, icon: s.icon, name: s.name, desc: s.desc, about: s.about !== false, synth: !!s.synth,
    steps: s.steps.map(st => ({ role: st.role, title: st.title, prompt: st.prompt, together: !!st.together })) };
  const code = 'AITRIO-SKILL:' + b64e(JSON.stringify(data));
  N.share(`「三 AI 協同」技能：${s.icon || ''} ${s.name}\n${s.desc || ''}\n\n使用方法：複製整段文字 → 打開 App →「🧩 技能…」→「匯入」貼上。\n${code}`);
}
function parseSkillCode(text) {
  const m = String(text || '').match(/AITRIO-SKILL:([A-Za-z0-9+/=\s]+)/); if (!m) return null;
  try {
    const d = JSON.parse(b64d(m[1].replace(/\s+/g, '')));
    if (!d || !Array.isArray(d.steps) || !d.steps.length || d.steps.length > 8) return null;
    return { id: 'u_' + uid(), icon: clip(String(d.icon || '🧩'), 4), name: clip(String(d.name || '匯入的技能'), 20), desc: clip(String(d.desc || ''), 80),
      pinned: false, about: d.about !== false, synth: !!d.synth,
      steps: d.steps.map(st => ({ role: ROLES[st.role] ? st.role : 'chatgpt', title: clip(String(st.title || ''), 20), prompt: String(st.prompt || '').slice(0, 6000), together: !!st.together })) };
  } catch (e) { return null; }
}
function openImport(prefill) {
  openSheet('匯入技能', `<div class="note">貼上別人分享的技能（含 AITRIO-SKILL: 開頭那一串）。</div>
    <textarea class="f-input" id="imText" rows="5">${esc(prefill || '')}</textarea>
    <div id="imPrev"></div>
    <div class="btns"><button class="btn" id="imPaste">📋 從剪貼簿貼上</button><button class="btn primary" id="imGo">匯入</button></div>`, body => {
    const ta = $('#imText', body);
    const preview = () => {
      const sk = parseSkillCode(ta.value);
      $('#imPrev', body).innerHTML = !ta.value.trim() ? '' : !sk ? '<div class="err">看不懂這段分享碼，請確認有完整複製</div>' :
        `<div class="key-block"><b>${esc(sk.icon)} ${esc(sk.name)}</b><div class="note">${esc(sk.desc)}</div>` +
        sk.steps.map((st, i) => `<details class="prompt"><summary>第 ${i + 1} 步：${ROLES[st.role].emoji} ${esc(st.title)}</summary><div class="pre">${esc(st.prompt)}</div></details>`).join('') +
        '<div class="note">匯入前請先看過提示詞，確定內容沒問題。</div></div>';
    };
    ta.addEventListener('input', preview); preview();
    $('#imPaste', body).addEventListener('click', () => { ta.value = N.readClipboard() || ''; preview(); });
    $('#imGo', body).addEventListener('click', () => {
      const sk = parseSkillCode(ta.value); if (!sk) return toast('看不懂這段分享碼');
      sk.pinned = skills.filter(s => s.pinned).length < 6;
      skills.push(sk); saveSkills(); closeSheet();
      if (!$('#skillsPanel').classList.contains('hidden')) renderSkillList();
      toast(`已匯入「${sk.name}」${sk.pinned ? '，已放到首頁快捷' : ''}`);
    });
  });
}

// ---------- 交接摘要 ----------
function handoffText(run) {
  const done = run.tasks.filter(t => t.answer), todo = run.tasks.filter(t => !t.answer);
  const L = [];
  L.push('【三AI協同 交接摘要】');
  L.push(`時間：${fmtTime(run.t)}`);
  L.push(`題目／技能：${run.q.replace(/\n/g, '；')}`);
  if ((run.images || []).length) L.push(`附圖：${run.images.length} 張（接手時請另外附上圖片）`);
  L.push(`進度：已完成 ${done.length}/${run.tasks.length} 項` + (needsSynth(run) ? (run.final ? '，已整合' : '，尚未整合') : ''));
  if (run.final) { L.push('', '■ 最終答案', clip(run.final, 3000)); }
  else if (done.length) {
    L.push('', '■ 已完成');
    done.forEach(t => L.push(`◆ ${t.title}（${ROLES[t.role].name}）`, clip(t.answer, 1500), ''));
  }
  if (todo.length) {
    L.push('', '■ 待辦');
    todo.forEach(t => L.push(`- ${t.title}（交給 ${ROLES[t.role].name}）：${clip(t.prompt.replace(/\{prev\}/g, '（前面步驟的結果）').replace(/\s+/g, ' '), 200)}`));
  } else if (needsSynth(run) && !run.final) L.push('', '■ 待辦', '- 把上面的結果整合成一份最終答案');
  L.push('', '（把這段貼給任何 AI，說「請接著完成待辦」就能接手；或在三 AI 協同按「↩ 接續進度」貼上）');
  return L.join('\n');
}
function openHandoff(run) {
  const text = run.handoff || handoffText(run);
  const canAi = cfg.keys.gemini && !cfg.saver;
  openSheet('📝 交接摘要', `<div class="note">中途要停時存下來，之後按「↩ 接續進度」貼回來，或直接貼給任何一家 AI 接手。可以自己修改。</div>
    <textarea class="f-input" id="hoText" rows="12">${esc(text)}</textarea>
    <div class="btns"><button class="btn primary" id="hoCopy">複製</button><button class="btn" id="hoShare">分享／存檔</button>
    ${canAi ? '<button class="btn" id="hoAi">✨ 用 Gemini 精簡</button>' : ''}<button class="btn" id="hoReset">重新產生</button></div>`, body => {
    const ta = $('#hoText', body);
    const keep = () => { run.handoff = ta.value; saveHistory(); };
    ta.addEventListener('input', keep);
    $('#hoCopy', body).addEventListener('click', () => { keep(); N.copy(ta.value); lastClipHandled = ta.value; toast('已複製交接摘要'); });
    $('#hoShare', body).addEventListener('click', () => { keep(); N.share(ta.value); });
    $('#hoReset', body).addEventListener('click', () => { ta.value = handoffText(run); keep(); });
    const ai = $('#hoAi', body);
    if (ai) ai.addEventListener('click', async () => {
      ai.disabled = true; ai.textContent = '精簡中…';
      try {
        ta.value = (await callGemini(cfg.models.planner, '你負責壓縮工作交接摘要，一律用繁體中文。',
          `把下面的交接摘要精簡：保留【三AI協同 交接摘要】的格式與所有標題（時間、題目、進度、■ 已完成／最終答案、■ 待辦、最後一行說明），「已完成」每項壓到 5 行內，保留所有數字、結論、程式碼關鍵片段與來源連結，不要新增內容。只輸出摘要本身。\n\n${ta.value}`)).trim();
        keep(); toast('已精簡');
      } catch (e) { toast(e.message, 4000); }
      ai.disabled = false; ai.textContent = '✨ 用 Gemini 精簡';
    });
  });
}
/** 「↩ 接續進度」：從未完成的紀錄繼續，或貼上交接摘要 */
function openResume() {
  const open = hist.filter(h => h.tasks.length && (h.tasks.some(t => !t.answer) || (needsSynth(h) && !h.final))).slice(0, 8);
  openSheet('↩ 接續進度', `
    ${open.length ? '<div class="f-label">還沒做完的</div>' + open.map(h => `<button class="ex resume-item" data-id="${h.id}">${esc(clip(h.q.replace(/\n/g, '　'), 50))}<small>${fmtTime(h.t)}・${h.tasks.filter(t => t.answer).length}/${h.tasks.length} 完成</small></button>`).join('') : ''}
    <div class="f-label">貼上交接摘要</div>
    <textarea class="f-input" id="rsText" rows="6" placeholder="貼上之前存的【三AI協同 交接摘要】"></textarea>
    <label class="f-label">接下來要做什麼</label>
    <input class="f-input" id="rsNext" value="請接著完成交接摘要裡的待辦事項">
    <div class="btns"><button class="btn" id="rsPaste">📋 從剪貼簿貼上</button><button class="btn primary" id="rsGo">繼續</button></div>`, body => {
    $$('.resume-item', body).forEach(b => b.addEventListener('click', () => {
      const h = hist.find(x => x.id === b.dataset.id); if (!h) return;
      current = h; h.planning = false; closeSheet(); renderAll(); toast('已回到這一題，從沒做完的步驟繼續');
    }));
    $('#rsPaste', body).addEventListener('click', () => { $('#rsText', body).value = N.readClipboard() || ''; });
    $('#rsGo', body).addEventListener('click', () => {
      const sum = $('#rsText', body).value.trim(); if (!sum) return toast('請先貼上交接摘要');
      if (/AITRIO-SKILL:/.test(sum)) { closeSheet(); return openImport(sum); }
      const next = $('#rsNext', body).value.trim() || '請接著完成交接摘要裡的待辦事項';
      closeSheet(); ask(next, { ctx: `【上次的交接摘要，請參考】\n${sum}\n\n`, resumed: true });
    });
  });
}

// ---------- 交叉審查（挑錯） ----------
function openReview(run, t) {
  const suggest = t.role === 'claude' ? 'chatgpt' : 'claude';
  openSheet('🔎 找人挑錯', `<div class="note">把「${esc(t.title)}」的回答交給另一家 AI 審查，找錯誤、遺漏或過時的地方，並給修正版。</div>
    <div class="btns col">${ROLE_KEYS.map(k => `<button class="btn ${k === suggest ? 'primary' : ''} rv-pick" data-r="${k}">${ROLES[k].emoji} 交給 ${ROLES[k].name} 審查${k === t.role ? '（同一家，效果較差）' : k === suggest ? '（建議）' : ''}</button>`).join('')}</div>`, body => {
    $$('.rv-pick', body).forEach(b => b.addEventListener('click', () => {
      const role = b.dataset.r, maxStage = Math.max(...run.tasks.map(x => x.stage));
      run.tasks.push({ id: uid(), role, title: clip('審查：' + t.title, 16), stage: maxStage + 1, noPrev: true, reviewOf: t.id,
        prompt: `請擔任嚴格的審查者，檢查下面這份回答：找出錯誤、遺漏、過時或不適用台灣的地方，逐點列出並說明理由，最後給一份修正後的完整版本。\n\n【當初的需求】\n${clip(t.prompt, 1500)}\n\n【要審查的回答】\n${t.answer}`,
        img: (run.images || []).length > 0 && !!t.img, status: 'idle', answer: '', via: '', err: '' });
      run.final = ''; saveHistory(); closeSheet(); renderRun(run); autoRun(run);
      toast(`已新增審查卡，按「送到 ${ROLES[role].name}」`);
      const cards = $$('.card[data-id]'); if (cards.length) cards[cards.length - 1].scrollIntoView({ behavior: 'smooth', block: 'center' });
    }));
  });
}

// ---------- 收到別的 App 分享的文字 ----------
function onShared(text) {
  text = String(text || '').trim(); if (!text) return;
  closePanels();
  if (/AITRIO-SKILL:/.test(text)) return openImport(text);
  const waiting = current ? waitingTargets(current) : [];
  const pinned = skills.filter(s => s.pinned);
  openSheet('收到分享的文字', `<div class="share-prev">${esc(clip(text, 160))}</div>
    <div class="btns col">
      ${waiting.length ? '<button class="btn primary" data-a="answer">📋 這是 AI 的回答，放進等待中的卡片</button>' : ''}
      <button class="btn ${waiting.length ? '' : 'primary'}" data-a="ask">💬 當成新問題（自動分工）</button>
      ${pinned.map(s => `<button class="btn" data-sk="${esc(s.id)}">${esc(s.icon || '🧩')} 用「${esc(s.name)}」處理</button>`).join('')}
      <button class="btn" data-a="edit">✏️ 放進輸入框，我自己改</button>
    </div>`, body => body.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    closeSheet();
    if (b.dataset.a === 'answer') return showClipBar(text, waitingTargets(current));
    if (b.dataset.a === 'ask') return ask(text);
    if (b.dataset.a === 'edit') { const q = $('#q'); q.value = text; autosize(q); q.focus(); return; }
    const sk = skills.find(s => s.id === b.dataset.sk); if (sk) openSkillForm(sk, text);
  }));
}

// ---------- 啟動捷徑（快速設定磚／桌面長按捷徑） ----------
window.onLaunchAction = a => {
  if (!window.__ready) { window.__pendingAction = a; return; }
  a = String(a || ''); closePanels(); closeSheet();
  if (a === 'new') { current = null; renderAll(); const q = $('#q'); setTimeout(() => q.focus(), 100); return; }
  if (a === 'resume') return openResume();
  if (a.startsWith('skill:')) { const sk = skills.find(s => s.id === a.slice(6)); if (sk) openSkillForm(sk); else toast('這個技能已被刪除'); }
};
function syncShortcuts() {
  if (!N.setShortcuts) return;
  try { N.setShortcuts(JSON.stringify(skills.filter(s => s.pinned).slice(0, 3).map(s => ({ id: s.id, label: `${s.icon || ''} ${s.name}`.trim() })))); } catch (e) {}
}

// ---------- Gemini 免費額度提醒 ----------
/* 免費額度每天在美國太平洋時間午夜（台灣下午 3～4 點）重置 */
function gemDay() { try { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }); } catch (e) { return new Date().toISOString().slice(0, 10); } }
function gemUse() { const u = loadJSON('gemUse', {}); return u.d === gemDay() ? u : { d: gemDay(), n: 0, n429: 0, warned: 0 }; }
function countGemini(status) {
  const u = gemUse(); u.n++; if (status === 429) u.n429++;
  const lim = cfg.gemLimit || 200;
  if (u.n >= lim && u.warned < 2) { u.warned = 2; setTimeout(() => toast(`Gemini 免費 API 今天已用 ${u.n} 次，達到你設的上限 ${lim}。建議改按「送到 App」，或開「省額度模式」`, 6000), 300); }
  else if (u.n >= lim * 0.8 && u.warned < 1) { u.warned = 1; setTimeout(() => toast(`提醒：Gemini 免費 API 今天已用 ${u.n} 次（上限設 ${lim}）`, 4500), 300); }
  N.setPref('gemUse', JSON.stringify(u));
}
function showGemUse() {
  const u = gemUse(), el = $('#gemUse'); if (!el) return;
  el.textContent = `今天已用 ${u.n} 次${u.n429 ? `，其中 ${u.n429} 次被擋（429）` : ''}。台灣時間每天下午 3～4 點重置。`;
}

function initSkills() {
  renderQuick(); syncShortcuts();
  $('#btnSkillAdd').addEventListener('click', () => openSkillEditor(null));
  $('#btnSkillImport').addEventListener('click', () => openImport(''));
  $('#btnSkillRestore').addEventListener('click', restoreBuiltins);
  $('#btnSkillSave').addEventListener('click', saveSkillEditor);
  $('#btnSkillEditClose').addEventListener('click', () => $('#skillEditPanel').classList.add('hidden'));
  $('#sheetClose').addEventListener('click', closeSheet);
  $('#sheet').addEventListener('click', e => { if (e.target.id === 'sheet') closeSheet(); });
}

// ---------- 圖片 ----------
const MAX_IMG = 4;
let attached = []; // 還沒送出的圖片 [{id, thumb}]
function runImgIds(run) { return (run.images || []).map(i => i.id); }
function taskImgs(run, t) { return t.img ? runImgIds(run) : []; }
/** 取出目前附加的圖片（送出時呼叫） */
function takeAttached() { const a = attached; attached = []; renderAttach(); return a; }
function renderAttach() {
  const html = attached.map((a, i) => `<div class="att"><img src="${esc(a.thumb)}"><button data-i="${i}">✕</button></div>`).join('');
  for (const box of [$('#attach'), $('#skAttach')]) {
    if (!box) continue;
    box.innerHTML = html; box.classList.toggle('hidden', !attached.length);
    $$('button', box).forEach(b => b.addEventListener('click', () => { attached.splice(+b.dataset.i, 1); renderAttach(); }));
  }
  const btn = $('#btnAttach'); if (btn) btn.classList.toggle('has', attached.length > 0);
}
function pickImages() {
  if (attached.length >= MAX_IMG) return toast(`最多附 ${MAX_IMG} 張圖片`);
  N.pickImages(MAX_IMG - attached.length);
}
function takePhoto() {
  if (attached.length >= MAX_IMG) return toast(`最多附 ${MAX_IMG} 張圖片`);
  N.takePhoto();
}
function openAttachMenu() {
  openSheet('附加圖片', `<div class="note">可以附錯誤碼、銘牌、截圖、現場照片，最多 ${MAX_IMG} 張。送到 App 時會一起帶過去；Gemini 指揮官和 API 也看得到。</div>
    <div class="btns col"><button class="btn primary" id="amPick">🖼 從相簿選</button><button class="btn" id="amCam">📷 拍照</button>
    ${attached.length ? '<button class="btn" id="amClear">🗑 移除已附加的圖片</button>' : ''}</div>`, body => {
    $('#amPick', body).addEventListener('click', () => { closeSheet(); pickImages(); });
    $('#amCam', body).addEventListener('click', () => { closeSheet(); takePhoto(); });
    const c = $('#amClear', body); if (c) c.addEventListener('click', () => { attached = []; renderAttach(); closeSheet(); });
  });
}
/** 原生端選好／拍好／分享進來的圖片 */
window.onImagesPicked = res => {
  const imgs = (res && res.images) || [];
  if (!imgs.length) { if (res && res.from !== 'camera') toast('讀不到這張圖片，換一張試試'); return; }
  const room = MAX_IMG - attached.length;
  attached = attached.concat(imgs.slice(0, Math.max(0, room)));
  renderAttach();
  if (imgs.length > room) toast(`最多 ${MAX_IMG} 張，多的沒有加入`);
  if (res.from === 'share') {
    closePanels();
    if (res.text) { const q = $('#q'); q.value = res.text; autosize(q); }
    toast(`已附加 ${Math.min(imgs.length, room)} 張圖片，輸入問題後送出，或點上方技能`, 4000);
  }
};
function cleanUnusedImages() {
  const keep = new Set(attached.map(a => a.id));
  hist.forEach(h => (h.images || []).forEach(i => keep.add(i.id)));
  try { N.cleanImages(JSON.stringify([...keep])); } catch (e) {}
}

// ---------- 面板 / 返回鍵 ----------
function openPanel(id) { $('#' + id).classList.remove('hidden'); }
function closePanels() { $$('.panel').forEach(p => p.classList.add('hidden')); }
window.onAndroidBack = () => {
  if (!$('#sheet').classList.contains('hidden')) { closeSheet(); return true; }
  if (!$('#skillEditPanel').classList.contains('hidden')) { $('#skillEditPanel').classList.add('hidden'); return true; }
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
  $('#histSearch').addEventListener('input', renderHistory);
  $('#histStar').addEventListener('click', () => { histStarOnly = !histStarOnly; renderHistory(); });
  initSkills();
  $('#btnAttach').addEventListener('click', openAttachMenu);
  cleanUnusedImages();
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
  window.__ready = true;
  if (window.__pendingAction) { const a = window.__pendingAction; window.__pendingAction = null; window.onLaunchAction(a); }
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
