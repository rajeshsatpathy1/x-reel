// Runs in X's own page context (MAIN world) so it can use X's web app.
//
// X's web app already contains the phone's immersive video feed: open one
// video and it keeps serving X's recommended videos ("ImmersiveMedia"). On the
// web it's hidden behind two feature switches and only allowed on screens
// narrower than 800px. This script:
//   1. turns those switches on through X's own built-in override slot,
//   2. briefly reports a narrow screen while the viewer opens,
//   3. opens /<user>/status/<id>/mediaviewer for the video you're looking at,
//   4. asks the viewer to load its recommendations, and
//   5. adds desktop behaviour on top: wheel / keyboard shortcuts, controls that
//      appear on mouse move, a settings menu (speed + quality), auto-next and
//      full screen. Speed and quality go through X's own video player API.
// It never reads or sends any credentials: X's app does its own requests.
(() => {
  if (window.__xasFeedLoaded) return;
  window.__xasFeedLoaded = true;

  const FLAGS = {
    explore_relaunch_enable_immersive_web: true,
    explore_relaunch_enable_video_carousels_immersive_viewer: true,
  };
  const SET_OVERRIDES = "rweb/featureSwitch/SET_CUSTOM_OVERRIDES";
  const VIEWER_SEL = '[data-testid="vss-scroll-view"]';
  const UI_SEL = '[data-testid^="immersive-tweet-ui-content-container-"]'; // X's controls (only in DOM when shown)
  const TAP_SEL = '[data-testid^="immersive-video-controls-"]';            // X's tap layer: toggles controls
  const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const inViewerRoute = () => /\/mediaviewer/i.test(location.pathname);

  // ---- preferences (kept in this site's localStorage) --------------------
  const PREF_KEY = "xas-video-prefs";
  const prefs = { speed: 1, quality: "auto" };
  try { Object.assign(prefs, JSON.parse(localStorage.getItem(PREF_KEY) || "{}")); } catch {}
  const savePrefs = () => localStorage.setItem(PREF_KEY, JSON.stringify(prefs));

  // ---- screen-width shim (only narrows while the viewer is opening) ------
  const screenDesc = Object.getOwnPropertyDescriptor(Screen.prototype, "width");
  let narrowScreen = false;
  if (screenDesc && screenDesc.get) {
    Object.defineProperty(Screen.prototype, "width", {
      configurable: true,
      enumerable: screenDesc.enumerable,
      get() {
        const w = screenDesc.get.call(this);
        return narrowScreen ? Math.min(w, 799) : w;
      },
    });
  }
  // X re-reads screen size on visualViewport resize.
  const refreshDims = () => (window.visualViewport || window).dispatchEvent(new Event("resize"));

  // ---- talking to X's app -----------------------------------------------
  let store = null;
  function findStore() {
    if (store) return store;
    const root = document.getElementById("react-root");
    if (!root) return null;
    const key = Object.keys(root).find((k) => k.startsWith("__reactContainer"));
    const stack = key ? [root[key]] : [];
    for (let n = 0; stack.length && n < 50000; n++) {
      const f = stack.pop();
      if (!f) continue;
      const p = f.memoizedProps;
      if (p && p.store && typeof p.store.getState === "function" && typeof p.store.dispatch === "function") {
        return (store = p.store);
      }
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
    }
    return null;
  }

  function enableFlags() {
    const s = findStore();
    if (!s) throw new Error("X's app isn't ready yet");
    const cur = s.getState().featureSwitch?.customOverrides || {};
    if (Object.keys(FLAGS).every((k) => cur[k] === FLAGS[k])) return;
    s.dispatch({ type: SET_OVERRIDES, payload: { ...cur, ...FLAGS } });
  }

  // Client-side navigation through X's router (no page reload).
  function navigate(url) {
    history.pushState({}, "", url);
    dispatchEvent(new PopStateEvent("popstate", { state: {} }));
  }

  // Walk up React's tree from a DOM node to find props matching `pred`.
  function findProps(el, pred, max = 90) {
    const key = el && Object.keys(el).find((k) => k.startsWith("__reactFiber"));
    for (let f = key ? el[key] : null, d = 0; f && d < max; f = f.return, d++) {
      if (f.memoizedProps && pred(f.memoizedProps)) return f.memoizedProps;
    }
    return null;
  }

  async function waitFor(fn, timeout) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(100);
    }
    return null;
  }

  // ---- picking the starting video ---------------------------------------
  // The post's own address, taken from any link to it (time stamp, /analytics,
  // /photo/1 …). Some posts (e.g. promoted ones) have no plain permalink.
  function permalinkOf(article) {
    const hrefs = [...article.querySelectorAll('a[href*="/status/"]')].map((a) => a.getAttribute("href"));
    const plain = hrefs.find((h) => /^\/\w+\/status\/\d+$/.test(h));
    if (plain) return plain;
    for (const h of hrefs) {
      const m = h && h.match(/^\/(\w+)\/status\/(\d+)/);
      if (m) return `/${m[1]}/status/${m[2]}`;
    }
    return null;
  }

  function startingPermalink() {
    const m = location.pathname.match(/^\/(\w+)\/status\/(\d+)/);
    if (m && document.querySelector("article video")) return `/${m[1]}/status/${m[2]}`;
    const mid = innerHeight / 2;
    let best = null, bd = Infinity;
    for (const v of document.querySelectorAll("article video")) {
      const r = v.getBoundingClientRect();
      if (r.height < 50) continue;
      const d = Math.abs(r.top + r.height / 2 - mid);
      if (d < bd) { bd = d; best = v; }
    }
    return best ? permalinkOf(best.closest("article")) : null;
  }

  // ---- state --------------------------------------------------------------
  const st = { active: false, opening: false, wheelLock: 0, ui: null, menuOpen: false, hideTimer: null, lastTarget: null, fromFs: false };
  const cfg = { fsOpensFeed: true }; // set by content.js from the popup's switch

  function emit(extra = {}) {
    document.dispatchEvent(new CustomEvent("xas:feed-state", {
      detail: JSON.stringify({ active: st.active, opening: st.opening, ...extra }),
    }));
  }

  // ---- the current video and X's player API for it -----------------------
  const viewer = () => (st.active ? document.querySelector(VIEWER_SEL) : null);

  function currentItem() {
    const sv = viewer();
    if (!sv || !sv.firstElementChild) return null;
    const mid = innerHeight / 2;
    return [...sv.firstElementChild.children].find((c) => {
      const r = c.getBoundingClientRect();
      return r.top <= mid && r.bottom >= mid;
    }) || null;
  }
  const currentVideo = () => currentItem()?.querySelector("video") || null;

  function playerApi(item) {
    const vc = item && item.querySelector('[data-testid="videoComponent"]');
    const p = vc && findProps(vc, (p) => p.videoPlayerApi && typeof p.videoPlayerApi.setQualityLevel === "function", 80);
    return p ? p.videoPlayerApi : null;
  }
  const levelsOf = (api) => api?.video?.hlsJs?.levels || [];
  const heightLabel = (l) => Math.min(l.width, l.height) + "p"; // "720p" style, also for vertical video

  // Apply the saved speed + quality to the current video (once per video).
  function applyPrefs() {
    const item = currentItem();
    const api = playerApi(item);
    if (!api) return;
    const key = prefs.speed + "|" + prefs.quality;
    if (api.__xasApplied === key) return;
    if (prefs.quality !== "auto" && !levelsOf(api).length) return; // levels not loaded yet: retry later
    api.setPlaybackRate(prefs.speed);
    api.setQualityLevel(qualityIndex(api));
    api.__xasApplied = key;
  }

  // Highest level at or below the preferred height (or the lowest one).
  function qualityIndex(api) {
    if (prefs.quality === "auto") return -1;
    const ls = levelsOf(api);
    let best = -1, bh = -1, low = 0;
    ls.forEach((l, i) => {
      const h = Math.min(l.width, l.height);
      if (h <= prefs.quality && h > bh) { bh = h; best = i; }
      if (h < Math.min(ls[low].width, ls[low].height)) low = i;
    });
    return best >= 0 ? best : low;
  }

  // ---- X's controls: show on mouse move, hide when idle -------------------
  const hasControls = (item) => !!item?.querySelector(UI_SEL);
  const toggleControls = (item) => item?.querySelector(TAP_SEL)?.click();
  function showControls() {
    const item = currentItem();
    if (item && !hasControls(item)) toggleControls(item);
    if (st.ui) st.ui.classList.remove("idle");
  }
  function scheduleHide() {
    clearTimeout(st.hideTimer);
    st.hideTimer = setTimeout(() => {
      if (!st.active) return; // feed closed: stop the loop
      const item = currentItem(), v = item?.querySelector("video");
      const overControls = st.lastTarget?.closest?.(UI_SEL + ", #xas-feed-ui");
      if (!item || st.menuOpen || overControls || (v && v.paused)) return scheduleHide();
      if (hasControls(item)) toggleControls(item);
      if (st.ui) st.ui.classList.add("idle");
    }, 3000);
  }
  window.addEventListener("mousemove", (e) => {
    if (!viewer()) return;
    st.lastTarget = e.target;
    showControls();
    scheduleHide();
  }, { passive: true });

  // Click one of X's own buttons in the current video (revealing controls first).
  function clickX(selector) {
    const item = currentItem();
    if (!item) return false;
    showControls();
    scheduleHide();
    const b = item.querySelector(selector);
    if (b) { b.click(); return true; }
    return false;
  }

  // ---- our UI: settings (speed, quality, shortcuts) + full screen --------
  const CSS = `
    #xas-feed-ui { position:fixed; top:14px; right:18px; z-index:2147483647; display:flex; gap:8px;
      font:600 14px/1.3 system-ui,-apple-system,"Segoe UI",sans-serif; color:#fff; transition:opacity .25s; }
    #xas-feed-ui.idle { opacity:0; }
    #xas-feed-ui.idle:hover { opacity:1; }
    #xas-feed-ui > button { background:rgba(0,0,0,.6); color:#fff; border:1px solid rgba(255,255,255,.25);
      border-radius:999px; height:38px; padding:0 14px; font:inherit; cursor:pointer; }
    #xas-feed-ui > button:hover { background:rgba(40,40,40,.85); }
    #xas-feed-ui .menu { position:absolute; top:46px; right:0; width:270px; background:rgba(15,20,25,.97);
      border:1px solid rgba(255,255,255,.15); border-radius:14px; padding:12px; display:none;
      box-shadow:0 8px 28px rgba(0,0,0,.5); }
    #xas-feed-ui .menu.open { display:block; }
    #xas-feed-ui h4 { margin:4px 0 8px; font-size:12px; text-transform:uppercase; letter-spacing:.05em; color:#8b98a5; }
    #xas-feed-ui .row { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:12px; }
    #xas-feed-ui .row button { flex:1 0 auto; background:#273340; color:#fff; border:0; border-radius:8px;
      padding:7px 9px; font:inherit; font-weight:600; cursor:pointer; }
    #xas-feed-ui .row button:hover { background:#384b5c; }
    #xas-feed-ui .row button.on { background:#1d9bf0; }
    #xas-feed-ui .keys { font-weight:400; font-size:12.5px; color:#c9d1d9; display:grid;
      grid-template-columns:auto 1fr; gap:3px 10px; }
    #xas-feed-ui kbd { font:600 11.5px ui-monospace,Consolas,monospace; background:#273340; border-radius:4px;
      padding:1px 5px; color:#fff; white-space:nowrap; }
    #xas-flash { position:fixed; left:50%; top:50%; transform:translate(-50%,-50%); z-index:2147483647;
      background:rgba(0,0,0,.7); color:#fff; font:700 20px system-ui,sans-serif; padding:12px 20px;
      border-radius:12px; pointer-events:none; opacity:0; transition:opacity .2s; }
    #xas-flash.on { opacity:1; }
  `;
  const KEYS = [
    ["↓ / J / scroll", "Next video"], ["↑ / scroll", "Previous video"],
    ["Space / K", "Play / pause"], ["← / →", "Back / forward 5 s"], ["0–9", "Jump to 0–90%"],
    ["M", "Mute"], ["C", "Captions"], ["< / >", "Slower / faster"], ["F", "Full screen"],
    ["L", "Like"], ["B", "Bookmark"], ["R", "Reply"], ["T", "Repost"], ["S", "Share"],
    ["?", "This menu"], ["Esc", "Close feed"],
  ];

  let flashEl = null, flashTimer = null;
  function flash(text) {
    if (!flashEl) {
      flashEl = document.createElement("div");
      flashEl.id = "xas-flash";
      document.documentElement.appendChild(flashEl);
    }
    flashEl.textContent = text;
    flashEl.classList.add("on");
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => flashEl.classList.remove("on"), 900);
  }

  function buildUI() {
    if (st.ui) return st.ui;
    const style = document.createElement("style");
    style.textContent = CSS;
    document.documentElement.appendChild(style);
    const ui = document.createElement("div");
    ui.id = "xas-feed-ui";
    ui.innerHTML = `
      <button data-a="settings" title="Settings (?)">⚙ Settings</button>
      <button data-a="fs" title="Full screen (F)">⛶ Full screen</button>
      <div class="menu">
        <h4>Playback speed</h4><div class="row" data-f="speed"></div>
        <h4>Video quality</h4><div class="row" data-f="quality"></div>
        <h4>Keyboard shortcuts</h4><div class="keys">${KEYS.map(([k, d]) => `<kbd>${k}</kbd><span>${d}</span>`).join("")}</div>
      </div>`;
    ui.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.a === "settings") toggleMenu();
      else if (b.dataset.a === "fs") goFullscreen();
      else if (b.dataset.speed) setSpeed(Number(b.dataset.speed));
      else if (b.dataset.q) setQuality(b.dataset.q === "auto" ? "auto" : Number(b.dataset.q));
    });
    document.documentElement.appendChild(ui);
    st.ui = ui;
    return ui;
  }

  function renderMenu() {
    if (!st.ui) return;
    // Only touch the DOM when the markup changes: replacing buttons mid-click
    // would swallow the click (this runs every 500 ms while the menu is open).
    const set = (sel, html) => { const el = st.ui.querySelector(sel); if (el.innerHTML !== html) el.innerHTML = html; };
    set('[data-f="speed"]', SPEEDS
      .map((s) => `<button data-speed="${s}" class="${s === prefs.speed ? "on" : ""}">${s}×</button>`).join(""));
    const api = playerApi(currentItem());
    const ls = levelsOf(api);
    const hls = api?.video?.hlsJs;
    const playing = hls && hls.levels[hls.currentLevel];
    const heights = [...new Set(ls.map((l) => Math.min(l.width, l.height)))].sort((a, b) => b - a);
    set('[data-f="quality"]',
      `<button data-q="auto" class="${prefs.quality === "auto" ? "on" : ""}">Auto${prefs.quality === "auto" && playing ? " (" + heightLabel(playing) + ")" : ""}</button>` +
      (heights.length
        ? heights.map((h) => `<button data-q="${h}" class="${prefs.quality === h ? "on" : ""}">${h}p</button>`).join("")
        : `<span style="color:#8b98a5;font-weight:400">Loading…</span>`));
  }

  function toggleMenu(force) {
    st.menuOpen = force ?? !st.menuOpen;
    if (st.menuOpen) renderMenu();
    st.ui?.querySelector(".menu").classList.toggle("open", st.menuOpen);
    if (st.menuOpen) showControls();
  }

  function setSpeed(s) {
    prefs.speed = Math.min(2, Math.max(0.25, s));
    savePrefs();
    applyPrefs();
    renderMenu();
    flash(prefs.speed + "×");
  }

  function setQuality(q) {
    prefs.quality = q;
    savePrefs();
    applyPrefs();
    renderMenu();
    flash(q === "auto" ? "Quality: Auto" : "Quality: " + q + "p");
  }

  function showUI(on) {
    buildUI().style.display = on ? "" : "none";
    if (!on) toggleMenu(false);
    st.ui.querySelector('[data-a="fs"]').style.display = document.fullscreenElement ? "none" : "";
  }

  function goFullscreen() {
    if (document.fullscreenElement) return;
    document.documentElement.requestFullscreen().catch(() => {});
  }

  // ---- open / close ------------------------------------------------------
  let startUrl = null;
  async function open(startLink) {
    if (st.active || st.opening) return;
    st.opening = true;
    startUrl = null;
    emit();
    try {
      enableFlags();
      let link = startLink || startingPermalink();
      for (let i = 0; !link && i < 12; i++) { // no video on screen: look further down
        scrollBy(0, innerHeight);
        await sleep(700);
        link = startingPermalink();
      }
      if (!link) throw new Error("No video found on this page");

      startUrl = location.href;
      narrowScreen = true;
      refreshDims();
      navigate(link + "/mediaviewer");
      const sv = await waitFor(() => inViewerRoute() && document.querySelector(VIEWER_SEL), 7000);
      await sleep(400); // let the viewer finish its first-mount screen check
      narrowScreen = false;
      refreshDims();
      if (!sv) throw new Error("X's video viewer didn't open");

      st.active = true;
      // On desktop the viewer doesn't request its recommendations by itself:
      // trigger the timeline's own initial load.
      await sleep(600);
      const list = sv.firstElementChild;
      if (!list || list.children.length <= 1) {
        const props = findProps(sv, (p) => typeof p.fetchInitial === "function");
        if (props) props.fetchInitial();
      }
      showUI(true);
      showControls();
      scheduleHide();
      emit({ opened: true });
    } catch (e) {
      narrowScreen = false;
      refreshDims();
      st.active = false;
      if (startUrl && location.href !== startUrl) history.back(); // don't strand the user
      if (st.fromFs && document.fullscreenElement) document.exitFullscreen().catch(() => {});
      st.fromFs = false;
      emit({ error: String(e && e.message || e) });
    } finally {
      st.opening = false;
      emit();
    }
  }

  function close() {
    if (!st.active) return;
    st.active = false;
    st.fromFs = false;
    clearTimeout(st.hideTimer);
    showUI(false);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (inViewerRoute()) history.back();
    emit();
  }

  // Keep things in step: leaving via X's own back button, per-video prefs.
  setInterval(() => {
    if (st.active && !inViewerRoute()) {
      st.active = false;
      st.fromFs = false;
      showUI(false);
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      emit();
      return;
    }
    if (st.active) {
      applyPrefs();
      if (st.menuOpen) renderMenu();
    }
  }, 500);
  document.addEventListener("fullscreenchange", () => {
    if (!st.active) return;
    // Opened from a video's full-screen button: leaving full screen (Esc)
    // returns to the timeline, like exiting a normal full-screen video.
    if (!document.fullscreenElement && st.fromFs) close();
    else showUI(true);
  });

  // X's own full-screen button on a timeline video → open the feed in full
  // screen, starting from that video. (Trusted click = allowed to go full screen.)
  window.addEventListener("click", (e) => {
    if (!e.isTrusted || st.active || st.opening || !cfg.fsOpensFeed) return;
    const btn = e.target.closest?.('[aria-label="Full screen"]');
    if (!btn || !btn.closest('[data-testid="videoPlayer"]')) return;
    const art = btn.closest("article");
    const link = art && permalinkOf(art);
    if (!link) return; // not a post we can open: keep X's normal full screen
    e.preventDefault();
    e.stopImmediatePropagation();
    st.fromFs = true;
    goFullscreen();
    open(link);
  }, true);

  // ---- navigation inside the viewer ------------------------------------
  function step(dir) {
    const sv = viewer();
    if (!sv) return;
    const h = sv.clientHeight || innerHeight;
    const idx = Math.round(sv.scrollTop / h) + dir;
    // scrollTo() is ignored on X's snap list; setting scrollTop works.
    sv.scrollTop = Math.max(0, idx) * h;
  }

  function togglePlay() {
    const item = currentItem(), v = item?.querySelector("video");
    if (!v) return;
    const wasPaused = v.paused;
    // Prefer X's own button so its UI stays in sync; fall back to its API.
    if (!clickX('[aria-label="Pause"], [aria-label="Play"]')) {
      const api = playerApi(item);
      wasPaused ? (api ? api.play() : v.play()) : (api ? api.pause() : v.pause());
    }
    flash(wasPaused ? "▶" : "❚❚");
  }

  let userSeekAt = 0; // our own seeks must not look like a loop restart
  function seekBy(sec) {
    userSeekAt = performance.now();
    const v = currentVideo();
    if (!v || !isFinite(v.duration)) return;
    v.currentTime = Math.min(v.duration - 0.1, Math.max(0, v.currentTime + sec));
    flash((sec > 0 ? "+" : "−") + Math.abs(sec) + " s");
  }

  // Desktop behaviour: clicking the video plays/pauses (X's tap layer would
  // only toggle the controls). Our own programmatic clicks are untrusted and
  // pass through.
  window.addEventListener("pointerdown", (e) => {
    if (viewer() && e.target.closest?.('[aria-label="Scrubber"], [role="slider"]')) userSeekAt = performance.now();
  }, true);

  window.addEventListener("click", (e) => {
    if (!e.isTrusted || !viewer() || !e.target.closest?.(TAP_SEL)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (st.menuOpen) return toggleMenu(false);
    togglePlay();
  }, true);

  // True when the event is inside one of X's dialogs/menus opened over the
  // feed (reply box, share menu …), or our own settings menu.
  function inOverlay(target) {
    if (target.closest?.("#xas-feed-ui .menu")) return true;
    const d = target.closest?.('[role="dialog"], [role="menu"]');
    return !!d && !d.querySelector(VIEWER_SEL);
  }

  window.addEventListener("wheel", (e) => {
    if (!viewer() || inOverlay(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    const now = performance.now();
    if (now < st.wheelLock) { st.wheelLock = now + 200; return; } // swallow trackpad inertia
    if (Math.abs(e.deltaY) < 15) return;
    st.wheelLock = now + 650;
    step(e.deltaY > 0 ? 1 : -1);
  }, { capture: true, passive: false });

  window.addEventListener("keydown", (e) => {
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]')) return; // replying
    if (inOverlay(t)) return; // let X's own menus/dialogs handle their keys (incl. Esc)

    // (If the fallback reel from content.js is open, let it handle Alt+V.)
    if (e.altKey && e.code === "KeyV" && !e.ctrlKey && !e.metaKey &&
        !document.documentElement.classList.contains("xas-reel")) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (st.active) close();
      else { goFullscreen(); open(); } // full screen must start inside the key press
      return;
    }
    if (!viewer() || e.altKey || e.ctrlKey || e.metaKey) return;

    let k = e.key;
    // Shift + . / , → > / < whatever the keyboard layout reports.
    if (e.shiftKey && e.code === "Period") k = ">";
    if (e.shiftKey && e.code === "Comma") k = "<";
    let act = null;
    if (/^[0-9]$/.test(k)) {
      act = () => { const v = currentVideo(); userSeekAt = performance.now(); if (v && isFinite(v.duration)) { v.currentTime = v.duration * Number(k) / 10; flash(k + "0%"); } };
    } else {
      act = {
        ArrowDown: () => step(1), PageDown: () => step(1), j: () => step(1), J: () => step(1),
        ArrowUp: () => step(-1), PageUp: () => step(-1),
        " ": togglePlay, k: togglePlay, K: togglePlay,
        ArrowLeft: () => seekBy(-5), ArrowRight: () => seekBy(5),
        m: () => { const wasMuted = currentVideo()?.muted; if (clickX('[data-testid^="immersive-tweet-mute-button-"]')) flash(wasMuted ? "Sound on" : "Muted"); },
        c: () => { clickX('[data-testid^="immersive-tweet-closed-captioning-button-"]') || playerApi(currentItem())?.toggleCaptions(); flash("Captions"); },
        "<": () => setSpeed([...SPEEDS].reverse().find((s) => s < prefs.speed) ?? SPEEDS[0]),
        ">": () => setSpeed(SPEEDS.find((s) => s > prefs.speed) ?? SPEEDS[SPEEDS.length - 1]),
        f: () => (document.fullscreenElement ? document.exitFullscreen() : goFullscreen()),
        l: () => { if (clickX('[data-testid="like"], [data-testid="unlike"]')) flash("♥"); },
        b: () => { if (clickX('[data-testid="bookmark"], [data-testid="removeBookmark"]')) flash("Bookmark"); },
        r: () => clickX('[data-testid="reply"]'),
        t: () => clickX('[data-testid="retweet"], [data-testid="unretweet"]'),
        s: () => clickX('[aria-label="Share post"]'),
        "?": () => toggleMenu(),
        Escape: () => { if (st.menuOpen) toggleMenu(false); else if (!document.fullscreenElement) close(); },
      }[k];
    }
    if (act) {
      e.preventDefault();
      e.stopImmediatePropagation();
      act();
    }
  }, true);

  // ---- auto-next when a video finishes -----------------------------------
  const lastTime = new WeakMap();
  const isCurrent = (v) => v === currentVideo();
  document.addEventListener("ended", (e) => {
    if (e.target instanceof HTMLVideoElement && viewer() && isCurrent(e.target)) step(1);
  }, true);
  document.addEventListener("timeupdate", (e) => {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement) || !viewer() || !isFinite(v.duration) || v.duration < 1) return;
    // X loops these by seeking back to 0: a jump from the end to the start
    // during continuous playback (previous sample < 1 s old) = done.
    const now = performance.now(), prev = lastTime.get(v);
    lastTime.set(v, { t: v.currentTime, at: now });
    if (prev && now - prev.at < 1000 && prev.t >= v.duration - 1 && v.currentTime < 1 &&
        isCurrent(v) && now - userSeekAt > 1500) step(1);
  }, true);

  // ---- commands from the extension (content.js) --------------------------
  document.addEventListener("xas:feed", (e) => {
    let cmd = {};
    try { cmd = JSON.parse(e.detail); } catch {}
    if (cmd.action === "open") open();
    else if (cmd.action === "close") close();
    else if (cmd.action === "toggle") st.active ? close() : open();
    else if (cmd.action === "status") emit();
    else if (cmd.action === "config") Object.assign(cfg, cmd.cfg || {});
  });
})();
