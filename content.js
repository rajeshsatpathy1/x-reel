(() => {
  if (window.__xAutoScrollLoaded) return;
  window.__xAutoScrollLoaded = true;

  // =====================================================================
  // Shared helpers
  // =====================================================================
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isTyping = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

  let toastEl = null, toastTimer = null;
  function toast(text) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      Object.assign(toastEl.style, {
        position: "fixed", bottom: "24px", left: "50%", transform: "translateX(-50%)",
        background: "rgba(29,155,240,.95)", color: "#fff", padding: "8px 16px",
        borderRadius: "999px", font: "600 14px system-ui, sans-serif", zIndex: 2147483647,
        pointerEvents: "none", transition: "opacity .2s", opacity: "0", visibility: "visible"
      });
      document.documentElement.appendChild(toastEl);
    }
    toastEl.textContent = text;
    toastEl.style.opacity = "1";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.style.opacity = "0"), 1800);
  }

  const MIN_SPEED = 20, MAX_SPEED = 1500, STEP = 20, RESUME_DELAY = 1500;
  const state = { running: false, speed: 120, videoNext: true, reel: false, muted: true };
  chrome.storage.local.get({ speed: 120, videoNext: true, muted: true }, (v) => {
    state.speed = clampSpeed(v.speed);
    state.videoNext = v.videoNext;
    state.muted = v.muted;
  });

  // =====================================================================
  // 1. Continuous auto scroll
  // =====================================================================
  let rafId = null, lastTs = 0, acc = 0, pausedUntil = 0;

  function clampSpeed(n) { return Math.min(MAX_SPEED, Math.max(MIN_SPEED, Number(n) || 120)); }

  function tick(ts) {
    if (!state.running) return;
    const dt = lastTs ? Math.min(ts - lastTs, 100) : 0;
    lastTs = ts;
    if (ts >= pausedUntil && !document.hidden) {
      acc += (state.speed * dt) / 1000;
      const whole = Math.floor(acc);
      if (whole >= 1) { window.scrollBy(0, whole); acc -= whole; }
    }
    rafId = requestAnimationFrame(tick);
  }
  function start() {
    if (state.running || feedActive) return;
    if (state.reel) exitReel();
    state.running = true; lastTs = 0; acc = 0;
    rafId = requestAnimationFrame(tick);
    toast("Auto scroll ON · " + state.speed + " px/s");
  }
  function stop() {
    if (!state.running) return;
    state.running = false;
    cancelAnimationFrame(rafId); rafId = null;
    toast("Auto scroll OFF");
  }
  function setSpeed(n, announce = true) {
    state.speed = clampSpeed(n);
    chrome.storage.local.set({ speed: state.speed });
    if (announce) toast("Speed " + state.speed + " px/s");
  }
  const manualPause = (e) => { if (e.isTrusted && state.running) pausedUntil = performance.now() + RESUME_DELAY; };
  window.addEventListener("wheel", manualPause, { passive: true });
  window.addEventListener("touchmove", manualPause, { passive: true });

  // =====================================================================
  // Video discovery (shared by reel mode and timeline auto-next)
  // A video is identified by its post ("anchor"), because the playing video
  // itself is moved to fixed position in reel mode and its rect is useless.
  // =====================================================================
  const anchorOf = (v) =>
    v.closest('[data-testid="cellInnerDiv"]') || v.closest("article") || v.parentElement;
  const absTop = (el) => el.getBoundingClientRect().top + scrollY;

  function isAd(anchor) {
    // Promoted posts carry a small standalone "Ad" label.
    return [...anchor.querySelectorAll("span")].some((s) => s.childElementCount === 0 && s.textContent === "Ad");
  }

  function videoAnchors() {
    const seen = new Set(), out = [];
    for (const v of document.querySelectorAll('[data-testid="videoPlayer"] video, article video')) {
      const a = anchorOf(v);
      if (!a || seen.has(a)) continue;
      const r = a.getBoundingClientRect();
      if (r.height < 80) continue;
      seen.add(a);
      out.push(a);
    }
    return out.sort((x, y) => absTop(x) - absTop(y));
  }

  function anchorNearestCenter() {
    const mid = scrollY + innerHeight / 2;
    let best = null, bd = Infinity;
    for (const a of videoAnchors()) {
      const r = a.getBoundingClientRect();
      const d = Math.abs(r.top + scrollY + r.height / 2 - mid);
      if (d < bd) { bd = d; best = a; }
    }
    return best && bd < innerHeight ? best : null;
  }

  // Find the next/previous video post relative to `fromTop` (absolute px).
  // Scrolls the (hidden) page to make X load more posts when needed.
  async function findVideo(dir, fromTop, onWait) {
    for (let tries = 0; tries < 30; tries++) {
      const list = videoAnchors().filter((a) => !isAd(a));
      const target = dir > 0
        ? list.find((a) => absTop(a) > fromTop + 10)
        : [...list].reverse().find((a) => absTop(a) < fromTop - 10);
      if (target) return target;
      // X unmounts posts far off-screen, so scroll that way to make it render
      // more (forward: also triggers loading new posts).
      if (dir < 0 && scrollY <= 0) return null;
      if (onWait) onWait(tries);
      window.scrollBy(0, dir * innerHeight);
      await sleep(dir > 0 ? 600 : 300);
    }
    return null;
  }

  // =====================================================================
  // 2. Reel mode: full-screen, one video at a time, TikTok-style controls
  // =====================================================================
  // How it works: the rest of the page is made invisible (visibility:hidden
  // keeps layout + scrolling alive), the current <video> element is pinned
  // full-screen, and our own control layer sits on top and drives it.
  // X wraps videos in elements with CSS transforms, which would trap a
  // position:fixed child inside the post; we neutralise those on the
  // current video's ancestors (keeping each post's position via `top`).
  const REEL_CSS = `
    html.xas-reel, html.xas-reel body { background:#000 !important; scrollbar-width:none !important; }
    html.xas-reel body * { visibility:hidden !important; }
    html.xas-reel [data-xas-anc] {
      transform:none !important; filter:none !important; backdrop-filter:none !important;
      contain:none !important; will-change:auto !important; perspective:none !important;
    }
    html.xas-reel video[data-xas-video] {
      visibility:visible !important; position:fixed !important;
      top:0 !important; left:0 !important; right:auto !important; bottom:auto !important;
      width:100vw !important; height:100vh !important; max-width:none !important; max-height:none !important;
      margin:0 !important; transform:none !important; object-fit:contain !important;
      background:#000 !important; z-index:2147483000 !important;
    }
    #xas-reel-ui { position:fixed; inset:0; z-index:2147483647; pointer-events:none;
      font:14px/1.35 system-ui,-apple-system,"Segoe UI",sans-serif; color:#fff; visibility:visible; }
    #xas-reel-ui * { box-sizing:border-box; }
    #xas-reel-ui .tap { position:absolute; inset:0; pointer-events:auto; cursor:pointer; }
    #xas-reel-ui button, #xas-reel-ui a { pointer-events:auto; font:inherit; color:#fff; cursor:pointer;
      background:rgba(0,0,0,.45); border:0; border-radius:999px; text-decoration:none;
      display:flex; align-items:center; justify-content:center; }
    #xas-reel-ui button:hover, #xas-reel-ui a:hover { background:rgba(255,255,255,.22); }
    #xas-reel-ui .top { position:absolute; top:16px; left:16px; right:16px; display:flex; gap:8px; }
    #xas-reel-ui .top button { height:40px; padding:0 14px; gap:6px; }
    #xas-reel-ui .top .sp { flex:1; }
    #xas-reel-ui .rail { position:absolute; right:16px; top:50%; transform:translateY(-50%);
      display:flex; flex-direction:column; gap:14px; align-items:center; }
    #xas-reel-ui .rail .b { display:flex; flex-direction:column; align-items:center; gap:4px; }
    #xas-reel-ui .rail button, #xas-reel-ui .rail a { width:52px; height:52px; font-size:22px; }
    #xas-reel-ui .rail small { font-size:12px; font-weight:600; text-shadow:0 1px 2px #000; }
    #xas-reel-ui .liked { color:#f91880 !important; }
    #xas-reel-ui .meta { position:absolute; left:20px; right:100px; bottom:34px; pointer-events:none;
      text-shadow:0 1px 3px rgba(0,0,0,.9); }
    #xas-reel-ui .meta b { font-size:16px; display:block; margin-bottom:4px; }
    #xas-reel-ui .meta p { margin:0; max-width:680px; display:-webkit-box; -webkit-line-clamp:3;
      -webkit-box-orient:vertical; overflow:hidden; white-space:pre-line; }
    #xas-reel-ui .shade { position:absolute; left:0; right:0; bottom:0; height:220px; pointer-events:none;
      background:linear-gradient(transparent, rgba(0,0,0,.7)); }
    #xas-reel-ui .bar { position:absolute; left:0; right:0; bottom:0; height:18px; pointer-events:auto;
      cursor:pointer; display:flex; align-items:flex-end; }
    #xas-reel-ui .bar i { display:block; height:4px; width:100%; background:rgba(255,255,255,.3); }
    #xas-reel-ui .bar:hover i { height:7px; }
    #xas-reel-ui .bar i em { display:block; height:100%; width:0; background:#1d9bf0; }
    #xas-reel-ui .big { position:absolute; left:50%; top:50%; transform:translate(-50%,-50%);
      width:96px; height:96px; border-radius:50%; background:rgba(0,0,0,.5); font-size:44px;
      display:none; align-items:center; justify-content:center; pointer-events:none; }
    #xas-reel-ui.paused .big { display:flex; }
    #xas-reel-ui .status { position:absolute; left:50%; top:24px; transform:translateX(-50%);
      background:rgba(0,0,0,.6); padding:8px 14px; border-radius:999px; display:none; }
    #xas-reel-ui .status.on { display:block; }
    #xas-reel-ui .heart { position:absolute; left:50%; top:50%; font-size:110px; color:#f91880;
      transform:translate(-50%,-50%) scale(0); opacity:0; pointer-events:none; transition:all .35s; }
    #xas-reel-ui .heart.pop { transform:translate(-50%,-50%) scale(1); opacity:1; }
    #xas-reel-ui .hint { position:absolute; left:20px; top:66px; font-size:12px; opacity:.7;
      text-shadow:0 1px 2px #000; pointer-events:none; }
  `;

  const reel = {
    styleEl: null, ui: null, anchor: null, video: null, marked: [], syncTimer: null,
    enteredFs: false, wheelLock: 0, busy: false, raf: null, clickTimer: null,
  };

  function buildUI() {
    const ui = document.createElement("div");
    ui.id = "xas-reel-ui";
    ui.innerHTML = `
      <div class="tap"></div>
      <div class="shade"></div>
      <div class="big">▶</div>
      <div class="heart">♥</div>
      <div class="status"></div>
      <div class="top">
        <button data-a="close" title="Close (Esc)">✕ Close</button>
        <span class="sp"></span>
        <button data-a="fs" title="Full screen (F)">⛶ Full screen</button>
      </div>
      <div class="hint">Scroll / ↑ ↓ to switch · Space pause · M mute · L like · double-click to like</div>
      <div class="rail">
        <div class="b"><button data-a="prev" title="Previous (↑)">⌃</button></div>
        <div class="b"><button data-a="like" title="Like (L)">♥</button><small data-f="likes"></small></div>
        <div class="b"><a data-a="open" target="_blank" rel="noopener" title="Open post">↗</a><small>Post</small></div>
        <div class="b"><button data-a="mute" title="Mute (M)">🔇</button></div>
        <div class="b"><button data-a="next" title="Next (↓)">⌄</button></div>
      </div>
      <div class="meta"><b data-f="author"></b><p data-f="text"></p></div>
      <div class="bar"><i><em></em></i></div>`;
    const $ = (s) => ui.querySelector(s);

    $(".tap").addEventListener("click", () => {
      // Single click = play/pause, double click = like (wait to tell them apart).
      clearTimeout(reel.clickTimer);
      reel.clickTimer = setTimeout(togglePlay, 230);
    });
    $(".tap").addEventListener("dblclick", () => {
      clearTimeout(reel.clickTimer);
      likeCurrent(true);
    });
    $(".bar").addEventListener("click", (e) => {
      const v = reel.video;
      if (!v || !isFinite(v.duration)) return;
      v.currentTime = (e.clientX / innerWidth) * v.duration;
    });
    ui.addEventListener("click", (e) => {
      const a = e.target.closest("[data-a]")?.dataset.a;
      if (!a || a === "open") return;
      e.preventDefault();
      if (a === "close") exitReel();
      else if (a === "fs") goFullscreen();
      else if (a === "prev") step(-1);
      else if (a === "next") step(1);
      else if (a === "like") likeCurrent(false);
      else if (a === "mute") toggleMute();
    });
    document.documentElement.appendChild(ui);
    return ui;
  }

  const uiEl = (s) => reel.ui && reel.ui.querySelector(s);
  function setStatus(text) {
    const s = uiEl(".status");
    if (!s) return;
    s.textContent = text || "";
    s.classList.toggle("on", !!text);
  }

  // ---- marking the current video ----------------------------------------
  function unmark() {
    for (const { el, top, left } of reel.marked) {
      el.removeAttribute("data-xas-anc");
      el.style.removeProperty("top");
      el.style.removeProperty("left");
      if (top) el.style.top = top;
      if (left) el.style.left = left;
    }
    reel.marked = [];
    if (reel.video) reel.video.removeAttribute("data-xas-video");
    reel.video = null;
  }

  // Replace any translate() on an ancestor by an equivalent top/left offset,
  // so removing the transform doesn't move the post (X's list uses translateY).
  function parseTranslate(str) {
    if (!str) return null;
    let m = str.match(/translate(?:3d)?\(\s*(-?[\d.]+)px(?:\s*,\s*(-?[\d.]+)px)?/);
    if (m) return [parseFloat(m[1]), parseFloat(m[2] || 0)];
    m = str.match(/translateY\(\s*(-?[\d.]+)px/);
    if (m) return [0, parseFloat(m[1])];
    m = str.match(/translateX\(\s*(-?[\d.]+)px/);
    if (m) return [parseFloat(m[1]), 0];
    return null;
  }

  function applyOffsets() {
    for (const rec of reel.marked) {
      const t = parseTranslate(rec.el.style.transform); // inline value set by X, still readable
      if (!t) continue;
      const pos = getComputedStyle(rec.el).position;
      if (pos !== "absolute" && pos !== "relative") continue;
      rec.el.style.setProperty("top", `calc(${rec.baseTop} + ${t[1]}px)`, "important");
      rec.el.style.setProperty("left", `calc(${rec.baseLeft} + ${t[0]}px)`, "important");
    }
  }

  function mark(anchor) {
    unmark();
    const v = anchor.querySelector('[data-testid="videoPlayer"] video') || anchor.querySelector("video");
    if (!v) return false;
    reel.anchor = anchor;
    reel.video = v;
    for (let el = v.parentElement; el && el !== document.documentElement; el = el.parentElement) {
      const cs = getComputedStyle(el);
      reel.marked.push({
        el, top: el.style.top, left: el.style.left,
        baseTop: cs.top === "auto" ? "0px" : cs.top,
        baseLeft: cs.left === "auto" ? "0px" : cs.left,
      });
    }
    applyOffsets();
    for (const r of reel.marked) r.el.setAttribute("data-xas-anc", "");
    v.setAttribute("data-xas-video", "");
    v.muted = state.muted;
    v.play().catch(() => {});
    renderMeta();
    return true;
  }

  // ---- metadata + controls ----------------------------------------------
  function renderMeta() {
    const a = reel.anchor;
    if (!a || !reel.ui) return;
    const art = a.querySelector("article") || a.closest("article") || a;
    // Note: innerText is empty for visibility:hidden content, so use textContent.
    const name = art.querySelector('[data-testid="User-Name"]');
    const leaves = name
      ? [...name.querySelectorAll("span")].filter((s) => !s.children.length).map((s) => s.textContent.trim()).filter(Boolean)
      : [];
    const handle = leaves.find((l) => l.startsWith("@")) || "";
    uiEl('[data-f="author"]').textContent = `${leaves[0] || ""} ${handle}`.trim();
    const text = art.querySelector('[data-testid="tweetText"]');
    uiEl('[data-f="text"]').textContent = text ? text.textContent : "";
    // Post URL from any link to it (some posts only have /status/<id>/analytics).
    const m = [...art.querySelectorAll('a[href*="/status/"]')]
      .map((x) => (x.getAttribute("href") || "").match(/^\/(\w+)\/status\/(\d+)/))
      .find(Boolean);
    const link = m && `/${m[1]}/status/${m[2]}`;
    const open = uiEl('[data-a="open"]');
    if (link) open.href = new URL(link, location.origin).href; else open.removeAttribute("href");
    const likeBtn = art.querySelector('[data-testid="like"], [data-testid="unlike"]');
    const liked = !!art.querySelector('[data-testid="unlike"]');
    uiEl('[data-a="like"]').classList.toggle("liked", liked);
    uiEl('[data-f="likes"]').textContent = likeBtn ? likeBtn.textContent.trim() : "";
    uiEl('[data-a="mute"]').textContent = state.muted ? "🔇" : "🔊";
    uiEl('[data-a="fs"]').style.display = document.fullscreenElement ? "none" : "";
  }

  function togglePlay() {
    const v = reel.video;
    if (!v) return;
    v.paused ? v.play().catch(() => {}) : v.pause();
  }

  function toggleMute() {
    state.muted = !state.muted;
    chrome.storage.local.set({ muted: state.muted });
    if (reel.video) reel.video.muted = state.muted;
    renderMeta();
  }

  function likeCurrent(fromDoubleClick) {
    const art = reel.anchor && (reel.anchor.querySelector("article") || reel.anchor);
    if (!art) return;
    const liked = art.querySelector('[data-testid="unlike"]');
    if (fromDoubleClick) {
      const h = uiEl(".heart");
      h.classList.add("pop");
      setTimeout(() => h.classList.remove("pop"), 600);
      if (liked) return; // double-click only ever likes, like TikTok
    }
    const btn = liked || art.querySelector('[data-testid="like"]');
    if (btn) btn.click();
    setTimeout(renderMeta, 300);
  }

  function goFullscreen() {
    document.documentElement.requestFullscreen()
      .then(() => { reel.enteredFs = true; renderMeta(); })
      .catch(() => toast("Full screen needs a click or key press on the page"));
  }

  // ---- navigation -------------------------------------------------------
  async function step(dir) {
    if (!state.reel || reel.busy) return;
    reel.busy = true;
    try {
      const fromTop = reel.anchor && reel.anchor.isConnected ? absTop(reel.anchor) : scrollY + innerHeight / 2;
      if (reel.video) reel.video.pause();
      const target = await findVideo(dir, fromTop, () => setStatus("Loading more videos…"));
      setStatus("");
      if (!target) { if (reel.video) reel.video.play().catch(() => {}); toast(dir > 0 ? "No more videos found" : "This is the first video"); return; }
      showAnchor(target);
    } finally {
      reel.busy = false;
    }
  }

  function showAnchor(anchor) {
    unmark();
    // Bring the post into the (invisible) viewport so X loads and plays it.
    anchor.scrollIntoView({ block: "center" });
    mark(anchor);
  }

  function frame() {
    if (!state.reel) return;
    const v = reel.video;
    const em = uiEl(".bar em");
    if (v && em) em.style.width = (isFinite(v.duration) && v.duration ? (v.currentTime / v.duration) * 100 : 0) + "%";
    if (reel.ui) reel.ui.classList.toggle("paused", !!(v && v.paused && !reel.busy));
    layout(v);
    reel.raf = requestAnimationFrame(frame);
  }

  // TikTok-style layout: when there's room beside the video, put the button
  // rail just right of it and the caption over its lower-left corner.
  let layoutKey = "";
  function layout(v) {
    if (!v || !v.videoWidth || !reel.ui) return;
    const key = `${v.videoWidth}x${v.videoHeight}@${innerWidth}x${innerHeight}`;
    if (key === layoutKey) return;
    layoutKey = key;
    const s = Math.min(innerWidth / v.videoWidth, innerHeight / v.videoHeight);
    const w = v.videoWidth * s;
    const side = (innerWidth - w) / 2; // empty space on each side of the video
    const rail = uiEl(".rail"), meta = uiEl(".meta");
    if (side >= 100) {
      rail.style.right = side - 76 + "px";
      meta.style.left = side + 20 + "px";
      meta.style.right = side + 20 + "px";
    } else {
      rail.style.right = "16px";
      meta.style.left = "20px";
      meta.style.right = "100px";
    }
  }

  async function enterReel() {
    if (state.reel) return;
    stop();
    state.reel = true;
    if (!reel.styleEl) {
      reel.styleEl = document.createElement("style");
      reel.styleEl.textContent = REEL_CSS;
      document.documentElement.appendChild(reel.styleEl);
    }
    reel.ui = buildUI();
    document.documentElement.classList.add("xas-reel");

    let anchor = anchorNearestCenter();
    if (!anchor) {
      setStatus("Finding a video…");
      anchor = await findVideo(1, scrollY - 1, () => {});
      if (!state.reel) return; // closed while searching
      setStatus("");
    }
    if (!anchor) { toast("No videos found on this page"); exitReel(); return; }
    showAnchor(anchor);

    // Keep things consistent when X re-renders nodes or swaps the <video>.
    reel.syncTimer = setInterval(() => {
      if (!state.reel || reel.busy) return;
      if (reel.anchor && !reel.anchor.isConnected) {
        const a = anchorNearestCenter();
        if (a) showAnchor(a);
        return;
      }
      if (reel.anchor && (!reel.video || !reel.video.isConnected)) { mark(reel.anchor); return; }
      for (const r of reel.marked) if (!r.el.hasAttribute("data-xas-anc")) r.el.setAttribute("data-xas-anc", "");
      if (reel.video && !reel.video.hasAttribute("data-xas-video")) reel.video.setAttribute("data-xas-video", "");
      applyOffsets();
      renderMeta();
    }, 400);
    reel.raf = requestAnimationFrame(frame);
  }

  function exitReel() {
    if (!state.reel) return;
    state.reel = false;
    clearInterval(reel.syncTimer);
    cancelAnimationFrame(reel.raf);
    const anchor = reel.anchor;
    unmark();
    reel.anchor = null;
    document.documentElement.classList.remove("xas-reel");
    if (reel.ui) { reel.ui.remove(); reel.ui = null; }
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    reel.enteredFs = false;
    if (anchor && anchor.isConnected) anchor.scrollIntoView({ block: "center" });
  }

  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement && state.reel && reel.enteredFs) exitReel();
    else if (state.reel) renderMeta();
  });

  // Wheel / trackpad: one video per gesture.
  window.addEventListener("wheel", (e) => {
    if (!state.reel) return;
    e.preventDefault();
    e.stopPropagation();
    const now = performance.now();
    if (now < reel.wheelLock) { reel.wheelLock = now + 200; return; } // swallow trackpad inertia
    if (Math.abs(e.deltaY) < 15) return;
    reel.wheelLock = now + 700;
    step(e.deltaY > 0 ? 1 : -1);
  }, { capture: true, passive: false });

  // =====================================================================
  // 3. Auto-next on the normal timeline (outside reel mode)
  // =====================================================================
  async function timelineNext(v) {
    const a = anchorOf(v);
    const target = await findVideo(1, absTop(a), null);
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    setTimeout(() => {
      const nv = target.querySelector("video");
      if (nv && nv.paused) nv.play().catch(() => {});
    }, 900);
  }

  // Only follow on from a video the user is watching: centred and with sound
  // (X autoplays muted videos while you read; those must not move the page).
  function isWatched(v) {
    const r = v.getBoundingClientRect();
    return !v.muted && r.top < innerHeight / 2 && r.bottom > innerHeight / 2;
  }

  function onVideoDone(v) {
    if (feedActive) return; // feed.js handles auto-next inside X's viewer
    if (state.reel) { if (v === reel.video) step(1); }
    else if (state.videoNext && isWatched(v)) timelineNext(v);
  }

  // `ended` doesn't bubble: listen in the capture phase.
  document.addEventListener("ended", (e) => {
    if (e.target instanceof HTMLVideoElement) onVideoDone(e.target);
  }, true);

  // Looping videos never fire `ended` (X loops some by seeking back, not with
  // the loop attribute): treat a jump from the end back to the start as done.
  const lastTime = new WeakMap();
  document.addEventListener("timeupdate", (e) => {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement) || !(state.reel || state.videoNext)) return;
    const now = performance.now(), prev = lastTime.get(v);
    lastTime.set(v, { t: v.currentTime, at: now });
    // Only during continuous playback (previous sample < 1 s old).
    if (prev && now - prev.at < 1000 && isFinite(v.duration) && v.duration >= 1 &&
        prev.t >= v.duration - 1 && v.currentTime < 1) onVideoDone(v);
  }, true);

  // =====================================================================
  // Keyboard
  // =====================================================================
  window.addEventListener("keydown", (e) => {
    if (isTyping(e.target)) return;

    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      // Alt+V opens X's video feed (feed.js); here it only closes the fallback reel.
      if (e.code === "KeyV") { if (state.reel) { e.preventDefault(); exitReel(); } return; }
      if (e.code === "KeyS") { e.preventDefault(); state.running ? stop() : start(); return; }
      if (e.code === "ArrowUp") { e.preventDefault(); setSpeed(state.speed + STEP); return; }
      if (e.code === "ArrowDown") { e.preventDefault(); setSpeed(state.speed - STEP); return; }
    }

    if (!state.reel || e.altKey || e.ctrlKey || e.metaKey) return;
    const k = e.key.toLowerCase();
    const handled = {
      arrowdown: () => step(1), j: () => step(1),
      arrowup: () => step(-1), k: togglePlay,
      " ": togglePlay, m: toggleMute, l: () => likeCurrent(false),
      f: () => (document.fullscreenElement ? document.exitFullscreen() : goFullscreen()),
      escape: () => { if (!document.fullscreenElement) exitReel(); },
      arrowright: () => reel.video && (reel.video.currentTime += 5),
      arrowleft: () => reel.video && (reel.video.currentTime -= 5),
    }[k];
    if (handled) {
      e.preventDefault();
      e.stopImmediatePropagation(); // keep X's own shortcuts (j/k/l/space) out of it
      handled();
    }
  }, true);

  // =====================================================================
  // X's own video feed (feed.js, running in the page) + fallback
  // =====================================================================
  let feedActive = false;
  const feed = (action) =>
    document.dispatchEvent(new CustomEvent("xas:feed", { detail: JSON.stringify({ action }) }));

  document.addEventListener("xas:feed-state", (e) => {
    let s = {};
    try { s = JSON.parse(e.detail); } catch {}
    feedActive = !!s.active;
    if (s.active) stop();
    if (s.opened) toast("X video feed · scroll or ↑/↓ for next · Esc to close");
    if (s.error) {
      // X changed something: fall back to the page-based reel.
      toast("Couldn't open X's video feed (" + s.error + "). Showing videos from this page instead.");
      if (s.error !== "No video found on this page") enterReel();
    }
  });
  feed("status");

  // "X's full-screen button opens the video feed" switch (default on).
  state.fsOpensFeed = true;
  const sendFeedConfig = () => document.dispatchEvent(new CustomEvent("xas:feed", {
    detail: JSON.stringify({ action: "config", cfg: { fsOpensFeed: state.fsOpensFeed } }),
  }));
  chrome.storage.local.get({ fsOpensFeed: true }, (v) => { state.fsOpensFeed = v.fsOpensFeed; sendFeedConfig(); });

  // =====================================================================
  // Popup messages
  // =====================================================================
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg.type === "toggle") state.running ? stop() : start();
    else if (msg.type === "speed") setSpeed(msg.value, false);
    else if (msg.type === "reel") {
      if (!msg.value) { if (state.reel) exitReel(); feed("close"); }
      else if (!feedActive && !state.reel) { stop(); feed("open"); }
    }
    else if (msg.type === "fsOpensFeed") {
      state.fsOpensFeed = !!msg.value;
      chrome.storage.local.set({ fsOpensFeed: state.fsOpensFeed });
      sendFeedConfig();
    }
    else if (msg.type === "videoNext") {
      state.videoNext = !!msg.value;
      chrome.storage.local.set({ videoNext: state.videoNext });
    }
    reply({ running: state.running, speed: state.speed, videoNext: state.videoNext, reel: state.reel || feedActive, fsOpensFeed: state.fsOpensFeed });
  });
})();
