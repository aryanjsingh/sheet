// Popup: copy the page (or the visible area) to the clipboard, or start the element picker.
const status = document.getElementById('status');
const say = (text, kind = '') => { status.textContent = text; status.className = kind; };

document.querySelectorAll('button[data-mode]').forEach(button => button.addEventListener('click', async () => {
  const mode = button.dataset.mode;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !/^(https?|file):/.test(tab.url || '')) return say('This page can’t be copied (browser pages are protected).', 'error');
  if (mode === 'pick') {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['capture.js', 'picker.js'] });
    return window.close();
  }
  document.querySelectorAll('button').forEach(b => { b.disabled = true; });
  say('Copying…');
  // The clipboard write starts right away (inside the click); the HTML arrives when the capture finishes.
  const capture = (async () => {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['capture.js'] });
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: m => window.__sheetCapture[m](), args: [mode] });
    if (!result) throw Error('Nothing to copy on this page');
    return result;
  })();
  const blob = type => capture.then(r => new Blob([r.html], { type }));
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'text/html': blob('text/html'), 'text/plain': blob('text/plain') })]);
    const r = await capture;
    say(`Copied ${Math.round(r.width)} × ${Math.round(r.height)}, ${r.nodes} layers. Press ⌘V in Sheet.`, 'ok');
  } catch (e) {
    say(`Couldn’t copy: ${e.message}`, 'error');
  } finally {
    document.querySelectorAll('button').forEach(b => { b.disabled = false; });
  }
}));
