// Slide peek: a link marked `.peek` opens a slide from another deck in a modal
// overlay. The student sees the slide that jogs their memory and closes it
// (Esc / backdrop / ×) to return to where they were. A plain link would send
// students off into another deck where they get lost and never come back; the
// modal always brings them back.
//
// Inside the modal the student may page through the peeked deck — ‹ › and the
// arrow keys, or the slide list — when the linked slide alone lacks context.
// Once they have moved off it, a "back to the linked slide" button appears in
// the modal's header. Nothing in the frame leads out of that deck: Home,
// search, Reveal's other shortcuts and links to other pages are all disabled.
//
// Authoring: [text](other.qmd#slide-id){.peek}, and give the target slide an
// explicit id:  ## 見出し {#slide-id}
//
// How it works (iframe + postMessage): the target deck is loaded in an
// <iframe> pointed at `other.html?peek-embed=1#/slide-id`. The real deck boots
// inside the frame and the real JS runs — so MathJax, Quarto copy buttons,
// lightbox and even Plotly all work. Seeing `peek-embed=1`, the deck tunes
// ITSELF: it hides the chrome that leads out of the deck, limits Reveal's
// keyboard to moving between slides, and blocks links to other pages. When
// its Reveal is ready it posts `ready` (title + deck size) to the host, which
// drops the loader and fits the frame to the deck's aspect ratio; after every
// slide change it posts `slide` (whether it is off the linked slide); Esc
// inside the frame posts `close`. The host posts `home` (back to the linked
// slide) and `nav` (arrow keys pressed while the host page has the focus).
// The host never touches the frame's document, so a peek also works where
// host and frame are cross-origin — e.g. inside a sandboxed preview iframe
// (sandbox="allow-scripts" gives every document a distinct opaque origin,
// which made the old contentDocument-based approach hang on "Loading…"
// forever).
(function () {
  try {
    var DECK_W = 1280, DECK_H = 720;  // fallback deck size; refined from Reveal config
    var CHANNEL = 'cleanslidekit-peek-v1';
    var EMBED_PARAM = 'peek-embed';
    var SLIDE_PARAM = 'peek-slide';

    // UI strings follow the document language: Japanese when <html lang>
    // starts with "ja" (the format default), English otherwise.
    var JA = (((document.documentElement && document.documentElement.lang) || 'ja')
              .toLowerCase().indexOf('ja') === 0);
    var T = JA ? {
      loading: '読み込み中…',
      missing: 'リンク先のデッキが見つかりません（まだレンダーされていないか、リンク切れ）',
      closeLabel: '閉じる',
      closeTitle: '閉じる（Esc）',
      hint: 'Esc・背景クリック・× で閉じる',
      from: '出典：',
      frameTitle: 'スライドプレビュー',
      home: '参照先に戻る',
      homeTitle: 'リンクで開いたスライドに戻る'
    } : {
      loading: 'Loading…',
      missing: 'The linked deck was not found (not rendered yet, or a broken link).',
      closeLabel: 'Close',
      closeTitle: 'Close (Esc)',
      hint: 'Esc / click outside / × to close',
      from: 'From: ',
      frameTitle: 'Slide preview',
      home: 'Back to linked slide',
      homeTitle: 'Return to the slide this link opened'
    };

    // ================= embedded mode (this document IS the peeked slide) ====
    if (new RegExp('[?&]' + EMBED_PARAM + '=1(?:&|$)').test(window.location.search)) {
      // The query parameter is authoritative because this script is deferred:
      // Reveal may normalize the startup hash to the title slide before this
      // code runs. Keep the hash as a fallback for older host pages.
      var slideMatch = new RegExp('[?&]' + SLIDE_PARAM + '=([^&]*)').exec(window.location.search);
      var requestedFrag = slideMatch
        ? decodeURIComponent(slideMatch[1])
        : window.location.hash.replace(/^#\/?/, '');
      runEmbedded(requestedFrag);
      return;
    }

    function runEmbedded(requestedFrag) {
      // Strip the chrome that leads out of this deck: Reveal's own controls,
      // progress bar and menu, and the Home and search buttons slide-ui.js /
      // search-ui.js inject. The kit's ‹ n / N › nav and slide-list button
      // stay, for moving around inside the peeked deck.
      var FRAME_STYLE = [
        '.reveal .controls, .reveal .progress, .reveal .slide-number,',
        '.reveal .slide-menu-button, .slide-menu-button,',
        '.reveal-viewport > .backarrow,',
        '#search-btn, #home-btn { display: none !important; }',
        // the footer carries the slide nav; hide any footer text beside it
        '.reveal > .footer > :not(#slide-nav) { display: none !important; }',
        // with Home and search gone, the list button takes Home's slot right
        // above the slide nav (offsets: the corner cluster in custom.css)
        '#toc-btn { bottom: 54px !important; }',
        'html, body { overflow: hidden !important; }'
      ].join('\n');

      // the only keys Reveal may act on: moving between slides. Its other
      // shortcuts leave the deck or the slide view (E print view, R scroll
      // view, S speaker-notes window, O overview, G jump, ? help, B blackout).
      var NAV_KEYS = { ArrowLeft: 1, ArrowRight: 1, ArrowUp: 1, ArrowDown: 1,
                       PageUp: 1, PageDown: 1, Home: 1, End: 1, ' ': 1, Spacebar: 1 };
      function isNavKey(e) {
        return !e.ctrlKey && !e.metaKey && !e.altKey && NAV_KEYS[e.key] === 1;
      }

      var homeIdx = null;  // Reveal indices of the slide the link opened

      function post(msg) {
        try { msg.channel = CHANNEL; window.parent.postMessage(msg, '*'); } catch (e) {}
      }

      try {
        var st = document.createElement('style');
        st.textContent = FRAME_STYLE;
        (document.head || document.documentElement).appendChild(st);
      } catch (e) {}

      // an overlay opened inside the frame takes Esc before the peek does
      function innerOverlayOpen() {
        var b = document.body;
        return !!(document.querySelector('#toc-modal.toc-open, #code-zoom-modal.code-zoom-open') ||
                  (b && b.classList.contains('glightbox-open')));
      }

      function isSearchShortcut(e) {
        if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) return true;
        var t = e.target;
        return e.key === '/' &&
          !(t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable));
      }

      try {
        // Block links that would navigate the frame away to another page.
        // In-deck links (`#/slide`, the slide list's items) stay in the deck,
        // and lightbox anchors are left to GLightbox.
        document.addEventListener('click', function (e) {
          var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
          if (!a) return;
          if (a.classList.contains('lightbox') || (a.closest && a.closest('.lightbox'))) return;
          if ((a.getAttribute('href') || '').charAt(0) === '#') return;
          e.preventDefault();
          e.stopPropagation();
        }, true);
        // Window capture runs before every document listener of the kit.
        window.addEventListener('keydown', function (e) {
          // Esc closes the slide list, code zoom or lightbox if one is open,
          // and otherwise the host's modal
          if (e.key === 'Escape') {
            if (innerOverlayOpen()) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            post({ type: 'close' });
            return;
          }
          // the kit's search lists every deck of the site: keep its shortcuts
          // from reaching search-ui.js (Ctrl+F falls back to the browser's find)
          if (isSearchShortcut(e)) e.stopImmediatePropagation();
        }, true);
        // the host's back button and the arrow keys it forwards
        window.addEventListener('message', function (e) {
          try {
            var d = e.data;
            if (!d || d.channel !== CHANNEL || e.source !== window.parent) return;
            var R = window.Reveal;
            if (!R || !R.isReady || !R.isReady()) return;
            if (d.type === 'home' && homeIdx) R.slide(homeIdx.h, homeIdx.v || 0);
            else if (d.type === 'nav' && d.dir === 'next') R.next();
            else if (d.type === 'nav' && d.dir === 'prev') R.prev();
          } catch (e2) {}
        });
      } catch (e) {}

      // The slide the link opened: an element id (the authoring convention;
      // tried as given and percent-decoded) or a Reveal index path "h" / "h/v".
      function resolveHome(R) {
        var el = null;
        var ids = [requestedFrag];
        try { ids.push(decodeURIComponent(requestedFrag)); } catch (e) {}
        for (var i = 0; i < ids.length && !el; i++) {
          if (ids[i]) el = document.getElementById(ids[i]);
        }
        if (el && el.closest) el = el.closest('.reveal .slides section');
        if (el) { try { return R.getIndices(el); } catch (e) {} }
        var m = /^(\d+)(?:\/(\d+))?$/.exec(requestedFrag || '');
        if (m) return { h: +m[1], v: m[2] ? +m[2] : 0 };
        return null;
      }

      function reportSlide() {
        try {
          if (!homeIdx) return;
          var c = Reveal.getIndices();
          post({ type: 'slide', away: c.h !== homeIdx.h || (c.v || 0) !== (homeIdx.v || 0) });
        } catch (e) {}
      }

      function deckTitle() {
        var t = '';
        try {
          // Prefer the deck's own title slide heading. Fall back to <title>,
          // where Quarto websites use "<site title> – <page title>" — take the
          // LAST segment (the page), not the first (the site).
          var h = document.querySelector('.reveal h1.title');
          if (h && h.textContent.trim()) t = h.textContent.trim();
          if (!t && document.title) {
            var parts = document.title.split(/[–—|]/);
            t = parts[parts.length - 1].trim();
          }
        } catch (e) {}
        return t;
      }

      // Limit the deck to moving between whole slides (all fragments shown:
      // a peek is a look-up, not a walkthrough), then land on the linked slide.
      function tune() {
        try {
          var R = window.Reveal;
          if (!R) return;
          if (R.configure) {
            R.configure({
              controls: false, progress: false, slideNumber: false,
              keyboard: true, keyboardCondition: isNavKey,
              touch: true, overview: false, help: false,
              fragments: false, autoSlide: 0, loop: false,
              mouseWheel: false, transition: 'none',
              // slide changes inside the frame must not add entries to the
              // host page's session history
              history: false
            });
          }
          homeIdx = R.getIndices ? resolveHome(R) : null;
          // the src hash should already have opened it; re-assert in case
          // init raced the hash
          if (homeIdx) {
            R.slide(homeIdx.h, homeIdx.v || 0);
          } else if (requestedFrag) {
            try { window.location.hash = '#/' + requestedFrag; } catch (e) {}
          }
          if (R.on) R.on('slidechanged', reportSlide);
          if (R.layout) R.layout();
        } catch (e) {}
      }

      function announce() {
        var w = 0, h = 0;
        try {
          var c = window.Reveal && Reveal.getConfig ? Reveal.getConfig() : null;
          if (c && typeof c.width === 'number' && c.width > 0) w = c.width;
          if (c && typeof c.height === 'number' && c.height > 0) h = c.height;
        } catch (e) {}
        post({ type: 'ready', title: deckTitle(), width: w, height: h });
      }

      // wait for Reveal to boot, then tune and report in. Gives up after ~12s
      // but still announces so the host drops its loader.
      var tries = 0;
      (function poll() {
        tries++;
        var ready = false;
        try { ready = !!(window.Reveal && Reveal.isReady && Reveal.isReady()); } catch (e) {}
        if (ready) { tune(); announce(); return; }
        if (tries > 240) { announce(); return; }
        setTimeout(poll, 50);
      })();
    }

    // ================= host mode (deck containing the .peek links) ==========

    var STYLE = [
      // the inline link marker: dotted underline + magnifier, "preview" cursor
      'a.peek {',
      '  text-decoration: none; border-bottom: 2px dotted currentColor;',
      '  padding: 0 0.15em;',
      '  margin: 0 0.25em;',
      '  cursor: zoom-in;',
      '}',
      'a.peek::after { content: " \\1F50D"; font-size: 0.72em; opacity: 0.7; }',
      // modal
      '#peek-modal {',
      '  position: fixed; inset: 0; z-index: 10600; display: none;',
      '  align-items: center; justify-content: center;',
      '  padding: 4vh 4vw; background: rgba(0,0,0,0.6); box-sizing: border-box;',
      '}',
      '#peek-modal.peek-open { display: flex; }',
      '#peek-panel {',
      '  position: relative; width: min(1100px, 94vw);',
      '  background: #fff; border-radius: 10px;',
      '  padding: 30px 18px 16px; box-sizing: border-box;',
      '  box-shadow: 0 18px 56px rgba(0,0,0,0.4);',
      '}',
      // one line, so the back button appearing never shifts the frame down
      '#peek-source {',
      '  font-size: 0.95rem; color: #2980b9; font-weight: bold;',
      '  margin: 0 44px 10px 4px; min-height: 1.2em;',
      '  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;',
      '}',
      '#peek-modal.peek-away #peek-source { margin-right: 260px; }',
      // back to the linked slide: shown once the student has paged away
      '#peek-home {',
      '  position: absolute; top: 12px; right: 60px; height: 34px;',
      '  display: none; align-items: center; gap: 6px; padding: 0 14px;',
      '  border: 1px solid #b9d8ef; border-radius: 17px;',
      '  background: #eaf4fb; color: #2980b9; cursor: pointer;',
      '  font: inherit; font-size: 0.85rem; font-weight: bold;',
      '  transition: background 0.15s ease, color 0.15s ease;',
      '}',
      '#peek-modal.peek-away #peek-home { display: inline-flex; }',
      '#peek-home:hover, #peek-home:focus { background: #2980b9; color: #fff; }',
      '#peek-home svg { width: 16px; height: 16px; display: block; pointer-events: none; }',
      // prominent, obviously-clickable close button
      '#peek-close {',
      '  position: absolute; top: 10px; right: 12px; width: 38px; height: 38px;',
      '  border: none; border-radius: 50%; background: rgba(0,0,0,0.07);',
      '  font-size: 26px; line-height: 38px; text-align: center;',
      '  color: #555; cursor: pointer; padding: 0; z-index: 2;',
      '  transition: background 0.15s ease, color 0.15s ease;',
      '}',
      '#peek-close:hover, #peek-close:focus { background: #e74c3c; color: #fff; }',
      '#peek-frame-wrap { position: relative; width: 100%; text-align: center; }',
      '#peek-frame {',
      '  width: 100%; height: 60vh; border: 0; display: inline-block;',
      '  background: #fff; border-radius: 6px;',
      '}',
      '#peek-loading {',
      '  position: absolute; inset: 0; display: flex;',
      '  align-items: center; justify-content: center;',
      '  color: #888; font-size: 1.1rem; background: #fff; border-radius: 6px;',
      '}',
      '#peek-hint { margin-top: 10px; font-size: 0.82rem; color: #aaa; text-align: right; }'
    ].join('\n');

    var revealKbPrev = null;
    var activeFrame = null;      // the currently-open peek iframe
    var frameAspect = null;      // {w,h} reported by the frame's `ready`
    var pendingTimer = null;     // stale-frame fallback (frame never announces)
    var openSeq = 0;             // invalidates async work of a closed/reopened peek

    function injectStyle() {
      if (document.getElementById('peek-ui-style')) return;
      var st = document.createElement('style');
      st.id = 'peek-ui-style';
      st.textContent = STYLE;
      document.head.appendChild(st);
    }

    // Disable the underlying (host) deck's keyboard nav while the peek is open,
    // so arrow keys don't move the deck behind the modal. Mirrors search-ui.js.
    function setRevealKeyboard(active) {
      try {
        if (!window.Reveal || !Reveal.configure) return;
        if (!active) {
          if (revealKbPrev === null && Reveal.getConfig) revealKbPrev = Reveal.getConfig().keyboard;
          Reveal.configure({ keyboard: false });
        } else {
          Reveal.configure({ keyboard: revealKbPrev === null ? true : revealKbPrev });
          revealKbPrev = null;
        }
      } catch (e) {}
    }

    function isOpen() {
      var modal = document.getElementById('peek-modal');
      return !!(modal && modal.classList.contains('peek-open'));
    }

    // whether the peeked deck is off the linked slide (shows the back button)
    function setAway(away) {
      var modal = document.getElementById('peek-modal');
      if (modal) modal.classList.toggle('peek-away', !!away);
    }

    function postToFrame(msg) {
      try {
        if (!activeFrame || !activeFrame.contentWindow) return;
        msg.channel = CHANNEL;
        activeFrame.contentWindow.postMessage(msg, '*');
      } catch (e) {}
    }

    // keys go to whichever document has the focus; the peeked deck needs it
    // for its arrow keys and slide list
    function focusFrame() {
      try { if (activeFrame) activeFrame.focus(); } catch (e) {}
    }

    function backToLinkedSlide() {
      postToFrame({ type: 'home' });
      focusFrame();
    }

    // arrow keys pressed while the host page has the focus (e.g. after a click
    // on the modal's header): which way to move the peeked deck
    function navDirection(e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return null;
      var k = e.key;
      if (k === 'ArrowRight' || k === 'ArrowDown' || k === 'PageDown' ||
          k === ' ' || k === 'Spacebar') return 'next';
      if (k === 'ArrowLeft' || k === 'ArrowUp' || k === 'PageUp') return 'prev';
      return null;
    }

    function closePeek() {
      openSeq++;
      var modal = document.getElementById('peek-modal');
      if (modal) modal.classList.remove('peek-open');
      setAway(false);
      if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
      activeFrame = null;
      frameAspect = null;
      // drop the iframe so its deck stops running (timers, plotly, audio…)
      var wrap = document.getElementById('peek-frame-wrap');
      if (wrap) wrap.innerHTML = '<div id="peek-loading">' + T.loading + '</div>';
      setRevealKeyboard(true);
    }

    function ensureModal() {
      var modal = document.getElementById('peek-modal');
      if (modal) return modal;
      modal = document.createElement('div');
      modal.id = 'peek-modal';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.innerHTML =
        '<div id="peek-panel">' +
        '<button id="peek-close" type="button" aria-label="' + T.closeLabel + '" title="' + T.closeTitle + '">×</button>' +
        // an SVG arrow, not the ↩ glyph, which some platforms draw as emoji
        '<button id="peek-home" type="button" title="' + T.homeTitle + '">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" ' +
        'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M9 14 4 9l5-5"></path><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"></path></svg>' +
        '<span>' + T.home + '</span></button>' +
        '<div id="peek-source"></div>' +
        '<div id="peek-frame-wrap"><div id="peek-loading">' + T.loading + '</div></div>' +
        '<div id="peek-hint">' + T.hint + '</div>' +
        '</div>';
      document.body.appendChild(modal);
      // backdrop click closes
      modal.addEventListener('click', function (e) { if (e.target === modal) closePeek(); });
      var btn = document.getElementById('peek-close');
      if (btn) btn.addEventListener('click', closePeek);
      var home = document.getElementById('peek-home');
      if (home) home.addEventListener('click', backToLinkedSlide);
      return modal;
    }

    // The peeked deck's authored size (from its `ready` message when available,
    // else the host deck's config); the frame is sized to this aspect so
    // Reveal's own scaling reproduces the on-screen proportions.
    function deckSize() {
      if (frameAspect) return frameAspect;
      var w = DECK_W, h = DECK_H;
      try {
        if (window.Reveal && Reveal.getConfig) {
          var c = Reveal.getConfig();
          if (typeof c.width === 'number' && c.width > 0) w = c.width;
          if (typeof c.height === 'number' && c.height > 0) h = c.height;
        }
      } catch (e) {}
      return { w: w, h: h };
    }

    // Size the frame to the deck aspect, capped so it always fits the viewport.
    function sizeFrame(frame) {
      try {
        var wrap = document.getElementById('peek-frame-wrap');
        if (!wrap || !frame) return;
        var ds = deckSize();
        var availW = wrap.clientWidth;
        var availH = window.innerHeight * 0.78;  // leave room for source line + hint
        var W = availW, H = availW * ds.h / ds.w;
        if (H > availH) { H = availH; W = H * ds.w / ds.h; }
        frame.style.width = Math.round(W) + 'px';
        frame.style.height = Math.round(H) + 'px';
      } catch (e) {}
    }

    function removeLoading() {
      var loading = document.getElementById('peek-loading');
      if (loading && loading.parentNode) loading.parentNode.removeChild(loading);
    }

    // Everything frame-related arrives over postMessage (see header comment).
    window.addEventListener('message', function (e) {
      try {
        var d = e.data;
        if (!d || d.channel !== CHANNEL) return;
        if (!activeFrame || e.source !== activeFrame.contentWindow) return;
        if (d.type === 'close') { closePeek(); return; }
        if (d.type === 'slide') { setAway(d.away); return; }
        if (d.type !== 'ready') return;
        if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
        if (typeof d.width === 'number' && d.width > 0 &&
            typeof d.height === 'number' && d.height > 0) {
          frameAspect = { w: d.width, h: d.height };
          sizeFrame(activeFrame);
        }
        var source = document.getElementById('peek-source');
        if (source && d.title) source.textContent = T.from + d.title;
        removeLoading();
        focusFrame();
      } catch (e2) {}
    });

    function openPeek(page, frag) {
      var modal = ensureModal();
      var wrap = document.getElementById('peek-frame-wrap');
      var source = document.getElementById('peek-source');
      if (source) source.textContent = '';
      if (wrap) wrap.innerHTML = '<div id="peek-loading">' + T.loading + '</div>';
      setRevealKeyboard(false);
      setAway(false);
      frameAspect = null;
      modal.classList.add('peek-open');
      var seq = ++openSeq;

      // same-page peek (no page part) targets the current document, which
      // obviously exists; a cross-deck target may not (not rendered yet in the
      // editor preview, or a broken link on the published site), so probe it
      // first and say so honestly instead of framing a 404 page
      var base = page || window.location.href.split('#')[0];
      if (!page || typeof fetch !== 'function') { attachPeekFrame(base, frag); return; }
      fetch(base, { method: 'HEAD' }).then(function (res) {
        if (seq !== openSeq) return;                     // closed / reopened meanwhile
        if (res.ok) { attachPeekFrame(base, frag); return; }
        var w = document.getElementById('peek-frame-wrap');
        if (w) w.innerHTML = '<div id="peek-loading">' + T.missing + '</div>';
      }).catch(function () {
        // probe failure (offline, file://) proves nothing: keep the old behavior
        if (seq === openSeq) attachPeekFrame(base, frag);
      });
    }

    function attachPeekFrame(base, frag) {
      // build a fresh iframe each time (clean state, stops the old deck)
      var wrap = document.getElementById('peek-frame-wrap');
      var frame = document.createElement('iframe');
      frame.id = 'peek-frame';
      frame.setAttribute('title', T.frameTitle);
      frame.src = base + (base.indexOf('?') >= 0 ? '&' : '?') +
        EMBED_PARAM + '=1&' + SLIDE_PARAM + '=' + encodeURIComponent(frag) + '#/' + frag;
      frame.addEventListener('load', function () {
        // a target rendered with an old kit never announces `ready`; drop the
        // loader after a grace period so the slide still shows (untuned)
        if (frame !== activeFrame) return;
        if (pendingTimer) clearTimeout(pendingTimer);
        pendingTimer = setTimeout(function () {
          if (frame === activeFrame) removeLoading();
        }, 3000);
      });
      activeFrame = frame;
      if (wrap) {
        wrap.appendChild(frame);
        sizeFrame(frame);
      }
    }

    // keep the frame fitted to the viewport on resize
    window.addEventListener('resize', function () {
      if (!isOpen()) return;
      var frame = document.getElementById('peek-frame');
      if (frame) sizeFrame(frame);
    });

    // Intercept clicks on a.peek in the capture phase so neither the browser's
    // default navigation nor revealjs ever acts on the link.
    document.addEventListener('click', function (e) {
      try {
        var a = e.target && e.target.closest ? e.target.closest('a.peek') : null;
        if (!a) return;
        e.preventDefault();
        e.stopPropagation();
        var href = a.getAttribute('href') || '';
        var hashIdx = href.indexOf('#');
        if (hashIdx < 0) return;
        var page = href.slice(0, hashIdx);
        var frag = href.slice(hashIdx + 1).replace(/^\//, '');  // tolerate #/id form
        openPeek(page, frag);
      } catch (e2) {}
    }, true);

    // Keys that reach the host page while the peek is open (capture + stop so
    // revealjs/search don't also react): Esc closes the peek, and arrow keys
    // move the peeked deck, which then takes the focus for the keys after.
    // Keys on a focused button are left alone (Space/Enter press it).
    document.addEventListener('keydown', function (e) {
      try {
        if (!isOpen()) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopImmediatePropagation();
          closePeek();
          return;
        }
        var dir = navDirection(e);
        if (!dir || (e.target && e.target.closest && e.target.closest('button'))) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        postToFrame({ type: 'nav', dir: dir });
        focusFrame();
      } catch (e2) {}
    }, true);

    function setup() { try { injectStyle(); } catch (e) {} }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup);
    else setup();
  } catch (e) {}
})();
