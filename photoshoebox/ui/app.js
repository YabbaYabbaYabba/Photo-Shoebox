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
};
const VID_CATS = {
  short: ["Short clips", "Videos under 3 seconds – usually recorded by accident (pocket, wrong button)."],
  live: ["Live Photo clips", "The 2–3 second movie an iPhone saves with a Live Photo. The photo itself is next to it and stays – moving the clip only loses the motion."],
  large: ["Large", "Videos over 300 MB. Worth a look to decide if each is worth the space."],
};
const fmtDurS = (s) => s == null ? "" : s < 60 ? (s < 10 ? s.toFixed(1) : Math.round(s)) + " s"
  : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const isFileMode = () => S.mode === "clutter" || S.mode === "videos";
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
  similar: ["Similar shots", "Near-identical photos taken moments apart (bursts). Nothing is pre-selected – pick yourself."],
  case: ["Name case clash", "Two files whose names differ only in upper/lower case. Windows shows the same file for both, so sort these out on the NAS itself."],
};

/* ---------------------------------------------------------------- helpers */
const fmtBytes = (b) => b > 1e9 ? (b / 1e9).toFixed(2) + " GB" : b > 1e6 ? (b / 1e6).toFixed(1) + " MB" : Math.round(b / 1e3) + " KB";
const fmtN = (n) => (n || 0).toLocaleString();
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
  $("#blurPanel").hidden = !b;
  $("#rescan").hidden = !b;
  $("#dupExport").hidden = !d;
  $("#actKeep").hidden = d;
  $("#grid").classList.toggle("groups", d);
  $("#hintLine").textContent = d
    ? "Green = suggested keeper · Click to select · Double-click to compare full size"
    : b ? "Click to select · Double-click to inspect · Shift-click for a range"
    : S.mode === "videos" ? "Click to select · Double-click to play · Keep hides a video for good"
    : "Click to select · Double-click to inspect · Keep hides a picture for good";
  document.querySelector('#moreMenu [data-act="import"]').hidden = !b;
}
$("#tabBlur").onclick = () => setMode("blur");
$("#tabDupes").onclick = () => setMode("dupes");
$("#tabClutter").onclick = () => setMode("clutter");
$("#tabVideos").onclick = () => setMode("videos");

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
    S.items = []; S.groups = []; S.offset = 0; S.done = false; S.lastIdx = null;
    $("#grid").innerHTML = "";
  }
  if (!isFileMode()) $("#clutStart").hidden = true;
  if (S.mode !== "clutter") $("#clutPanel").hidden = true;
  if (S.mode !== "videos") $("#vidPanel").hidden = true;
  if (S.mode === "dupes") {
    if (reset) S.dupSum = null;
    const sum = await api.dupe_summary(S.root);
    if (tok !== refreshToken) return;
    S.dupSum = sum;
    paintDupPanel();
    await loadMore(tok);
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
    await loadMore(tok);
    return;
  }
  if (S.mode === "videos") {
    if (reset) S.vidSum = null;
    const sum = await api.video_summary(S.root);
    if (tok !== refreshToken) return;
    S.vidSum = sum;
    paintVidPanel();
    await loadMore(tok);
    return;
  }
  const [h] = await Promise.all([api.histogram(S.root), loadFolders()]);
  if (tok !== refreshToken) return;
  S.hist = h;
  paintHist();
  await loadMore(tok);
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
    const c = isFileMode(), sum = S.mode === "videos" ? S.vidSum : S.clutSum;
    if (c && !(sum && sum.scanned)) { S.total = 0; updateCount(); return; }
    const r = S.mode === "clutter" ? await api.clutter_items(S.root, S.clutCat, S.clutSort, S.offset, PAGE)
      : S.mode === "videos" ? await api.video_items(S.root, S.vidCat, S.vidSort, S.offset, PAGE)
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
      <div class="small why">${esc(it.why)}</div></div>`;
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
async function startDupScan() {
  if (await api.start_dupe_scan(S.root)) {
    S.dupRoot = S.root; S.dupScanning = true;
    S.mode === "clutter" ? paintClutPanel() : S.mode === "videos" ? paintVidPanel() : paintDupPanel();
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
      <span class="grow"></span>${g.type === "case" ? "" : `<button class="btn ghost small dg-ok" title="Hide this group – they are different photos">Not duplicates</button>`}</div>`;
    const cards = g.members.map((m) => {
      const i = S.items.length;
      S.items.push(Object.assign({ group: gi }, m));
      const isVid = m.kind === "video";
      const dims = m.w ? `${m.w}×${m.h}` : "";
      const tag = { best: `<span class="badge best">Keep · best</span>`, manual: `<span class="badge very">On NAS</span>`,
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
$("#grid").addEventListener("click", async (e) => {
  const b = e.target.closest(".dg-ok");
  if (!b) return;
  e.stopPropagation();
  const sec = b.closest(".dgroup"), g = S.groups[+sec.dataset.g];
  await api.dupe_ignore([g.key]);
  g.members.forEach((m) => S.sel.delete(m.path));
  sec.classList.add("gone");
  setTimeout(() => sec.remove(), 260);
  updateSel();
  toast("Hidden – these won't show as duplicates again");
}, true);

function updateCount() {
  // called right after a page arrives (S.total is fresh), so no loading check here
  $("#empty").hidden = S.total > 0 || (S.mode === "dupes" && !(S.dupSum && S.dupSum.scanned))
    || (S.mode === "clutter" && !(S.clutSum && S.clutSum.scanned))
    || (S.mode === "videos" && !(S.vidSum && S.vidSum.scanned));
  if (isFileMode()) {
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
  if (c) openViewer(+c.dataset.i);  // the two clicks before it toggled the selection and back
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
  setTimeout(() => refresh(true), 260);
}

// blur "keep" and clutter "keep" are separate: keeping a soft photo says nothing about whether it's clutter
const keepApi = (paths, on) => isFileMode() ? api.clutter_keep(paths, on) : on ? api.keep(paths) : api.unkeep(paths);
async function doKeep(paths) {
  if (!paths.length) return;
  await keepApi(paths, true);
  removeFromGrid(paths);
  toast(`Marked ${fmtN(paths.length)} as keep`, "Undo", async () => { await keepApi(paths, false); refresh(true); });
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
    `<p>They go to <b>${esc(S.root)}\\_ToDelete</b>, keeping their sub-folders. Live Photo clips and .json / .xmp / .aae files that belong to them go along. Nothing is deleted – you can undo this from History. When you're sure, use ⋯ → Empty _ToDelete folder.</p>`,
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
  if (r.failed.length) toast(`${r.failed.length} could not be moved: ${r.failed[0].error}`, null, null, 8000);
  const msg = r.stopped ? `Stopped – ${verb.toLowerCase()} ${fmtN(r.moved)} of ${fmtN(paths.length)} photos`
    : `${verb} ${fmtN(r.moved)} photos${r.along ? ` and ${fmtN(r.along)} files that belong to them` : ""}`;
  if (r.left && r.left.length) toast(`${r.left.length} related files stayed: ${r.left[0].error}`, null, null, 8000);
  toast(msg, verb === "Moved" && r.moved ? "Undo" : null, () => undoBatch(r.batch), 8000);
  loadHistory();
}

async function undoBatch(batch) {
  const r = await runJob(() => api.start_undo(batch), "Putting photos back", "Restored");
  if (!r) return;
  toast(`Restored ${fmtN(r.restored)} files${r.failed.length ? ` · ${r.failed.length} not restored` : ""}${r.stopped ? " · stopped" : ""}`);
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
      if (atTop && !S.sel.size) refresh(true);
    }
    pollT = setTimeout(pollScan, 900);
  } else if (S.wasRunning) {
    toast(s.message || "Scan finished");
    await loadLibs(s.root);
    if (S.mode === "blur" && s.root === S.root) refresh(true);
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
      refresh(true);
    }
    dpollT = setTimeout(pollDupes, 1000);
  } else if (S.dWasRunning) {
    toast(s.message || "Duplicate scan finished");
    await loadLibs(s.root);
    if (S.mode !== "blur") refresh(true);
  }
  S.dWasRunning = s.running;
}

/* ---------------------------------------------------------------- viewer */
let zoomed = false;
async function openViewer(i) {
  const it = S.items[i];
  if (!it) return;
  S.viewerIdx = i;
  $("#viewer").hidden = false;
  $("#vName").textContent = it.rel;
  $("#vMeta").textContent = S.mode === "dupes"
    ? `${it.w ? it.w + "×" + it.h + " · " : ""}${fmtBytes(it.size)}${it.taken ? " · " + it.taken : ""} · ${it.role === "best" ? "suggested keeper" : it.why}`
    : isFileMode()
    ? `${it.w ? it.w + "×" + it.h + " · " : ""}${it.dur ? fmtDurS(it.dur) + " · " : ""}${fmtBytes(it.size)}${it.taken ? " · " + fmtTaken(it.taken) : ""}${it.why ? " · " + it.why : ""}`
    : `Sharpness ${Math.round(it.score)}${it.size ? " · " + fmtBytes(it.size) : ""}${it.status === "keep" ? " · kept" : ""}`;
  $("#vKeep").hidden = S.mode === "dupes";
  $("#vSel").textContent = S.sel.has(it.path) ? "Selected ✓" : "Select for removal";
  setZoom(false);
  const img = $("#vImg"), vid = $("#vVid"), isVid = it.kind === "video";
  img.removeAttribute("src");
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
  $("#vLoading").hidden = false;
  img.onload = () => { if (S.viewerIdx === i) $("#vLoading").hidden = true; };
  img.onerror = () => {
    $("#vLoading").hidden = true;
    toast(it.kind === "video" ? "Videos can't be played here – use Show in folder" : "Could not open this photo");
  };
  img.src = imgUrl("full", it.path);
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
function closeViewer() { stopVideo(); $("#viewer").hidden = true; S.viewerIdx = -1; }
$("#vOpen").onclick = () => api.open_file(S.items[S.viewerIdx].path);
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
  if (st.classList.contains("video")) return;  // clicks belong to the video controls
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
  if (!$("#viewer").hidden) {
    if (e.key === "Escape") { closeViewer(); if (S.needsRefresh) { S.needsRefresh = false; refresh(true); } }
    else if (e.key === "ArrowRight") step(1);
    else if (e.key === "ArrowLeft") step(-1);
    else if (e.key.toLowerCase() === "k" && S.mode !== "dupes") viewerKeep();
    else if (e.key.toLowerCase() === "d") viewerSel();
    else if (e.key === " " && !$("#vVid").hidden) { e.preventDefault(); togglePlay(); showCtl(); }
    else if (e.key.toLowerCase() === "m" && !$("#vVid").hidden) { const v = $("#vVid"); v.muted = !v.muted; }
    else if (e.key === " " || e.key.toLowerCase() === "z") { e.preventDefault(); setZoom(!zoomed); }
    return;
  }
  if (e.key.toLowerCase() === "k" && S.sel.size && S.mode !== "dupes") doKeep([...S.sel]);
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
