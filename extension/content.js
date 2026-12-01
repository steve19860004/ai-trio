/* 三 AI 協同 — 在 ChatGPT／Claude／Gemini 網頁裡：貼上提示詞 → 送出 → 等回答完成 → 把回答文字傳回去
 * 只在擴充功能要求時才注入，不會讀取或改動你其他的對話。
 * 網站改版時通常只要改下面的選擇器。GPLv3
 */
(() => {
  if (window.__aitrioContent) return;
  window.__aitrioContent = true;

  const SITES = {
    'chatgpt.com': {
      name: 'ChatGPT',
      input: ['#prompt-textarea', 'div[contenteditable="true"]#prompt-textarea', 'form textarea'],
      send: ['button[data-testid="send-button"]', '#composer-submit-button', 'button[aria-label*="Send"]', 'button[aria-label*="傳送"]', 'button[aria-label*="送出"]'],
      stop: ['button[data-testid="stop-button"]', 'button[aria-label*="Stop"]', 'button[aria-label*="停止"]'],
      msgs: ['[data-message-author-role="assistant"]'],
      text: ['.markdown'],
    },
    'claude.ai': {
      name: 'Claude',
      input: ['div[contenteditable="true"].ProseMirror', 'fieldset div[contenteditable="true"]', 'div[contenteditable="true"]', 'textarea'],
      send: ['button[aria-label="Send message"]', 'button[aria-label="Send Message"]', 'button[aria-label*="傳送"]', 'button[aria-label*="Send"]'],
      stop: ['button[aria-label="Stop response"]', 'button[aria-label*="Stop"]', 'button[aria-label*="停止"]'],
      msgs: ['[data-is-streaming]', '.font-claude-response', '.font-claude-message'],
      streaming: '[data-is-streaming="true"]',
      text: ['.font-claude-response', '.font-claude-message', '.standard-markdown', '.progressive-markdown'],
    },
    'gemini.google.com': {
      name: 'Gemini',
      input: ['rich-textarea .ql-editor', 'div.ql-editor[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', 'div[contenteditable="true"]'],
      send: ['button.send-button:not(.stop)', 'button[aria-label*="傳送"]', 'button[aria-label*="Send"]', 'button[aria-label*="提交"]'],
      stop: ['button.send-button.stop', 'button[aria-label*="停止"]', 'button[aria-label*="Stop"]'],
      msgs: ['model-response'],
      text: ['message-content', '.markdown'],
    },
  };
  const S = SITES[location.hostname];
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const visible = el => !!el && el.isConnected && (el.offsetParent !== null || el.getClientRects().length > 0);
  const q = list => { for (const sel of list) { const all = [...document.querySelectorAll(sel)].filter(visible); if (all.length) return all[all.length - 1]; } return null; };
  const qAll = list => { for (const sel of list) { const all = [...document.querySelectorAll(sel)]; if (all.length) return all; } return []; };
  const enabled = b => b && !b.disabled && b.getAttribute('aria-disabled') !== 'true';

  async function waitFor(fn, ms, step = 300) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(step); }
    return null;
  }

  function currentText(el) { return (el.value != null && el.tagName === 'TEXTAREA') ? el.value : el.innerText || ''; }

  /** 把提示詞放進輸入框：先模擬「貼上」，不行再用輸入文字 */
  async function fill(el, text) {
    el.focus();
    await sleep(100);
    if (el.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    const probe = text.replace(/\s+/g, '').slice(0, 30);
    const ok = () => currentText(el).replace(/\s+/g, '').includes(probe);
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    } catch (e) { /* 改用下面的方法 */ }
    await sleep(300);
    if (ok()) return;
    document.execCommand('selectAll', false);
    document.execCommand('insertText', false, text);
    await sleep(300);
    if (ok()) return;
    el.innerText = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    await sleep(300);
    if (!ok()) throw new Error(`沒辦法把提示詞放進 ${S.name} 的輸入框`);
  }

  /** 元素的文字，連同同網域 iframe、開放的 shadow DOM 裡的文字 */
  function deepText(el) {
    let t = el.innerText || '';
    el.querySelectorAll('iframe').forEach(f => { try { const d = f.contentDocument; if (d && d.body) t += '\n' + d.body.innerText; } catch (e) {} });
    el.querySelectorAll('*').forEach(n => { if (n.shadowRoot) t += '\n' + [...n.shadowRoot.children].map(c => c.innerText || c.textContent || '').join('\n'); });
    return t;
  }
  const UI_LINE = /^(Copy code|複製程式碼|複製|Copy|顯示草稿|Show drafts|編輯|Edit|下載|Download|分享|Share|Writing|寫作|Show more|顯示更多|Show less|顯示較少|ChatGPT said:|ChatGPT 說：|ChatGPT 說:|Thought for .*|已思考.*|思考了.*|Sources|來源)$/i;
  const clean = t => String(t || '').split('\n').filter(l => !UI_LINE.test(l.trim())).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  /** 不靠網頁結構的抓法：整頁文字裡，找到剛送出的提示詞，它後面的就是回答 */
  let sentPrompt = '', inputEl = null;
  const FOOTER = /(ChatGPT can make mistakes|ChatGPT 可能會出錯|ChatGPT 可能會犯錯|Claude can make mistakes|Claude 可能會犯錯|Gemini can make mistakes|Gemini 可能會出錯|Gemini 可能會顯示不準確|Ask ChatGPT|詢問任何問題|Message ChatGPT|傳訊息給 ChatGPT|Do you like this personality|Is this conversation helpful|Make ChatGPT part of your growth|Start advertising)/;
  function diffAnswer() {
    if (!sentPrompt) return '';
    const page = (document.querySelector('main') || document.body).innerText || '';
    const lines = sentPrompt.split('\n').map(l => l.trim()).filter(Boolean);
    if (!lines.length) return '';
    const head = lines[0].slice(0, 40), tail = lines[lines.length - 1].slice(-30);
    const pos = page.lastIndexOf(head);
    if (pos < 0) return '';
    let rest = page.slice(pos);
    const t = rest.indexOf(tail);
    if (t >= 0 && t < sentPrompt.length * 1.5 + 200) rest = rest.slice(t + tail.length);
    else { // 提示詞太長被折起來（Show more）
      const m = rest.slice(0, 3000).match(/\n(Show more|顯示更多|展開|Show full message)\s*\n/);
      rest = m ? rest.slice(m.index + m[0].length) : rest.slice(Math.min(rest.length, head.length));
    }
    const f = rest.search(FOOTER);
    if (f >= 0) rest = rest.slice(0, f);
    // 去掉最下面輸入框區塊（送出鈕、模型選單）的字
    const box = inputEl && (inputEl.closest('form') || inputEl.parentElement);
    const boxText = box && box.isConnected ? (box.innerText || '').trim() : '';
    if (boxText) { const k = rest.lastIndexOf(boxText); if (k >= 0 && k > rest.length - boxText.length - 50) rest = rest.slice(0, k); }
    return clean(rest);
  }
  /** 最後一則回答：一則回答可能拆成好幾塊（說明文字、Writing 貼文區塊、圖卡…），全部合起來 */
  function lastAnswer() {
    const msgs = qAll(S.msgs);
    const m = msgs[msgs.length - 1];
    if (!m) return { text: diffAnswer(), imgs: 0 };
    const scope = m.closest('article, [data-testid^="conversation-turn"], model-response') || m;
    const blocks = scope === m ? [m] : [...scope.querySelectorAll(S.msgs.join(','))];
    const parts = [];
    for (const blk of blocks) {
      let best = clean(deepText(blk));
      for (const sel of S.text || []) {
        const inner = [...blk.querySelectorAll(sel)];
        if (!inner.length) continue;
        const joined = clean(inner.filter(e => !inner.some(o => o !== e && o.contains(e))).map(deepText).join('\n\n'));
        if (joined.length > best.length * 0.9) best = joined.length >= best.length ? joined : best;
        break;
      }
      if (best && !parts.includes(best)) parts.push(best);
    }
    let text = parts.join('\n\n');
    if (!text) text = clean(deepText(scope)); // 備案：整個回答區塊的文字
    const d = diffAnswer();
    if (d.length > text.length * 1.2 + 20) text = d; // 結構抓法漏掉時，用「提示詞後面的文字」
    const imgs = [...scope.querySelectorAll('img')].filter(i => visible(i) && (i.naturalWidth || i.width) >= 120 && (i.naturalHeight || i.height) >= 120).length;
    return { text, imgs };
  }
  function answerText(a) {
    if (!a.imgs) return a.text;
    const note = `（${S.name} 這則回答生成了 ${a.imgs} 張圖片，圖片沒辦法帶過來，請到 ${S.name} 網頁查看或下載）`;
    return a.text ? `${a.text}\n\n${note}` : note;
  }
  const busy = () => !!q(S.stop) || (S.streaming && !!document.querySelector(S.streaming));

  /** 網站改版時的備案：找畫面最下方、最大的可輸入區 */
  function guessInput() {
    const c = [...document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]')]
      .filter(visible).filter(e => !e.closest('[aria-hidden="true"]') && !e.closest('nav'));
    if (!c.length) return null;
    c.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom || (b.offsetWidth * b.offsetHeight) - (a.offsetWidth * a.offsetHeight));
    return c[0];
  }
  /** 找送出鈕的備案：輸入框附近、名稱像「送出」的按鈕 */
  function guessSend(input) {
    let box = input;
    for (let i = 0; i < 7 && box; i++, box = box.parentElement) {
      const btns = [...box.querySelectorAll('button')].filter(b => visible(b) && enabled(b));
      const hit = btns.find(b => /send|submit|傳送|送出|提交|發送/i.test((b.getAttribute('aria-label') || '') + (b.getAttribute('data-testid') || '') + (b.title || '')));
      if (hit) return hit;
      if (box.tagName === 'FORM' && btns.length) return btns[btns.length - 1];
    }
    return null;
  }
  function loginShown() {
    return [...document.querySelectorAll('a, button')].filter(visible).some(b => /^(登入|登錄|log ?in|sign ?in|免費註冊|sign up)$/i.test((b.innerText || '').trim()));
  }
  function diag() {
    const n = [...document.querySelectorAll('textarea, [contenteditable="true"]')].filter(visible).length;
    return `（網址 ${location.pathname}，標題「${document.title.slice(0, 30)}」，可輸入區 ${n} 個，分頁${document.hidden ? '在背景' : '在前景'}）`;
  }

  async function run(prompt, maxMs, onSent) {
    if (!S) throw new Error('這個網站不支援');
    let input = await waitFor(() => q(S.input), 20000);
    if (!input) input = guessInput();
    if (!input) {
      if (loginShown()) throw new Error(`${S.name} 還沒登入：請在那個分頁登入 ${S.name}，再按「重送」`);
      throw new Error(`找不到 ${S.name} 的輸入框 ${diag()}`);
    }
    const before = qAll(S.msgs).length;
    sentPrompt = prompt; inputEl = input;
    await fill(input, prompt);
    await sleep(500);
    const btn = await waitFor(() => { const b = q(S.send) || guessSend(input); return enabled(b) ? b : null; }, 10000);
    if (btn) btn.click();
    else {
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    }
    // 等新的回答出現
    const appeared = await waitFor(() => qAll(S.msgs).length > before || busy() || diffAnswer().length > 0, 60000, 500);
    if (!appeared) throw new Error(`送出後 ${S.name} 沒有開始回答（可能被要求登入、驗證或超過用量），請切到那個分頁看看`);
    if (onSent) onSent();
    // 等回答寫完：停止鈕消失、文字連續 3 秒沒變
    const end = Date.now() + maxMs;
    let last = '', same = 0, idle = 0;
    while (Date.now() < end) {
      await sleep(1000);
      const a = lastAnswer(), t = answerText(a), b = busy();
      if (t && t === last && !b) { if (++same >= (a.imgs ? 5 : 3)) return t; } else same = 0;
      // 停止鈕不見了、內容也 15 秒沒動（例如只有圖片或特殊卡片）→ 不要一直等
      if (!b && t === last) { if (++idle >= 15) return t || `（${S.name} 的回答沒有文字內容，可能是圖片或特殊卡片，請到 ${S.name} 網頁查看）\n診斷：回答區塊 ${qAll(S.msgs).length} 個、頁面找到提示詞 ${((document.querySelector('main') || document.body).innerText || '').includes((sentPrompt.split('\n').find(l => l.trim()) || '').trim().slice(0, 40)) ? '是' : '否'} ${diag()}`; } else idle = 0;
      last = t;
    }
    if (last) return last + '\n\n（⚠ 等太久，回答可能還沒寫完）';
    throw new Error(`${S.name} 太久沒回答`);
  }

  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'aitrio') return;
    port.onMessage.addListener(async msg => {
      if (msg.type === 'ping') { port.postMessage({ type: 'pong' }); return; }
      if (msg.type !== 'run') return;
      try {
        const text = await run(msg.prompt, msg.maxMs || 8 * 60 * 1000, () => port.postMessage({ type: 'sent' }));
        port.postMessage({ type: 'done', text });
      } catch (e) {
        port.postMessage({ type: 'done', err: e.message || String(e) });
      }
    });
  });
})();
