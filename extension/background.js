// Relays between the ChatGPT tabs and the Teleprompter app on this computer.
// Requests go from here, not the page, so the site's CORS and local-network rules don't apply.
let config;
let queue = Promise.resolve(); // answers and log lines, sent to the app in order
const waiting = new Set(); // ports of ChatGPT tabs waiting for a screenshot
let spare = null; // a screenshot waiting for a tab: its tab closed as it arrived, or the selected tab is busy
let heldNoted = 0; // last screenshot logged as waiting, so it's noted once
const busy = new Set(); // tabs working on a screenshot; a tab is free again once it asks for the next one
const SPARE_MAX_AGE = 5 * 60 * 1000;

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

// A tab working on a screenshot doesn't poll /wait, so while it does, the worker tells the app now and then that
// ChatGPT is still there; otherwise a screenshot taken during a long answer would be refused as "not connected".
let lastBeat = 0;
function heartbeat() {
  if (Date.now() - lastBeat < 10000) return;
  lastBeat = Date.now();
  callApp('/ping').catch(() => {});
}

function post(path, body) {
  queue = queue.then(() => callApp(path, { method: 'POST', body: JSON.stringify(body) })).catch(() => {});
}

const CHATGPT = ['https://chatgpt.com/*', 'https://chat.openai.com/*'];

// With several ChatGPT tabs open, the screenshot goes to the selected tab of the last focused window. A screenshot is never
// asked in a background tab while a selected ChatGPT tab is busy with the previous one: it waits for that tab.
async function pickPort() {
  const focused = await chrome.windows.getLastFocused().catch(() => null);
  let best = null;
  let bestScore = -1;
  for (const port of waiting) {
    const tab = await chrome.tabs.get(port.sender.tab.id).catch(() => null);
    // Selected tabs first; otherwise (the Phrasly tab is in front, say) the one the user looked at last.
    const score = tab ? (tab.active ? 2 : 0) + (tab.windowId === focused?.id ? 1 : 0) + (tab.lastAccessed ?? 0) / 1e14 : 0;
    if (score > bestScore) {
      best = port;
      bestScore = score;
    }
  }
  if (best && bestScore < 2) {
    const selected = await chrome.tabs.query({ active: true, url: CHATGPT }).catch(() => []);
    if (selected.some(tab => busy.has(tab.id))) return null;
  }
  return best;
}

async function dispatch(shot, at = Date.now()) {
  for (;;) {
    const port = await pickPort();
    if (!port) {
      if (waiting.size && heldNoted !== shot.id) {
        heldNoted = shot.id;
        post('/log', { line: `question #${shot.id} waits for the selected ChatGPT tab, which is still busy` });
      }
      spare = { shot, at };
      return;
    }
    if (!waiting.has(port)) continue; // another screenshot took this tab while this one was choosing
    waiting.delete(port);
    try {
      port.postMessage({ shot });
      busy.add(port.sender.tab.id);
      return;
    } catch {} // that tab just closed; try another
  }
}

// Each wait lasts one long poll. Closing or reloading the tab cancels it, so the app keeps the screenshot for a live tab.
async function serve(port, signal) {
  let reply = {};
  try {
    const shot = await callApp('/wait', { signal });
    if (shot) await dispatch(shot);
  } catch (e) {
    reply = { error: String(e) };
  }
  if (waiting.delete(port)) {
    try {
      port.postMessage(reply); // no screenshot for this tab: it asks again
    } catch {}
  }
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'wait' || !port.sender?.tab) return;
  const stop = new AbortController();
  busy.delete(port.sender.tab.id);
  // The page this tab showed before may be kept in memory, frozen, with its port open: a screenshot would be lost there.
  for (const old of waiting) if (old.sender.tab.id === port.sender.tab.id) old.leave();
  port.leave = () => {
    waiting.delete(port);
    stop.abort();
    port.disconnect();
  };
  waiting.add(port);
  port.onDisconnect.addListener(port.leave);
  if (spare) {
    const { shot, at } = spare;
    spare = null;
    if (Date.now() - at < SPARE_MAX_AGE) {
      dispatch(shot, at);
    } else {
      post('/answer', { id: shot.id, error: 'the ChatGPT tab stayed busy' });
    }
  }
  serve(port, stop.signal);
});

chrome.tabs.onRemoved.addListener(tabId => busy.delete(tabId));

// After a restart the browser brings a ChatGPT tab back without loading it until it is clicked, and it unloads tabs when
// memory is short. While no ChatGPT tab is connected, load one, and tell the app what is missing: the extension or a tab.
let woken = {};
async function watchTabs() {
  if (waiting.size || busy.size) return;
  const tabs = await chrome.tabs.query({ url: CHATGPT }).catch(() => []);
  const asleep = tabs.filter(t => t.discarded).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  if (asleep.length && asleep.length === tabs.length && !(woken.id === asleep[0].id && Date.now() - woken.at < 60000)) {
    woken = { id: asleep[0].id, at: Date.now() };
    chrome.tabs.reload(asleep[0].id).catch(() => {});
  }
  callApp('/state', { method: 'POST', body: JSON.stringify({ tabs: tabs.length, asleep: asleep.length }) }).catch(() => {});
}
setTimeout(watchTabs, 1500);
setInterval(watchTabs, 5000);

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
// Also runs inside the page: pastes a screenshot into the focused chat box. Used in Firefox, where a paste event from
// the extension reaches the page with an empty clipboard.
function pasteInFocused(png, name) {
  let box = document.activeElement;
  while (box?.shadowRoot?.activeElement) box = box.shadowRoot.activeElement;
  if (!box || box === document.body) return 'the chat box has no focus';
  const dt = new DataTransfer();
  dt.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], name, { type: 'image/png' }));
  const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: dt });
  box.dispatchEvent(paste);
  return 'done';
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
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['growth.js', 'phrasly.js'] }).catch(() => {});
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
      chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['growth.js', file] }).catch(() => {});
    }
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  switch (msg.type) {
    case 'sleep': // the worker's timers run at full speed even when the tab is in the background
      setTimeout(reply, msg.ms);
      heartbeat();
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
    case 'begin': // a question typed in ChatGPT: the app gives it a number
      callApp(`/begin?humanizer=${msg.humanizer ? 1 : 0}`, { method: 'POST' }).then(reply, () => reply(null));
      return true;
    case 'humanizer':
      humanizerTab().then(tab => reply({ open: !!tab }));
      return true;
    case 'paste-image':
      runInPage(_sender.tab.id, pasteInFocused, [msg.png, msg.name]).then(reply);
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
