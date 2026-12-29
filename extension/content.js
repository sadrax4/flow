// Runs on chatgpt.com: sends each screenshot from Teleprompter to ChatGPT, on its own or with the app's note under it.
// The answer to it, or to a question the user types, goes to Phrasly if a humanizer tab is open there, and then to the
// bar. With a "direct" app the answer skips Phrasly's tab.
// Selectors cover ChatGPT's current composer (data-mobile-composer-*) and the older one (#prompt-textarea).
// Every step goes to Teleprompter's log (%APPDATA%\Teleprompter\chatgpt-log.txt), without any chat text.
// Wrapped in a function so a second copy in the same tab doesn't clash with the first one's names.
(() => {
  // After an extension update this file is injected again into open tabs; the newest copy takes over.
  const instance = Symbol('teleprompter');
  window.teleprompterInstance = instance;
  const current = () => window.teleprompterInstance === instance && !!chrome.runtime?.id;

  const PENDING = 'teleprompter-pending-answer';
  // Phrasly refuses text under 30 words or 50 characters ("Text must be at least 30 words."), so such answers
  // go straight to the bar.
  const PHRASLY_MIN_WORDS = 30;
  const PHRASLY_MIN_CHARS = 50;
  const STOPPED = 'stopped: a newer question came';
  // The pending note belongs to one question; an older one's clean-up must not remove a newer one's note.
  function clearPending(id) {
    try {
      if (JSON.parse(sessionStorage.getItem(PENDING))?.id === id) sessionStorage.removeItem(PENDING);
    } catch {
      sessionStorage.removeItem(PENDING);
    }
  }
  const SEND = 'button[data-composer-submit], [data-testid="send-button"], #composer-submit-button, ' +
    'button[type="submit"], button[aria-label*="Send" i]';

  // Waits through the extension's worker: in a background tab the page's own timers can slow to once a minute.
  async function sleep(ms) {
    try {
      await chrome.runtime.sendMessage({ type: 'sleep', ms });
    } catch {
      await new Promise(r => setTimeout(r, ms));
    }
  }

  function send(msg) {
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch {} // extension reloaded
  }
  const log = line => send({ type: 'log', line });
  const report = answer => send({ type: 'answer', answer });

  // Also looks inside open shadow roots, in case parts of the page move into web components.
  function findAll(sel) {
    const out = [...document.querySelectorAll(sel)];
    if (out.length) return out;
    const walk = root => {
      for (const el of root.querySelectorAll('*')) {
        if (!el.shadowRoot) continue;
        out.push(...el.shadowRoot.querySelectorAll(sel));
        walk(el.shadowRoot);
      }
    };
    walk(document);
    return out;
  }
  const visible = el => el.getClientRects().length > 0;

  // An element as tag and attributes only, for the log.
  function describe(el) {
    if (!el) return 'none';
    const attrs = [...el.attributes].filter(a => a.name !== 'class' && a.name !== 'style')
      .map(a => ` ${a.name}="${a.value.slice(0, 40)}"`).join('');
    return `<${el.tagName.toLowerCase()}${attrs}>${visible(el) ? '' : ' (hidden)'}`;
  }

  // The page with chat and project ids masked, and whether the tab is on screen.
  function where() {
    const path = location.pathname.split('/').map(s => (/\d/.test(s) && s.length > 12 ? '<id>' : s)).join('/');
    return `${path} (tab ${document.visibilityState}${document.hasFocus() ? ', focused' : ''})`;
  }

  // Known composer markers first; otherwise the visible text box lowest on the page.
  function editor() {
    const known = findAll('[data-mobile-composer-prompt], #prompt-textarea, textarea[name="prompt"], ' +
      '[contenteditable="true"][data-composer-markdown]').find(visible);
    if (known) return known;
    return findAll('textarea, [contenteditable="true"], [role="textbox"]')
      .filter(el => visible(el) && el.getBoundingClientRect().width > 200)
      .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0] || null;
  }

  // The box's form, or else its nearest ancestor that also holds a send button.
  function composer() {
    const ed = editor();
    if (!ed) return null;
    if (ed.form) return ed.form;
    for (let el = ed.parentElement, i = 0; el && i < 10; el = el.parentElement, i++) {
      if (el.tagName === 'FORM' || el.querySelector(SEND)) return el;
    }
    return ed.parentElement;
  }

  // Chat messages and their role: data-message-role (web composer), data-message-author-role (older page),
  // data-conversation-role (the logged-in app).
  const MESSAGE = '[data-message-role], [data-message-author-role], [data-conversation-role]';
  const roleOf = el => (el.getAttribute('data-message-role') ?? el.getAttribute('data-message-author-role')
    ?? el.getAttribute('data-conversation-role') ?? '').toLowerCase();
  const assistantMessages = () => findAll(MESSAGE).filter(el => roleOf(el) !== 'user');
  const userMessages = () => findAll(MESSAGE).filter(el => roleOf(el) === 'user');
  const generating = () => findAll(
    '[data-message-role="assistant"][data-message-streaming]:not([data-message-complete]), ' +
    'button[data-composer-submit][data-stop-generating], [data-testid="stop-button"], button[aria-label^="Stop" i]').length > 0;

  function anySendButton() {
    const isStop = b => b.hasAttribute('data-stop-generating') || b.matches('[data-testid="stop-button"]')
      || /^stop/i.test(b.getAttribute('aria-label') || '');
    return [...(composer() || document).querySelectorAll(SEND)].find(b => !isStop(b))
      || findAll('[data-testid="send-button"], #composer-submit-button').find(b => !isStop(b)) || null;
  }

  // Not the voice button, which takes the send button's place while there is nothing to send.
  function sendButton() {
    const b = anySendButton();
    const ready = b && !b.disabled && !b.hidden && !b.hasAttribute('data-visually-disabled')
      && b.getAttribute('aria-disabled') !== 'true' && !/voice|dictat|speech/i.test(b.getAttribute('aria-label') || '');
    return ready ? b : null;
  }

  // Page structure only (element and attribute names, no chat text), logged by the app when a step fails.
  function describePage() {
    const names = {};
    let shadowRoots = 0;
    for (const el of document.querySelectorAll('*')) {
      if (el.shadowRoot) shadowRoots++;
      for (const a of el.attributes) if (a.name.startsWith('data-')) names[a.name] = (names[a.name] || 0) + 1;
    }
    const notices = findAll('[role="alert"], [role="dialog"], [data-sonner-toast]').filter(visible).slice(0, 4)
      .map(el => el.innerText.trim().replace(/\s+/g, ' ').slice(0, 160)).filter(Boolean);
    return [
      `extension ${chrome.runtime.getManifest().version}, page ${where()}, shadow roots ${shadowRoots}`,
      'text boxes: ' + findAll('textarea, [contenteditable="true"], [role="textbox"]').map(describe).join(' | '),
      'composer: ' + describe(composer()),
      'composer area: ' + describeComposer(),
      'composer buttons: ' + [...(composer()?.querySelectorAll('button') ?? [])].slice(0, 15).map(describe).join(' | '),
      'notices on screen: ' + (notices.join(' | ') || 'none'),
      'newest messages: ' + (findAll(MESSAGE).slice(-4).map(m => `${describe(m)} containing ` +
        [...m.querySelectorAll('*')].filter(el => [...el.attributes].some(a => a.name.startsWith('data-'))).slice(0, 8).map(describe).join(' ')
      ).join(' || ') || 'none'),
      'data attributes: ' + Object.entries(names).sort((a, b) => b[1] - a[1]).slice(0, 120).map(([n, c]) => `${n}:${c}`).join(' '),
    ].join('\n');
  }

  // The whole composer area: the box's highest ancestor that is still a small part of the window,
  // so it takes in the row of attachment previews but not the conversation.
  function composerArea() {
    const ed = editor();
    if (!ed) return null;
    let area = ed;
    for (let el = ed.parentElement; el && el !== document.body; el = el.parentElement) {
      if (el.getBoundingClientRect().height > innerHeight * 0.45) break;
      area = el;
    }
    return area;
  }

  // Hidden attachment fields (logged-in web composer: fileAttachments, pendingFileUploads; logged out:
  // imageAttachments, pendingImageUploads) and upload flags such as data-octane-auth-file-upload-pending.
  const attachmentFields = area => [...area.querySelectorAll('input[type="hidden"]')].filter(i => /attachment|upload/i.test(i.name));
  const filled = v => !!v && v !== '[]' && v !== '{}';
  const pendingFlags = area => [area, ...area.querySelectorAll('*')]
    .flatMap(el => [...el.attributes].filter(a => /upload-pending/.test(a.name)).map(a => a.name));

  // Changes as soon as an image is pasted: attachment fields or flags, the composer's layout (the app switches
  // to a stacked layout with a row of previews), or the number of elements and pictures in the composer.
  function attachmentState(forLog = false) {
    const area = composerArea();
    if (!area) return 'no composer';
    const layout = [];
    for (let el = editor(); el && el !== area.parentElement; el = el.parentElement) {
      for (const a of el.attributes) if (/layout|rows|attach|upload/i.test(a.name)) layout.push(`${a.name}=${a.value}`);
    }
    return [
      ...attachmentFields(area).map(i => `${i.name}=${forLog ? i.value.length : i.value}`),
      ...pendingFlags(area),
      ...layout,
      `elements=${area.querySelectorAll('*').length}`,
      `pictures=${area.querySelectorAll('img, canvas, video, [style*="background-image"]').length}`,
    ].join(' ');
  }

  // Still uploading: ChatGPT ignores a send until every pending upload is done.
  function uploading(area) {
    return pendingFlags(area).length > 0 || attachmentFields(area).some(i => /^pending/i.test(i.name) && filled(i.value));
  }
  const attachedAndUploaded = area =>
    !uploading(area) && attachmentFields(area).some(i => /attachments$/i.test(i.name) && filled(i.value));

  // Waits until a value stops changing for `quietMs` (an upload's progress shows as changes in the composer).
  async function settle(read, quietMs, maxMs) {
    const end = Date.now() + maxMs;
    let last = read(), since = Date.now();
    while (Date.now() < end && Date.now() - since < quietMs) {
      await sleep(150);
      const now = read();
      if (now !== last) {
        last = now;
        since = Date.now();
      }
    }
  }

  // The composer's elements with their attributes (no text), for the log when the paste isn't seen.
  const describeComposer = () => [...(composerArea()?.querySelectorAll('*') ?? [])]
    .filter(el => el.attributes.length).slice(0, 40).map(describe).join(' | ');

  // Long chats keep only part of the history on the page, so the answer is found as an assistant message that
  // wasn't there before the question was sent (by its id, which a redrawn old message keeps), not by counting.
  // Only messages below the newest question count, in case old answers get redrawn.
  const messageKey = el => el.id || el.getAttribute('data-turn-key') || el.getAttribute('data-dil-message-id')
    || el.getAttribute('data-message-id') || el.closest('[data-turn-key]')?.getAttribute('data-turn-key') || el;
  const keysOf = list => new Set(list.map(messageKey));
  const fresh = (list, known) => list.filter(m => !known.has(messageKey(m)));
  // Once the question just sent is on the page, any answer below it is ours; until then (or after a page change)
  // an answer counts only if it is new and below the newest question.
  function freshAnswers(known, questionsBefore) {
    const ours = questionsBefore ? fresh(userMessages(), questionsBefore).at(-1) : undefined;
    const question = ours ?? userMessages().at(-1);
    return assistantMessages().filter(m => (!question || question.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING)
      && (ours || !known.has(messageKey(m))));
  }

  // The answer to the question just sent: a new message below it. If none shows up for 15s (a page that reuses
  // message ids), the last answer on the page once its text differs from the last answer before sending.
  function ourAnswer(ctx) {
    const answers = freshAnswers(ctx.known, ctx.questionsBefore);
    if (answers.length) return answers.at(-1);
    if (!ctx.sentAt || Date.now() - ctx.sentAt < 15000) return null;
    const last = assistantMessages().at(-1);
    const text = last ? answerText(last) : '';
    return text && text !== ctx.lastBefore ? last : null;
  }

  // `alive` lets a caller be called off (following an answer stops when a newer question comes).
  async function waitFor(check, ms, failure, alive) {
    const end = Date.now() + ms;
    for (;;) {
      if (!current()) throw new Error('replaced by a newer copy of the extension');
      if (alive && !alive()) throw new Error(STOPPED);
      const v = check();
      if (v) return v;
      if (Date.now() > end) throw new Error(failure);
      await sleep(150);
    }
  }

  async function pasteImage(png, name, step) {
    const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], name, { type: 'image/png' }));
    const paste = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    editor().focus();
    if (paste.clipboardData?.files.length) {
      editor().dispatchEvent(paste);
      return;
    }
    // Firefox hands the page an empty clipboard here, so there the paste is made inside the page itself.
    const how = await chrome.runtime.sendMessage({ type: 'paste-image', png, name }).catch(e => String(e));
    if (how !== 'done') step(`pasting inside the page: ${how}`);
  }

  // An emptied rich-text box still holds a line break, so whitespace doesn't count.
  const boxLength = el => (!el ? '?' : (el instanceof HTMLTextAreaElement ? el.value : el.innerText).trim().length);

  function clearBox() {
    const el = editor();
    el.focus();
    if (el instanceof HTMLTextAreaElement) {
      el.select();
      if (!document.execCommand('delete')) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return;
    }
    window.getSelection().selectAllChildren(el);
    document.execCommand('delete');
  }

  function typeAtEnd(text) {
    const el = editor();
    el.focus();
    if (el instanceof HTMLTextAreaElement) {
      el.setSelectionRange(el.value.length, el.value.length);
      if (!document.execCommand('insertText', false, text)) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, el.value + text);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return;
    }
    const sel = window.getSelection();
    sel.selectAllChildren(el);
    sel.collapseToEnd();
    document.execCommand('insertText', false, text);
  }

  // An answer's text block. The role marker is either the whole message (web composer) or only its
  // "ChatGPT said:" heading (the logged-in app); then the answer is the last response block after the heading,
  // before the next message. Button labels and anything outside those blocks stay out.
  const BODY = '[data-response-body], [data-assistant-markdown], .markdown';
  function answerBody(msg) {
    const inside = msg.querySelectorAll(BODY);
    if (inside.length) return inside[inside.length - 1];
    const turn = msg.closest('[data-turn-key], [data-virtualized-turn]');
    return (turn && bodyAfter(msg, [...turn.querySelectorAll(`${MESSAGE}, ${BODY}`)])) || bodyAfter(msg, findAll(`${MESSAGE}, ${BODY}`));
  }
  function bodyAfter(msg, list) {
    let after = false, body = null;
    for (const el of list) {
      if (el === msg) {
        after = true;
      } else if (after) {
        if (el.matches(MESSAGE) && !msg.contains(el)) break;
        if (el.matches(BODY) && !body?.contains(el)) body = el;
      }
    }
    return body;
  }
  function answerText(msg) {
    const body = answerBody(msg);
    if (body) return body.innerText.trim();
    return /^H[1-6]$/.test(msg.tagName) ? '' : msg.innerText.trim();
  }

  function stepper(id) {
    const start = Date.now();
    return text => log(`question #${id} +${((Date.now() - start) / 1000).toFixed(1)}s: ${text}`);
  }

  // Asks ChatGPT about a screenshot: the picture, and shot.note under it if there is one.
  async function handle(shot, step) {
    step(`reached the ChatGPT tab ${where()}`);
    const box = await waitFor(editor, 15000, 'chat box not found');
    step(`chat box ${describe(box)} in ${describe(composer())}`);
    // Something the user was typing isn't sent along: it goes back into the box afterwards.
    const draft = box instanceof HTMLTextAreaElement ? box.value : box.innerText;
    if (draft.trim()) {
      clearBox();
      step(`set aside ${draft.trim().length} characters typed in the chat box (now ${boxLength(editor())})`);
    }
    try {
      // Paste like a user would, once: ChatGPT takes pasted images, and attaching another way as well added it twice.
      const before = attachmentState();
      step(`composer before pasting: ${attachmentState(true)}`);
      await pasteImage(shot.png, `screenshot-${shot.id}.png`, step);
      try {
        await waitFor(() => attachmentState() !== before, 10000, '');
      } catch {
        step(`no sign of the pasted image after 10s. Composer: ${describeComposer()}`);
        throw new Error('ChatGPT did not take the screenshot');
      }
      step(`image pasted (${attachmentState(true)})`);
      const area = composerArea();
      if (area && attachmentFields(area).length) {
        await waitFor(() => composerArea() && attachedAndUploaded(composerArea()), 2 * 60 * 1000, 'image upload did not finish');
      } else {
        await settle(attachmentState, 700, 30000);
      }
      step(`upload finished (${attachmentState(true)})`);
      if (shot.note) {
        typeAtEnd(shot.note);
        step(`note typed under it, the box now holds ${boxLength(editor())} characters`);
      }
      if (generating()) {
        step('ChatGPT is still answering the previous question; waiting for it to finish');
        await waitFor(() => !generating(), 5 * 60 * 1000, 'ChatGPT kept answering the previous question');
      }
      const answers = assistantMessages();
      const ctx = {
        at: Date.now(),
        chat: chatId(),
        direct: !!shot.direct,
        note: shot.note,
        known: keysOf(answers),
        lastBefore: answers.length ? answerText(answers.at(-1)) : '',
        questionsBefore: keysOf(userMessages()),
      };
      // Sending may load a new page; the copy of this script there picks the answer up from this note.
      notePending(shot.id, ctx);
      await submit(step, ctx.questionsBefore);
      return ctx;
    } catch (e) {
      if (shot.note && editor()?.textContent.trim() === shot.note) clearBox(); // not sent: don't leave it behind
      throw e;
    } finally {
      if (draft.trim() && editor() && !boxLength(editor())) typeAtEnd(draft.trim());
    }
  }

  const pictures = () => composerArea()?.querySelectorAll('img, canvas, video, [style*="background-image"]').length ?? 0;

  // Click send; if ChatGPT doesn't take it, press Enter, then submit the form, checking after each try. It is taken
  // once ChatGPT shows the new question, starts answering, or the picture is gone from the chat box.
  async function submit(step, questionsBefore) {
    const button = await waitFor(sendButton, 60000, '').catch(() => null);
    const shown = pictures();
    const accepted = () => fresh(userMessages(), questionsBefore).length > 0 || generating() || (shown > 0 && editor() && pictures() < shown);
    const tries = [
      [`clicking send ${describe(button ?? anySendButton())}`, () => (button ?? anySendButton())?.click(), 3000],
      ['clicking send again', () => sendButton()?.click(), 5000], // the upload may not have been done yet
      ['pressing Enter', () => editor()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }))],
      ['submitting the form', () => {
        const form = editor()?.form;
        form?.requestSubmit(form.querySelector(SEND) ?? undefined);
      }],
    ];
    for (const [what, act, wait = 8000] of tries) {
      step(what);
      act();
      try {
        await waitFor(accepted, wait, '');
        step('sent');
        return;
      } catch {}
      if (!composer()) return; // the page is moving to the new chat; the copy there follows the answer
    }
    throw new Error('could not send the screenshot');
  }

  // Whether a Phrasly humanizer tab is open; if so, ChatGPT's text isn't shown, only Phrasly's version of it.
  async function humanizerOpen() {
    try {
      return (await chrome.runtime.sendMessage({ type: 'humanizer' }))?.open === true;
    } catch {
      return false;
    }
  }

  // ChatGPT asking whether it may run a tool, with its buttons in the chat or in a dialog.
  const permissionAsked = () => findAll('button').some(b => /^(always allow|allow|allow once|confirm|approve)$/i.test(b.innerText.trim())
    && visible(b) && !b.closest('nav, aside'));

  // Reads ChatGPT's answer when it runs its Phrasly tool: only what it writes after the tool's line ("Calling
  // phrasly-main", "Used Phrasly") has come up, not what it says before that.
  function toolReader(ctx, step) {
    let before = null; // what was written by the time the tool ran; null until then
    let beforeBody = null;
    const toolLine = () => {
      // From where ChatGPT's reply begins, so the question itself, which names the tool too, isn't taken for it.
      const reply = freshAnswers(ctx.known, ctx.questionsBefore)[0];
      if (!reply) return null;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      walker.currentNode = reply;
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!/phrasly/i.test(n.data) || n.data.includes(ctx.note)) continue;
        const el = n.parentElement;
        if (el && visible(el) && !el.closest(`nav, aside, form, script, style, [contenteditable="true"], ${BODY}`)) return el;
      }
      return null;
    };
    // ChatGPT puts its answer where answerBody finds it only once it is complete; until then it is whatever text grows
    // below the "ChatGPT said:" heading.
    let live = null;
    let liveSince = 0;
    let shape = false;
    const liveText = answer => {
      const area = composerArea();
      if (!live) {
        liveSince = Date.now();
        live = teleprompterGrowth({
          skip: 'button, [role="button"], [role="status"], [role="alert"], nav, aside, header, form',
          counts: n => !area?.contains(n) && !!(answer.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING)
            && !/^H[1-6]$/.test(answer.contains(n) ? answer.tagName : ''),
        });
      }
      const text = live.next();
      const at = Date.now() - liveSince;
      if (progress.at(-1)?.[1] !== live.seen.last) progress.push([(at / 1000).toFixed(1), live.seen.last]);
      if (!shape && at > 700) {
        shape = true;
        step(`while ChatGPT writes, below its heading (tab ${document.visibilityState}): ${below(answer, area)}`);
      }
      return text;
    };
    const progress = []; // the size of the growing text over time, for the log
    // Elements after the heading as tags, attribute names and word counts only: no text.
    const below = (answer, area) => [...document.querySelectorAll('main *, [role="main"] *, body > div *')]
      .filter(el => answer.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING && !area?.contains(el) && visible(el) && !el.closest('nav, aside, button, svg'))
      .slice(0, 30).map(el => `<${[el.tagName.toLowerCase(), ...[...el.attributes].map(a => a.name).filter(n => n !== 'class' && n !== 'style')].join(' ')}>${(el.innerText?.match(/\S+/g) ?? []).length}`).join(' ') || 'nothing';
    const read = answer => {
      const complete = answerText(answer);
      const text = complete || liveText(answer);
      if (complete && live && progress) {
        step(`words on the page before the complete answer: ${progress.slice(0, 30).map(([t, n]) => `${t}s ${n}`).join(', ') || 'none'}`);
        live = null;
        progress.length = 0;
      }
      const body = answerBody(answer);
      if (ctx.note && before === null) {
        const line = toolLine();
        if (line) {
          before = text;
          beforeBody = body;
          step(`ChatGPT runs its Phrasly tool (${describe(line)}), after writing ${text.length} characters that are left out`);
        }
      }
      let out = text;
      if (before) {
        if (text.startsWith(before)) out = text.slice(before.length).trim();
        else if (body === beforeBody && before.startsWith(text)) out = '';
      }
      // "Here is the humanized version:" on a line of its own is not part of the answer.
      return ctx.note ? out.replace(/^[^\n]{1,90}:[ \t]*\n+/, '') : out;
    };
    // Before the tool has run, a short text may only announce it; a long one is the answer itself.
    read.holding = text => !!ctx.note && before === null && (text.match(/\S+/g) ?? []).length < 40;
    return read;
  }

  async function streamAnswer(id, step, ctx = { known: new Set() }) {
    let text = '', sent = '', changedAt = Date.now(), sentAt = 0, sawBusy = false, described = false;
    const startedAt = Date.now();
    const humanizer = !ctx.direct && await humanizerOpen();
    const read = ctx.direct ? toolReader(ctx, step) : answer => answerText(answer);
    let asked = false;
    if (humanizer) step('a Phrasly humanizer tab is open: the bar waits for its version');
    const deadline = Date.now() + 5 * 60 * 1000;
    try {
      for (;;) {
        await sleep(200);
        if (ctx.alive && !ctx.alive()) throw new Error(STOPPED);
        const answer = ourAnswer(ctx);
        const now = answer ? read(answer) : '';
        const confirm = ctx.direct && permissionAsked();
        if (confirm && !asked) {
          step('ChatGPT asks for permission to run its tool; waiting for the user');
          report({ id, stage: 'confirm' });
        }
        asked = confirm;
        if (!now && !described && Date.now() - startedAt > 20000) {
          described = true;
          step(`the answer has no readable text after 20s; the page now:\n${describePage()}`);
        }
        if (now !== text) {
          text = now;
          changedAt = Date.now();
        }
        if (text && text !== sent && Date.now() - sentAt > 250) {
          if (!humanizer && !(ctx.direct && read.holding(text))) {
            report({ id, text, done: false });
          } else if (!sent) {
            report({ id, stage: 'answering' }); // the bar only says ChatGPT is answering
          }
          sent = text;
          sentAt = Date.now();
        }
        const busy = generating() || confirm;
        sawBusy ||= busy;
        // Without a recognisable stop button a pause in the answer could look like the end, so wait longer then.
        const finished = !busy && text && Date.now() - changedAt > (sawBusy && !(ctx.direct && read.holding(text)) ? 1200 : 4000);
        if (finished || Date.now() > deadline) break;
      }
      const complete = Date.now() <= deadline;
      step(complete ? `answer finished, ${text.length} characters` : 'stopped following the answer after 5 minutes');
      const words = (text.match(/\S+/g) ?? []).length;
      if (humanizer && complete && text && (words < PHRASLY_MIN_WORDS || text.length < PHRASLY_MIN_CHARS)) {
        step(`too short for Phrasly (${words} words; it needs ${PHRASLY_MIN_WORDS}), so the bar shows this answer`);
        report({ id, text, done: true });
      } else if (humanizer && complete && text) {
        // The app keeps this text and shows it if Phrasly's version doesn't come in time.
        report({ id, stage: 'humanize-pending', text });
        send({ type: 'humanize', id, text });
      } else {
        report({ id, text, done: true });
      }
    } finally {
      clearPending(id);
    }
  }

  function fail(id, e) {
    if (!current()) return;
    clearPending(id);
    let debug = '';
    try {
      debug = describePage();
    } catch (err) {
      debug = `could not describe the page: ${err}`;
    }
    report({ id, error: e.message || String(e), debug });
  }

  // After a page change mid-answer: give the answer a moment to start streaming, then follow it.
  // A newer question calls it off. A note is followed only once and only within 2 minutes of sending, so a page
  // that keeps reloading can't hold the tab up.
  let following = 0; // goes up with each new question; whoever holds an older number stops
  let followed = 0; // the number whose answer is being followed right now, or 0
  async function resumePending() {
    let pending;
    try {
      pending = JSON.parse(sessionStorage.getItem(PENDING));
    } catch {}
    if (!pending) return;
    if (Date.now() - pending.at > 2 * 60 * 1000 || pending.tries >= 1) {
      sessionStorage.removeItem(PENDING);
      return;
    }
    sessionStorage.setItem(PENDING, JSON.stringify({ ...pending, tries: (pending.tries ?? 0) + 1 }));
    const token = followed = ++following;
    const alive = () => token === following;
    const step = stepper(pending.id);
    step(`page changed after sending; following the answer on ${where()}`);
    const ctx = { known: new Set(pending.known ?? []), questionsBefore: pending.questions ? new Set(pending.questions) : undefined, alive, direct: pending.direct, note: pending.note };
    try {
      await waitFor(() => generating(), 15000, '', alive).catch(e => {
        if (e.message === STOPPED) throw e;
      });
      await waitFor(() => ourAnswer(ctx), 2 * 60 * 1000, 'no answer', alive);
      await streamAnswer(pending.id, step, ctx);
    } catch (e) {
      if (e.message === STOPPED) {
        step('stopped following it: a newer question came');
        clearPending(pending.id);
      } else {
        fail(pending.id, e);
      }
    } finally {
      if (followed === token) followed = 0;
    }
  }

  // --- Questions the user types into ChatGPT.
  // A click or Enter by the user notes what is on the page and then watches it for a
  // while: a new question, or a new answer being written ("Try again"), makes it one to follow. Opening an old chat
  // also brings new messages onto the page, but nothing is being answered there, so it is left alone.
  const TYPED = 'teleprompter-typed'; // when the user last pressed something, in case sending loads a new page
  const WATCH_MS = 15000;
  let watch = null;
  let handling = false; // a screenshot is being sent in this tab; what happens on the page then isn't the user's doing

  // The open chat's id; null on a new chat, also while ChatGPT gives it a temporary "WEB:..." one.
  function chatId() {
    const id = decodeURIComponent(location.pathname.match(/\/c\/([^/]+)/)?.[1] ?? '');
    return id && !/^web:/i.test(id) ? id : null;
  }

  function startWatch(w) {
    const running = !!watch;
    watch = { at: Date.now(), until: Date.now() + WATCH_MS, chat: chatId(), ...w };
    if (!running) watchPage();
  }

  function onUserAction(e) {
    if (!current()) {
      for (const type of ['keydown', 'click']) window.removeEventListener(type, onUserAction, true);
      return;
    }
    if (!e.isTrusted || handling || !(e.target instanceof Element)) return;
    let sends; // this action itself sends what is in the box
    if (e.type === 'keydown') {
      if (e.key !== 'Enter' || e.isComposing) return;
      sends = !e.shiftKey && !!editor()?.contains(e.target) && boxLength(editor()) > 0;
    } else {
      sends = !!anySendButton()?.contains(e.target);
    }
    sessionStorage.setItem(TYPED, String(Date.now()));
    // A second press right after the first must not take the question just sent for an old one.
    // In another chat opened meanwhile, though, everything on the page is old and must be noted afresh.
    const sameChat = watch && (watch.chat === chatId() || (watch.sends && !watch.chat));
    if (sameChat && (watch.sends || Date.now() - watch.at < 3000)) {
      watch.sends ||= sends;
      watch.until = Date.now() + WATCH_MS;
      return;
    }
    const answers = assistantMessages();
    startWatch({
      sends,
      known: keysOf(answers),
      lastBefore: answers.length ? answerText(answers.at(-1)) : '',
      questionsBefore: keysOf(userMessages()),
    });
  }

  async function watchPage() {
    while (watch && Date.now() < watch.until) {
      await sleep(250);
      if (!current()) return;
      if (handling || !watch) break;
      const asked = fresh(userMessages(), watch.questionsBefore).length;
      // Not when another chat was opened while an answer was still being written: its messages are new here, but old.
      const here = !watch.chat || watch.chat === chatId();
      const answering = here && generating() && (asked || (!followed && fresh(assistantMessages(), watch.known).length));
      // Also without a recognisable stop button, once exactly one question joins the chat it was sent in.
      const sent = watch.sends && asked === 1 && here;
      if (answering || sent) {
        const ctx = watch;
        watch = null;
        sessionStorage.removeItem(TYPED);
        followTyped(ctx);
        return;
      }
    }
    watch = null;
  }

  async function followTyped(ctx) {
    const token = followed = ++following; // an earlier answer still being followed stops here
    try {
      // The app gives it a number; none if the app isn't running, its password isn't entered, or it wants Phrasly's
      // version and no humanizer tab is open.
      const { id, direct } = (await chrome.runtime.sendMessage({ type: 'begin', humanizer: await humanizerOpen() })) ?? {};
      if (!id) return;
      ctx.direct = direct;
      const step = stepper(id);
      step(`typed in ChatGPT ${where()}`);
      notePending(id, ctx);
      await follow(id, ctx, step, token);
    } catch {
      // the extension was reloaded
    } finally {
      if (followed === token) followed = 0;
    }
  }

  // A screenshot from Teleprompter. Once it is sent, the tab is free for the next one while its answer is followed.
  async function askShot(shot) {
    const token = followed = ++following; // an earlier answer still being followed stops here
    const step = stepper(shot.id);
    let ctx;
    handling = true;
    watch = null;
    try {
      ctx = await handle(shot, step);
    } catch (e) {
      fail(shot.id, e);
    } finally {
      handling = false;
    }
    const done = () => {
      if (followed === token) followed = 0;
    };
    if (ctx) follow(shot.id, ctx, step, token).finally(done);
    else done();
  }

  // Follows the answer to a question that was just sent, to its end.
  async function follow(id, ctx, step, token) {
    let left = false;
    let chat = ctx.chat ?? chatId();
    // Another chat on the page has its own last answer; a new chat only gets its address after sending.
    ctx.alive = () => {
      const now = chatId();
      if (chat && now !== chat) left = true;
      chat ??= now;
      return token === following && !left;
    };
    ctx.sentAt = ctx.at;
    try {
      let described = false;
      await waitFor(() => {
        if (!described && Date.now() - ctx.sentAt > 20000) {
          described = true;
          step(`no new answer on the page after 20s; the page now:\n${describePage()}`);
        }
        return ourAnswer(ctx);
      }, 4 * 60 * 1000, 'no answer', ctx.alive);
      step(`answer started in ${describe(ourAnswer(ctx))}`);
      await streamAnswer(id, step, ctx);
    } catch (e) {
      if (e.message === STOPPED) {
        log(`question #${id}: stopped following it: ${left ? 'another chat was opened' : 'a newer question came'}`);
        clearPending(id);
      } else {
        fail(id, e);
      }
    }
  }

  const notePending = (id, ctx) => {
    const ids = set => [...set].filter(k => typeof k === 'string');
    sessionStorage.setItem(PENDING, JSON.stringify({ id, at: Date.now(), known: ids(ctx.known), questions: ids(ctx.questionsBefore), direct: ctx.direct, note: ctx.note }));
  };

  function watchUser() {
    for (const type of ['keydown', 'click']) window.addEventListener(type, onUserAction, true);
    // Sending loaded this page before the question could be followed: whatever is being answered here is its answer.
    const at = Number(sessionStorage.getItem(TYPED));
    sessionStorage.removeItem(TYPED);
    if (Date.now() - at < WATCH_MS && !sessionStorage.getItem(PENDING)) {
      startWatch({ sends: false, known: new Set(), lastBefore: '', questionsBefore: new Set() });
    }
  }

  // The browser may keep this page in memory when the tab goes to another one; it asks again if it comes back.
  let leaveWait = () => {};
  window.addEventListener('pagehide', () => leaveWait());

  // Asks the extension's worker for the next screenshot; with several ChatGPT tabs it picks one of them.
  function nextShot() {
    return new Promise(resolve => {
      let port;
      try {
        port = chrome.runtime.connect({ name: 'wait' });
      } catch {
        resolve({ gone: true }); // extension reloaded; the new copy takes over after a page refresh
        return;
      }
      port.onMessage.addListener(msg => {
        port.disconnect();
        resolve(msg);
      });
      port.onDisconnect.addListener(() => resolve({ error: 'extension worker restarted' }));
      leaveWait = () => {
        port.disconnect();
        resolve({ error: 'page left' });
      };
    });
  }

  async function main() {
    log(`ready on ${where()}`);
    watchUser();
    resumePending();
    while (current()) {
      const asked = Date.now();
      const msg = await nextShot();
      if (msg.gone) return;
      if (msg.shot) {
        await askShot(msg.shot);
      } else if (msg.error || Date.now() - asked < 1000) {
        await sleep(3000); // the app isn't running or the worker restarted; never ask again in a tight loop
      }
    }
  }

  main();
})();
