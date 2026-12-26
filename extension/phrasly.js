// Runs on phrasly.ai: once ChatGPT's answer is ready, puts it into the AI Humanizer
// (phrasly.ai/dashboard/humanizer, with the user's own settings), clicks Humanize and sends the humanized text
// back to the bar, as it is written and then in its final form. Every step goes to Teleprompter's log, without the text itself.
// Two designs of the humanizer are handled. The current one shows an input page (the box, Paste Text, Humanize) that
// turns into a result page once Humanize is clicked: tabs, the output, Stop while it works, then Copy, Draft and a
// "Clear text" or "New text" button that brings back an empty input box.
// The earlier one keeps the box and the output side by side, with a status line ("Waiting for your input...").
// Wrapped in a function so a second copy in the same tab doesn't clash with the first one's names.
(() => {
  // After an extension update this file is injected again into open tabs; the newest copy takes over.
  const instance = Symbol('teleprompter-phrasly');
  window.teleprompterPhrasly = instance;
  const current = () => window.teleprompterPhrasly === instance && !!chrome.runtime?.id;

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

  const visible = el => el.getClientRects().length > 0;
  const textOf = el => (!el ? '' : el instanceof HTMLTextAreaElement ? el.value : el.innerText);
  const wordCount = s => (s.trim().match(/\S+/g) ?? []).length;
  const same = (a, b) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
  // The output is written sentence by sentence, each with a space after it: no spaces before line breaks or doubled.
  const tidy = s => s.replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();

  // Labels of Phrasly's own controls go to the log as they are; any other label (a title made from the text, say)
  // only as its length, so the log never holds the text.
  const UI_WORD = /^(re-?humanize|humanize|humanized|humanizing|with|ultra|lite|phrasly|stop|proofreading|paste|text|upload|import|from|file|check|checking|for|ai|copy|copied|clear|new|rewrite|strength|edit|in|docs|original|side|by|view|draft|previous|next|try|sample|max|easy|medium|aggressive|settings|open|close|about|the|a|any|app|or|click|tap|here|to|type|it|your|content|will|appear|score|detection|how|did|this|do|good|bad|[\W\d]*)$/i;
  const safe = s => (s.split(/\s+/).every(w => UI_WORD.test(w.replace(/[.:,…]+$/, ''))) ? s.slice(0, 40) : `(${wordCount(s)} words)`);

  // An element as tag and attributes only, for the log; attributes that can hold words go through safe().
  const WORDS_ATTR = /^(aria-label|aria-description|aria-placeholder|data-placeholder|placeholder|title|alt|value)$/;
  function describe(el) {
    if (!el) return 'none';
    const attrs = [...el.attributes].filter(a => a.name !== 'class' && a.name !== 'style')
      .map(a => ` ${a.name}="${WORDS_ATTR.test(a.name) ? safe(a.value) : a.value.slice(0, 40)}"`).join('');
    return `<${el.tagName.toLowerCase()}${attrs}>${visible(el) ? '' : ' (hidden)'}`;
  }

  // The question whose answer is being humanized, and the newest one asked for: once a newer answer comes, the bar no
  // longer wants this one, so its job stops waiting and the newer one goes next.
  let active = 0;
  let newest = 0;
  const SUPERSEDED = 'a newer answer came';

  async function waitFor(check, ms, failure) {
    const end = Date.now() + ms;
    for (;;) {
      if (!current()) throw new Error('replaced by a newer copy of the extension');
      if (active !== newest) throw new Error(SUPERSEDED);
      const v = check();
      if (v) return v;
      if (Date.now() > end) throw new Error(failure);
      await sleep(200);
    }
  }

  // The first text on the page matching `re`.
  function findText(re) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (re.test(n.data) && n.parentElement && visible(n.parentElement)) return n;
    }
    return null;
  }

  // The humanizer's part of the page: its container, or in a window under 1024px wide the phone layout's frame.
  const root = () => document.getElementById('humanizer-container') ?? document.querySelector('[data-phone-shell]') ?? document.body;

  // The input box: the one whose placeholder reads "Paste text from any app, or click here to type." ("...tap to
  // type." in a narrow window; "...type or paste it here..." in the earlier design), else the humanizer's largest
  // visible text box.
  const INPUT_HINT = /paste text from any app|click here to type|tap to type|paste it here/i;
  const hintOf = el => [el.getAttribute('placeholder'), el.getAttribute('aria-placeholder'), el.getAttribute('data-placeholder'),
    el.querySelector('[data-placeholder]')?.getAttribute('data-placeholder'), el.getAttribute('aria-label')].filter(Boolean).join(' ');
  const area = el => {
    const r = el.getBoundingClientRect();
    return r.width * r.height;
  };
  function inputBox() {
    const boxes = [...document.querySelectorAll('textarea, [contenteditable="true"]')].filter(el => visible(el) && !el.readOnly && !el.closest('[inert]'));
    return boxes.find(el => INPUT_HINT.test(hintOf(el)))
      ?? boxes.filter(el => el instanceof HTMLTextAreaElement && root().contains(el)).sort((a, b) => area(b) - area(a))[0] ?? null;
  }

  // The Humanize button: the earlier design marks it data-humanizer-primary (and data-paraphrasing while it works);
  // otherwise the button labelled "Humanize" ("Humanize with Ultra" in a narrow window, "Re-Humanize" next to an
  // output). While Phrasly works, a button reads "Stop", then "Proofreading...".
  const label = b => (b.innerText.trim() || b.getAttribute('aria-label') || b.title || '').trim();
  // A button's text, or for an icon button its aria-label or tooltip.
  const named = (b, re) => [b.innerText, b.getAttribute('aria-label'), b.title].some(s => s && re.test(s.trim()));
  const buttons = () => [...document.querySelectorAll('button, [role="button"]')].filter(b => visible(b) && !b.closest('[inert]'));
  // The humanizer's own buttons, not those of the page around it (the sidebar comes first on the page).
  const own = match => buttons().find(b => root().contains(b) && match(b)) ?? null;
  const paraphrasing = b => (b.getAttribute('data-paraphrasing') ?? 'false') !== 'false';
  const humanizeButton = () => own(b => b.hasAttribute('data-humanizer-primary') && !paraphrasing(b))
    ?? own(b => named(b, /^(re-?)?humanize( with ultra)?$/i));
  const stopButton = () => own(b => paraphrasing(b) || named(b, /^(stop|proofreading\W*)$/i));
  // On a finished result there's no input box: this button ("Clear text", a bin icon, or "New text" in the page's
  // header) brings back an empty one.
  const startOverButton = () => own(b => named(b, /^(clear|new) text$/i)) ?? buttons().find(b => named(b, /^new text$/i)) ?? null;
  const enabled = b => !!b && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
  // Next to a finished output there is a "Copy" button; while Phrasly works there is "Stop" instead.
  const copyButton = () => {
    const all = buttons().filter(b => named(b, /^copy$/i) && enabled(b) && !b.closest('aside, nav, header, [role="dialog"]'));
    return all.find(b => root().contains(b)) ?? all[0] ?? null;
  };

  // Phrasly's own word count under the input ("38 / 5,000 Words"): it only changes once the page has taken the text.
  const countedWords = () => {
    const n = findText(/^\s*[\d,]+\s*\/\s*[\d,]+\s*words\s*$/i);
    return n ? Number(n.data.trim().split('/')[0].replace(/[^\d]/g, '')) : null;
  };
  const pasteButtonShown = () => buttons().some(b => /^paste text$/i.test(label(b)));
  // Taken: the count is up from zero, or (with no count on the page) the empty-box buttons are gone.
  const taken = () => {
    const n = countedWords();
    return n === null ? !pasteButtonShown() : n > 0;
  };

  // The earlier design's status line: "Waiting for your input..." when idle; "Humanizing content...",
  // "Proofreading..." and the like while it works.
  const STATUS = /waiting for your input|humanizing content|proofreading|checking content|saving draft|removing watermark|opening editor/i;
  const BUSY = /humanizing content|proofreading|checking content|removing watermark|opening editor/i;
  const statusText = () => findText(STATUS)?.data.trim() ?? '';

  // The output is found by its place, not its markup, which Phrasly changes: it is the text right above the row with
  // Stop or Copy. From that button up, the first level that has such text next to it is the output's.
  const CONTROL = 'button, [role="button"], [role="tablist"], [role="status"], [role="alert"], nav, aside, header, svg, style, script';
  // Phrasly's own short lines.
  const notOutput = t => wordCount(t) < 25 && /content will appear here|can make mistakes|sentences are likely|likely to be written|third-party ai scores/i.test(t);
  // An element's text without its controls, going down to the part that holds nearly all of it.
  function prose(el) {
    for (;;) {
      if (el.matches(CONTROL) || el.matches('textarea') || !visible(el)) return '';
      if (!el.querySelector(CONTROL)) return tidy(el.innerText);
      const kids = [...el.children].map(k => [k, k.matches(CONTROL) ? 0 : wordCount(k.innerText)]).sort((a, b) => b[1] - a[1]);
      const all = kids.reduce((n, k) => n + k[1], 0);
      if (!all) return '';
      if (kids[0][1] < all * 0.8) return tidy([...el.children].map(prose).filter(Boolean).join('\n\n'));
      el = kids[0][0];
    }
  }
  function textAbove(button) {
    if (!button) return '';
    const top = root().contains(button) ? root() : document.body;
    const at = button.getBoundingClientRect();
    const x = (at.left + at.right) / 2;
    for (let el = button; el !== top && el.parentElement; el = el.parentElement) {
      const texts = [...el.parentElement.children].filter(k => {
        const r = k.getBoundingClientRect();
        return k !== el && r.left <= x && x <= r.right && r.top < at.top;
      }).map(prose).filter(t => wordCount(t) >= 3 && !notOutput(t));
      if (texts.length) return texts.sort((a, b) => b.length - a.length)[0];
    }
    return '';
  }

  // The blocks Phrasly's earlier designs write their output into: not the input box, the score panel or a dialog.
  const outputBlocks = () => [...root().querySelectorAll('.whitespace-pre-wrap, [role="region"]')].filter(el => visible(el)
    && !el.matches('textarea, [contenteditable="true"]') && !el.querySelector('textarea, [contenteditable="true"]')
    && !el.closest('aside, nav, header, [role="dialog"]'));
  // The humanized text on the page, whole or as far as it is written. The answer itself, which the Original view
  // shows again, doesn't count.
  function outputText(answer) {
    const above = textAbove(stopButton() ?? copyButton());
    if (above && !same(above, answer)) return above;
    return outputBlocks().map(el => tidy(el.innerText)).filter(t => t && !notOutput(t) && !same(t, answer))
      .sort((a, b) => b.length - a.length)[0] ?? '';
  }

  // --- The output while it is being written.
  // Found by what it does, not by where it is or how it is marked: it is the text that grows after Humanize is
  // clicked. Lines that are simply there (a title, "Humanizing...", tips) don't grow, so they are never taken for it.
  const SKIP = CONTROL + ', [role="tab"], [role="dialog"], [role="tooltip"], textarea, input, select, noscript, template';
  const shadowOf = el => {
    try {
      return el.openOrClosedShadowRoot ?? globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) ?? el.shadowRoot;
    } catch {
      return el.shadowRoot;
    }
  };
  const inside = el => [...(shadowOf(el)?.childNodes ?? []), ...el.childNodes];
  // Words under every element of the page, leaving out controls and what isn't shown.
  function measure() {
    const sizes = new Map();
    const walk = el => {
      let n = 0;
      for (const k of inside(el)) {
        if (k.nodeType === Node.TEXT_NODE) n += k.data.trim() ? wordCount(k.data) : 0;
        else if (k.nodeType === Node.ELEMENT_NODE && !k.matches(SKIP)) n += walk(k);
      }
      if (n && !visible(el) && getComputedStyle(el).display !== 'contents') n = 0;
      if (n) sizes.set(el, n);
      return n;
    };
    walk(document.body);
    return sizes;
  }
  const above = el => el.parentElement ?? el.getRootNode().host ?? null;
  const isBlock = el => !/^(inline|contents|none)/.test(getComputedStyle(el).display);
  const flat = s => s.replace(/\s+/g, ' ').trim().toLowerCase();
  // Follows one run: each call reads the page again and gives the text that has been growing, or ''.
  function growthWatcher(answer) {
    const start = measure(); // taken as the run starts: whatever is there now and stays as it is, isn't the output
    const source = flat(answer);
    const grown = (el, sizes) => (sizes.get(el) ?? 0) - (start.get(el) ?? 0);
    // A short line of its own that never grew, or that repeats the start of the answer (a title made from it).
    const stray = (el, sizes) => (start.has(el) && grown(el, sizes) === 0 && sizes.get(el) <= 25)
      || (sizes.get(el) <= 14 && source.includes(flat(el.textContent).replace(/(\.{3}|…)$/, '')) && /(\.{3}|…)\s*$/.test(el.textContent));
    const read = (el, sizes) => {
      let out = '';
      for (const k of inside(el)) {
        if (k.nodeType === Node.TEXT_NODE) {
          out += /^pre/.test(getComputedStyle(el).whiteSpace) ? k.data : k.data.replace(/\s+/g, ' ');
        } else if (k.nodeType === Node.ELEMENT_NODE) {
          if (k.tagName === 'BR') out += '\n';
          else if (sizes.has(k)) {
            const block = isBlock(k);
            if (block && stray(k, sizes)) continue;
            out += block ? `\n\n${read(k, sizes)}\n\n` : read(k, sizes);
          }
        }
      }
      return out;
    };
    const seen = { first: 0, times: 0, last: 0, el: null };
    const next = () => {
      const sizes = measure();
      const total = grown(document.body, sizes);
      if (total < 5) return '';
      // Down to the innermost element that holds nearly all of the growth; not into the words or sentences themselves.
      let el = document.body;
      for (;;) {
        const child = inside(el).find(k => sizes.has(k) && grown(k, sizes) >= total * 0.8);
        // Nor into one paragraph of several.
        if (!child || !isBlock(child) || child.matches('p, li, h1, h2, h3, h4, h5, h6, blockquote')
          || inside(el).some(k => k !== child && k.tagName === child.tagName && sizes.has(k) && grown(k, sizes) > 0)) break;
        el = child;
      }
      // Once text has been given from one element, later text comes from it or from what also holds it, never from less.
      if (seen.times >= 2 && seen.el?.isConnected && sizes.has(seen.el)) {
        for (const from = seen.el; ; el = above(el)) {
          let a = from;
          while (a && a !== el) a = above(a);
          if (a) break;
        }
      }
      const text = tidy(read(el, sizes).replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n'));
      const n = wordCount(text);
      if (n > seen.last) {
        seen.times++;
        seen.first ||= n;
      }
      seen.last = n;
      seen.el = el;
      // Grown at least twice, so a line that just appeared isn't shown; and not the answer itself.
      return seen.times >= 2 && n >= 5 && n > seen.first && !notOutput(text) && !same(text, answer) ? text : '';
    };
    return { next, seen };
  }

  // Phrasly's own count of the output, "90 words" under it; null in designs that count the input there.
  function outputWords() {
    const el = [...root().querySelectorAll('p, span, div')].find(e => !e.childElementCount && /^[\d,]+ words$/i.test(e.textContent.trim()) && visible(e));
    return el ? Number(el.textContent.replace(/[^\d]/g, '')) : null;
  }
  // The final text. What is on the page is taken if Phrasly's count agrees with it; otherwise its Copy button is
  // pressed and the text caught on its way to the clipboard, which stays as it was.
  async function finalText(answer, step, live) {
    const found = outputText(answer);
    const shown = live.length > found.length ? live : found; // for when the Copy button gives nothing
    const count = outputWords();
    if (shown && count && Math.abs(wordCount(shown) - count) <= Math.max(2, count * 0.03)) return shown;
    const copy = copyButton();
    if (!copy) return shown;
    copy.setAttribute('data-teleprompter-copy', '');
    const res = await chrome.runtime.sendMessage({ type: 'phrasly-copy' }).catch(e => ({ error: String(e) }));
    copy.removeAttribute('data-teleprompter-copy');
    const copied = tidy(res?.text ?? '');
    step(`the page shows ${wordCount(shown)} words and counts ${count ?? '?'}; its Copy button gave ${copied ? `${wordCount(copied)} words` : `nothing (${res?.error ?? 'no text'})`}`);
    return copied && !same(copied, answer) ? copied : shown;
  }

  // Not aria-busy: since the redesign, a background tab keeps the streamed text (marked busy) on screen after the
  // run until the tab is shown again, as its swap to the final text waits for an animation frame.
  // Nor the status line once Copy is there: it can stay behind, unseen, after the run.
  const busy = () => !!stopButton() || (!copyButton() && BUSY.test(statusText()));
  // What the humanizer shows: still busy, an input box, or a finished result with none (the current design).
  const phase = () => (busy() ? 'busy' : inputBox() ? 'input' : enabled(startOverButton()) ? 'result' : null);
  const REFUSAL = /at least \d+ words|under \d+ words|minimum \d+ words|upgrade to continue|limit reached|ran out|no words left|try again/i;

  // Notices on screen (word limits, upgrade prompts, errors), for the error message and the log.
  function notices() {
    const out = [...document.querySelectorAll('[role="alert"], [role="status"], [role="tooltip"], [data-sonner-toast], .Toastify__toast')]
      .filter(visible).map(el => el.innerText.trim().replace(/\s+/g, ' ')).filter(t => t && !STATUS.test(t));
    const limit = findText(/minimum \d+ words|at least \d+ words|upgrade to continue|limit reached|no words left/i);
    if (limit) out.unshift(limit.data.trim());
    return out.slice(0, 4).map(t => t.slice(0, 160));
  }

  // The humanizer's structure only (tags, attributes and the labels of its own buttons; no text), for the log.
  function describePage() {
    const r = root();
    return [
      `page ${location.pathname}, tab ${document.visibilityState}, humanizer: ${r === document.body ? 'no container' : describe(r)}, showing: ${phase() ?? 'nothing known'}`,
      `input: ${describe(inputBox())}, status: "${statusText()}", Phrasly counts ${countedWords() ?? '?'} words`,
      `buttons: ${buttons().filter(b => r.contains(b) && !b.closest('nav, aside')).slice(0, 25).map(b => `${describe(b)}"${safe(label(b))}"`).join(' | ')}`,
      `copy button: ${describe(copyButton())}, text above it: ${wordCount(textAbove(copyButton()))} words, Phrasly counts ${outputWords() ?? '?'} output words`,
      `largest texts: ${[...document.querySelectorAll('main *, #humanizer-container *')].filter(el => !el.querySelector('button') && !el.closest('nav, aside, button') && visible(el))
        .map(el => [el, wordCount(el.innerText ?? '')]).filter(e => e[1] >= 10).sort((a, b) => b[1] - a[1]).slice(0, 6)
        .map(([el, n]) => `${describe(el)} .${[...el.classList].slice(0, 6).join('.')} ${n} words`).join(' | ') || 'none'}`,
      `output blocks: ${outputBlocks().slice(0, 6).map(el => `${describe(el)} ${wordCount(el.innerText)} words`).join(', ') || 'none'}`,
      `notices: ${notices().map(safe).join(' | ') || 'none'}`,
    ].join('\n');
  }

  // Replaces the box's text the way typing would, so the page's own code sees the change.
  function setInput(el, text) {
    el.focus();
    if (el instanceof HTMLTextAreaElement) {
      el.select();
      if (!document.execCommand('insertText', false, text) || !same(el.value, text)) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, text);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return;
    }
    window.getSelection().selectAllChildren(el);
    if (!document.execCommand('insertText', false, text)) {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }
  }

  async function job(id, text) {
    const started = Date.now();
    const step = line => log(`question #${id} +${((Date.now() - started) / 1000).toFixed(1)}s: phrasly: ${line}`);
    active = id;
    try {
      step(`humanizing ${wordCount(text)} words in tab ${location.pathname} (${document.visibilityState})`);
      let at = await waitFor(phase, 15000, 'humanizer input box not found');
      if (at === 'busy') {
        step('the humanizer is still busy; waiting for it');
        await waitFor(() => !busy(), 3 * 60 * 1000, 'the humanizer stayed busy');
        at = await waitFor(phase, 15000, 'humanizer input box not found');
      }
      if (at === 'result') {
        // The previous answer's result is showing, with no input box: start over, as "Clear text" does by hand.
        const clear = startOverButton();
        step(`a finished result is showing; clicking ${describe(clear)}"${safe(label(clear))}" for an empty input box`);
        clear.click();
        await waitFor(inputBox, 5000, 'no input box came back after clearing the previous result');
      }
      const input = inputBox();
      if (!input) throw new Error(`humanizer input box not found (${phase() ?? 'nothing known'} showing)`);
      const before = outputText(text);
      setInput(input, text);
      await waitFor(() => same(textOf(inputBox()), text), 5000, 'could not put the answer into the input box');
      // In a background tab the page can miss that edit (the box shows the text but Phrasly's own state stays
      // empty, and Humanize then does nothing). If its word count doesn't move, hand the text to the box's own
      // change handler, from inside the page.
      const counted = await waitFor(taken, 1500, '').catch(() => false);
      if (!counted) {
        const countBefore = countedWords();
        const how = await chrome.runtime.sendMessage({ type: 'phrasly-set', text }).catch(e => String(e));
        step(`the page didn't take the typed text (it counted ${countBefore ?? '?'} words); set it through its change handler: ${how}`);
        await waitFor(() => same(textOf(inputBox()), text) && taken(), 5000, `Phrasly didn't take the text (${how})`);
      }
      step(`answer put into ${describe(input)} (Phrasly counts ${countedWords() ?? '?'} words)`);
      report({ id, stage: 'humanizing' });

      const button = await waitFor(() => enabled(humanizeButton()) && humanizeButton(), 4000, '').catch(() => null);
      if (!button) {
        const why = notices()[0];
        throw new Error(why ? why : humanizeButton() ? `the Humanize button stayed disabled (the answer has ${wordCount(text)} words)` : 'Humanize button not found');
      }
      step(`clicking ${describe(button)}"${safe(label(button))}"`);
      // Phrasly answers a refusal ("Text must be at least 30 words.", word limits, upgrade prompts) with a toast;
      // only a message that wasn't on the page before the click counts.
      const shownBefore = new Set(notices());
      // A Copy button from an earlier output says nothing about this run until the page has been busy with it.
      const hadCopy = !!copyButton();
      let worked = false;
      const copyReady = () => copyButton() && (!hadCopy || worked);
      button.click();
      const refusal = () => notices().find(t => REFUSAL.test(t) && !shownBefore.has(t));
      await waitFor(() => busy() || copyReady() || outputText(text) !== before || refusal(), 12000, '').catch(() => {
        throw new Error(notices()[0] ?? 'the humanizer did not start');
      });
      if (!busy() && refusal()) throw new Error(refusal());
      step(`working (${stopButton() ? `"${safe(label(stopButton()))}" showing` : `status "${statusText()}"`})`);

      // The output goes to the bar while it is written (a hidden tab gets it all at the end). It is done once nothing
      // is busy and it has stayed the same for a moment: a short one if the page offers to copy it.
      let last = '', since = Date.now(), sent = '', sentAt = 0, described = false;
      const clicked = Date.now();
      const live = growthWatcher(text);
      const progress = []; // the size of the growing text over time, for the log
      await waitFor(() => {
        const out = outputText(text);
        const now = Date.now();
        if (out !== last) {
          last = out;
          since = now;
        }
        // Only while Phrasly works: afterwards scores and tips join the page, and the final text is on its way.
        const growing = stopButton() ? live.next() : '';
        if (progress.at(-1)?.[1] !== live.seen.last) progress.push([((now - clicked) / 1000).toFixed(1), live.seen.last]);
        if (growing.length > sent.length && now - sentAt > 250) {
          if (!sent) step(`the text is coming in ${describe(live.seen.el)}; showing it in the bar as it is written`);
          report({ id, text: growing, done: false, stage: 'humanized' });
          sent = growing;
          sentAt = now;
        }
        if (!described && now - clicked > 25000) {
          described = true;
          step(`not finished after 25s; the page now:\n${describePage()}`);
        }
        if (busy()) {
          worked = true;
          return false;
        }
        return copyReady() ? now - since > 600 : out && out !== before && now - since > 2000;
      }, 3 * 60 * 1000, 'the humanized text did not appear');
      step(`words on the page while it was written: ${progress.slice(0, 30).map(([t, n]) => `${t}s ${n}`).join(', ') || 'none'}`);
      if (!sent) step(`nothing grew on the page, so nothing was shown early (tab ${document.visibilityState}); the page now:\n${describePage()}`);
      const result = await finalText(text, step, sent);
      if (!result) throw new Error('the humanized text could not be read');
      if (sent) {
        const [a, b] = [sent, result].map(t => t.split(/\s+/));
        const n = a.findIndex((w, i) => w !== b[i]);
        step(`the final text ${n < 0 ? 'continues the live one' : `differs from the live one from word ${n + 1} of ${a.length}`}`);
      }
      step(`humanized: ${wordCount(result)} words`);
      report({ id, text: result, done: true, stage: 'humanized' });
    } catch (e) {
      if (!current()) return;
      if (e.message === SUPERSEDED) {
        step(`stopped waiting: ${SUPERSEDED}`);
        return;
      }
      let debug = '';
      try {
        debug = describePage();
      } catch (err) {
        debug = `could not describe the page: ${err}`;
      }
      // ChatGPT's own answer goes along, for the bar to show since Phrasly couldn't humanize it.
      report({ id, stage: 'humanize', error: e.message || String(e), debug, text });
    }
  }

  // One job at a time; a newer answer ends the one running and goes next, and only the newest waits.
  let chain = Promise.resolve();
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg?.type !== 'humanize' || !current()) return false;
    newest = msg.id;
    chain = chain.then(() => (msg.id === newest ? job(msg.id, msg.text) : log(`question #${msg.id}: phrasly: skipped, a newer answer came`)));
    reply({ accepted: true });
    return false;
  });
  log(`phrasly: ready on ${location.pathname} (tab ${document.visibilityState})`);
})();
