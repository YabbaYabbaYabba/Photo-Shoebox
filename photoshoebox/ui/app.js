/* Photo Shoebox UI. Talks to Python through window.pywebview.api, or to the dev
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
  mode: "blur", dupKind: "", groups: [], dupSum: null, sizes: new Map(),
  clutCat: "", clutSort: "name", clutSum: null,
  vidCat: "", vidSort: "size", vidSum: null,
  trashCat: "", trashSort: "new", trashSum: null,
};
const VID_CATS = {
  short: ["Short clips", "Videos under 3 seconds – usually recorded by accident (pocket, wrong button)."],
  live: ["Live Photo clips", "The 2–3 second movie an iPhone saves with a Live Photo. The photo itself is next to it and stays – moving the clip only loses the motion."],
  large: ["Large", "Videos over 300 MB. Worth a look to decide if each is worth the space."],
};
const fmtDurS = (s) => s == null ? "" : s < 60 ? (s < 10 ? s.toFixed(1) : Math.round(s)) + " s"
  : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const isFileMode = () => S.mode === "clutter" || S.mode === "videos" || S.mode === "trash";
const isTrash = () => S.mode === "trash";
const fileSum = () => ({ clutter: S.clutSum, videos: S.vidSum, trash: S.trashSum })[S.mode];
const filePage = (root, offset, n) => S.mode === "clutter" ? api.clutter_items(root, S.clutCat, S.clutSort, offset, n)
  : S.mode === "videos" ? api.video_items(root, S.vidCat, S.vidSort, offset, n)
  : api.trash_items(root, S.trashCat, S.trashSort, offset, n);
const CLUT_CATS = {
  messenger: ["Messenger", "Pictures and videos saved from WhatsApp, Viber, Telegram, Signal or Facebook – memes, flyers and forwards, but also photos friends sent you. Nothing is pre-selected."],
  screenshot: ["Screenshots", "Screenshots of apps, web pages and chats."],
  auto: ["Made by Google Photos", "Animations, movies, collages and effects created automatically from your photos. The original photos are kept separately."],
  nocamera: ["No camera info", "Pictures without a camera name or capture date: downloads, saved or edited pictures – but older exports of your own photos land here too, so look before you move."],
};
const PAGE = 120;
const GROUP_PAGE = 40;
const DUP_TYPES = {
  exact: ["Identical", "Byte-for-byte copies. The extra copies are safe to remove."],
  same: ["Lower quality copies", "The same picture saved smaller or more compressed. The biggest, sharpest one is suggested to keep."],
  similar: ["Similar shots", "Near-identical photos taken moments apart (bursts). The sharpest is suggested to keep when the photos were checked for blur. Nothing is pre-selected – “Select others” picks the rest of a group."],
  case: ["Name case clash", "Two files whose names differ only in upper/lower case. Windows shows the same file for both, so sort these out on the NAS itself."],
};

/* ---------------------------------------------------------------- helpers */
const fmtBytes = (b) => b > 1e9 ? (b / 1e9).toFixed(2) + " GB" : b > 1e6 ? (b / 1e6).toFixed(1) + " MB" : Math.round(b / 1e3) + " KB";
const fmtN = (n) => (n || 0).toLocaleString();
const nOf = (n, word) => `${fmtN(n)} ${word}${n === 1 ? "" : "s"}`;
const base = (p) => p.split(/[\\/]/).filter(Boolean).pop() || p;
const fmtDur = (s) => s == null ? "" : s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
const fmtClock = (s) => new Date(Date.now() + s * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
function etaHtml(s) {
  if (!s.running) return "";
  if (s.phase === "listing") return `<span class="muted">Time left: counting files first…</span>`;
  const bits = [];
  if (s.eta != null) bits.push(`<b>About ${fmtDur(s.eta)} left</b> · done ≈ ${fmtClock(s.eta)}`);
  else bits.push(`<span class="muted">Estimating time left…</span>`);
  const extra = [];
  if (s.elapsed != null) extra.push(`${fmtDur(s.elapsed)} elapsed`);
  if (s.mbps) extra.push(`${s.mbps} MB/s`);
  else if (s.rate) extra.push(`${fmtN(s.rate)} photos/min`);
  return bits.join("") + (extra.length ? `<br><span class="muted">${extra.join(" · ")}</span>` : "");
}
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
    const before = document.activeElement;
    $("#dialog").hidden = false;
    // Enter presses the focused button: Cancel first for anything that can't be undone
    (danger ? $("#dlgCancel") : ok).focus();
    const close = (v) => { $("#dialog").hidden = true; if (before && before.focus) before.focus(); ok.onclick = $("#dlgCancel").onclick = null; res(v); };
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
    b.innerHTML = `<b>${esc(base(l.root))}</b><span>${fmtN(Math.max(l.count, l.dupe_count || 0))} photos · ${esc(l.root)}</span>`;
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
  S.root = root;
  if (S.mode !== "blur") await startDupScan();
  else { await api.start_scan(root); pollScan(); }
  S.settings = await api.save_settings({ lastRoot: root });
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
  $("#libMeta").textContent = `${root}${lib && lib.count ? " · " + fmtN(lib.count) + " photos scored for blur" : ""}${lib && lib.errors ? " · " + fmtN(lib.errors) + " unreadable" : ""}`;
  await refresh(!keepScroll || changed);
}

/* ---------------------------------------------------------------- mode tabs */
function setMode(m) {
  if (m === S.mode) return;
  S.mode = m;
  S.sel.clear();
  api.save_settings({ mode: m });
  applyMode();
  refresh(true);
}
function applyMode() {
  const d = S.mode === "dupes", b = S.mode === "blur";
  $("#tabBlur").classList.toggle("active", b);
  $("#tabDupes").classList.toggle("active", d);
  $("#tabClutter").classList.toggle("active", S.mode === "clutter");
  $("#tabVideos").classList.toggle("active", S.mode === "videos");
  $("#tabTrash").classList.toggle("active", isTrash());
  $("#actMove").hidden = $("#actRecycle").hidden = isTrash();
  $("#actRestore").hidden = $("#actDelete").hidden = !isTrash();
  $("#blurPanel").hidden = !b;
  $("#rescan").hidden = !b;
  $("#dupExport").hidden = !d;
  $("#actKeep").hidden = d || isTrash();
  $("#grid").classList.toggle("groups", d);
  $("#hintLine").textContent = d
    ? "Green = suggested keeper · Click to select · Double-click to compare side by side"
    : b ? "Click to select · Double-click to inspect · Shift-click for a range"
    : isTrash() ? "Click to select · Double-click to inspect or play · Shift-click for a range"
    : S.mode === "videos" ? "Click to select · Double-click to play · Keep hides a video for good"
    : "Click to select · Double-click to inspect · Keep hides a picture for good";
  document.querySelector('#moreMenu [data-act="import"]').hidden = !b;
}
$("#tabBlur").onclick = () => setMode("blur");
$("#tabDupes").onclick = () => setMode("dupes");
$("#tabClutter").onclick = () => setMode("clutter");
$("#tabVideos").onclick = () => setMode("videos");
$("#tabTrash").onclick = () => setMode("trash");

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

/* Where the user is in the list: the photos on screen (and the ones after and before, in
   case those go), with their position, so a reload can put the same photo back there. */
function placeMark() {
  const rv = $("#review"), top = rv.getBoundingClientRect().top + $(".toolbar").offsetHeight;
  if (rv.scrollTop < 5) return null;
  const cards = [...document.querySelectorAll("#grid .card:not(.gone)")].filter((c) => !c.closest(".dgroup.gone"));
  const marks = cards.map((c) => ({ path: S.items[+c.dataset.i].path, y: c.getBoundingClientRect().top, b: c.getBoundingClientRect().bottom }));
  let k = marks.findIndex((m) => m.b > top + 20);
  if (k < 0) k = marks.length;
  return { scroll: rv.scrollTop, order: marks.slice(k).concat(marks.slice(0, k).reverse()) };
}
function restorePlace(m) {
  if (!m) return;
  const rv = $("#review");
  rv.scrollTop = m.scroll;
  const at = new Map(S.items.map((it, i) => [it.path, i]));
  const hit = m.order.find((x) => at.has(x.path));
  if (hit) rv.scrollTop += cardEl(at.get(hit.path)).getBoundingClientRect().top - hit.y;
}

/* Reload what is loaded now in one go, and stay at the same photo. */
async function reloadInPlace(tok) {
  const dup = S.mode === "dupes", c = isFileMode(), root = S.root;
  const n = Math.max(dup ? GROUP_PAGE : PAGE, dup ? S.groups.length : S.items.length);
  const get = () => dup ? api.dupe_groups(root, S.dupKind, 0, n)
    : c ? filePage(root, 0, n)
    : api.query(root, S.threshold, S.folder, S.showKept, S.sort, 0, n);
  const sum = dup ? S.dupSum : fileSum();
  const r = (dup || c) && !(sum && sum.scanned) ? { total: 0, bytes: 0, items: [], groups: [] } : await get();
  if (tok !== refreshToken) return;
  if (overlayOpen()) { S.needsRefresh = true; return; }  // opened meanwhile; it relies on the current list
  const mark = placeMark(), rows = dup ? r.groups : r.items;
  S.items = dup ? [] : rows; S.groups = []; S.lastIdx = null;  // renderGroups fills both itself
  S.total = r.total; S.bytes = r.bytes || 0;
  S.offset = rows.length; S.done = rows.length >= r.total;
  $("#grid").innerHTML = "";
  if (dup) renderGroups(rows); else (c ? renderClutter : renderCards)(rows, 0);
  updateCount();
  restorePlace(mark);
  // the end of the list may have been in view all along, so the observer stays silent
  if (!S.done && $("#sentinel").getBoundingClientRect().top < $("#review").getBoundingClientRect().bottom + 800) loadMore(tok);
}

let refreshToken = 0;
/* refresh(true) starts the list again from the top (new tab, filter or folder);
   refresh() updates it and keeps the user's place. */
async function refresh(reset) {
  if (!S.root) return;
  if (!reset && overlayOpen()) { S.needsRefresh = true; return; }  // the viewer counts on the current list
  const next = reset ? loadMore : reloadInPlace;
  const tok = ++refreshToken;
  if (reset) {
    S.items = []; S.groups = []; S.offset = 0; S.done = false; S.lastIdx = null;
    $("#grid").innerHTML = "";
    $("#review").scrollTop = 0;
  }
  if (!isFileMode()) $("#clutStart").hidden = true;
  if (S.mode !== "clutter") $("#clutPanel").hidden = true;
  if (S.mode !== "videos") $("#vidPanel").hidden = true;
  if (!isTrash()) $("#trashPanel").hidden = true;
  if (S.mode === "dupes") {
    if (reset) S.dupSum = null;
    const sum = await api.dupe_summary(S.root);
    if (tok !== refreshToken) return;
    S.dupSum = sum;
    paintDupPanel();
    await next(tok);
    return;
  }
  $("#dupPanel").hidden = true;
  $("#dupStart").hidden = true;
  if (S.mode === "clutter") {
    if (reset) S.clutSum = null;
    const sum = await api.clutter_summary(S.root);
    if (tok !== refreshToken) return;
    S.clutSum = sum;
    paintClutPanel();
    await next(tok);
    return;
  }
  if (S.mode === "videos") {
    if (reset) S.vidSum = null;
    const sum = await api.video_summary(S.root);
    if (tok !== refreshToken) return;
    S.vidSum = sum;
    paintVidPanel();
    await next(tok);
    return;
  }
  if (isTrash()) {
    $("#clutStart").hidden = true;
    if (reset) S.trashSum = null;
    const sum = await api.trash_summary(S.root);
    if (tok !== refreshToken) return;
    S.trashSum = sum;
    paintTrashPanel();
    await next(tok);
    return;
  }
  const [h] = await Promise.all([api.histogram(S.root), loadFolders()]);
  if (tok !== refreshToken) return;
  S.hist = h;
  paintHist();
  await next(tok);
}

async function loadMore(tok = refreshToken) {
  // a newer refresh may start while an older page is still loading; only same-refresh calls wait
  if ((S.loading && S.loadingTok === tok) || S.done || !S.root) return;
  S.loading = true;
  S.loadingTok = tok;
  if (S.mode === "dupes") {
    try {
      if (!S.dupSum || !S.dupSum.scanned) { updateCount(); return; }  // summary not loaded yet, or never scanned
      const r = await api.dupe_groups(S.root, S.dupKind, S.offset, GROUP_PAGE);
      if (tok !== refreshToken) return;
      S.total = r.total;
      S.offset += r.groups.length;
      S.done = r.groups.length < GROUP_PAGE;
      renderGroups(r.groups);
      updateCount();
    } finally { if (S.loadingTok === tok) S.loading = false; }
    const rv = $("#review");
    if (!S.done && rv.scrollHeight <= rv.clientHeight + 900) loadMore(tok);
    return;
  }
  try {
    const c = isFileMode(), sum = fileSum();
    if (c && !(sum && sum.scanned)) { S.total = 0; updateCount(); return; }
    const r = c ? await filePage(S.root, S.offset, PAGE)
      : await api.query(S.root, S.threshold, S.folder, S.showKept, S.sort, S.offset, PAGE);
    if (tok !== refreshToken) return;
    S.total = r.total; S.bytes = r.bytes;
    const start = S.items.length;
    S.items.push(...r.items);
    S.offset += r.items.length;
    S.done = r.items.length < PAGE;
    (c ? renderClutter : renderCards)(r.items, start);
    updateCount();
  } finally { if (S.loadingTok === tok) S.loading = false; }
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

const fmtTaken = (t) => t ? t.slice(0, 16).replace(/^(\d{4}):(\d\d):(\d\d)/, "$1-$2-$3") : "";
const thumbHtml = (it) => `<img loading="lazy" decoding="async" alt="" src="${esc(imgUrl("thumb", it.path))}" onload="this.parentNode.classList.add('loaded')" onerror="this.parentNode.classList.add('loaded');this.outerHTML='<div class=noimg>${it.kind === "video" ? "▶ video" : "no preview"}</div>'">`;

const whyOf = (it) => !isTrash() ? it.why : it.at
  ? "moved " + new Date(it.at * 1000).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" }) : "not in History";

/* ---------------------------------------------------------------- _ToDelete */
function paintTrashPanel() {
  const c = S.trashSum.cats, n = c.image.files + c.video.files;
  $("#trashPanel").hidden = false;
  if (S.trashCat && !c[S.trashCat].files) S.trashCat = "";
  $("#trashChips").innerHTML = [["", "All", n], ["image", "Photos", c.image.files], ["video", "Videos", c.video.files]]
    .filter(([k, , x]) => !k || x)
    .map(([k, label, x]) => `<button class="chip ${k === S.trashCat ? "on" : ""}" data-k="${k}">${label} <span>${fmtN(x)}</span></button>`).join("");
  $("#trashTotal").textContent = n ? `${fmtN(n)} files · ${fmtBytes(c.image.bytes + c.video.bytes)}` : "empty";
  $("#trashHint").textContent = "These still take up space. Put back what you want to keep, then delete the rest."
    + (S.trashSum.other ? ` Also holds ${fmtN(S.trashSum.other)} other files, such as sidecar files that follow their photo.` : "");
  $("#trashEmpty").disabled = !n && !S.trashSum.other;
  $("#trashSort").value = S.trashSort;
}
$("#trashChips").onclick = (e) => {
  const b = e.target.closest(".chip");
  if (!b) return;
  S.trashCat = b.dataset.k;
  S.sel.clear();
  refresh(true);
};
$("#trashSort").onchange = (e) => { S.trashSort = e.target.value; refresh(true); };
$("#trashEmpty").onclick = () => emptyToDelete();
$("#actRestore").onclick = async () => {
  const paths = [...S.sel];
  const r = await runJob(() => api.start_restore(S.root, paths), "Putting photos back", "Restored");
  if (r) afterMove(r, paths, "Restored");
};
$("#actDelete").onclick = async () => {
  const paths = [...S.sel];
  const ok = await confirmDlg(`Permanently delete ${fmtN(paths.length)} ${paths.length === 1 ? "file" : "files"}?`,
    "<p>They are deleted for good – they do <b>not</b> go to the Recycle Bin and can't be put back. Live Photo clips and .json / .xmp / .aae files that belong to them go too.</p>",
    "Delete permanently", true);
  if (!ok) return;
  const r = await runJob(() => api.start_delete(S.root, paths), "Deleting for good", "Deleted");
  if (r) afterMove(r, paths, "Deleted");
};

/* ---------------------------------------------------------------- clutter */
function renderClutter(items, start) {
  const frag = document.createDocumentFragment();
  items.forEach((it, k) => {
    const c = document.createElement("div");
    c.className = "card dcard" + (S.sel.has(it.path) ? " sel" : "");
    c.dataset.i = start + k;
    const dims = it.w ? `${it.w}×${it.h}` : "";
    c.innerHTML = `<div class="ph">${thumbHtml(it)}${it.dur ? `<span class="dur">▶ ${fmtDurS(it.dur)}</span>` : ""}</div><span class="tick"></span>
      <div class="dmeta"><div class="name" title="${esc(it.rel)}">${esc(it.rel)}</div>
      <div class="small"><b>${dims}</b>${dims ? " · " : ""}${fmtBytes(it.size)}${it.taken ? " · " + esc(fmtTaken(it.taken)) : ""}</div>
      <div class="small why">${esc(whyOf(it))}</div></div>`;
    frag.appendChild(c);
  });
  $("#grid").appendChild(frag);
}

function paintClutPanel() {
  const sum = S.clutSum, scanned = sum && sum.scanned;
  const dscan = S.dupScanning && S.dupRoot === S.root;
  $("#clutPanel").hidden = !scanned;
  showScanFirst(scanned, dscan);
  if (!scanned) return;
  const c = sum.cats;
  const all = Object.values(c).reduce((a, x) => ({ files: a.files + x.files, bytes: a.bytes + x.bytes }), { files: 0, bytes: 0 });
  if (S.clutCat && !c[S.clutCat].files) S.clutCat = "";
  $("#clutChips").innerHTML = [["", "All", all.files]]
    .concat(Object.keys(CLUT_CATS).filter((k) => c[k].files).map((k) => [k, CLUT_CATS[k][0], c[k].files]))
    .map(([k, label, n]) => `<button class="chip ${k === S.clutCat ? "on" : ""}" data-k="${k}">${esc(label)} <span>${fmtN(n)}</span></button>`).join("");
  $("#clutTotal").textContent = all.files ? `${fmtN(all.files)} files · ${fmtBytes(all.bytes)}` : "nothing found";
  $("#clutHint").textContent = S.clutCat ? CLUT_CATS[S.clutCat][1]
    : dscan ? "The scan is still running – more may appear."
    : "Nothing is pre-selected – pick a group above and choose what to move. Keep hides a picture for good.";
  $("#clutSort").value = S.clutSort;
}
$("#clutChips").onclick = (e) => {
  const b = e.target.closest(".chip");
  if (!b) return;
  S.clutCat = b.dataset.k;
  S.sel.clear();
  refresh(true);
};
$("#clutSort").onchange = (e) => { S.clutSort = e.target.value; refresh(true); };
$("#clutStartBtn").onclick = startDupScan;

/* ---------------------------------------------------------------- videos */
function showScanFirst(scanned, dscan) {
  const v = S.mode === "videos";
  $("#clutStart").hidden = !!scanned || dscan;
  $("#clutStartIcon").textContent = v ? "▶" : "✉";
  $("#clutStartMsg").textContent = v
    ? "See every video with its length – short accidental clips, iPhone Live Photo clips and the biggest files – and play them before you decide."
    : "Find messenger pictures (WhatsApp, Viber, Telegram…), screenshots and pictures made automatically by apps.";
}

function paintVidPanel() {
  const sum = S.vidSum, scanned = sum && sum.scanned;
  const dscan = S.dupScanning && S.dupRoot === S.root;
  $("#vidPanel").hidden = !scanned;
  showScanFirst(scanned, dscan);
  if (!scanned) return;
  const c = sum.cats;
  if (S.vidCat && !c[S.vidCat].files) S.vidCat = "";
  $("#vidChips").innerHTML = [["", "All videos", c.all.files]]
    .concat(Object.keys(VID_CATS).filter((k) => c[k].files).map((k) => [k, VID_CATS[k][0], c[k].files]))
    .map(([k, label, n]) => `<button class="chip ${k === S.vidCat ? "on" : ""}" data-k="${k}">${esc(label)} <span>${fmtN(n)}</span></button>`).join("");
  const hours = sum.seconds / 3600;
  $("#vidTotal").textContent = c.all.files
    ? `${fmtN(c.all.files)} videos · ${fmtBytes(c.all.bytes)}${sum.seconds ? " · " + (hours >= 1 ? hours.toFixed(1) + " h" : Math.round(sum.seconds / 60) + " min") : ""}`
    : "no videos";
  $("#vidHint").textContent = S.vidCat ? VID_CATS[S.vidCat][1]
    : "Nothing is pre-selected. Double-click a video to play it before you decide.";
  $("#vidMissing").hidden = !sum.no_length;
  $("#vidMissingTxt").textContent = dscan ? `Reading video lengths… ${fmtN(sum.no_length)} to go.`
    : `${fmtN(sum.no_length)} videos don't have a length yet, so they can't be sorted into short clips.`;
  $("#vidRead").hidden = dscan;
  $("#vidSort").value = S.vidSort;
}
$("#vidChips").onclick = (e) => {
  const b = e.target.closest(".chip");
  if (!b) return;
  S.vidCat = b.dataset.k;
  S.sel.clear();
  refresh(true);
};
$("#vidSort").onchange = (e) => { S.vidSort = e.target.value; refresh(true); };
$("#vidRead").onclick = startDupScan;

/* ---------------------------------------------------------------- duplicates */
function paintDupPanel() {
  const sum = S.dupSum, scanned = sum && sum.scanned;
  const dscan = S.dupScanning && S.dupRoot === S.root;
  $("#dupPanel").hidden = !scanned;
  $("#dupStart").hidden = !!scanned || dscan;
  if (!scanned) return;
  const t = sum.types;
  const chips = [["", "All", Object.values(t).reduce((a, x) => a + x.groups, 0)]]
    .concat(Object.keys(DUP_TYPES).filter((k) => t[k].groups).map((k) => [k, DUP_TYPES[k][0], t[k].groups]));
  if (S.dupKind && !t[S.dupKind].groups) S.dupKind = "";
  $("#dupChips").innerHTML = chips.map(([k, label, n]) =>
    `<button class="chip ${k === S.dupKind ? "on" : ""} ${k}" data-k="${k}">${esc(label)} <span>${fmtN(n)}</span></button>`).join("");
  const files = t.exact.files + t.same.files, bytes = t.exact.bytes + t.same.bytes;
  $("#dupSaving").textContent = files ? `${fmtN(files)} extra copies · ${fmtBytes(bytes)}` : "no extra copies";
  $("#dupHint").textContent = S.dupKind ? DUP_TYPES[S.dupKind][1]
    : sum.pending ? `${fmtN(sum.pending)} photos not read yet – results grow as the scan runs.`
    : `${fmtN(sum.scanned)} files checked. Pick a type above, or review everything.`;
  $("#dupSharp").hidden = !(S.dupKind === "similar" && sum.unscored);
  $("#dupSharpTxt").textContent = S.scanning ? "Checking sharpness – suggestions appear when it's done."
    : `${fmtN(sum.unscored)} of these photos weren't checked for blur yet, so the sharpest isn't known.`;
  $("#dupSharpBtn").hidden = !!S.scanning;
  $("#dupSuggest").disabled = !files;
  $("#dupScan").textContent = dscan ? "Scanning…" : "↻ Scan again";
  $("#dupScan").disabled = dscan;
}
$("#dupChips").onclick = (e) => {
  const b = e.target.closest(".chip");
  if (!b) return;
  S.dupKind = b.dataset.k;
  S.sel.clear();
  refresh(true);
};
$("#dupSharpBtn").onclick = async () => {
  if (await api.start_scan(S.root)) { await pollScan(); paintDupPanel(); }
};
async function startDupScan() {
  if (await api.start_dupe_scan(S.root)) {
    S.dupRoot = S.root; S.dupScanning = true;
    S.mode === "clutter" ? paintClutPanel() : S.mode === "videos" ? paintVidPanel() : S.mode === "dupes" && paintDupPanel();
    pollDupes();
  }
}
$("#dupScan").onclick = startDupScan;
$("#dupStartBtn").onclick = startDupScan;
$("#dupExport").onclick = async () => {
  const f = await api.export_dupes(S.root);
  if (f) toast("Saved " + base(f));
};
$("#dupSuggest").onclick = async () => {
  const kinds = S.dupKind ? [S.dupKind] : ["exact", "same"];
  if (!kinds.every((k) => k === "exact" || k === "same")) { toast("Nothing is suggested for this type – pick photos yourself."); return; }
  const items = await api.dupe_suggested(S.root, kinds);
  const paths = items.map((x) => x.path);
  items.forEach((x) => { S.sel.add(x.path); S.sizes.set(x.path, x.size); });
  document.querySelectorAll("#grid .card").forEach((c) => {
    const it = S.items[+c.dataset.i];
    if (it) c.classList.toggle("sel", S.sel.has(it.path));
  });
  updateSel();
  toast(`Selected ${fmtN(paths.length)} extra copies – the best copy of each stays`);
};

function renderGroups(groups) {
  const frag = document.createDocumentFragment();
  for (const g of groups) {
    const gi = S.groups.length;
    S.groups.push(g);
    const sec = document.createElement("section");
    sec.className = "dgroup " + g.type;
    sec.dataset.g = gi;
    const head = `<div class="dg-head"><span class="dg-type ${g.type}">${esc(DUP_TYPES[g.type][0])}</span>
      <span class="muted small">${g.members.length} files${g.saving ? " · " + fmtBytes(g.saving) + " to free" : ""}</span>
      <span class="grow"></span>${g.sharpest ? `<button class="btn ghost small dg-rest" title="Select every photo in this group except the sharpest">Select others</button>` : ""}${canCompare(g) ? `<button class="btn ghost small dg-cmp">Compare</button>` : ""}${g.type === "case" ? "" : `<button class="btn ghost small dg-ok" title="Hide this group – they are different photos">Not duplicates</button>`}</div>`;
    const cards = g.members.map((m) => {
      const i = S.items.length;
      S.items.push(Object.assign({ group: gi }, m));
      const isVid = m.kind === "video";
      const dims = m.w ? `${m.w}×${m.h}` : "";
      const tag = { best: `<span class="badge best">Keep · ${g.sharpest ? "sharpest" : "best"}</span>`, manual: `<span class="badge very">On NAS</span>`,
        extra: "", review: "" }[m.role];
      const ph = g.type === "case" ? `<div class="noimg">Aa</div>`
        : `<img loading="lazy" decoding="async" alt="" src="${esc(imgUrl("thumb", m.path))}" onload="this.parentNode.classList.add('loaded')" onerror="this.parentNode.classList.add('loaded');this.outerHTML='<div class=noimg>${isVid ? "▶ video" : "no preview"}</div>'">`;
      return `<div class="card dcard ${m.role}${S.sel.has(m.path) ? " sel" : ""}" data-i="${i}">
        <div class="ph">${ph}</div>${tag}${m.role === "manual" ? "" : `<span class="tick"></span>`}
        <div class="dmeta"><div class="name" title="${esc(m.rel)}">${esc(m.rel)}</div>
        <div class="small"><b>${dims}</b>${dims ? " · " : ""}${fmtBytes(m.size)}${m.taken ? " · " + esc(m.taken.slice(0, 16).replace(/^(\d{4}):(\d\d):(\d\d)/, "$1-$2-$3")) : ""}</div>
        <div class="small why">${esc(m.why)}${m.camera ? " · " + esc(m.camera) : ""}</div></div></div>`;
    }).join("");
    sec.innerHTML = head + `<div class="dg-row">${cards}</div>`;
    frag.appendChild(sec);
  }
  $("#grid").appendChild(frag);
}
const canCompare = (g) => g.type !== "case" && g.members.length > 1 && g.members.every((m) => m.kind !== "video");
async function hideGroup(gi) {
  const g = S.groups[gi], sec = $(`#grid .dgroup[data-g="${gi}"]`);
  await api.dupe_ignore([g.key]);
  g.hidden = true;
  g.members.forEach((m) => S.sel.delete(m.path));
  if (sec) { sec.classList.add("gone"); setTimeout(() => sec.remove(), 260); }
  updateSel();
  toast("Hidden – these won't show as duplicates again");
}
$("#grid").addEventListener("click", (e) => {
  const b = e.target.closest(".dg-ok, .dg-cmp, .dg-rest");
  if (!b) return;
  e.stopPropagation();
  const gi = +b.closest(".dgroup").dataset.g;
  if (b.classList.contains("dg-rest")) {
    cMembers(gi).forEach((i) => setSel(i, S.items[i].role !== "best"));
    updateSel();
  } else if (b.classList.contains("dg-ok")) hideGroup(gi); else openCompare(S.items.findIndex((it) => it.group === gi));
}, true);

function updateCount() {
  // called right after a page arrives (S.total is fresh), so no loading check here
  $("#empty").hidden = S.total > 0 || (S.mode === "dupes" && !(S.dupSum && S.dupSum.scanned))
    || (S.mode === "clutter" && !(S.clutSum && S.clutSum.scanned))
    || (S.mode === "videos" && !(S.vidSum && S.vidSum.scanned)) || (isTrash() && !S.trashSum);
  if (isTrash()) {
    const off = S.trashSum && !S.trashSum.reachable;
    $("#count").textContent = S.total ? `${fmtN(S.total)} files · ${fmtBytes(S.bytes)}` : "";
    $("#emptyMsg").textContent = off ? "This folder can't be opened right now." : "Nothing in _ToDelete.";
    $("#emptyHint").textContent = off ? "Is the NAS or drive on?" : "Photos you move out of the way show up here.";
  } else if (isFileMode()) {
    $("#count").textContent = S.total ? `${fmtN(S.total)} ${S.mode === "videos" ? "videos" : "files"} · ${fmtBytes(S.bytes)}` : "";
    $("#emptyMsg").textContent = S.mode === "videos" ? "No videos here." : "No clutter found here.";
    $("#emptyHint").textContent = S.dupScanning ? "The scan is still running – more may appear." : "";
  } else if (S.mode === "dupes") {
    $("#count").textContent = S.total ? `${fmtN(S.total)} groups` : "";
    $("#emptyMsg").textContent = "No duplicates found here.";
    $("#emptyHint").textContent = S.dupScanning ? "The scan is still running – more may appear." : "";
  } else {
    const lib = S.libs.find((l) => l.root === S.root);
    const unscored = lib && !lib.count && !S.scanning;
    $("#count").textContent = S.total ? `${fmtN(S.total)} photos below cut-off · ${fmtBytes(S.bytes)}` : "";
    $("#emptyMsg").textContent = unscored ? "This folder hasn't been checked for blur yet." : "No photos below this cut-off.";
    $("#emptyHint").textContent = unscored ? "" : "Move the slider right to include softer photos.";
  }
  const lib = S.libs.find((l) => l.root === S.root);
  $("#blurStart").hidden = S.mode !== "blur" || !lib || lib.count > 0 || !!S.scanning;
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
  if (!c) return;
  const i = +c.dataset.i;
  if (S.mode === "dupes" && canCompare(S.groups[S.items[i].group])) openCompare(i); else openViewer(i);  // the two clicks before it toggled the selection and back
});

function cardEl(i) { return $(`#grid .card[data-i="${i}"]`); }
function setSel(i, on) {
  const it = S.items[i];
  if (!it || it.role === "manual") return;
  on ? S.sel.add(it.path) : S.sel.delete(it.path);
  if (on) S.sizes.set(it.path, it.size || 0);
  const c = cardEl(i);
  if (c) c.classList.toggle("sel", on);
}
function updateSel() {
  const n = S.sel.size;
  $("#actionbar").hidden = n === 0 || $("#review").hidden;
  let bytes = 0;
  S.sel.forEach((p) => { bytes += S.sizes.get(p) || 0; });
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
  updateSel();
  setTimeout(() => refresh(), 260);
}

// blur "keep" and clutter "keep" are separate: keeping a soft photo says nothing about whether it's clutter
const keepApi = (paths, on) => isFileMode() ? api.clutter_keep(paths, on) : on ? api.keep(paths) : api.unkeep(paths);
async function doKeep(paths) {
  if (!paths.length) return;
  await keepApi(paths, true);
  removeFromGrid(paths);
  toast(`Marked ${fmtN(paths.length)} as keep`, "Undo", async () => { await keepApi(paths, false); refresh(); });
}
$("#actKeep").onclick = () => doKeep([...S.sel]);

function everyCopySelected() {
  const n = S.mode === "dupes" ? S.groups.filter((g) => g.members.every((m) => S.sel.has(m.path))).length : 0;
  if (n) toast(`${n} group${n > 1 ? "s have" : " has"} every copy selected – leave at least one copy of each photo.`, null, null, 8000);
  return n > 0;
}
function refusedToast(r) { toast(`Not moved: ${base(r.failed[0].path)} – ${r.failed[0].error}`, null, null, 8000); }

$("#actMove").onclick = async () => {
  const paths = [...S.sel];
  if (everyCopySelected()) return;
  const ok = await confirmDlg(`Move ${fmtN(paths.length)} ${S.mode === "dupes" ? "duplicates" : "photos"}?`,
    `<p>They go to <b>${esc(S.root)}\\_ToDelete</b>, keeping their sub-folders. Live Photo clips and .json / .xmp / .aae files that belong to them go along. Nothing is deleted – you can undo this from History, or review them in the _ToDelete tab.</p>`,
    "Move to _ToDelete");
  if (!ok) return;
  const r = await runJob(() => api.start_move(S.root, paths, S.mode === "dupes"), "Moving to _ToDelete", "Moved");
  if (!r) return;
  if (r.refused) { refusedToast(r); return; }
  afterMove(r, paths, "Moved");
};

/* Runs a background move / recycle / undo and shows its progress. Resolves with
   the job's result, the refusal from start, or null if another job is running. */
async function runJob(start, title, verb, noun = "photos") {
  const st = await start();
  if (st.refused) return st;
  if (!st.started) { toast("Another move is still running – wait for it to finish."); return null; }
  const dlg = $("#jobDlg");
  const shown = setTimeout(() => { dlg.hidden = false; }, 300); // no flash for a handful of files
  $("#jobTitle").textContent = title;
  $("#jobBar").style.width = "0%";
  $("#jobPct").textContent = $("#jobMsg").textContent = $("#jobEta").innerHTML = "";
  const stop = $("#jobStop");
  stop.disabled = false;
  stop.textContent = "Stop";
  stop.onclick = async () => { stop.disabled = true; stop.textContent = "Stopping…"; await api.stop_job(); };
  let s;
  for (;;) {
    s = await api.job_status();
    if (!s.running) break;
    const pct = s.total ? Math.floor((s.done / s.total) * 100) : 0;
    $("#jobBar").style.width = pct + "%";
    $("#jobBar").parentElement.classList.toggle("indet", !s.total);
    $("#jobPct").textContent = s.total ? pct + "%" : "";
    $("#jobMsg").textContent = s.total ? `${verb} ${fmtN(s.done)} of ${fmtN(s.total)} ${noun}` : "Counting files…";
    $("#jobEta").innerHTML = etaHtml({ running: true, eta: s.eta, elapsed: s.elapsed, rate: s.rate });
    await new Promise((res) => setTimeout(res, 250));
  }
  clearTimeout(shown);
  dlg.hidden = true;
  return s.result;
}

$("#actRecycle").onclick = async () => {
  const paths = [...S.sel];
  if (everyCopySelected()) return;
  const nas = await api.is_network(S.root);  // also a share mapped to a drive letter
  const ok = await confirmDlg(`Send ${fmtN(paths.length)} photos to the Recycle Bin?`,
    `<p>${nas ? "<b>Careful:</b> this folder is on a network share, where Windows may delete files permanently instead of using the Recycle Bin. Prefer “Move to _ToDelete” for NAS folders." : "You can restore them from the Windows Recycle Bin."} Live Photo clips and .json / .xmp / .aae files that belong to them go along.</p>`,
    "Recycle", true);
  if (!ok) return;
  const r = await runJob(() => api.start_recycle(S.root, paths, S.mode === "dupes"), "Sending to the Recycle Bin", "Recycled");
  if (!r) return;
  if (r.refused) { refusedToast(r); return; }
  afterMove(r, paths, "Recycled");
};

function afterMove(r, paths, verb) {
  // files are handled in order, so after Stop only the first ones were touched; the rest stay selected
  const failed = new Set(r.failed.map((f) => f.path));
  const handled = r.stopped ? paths.slice(0, r.moved + r.failed.length) : paths;
  removeFromGrid(handled.filter((p) => !failed.has(p)));
  if (r.failed.length) toast(`${r.failed.length} could not be ${verb.toLowerCase()}: ${r.failed[0].error}`, null, null, 8000);
  const msg = r.stopped ? `Stopped – ${verb.toLowerCase()} ${fmtN(r.moved)} of ${nOf(paths.length, "photo")}`
    : `${verb} ${nOf(r.moved, "photo")}${r.along ? ` and ${nOf(r.along, "related file")}` : ""}`;
  if (r.left && r.left.length) toast(`${r.left.length} related files stayed: ${r.left[0].error}`, null, null, 8000);
  toast(msg, verb === "Moved" && r.moved ? "Undo" : null, () => undoBatch(r.batch), 8000);
  loadHistory();
}

async function undoBatch(batch) {
  const r = await runJob(() => api.start_undo(batch), "Putting photos back", "Restored");
  if (!r) return;
  toast(`Restored ${nOf(r.restored, "file")}${r.failed.length ? ` · ${r.failed.length} not restored` : ""}${r.stopped ? " · stopped" : ""}`);
  loadHistory();
  refresh();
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

async function emptyToDelete() {
  const td = S.root + "\\_ToDelete";
  toast("Checking _ToDelete…", null, null, 1500);
  const info = await api.todelete_info(S.root);
  if (!info.files) { toast(info.exists ? "_ToDelete is already empty." : "There is no _ToDelete folder here yet."); return; }
  const ok = await confirmDlg(`Permanently delete ${fmtN(info.files)} files (${fmtBytes(info.bytes)})?`,
    `<p>Everything in <b>${esc(td)}</b> is deleted for good – it does <b>not</b> go to the Recycle Bin, and these moves can no longer be undone from History.</p>`,
    "Delete permanently", true);
  if (!ok) return;
  const r = await runJob(() => api.start_empty_todelete(S.root), "Emptying _ToDelete", "Deleted", "files");
  if (!r) return;
  if (r.failed.length) toast(`${r.failed.length} could not be deleted: ${r.failed[0].error}`, null, null, 8000);
  toast(`${r.stopped ? "Stopped – deleted" : "Deleted"} ${fmtN(r.deleted)} files · ${fmtBytes(r.bytes)} freed`, null, null, 8000);
  loadHistory();
  if (isTrash()) { S.sel.clear(); refresh(true); }
}

/* ---------------------------------------------------------------- more menu */
$("#more").onclick = (e) => { e.stopPropagation(); $("#moreMenu").hidden = !$("#moreMenu").hidden; };
document.addEventListener("click", () => { $("#moreMenu").hidden = true; });
$("#moreMenu").onclick = async (e) => {
  const act = e.target.dataset.act;
  if (!act) return;
  if (act === "open") api.open_folder(S.root);
  if (act === "opentd") api.open_folder(S.root + "\\_ToDelete");
  if (act === "emptytd") emptyToDelete();
  if (act === "import") {
    const n = await api.import_csv(S.root);
    if (n != null) { toast(`Imported ${fmtN(n)} scores`); await loadLibs(S.root); }
  }
  if (act === "remove") {
    const ok = await confirmDlg("Remove this folder from the list?", `<p>Only the saved scores are forgotten. No photos are touched.</p>`, "Remove", true);
    if (ok) { await api.remove_library(S.root); S.root = null; await loadLibs(); }
  }
};
$("#blurStartBtn").onclick = async () => {
  if (await api.start_scan(S.root)) { S.scanning = true; $("#blurStart").hidden = true; pollScan(); }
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
      ? `${fmtN(s.done)} of ${fmtN(s.total)} photos${s.errors ? " · " + s.errors + " unreadable" : ""}`
      : s.message;
    $("#scanEta").innerHTML = etaHtml(s);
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
    if (S.mode === "blur" && s.root === S.root && s.done && s.done % 5 === 0 && Date.now() - (S.lastLive || 0) > 6000) {
      S.lastLive = Date.now();
      const atTop = $("#review").scrollTop < 200;
      if (atTop && !S.sel.size) refresh();
    }
    pollT = setTimeout(pollScan, 900);
  } else if (S.wasRunning) {
    toast(s.message || "Scan finished");
    await loadLibs(s.root);
    if (S.mode === "blur" && s.root === S.root) refresh();
  }
  S.wasRunning = s.running;
}

let dpollT;
async function pollDupes() {
  clearTimeout(dpollT);
  const s = await api.dupe_status();
  const card = $("#dupCard");
  S.dupScanning = s.running;
  S.dupRoot = s.root;
  if (s.running || s.phase === "stopped") {
    card.hidden = false;
    const pct = s.bytes_total ? Math.floor((s.bytes_done / s.bytes_total) * 100) : 0;
    $("#dupTitle").textContent = s.running ? (s.phase === "listing" ? "Finding files" : "Finding duplicates") : "Duplicates paused";
    $("#dupPct").textContent = s.phase === "scanning" ? pct + "%" : "";
    $("#dupBar").style.width = pct + "%";
    $("#dupBar").parentElement.classList.toggle("indet", s.phase === "listing");
    $("#dupMsg").textContent = s.phase === "scanning"
      ? `${fmtN(s.done)} of ${fmtN(s.total)} files · ${fmtBytes(s.bytes_done)} of ${fmtBytes(s.bytes_total)}${s.errors ? " · " + s.errors + " unreadable" : ""}`
      : s.message;
    $("#dupEta").innerHTML = etaHtml(s);
    const btn = $("#dupStop");
    btn.textContent = s.running ? "Pause" : "Resume";
    btn.onclick = async () => {
      if (s.running) await api.stop_dupe_scan(); else { await api.start_dupe_scan(s.root); }
      setTimeout(pollDupes, 300);
    };
  } else card.hidden = true;
  if (s.running) {
    // show groups as they appear, without disturbing a review in progress
    if (S.mode === "dupes" && s.root === S.root && Date.now() - (S.lastDLive || 0) > 15000
        && $("#review").scrollTop < 200 && !S.sel.size) {
      S.lastDLive = Date.now();
      refresh();
    }
    dpollT = setTimeout(pollDupes, 1000);
  } else if (S.dWasRunning) {
    toast(s.message || "Duplicate scan finished");
    await loadLibs(s.root);
    if (S.mode !== "blur") refresh();
  }
  S.dWasRunning = s.running;
}

/* ---------------------------------------------------------------- viewer */
const overlayOpen = () => !$("#viewer").hidden || !$("#cmp").hidden;

/* Zoom and pan for one or more photos that move together. z is relative to "fit"; fx, fy is
   the point of the photo (0..1) in the middle, so copies of different sizes stay in step.
   Shows the 2400 px version first and gets the original once more detail is needed. */
function makeZoom(stages, { padX = 0, padY = 0, fill = false, onchange }) {
  const Z = { z: 1, fx: 0.5, fy: 0.5 };
  const dpr = () => window.devicePixelRatio || 1;
  const live = () => stages.filter((s) => s.it && s.w);
  const fitW = (s) => {
    const k = Math.min((s.el.clientWidth - padX) / s.w, (s.el.clientHeight - padY) / s.h);
    return s.w * Math.max(0.001, fill ? k : Math.min(k, 1 / dpr()));  // small photos aren't blown up, except to compare
  };
  const main = () => live().sort((a, b) => b.w - a.w)[0];  // 100 % goes by the photo with the most pixels
  const real = () => { const s = main(); return s ? s.w / dpr() / fitW(s) : 1; };
  const zMax = () => Math.max(8, real() * 8);
  const zoomed = () => Z.z > 1.001;

  function layout() {
    const m = main();
    if (m) {  // no empty edges: keep the photo over the middle as far as it reaches
      const W = fitW(m) * Z.z, H = W * m.h / m.w;
      const lim = (f, size, box) => size <= box ? 0.5 : Math.min(1 - box / 2 / size, Math.max(box / 2 / size, f));
      Z.fx = lim(Z.fx, W, m.el.clientWidth);
      Z.fy = lim(Z.fy, H, m.el.clientHeight);
    }
    for (const s of stages) {
      s.el.classList.toggle("zoom", zoomed());
      if (!s.it || !s.w) continue;
      const W = fitW(s) * Z.z, H = W * s.h / s.w;
      s.img.style.width = W + "px";
      s.img.style.height = H + "px";
      s.img.style.transform = `translate(${s.el.clientWidth / 2 - Z.fx * W}px,${s.el.clientHeight / 2 - Z.fy * H}px)`;
      if (s.loaded && !s.orig && s.w > s.loaded + 2 && W * dpr() > s.loaded + 2) loadOriginal(s);
    }
    if (onchange) onchange(m ? Math.round(fitW(m) * Z.z * dpr() / m.w * 100) : null, zoomed());
  }
  function busy(s, on) { if (s.spin) s.spin.hidden = !on; }
  function loadOriginal(s) {
    s.orig = true;
    busy(s, true);
    const big = new Image(), seq = s.seq;
    big.onload = () => { if (seq !== s.seq) return; s.img.src = big.src; s.loaded = big.naturalWidth; busy(s, false); };
    big.onerror = () => { if (seq === s.seq) { busy(s, false); toast("The full-size photo could not be loaded"); } };
    big.src = imgUrl("full", s.it.path) + "&orig=1";
  }
  function show(s, it, onfail) {
    const seq = s.seq = (s.seq || 0) + 1;
    Object.assign(s, { it, w: 0, h: 0, loaded: 0, orig: false });
    s.img.classList.remove("ready");
    s.img.onload = s.img.onerror = null;
    s.img.removeAttribute("src");
    busy(s, !!it);
    if (!it) return;
    // the blur list only knows the size it was scored at, so ask for the real one
    const size = S.mode !== "blur" && it.w && it.h ? { w: it.w, h: it.h } : Promise.resolve(api.image_size(it.path)).catch(() => null);
    const pic = new Image();
    pic.onload = async () => {
      let d = await size;
      if (seq !== s.seq) return;
      const pw = pic.naturalWidth, ph = pic.naturalHeight;
      if (!d || !d.w || Math.abs(d.w / d.h - pw / ph) > 0.02 * (pw / ph)) d = { w: pw, h: ph };
      s.w = d.w; s.h = d.h; s.loaded = pw;
      s.img.src = pic.src;
      s.img.classList.add("ready");
      busy(s, false);
      layout();
    };
    pic.onerror = () => { if (seq === s.seq) { busy(s, false); if (onfail) onfail(); } };
    pic.src = imgUrl("full", it.path);
  }
  function zoomTo(z, s, e) {  // keep the point under the mouse where it is
    s = s && s.w ? s : main();
    if (!s) return;
    const r = s.el.getBoundingClientRect(), W = fitW(s), H = W * s.h / s.w;
    const dx = e ? e.clientX - r.left - r.width / 2 : 0, dy = e ? e.clientY - r.top - r.height / 2 : 0;
    const px = Z.fx + dx / (W * Z.z), py = Z.fy + dy / (H * Z.z);
    Z.z = Math.min(zMax(), Math.max(1, z));
    Z.fx = px - dx / (W * Z.z);
    Z.fy = py - dy / (H * Z.z);
    layout();
  }
  const toggle = (s, e) => { if (zoomed()) reset(); else zoomTo(real() > 1.02 ? real() : 2, s, e); };
  function reset() { Z.z = 1; Z.fx = Z.fy = 0.5; layout(); }

  for (const s of stages) {
    let d = null;
    const off = () => !s.it || !s.w;
    s.el.addEventListener("wheel", (e) => {
      if (off()) return;
      e.preventDefault();
      zoomTo(Z.z * Math.exp(-Math.max(-150, Math.min(150, e.deltaY)) * 0.002), s, e);
    }, { passive: false });
    s.el.addEventListener("pointerdown", (e) => {
      if (off() || e.button !== 0) return;
      d = { x: e.clientX, y: e.clientY, moved: false };
      s.el.setPointerCapture(e.pointerId);
    });
    s.el.addEventListener("pointermove", (e) => {
      if (!d || off()) return;
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (!d.moved && Math.hypot(dx, dy) < 4) return;
      d = { x: e.clientX, y: e.clientY, moved: true };
      s.el.classList.add("drag");
      const W = fitW(s) * Z.z;
      Z.fx -= dx / W;
      Z.fy -= dy / (W * s.h / s.w);
      layout();
    });
    s.el.addEventListener("pointerup", (e) => {
      if (d && !d.moved && !off()) toggle(s, e);  // a plain click: real size there, or back to fit
      d = null;
      s.el.classList.remove("drag");
    });
    s.el.addEventListener("pointercancel", () => { d = null; s.el.classList.remove("drag"); });
  }
  window.addEventListener("resize", layout);
  return { show, layout, reset, toggle: () => toggle() };
}
function paintZoom(pct, btn, p, zoomed) {
  $(p).textContent = pct == null ? "" : pct + "%";
  $(btn).textContent = zoomed ? "Fit" : "100%";
}
const vStageZ = { el: $("#vStage"), img: $("#vImg"), spin: $("#vLoading") };
const VZ = makeZoom([vStageZ], { padX: 140, padY: 90, onchange: (pct, z) => paintZoom(pct, "#vZoom", "#vPct", z) });
const selLabel = (it, key) => `${S.sel.has(it.path) ? "Selected ✓" : isTrash() ? "Select" : "Select for removal"} <kbd>${key}</kbd>`;

async function openViewer(i) {
  const it = S.items[i];
  if (!it) return;
  S.viewerIdx = i;
  $("#viewer").hidden = false;
  $("#vName").textContent = it.rel;
  $("#vMeta").textContent = S.mode === "dupes"
    ? `${it.w ? it.w + "×" + it.h + " · " : ""}${fmtBytes(it.size)}${it.taken ? " · " + it.taken : ""} · ${it.role === "best" ? "suggested keeper" : it.why}`
    : isFileMode()
    ? `${it.w ? it.w + "×" + it.h + " · " : ""}${it.dur ? fmtDurS(it.dur) + " · " : ""}${fmtBytes(it.size)}${it.taken ? " · " + fmtTaken(it.taken) : ""}${whyOf(it) ? " · " + whyOf(it) : ""}`
    : `Sharpness ${Math.round(it.score)}${it.size ? " · " + fmtBytes(it.size) : ""}${it.status === "keep" ? " · kept" : ""}`;
  $("#vKeep").hidden = S.mode === "dupes" || isTrash();
  $("#vSel").innerHTML = selLabel(it, "D");
  $("#vCompare").hidden = !(S.mode === "dupes" && canCompare(S.groups[it.group]));
  const img = $("#vImg"), vid = $("#vVid"), isVid = it.kind === "video";
  VZ.show(vStageZ, null);
  VZ.reset();
  stopVideo();
  img.hidden = isVid;
  vid.hidden = !isVid;
  $("#vNoPlay").hidden = true;
  $("#vZoom").hidden = isVid;
  $("#vStage").classList.toggle("video", isVid);
  if (isVid) {
    playVideo(it, i);
    return;
  }
  VZ.show(vStageZ, it, () => toast("Could not open this photo"));
}
/* ---------------------------------------------------------------- video player
   The built-in player (Edge WebView2) often plays only the sound of iPhone HEVC
   videos: there's no error, the picture just never appears. So each video is checked
   before and while it plays, and anything that can't be shown is converted on the fly
   (H.264, via ffmpeg) and streamed instead. Seeking in a converted video restarts the
   conversion at that point, so P.off is where the current stream starts. */
const P = { seq: 0, sid: 0, it: null, tx: false, off: 0, dur: 0, probe: null, dog: 0, hide: 0, dragging: false };
const HEVC_TYPE = 'video/mp4; codecs="hvc1.1.6.L93.B0"';
const fmtT = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${x}` : `${m}:${x}`;
};
const vNow = () => P.off + ($("#vVid").currentTime || 0);
const vDur = () => P.dur || (isFinite($("#vVid").duration) ? $("#vVid").duration : 0);

async function playVideo(it, i) {
  const seq = ++P.seq, vid = $("#vVid");
  Object.assign(P, { it, tx: false, off: 0, dur: it.dur || 0, probe: null });
  $("#vLoading").hidden = false;
  $("#vCtl").hidden = false;
  $("#vNote").hidden = true;
  paintCtl();
  let probe = { native: true, hevc: false, convert: false, dur: null };
  try { probe = Object.assign(probe, await api.video_probe(it.path)); } catch (e) { /* dev server without the API */ }
  if (seq !== P.seq || S.viewerIdx !== i) return;
  P.probe = probe;
  if (probe.dur) P.dur = probe.dur;
  const cantShow = !probe.native || (probe.hevc && !vid.canPlayType(HEVC_TYPE));
  if (cantShow && probe.convert) startConvert(0, seq);
  else if (cantShow && !probe.native) noPlay();
  else startNative(seq);
}

function startNative(seq) {
  const vid = $("#vVid");
  P.tx = false; P.off = 0;
  hookVideo(seq);
  vid.src = imgUrl("video", P.it.path);
  vid.play().catch(() => {});
}

function startConvert(at, seq = P.seq) {
  const vid = $("#vVid"), wasPaused = P.tx && vid.paused && vid.currentTime > 0;
  P.tx = true; P.off = Math.max(0, Math.min(at, Math.max(0, vDur() - 0.5)));
  $("#vLoading").hidden = false;
  $("#vNote").hidden = false;
  hookVideo(seq);
  vid.src = imgUrl("video", P.it.path) + "&tx=1&ss=" + P.off.toFixed(2);
  if (!wasPaused) vid.play().catch(() => {});
}

function hookVideo(seq) {
  const vid = $("#vVid");
  clearTimeout(P.dog);
  const sid = ++P.sid, mine = () => seq === P.seq && sid === P.sid;  // this video and this stream
  vid.onloadeddata = () => { if (mine()) $("#vLoading").hidden = true; };
  // the sound plays but there's no picture: the video track can't be decoded
  vid.onloadedmetadata = () => { if (mine() && !vid.videoWidth) cantPlay(); };
  vid.onplaying = () => {
    if (!mine()) return;
    $("#vLoading").hidden = true;
    clearTimeout(P.dog);
    P.dog = setTimeout(() => {
      const q = vid.getVideoPlaybackQuality ? vid.getVideoPlaybackQuality() : null;
      if (mine() && !vid.paused && (!vid.videoWidth || (q && q.totalVideoFrames === 0))) cantPlay();
    }, 1500);
    paintCtl();
  };
  vid.onwaiting = () => { if (mine()) $("#vLoading").hidden = false; };
  vid.onpause = vid.onplay = vid.onvolumechange = () => paintCtl();
  vid.ontimeupdate = vid.onprogress = vid.ondurationchange = () => { if (!P.dragging) paintCtl(); };
  vid.onended = () => { paintCtl(); showCtl(); };
  vid.onseeked = () => paintCtl();
  vid.onerror = () => { if (mine() && vid.getAttribute("src")) cantPlay(); };
}

function cantPlay() {
  if (!P.tx && P.probe && P.probe.convert) startConvert(vNow());
  else noPlay();
}

function noPlay() {
  const vid = $("#vVid");
  clearTimeout(P.dog);
  vid.onerror = null;
  vid.pause();
  vid.removeAttribute("src");
  vid.load();
  vid.hidden = true;
  $("#vCtl").hidden = $("#vNote").hidden = $("#vLoading").hidden = true;
  $("#vNoPlayWhy").textContent = P.probe && P.probe.hevc
    ? "It's an HEVC (H.265) video, as iPhones record, and this PC can't show those here."
    : "Its format isn't supported by the built-in player.";
  $("#vNoPlay").hidden = false;
}

function stopVideo() {
  const v = $("#vVid");
  P.seq++;
  clearTimeout(P.dog);
  v.onerror = v.onloadeddata = v.onloadedmetadata = v.onplaying = v.onwaiting = null;
  v.pause();
  v.removeAttribute("src");
  v.load();  // releases the stream from the NAS and stops any conversion
  $("#vCtl").hidden = $("#vNote").hidden = true;
}

function togglePlay() {
  const v = $("#vVid");
  if (v.hidden || !v.getAttribute("src")) return;
  if (v.ended && P.tx) { startConvert(0); return; }
  if (v.paused) v.play().catch(() => {}); else v.pause();
}

function seekTo(t) {
  const v = $("#vVid"), d = vDur();
  t = Math.max(0, d ? Math.min(t, d) : t);
  if (!P.tx) { v.currentTime = t; return; }
  const rel = t - P.off, b = v.buffered;
  for (let k = 0; k < b.length; k++) if (rel >= b.start(k) && rel <= b.end(k)) { v.currentTime = rel; return; }
  startConvert(t);  // not converted yet - start again from there
}

function paintCtl(at) {
  const v = $("#vVid"), d = vDur(), now = at != null ? at : vNow();
  const f = d ? Math.min(1, now / d) : 0;
  let buf = 0;
  if (v.buffered && v.buffered.length) buf = P.off + v.buffered.end(v.buffered.length - 1);
  $("#vFill").style.width = (f * 100) + "%";
  $("#vKnob").style.left = (f * 100) + "%";
  $("#vBuf").style.width = (d ? Math.min(100, (buf / d) * 100) : 0) + "%";
  $("#vCur").textContent = fmtT(now);
  $("#vLeft").textContent = d ? "−" + fmtT(d - now) : "";
  const playing = !v.paused && !v.ended;
  $("#vPlay").classList.toggle("playing", playing);
  $("#vPlay").title = playing ? "Pause (Space)" : "Play (Space)";
  $("#vMute").classList.toggle("muted", v.muted);
  $("#viewer").classList.toggle("playing", playing);
}

function showCtl() {
  $("#viewer").classList.remove("idle");
  clearTimeout(P.hide);
  P.hide = setTimeout(() => {
    const v = $("#vVid");
    if (!v.paused && !P.dragging) $("#viewer").classList.add("idle");
  }, 2500);
}

$("#vPlay").onclick = togglePlay;
$("#vMute").onclick = () => { const v = $("#vVid"); v.muted = !v.muted; };
$("#vVid").addEventListener("click", togglePlay);
$("#viewer").addEventListener("mousemove", showCtl);
(() => {
  const sc = $("#vScrub");
  const frac = (e) => { const r = sc.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)); };
  sc.addEventListener("pointerdown", (e) => {
    if (!vDur()) return;
    P.dragging = true;
    sc.setPointerCapture(e.pointerId);
    sc.classList.add("drag");
    paintCtl(frac(e) * vDur());
  });
  sc.addEventListener("pointermove", (e) => { if (P.dragging) paintCtl(frac(e) * vDur()); });
  const done = (e) => {
    if (!P.dragging) return;
    P.dragging = false;
    sc.classList.remove("drag");
    seekTo(frac(e) * vDur());
  };
  sc.addEventListener("pointerup", done);
  sc.addEventListener("pointercancel", done);
})();
function closeViewer() {
  const i = S.viewerIdx;
  stopVideo();
  VZ.show(vStageZ, null);
  $("#viewer").hidden = true;
  S.viewerIdx = -1;
  leftOverlay(i);
}
/* Back in the list: show the photo that was open last, and catch up on changes. */
function leftOverlay(i) {
  const c = cardEl(i);
  if (c) c.scrollIntoView({ block: "nearest" });
  if (S.needsRefresh) { S.needsRefresh = false; refresh(); }
}
$("#vOpen").onclick = () => api.open_file(S.items[S.viewerIdx].path);
function step(d) {
  const n = S.viewerIdx + d;
  if (n >= 0 && n < S.items.length) openViewer(n);
  if (n >= S.items.length - 5) loadMore();
}
$("#vZoom").onclick = VZ.toggle;
$("#vCompare").onclick = () => { const i = S.viewerIdx; closeViewer(); openCompare(i); };
$("#vClose").onclick = closeViewer;
$("#vPrev").onclick = () => step(-1);
$("#vNext").onclick = () => step(1);
$("#vReveal").onclick = () => api.reveal(S.items[S.viewerIdx].path);
$("#vKeep").onclick = () => viewerKeep();
$("#vSel").onclick = () => viewerSel();
async function viewerKeep() {
  const it = S.items[S.viewerIdx];
  await keepApi([it.path], true);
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

/* ---------------------------------------------------------------- side-by-side compare
   Two photos of one group; the left one stays while Next goes through the others, then on
   to the next group. */
const C = { gi: -1, left: -1, right: -1 };
$("#cPanes").innerHTML = [0, 1].map((k) => `<div class="c-pane" data-k="${k}">
  <div class="v-stage"><img class="z-img" alt="" draggable="false"><div class="spinner" hidden></div></div>
  <div class="c-cap"><div class="c-name"></div><div class="c-meta"></div><div class="muted small c-why"></div>
  <div class="c-acts"><button class="btn small primary" data-a="sel"></button><button class="btn small" data-a="full">Open alone</button><button class="btn small" data-a="reveal">Show in Explorer</button></div></div></div>`).join("");
const cPanes = [...document.querySelectorAll(".c-pane")];
const cStages = cPanes.map((p) => ({ el: p.querySelector(".v-stage"), img: p.querySelector("img"), spin: p.querySelector(".spinner") }));
const CZ = makeZoom(cStages, { padX: 16, padY: 16, fill: true, onchange: (pct, z) => paintZoom(pct, "#cZoom", "#cPct", z) });
const cMembers = (gi) => S.items.reduce((a, it, i) => { if (it.group === gi) a.push(i); return a; }, []);

function openCompare(i) {
  const it = S.items[i];
  if (!it) return;
  const ms = cMembers(it.group);
  C.gi = it.group;
  C.left = ms[0];  // the suggested keeper
  C.right = i === ms[0] ? ms[1] : i;
  $("#cmp").hidden = false;
  CZ.reset();
  cStages.forEach((s) => { s.it = null; });
  paintCompare();
}
function paintCompare() {
  const g = S.groups[C.gi], ms = cMembers(C.gi), pair = [S.items[C.left], S.items[C.right]];
  $("#cType").textContent = DUP_TYPES[g.type][0];
  $("#cPos").textContent = `${ms.length} photos · group ${fmtN(C.gi + 1)} of ${fmtN(S.total)}`;
  const most = (f) => f(pair[0]) === f(pair[1]) ? -1 : f(pair[0]) > f(pair[1]) ? 0 : 1;
  const sh = g.sharpest && pair[0].score && pair[1].score ? most((m) => Math.round(m.score)) : -1;
  const px = most((m) => (m.w || 0) * (m.h || 0)), sz = most((m) => m.size || 0);
  const hi = (on, t) => on ? `<b>${t}</b>` : t;
  pair.forEach((m, k) => {
    const p = cPanes[k];
    if (cStages[k].it !== m) CZ.show(cStages[k], m, () => toast("Could not open " + base(m.path)));
    p.classList.toggle("best", m.role === "best");
    p.classList.toggle("sel", S.sel.has(m.path));
    p.querySelector(".c-name").textContent = p.querySelector(".c-name").title = m.rel;
    p.querySelector(".c-meta").innerHTML = [m.w ? hi(px === k, `${m.w}×${m.h}`) : "", hi(sz === k && fmtBytes(pair[0].size) !== fmtBytes(pair[1].size), fmtBytes(m.size)),
      esc(m.taken ? m.taken.replace(/^(\d{4}):(\d\d):(\d\d)/, "$1-$2-$3") : "no date"), esc(m.camera || ""),
      g.type === "similar" && m.score != null ? hi(sh === k, `sharpness ${Math.round(m.score)}`) : ""].filter(Boolean).join(" · ");
    p.querySelector(".c-why").textContent = m.role === "best" ? `Suggested keeper${g.sharpest ? " – " + m.why : ""}` : m.why;
    p.querySelector('[data-a="sel"]').innerHTML = selLabel(m, k + 1);
  });
  $("#cStrip").innerHTML = ms.length < 3 ? "" : ms.map((i) =>
    `<button data-i="${i}" class="${i === C.left || i === C.right ? "on" : ""}" title="${esc(S.items[i].rel)}"><img alt="" src="${esc(imgUrl("thumb", S.items[i].path))}"></button>`).join("");
  $("#cPrev").disabled = !cStep(-1, true);
  $("#cNext").disabled = !cStep(1, true);
}
/* Next or previous photo on the right, then on to the next group. test: only say if there is one. */
function cStep(d, test) {
  const others = cMembers(C.gi).filter((i) => i !== C.left), k = others.indexOf(C.right) + d;
  if (k >= 0 && k < others.length) {
    if (!test) { C.right = others[k]; paintCompare(); }
    return true;
  }
  let gi = C.gi + d;
  while (S.groups[gi] && (S.groups[gi].hidden || !canCompare(S.groups[gi]))) gi += d;
  if (!S.groups[gi]) return false;
  if (!test) {
    const ms = cMembers(gi);
    openCompare(d > 0 ? ms[1] : ms[ms.length - 1]);
    if (gi >= S.groups.length - 5) loadMore().then(() => { if (!$("#cmp").hidden) paintCompare(); });
  }
  return true;
}
function cSelect(k) {
  const i = k ? C.right : C.left;
  setSel(i, !S.sel.has(S.items[i].path));
  updateSel();
  paintCompare();
}
function cSwap() { [C.left, C.right] = [C.right, C.left]; paintCompare(); }
function closeCompare(quiet) {
  const i = C.right;
  $("#cmp").hidden = true;
  cStages.forEach((s) => CZ.show(s, null));
  if (!quiet) leftOverlay(i);
}
$("#cClose").onclick = () => closeCompare();
$("#cZoom").onclick = CZ.toggle;
$("#cSwap").onclick = cSwap;
$("#cPrev").onclick = () => cStep(-1);
$("#cNext").onclick = () => cStep(1);
$("#cNot").onclick = async () => {
  const gi = C.gi;
  await hideGroup(gi);
  C.right = cMembers(gi).pop();  // so Next leaves this group
  if (C.right === C.left) C.left = cMembers(gi)[0];
  if (!cStep(1)) closeCompare();
};
$("#cStrip").onclick = (e) => {
  const b = e.target.closest("button"), i = b && +b.dataset.i;
  if (b && i !== C.left) { C.right = i; paintCompare(); }
};
$("#cPanes").addEventListener("click", (e) => {
  const b = e.target.closest("[data-a]");
  if (!b) return;
  const k = +b.closest(".c-pane").dataset.k, i = k ? C.right : C.left;
  if (b.dataset.a === "sel") cSelect(k);
  if (b.dataset.a === "reveal") api.reveal(S.items[i].path);
  if (b.dataset.a === "full") { openViewer(i); closeCompare(true); }
});
function compareKey(e) {
  const k = e.key.toLowerCase();
  if (e.key === "Escape") closeCompare();
  else if (e.key === "ArrowRight") cStep(1);
  else if (e.key === "ArrowLeft") cStep(-1);
  else if (k === "1" || k === "2") cSelect(+k - 1);
  else if (k === "s") cSwap();
  else if (k === " " || k === "z") { e.preventDefault(); CZ.toggle(); }
}

document.addEventListener("keydown", (e) => {
  if (!$("#dialog").hidden) { 
    if (e.key === "Escape") $("#dlgCancel").click();
    if (e.key === "Tab") {  // stay inside the dialog; Enter and Space press the focused button
      e.preventDefault();
      (document.activeElement === $("#dlgCancel") ? $("#dlgOk") : $("#dlgCancel")).focus();
    }
    return;
  }
  if (!$("#jobDlg").hidden) return;
  if (!$("#cmp").hidden) { compareKey(e); return; }
  if (!$("#viewer").hidden) {
    if (e.key === "Escape") closeViewer();
    else if (e.key === "ArrowRight") step(1);
    else if (e.key === "ArrowLeft") step(-1);
    else if (e.key.toLowerCase() === "k" && S.mode !== "dupes" && !isTrash()) viewerKeep();
    else if (e.key.toLowerCase() === "d") viewerSel();
    else if (e.key === " " && !$("#vVid").hidden) { e.preventDefault(); togglePlay(); showCtl(); }
    else if (e.key.toLowerCase() === "m" && !$("#vVid").hidden) { const v = $("#vVid"); v.muted = !v.muted; }
    else if (e.key === " " || e.key.toLowerCase() === "z") { e.preventDefault(); if ($("#vVid").hidden) VZ.toggle(); }
    return;
  }
  if (e.key.toLowerCase() === "k" && S.sel.size && S.mode !== "dupes" && !isTrash()) doKeep([...S.sel]);
  if (e.key === "Escape" && S.sel.size) $("#selNone").click();
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a" && !$("#review").hidden) { e.preventDefault(); $("#selAll").click(); }
});

/* ---------------------------------------------------------------- boot */
async function boot() {
  S.settings = await api.get_settings();
  S.img = await api.image_base();
  applyTheme(S.settings.theme);
  S.threshold = S.settings.threshold || 100;
  thr.value = S.threshold;
  showThr();
  $("#ver").textContent = "v" + S.settings.version;
  const shot = new URLSearchParams(location.search).get("shot");
  const MODES = ["dupes", "clutter", "videos"];
  S.mode = MODES.includes(shot) ? shot : shot ? "blur" : MODES.includes(S.settings.mode) ? S.settings.mode : "blur";
  if (shot === "dupes") S.dupKind = "same";
  applyMode();
  await pollScan();
  await pollDupes();
  await loadLibs();
  loadHistory();
  // dev-only: ?dev&shot=select|viewer|dupes sets up a state for README screenshots
  if (shot) setTimeout(() => {
    if (shot === "select") { [1, 2, 4, 5, 6].forEach((i) => setSel(i, true)); updateSel(); }
    if (shot === "viewer") openViewer(3);
    if (shot === "dupes") $("#dupSuggest").click();
  }, 600);
}
if (new URLSearchParams(location.search).has("dev")) boot();
else if (window.pywebview && window.pywebview.api && window.pywebview.api.get_settings) boot();
else window.addEventListener("pywebviewready", boot);
