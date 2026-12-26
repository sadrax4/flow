// Relays between the ChatGPT tabs and the Teleprompter app on this computer.
// Requests go from here, not the page, so the site's CORS and local-network rules don't apply.
let config;
let queue = Promise.resolve(); // answers and log lines, sent to the app in order

async function getConfig() {
  config ??= await (await fetch(chrome.runtime.getURL('config.json'))).json();
  return config;
}

async function callApp(path, init = {}) {
  const { port, token } = await getConfig();
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    headers: {
      'X-TP-Token': token,
      'X-TP-Ext': chrome.runtime.getManifest().version, // lets the app spot an extension Chrome hasn't reloaded
      'Content-Type': 'application/json',
    },
  });
  if (res.status === 204) return null;
  if (res.status === 403) {
    config = undefined; // the app made a new key; read config.json again next time
    throw new Error('Teleprompter refused the key');
  }
  if (res.status === 409) {
    // Teleprompter carries a different copy of this extension and has just written it to disk: load it.
    chrome.runtime.reload();
    return null;
  }
  if (!res.ok) throw new Error(`Teleprompter replied ${res.status}`);
  return res.json();
}

function post(path, body) {
  queue = queue.then(() => callApp(path, { method: 'POST', body: JSON.stringify(body) })).catch(() => {});
}

const CHATGPT = ['https://chatgpt.com/*', 'https://chat.openai.com/*'];

// With a Phrasly AI Humanizer tab open, a finished answer goes there to be humanized; the bar then shows that version.
// Without one, the bar keeps ChatGPT's answer.
const PHRASLY = ['https://phrasly.ai/*', 'https://www.phrasly.ai/*'];
async function humanizerTab() {
  const tabs = await chrome.tabs.query({ url: PHRASLY }).catch(() => []);
  return tabs.find(t => /\/humanizer/i.test(new URL(t.url).pathname)) ?? null;
}
// Runs inside the Phrasly page (not the extension's isolated view of it): gives the input box's React change
// handler the text, as typing would. Used when a background tab missed the typed edit. Self-contained, as it's
// sent to the page on its own; the placeholders are the ones phrasly.js looks for.
function reactSetInput(text) {
  const boxes = [...document.querySelectorAll('textarea')].filter(t => !t.readOnly && t.getClientRects().length > 0);
  const box = boxes.find(t => /paste text from any app|click here to type|tap to type|paste it here/i.test(t.placeholder || ''))
    ?? boxes.find(t => t.closest('#humanizer-container, [data-phone-shell]')) ?? boxes[0];
  if (!box) return 'no input box';
  const key = Object.keys(box).find(k => k.startsWith('__reactProps$'));
  const onChange = key && box[key]?.onChange;
  if (typeof onChange !== 'function') return 'no change handler';
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, text);
  onChange({ target: box, currentTarget: box, type: 'change', nativeEvent: new Event('input'), preventDefault() {}, stopPropagation() {}, persist() {} });
  return 'done';
}
// Also runs inside the page: presses the Copy button phrasly.js marked and takes the text it would put on the clipboard.
async function catchCopy() {
  const button = document.querySelector('[data-teleprompter-copy]');
  if (!button) return { error: 'no Copy button' };
  let text = '';
  const undo = [];
  const replace = (obj, name, value) => {
    const own = Object.getOwnPropertyDescriptor(obj, name);
    Object.defineProperty(obj, name, { value, configurable: true, writable: true });
    undo.push(() => (own ? Object.defineProperty(obj, name, own) : delete obj[name]));
  };
  if (navigator.clipboard) {
    replace(navigator.clipboard, 'writeText', async t => { text = String(t); });
    replace(navigator.clipboard, 'write', async items => {
      for (const item of items) {
        if (item.types.includes('text/plain')) text = await (await item.getType('text/plain')).text();
      }
    });
  }
  const exec = document.execCommand;
  replace(document, 'execCommand', (name, ...rest) => {
    if (!/^copy$/i.test(name)) return exec.call(document, name, ...rest);
    const box = document.activeElement;
    text = (typeof box?.value === 'string' ? box.value.slice(box.selectionStart, box.selectionEnd) : '') || String(getSelection());
    return true;
  });
  try {
    button.click();
    for (let i = 0; i < 20 && !text; i++) {
      // Not a timer: those slow down in a background tab.
      await new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0); });
    }
    if (!text) await new Promise(r => setTimeout(r, 1000));
  } finally {
    undo.forEach(f => f());
  }
  return { text };
}
async function runInPage(tabId, func, args) {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args });
    return res?.result ?? 'no result';
  } catch (e) {
    return `could not run in the page: ${e.message || e}`;
  }
}

async function humanize(id, text) {
  const tab = await humanizerTab();
  if (!tab) {
    // The tab was closed while ChatGPT was answering: show ChatGPT's answer after all.
    post('/log', { line: `question #${id}: the Phrasly humanizer tab is gone, so the bar shows ChatGPT's answer` });
    post('/answer', { id, text, done: true });
    return;
  }
  const message = { type: 'humanize', id, text };
  const handed = () => chrome.tabs.sendMessage(tab.id, message).then(() => true, () => false);
  if (await handed()) return;
  if (!tab.discarded) {
    // The tab was opened before the extension was loaded: start the script there and try once more.
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['phrasly.js'] }).catch(() => {});
    if (await handed()) return;
  }
  // Chrome unloaded the tab to save memory, or its page stopped answering: load it again and hand the answer over
  // once the script there is up.
  post('/log', { line: `question #${id}: the Phrasly tab ${tab.discarded ? 'was unloaded by Chrome' : 'did not respond'}; reloading it` });
  await chrome.tabs.reload(tab.id).catch(() => {});
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 1000));
    if (await handed()) return;
  }
  post('/answer', { id, stage: 'humanize', error: 'the Phrasly tab did not respond; refresh it', text });
}

// After an install or an update, start in the ChatGPT and Phrasly tabs that are already open, so they need no refresh.
chrome.runtime.onInstalled.addListener(async () => {
  for (const [urls, file] of [[CHATGPT, 'content.js'], [PHRASLY, 'phrasly.js']]) {
    const tabs = await chrome.tabs.query({ url: urls }).catch(() => []);
    for (const tab of tabs) {
      chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [file] }).catch(() => {});
    }
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  switch (msg.type) {
    case 'sleep': // the worker's timers run at full speed even when the tab is in the background
      setTimeout(reply, msg.ms);
      return true;
    case 'log':
      post('/log', { line: msg.line });
      return false;
    case 'answer':
      post('/answer', msg.answer);
      return false;
    case 'humanize':
      humanize(msg.id, msg.text);
      return false;
    case 'ping': // keeps in touch with the app, which may have a newer copy of this extension to load
      callApp('/ping').then(() => reply(), () => reply());
      return true;
    case 'begin': // a question typed in ChatGPT: the app gives it a number
      callApp('/begin', { method: 'POST' }).then(reply, () => reply(null));
      return true;
    case 'humanizer':
      humanizerTab().then(tab => reply({ open: !!tab }));
      return true;
    case 'phrasly-copy':
      runInPage(_sender.tab.id, catchCopy, []).then(r => reply(typeof r === 'string' ? { error: r } : r));
      return true;
    case 'phrasly-set':
      runInPage(_sender.tab.id, reactSetInput, [msg.text]).then(reply);
      return true;
  }
  return false;
});
