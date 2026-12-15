"use strict";

const COLORS = { rf: "#4da3ff", base: "#f7b955", accent2: "#43d9a3", grid: "#26344f", text: "#8fa1bf" };

const $ = (id) => document.getElementById(id);

/* ---------------- Session & roles ---------------- */

const ROLE_RANK = { viewer: 1, analyst: 2, admin: 3 };
const SESSION_KEY = "uta_session";
let SESSION = null;

function loadSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY)); } catch { return null; }
}
function saveSession(s) { localStorage.setItem(SESSION_KEY, JSON.stringify(s)); }
function clearSession() { localStorage.removeItem(SESSION_KEY); }

function hasRole(min) {
  return !!SESSION && (ROLE_RANK[SESSION.role] || 0) >= (ROLE_RANK[min] || 99);
}

function showLogin(msg) {
  document.body.classList.remove("authed");
  if (msg) $("login-error").textContent = msg;
}

function applyGates() {
  document.querySelectorAll("[data-min-role]").forEach((el) => {
    const min = el.dataset.minRole;
    if (hasRole(min)) {
      el.classList.remove("locked");
      el.removeAttribute("data-lock-note");
    } else {
      el.classList.add("locked");
      el.dataset.lockNote = `LOCKED — ${min} role required (you are ${SESSION?.role || "guest"})`;
    }
  });
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (SESSION?.token) headers["Authorization"] = `Bearer ${SESSION.token}`;
  if (opts.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
  const res = await fetch(path, { ...opts, headers });
  if (res.status === 401) {
    showLogin("Session expired — please sign in again.");
    throw new Error("Not authenticated");
  }
  if (res.status === 403) {
    const d = await res.json().catch(() => ({}));
    throw new Error(d.detail || "Forbidden for your role");
  }
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    throw new Error(d.detail || `${path} → HTTP ${res.status}`);
  }
  return res.json();
}

function fmt(n, digits = 2) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return "–";
  return Number(n).toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

function fmtInt(n) {
  if (n === null || n === undefined) return "–";
  return Number(n).toLocaleString();
}

/* ---------------- SVG chart helpers ---------------- */

function svgEl(w, h) {
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet" role="img">`;
}

function niceMax(v) {
  if (v <= 0) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(v)));
  const unit = v / pow;
  const nice = unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10;
  return nice * pow;
}

// Grouped bar chart. data = { categories: [], series: [{name, color, values: []}] }
function groupedBar(el, data, opts = {}) {
  if (!data.categories.length) { el.innerHTML = `<div class="empty">No data</div>`; return; }
  const W = 560, H = 260, padL = 54, padR = 12, padT = 14, padB = 52;
  const iw = W - padL - padR, ih = H - padT - padB;
  const allVals = data.series.flatMap((s) => s.values);
  const max = niceMax(Math.max(...allVals) * 1.1);
  const nC = data.categories.length, nS = data.series.length;
  const groupW = iw / nC;
  const barW = Math.min(34, (groupW * 0.66) / nS);

  let s = svgEl(W, H);
  // gridlines + y labels
  for (let i = 0; i <= 4; i++) {
    const y = padT + ih - (ih * i) / 4;
    const val = (max * i) / 4;
    s += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${COLORS.grid}" stroke-width="1"/>`;
    s += `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="${COLORS.text}" font-size="10">${opts.yFmt ? opts.yFmt(val) : fmt(val, val < 10 ? 1 : 0)}</text>`;
  }
  data.categories.forEach((cat, ci) => {
    const gx = padL + ci * groupW + groupW / 2;
    data.series.forEach((ser, si) => {
      const v = ser.values[ci];
      if (v === null || v === undefined) return;
      const bh = (v / max) * ih;
      const x = gx - (nS * barW) / 2 + si * barW;
      const y = padT + ih - bh;
      s += `<rect x="${x}" y="${y}" width="${barW - 3}" height="${Math.max(bh, 1)}" rx="3" fill="${ser.color}"><title>${ser.name}: ${opts.yFmt ? opts.yFmt(v) : fmt(v)}</title></rect>`;
      s += `<text x="${x + (barW - 3) / 2}" y="${y - 4}" text-anchor="middle" fill="${COLORS.text}" font-size="9">${opts.yFmt ? opts.yFmt(v) : fmt(v, 1)}</text>`;
    });
    s += `<text x="${gx}" y="${padT + ih + 16}" text-anchor="middle" fill="${COLORS.text}" font-size="11">${cat}</text>`;
    if (data.categories2 && data.categories2[ci]) {
      s += `<text x="${gx}" y="${padT + ih + 30}" text-anchor="middle" fill="${COLORS.text}" font-size="9" opacity="0.7">${data.categories2[ci]}</text>`;
    }
  });
  s += `</svg>`;

  const legend = `<div class="legend">${data.series
    .map((ser) => `<span><i style="background:${ser.color}"></i>${ser.name}</span>`)
    .join("")}</div>`;
  el.innerHTML = s + legend;
}

// Multi-line chart. data = { labels: [], series: [{name, color, values: []}] }
function lineChart(el, data, opts = {}) {
  if (!data.labels.length) { el.innerHTML = `<div class="empty">No data</div>`; return; }
  const W = 560, H = 260, padL = 54, padR = 12, padT = 14, padB = 46;
  const iw = W - padL - padR, ih = H - padT - padB;
  const allVals = data.series.flatMap((s) => s.values).filter((v) => v !== null && v !== undefined);
  if (!allVals.length) { el.innerHTML = `<div class="empty">No data</div>`; return; }
  const min = opts.zeroBase ? 0 : Math.min(...allVals) * 0.95;
  const max = Math.max(...allVals) * 1.05;
  const span = max - min || 1;
  const n = data.labels.length;
  const xAt = (i) => padL + (n === 1 ? iw / 2 : (iw * i) / (n - 1));
  const yAt = (v) => padT + ih - ((v - min) / span) * ih;

  let s = svgEl(W, H);
  for (let i = 0; i <= 4; i++) {
    const y = padT + (ih * i) / 4;
    const val = max - (span * i) / 4;
    s += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${COLORS.grid}" stroke-width="1"/>`;
    s += `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="${COLORS.text}" font-size="10">${fmt(val, 1)}</text>`;
  }
  const tickIdx = [];
  const nTicks = Math.min(6, n);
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

function table(el, headers, rows, numericFrom = 1) {
  const head = headers.map((h, i) => `<th class="${i >= numericFrom ? "num" : ""}">${h}</th>`).join("");
  const body = rows
    .map((r) => `<tr>${r.map((c, i) => `<td class="${i >= numericFrom ? "num" : ""}">${c}</td>`).join("")}</tr>`)
    .join("");
  el.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/* ---------------- Renderers ---------------- */

async function loadHealth() {
  try {
    const h = await api("/api/health");
    $("health-dot").className = `dot ${h.report_available ? "ok" : "err"}`;
    $("health-dot").title = h.report_available ? "API OK · report ready" : "API OK · run pipeline to generate report";
    return h;
  } catch {
    $("health-dot").className = "dot err";
    $("health-dot").title = "API unreachable";
    throw new Error("Backend unreachable — is uvicorn running?");
  }
}

function renderKpis(report, scalabilityItems = []) {
  const rf = report.model_performance?.random_forest || {};
  const base = report.model_performance?.persistence_baseline || {};
  const gold = report.gold_summary || {};
  const ing = report.ingestion_results || {};
  const scal = scalabilityItems || [];

  $("dataset-badge").textContent = report.dataset || "–";
  $("report-time").textContent = report.timestamp ? `report: ${report.timestamp}` : "";
  $("kpi-rf-mae").textContent = fmt(rf.test_mae);
  $("kpi-base-mae").textContent = fmt(base.mae);
  $("kpi-r2").textContent = fmt(rf.test_r2);

  const diff = base.mae && rf.test_mae ? rf.test_mae - base.mae : null;
  const hint = $("kpi-rf-mae-hint");
  if (diff !== null && diff < 0) {
    hint.textContent = `${fmt(Math.abs(diff))} better than baseline`;
    hint.className = "kpi-hint good";
  } else if (diff !== null) {
    hint.textContent = `${fmt(diff)} worse than baseline`;
    hint.className = "kpi-hint bad";
  }
  const r2hint = $("kpi-r2-hint");
  r2hint.textContent = rf.val_r2 !== undefined ? `val R² ${fmt(rf.val_r2)}` : "";
  r2hint.className = "kpi-hint";

  $("kpi-records").textContent = fmtInt(gold.train_records ? gold.train_records + gold.val_records + gold.test_records : null);
  $("kpi-records-hint").textContent = gold.train_records ? `train ${fmtInt(gold.train_records)} · val ${fmtInt(gold.val_records)} · test ${fmtInt(gold.test_records)}` : "";

  if (scal.length) {
    $("kpi-throughput").textContent = fmtInt(Math.max(...scal.map((s) => s.throughput_records_per_second || 0)));
  } else if (!hasRole("analyst")) {
    $("kpi-throughput").parentElement.querySelector(".kpi-hint").textContent = "requires analyst";
  }
  if (ing.p95_ingestion_latency_seconds !== undefined) {
    $("kpi-p95").textContent = fmt(ing.p95_ingestion_latency_seconds);
  }
}

function renderAccuracy(report) {
  const rf = report.model_performance?.random_forest || {};
  const base = report.model_performance?.persistence_baseline || {};
  groupedBar($("chart-accuracy"), {
    categories: ["Train MAE", "Validation MAE", "Test MAE", "Test R² ×10"],
    series: [
      { name: "Random Forest", color: COLORS.rf, values: [rf.train_mae, rf.val_mae, rf.test_mae, rf.test_r2 ? rf.test_r2 * 10 : null] },
      { name: "Persistence baseline", color: COLORS.base, values: [null, null, base.mae, base.r2 ? base.r2 * 10 : null] },
    ],
  });
}

function renderScalability(items) {
  groupedBar($("chart-scalability"), {
    categories: items.map((r) => `${r.data_size} (${fmtInt(r.total_records)})`),
    series: [
      { name: "Processing time (s)", color: COLORS.rf, values: items.map((r) => r.processing_time_seconds) },
      { name: "Throughput (÷100 rec/s)", color: COLORS.accent2, values: items.map((r) => (r.throughput_records_per_second || 0) / 100) },
    ],
  });
}

function renderCompute(items) {
  groupedBar($("chart-compute"), {
    categories: items.map((r) => r.compute_config),
    categories2: items.map((r) => `${r.num_trees} trees · ${r.executor_memory}`),
    series: [
      { name: "Training time (s)", color: COLORS.rf, values: items.map((r) => r.processing_time_seconds) },
      { name: "Val MAE", color: COLORS.base, values: items.map((r) => r.val_mae) },
    ],
  });
}

async function renderTimeseries(sensorId) {
  const data = await api(`/api/viewer/timeseries?limit=400${sensorId ? `&sensor_id=${encodeURIComponent(sensorId)}` : ""}`);
  const sel = $("sensor-select");
  if (sel.options.length === 0) {
    data.available_sensors.forEach((sid) => {
      const opt = document.createElement("option");
      opt.value = sid;
      opt.textContent = sid;
      sel.appendChild(opt);
    });
    sel.value = data.sensor_id;
    sel.addEventListener("change", () => renderTimeseries(sel.value));
  }
  const labels = data.points.map((p) => p.timestamp.slice(5)); // drop year
  lineChart($("chart-timeseries"), {
    labels,
    series: [{ name: `Sensor ${data.sensor_id} speed (mph)`, color: COLORS.accent2, values: data.points.map((p) => p.speed) }],
  });
}

async function renderPredictions() {
  try {
    const data = await api("/api/analyst/predictions?limit=200");
    if (!data.points.length) {
      $("chart-predictions").innerHTML = `<div class="empty">No predictions exported yet.<br/>Re-run <code>python -m src.main</code> to generate <code>predictions_sample.json</code>.</div>`;
      return;
    }
    $("pred-sub").textContent = `${data.count} test rows exported${data.generated_at ? ` · ${data.generated_at}` : ""}`;
    const labels = data.points.map((p) => (p.timestamp || "").slice(5, 16));
    lineChart($("chart-predictions"), {
      labels,
      series: [
        { name: "Actual speed", color: COLORS.accent2, values: data.points.map((p) => p.actual) },
        { name: "RF predicted", color: COLORS.rf, values: data.points.map((p) => p.predicted) },
      ],
    });
  } catch {
    $("chart-predictions").innerHTML = `<div class="empty">predictions_sample.json not available yet.</div>`;
  }
}

function renderQuality(dq) {
  const b = dq.bronze || {};
  const s = dq.silver || {};
  const missing = b.missing_values?.speed;
  const rows = [
    ["Bronze records", fmtInt(b.total_records)],
    ["Bronze missing speed", missing ? `${fmtInt(missing.count)} (${fmt(missing.percentage, 2)}%)` : "0"],
    ["Bronze sensors", fmtInt(b.sensor_count)],
    ["Silver records", fmtInt(s.total_records)],
    ["Silver retained", b.total_records ? `${fmt((s.total_records / b.total_records) * 100, 2)}%` : "–"],
    ["Silver duplicates", s.duplicate_records ? fmtInt(s.duplicate_records.count) : "0"],
    ["Silver valid flags", s.quality_flags?.valid ? fmtInt(s.quality_flags.valid) : "–"],
    ["Speed mean ± std (silver)", s.data_distribution?.valid ? `${fmt(s.data_distribution.valid.mean, 1)} ± ${fmt(s.data_distribution.valid.std, 1)}` : "–"],
    ["Time range", b.timestamp_range ? `${b.timestamp_range.min} → ${b.timestamp_range.max}` : "–"],
  ];
  table($("quality-table"), ["Metric", "Value"], rows, 1);
}

function renderExperiments(report) {
  const scal = report.scalability_results || [];
  const comp = report.compute_results || [];
  const rows = [
    ...scal.map((r) => [
      `scalability · ${r.data_size}`,
      fmtInt(r.total_records),
      fmt(r.processing_time_seconds),
      fmtInt(r.throughput_records_per_second),
      "–",
      "–",
    ]),
    ...comp.map((r) => [
      `compute · ${r.compute_config} (${r.num_trees} trees)`,
      fmtInt(r.total_records),
      fmt(r.processing_time_seconds),
      fmtInt(r.throughput_records_per_second),
      fmt(r.val_mae),
      fmt(r.val_r2),
    ]),
  ];
  table($("experiment-table"), ["Experiment", "Records", "Time (s)", "Throughput (rec/s)", "Val MAE", "Val R²"], rows, 1);
}

/* ---------------- Admin: user management ---------------- */

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function loadUsers() {
  const data = await api("/api/admin/users");
  const rows = data.users.map((u) => [
    esc(u.username) + (u.username === SESSION.username ? " <span class='you'>(you)</span>" : ""),
    `<select class="role-select" data-username="${esc(u.username)}" ${u.username === SESSION.username ? "disabled" : ""}>
       ${data.roles.map((r) => `<option value="${r}" ${r === u.role ? "selected" : ""}>${r}</option>`).join("")}
     </select>`,
    u.created_at ? esc(u.created_at.replace("T", " ").replace("+00:00", " UTC")) : "–",
    u.username === SESSION.username
      ? ""
      : `<button class="btn-danger" data-delete-user="${esc(u.username)}" type="button">Delete</button>`,
  ]);
  table($("users-table"), ["Username", "Role", "Created", ""], rows, 99);
}

function wireAdminHandlers() {
  const msg = $("admin-msg");

  $("create-user-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    msg.className = "admin-msg";
    try {
      const created = await api("/api/admin/users", {
        method: "POST",
        body: JSON.stringify({
          username: $("new-username").value.trim(),
          password: $("new-password").value,
          role: $("new-role").value,
        }),
      });
      msg.textContent = `Created '${created.username}' as ${created.role}`;
      msg.classList.add("ok");
      e.target.reset();
      await loadUsers();
    } catch (err) {
      msg.textContent = err.message;
      msg.classList.add("err");
    }
  });

  $("users-table").addEventListener("change", async (e) => {
    if (!e.target.matches(".role-select")) return;
    try {
      await api(`/api/admin/users/${encodeURIComponent(e.target.dataset.username)}/role`, {
        method: "PUT",
        body: JSON.stringify({ role: e.target.value }),
      });
      msg.textContent = `Role updated for '${e.target.dataset.username}'`;
      msg.className = "admin-msg ok";
      await loadUsers();
    } catch (err) {
      msg.textContent = err.message;
      msg.className = "admin-msg err";
      await loadUsers();
    }
  });

  $("users-table").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-delete-user]");
    if (!btn) return;
    const username = btn.dataset.deleteUser;
    if (!confirm(`Delete user '${username}'?`)) return;
    try {
      await api(`/api/admin/users/${encodeURIComponent(username)}`, { method: "DELETE" });
      msg.textContent = `Deleted '${username}'`;
      msg.className = "admin-msg ok";
      await loadUsers();
    } catch (err) {
      msg.textContent = err.message;
      msg.className = "admin-msg err";
    }
  });
}

/* ---------------- Live camera strip ---------------- */

let liveRunning = false;
let liveThumbName = null;

function renderLiveStatus(status) {
  liveRunning = !!status.running;
  const can = hasRole("analyst");
  const startBtn = $("dash-start-capture");
  const stopBtn = $("dash-stop-capture");
  startBtn.disabled = !can || liveRunning;
  stopBtn.disabled = !can || !liveRunning;

  const dot = $("dash-live-dot");
  const state = $("dash-live-state");
  const detail = $("dash-live-detail");
  if (liveRunning) {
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
  }
}

function renderLiveData(log, images) {
  const last = (k) => (log.series?.[k]?.length ? log.series[k][log.series[k].length - 1] : null);
  $("dash-live-active").textContent = fmt(last("active"), 0);
  $("dash-live-in").textContent = fmt(last("count_in"), 0);
  $("dash-live-occ").textContent = fmt(last("occupancy"), 1);
  $("dash-live-speed").textContent = fmt(last("avg_speed_kmh"), 1);

  const order = ["free", "light", "moderate", "heavy", "jammed"];
  let worst = "–";
  let worstIdx = -1;
  for (const cam of log.cameras || []) {
    const level = cam?.traffic?.congestion_level;
    const idx = order.indexOf(level);
    if (idx > worstIdx) { worstIdx = idx; worst = level; }
  }
  $("dash-live-cong").textContent = worst;

  const thumb = $("dash-live-thumb");
  if (images?.available && images.images?.[0]) {
    const latest = images.images[0];
    if (liveThumbName !== latest.name) {
      liveThumbName = latest.name;
      thumb.src = `${latest.url}?t=${Math.round(latest.mtime)}`;
    }
    thumb.classList.remove("hidden");
  } else {
    thumb.classList.add("hidden");
  }
}

async function refreshLive() {
  try {
    const status = await api("/api/camera/status");
    renderLiveStatus(status);
    if (status.running) {
      const [log, images] = await Promise.all([
        api("/api/camera/log?limit=1"),
        api("/api/camera/images?limit=1"),
      ]);
      renderLiveData(log, images);
    }
  } catch {
    $("dash-live-dot").className = "dot err";
    $("dash-live-state").textContent = "unavailable";
  }
}

async function startLiveCapture() {
  const btn = $("dash-start-capture");
  btn.disabled = true;
  btn.textContent = "Starting cameras…";
  try {
    await api("/api/camera/start", { method: "POST", body: JSON.stringify({ lanes: 2 }) });
    await refreshLive();
  } catch (err) {
    $("dash-live-detail").textContent = err.message;
    $("dash-live-state").textContent = "error";
    $("dash-live-dot").className = "dot err";
  } finally {
    btn.textContent = "Start live capture";
    await refreshLive();
  }
}

async function stopLiveCapture() {
  const btn = $("dash-stop-capture");
  btn.disabled = true;
  btn.textContent = "Stopping…";
  try {
    await api("/api/camera/stop", { method: "POST" });
  } catch (err) {
    $("dash-live-detail").textContent = err.message;
  } finally {
    btn.textContent = "Stop capture";
    await refreshLive();
  }
}

/* ---------------- Yangon GPS traffic map ---------------- */

const YG_TIMEZONE = "Asia/Yangon";
const YG_MARKER_COLORS = {
  green: "#43d9a3",
  yellow: "#f7b955",
  red: "#f07178",
  gray: "#8fa1bf",
};

let ygConfig = null;
let ygMap = null;
let ygMarkers = new Map();
let ygRows = [];
let ygEditingCamera = null;
let ygFitPending = true;
let ygWired = false;

function ygTodayLocal() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: YG_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function ygFillSelect(select, entries, placeholder) {
  if (!select) return;
  const current = select.value;
  select.innerHTML = "";
  if (placeholder !== null && placeholder !== undefined) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = placeholder;
    select.appendChild(opt);
  }
  entries.forEach(({ value, label }) => {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    select.appendChild(opt);
  });
  if ([...select.options].some((opt) => opt.value === current)) {
    select.value = current;
  } else if (placeholder !== null && placeholder !== undefined) {
    select.value = "";
  } else if (select.options.length) {
    select.selectedIndex = 0;
  }
}

function ygStatusError(message) {
  $("yangon-map-dot").className = "dot err";
  $("yangon-map-status").textContent = message || "Yangon map unavailable";
}

function ygAdminMsg(message, ok) {
  const el = $("yangon-admin-msg");
  el.textContent = message || "";
  el.className = `admin-msg ${ok ? "ok" : "err"}`;
}

function ygApplyConfig() {
  if (!ygConfig) return;
  const townships = (ygConfig.townships || []).map((name) => ({ value: name, label: name }));
  const areas = (ygConfig.location_categories || []).map((name) => ({ value: name, label: name }));

  ygFillSelect($("yangon-township-filter"), townships, "All Yangon");
  ygFillSelect($("yangon-history-township"), townships, "All Yangon");
  ygFillSelect($("yangon-form-township"), townships, null);
  ygFillSelect($("yangon-form-area"), [{ value: "", label: "— none —" }, ...areas], null);
  ygPopulateHistoryCameras();
  ygRenderManagers();

  const dateInput = $("yangon-history-date");
  if (!dateInput.value) dateInput.value = ygTodayLocal();
}

function ygPopulateHistoryCameras() {
  if (!ygConfig) return;
  const township = $("yangon-history-township").value;
  const cameras = (ygConfig.cameras || []).filter((camera) => !township || camera.township === township);
  ygFillSelect(
    $("yangon-history-camera"),
    cameras.map((camera) => ({
      value: String(camera.camera_id),
      label: `${camera.name || camera.camera_id} (${camera.camera_id})`,
    })),
    "All cameras in selection",
  );
}

function ygRenderManagers() {
  const townships = ygConfig?.townships || [];
  const areas = ygConfig?.location_categories || [];
  $("yangon-township-manager").innerHTML = townships.length
    ? townships.map((name) => `<span class="chip">${esc(name)}<button type="button" data-remove-township="${esc(name)}" title="Remove township">×</button></span>`).join("")
    : `<span class="muted">No townships configured</span>`;
  $("yangon-area-manager").innerHTML = areas.length
    ? areas.map((name) => `<span class="chip">${esc(name)}<button type="button" data-remove-area="${esc(name)}" title="Remove location category">×</button></span>`).join("")
    : `<span class="muted">No location categories configured</span>`;
}

function ygInitMap() {
  if (ygMap || !ygConfig) return;
  if (!window.L) {
    ygStatusError("Leaflet failed to load — check frontend/vendor/leaflet");
    return;
  }
  const cfg = ygConfig.map;
  ygMap = L.map("yangon-map", {
    center: [cfg.center_lat, cfg.center_lon],
    zoom: cfg.zoom,
    minZoom: cfg.min_zoom,
    maxZoom: cfg.max_zoom,
  });
  L.tileLayer(cfg.tile_url, {
    maxZoom: cfg.max_zoom,
    attribution: cfg.attribution,
  }).addTo(ygMap);
  ygMap.on("click", (event) => {
    if (!hasRole("admin")) return;
    $("yangon-camera-lat").value = event.latlng.lat.toFixed(6);
    $("yangon-camera-lon").value = event.latlng.lng.toFixed(6);
    ygAdminMsg("Coordinates copied from the map click — verify before saving.", true);
  });
  setTimeout(() => ygMap.invalidateSize(), 0);
}

function ygPopup(row) {
  const number = (value, digits = 1) => fmt(value, digits);
  const coords = (value) => (value === null || value === undefined ? "–" : Number(value).toFixed(6));
  const status = row.camera_status === "online" ? "Online" : "Offline";
  const level = row.congestion_level || "no data";
  return `<div class="yangon-popup">
    <h4>${esc(row.name || row.camera_id)}</h4>
    <table>
      <tr><td>Camera ID</td><td>${esc(row.camera_id)}</td></tr>
      <tr><td>Camera Name</td><td>${esc(row.name || "–")}</td></tr>
      <tr><td>Township</td><td>${esc(row.township || "–")}</td></tr>
      <tr><td>Location category</td><td>${esc(row.area || "–")}</td></tr>
      <tr><td>Road Name</td><td>${esc(row.road_name || "–")}</td></tr>
      <tr><td>Latitude</td><td>${coords(row.latitude)}</td></tr>
      <tr><td>Longitude</td><td>${coords(row.longitude)}</td></tr>
      <tr><td>Vehicle Count</td><td>${row.vehicle_count === null || row.vehicle_count === undefined ? "no data" : fmtInt(row.vehicle_count)}</td></tr>
      <tr><td>Average Speed</td><td>${row.avg_speed_kmh === null || row.avg_speed_kmh === undefined ? "no data" : `${number(row.avg_speed_kmh)} km/h`}</td></tr>
      <tr><td>Occupancy</td><td>${row.occupancy === null || row.occupancy === undefined ? "no data" : `${number(row.occupancy)} %`}</td></tr>
      <tr><td>Congestion Level</td><td>${esc(level)}</td></tr>
      <tr><td>Camera Status</td><td>${status}</td></tr>
      <tr><td>Last Updated</td><td>${esc(row.last_updated_display || "no data")} ${row.last_updated_display ? "Asia/Yangon" : ""}</td></tr>
    </table>
  </div>`;
}

function ygRenderMap(payload) {
  ygRows = payload.cameras || [];
  const summary = payload.summary || {};
  const dot = $("yangon-map-dot");
  dot.className = summary.registered_cameras
    ? (summary.online_cameras ? "dot ok" : "dot err")
    : "dot";
  $("yangon-map-status").textContent = `${payload.timezone || YG_TIMEZONE} · updated ${String(payload.generated_at || "").replace("T", " ")}`;
  $("yangon-map-meta").textContent = summary.registered_cameras
    ? `${summary.registered_cameras} registered · ${summary.online_cameras} online · ${summary.offline_cameras} offline · ${summary.cameras_with_data} with data · ${summary.cameras_missing_data} missing data`
    : "No cameras registered";

  const emptyNote = $("yangon-empty-note");
  if (ygRows.length) {
    emptyNote.classList.add("hidden");
  } else {
    emptyNote.classList.remove("hidden");
    emptyNote.textContent = ygConfig?.cameras?.length && $("yangon-township-filter").value
      ? `No registered cameras in ${$("yangon-township-filter").value}.`
      : "No traffic cameras are registered yet. An administrator must add each camera with its verified installation coordinates — no camera GPS locations are pre-filled or invented.";
  }

  ygInitMap();
  if (!ygMap) return;

  const seen = new Set();
  for (const row of ygRows) {
    const key = String(row.camera_id);
    seen.add(key);
    const latlng = [Number(row.latitude), Number(row.longitude)];
    if (!Number.isFinite(latlng[0]) || !Number.isFinite(latlng[1])) continue;
    const color = YG_MARKER_COLORS[row.marker_color] || YG_MARKER_COLORS.gray;
    let marker = ygMarkers.get(key);
    if (!marker) {
      marker = L.circleMarker(latlng, {
        radius: 9,
        color: "#0e1420",
        weight: 2,
        fillColor: color,
        fillOpacity: 0.92,
      }).addTo(ygMap);
      marker.bindPopup(ygPopup(row));
      ygMarkers.set(key, marker);
    }
    marker.setLatLng(latlng);
    marker.setStyle({ fillColor: color, color: "#0e1420" });
    marker.setPopupContent(ygPopup(row));
  }

  for (const [key, marker] of ygMarkers) {
    if (!seen.has(key)) {
      marker.remove();
      ygMarkers.delete(key);
    }
  }

  if (ygFitPending && ygRows.length) {
    const bounds = L.latLngBounds(ygRows.map((row) => [Number(row.latitude), Number(row.longitude)]));
    ygMap.fitBounds(bounds.pad(0.25), { maxZoom: 15 });
    ygFitPending = false;
  }
}

function ygRenderTownshipStats(payload) {
  const rows = payload.townships || [];
  if (!rows.length) {
    $("yangon-township-table").innerHTML = `<div class="empty">No townships configured</div>`;
    return;
  }
  table(
    $("yangon-township-table"),
    ["Township", "Cameras", "Online", "Offline", "Vehicles", "Avg km/h", "Avg occ %", "Free", "Heavy", "Jammed", "Missing data"],
    rows.map((row) => [
      esc(row.township),
      fmtInt(row.registered_cameras),
      fmtInt(row.online_cameras),
      fmtInt(row.offline_cameras),
      row.data_available ? fmtInt(row.total_detected_vehicles) : "no data",
      fmt(row.avg_speed_kmh, 1),
      fmt(row.avg_occupancy, 1),
      fmtInt(row.free_locations),
      fmtInt(row.heavy_locations),
      fmtInt(row.jammed_locations),
      fmtInt(row.cameras_missing_data),
    ]),
    1,
  );
}

function ygRenderCameraStats(payload) {
  const rows = payload.cameras || [];
  if (!rows.length) {
    $("yangon-camera-table").innerHTML = `<div class="empty">No cameras match the selected filter</div>`;
    return;
  }
  table(
    $("yangon-camera-table"),
    ["Camera", "Name", "Township", "Road", "Status", "Vehicles", "Avg km/h", "Occ %", "Congestion", "Last updated"],
    rows.map((row) => [
      esc(row.camera_id),
      esc(row.name || "–"),
      esc(row.township || "–"),
      esc(row.road_name || "–"),
      row.camera_status === "online" ? "online" : "offline",
      fmtInt(row.vehicle_count),
      fmt(row.avg_speed_kmh, 1),
      fmt(row.occupancy, 1),
      esc(row.congestion_level || "no data"),
      esc(row.last_updated_display || "no data"),
    ]),
    5,
  );
}

function ygRenderAdminTable() {
  const el = $("yangon-camera-admin-table");
  if (!ygConfig) return;
  const cameras = ygConfig.cameras || [];
  if (!cameras.length) {
    el.innerHTML = `<div class="empty">No cameras registered. Use the form to add verified GPS coordinates.</div>`;
    return;
  }
  const byId = new Map(ygRows.map((row) => [String(row.camera_id), row]));
  const head = ["ID", "Name", "Township", "Road", "Latitude", "Longitude", "Status", "Last updated", "Actions"]
    .map((label) => `<th>${label}</th>`).join("");
  const body = cameras.map((camera) => {
    const row = byId.get(String(camera.camera_id));
    const status = row?.camera_status || "offline";
    return `<tr>
      <td>${esc(camera.camera_id)}</td>
      <td>${esc(camera.name || "–")}</td>
      <td>${esc(camera.township || "–")}</td>
      <td>${esc(camera.road_name || "–")}</td>
      <td class="num">${Number(camera.latitude).toFixed(6)}</td>
      <td class="num">${Number(camera.longitude).toFixed(6)}</td>
      <td>${status}${camera.enabled === false ? " (disabled)" : ""}</td>
      <td>${esc(row?.last_updated_display || "no data")}</td>
      <td>
        <button type="button" class="btn-ghost" data-yangon-edit="${esc(camera.camera_id)}">Edit</button>
        <button type="button" class="btn-ghost" data-yangon-locate="${esc(camera.camera_id)}">Locate</button>
        <button type="button" class="btn-danger" data-yangon-delete="${esc(camera.camera_id)}">Delete</button>
      </td>
    </tr>`;
  }).join("");
  el.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

async function ygLoadConfig() {
  ygConfig = await api("/api/yangon/config");
  ygApplyConfig();
  ygInitMap();
}

async function ygRefresh() {
  try {
    const township = $("yangon-township-filter").value;
    const query = township ? `?township=${encodeURIComponent(township)}` : "";
    const [mapData, townshipStats, cameraStats] = await Promise.all([
      api(`/api/yangon/map${query}`),
      api("/api/yangon/township-stats"),
      api(`/api/yangon/camera-stats${query}`),
    ]);
    ygRenderMap(mapData);
    ygRenderTownshipStats(townshipStats);
    ygRenderCameraStats(cameraStats);
    ygRenderAdminTable();
  } catch (err) {
    ygStatusError(err.message);
  }
}

async function ygLoadHistory() {
  const params = new URLSearchParams();
  const township = $("yangon-history-township").value;
  const camera = $("yangon-history-camera").value;
  if (township) params.set("township", township);
  if (camera) params.set("camera_id", camera);
  if ($("yangon-history-date").value) params.set("date", $("yangon-history-date").value);
  if ($("yangon-history-start").value) params.set("start_time", $("yangon-history-start").value);
  if ($("yangon-history-end").value) params.set("end_time", $("yangon-history-end").value);

  try {
    const data = await api(`/api/yangon/history?${params.toString()}`);
    const trend = data.trend || [];
    if (!data.available || !trend.length) {
      $("yangon-history-chart").innerHTML = `<div class="empty">No historical records for the selected filters.<br/>Missing data is not treated as zero traffic.</div>`;
      $("yangon-history-table").innerHTML = "";
      return;
    }
    lineChart($("yangon-history-chart"), {
      labels: trend.map((point) => point.local_time_short),
      series: [
        { name: "Occupancy %", color: COLORS.accent2, values: trend.map((point) => point.occupancy) },
        { name: "Avg speed km/h", color: COLORS.base, values: trend.map((point) => point.avg_speed_kmh) },
      ],
    });
    table(
      $("yangon-history-table"),
      ["Time (Asia/Yangon)", "Camera", "Township", "Vehicles", "Active", "Avg km/h", "Occ %", "Congestion"],
      data.points.slice(-300).map((point) => [
        esc(point.local_time),
        esc(point.camera_id),
        esc(point.township || "–"),
        fmtInt(point.vehicle_count),
        fmtInt(point.active),
        fmt(point.avg_speed_kmh, 1),
        fmt(point.occupancy, 1),
        esc(point.congestion_level || "no data"),
      ]),
      3,
    );
  } catch (err) {
    $("yangon-history-chart").innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

function ygResetCameraForm() {
  ygEditingCamera = null;
  $("yangon-camera-id").disabled = false;
  $("yangon-camera-id").value = "";
  $("yangon-camera-name").value = "";
  $("yangon-road-name").value = "";
  $("yangon-camera-lat").value = "";
  $("yangon-camera-lon").value = "";
  $("yangon-camera-enabled").checked = true;
  $("yangon-form-title").textContent = "Register camera";
  $("yangon-save-camera").textContent = "Save camera";
  ygAdminMsg("", true);
}

function ygFillCameraForm(cameraId) {
  const camera = (ygConfig?.cameras || []).find((item) => String(item.camera_id) === cameraId);
  if (!camera) return;
  ygEditingCamera = cameraId;
  $("yangon-camera-id").value = camera.camera_id;
  $("yangon-camera-id").disabled = true;
  $("yangon-camera-name").value = camera.name || "";
  $("yangon-form-township").value = camera.township || "";
  const areaSelect = $("yangon-form-area");
  const area = camera.area || "";
  if (area && ![...areaSelect.options].some((opt) => opt.value === area)) {
    const opt = document.createElement("option");
    opt.value = area;
    opt.textContent = area;
    areaSelect.appendChild(opt);
  }
  areaSelect.value = area;
  $("yangon-road-name").value = camera.road_name || "";
  $("yangon-camera-lat").value = Number(camera.latitude).toFixed(6);
  $("yangon-camera-lon").value = Number(camera.longitude).toFixed(6);
  $("yangon-camera-enabled").checked = camera.enabled !== false;
  $("yangon-form-title").textContent = `Update camera ${camera.camera_id}`;
  $("yangon-save-camera").textContent = "Update camera";
  ygAdminMsg("Editing an existing camera. Camera ID cannot be changed.", true);
}

async function ygSubmitCamera(event) {
  event.preventDefault();
  const cameraId = $("yangon-camera-id").value.trim();
  const latitude = Number($("yangon-camera-lat").value);
  const longitude = Number($("yangon-camera-lon").value);
  if (!cameraId) return ygAdminMsg("Camera ID is required.", false);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    return ygAdminMsg("Latitude must be a decimal number between -90 and 90.", false);
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    return ygAdminMsg("Longitude must be a decimal number between -180 and 180.", false);
  }
  if (!$("yangon-form-township").value) {
    return ygAdminMsg("Township is required. Add a township first if the list is empty.", false);
  }

  const payload = {
    camera_id: cameraId,
    name: $("yangon-camera-name").value.trim(),
    township: $("yangon-form-township").value,
    area: $("yangon-form-area").value,
    road_name: $("yangon-road-name").value.trim(),
    latitude,
    longitude,
    enabled: $("yangon-camera-enabled").checked,
  };

  try {
    if (ygEditingCamera) {
      await api(`/api/yangon/cameras/${encodeURIComponent(ygEditingCamera)}`, {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      ygAdminMsg(`Updated camera '${ygEditingCamera}'.`, true);
    } else {
      await api("/api/yangon/cameras", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      ygAdminMsg(`Registered camera '${cameraId}'.`, true);
    }
    ygResetCameraForm();
    await ygLoadConfig();
    await ygRefresh();
    await ygLoadHistory();
  } catch (err) {
    ygAdminMsg(err.message, false);
  }
}

async function ygDeleteCamera(cameraId) {
  if (!confirm(`Delete camera '${cameraId}' from the Yangon registry?`)) return;
  try {
    await api(`/api/yangon/cameras/${encodeURIComponent(cameraId)}`, { method: "DELETE" });
    ygAdminMsg(`Deleted camera '${cameraId}'.`, true);
    if (ygEditingCamera === cameraId) ygResetCameraForm();
    await ygLoadConfig();
    await ygRefresh();
  } catch (err) {
    ygAdminMsg(err.message, false);
  }
}

async function ygAddTownship(event) {
  event.preventDefault();
  const input = $("yangon-new-township");
  try {
    await api("/api/yangon/townships", {
      method: "POST",
      body: JSON.stringify({ name: input.value.trim() }),
    });
    input.value = "";
    ygAdminMsg("Township added.", true);
    await ygLoadConfig();
    await ygRefresh();
  } catch (err) {
    ygAdminMsg(err.message, false);
  }
}

async function ygAddArea(event) {
  event.preventDefault();
  const input = $("yangon-new-area");
  try {
    await api("/api/yangon/areas", {
      method: "POST",
      body: JSON.stringify({ name: input.value.trim() }),
    });
    input.value = "";
    ygAdminMsg("Location category added.", true);
    await ygLoadConfig();
  } catch (err) {
    ygAdminMsg(err.message, false);
  }
}

async function ygRemoveTownship(name) {
  if (!confirm(`Remove township '${name}'?`)) return;
  try {
    await api(`/api/yangon/townships/${encodeURIComponent(name)}`, { method: "DELETE" });
    ygAdminMsg(`Removed township '${name}'.`, true);
    await ygLoadConfig();
    await ygRefresh();
  } catch (err) {
    ygAdminMsg(err.message, false);
  }
}

async function ygRemoveArea(name) {
  if (!confirm(`Remove location category '${name}'?`)) return;
  try {
    await api(`/api/yangon/areas/${encodeURIComponent(name)}`, { method: "DELETE" });
    ygAdminMsg(`Removed location category '${name}'.`, true);
    await ygLoadConfig();
  } catch (err) {
    ygAdminMsg(err.message, false);
  }
}

function ygWireAdmin() {
  if (ygWired) return;
  ygWired = true;

  $("yangon-camera-form").addEventListener("submit", ygSubmitCamera);
  $("yangon-reset-camera").addEventListener("click", ygResetCameraForm);
  $("yangon-township-form").addEventListener("submit", ygAddTownship);
  $("yangon-area-form").addEventListener("submit", ygAddArea);
  $("yangon-history-load").addEventListener("click", ygLoadHistory);
  $("yangon-history-township").addEventListener("change", ygPopulateHistoryCameras);
  $("yangon-township-filter").addEventListener("change", async () => {
    ygFitPending = true;
    await ygRefresh();
  });
  $("yangon-refresh").addEventListener("click", async () => {
    ygFitPending = true;
    await ygRefresh();
  });

  $("yangon-camera-admin-table").addEventListener("click", async (event) => {
    const edit = event.target.closest("[data-yangon-edit]");
    const locate = event.target.closest("[data-yangon-locate]");
    const del = event.target.closest("[data-yangon-delete]");
    if (edit) return ygFillCameraForm(edit.dataset.yangonEdit);
    if (del) return ygDeleteCamera(del.dataset.yangonDelete);
    if (locate) {
      const cameraId = locate.dataset.yangonLocate;
      const camera = (ygConfig?.cameras || []).find((item) => String(item.camera_id) === cameraId);
      if (camera && ygMap) {
        ygMap.setView([Number(camera.latitude), Number(camera.longitude)], 16);
        const marker = ygMarkers.get(cameraId);
        if (marker) marker.openPopup();
      }
    }
  });

  $("yangon-township-manager").addEventListener("click", (event) => {
    const btn = event.target.closest("[data-remove-township]");
    if (btn) ygRemoveTownship(btn.dataset.removeTownship);
  });
  $("yangon-area-manager").addEventListener("click", (event) => {
    const btn = event.target.closest("[data-remove-area]");
    if (btn) ygRemoveArea(btn.dataset.removeArea);
  });
}

async function ygInitDashboard() {
  ygWireAdmin();
  try {
    await ygLoadConfig();
    await ygRefresh();
    await ygLoadHistory();
  } catch (err) {
    ygStatusError(err.message);
  }
}

/* ---------------- Boot ---------------- */

/* Role-separated dashboard functions:
     runViewerFunctions  -> /api/viewer/*   (metrics, accuracy, time series)
     runAnalystFunctions -> /api/analyst/*  (report, scalability, compute, predictions)
     runAdminFunctions   -> /api/admin/*    (user management) */

async function runViewerFunctions() {
  const metrics = await api("/api/viewer/metrics");
  renderKpis(metrics, []);
  renderAccuracy(metrics);
  await renderTimeseries();
  return metrics;
}

async function runAnalystFunctions(metrics) {
  const [scalability, report] = await Promise.all([
    api("/api/analyst/scalability"),
    api("/api/analyst/report"),
  ]);
  renderKpis(metrics, scalability);
  renderScalability(report.scalability_results || []);
  renderCompute(report.compute_results || []);
  renderQuality({ bronze: report.data_summary, silver: report.silver_quality });
  renderExperiments(report);
  await renderPredictions();
}

async function runAdminFunctions() {
  await loadUsers();
}

async function loadDashboard() {
  try {
    await loadHealth();
    const metrics = await runViewerFunctions();
    if (hasRole("analyst")) await runAnalystFunctions(metrics);
    if (hasRole("admin")) await runAdminFunctions();
    $("error-banner").classList.add("hidden");
  } catch (err) {
    const banner = $("error-banner");
    banner.textContent = `Dashboard error: ${err.message}`;
    banner.classList.remove("hidden");
  }
}

async function boot() {
  const stored = loadSession();
  if (!stored?.token) {
    showLogin();
    return;
  }
  SESSION = stored;
  try {
    const me = await api("/api/auth/me");
    SESSION = { ...stored, username: me.username, role: me.role };
    saveSession(SESSION);
  } catch {
    SESSION = null;
    return; // api() already showed the login view
  }
  document.body.classList.add("authed");
  const badge = $("user-badge");
  badge.textContent = `${SESSION.username} · ${SESSION.role}`;
  badge.dataset.role = SESSION.role;
  applyGates();
  $("dash-start-capture").addEventListener("click", startLiveCapture);
  $("dash-stop-capture").addEventListener("click", stopLiveCapture);
  setInterval(refreshLive, 2000);
  setInterval(ygRefresh, 2000);
  await refreshLive();
  await loadDashboard();
  try {
    await ygInitDashboard();
  } catch (err) {
    ygStatusError(err.message);
  }
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-error").textContent = "";
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: $("login-username").value.trim(),
        password: $("login-password").value,
      }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      $("login-error").textContent = d.detail || `Login failed (HTTP ${res.status})`;
      return;
    }
    const data = await res.json();
    saveSession({ token: data.access_token, username: data.username, role: data.role });
    location.reload();
  } catch {
    $("login-error").textContent = "Backend unreachable — is uvicorn running?";
  }
});

$("logout-btn").addEventListener("click", () => {
  clearSession();
  location.reload();
});

wireAdminHandlers();
boot();
