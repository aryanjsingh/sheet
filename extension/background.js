// The keyboard shortcut starts the element picker on the current tab.
chrome.commands.onCommand.addListener(async command => {
  if (command !== 'pick-element') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['capture.js', 'picker.js'] }).catch(() => {});
});

// Screenshots for pixels the page can't hand over (WebGL canvases, cross-origin video, iframes).
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== 'sheet-shot' || !sender.tab) return;
  chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: 'png' }).then(reply, () => reply(null));
  return true;
});
