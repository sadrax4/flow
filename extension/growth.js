// Finds text that is being written on a page by what it does, not by where it is or how it is marked: it is the text
// that grows. Lines that are simply there (a title, "Humanizing...", tips) don't grow, so they are never taken for it.
// Loaded before content.js and phrasly.js.
(() => {
  const SKIP = 'script, style, svg, [role="tab"], [role="dialog"], [role="tooltip"], textarea, input, select, noscript, template';
  const shadowOf = el => {
    try {
      return el.openOrClosedShadowRoot ?? globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) ?? el.shadowRoot;
    } catch {
      return el.shadowRoot;
    }
  };
  const visible = el => el.getClientRects().length > 0;
  const wordCount = s => (s.trim().match(/\S+/g) ?? []).length;
  const tidy = s => s.replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
  const inside = el => [...(shadowOf(el)?.childNodes ?? []), ...el.childNodes];
  // Words under every element of the page, leaving out controls and what isn't shown.
  function measure(skip, counts) {
    const sizes = new Map();
    const walk = el => {
      let n = 0;
      for (const k of inside(el)) {
        if (k.nodeType === Node.TEXT_NODE) n += k.data.trim() && counts(k) ? wordCount(k.data) : 0;
        else if (k.nodeType === Node.ELEMENT_NODE && !k.matches(SKIP) && !(skip && k.matches(skip))) n += walk(k);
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
  // Follows one run: each next() reads the page again and gives the text that has been growing, or ''.
  //   skip: selector of elements to leave out;  counts: which text nodes may be part of it (default all)
  //   repeats: a text whose beginning may be shown again as a title;  reject: texts that are never it
  globalThis.teleprompterGrowth = ({ skip = '', counts = () => true, repeats = '', reject = () => false }) => {
    const start = measure(skip, counts); // taken as the run starts: whatever is there now and stays as it is, isn't the output
    const source = flat(repeats);
    const grown = (el, sizes) => (sizes.get(el) ?? 0) - (start.get(el) ?? 0);
    // A short line of its own that never grew, or that repeats the start of the answer (a title made from it).
    const stray = (el, sizes) => (start.has(el) && grown(el, sizes) === 0 && sizes.get(el) <= 25)
      || (sizes.get(el) <= 14 && source.includes(flat(el.textContent).replace(/(\.{3}|…)$/, '')) && /(\.{3}|…)\s*$/.test(el.textContent));
    const read = (el, sizes) => {
      let out = '';
      for (const k of inside(el)) {
        if (k.nodeType === Node.TEXT_NODE) {
          if (!counts(k)) continue;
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
      const sizes = measure(skip, counts);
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
      return seen.times >= 2 && n >= 5 && n > seen.first && !reject(text) ? text : '';
    };
    return { next, seen };
  };
})();
