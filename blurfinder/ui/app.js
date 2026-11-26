/* Blur Finder UI. Talks to Python through window.pywebview.api, or to the dev
   server (dev_server.py) over HTTP when opened in a normal browser. */
"use strict";

const $ = (s) => document.querySelector(s);
const api = new Proxy({}, {
  get: (_, name) => (...args) => {
    if (window.pywebview && window.pywebview.api) return window.pywebview.api[name](...args);
    return fetch("/api/" + name, { method: "POST", body: JSON.stringify(args) }).then((r) => r.json());
  },
});

const S = {
  libs: [], root: null, threshold: 100, folder: "", sort: "score", showKept: false,
  items: [], total: 0, bytes: 0, offset: 0, loading: false, done: false,
  sel: new Set(), lastIdx: null, hist: null, viewerIdx: -1, settings: {}, img: { base: "", token: "" },
};
const PAGE = 120;

/* ---------------------------------------------------------------- helpers */
const fmtBytes = (b) => b > 1e9 ? (b / 1e9).toFixed(2) + " GB" : b > 1e6 ? (b / 1e6).toFixed(1) + " MB" : Math.round(b / 1e3) + " KB";
const fmtN = (n) => (n || 0).toLocaleString();
const base = (p) => p.split(/[\\/]/).filter(Boolean).pop() || p;
const fmtDur = (s) => s == null ? "" : s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function toast(msg, action, fn, ms = 5000) {
  const t = document.createElement("div");
  t.className = "toast";
  t.innerHTML = `<span>${esc(msg)}</span>`;
  if (action) {
    const b = document.createElement("button");
    b.textContent = action;
    b.onclick = () => { fn(); t.remove(); };
    t.appendChild(b);
  }
  $("#toasts").appendChild(t);
  setTimeout(() => t.remove(), ms);
}

function confirmDlg(title, html, okText, danger) {
  return new Promise((res) => {
    $("#dlgTitle").textContent = title;
    $("#dlgBody").innerHTML = html;
    const ok = $("#dlgOk");
    ok.textContent = okText;
    ok.className = "btn " + (danger ? "danger-outline" : "primary");
    $("#dialog").hidden = false;
    const close = (v) => { $("#dialog").hidden = true; ok.onclick = $("#dlgCancel").onclick = null; res(v); };
    ok.onclick = () => close(true);
    $("#dlgCancel").onclick = () => close(false);
  });
}

/* ---------------------------------------------------------------- theme */
function applyTheme(t) {
  if (t === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", t);
}
$("#themeBtn").onclick = async () => {
  const order = ["system", "light", "dark"];
  const next = order[(order.indexOf(S.settings.theme || "system") + 1) % 3];
  S.settings = await api.save_settings({ theme: next });
  applyTheme(next);
  toast(`Theme: ${next}`);
};

/* ---------------------------------------------------------------- libraries */
async function loadLibs(selectRoot) {
  S.libs = await api.libraries();
  const nav = $("#libs");
  nav.innerHTML = "";
  for (const l of S.libs) {
    const b = document.createElement("button");
    b.className = "lib" + (l.root === S.root ? " active" : "");
    b.innerHTML = `<b>${esc(base(l.root))}</b><span>${fmtN(l.count)} photos · ${esc(l.root)}</span>`;
    b.title = l.root;
    b.onclick = () => openLib(l.root);
    nav.appendChild(b);
  }
  const want = selectRoot || S.root || S.settings.lastRoot || (S.libs[0] && S.libs[0].root);
  if (want && S.libs.some((l) => l.root === want)) await openLib(want, true);
  else if (!S.libs.length && !S.scanning) showWelcome();
}

function showWelcome() {
  $("#welcome").hidden = false;
  $("#review").hidden = true;
  $("#actionbar").hidden = true;
}

async function addFolder() {
  const root = await api.pick_folder();
  if (!root) return;
  await api.start_scan(root);
  S.root = root;
  S.settings = await api.save_settings({ lastRoot: root });
  pollScan();
  await openLib(root, true);
}
$("#addLib").onclick = addFolder;
$("#welcomeAdd").onclick = addFolder;

async function openLib(root, keepScroll) {
  const changed = root !== S.root;
  S.root = root;
  if (changed) { S.folder = ""; S.sel.clear(); api.save_settings({ lastRoot: root }); }
  $("#welcome").hidden = true;
  $("#review").hidden = false;
  document.querySelectorAll(".lib").forEach((b) => b.classList.toggle("active", b.title === root));
  $("#libName").textContent = base(root);
  const lib = S.libs.find((l) => l.root === root);
  $("#libMeta").textContent = `${root}${lib ? " · " + fmtN(lib.count) + " photos scanned" : ""}${lib && lib.errors ? " · " + fmtN(lib.errors) + " unreadable" : ""}`;
  await refresh(!keepScroll || changed);
}

/* ---------------------------------------------------------------- filters */
const thr = $("#thr");
thr.oninput = () => { S.threshold = +thr.value; showThr(); paintHist(); debounceRefresh(); };
thr.onchange = () => api.save_settings({ threshold: S.threshold });
$("#folder").onchange = (e) => { S.folder = e.target.value; refresh(true); };
$("#sort").onchange = (e) => { S.sort = e.target.value; refresh(true); };
$("#showKept").onchange = (e) => { S.showKept = e.target.checked; refresh(true); };

function showThr() {
  const t = S.threshold;
  const word = t <= 40 ? "very strict" : t <= 90 ? "strict" : t <= 180 ? "balanced" : "relaxed";
  $("#thrVal").textContent = `${t} · ${word}`;
}

let rt;
function debounceRefresh() { clearTimeout(rt); rt = setTimeout(() => refresh(true), 220); }

function paintHist() {
  const h = S.hist, el = $("#hist");
  if (!h || !h.bins.length) { el.innerHTML = ""; return; }
  const max = Math.max(...h.bins, 1);
  el.innerHTML = h.bins.map((c, i) => {
    const on = h.edges[i] < S.threshold;
    return `<i class="${on ? "on" : ""}" style="height:${Math.max(4, Math.sqrt(c / max) * 100)}%" title="${h.edges[i]}–${h.edges[i + 1]}: ${fmtN(c)} photos"></i>`;
  }).join("");
}

async function loadFolders() {
  const fs = await api.folders(S.root, S.threshold);
  const sel = $("#folder");
  const cur = S.folder;
  sel.innerHTML = `<option value="">All folders</option>` +
    fs.map((f) => `<option value="${esc(f.name)}">${esc(f.name)} (${fmtN(f.count)})</option>`).join("");
  sel.value = fs.some((f) => f.name === cur) ? cur : "";
  S.folder = sel.value;
}

/* ---------------------------------------------------------------- grid */
const imgUrl = (kind, p) => `${S.img.base}/${kind}?t=${encodeURIComponent(S.img.token)}&p=${encodeURIComponent(p)}`;

const more = new IntersectionObserver((ents) => {
  if (ents.some((e) => e.isIntersecting)) loadMore();
}, { root: $("#review"), rootMargin: "800px" });
more.observe($("#sentinel"));

let refreshToken = 0;
async function refresh(reset) {
  if (!S.root) return;
  const tok = ++refreshToken;
  if (reset) {
    S.items = []; S.offset = 0; S.done = false; S.lastIdx = null;
    $("#grid").innerHTML = "";
  }
  const [h] = await Promise.all([api.histogram(S.root), loadFolders()]);
  if (tok !== refreshToken) return;
  S.hist = h;
  paintHist();
  await loadMore(tok);
}

async function loadMore(tok = refreshToken) {
  if (S.loading || S.done || !S.root) return;
  S.loading = true;
  try {
    const r = await api.query(S.root, S.threshold, S.folder, S.showKept, S.sort, S.offset, PAGE);
    if (tok !== refreshToken) return;
    S.total = r.total; S.bytes = r.bytes;
    const start = S.items.length;
    S.items.push(...r.items);
    S.offset += r.items.length;
    S.done = r.items.length < PAGE;
    renderCards(r.items, start);
    updateCount();
  } finally { S.loading = false; }
  const rv = $("#review");
  if (!S.done && rv.scrollHeight <= rv.clientHeight + 900) loadMore(tok);
}

function badgeFor(it) {
  if (it.status === "keep") return `<span class="badge kept">Kept</span>`;
  if (it.score < S.threshold / 3) return `<span class="badge very">Very blurry</span>`;
  return "";
}

function renderCards(items, start) {
  const frag = document.createDocumentFragment();
  items.forEach((it, k) => {
    const c = document.createElement("div");
    c.className = "card" + (S.sel.has(it.path) ? " sel" : "");
    c.dataset.i = start + k;
    c.innerHTML = `<div class="ph"><img loading="lazy" decoding="async" alt="" src="${esc(imgUrl("thumb", it.path))}" onload="this.parentNode.classList.add('loaded')" onerror="this.parentNode.classList.add('loaded');this.remove()"></div>${badgeFor(it)}<span class="tick"></span>
      <div class="meta"><span class="name" title="${esc(it.rel)}">${esc(it.rel)}</span><span class="sc" title="Sharpness score – lower is blurrier">${Math.round(it.score)}</span></div>`;
    frag.appendChild(c);
  });
  $("#grid").appendChild(frag);
}

function updateCount() {
  $("#empty").hidden = S.total > 0 || S.loading;
  $("#count").textContent = S.total ? `${fmtN(S.total)} photos below cut-off · ${fmtBytes(S.bytes)}` : "";
  updateSel();
}

$("#grid").addEventListener("click", (e) => {
  const c = e.target.closest(".card");
  if (!c) return;
  const i = +c.dataset.i;
  if (e.shiftKey && S.lastIdx != null) {
    const [a, b] = [Math.min(S.lastIdx, i), Math.max(S.lastIdx, i)];
    for (let k = a; k <= b; k++) setSel(k, true);
  } else {
    setSel(i, !S.sel.has(S.items[i].path));
  }
  S.lastIdx = i;
  updateSel();
});
$("#grid").addEventListener("dblclick", (e) => {
  const c = e.target.closest(".card");
  if (c) { setSel(+c.dataset.i, false); updateSel(); openViewer(+c.dataset.i); }
});

function cardEl(i) { return $(`#grid .card[data-i="${i}"]`); }
function setSel(i, on) {
  const it = S.items[i];
  if (!it) return;
  on ? S.sel.add(it.path) : S.sel.delete(it.path);
  const c = cardEl(i);
  if (c) c.classList.toggle("sel", on);
}
function updateSel() {
  const n = S.sel.size;
  $("#actionbar").hidden = n === 0 || $("#review").hidden;
  const bytes = S.items.filter((it) => S.sel.has(it.path)).reduce((a, it) => a + (it.size || 0), 0);
  $("#selCount").textContent = `${fmtN(n)} selected${bytes ? " · " + fmtBytes(bytes) : ""}`;
}
$("#selAll").onclick = () => { S.items.forEach((_, i) => setSel(i, true)); updateSel(); };
$("#selNone").onclick = () => { S.items.forEach((_, i) => setSel(i, false)); S.sel.clear(); updateSel(); };

/* ---------------------------------------------------------------- actions */
function removeFromGrid(paths) {
  const set = new Set(paths);
  document.querySelectorAll("#grid .card").forEach((c) => {
    const it = S.items[+c.dataset.i];
    if (it && set.has(it.path)) c.classList.add("gone");
  });
  paths.forEach((p) => S.sel.delete(p));
  setTimeout(() => refresh(true), 260);
}

async function doKeep(paths) {
  if (!paths.length) return;
  await api.keep(paths);
  removeFromGrid(paths);
  toast(`Marked ${fmtN(paths.length)} as keep`, "Undo", async () => { await api.unkeep(paths); refresh(true); });
}
$("#actKeep").onclick = () => doKeep([...S.sel]);

$("#actMove").onclick = async () => {
  const paths = [...S.sel];
  const ok = await confirmDlg(`Move ${fmtN(paths.length)} photos?`,
    `<p>They go to <b>${esc(S.root)}\\_ToDelete</b>, keeping their sub-folders. Nothing is deleted – you can undo this from History, then delete the folder yourself when you're sure.</p>`,
    "Move to _ToDelete");
  if (!ok) return;
  const r = await api.move(S.root, paths);
  afterMove(r, paths, "Moved");
};

$("#actRecycle").onclick = async () => {
  const paths = [...S.sel];
  const nas = S.root.startsWith("\\\\");
  const ok = await confirmDlg(`Send ${fmtN(paths.length)} photos to the Recycle Bin?`,
    `<p>${nas ? "<b>Careful:</b> on a network share Windows may delete files permanently instead of using the Recycle Bin. Prefer “Move to _ToDelete” for NAS folders." : "You can restore them from the Windows Recycle Bin."}</p>`,
    "Recycle", true);
  if (!ok) return;
  const r = await api.recycle(paths);
  afterMove(r, paths, "Recycled");
};

function afterMove(r, paths, verb) {
  const failed = new Set(r.failed.map((f) => f.path));
  removeFromGrid(paths.filter((p) => !failed.has(p)));
  if (r.failed.length) toast(`${r.failed.length} could not be moved: ${r.failed[0].error}`, null, null, 8000);
  toast(`${verb} ${fmtN(r.moved)} photos`, verb === "Moved" ? "Undo" : null, () => undoBatch(r.batch), 8000);
  loadHistory();
}

async function undoBatch(batch) {
  const r = await api.undo(batch);
  toast(`Restored ${fmtN(r.restored)} photos${r.failed.length ? ` · ${r.failed.length} not restored` : ""}`);
  loadHistory();
  refresh(true);
}

async function loadHistory() {
  const h = await api.history();
  const el = $("#history");
  if (!h.length) { el.innerHTML = `<div class="muted small">Nothing moved yet.</div>`; return; }
  el.innerHTML = "";
  for (const x of h.slice(0, 8)) {
    const d = document.createElement("div");
    d.className = "hist-item";
    const when = new Date(x.at * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    d.innerHTML = `<span>${x.kind === "move" ? "Moved" : "Recycled"} ${fmtN(x.count)}<br><span class="muted">${when}</span></span>`;
    if (x.kind === "move") {
      const b = document.createElement("button");
      b.className = "btn ghost small";
      b.textContent = "Undo";
      b.onclick = () => undoBatch(x.batch);
      d.appendChild(b);
    }
    el.appendChild(d);
  }
}

/* ---------------------------------------------------------------- more menu */
$("#more").onclick = (e) => { e.stopPropagation(); $("#moreMenu").hidden = !$("#moreMenu").hidden; };
document.addEventListener("click", () => { $("#moreMenu").hidden = true; });
$("#moreMenu").onclick = async (e) => {
  const act = e.target.dataset.act;
  if (!act) return;
  if (act === "open") api.open_folder(S.root);
  if (act === "opentd") api.open_folder(S.root + "\\_ToDelete");
  if (act === "import") {
    const n = await api.import_csv(S.root);
    if (n != null) { toast(`Imported ${fmtN(n)} scores`); await loadLibs(S.root); }
  }
  if (act === "remove") {
    const ok = await confirmDlg("Remove this folder from the list?", `<p>Only the saved scores are forgotten. No photos are touched.</p>`, "Remove", true);
    if (ok) { await api.remove_library(S.root); S.root = null; await loadLibs(); }
  }
};
$("#rescan").onclick = async () => {
  if (await api.start_scan(S.root)) { pollScan(); toast("Scanning for new photos…"); }
};

/* ---------------------------------------------------------------- scanning */
let pollT;
async function pollScan() {
  clearTimeout(pollT);
  const s = await api.scan_status();
  const card = $("#scanCard");
  S.scanning = s.running;
  if (s.running || s.phase === "stopped") {
    card.hidden = false;
    const pct = s.total ? Math.floor((s.done / s.total) * 100) : 0;
    $("#scanTitle").textContent = s.running ? (s.phase === "listing" ? "Finding photos" : "Scanning") : "Paused";
    $("#scanPct").textContent = s.total ? pct + "%" : "";
    $("#scanBar").style.width = pct + "%";
    $("#scanBar").parentElement.classList.toggle("indet", s.phase === "listing");
    $("#scanMsg").textContent = s.phase === "scanning"
      ? `${fmtN(s.done)} of ${fmtN(s.total)}${s.eta != null ? " · about " + fmtDur(s.eta) + " left" : ""}${s.errors ? " · " + s.errors + " unreadable" : ""}`
      : s.message;
    const btn = $("#scanStop");
    btn.textContent = s.running ? "Pause" : "Resume";
    btn.onclick = async () => {
      if (s.running) await api.stop_scan(); else await api.start_scan(s.root);
      setTimeout(pollScan, 300);
    };
  } else {
    card.hidden = true;
  }
  if (s.running) {
    // refresh the grid now and then so results appear while scanning
    if (s.root === S.root && s.done && s.done % 5 === 0 && Date.now() - (S.lastLive || 0) > 6000) {
      S.lastLive = Date.now();
      const atTop = $("#review").scrollTop < 200;
      if (atTop && !S.sel.size) refresh(true);
    }
    pollT = setTimeout(pollScan, 900);
  } else if (S.wasRunning) {
    toast(s.message || "Scan finished");
    await loadLibs(s.root);
  }
  S.wasRunning = s.running;
}

/* ---------------------------------------------------------------- viewer */
let zoomed = false;
async function openViewer(i) {
  const it = S.items[i];
  if (!it) return;
  S.viewerIdx = i;
  $("#viewer").hidden = false;
  $("#vName").textContent = it.rel;
  $("#vMeta").textContent = `Sharpness ${Math.round(it.score)}${it.size ? " · " + fmtBytes(it.size) : ""}${it.status === "keep" ? " · kept" : ""}`;
  $("#vSel").textContent = S.sel.has(it.path) ? "Selected ✓" : "Select for removal";
  setZoom(false);
  const img = $("#vImg");
  img.removeAttribute("src");
  $("#vLoading").hidden = false;
  img.onload = () => { if (S.viewerIdx === i) $("#vLoading").hidden = true; };
  img.onerror = () => { $("#vLoading").hidden = true; toast("Could not open this photo"); };
  img.src = imgUrl("full", it.path);
}
function closeViewer() { $("#viewer").hidden = true; S.viewerIdx = -1; }
function step(d) {
  const n = S.viewerIdx + d;
  if (n >= 0 && n < S.items.length) openViewer(n);
  if (n >= S.items.length - 5) loadMore();
}
function setZoom(z) {
  zoomed = z;
  $("#vStage").classList.toggle("zoom", z);
  $("#vZoom").textContent = z ? "Fit" : "100%";
}
$("#vZoom").onclick = () => setZoom(!zoomed);
$("#vStage").addEventListener("click", (e) => {
  const st = $("#vStage"), img = $("#vImg");
  if (!zoomed) {
    const r = img.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
    setZoom(true);
    st.scrollLeft = fx * img.naturalWidth - st.clientWidth / 2;
    st.scrollTop = fy * img.naturalHeight - st.clientHeight / 2;
  } else setZoom(false);
});
$("#vClose").onclick = closeViewer;
$("#vPrev").onclick = () => step(-1);
$("#vNext").onclick = () => step(1);
$("#vReveal").onclick = () => api.reveal(S.items[S.viewerIdx].path);
$("#vKeep").onclick = () => viewerKeep();
$("#vSel").onclick = () => viewerSel();
async function viewerKeep() {
  const it = S.items[S.viewerIdx];
  await api.keep([it.path]);
  S.sel.delete(it.path);
  it.status = "keep";
  const c = cardEl(S.viewerIdx);
  if (c && !S.showKept) c.classList.add("gone");
  toast("Kept " + base(it.path));
  S.needsRefresh = true;
  step(1);
}
function viewerSel() {
  const i = S.viewerIdx;
  setSel(i, !S.sel.has(S.items[i].path));
  updateSel();
  step(1);
}

document.addEventListener("keydown", (e) => {
  if (!$("#dialog").hidden) { if (e.key === "Escape") $("#dlgCancel").click(); if (e.key === "Enter") $("#dlgOk").click(); return; }
  if (!$("#viewer").hidden) {
    if (e.key === "Escape") { closeViewer(); if (S.needsRefresh) { S.needsRefresh = false; refresh(true); } }
    else if (e.key === "ArrowRight") step(1);
    else if (e.key === "ArrowLeft") step(-1);
    else if (e.key.toLowerCase() === "k") viewerKeep();
    else if (e.key.toLowerCase() === "d") viewerSel();
    else if (e.key === " " || e.key.toLowerCase() === "z") { e.preventDefault(); setZoom(!zoomed); }
    return;
  }
  if (e.key.toLowerCase() === "k" && S.sel.size) doKeep([...S.sel]);
  if (e.key === "Escape" && S.sel.size) $("#selNone").click();
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a" && !$("#review").hidden) { e.preventDefault(); $("#selAll").click(); }
});
$("#vClose").addEventListener("click", () => { if (S.needsRefresh) { S.needsRefresh = false; refresh(true); } });

/* ---------------------------------------------------------------- boot */
async function boot() {
  S.settings = await api.get_settings();
  S.img = await api.image_base();
  applyTheme(S.settings.theme);
  S.threshold = S.settings.threshold || 100;
  thr.value = S.threshold;
  showThr();
  $("#ver").textContent = "v" + S.settings.version;
  await pollScan();
  await loadLibs();
  loadHistory();
  // dev-only: ?dev&shot=select|viewer sets up a state for README screenshots
  const shot = new URLSearchParams(location.search).get("shot");
  if (shot) setTimeout(() => {
    if (shot === "select") { [1, 2, 4, 5, 6].forEach((i) => setSel(i, true)); updateSel(); }
    if (shot === "viewer") openViewer(3);
  }, 600);
}
if (new URLSearchParams(location.search).has("dev")) boot();
else if (window.pywebview && window.pywebview.api && window.pywebview.api.get_settings) boot();
else window.addEventListener("pywebviewready", boot);
