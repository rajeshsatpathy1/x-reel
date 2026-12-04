const $ = (id) => document.getElementById(id);
let tabId = null;

function render(s) {
  $("toggle").textContent = s.running ? "Stop auto scroll" : "Start auto scroll";
  $("toggle").classList.toggle("on", s.running);
  $("reel").textContent = s.reel ? "✕ Close video feed" : "▶ Open video feed";
  $("speed").value = s.speed;
  $("val").textContent = s.speed + " px/s";
  $("videoNext").checked = !!s.videoNext;
  $("fsOpensFeed").checked = s.fsOpensFeed !== false;
}

function send(message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (res) => resolve(chrome.runtime.lastError ? null : res));
  });
}

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab && tab.id;
  const ok = tab && /^https:\/\/(x|twitter)\.com\//.test(tab.url || "");
  const state = ok ? await send({ type: "status" }) : null;
  if (!state) {
    document.querySelectorAll("button, input").forEach((el) => (el.disabled = true));
    $("msg").textContent = ok ? "Reload the X tab and try again." : "Open x.com to use this.";
    return;
  }
  render(state);
})();

$("reel").addEventListener("click", async () => {
  const s = await send({ type: "status" });
  const r = await send({ type: "reel", value: !(s && s.reel) });
  if (r) render(r);
  window.close(); // get the popup out of the way of the reel
});

$("toggle").addEventListener("click", async () => {
  const s = await send({ type: "toggle" });
  if (s) render(s);
});

$("speed").addEventListener("input", async () => {
  $("val").textContent = $("speed").value + " px/s";
  const s = await send({ type: "speed", value: Number($("speed").value) });
  if (s) render(s);
});

$("fsOpensFeed").addEventListener("change", async (e) => {
  const s = await send({ type: "fsOpensFeed", value: e.target.checked });
  if (s) render(s);
});

$("videoNext").addEventListener("change", async (e) => {
  const s = await send({ type: "videoNext", value: e.target.checked });
  if (s) render(s);
});
