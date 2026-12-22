const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function fmt(n) {
  n = n || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(Math.round(n));
}
function fmtCost(n) {
  n = n || 0;
  if (n === 0) return "$0";
  return "$" + (n < 0.01 ? n.toFixed(4) : n.toFixed(2));
}
function timeAgo(ms) {
  if (!ms) return "—";
  const s = Math.floor((Date.now() - ms) / 1000);
  if (s < 60) return "az önce";
  if (s < 3600) return Math.floor(s / 60) + " dk önce";
  if (s < 86400) return Math.floor(s / 3600) + " sa önce";
  return Math.floor(s / 86400) + " gün önce";
}
function toast(msg, type = "") {
  const el = document.createElement("div");
  el.className = "toast " + type;
  el.textContent = msg;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), 4200);
}
function getCookie(name) {
  const m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
  return m ? decodeURIComponent(m[1]) : "";
}
async function api(path, opts = {}) {
  const method = (opts.method || "GET").toUpperCase();
  const headers = new Headers(opts.headers || {});
  if (!["GET", "HEAD"].includes(method)) {
    const csrf = getCookie("opencode_csrf");
    if (csrf) headers.set("X-CSRF-Token", csrf);
  }
  const r = await fetch(path, { ...opts, method, headers, credentials: "same-origin" });
  if (r.status === 401) {
    location.assign("/login?next=" + encodeURIComponent(location.pathname));
    throw new Error("Oturum sona erdi");
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.status + " " + r.statusText);
  return j;
}

const PALETTE = ["#6366f1", "#22d3ee", "#34d399", "#fbbf24", "#f472b6", "#f87171", "#a78bfa", "#64748b"];
const state = { stats: null, mcp: null, models: [], config: null, projects: [], jobTimer: null, jobId: null };

/* ---------- stats render ---------- */

function renderCards(t, mcp) {
  const total = (t.input || 0) + (t.output || 0) + (t.reasoning || 0);
  const cards = [
    ["Toplam token", fmt(total), `girdi ${fmt(t.input)} · çıktı ${fmt(t.output)}`, true],
    ["💾 MCP tasarruf", fmt(mcp?.totalSavedTokens || 0) + " token", `${mcp?.promptsOptimized || 0} prompt · ort. %${mcp?.avgSavingsPercent || 0}`],
    ["Girdi token", fmt(t.input), "prompt + context"],
    ["Çıktı token", fmt(t.output), "model yanıtı"],
    ["Reasoning", fmt(t.reasoning), "düşünce tokenları"],
    ["Cache okuma/yazma", fmt(t.cacheRead) + " / " + fmt(t.cacheWrite), "cache verimliligi"],
    ["Maliyet", fmtCost(t.cost), `${t.sessions} oturum · ${fmt(t.messages)} mesaj`],
  ];
  $("#cards").innerHTML = cards.map(([k, v, s, acc]) =>
    `<div class="card${acc ? " accent" : ""}"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${esc(s)}</div></div>`
  ).join("");
}

function drawMcpSavings(m) {
  const saved = m?.totalSavedTokens || 0;
  const prompts = m?.promptsOptimized || 0;
  $("#mcp-saved").textContent = fmt(saved);
  $("#mcp-detail").textContent = prompts
    ? `${fmt(prompts)} prompt sıkıştırıldı · ort. %${m?.avgSavingsPercent || 0} · ${fmt(m?.totalOriginalTokens || 0)} → ${fmt(m?.totalOptimizedTokens || 0)} token · masaüstü ${fmt(m?.bySource?.desktop?.prompts || 0)}`
    : "henüz optimize edilmiş prompt yok";

  const el = $("#mcp-chart");
  const days = Object.entries(m?.daily || {}).sort(([a], [b]) => a.localeCompare(b)).slice(-14);
  if (!days.length) { el.innerHTML = ""; return; }
  const W = Math.max(el.clientWidth || 700, 320), H = 70, T = 6, B = 18, L = 4, R = 4;
  const max = Math.max(1, ...days.map(([, d]) => d.saved || 0));
  const bw = (W - L - R) / days.length;
  const step = Math.max(1, Math.ceil(days.length / 7));
  let svg = `<svg viewBox="0 0 ${W} ${H}">`;
  days.forEach(([date, d], i) => {
    const h = ((d.saved || 0) / max) * (H - T - B);
    const x = L + i * bw + bw * 0.2;
    svg += `<rect x="${x.toFixed(1)}" y="${(H - B - h).toFixed(1)}" width="${(bw * 0.6).toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="#34d399"><title>${date}: ${fmt(d.saved)} token tasarruf · ${d.prompts} prompt</title></rect>`;
    if (i % step === 0) svg += `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 4}" fill="#8b93a7" font-size="9" text-anchor="middle">${date.slice(5)}</text>`;
  });
  el.innerHTML = svg + "</svg>";
}

async function loadMcpSavings() {
  try {
    const m = await api("/api/mcp/savings");
    state.mcp = m;
    renderCards(state.stats?.totals || {}, m);
    drawMcpSavings(m);
  } catch { /* sessiz geç */ }
}

function drawDaily(daily) {
  const el = $("#chart-daily");
  const W = Math.max(el.clientWidth || 700, 320), H = 220;
  const L = 46, R = 6, T = 10, B = 24;
  const iw = W - L - R, ih = H - T - B;
  const max = Math.max(1, ...daily.map((d) => d.input + d.output + d.reasoning));
  const bw = iw / daily.length;
  let svg = `<svg viewBox="0 0 ${W} ${H}">`;
  for (let i = 0; i <= 4; i++) {
    const y = T + ih - (ih * i) / 4;
    svg += `<line x1="${L}" y1="${y}" x2="${W - R}" y2="${y}" stroke="#212a3d" stroke-width="1"/>`;
    svg += `<text x="${L - 6}" y="${y + 3}" fill="#8b93a7" font-size="10" text-anchor="end">${fmt((max * i) / 4)}</text>`;
  }
  daily.forEach((d, i) => {
    const x = L + i * bw + bw * 0.18;
    const w = bw * 0.64;
    let y = T + ih;
    const parts = [
      ["Girdi", d.input, "#6366f1"],
      ["Çıktı", d.output, "#22d3ee"],
      ["Reasoning", d.reasoning, "#f472b6"],
    ];
    for (const [name, val, color] of parts) {
      if (!val) continue;
      const h = (val / max) * ih;
      y -= h;
      svg += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${color}"><title>${d.date} — ${name}: ${fmt(val)}</title></rect>`;
    }
    const tt = `${d.date}\nGirdi: ${fmt(d.input)}\nÇıktı: ${fmt(d.output)}\nReasoning: ${fmt(d.reasoning)}\nMesaj: ${d.messages}\nMaliyet: ${fmtCost(d.cost)}`;
    svg += `<rect x="${(L + i * bw).toFixed(1)}" y="${T}" width="${bw.toFixed(1)}" height="${ih}" fill="transparent"><title>${esc(tt)}</title></rect>`;
    if (i % 5 === 0) svg += `<text x="${(L + i * bw + bw / 2).toFixed(1)}" y="${H - 7}" fill="#8b93a7" font-size="10" text-anchor="middle">${d.date.slice(5)}</text>`;
  });
  svg += "</svg>";
  el.innerHTML = svg;
  $("#daily-legend").innerHTML =
    `<span><i style="background:#6366f1"></i>Girdi</span><span><i style="background:#22d3ee"></i>Çıktı</span><span><i style="background:#f472b6"></i>Reasoning</span>`;
}

function drawDonut(models) {
  const top = models.slice(0, 7);
  const rest = models.slice(7);
  const data = top.map((m) => ({ nm: m.model, v: m.input + m.output + m.reasoning, m }));
  if (rest.length) {
    data.push({ nm: `diger (${rest.length})`, v: rest.reduce((a, m) => a + m.input + m.output + m.reasoning, 0), m: null });
  }
  const total = data.reduce((a, d) => a + d.v, 0);
  const el = $("#donut");
  if (!total) { el.innerHTML = `<div class="dim">veri yok</div>`; $("#donut-legend").innerHTML = ""; return; }
  const cx = 75, cy = 75, r0 = 40, r1 = 68;
  let a = -Math.PI / 2, paths = "";
  data.forEach((d, i) => {
    const a1 = a + (d.v / total) * Math.PI * 2;
    if (d.v > 0) {
      const large = a1 - a > Math.PI ? 1 : 0;
      const p = (ang, rr) => `${(cx + rr * Math.cos(ang)).toFixed(2)},${(cy + rr * Math.sin(ang)).toFixed(2)}`;
      paths += `<path d="M${p(a, r1)} A${r1},${r1} 0 ${large} 1 ${p(a1, r1)} L${p(a1, r0)} A${r0},${r0} 0 ${large} 0 ${p(a, r0)} Z" fill="${PALETTE[i % PALETTE.length]}"><title>${esc(d.nm)}: ${fmt(d.v)} (%${((d.v / total) * 100).toFixed(1)})</title></path>`;
    }
    a = a1;
  });
  el.innerHTML = `<svg viewBox="0 0 150 150">${paths}<text x="75" y="71" text-anchor="middle" fill="#e6e9f0" font-size="14" font-weight="700">${fmt(total)}</text><text x="75" y="86" text-anchor="middle" fill="#8b93a7" font-size="9">token</text></svg>`;
  $("#donut-legend").innerHTML = data.map((d, i) =>
    `<div class="row"><span class="sw" style="background:${PALETTE[i % PALETTE.length]}"></span><span class="nm" title="${esc(d.nm)}">${esc(d.nm)}</span><span class="nt">${fmt(d.v)}</span></div>`
  ).join("");
}

function drawHeatmap(hm) {
  const el = $("#heatmap");
  const days = ["Paz", "Pzt", "Sal", "Çar", "Per", "Cum", "Cmt"];
  let max = 0;
  for (const row of hm) for (const c of row) max = Math.max(max, c.t);
  let html = "";
  for (let d = 0; d < 7; d++) {
    html += `<span class="hm-day">${days[d]}</span>`;
    for (let h = 0; h < 24; h++) {
      const c = hm[d][h];
      const alpha = c.t ? 0.12 + 0.88 * Math.sqrt(c.t / (max || 1)) : 0;
      const bg = c.t ? `rgba(99,102,241,${alpha.toFixed(2)})` : "#1a2233";
      html += `<span class="hm-cell" style="background:${bg}" title="${days[d]} ${h}:00 — ${fmt(c.t)} token, ${c.m} mesaj"></span>`;
    }
  }
  html += `<span></span>`;
  for (let h = 0; h < 24; h++) html += `<span>${h % 6 === 0 ? h : ""}</span>`;
  el.innerHTML = html;
  el.classList.add("hm-hours");
}

function renderTables(s) {
  $("#table-projects").innerHTML =
    `<thead><tr><th>Proje</th><th class="num">Oturum</th><th class="num">Girdi</th><th class="num">Çıktı</th><th class="num">Reasoning</th><th class="num">Maliyet</th><th>Son</th></tr></thead><tbody>` +
    s.projects.slice(0, 12).map((p) =>
      `<tr><td class="ell" title="${esc(p.dir)}">${esc(p.name)}</td><td class="num">${p.sessions}</td><td class="num">${fmt(p.input)}</td><td class="num">${fmt(p.output)}</td><td class="num">${fmt(p.reasoning)}</td><td class="num">${fmtCost(p.cost)}</td><td class="dim">${timeAgo(p.last)}</td></tr>`
    ).join("") + "</tbody>";

  $("#table-sessions").innerHTML =
    `<thead><tr><th>Oturum</th><th>Model</th><th class="num">Mesaj</th><th class="num">Token</th><th class="num">Maliyet</th><th>Son</th><th></th></tr></thead><tbody>` +
    s.recentSessions.map((x) =>
      `<tr><td class="ell" title="${esc(x.title)}">${esc(x.title)}</td><td class="ell dim" title="${esc(x.model)}">${esc(x.model || "—")}</td><td class="num">${x.messages}</td><td class="num">${fmt(x.input + x.output)}</td><td class="num">${fmtCost(x.cost)}</td><td class="dim">${timeAgo(x.updated)}</td><td><button class="btn small" data-resume="${esc(x.id)}" data-dir="${esc(x.dir)}">▶ Devam</button></td></tr>`
    ).join("") + "</tbody>";
  $("#table-sessions").querySelectorAll("[data-resume]").forEach((b) =>
    b.addEventListener("click", () => resumeSession(b.dataset.dir, b.dataset.resume))
  );
}

/* ---------- controls ---------- */

function fillSelect(sel, models, current, withDefaultLabel) {
  const groups = {};
  for (const m of models) {
    const [p, ...rest] = m.split("/");
    (groups[p] = groups[p] || []).push(rest.join("/"));
  }
  let html = withDefaultLabel ? `<option value="">— varsayılan (${esc(state.config?.model || "?")}) —</option>` : "";
  for (const [p, ms] of Object.entries(groups)) {
    html += `<optgroup label="${esc(p)}">` + ms.map((m) => `<option value="${esc(p + "/" + m)}">${esc(m)}</option>`).join("") + "</optgroup>";
  }
  sel.innerHTML = html;
  if (current && models.includes(current)) sel.value = current;
}

async function loadModels(refresh) {
  const r = await api("/api/models" + (refresh ? "?refresh=1" : ""));
  state.models = r.models;
  fillSelect($("#model-select"), state.models, state.config?.model, false);
  fillSelect($("#small-select"), state.models, state.config?.small_model, false);
  fillSelect($("#runner-model"), state.models, "", true);
}

async function loadConfig() {
  state.config = await api("/api/config");
  $("#cfg-model").textContent = state.config.model || "?";
  $("#cfg-small").textContent = state.config.small_model || "?";
}

function fillRunnerDirs() {
  const sel = $("#runner-dir");
  const cur = sel.value;
  sel.innerHTML = state.projects.map((p) => `<option value="${esc(p.dir)}">${esc(p.name)}</option>`).join("");
  if (cur && state.projects.some((p) => p.dir === cur)) sel.value = cur;
}

function renderProjects() {
  $("#projects-root").textContent = "kok: ~/Desktop/github";
  $("#project-list").innerHTML = state.projects.map((p) =>
    `<div class="proj"><span class="nm">${esc(p.name)} ${p.git ? '<span class="g">git</span>' : ""}</span>
      <button class="btn small" data-term="${esc(p.dir)}" title="Terminalde opencode ac">⌨</button>
      <button class="btn small" data-cont="${esc(p.dir)}" title="Son oturumu devam ettir (-c)">↩</button>
      <button class="btn small" data-send="${esc(p.dir)}" title="Prompt paneline git">▶</button>
    </div>`
  ).join("");
  $("#project-list").querySelectorAll("[data-term]").forEach((b) => b.addEventListener("click", () => openTerminal(b.dataset.term, "new")));
  $("#project-list").querySelectorAll("[data-cont]").forEach((b) => b.addEventListener("click", () => openTerminal(b.dataset.cont, "continue")));
  $("#project-list").querySelectorAll("[data-send]").forEach((b) => b.addEventListener("click", () => {
    $("#runner-dir").value = b.dataset.send;
    $("#prompt-input").focus();
    document.querySelector("#prompt-input").scrollIntoView({ behavior: "smooth", block: "center" });
  }));
}

async function openTerminal(dir, mode, sessionId) {
  try {
    await api("/api/terminal", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ dir, mode, sessionId }) });
    toast("Terminal açıldı: " + dir.split("/").pop(), "ok");
  } catch (e) { toast("Terminal hatası: " + e.message, "err"); }
}
const resumeSession = (dir, id) => openTerminal(dir, "session", id);

/* ---------- prompt runner ---------- */

const QUICK = [
  { label: "📋 Repo özeti", prompt: "Bu repoyu incele: amaci, yapisi ve onemli dosyalari kisaca ozetle.", auto: false },
  { label: "🔍 Kod incelemesi", prompt: "Son degisiklikleri incele; bug, guvenlik riski ve iyilestirme onerilerini madde madde yaz.", auto: false },
  { label: "✅ Commit & push", prompt: "Tum degisiklikleri incele, uygun bir commit mesaji ile commit et ve GitHub'a push et. .env ve sifre iceren dosyalari ASLA commit etme.", auto: true },
  { label: "📘 AGENTS.md", prompt: "Repoyu analiz et ve AGENTS.md icin proje kurallari iceren bir taslak olustur.", auto: true },
];

function renderChips() {
  $("#quick-chips").innerHTML = QUICK.map((q, i) => `<button class="btn small" data-q="${i}">${q.label}</button>`).join("");
  $("#quick-chips").querySelectorAll("[data-q]").forEach((b) => b.addEventListener("click", () => {
    const q = QUICK[+b.dataset.q];
    $("#prompt-input").value = q.prompt;
    $("#runner-auto").checked = q.auto;
  }));
}

async function runPrompt() {
  const prompt = $("#prompt-input").value.trim();
  if (!prompt) return toast("Once bir prompt yazin", "err");
  $("#btn-run").disabled = true;
  $("#job-output").hidden = false;
  $("#job-output").textContent = "";
  $("#job-status").textContent = "baslatiliyor…";
  try {
    const r = await api("/api/prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, model: $("#runner-model").value || undefined, dir: $("#runner-dir").value || undefined, auto: $("#runner-auto").checked, mcp: $("#runner-mcp").checked, optimize: $("#runner-optimize").checked }),
    });
    state.jobId = r.jobId;
    if (r.mcpSavings !== undefined && r.mcpSavings !== null) {
      $("#job-status").textContent = "baslatiliyor… 💾 MCP: " + r.mcpSavings + "%" +
        (r.mcpSavedTokens ? " · " + r.mcpSavedTokens + " token" : "") + " tasarruf";
      loadMcpSavings();
    }
    $("#btn-kill").hidden = false;
    clearInterval(state.jobTimer);
    state.jobTimer = setInterval(pollJob, 1000);
    pollJob();
  } catch (e) {
    toast("Baslatilamadi: " + e.message, "err");
    $("#btn-run").disabled = false;
    $("#job-status").textContent = "";
  }
}

async function pollJob() {
  if (!state.jobId) return;
  let j;
  try { j = await api("/api/jobs/" + state.jobId); } catch { return; }
  const out = $("#job-output");
  const txt = j.output + (j.stderr ? "\n[stderr]\n" + j.stderr : "") + (j.status === "failed" && j.raw ? "\n[ham cikti]\n" + j.raw.slice(-4000) : "");
  out.textContent = txt || "(henuz cikti yok…)";
  out.scrollTop = out.scrollHeight;
  $("#job-status").textContent = (j.attach ? "⚡ opencode sunucusu · " : "") + ({
    running: "⏳ calisiyor…",
    done: "✔ tamamlandi",
    failed: "✖ hata (" + j.exit + ")",
    killed: "■ durduruldu",
    timeout: "⌛ zaman asimi (10 dk)",
  })[j.status] || j.status;
  // MCP tasarruf bilgilerini göster
  if (j.mcpSavings !== undefined && j.mcpSavings !== null) {
    const savingsLine = '💾 MCP: ' + j.mcpSavings + '%' +
      (j.mcpSavedTokens ? ' · ' + j.mcpSavedTokens + ' token' : '') + ' tasarruf';
    const statusEl = $("#job-status");
    const existingText = statusEl.textContent || "";
    statusEl.textContent = existingText.includes("MCP") ? existingText : existingText + ' ' + savingsLine;
  }

  if (j.ended) {
    clearInterval(state.jobTimer);
    state.jobTimer = null;
    state.jobId = null;
    $("#btn-run").disabled = false;
    $("#btn-kill").hidden = true;
    toast(j.status === "done" ? "Prompt tamamlandi" : "Is bitti: " + j.status, j.status === "done" ? "ok" : "err");
    loadStats();
  }
}

/* ---------- health & boot ---------- */

async function loadHealth() {
  try {
    const h = await api("/api/health");
    $("#status-chip").className = "chip ok";
    $("#status-chip").textContent = `v${h.version} · DB ${(h.dbSize / 1048576).toFixed(1)} MB · ${h.attach ? "sunucuya bagli" : "yerel mod"}` + (h.runningJobs ? ` · ${h.runningJobs} aktif is` : "");
  } catch {
    $("#status-chip").className = "chip err";
    $("#status-chip").textContent = "sunucuya erisilemedi";
  }
}

async function loadStats() {
  try {
    const s = await api("/api/stats");
    state.stats = s;
    state.mcp = s.mcpSavings;
    renderCards(s.totals, state.mcp);
    drawMcpSavings(state.mcp);
    drawDaily(s.daily);
    drawDonut(s.models);
    drawHeatmap(s.heatmap);
    renderTables(s);
  } catch (e) { toast("Istatistik hatasi: " + e.message, "err"); }
}

async function boot() {
  renderChips();
  await loadHealth();
  try {
    await loadConfig();
    await loadModels();
  } catch (e) { toast("Config/models: " + e.message, "err"); }
  try {
    const pr = await api("/api/projects");
    state.projects = pr.projects;
    fillRunnerDirs();
    renderProjects();
  } catch (e) { toast("Proje listesi: " + e.message, "err"); }
  await loadStats();
  setInterval(loadStats, 60000);
  setInterval(loadHealth, 30000);
}

$("#btn-refresh").addEventListener("click", () => { loadStats(); loadHealth(); toast("Yenilendi", "ok"); });
$("#btn-logout").addEventListener("click", async () => {
  try { await api("/api/auth/logout", { method: "POST" }); } catch { /* oturum zaten kapalı */ }
  location.assign("/login");
});
$("#btn-publish").addEventListener("click", async () => {
  $("#btn-publish").disabled = true;
  try {
    const r = await api("/api/publish", { method: "POST" });
    toast(r.changed ? "GitHub Pages guncellendi (push edildi)" : "Pages zaten guncel (degisiklik yok)", "ok");
  } catch (e) { toast("Yayinlama hatasi: " + e.message, "err"); }
  $("#btn-publish").disabled = false;
});
$("#btn-reload-models").addEventListener("click", async () => { await loadModels(true); toast("Model listesi yenilendi", "ok"); });
$("#btn-apply-model").addEventListener("click", async () => {
  try {
    const m = $("#model-select").value, sm = $("#small-select").value;
    await api("/api/model", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: m, target: "model" }) });
    if (sm) await api("/api/model", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: sm, target: "small_model" }) });
    await loadConfig();
    toast(`Varsayılan model: ${m}`, "ok");
  } catch (e) { toast("Model degistirilemedi: " + e.message, "err"); }
});
$("#btn-run").addEventListener("click", runPrompt);
$("#btn-kill").addEventListener("click", async () => {
  if (!state.jobId) return;
  await api("/api/jobs/" + state.jobId + "/kill", { method: "POST" });
});
$("#prompt-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) runPrompt();
});
window.addEventListener("resize", () => { if (state.stats) { drawDaily(state.stats.daily); } });

boot();
