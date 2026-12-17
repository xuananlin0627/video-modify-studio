// 點擊工具列圖示：若工作室分頁已開啟就切換過去，否則開新分頁。
const APP_URL = chrome.runtime.getURL('app/index.html');

chrome.action.onClicked.addListener(async () => {
  const tabs = await chrome.tabs.query({ url: APP_URL });
  if (tabs.length > 0) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    await chrome.windows.update(tabs[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: APP_URL });
  }
});
