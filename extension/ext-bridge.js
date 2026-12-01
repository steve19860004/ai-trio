/* 三 AI 協同（Chrome 擴充功能）— 取代手機版的原生橋接
 * 同一份 app.js：設定存在擴充功能自己的 localStorage；
 * 「送到 ○○」改成自動打開三家網頁、貼上、送出、等回答、抓回來。GPLv3
 */
'use strict';
document.documentElement.classList.add('ext');

const AutoDriver = (() => {
  const SITES = {
    chatgpt: { url: 'https://chatgpt.com/', host: 'chatgpt.com', name: 'ChatGPT' },
    claude: { url: 'https://claude.ai/new', host: 'claude.ai', name: 'Claude' },
    gemini: { url: 'https://gemini.google.com/app', host: 'gemini.google.com', name: 'Gemini' },
  };
  const queues = {};
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const tabIds = () => { try { return JSON.parse(localStorage.getItem('ext_tabs') || '{}'); } catch (e) { return {}; } };

  async function getTab(role) {
    const site = SITES[role], ids = tabIds();
    if (ids[role]) {
      try { const t = await chrome.tabs.get(ids[role]); if (t && t.url && t.url.includes(site.host)) return t; } catch (e) {}
    }
    const me = await chrome.tabs.getCurrent();
    const t = await chrome.tabs.create({ url: site.url, active: false, windowId: me ? me.windowId : undefined });
    ids[role] = t.id; localStorage.setItem('ext_tabs', JSON.stringify(ids));
    return t;
  }
  function waitLoaded(tabId, ms = 30000) {
    return new Promise(res => {
      let done = false;
      const fin = () => { if (done) return; done = true; chrome.tabs.onUpdated.removeListener(fn); res(); };
      const fn = (id, info) => { if (id === tabId && info.status === 'complete') fin(); };
      chrome.tabs.onUpdated.addListener(fn);
      setTimeout(fin, ms);
    });
  }
  async function connect(tabId) {
    for (let i = 0; i < 20; i++) {
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
        const port = chrome.tabs.connect(tabId, { name: 'aitrio' });
        const ok = await new Promise(res => {
          const t = setTimeout(() => res(false), 1500);
          port.onMessage.addListener(function f(m) { if (m.type === 'pong') { clearTimeout(t); port.onMessage.removeListener(f); res(true); } });
          port.onDisconnect.addListener(() => { clearTimeout(t); res(false); });
          port.postMessage({ type: 'ping' });
        });
        if (ok) return port;
      } catch (e) { /* 頁面還沒好，等一下再試 */ }
      await sleep(1000);
    }
    throw new Error('連不上那個分頁，請重新整理它再按「重送」');
  }

  /** 先在背景跑；找不到輸入框時，把那家分頁切到前面再試一次（有些網站在背景分頁不會畫出輸入框） */
  async function runJob(job) {
    try { return await runOnce(job); }
    catch (e) {
      if (job.focus || !/找不到 .* 的輸入框|沒有開始回答/.test(e.message || '')) throw e;
      const me = await chrome.tabs.getCurrent();
      try { return await runOnce(Object.assign({}, job, { focus: true })); }
      finally { if (me) chrome.tabs.update(me.id, { active: true }).catch(() => {}); }
    }
  }
  async function runOnce(job) {
    const site = SITES[job.role];
    if (!site) throw new Error('不支援的 AI');
    const tab = await getTab(job.role);
    await chrome.tabs.update(tab.id, { url: site.url, active: !!job.focus }); // 每次開新對話
    await waitLoaded(tab.id);
    await sleep(1500);
    const port = await connect(tab.id);
    return new Promise((res, rej) => {
      port.onMessage.addListener(m => { if (m.type === 'done') { port.disconnect(); m.err ? rej(new Error(m.err)) : res(m.text); } });
      port.onDisconnect.addListener(() => rej(new Error(`${site.name} 分頁被關掉或重新整理了，請按「重送」`)));
      port.postMessage({ type: 'run', prompt: job.prompt });
    });
  }

  /** 同一家一次只跑一個，三家可以同時跑 */
  function send(job) {
    const prev = queues[job.role] || Promise.resolve();
    const p = prev.then(() => runJob(job)).then(
      text => window.onAutoAnswer && window.onAutoAnswer({ key: job.key, text }),
      async err => {
        window.onAutoAnswer && window.onAutoAnswer({ key: job.key, err: err.message || String(err) });
        if (/登入|驗證|用量/.test(err.message || '')) { const ids = tabIds(); if (ids[job.role]) chrome.tabs.update(ids[job.role], { active: true }).catch(() => {}); }
      });
    queues[job.role] = p.catch(() => {});
  }
  return { send };
})();

let clipCache = '';
async function refreshClip() { try { clipCache = await navigator.clipboard.readText(); } catch (e) {} }

window.Native = {
  http(id, method, url, headers, body, timeoutSec) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), (timeoutSec || 180) * 1000);
    fetch(url, { method, headers: JSON.parse(headers || '{}'), body: body || undefined, signal: ctl.signal })
      .then(async r => window.__httpDone(id, r.status, await r.text()))
      .catch(e => window.__httpDone(id, 0, String(e && e.message || e)))
      .finally(() => clearTimeout(timer));
  },
  getPref(k) { return localStorage.getItem(k) || ''; },
  setPref(k, v) { localStorage.setItem(k, v); },
  copy(t) { clipCache = t; navigator.clipboard.writeText(t).catch(() => {}); },
  toast() {},
  share(t) { this.copy(t); setTimeout(() => window.toast && toast('已複製，可以貼到 LINE、FB 或記事本'), 0); },
  openUrl(u) { chrome.tabs.create({ url: u }); },
  sendToApp(pkg, t, w) { this.copy(t); chrome.tabs.create({ url: w }); return 'web'; },
  isInstalled() { return true; },
  readClipboard() { return clipCache; },
  version() { return chrome.runtime.getManifest().version; },
  setShortcuts() {},
  exportFile(name, text) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = name; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  },
  importFile() {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.json,application/json,text/plain';
    inp.onchange = () => { const f = inp.files[0]; if (!f) return; const r = new FileReader(); r.onload = () => window.onBackupFile && window.onBackupFile(String(r.result)); r.readAsText(f); };
    inp.click();
  },
  autoSend(job) { AutoDriver.send(job); },
};

// 切回這個分頁時：更新剪貼簿（手動複製回答時用）
window.addEventListener('focus', () => refreshClip().then(() => window.onAppFocus && window.onAppFocus()));
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshClip(); });

// 右鍵「用三 AI 協同處理」送來的文字
function takeShare(text) { if (text && window.onSharedText) window.onSharedText(text); }
chrome.runtime.onMessage.addListener(m => { if (m && m.type === 'aitrio-share') takeShare(m.text); });
window.addEventListener('load', () => {
  const m = location.hash.match(/^#share=(.*)$/);
  if (m) { history.replaceState(null, '', location.pathname); setTimeout(() => takeShare(decodeURIComponent(m[1])), 300); }
  refreshClip();
});
