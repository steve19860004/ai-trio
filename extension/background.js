/* 三 AI 協同（Chrome 擴充功能）— 背景
 * 點工具列圖示：打開（或切到）三 AI 協同分頁
 * 網頁上選取文字 → 右鍵「用三 AI 協同處理」
 * GPLv3
 */
const APP = chrome.runtime.getURL('app.html');

async function openApp(shareText) {
  const tabs = await chrome.tabs.query({ url: APP + '*' });
  if (tabs.length) {
    const t = tabs[0];
    await chrome.tabs.update(t.id, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
    if (shareText) chrome.runtime.sendMessage({ type: 'aitrio-share', text: shareText }).catch(() => {});
    return;
  }
  await chrome.tabs.create({ url: APP + (shareText ? '#share=' + encodeURIComponent(shareText) : ''), index: 0, pinned: false });
}

chrome.action.onClicked.addListener(() => openApp());

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: 'aitrio-share', title: '用三 AI 協同處理「%s」', contexts: ['selection'] });
});
chrome.contextMenus.onClicked.addListener(info => {
  if (info.menuItemId === 'aitrio-share' && info.selectionText) openApp(info.selectionText);
});
