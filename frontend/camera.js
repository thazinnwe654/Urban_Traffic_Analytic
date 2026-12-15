"use strict";

const $ = (id) => document.getElementById(id);
const COLORS = { active: "#4da3ff", count_in: "#f7b955", detections: "#43d9a3", grid: "#26344f", text: "#8fa1bf" };
const CLASS_COLORS = ["#4da3ff", "#43d9a3", "#f7b955", "#f07178", "#c678dd", "#56b6c2"];
const CONGESTION_ORDER = ["free", "light", "moderate", "heavy", "jammed"];

const ROLE_RANK = { viewer: 1, analyst: 2, admin: 3 };
let canControl = false;
let captureRunning = false;

let session = null;
try { session = JSON.parse(localStorage.getItem("uta_session")); } catch { session = null; }
if (!session?.token) window.location = "/";

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  headers["Authorization"] = `Bearer ${session.token}`;
  if (opts.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
  const res = await fetch(path, { ...opts, headers });
  if (res.status === 401 || res.status === 4401) { window.location = "/"; throw new Error("unauthenticated"); }
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    throw new Error(d.detail || `HTTP ${res.status}`);
  }
  return res.json();
}

function fmt(n, digits = 1) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return "–";
  return Number(n).toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

/* ---------------- SVG chart helpers (same conventions as app.js) ---------------- */

function svgEl(w, h) {
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet" role="img">`;
}

function lineChart(el, data, opts = {}) {
  const allVals = data.series.flatMap((s) => s.values).filter((v) => v !== null && v !== undefined);
  if (!data.labels.length || !allVals.length) { el.innerHTML = `<div class="empty">No data yet — start the camera capture.</div>`; return; }
  const W = 560, H = 260, padL = 54, padR = 12, padT = 14, padB = 46;
  const iw = W - padL - padR, ih = H - padT - padB;
  const min = 0;
  const max = Math.max(...allVals) * 1.15 || 1;
  const span = max - min || 1;
  const n = data.labels.length;
  const xAt = (i) => padL + (n === 1 ? iw / 2 : (iw * i) / (n - 1));
  const yAt = (v) => padT + ih - ((v - min) / span) * ih;

  let s = svgEl(W, H);
  for (let i = 0; i <= 4; i++) {
    const y = padT + (ih * i) / 4;
    const val = max - (span * i) / 4;
    s += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${COLORS.grid}" stroke-width="1"/>`;
    s += `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="${COLORS.text}" font-size="10">${fmt(val, val < 10 ? 1 : 0)}</text>`;
  }
  const nTicks = Math.min(6, n);
  const tickIdx = [];
  for (let t = 0; t < nTicks; t++) tickIdx.push(Math.round((t * (n - 1)) / Math.max(nTicks - 1, 1)));
  tickIdx.forEach((i) => {
    s += `<text x="${xAt(i)}" y="${padT + ih + 16}" text-anchor="middle" fill="${COLORS.text}" font-size="10">${data.labels[i]}</text>`;
  });
  data.series.forEach((ser) => {
    const pts = ser.values
      .map((v, i) => (v === null || v === undefined ? null : `${xAt(i)},${yAt(v)}`))
      .filter(Boolean)
      .join(" ");
    s += `<polyline points="${pts}" fill="none" stroke="${ser.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    if (ser.values.length <= 60) {
      ser.values.forEach((v, i) => {
        if (v === null || v === undefined) return;
        s += `<circle cx="${xAt(i)}" cy="${yAt(v)}" r="2.5" fill="${ser.color}"><title>${data.labels[i]}: ${fmt(v)}</title></circle>`;
      });
    }
  });
  s += `</svg>`;
  const legend = `<div class="legend">${data.series
    .map((ser) => `<span><i style="background:${ser.color}"></i>${ser.name}</span>`)
    .join("")}</div>`;
  el.innerHTML = s + legend;
}

function barChart(el, data) {
  const total = data.values.reduce((a, b) => a + b, 0);
  if (!data.categories.length || !total) { el.innerHTML = `<div class="empty">No data yet — start the camera capture.</div>`; return; }
  const W = 560, H = 260, padL = 54, padR = 12, padT = 14, padB = 46;
  const iw = W - padL - padR, ih = H - padT - padB;
  const max = Math.max(...data.values) * 1.15 || 1;
  const groupW = iw / data.categories.length;
  const barW = Math.min(46, groupW * 0.6);

  let s = svgEl(W, H);
  for (let i = 0; i <= 4; i++) {
    const y = padT + (ih * i) / 4;
    s += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${COLORS.grid}" stroke-width="1"/>`;
    s += `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="${COLORS.text}" font-size="10">${fmt(max - (max * i) / 4, 0)}</text>`;
  }
  data.categories.forEach((cat, ci) => {
    const v = data.values[ci];
    const gx = padL + ci * groupW + groupW / 2;
    const bh = (v / max) * ih;
    const x = gx - barW / 2;
    const y = padT + ih - bh;
    const color = (data.colors && data.colors[ci]) || COLORS.active;
    s += `<rect x="${x}" y="${y}" width="${barW}" height="${Math.max(bh, 1)}" rx="4" fill="${color}"><title>${cat}: ${v}</title></rect>`;
    s += `<text x="${gx}" y="${y - 5}" text-anchor="middle" fill="${COLORS.text}" font-size="10">${v}</text>`;
    s += `<text x="${gx}" y="${padT + ih + 18}" text-anchor="middle" fill="${COLORS.text}" font-size="11">${cat}</text>`;
  });
  s += `</svg>`;
  el.innerHTML = s;
}

/* ---------------- Renderers ---------------- */

function renderKpis(data) {
  const series = data.series;
  const last = (k) => (series[k].length ? series[k][series[k].length - 1] : null);
  $("kpi-active").textContent = fmt(last("active"), 0);
  $("kpi-in").textContent = fmt(last("count_in"), 0);
  $("kpi-out").textContent = fmt(last("count_out"), 0);
  $("kpi-occ").textContent = fmt(last("occupancy"), 1);
  $("kpi-speed").textContent = fmt(last("avg_speed_kmh"), 1);
  const levels = data.cameras
    .map((c) => c.traffic?.congestion_level)
    .filter(Boolean)
    .sort((a, b) => CONGESTION_ORDER.indexOf(b) - CONGESTION_ORDER.indexOf(a));
  $("kpi-cong").textContent = levels[0] || "–";
  $("kpi-cong-hint").textContent = data.latest?.weather ? `weather: ${data.latest.weather}` : "";
  const fps = data.cameras.map((c) => `cam ${c.id} · ${c.fps} fps`).join(" · ");
  $("kpi-active-hint").textContent = fps
    ? `${fps} · ${data.latest?.elapsed_s ?? "–"}s`
    : "no camera data";

  const pill = $("cam-pill");
  pill.textContent = data.available ? `camera · ${data.count} records` : "camera · no data";
  pill.className = `badge ${data.available ? "kit-live" : "kit-sim"}`;
  $("data-path").textContent = data.path;
}

function renderCharts(data) {
  const labels = data.labels.map((v) => `${Math.round(v)}s`);
  lineChart($("chart-vehicles"), {
    labels,
    series: [
      { name: "Active", color: COLORS.active, values: data.series.active },
      { name: "Count in", color: COLORS.count_in, values: data.series.count_in },
      { name: "Detections", color: COLORS.detections, values: data.series.detections },
    ],
  });
  lineChart($("chart-occupancy"), {
    labels,
    series: [
      { name: "Occupancy %", color: COLORS.detections, values: data.series.occupancy },
      { name: "Avg speed km/h", color: COLORS.count_in, values: data.series.avg_speed_kmh },
    ],
  });

  const colors = { free: "#43d9a3", light: "#4da3ff", moderate: "#f7b955", heavy: "#f07178", jammed: "#c678dd" };
  const keys = CONGESTION_ORDER.filter((k) => data.congestion[k]);
  barChart($("chart-congestion"), {
    categories: keys,
    values: keys.map((k) => data.congestion[k]),
    colors: keys.map((k) => colors[k]),
  });

  const classEntries = Object.entries(data.classes || {}).sort((a, b) => b[1] - a[1]).slice(0, 6);
  barChart($("chart-classes"), {
    categories: classEntries.map(([name]) => name),
    values: classEntries.map(([, count]) => count),
    colors: classEntries.map((_, i) => CLASS_COLORS[i % CLASS_COLORS.length]),
  });
}

/* ---------------- Live camera feeds (one tile per captured camera) ---------------- */

const feedGrid = $("feed-grid");
const feedTiles = new Map(); // camera index -> { wrap, img, label, nameEl, current }
const imageGallery = $("image-gallery");
let gallerySig = "";

function cameraLabel(idx) {
  const names = (lastStatus && lastStatus.camera_names) || {};
  const name = names[idx] ?? names[String(idx)];
  return name ? `Camera ${idx} · ${name}` : `Camera ${idx}`;
}

function ensureTile(idx) {
  let tile = feedTiles.get(idx);
  if (tile) return tile;
  const wrap = document.createElement("div");
  wrap.className = "cam-frame";
  const img = document.createElement("img");
  img.alt = `Camera ${idx} snapshot — start the camera capture to populate`;
  const meta = document.createElement("div");
  meta.className = "cam-meta";
  const label = document.createElement("span");
  label.textContent = cameraLabel(idx);
  const nameEl = document.createElement("span");
  nameEl.textContent = "no snapshot yet";
  meta.append(label, nameEl);
  wrap.append(img, meta);
  feedGrid.append(wrap);
  tile = { wrap, img, label, nameEl, current: null };
  feedTiles.set(idx, tile);
  return tile;
}

function renderGallery(list) {
  const sig = list.map((im) => `${im.name}:${Math.round(im.mtime)}`).join("|");
  if (sig === gallerySig) return;
  gallerySig = sig;

  imageGallery.innerHTML = "";
  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No snapshots yet — start the camera capture to populate.";
    imageGallery.append(empty);
    return;
  }

  for (const im of list) {
    const item = document.createElement("figure");
    item.className = "gallery-item";
    const img = document.createElement("img");
    img.loading = "lazy";
    img.src = `${im.url}?t=${Math.round(im.mtime)}`;
    img.alt = im.name;
    const cap = document.createElement("figcaption");
    const nameEl = document.createElement("span");
    nameEl.className = "gallery-name";
    nameEl.textContent = im.name;
    nameEl.title = im.name;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-danger";
    btn.textContent = "Delete";
    btn.dataset.deleteImage = im.name;
    btn.disabled = !canControl;
    if (!canControl) btn.title = "requires analyst role";
    cap.append(nameEl, btn);
    item.append(img, cap);
    imageGallery.append(item);
  }
}

async function deleteImage(name) {
  if (!canControl) return;
  if (!window.confirm(`Delete snapshot ${name}? This cannot be undone.`)) return;
  try {
    await api(`/api/camera/images/${encodeURIComponent(name)}`, { method: "DELETE" });
    gallerySig = "";
    await refresh();
  } catch (err) {
    showErr(err.message);
  }
}

function renderImages(images) {
  const list = images.available ? images.images : [];
  $("image-count").textContent = `${list.length} images`;
  renderGallery(list);

  const byCam = new Map();
  for (const im of list) {
    const match = /_cam(\d+)\.jpg$/.exec(im.name);
    if (!match) continue;
    const idx = Number(match[1]);
    const prev = byCam.get(idx);
    if (!prev || im.mtime > prev.mtime) byCam.set(idx, im);
  }
  const indices = [...byCam.keys()].sort((a, b) => a - b);

  for (const idx of [...feedTiles.keys()]) {
    if (!byCam.has(idx)) {
      feedTiles.get(idx).wrap.remove();
      feedTiles.delete(idx);
    }
  }

  let latest = null;
  for (const idx of indices) {
    const found = byCam.get(idx);
    const tile = ensureTile(idx);
    tile.label.textContent = cameraLabel(idx);
    tile.nameEl.textContent = found.name;
    if (tile.current !== found.name) {
      tile.current = found.name;
      tile.img.src = `${found.url}?t=${Math.round(found.mtime)}`;
      tile.img.alt = `Camera ${idx} snapshot ${found.name}`;
    }
    if (!latest || found.mtime > latest.mtime) latest = found;
  }

  if (!indices.length) {
    $("live-dot").className = "dot err";
    $("live-status").textContent = "no snapshots";
    $("image-latest").textContent = "–";
    return;
  }

  const age = Math.max(0, Date.now() / 1000 - latest.mtime);
  $("image-latest").textContent = `latest ${latest.name}`;
  if (!captureRunning) {
    $("live-dot").className = "dot";
    $("live-status").textContent = `capture stopped · last image ${Math.round(age)}s ago`;
  } else if (age < 15) {
    $("live-dot").className = "dot ok";
    $("live-status").textContent = `live · ${indices.length} camera${indices.length === 1 ? "" : "s"} updating`;
  } else {
    $("live-dot").className = "dot err";
    $("live-status").textContent = `last image ${Math.round(age)}s ago`;
  }
}

/* ---------------- Capture control ---------------- */

let lastStatus = { running: false, cameras: [], camera_names: {} };

function renderCapture(status) {
  lastStatus = status;
  captureRunning = !!status.running;
  const startBtn = $("start-capture");
  const stopBtn = $("stop-capture");
  startBtn.disabled = !canControl || captureRunning;
  stopBtn.disabled = !canControl || !captureRunning;

  const dot = $("capture-dot");
  const state = $("capture-state");
  const detail = $("capture-detail");
  if (captureRunning) {
    const warming = !status.log_size;
    dot.className = warming ? "dot" : "dot ok";
    state.textContent = warming ? "starting…" : "running";
    const cams = (status.cameras || []).join(" + ");
    const age = status.last_log_age_s;
    detail.textContent = [
      cams ? `cameras ${cams}` : "opening cameras…",
      warming ? "warming up — waiting for first frame" : null,
      status.pid ? `pid ${status.pid}` : null,
      warming ? null : `${Math.round(status.uptime_s || 0)}s`,
      warming ? null : age !== null && age !== undefined ? `last record ${age}s ago` : null,
    ].filter(Boolean).join(" · ");
  } else {
    dot.className = status.error ? "dot err" : "dot";
    state.textContent = status.error ? "error" : "stopped";
    detail.textContent = status.error || "cameras off — press Start to open iVCam and the laptop webcam";
    $("live-dot").className = "dot";
    $("live-status").textContent = "capture stopped";
  }
}

async function refreshStatus() {
  try {
    const status = await api("/api/camera/status");
    renderCapture(status);
    return status;
  } catch (err) {
    showErr(err.message);
    return lastStatus;
  }
}

async function startCapture() {
  const btn = $("start-capture");
  btn.disabled = true;
  btn.textContent = "Starting cameras…";
  try {
    const status = await api("/api/camera/start", {
      method: "POST",
      body: JSON.stringify({ lanes: 2 }),
    });
    renderCapture(status);
    $("cam-error").classList.add("hidden");
    await refresh();
  } catch (err) {
    showErr(err.message);
  } finally {
    btn.textContent = "Start iPhone + laptop capture";
    await refreshStatus();
  }
}

async function stopCapture() {
  const btn = $("stop-capture");
  btn.disabled = true;
  btn.textContent = "Stopping…";
  try {
    const status = await api("/api/camera/stop", { method: "POST" });
    renderCapture(status);
  } catch (err) {
    showErr(err.message);
  } finally {
    btn.textContent = "Stop capture";
    await refreshStatus();
  }
}

/* ---------------- Boot / polling ---------------- */

function showErr(msg) {
  const el = $("cam-error");
  el.textContent = msg;
  el.classList.remove("hidden");
}

async function refresh() {
  try {
    const [log, images] = await Promise.all([
      api("/api/camera/log?limit=120"),
      api("/api/camera/images?limit=20"),
    ]);
    renderKpis(log);
    renderCharts(log);
    renderImages(images);
    $("cam-error").classList.add("hidden");
  } catch (err) {
    showErr(err.message);
  }
}

async function pollLoop() {
  while (true) {
    await refreshStatus();
    if (captureRunning) await refresh();
    await new Promise((resolve) => setTimeout(resolve, captureRunning ? 1000 : 3000));
  }
}

async function boot() {
  try {
    const me = await api("/api/auth/me");
    session = { ...session, role: me.role, username: me.username };
    localStorage.setItem("uta_session", JSON.stringify(session));
  } catch { return; }

  canControl = (ROLE_RANK[session.role] || 0) >= ROLE_RANK.analyst;
  const badge = $("user-badge");
  badge.textContent = `${session.username} · ${session.role}`;
  badge.dataset.role = session.role;

  $("start-capture").addEventListener("click", startCapture);
  $("stop-capture").addEventListener("click", stopCapture);
  imageGallery.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-delete-image]");
    if (btn) deleteImage(btn.dataset.deleteImage);
  });

  await refreshStatus();
  await refresh();
  pollLoop();
}

$("logout-btn").addEventListener("click", () => {
  localStorage.removeItem("uta_session");
  window.location = "/";
});

boot();
