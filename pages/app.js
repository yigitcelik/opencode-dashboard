const REPO = "yigitcelik/opencode-dashboard";
const ISSUE_BASE = `https://github.com/${REPO}/issues/new`;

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
function toast(msg, type = "") {
  const el = document.createElement("div");
  el.className = "toast " + type;
  el.textContent = msg;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), 5000);
}

const PALETTE = ["#6366f1", "#22d3ee", "#34d399", "#fbbf24", "#f472b6", "#f87171", "#a78bfa", "#64748b"];

/* ---------- issue builder ---------- */

function openIssue(title, cmdObj) {
  const body = "```opencode\n" + JSON.stringify(cmdObj, null, 2) + "\n```\n\n> Bu issue'yu olusturan buton: opencode-dashboard (GitHub Pages). Mac'teki watcher komutu calistirip sonucu yazip kapatacak.";
  const url = ISSUE_BASE + "?title=" + encodeURIComponent(title) + "&labels=opencode&body=" + encodeURIComponent(body);
  window.open(url, "_blank", "noopener");
  toast("Issue formu yeni sekmede acildi — \"Create issue\"'ye basin", "ok");
}

const QUICK = [
  { key: "summary", label: "📋 Repo özeti", title: "Repo özeti" },
  { key: "review", label: "🔍 Kod incelemesi", title: "Kod incelemesi" },
  { key: "commit", label: "✅ Commit & push", title: "Commit & push" },
  { key: "agentsmd", label: "📘 AGENTS.md", title: "AGENTS.md olustur" },
];

/* ---------- render ---------- */

function renderCards(t) {
  const total = (t.input || 0) + (t.output || 0) + (t.reasoning || 0);
  const cards = [
    ["Toplam token", fmt(total), `girdi ${fmt(t.input)} · çıktı ${fmt(t.output)}`, true],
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
    for (const [name, val, color] of [["Girdi", d.input, "#6366f1"], ["Çıktı", d.output, "#22d3ee"], ["Reasoning", d.reasoning, "#f472b6"]]) {
      if (!val) continue;
      const h = (val / max) * ih;
      y -= h;
      svg += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${color}"><title>${d.date} — ${name}: ${fmt(val)}</title></rect>`;
    }
    const tt = `${d.date}\nGirdi: ${fmt(d.input)}\nÇıktı: ${fmt(d.output)}\nReasoning: ${fmt(d.reasoning)}\nMesaj: ${d.messages}\nMaliyet: ${fmtCost(d.cost)}`;
    svg += `<rect x="${(L + i * bw).toFixed(1)}" y="${T}" width="${bw.toFixed(1)}" height="${ih}" fill="transparent"><title>${esc(tt)}</title></rect>`;
    if (i % 5 === 0) svg += `<text x="${(L + i * bw + bw / 2).toFixed(1)}" y="${H - 7}" fill="#8b93a7" font-size="10" text-anchor="middle">${d.date.slice(5)}</text>`;
  });
  el.innerHTML = svg + "</svg>";
  $("#daily-legend").innerHTML =
    `<span><i style="background:#6366f1"></i>Girdi</span><span><i style="background:#22d3ee"></i>Çıktı</span><span><i style="background:#f472b6"></i>Reasoning</span>`;
}

function drawDonut(models) {
  const top = models.slice(0, 7);
  const rest = models.slice(7);
  const data = top.map((m) => ({ nm: m.model, v: m.input + m.output + m.reasoning }));
  if (rest.length) data.push({ nm: `diger (${rest.length})`, v: rest.reduce((a, m) => a + m.input + m.output + m.reasoning, 0) });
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
      html += `<span class="hm-cell" style="background:${c.t ? `rgba(99,102,241,${alpha.toFixed(2)})` : "#1a2233"}" title="${days[d]} ${h}:00 — ${fmt(c.t)} token, ${c.m} mesaj"></span>`;
    }
  }
  html += `<span></span>`;
  for (let h = 0; h < 24; h++) html += `<span>${h % 6 === 0 ? h : ""}</span>`;
  el.innerHTML = html;
  el.classList.add("hm-hours");
}

function renderTables(stats) {
  $("#table-projects").innerHTML =
    `<thead><tr><th>Proje</th><th class="num">Oturum</th><th class="num">Girdi</th><th class="num">Çıktı</th><th class="num">Reasoning</th><th class="num">Maliyet</th></tr></thead><tbody>` +
    stats.projects.slice(0, 15).map((p) =>
      `<tr><td class="ell" title="${esc(p.name)}">${esc(p.name)}</td><td class="num">${p.sessions}</td><td class="num">${fmt(p.input)}</td><td class="num">${fmt(p.output)}</td><td class="num">${fmt(p.reasoning)}</td><td class="num">${fmtCost(p.cost)}</td></tr>`
    ).join("") + "</tbody>";
}

function fillCommands(stats) {
  const opts = stats.models.map((m) => `<option value="${esc(m.model)}">${esc(m.model)}</option>`).join("");
  $("#cmd-model").innerHTML = `<option value="">— varsayılan —</option>` + opts;
  $("#model-pick").innerHTML = opts;
  $("#project-list").innerHTML = stats.projects.map((p) => `<option value="${esc(p.name)}">`).join("");
  $("#quick-grid").innerHTML = QUICK.map((q, i) => `<button class="btn" data-q="${i}">${q.label}</button>`).join("");
  $("#quick-grid").querySelectorAll("[data-q]").forEach((b) => b.addEventListener("click", () => {
    const q = QUICK[+b.dataset.q];
    const project = $("#cmd-project").value.trim();
    if (!project) { toast("Once proje klasorunu secin/doldurun", "err"); return; }
    openIssue(`${q.title} — ${project}`, { action: q.key, project });
  }));
}

/* ---------- boot ---------- */

async function boot() {
  $("#issues-link").href = `https://github.com/${REPO}/issues?q=label%3Aopencode`;
  $("#repo-link").href = `https://github.com/${REPO}`;
  let stats;
  try {
    const r = await fetch("data/stats.json?ts=" + Date.now());
    if (!r.ok) throw new Error(r.status);
    stats = await r.json();
  } catch {
    document.querySelector("main").innerHTML = `<div class="panel" style="grid-column:1/-1"><h2>Veri yok</h2><p class="dim">Mac'inde <code>node server.js</code> calistirip "Pages'i guncelle" butonuna bas (veya <code>node publish-stats.js</code>).</p></div>`;
    return;
  }
  $("#updated-chip").textContent = "guncelleme: " + new Date(stats.updatedAt).toLocaleString("tr-TR");
  renderCards(stats.totals);
  drawDaily(stats.daily);
  drawDonut(stats.models);
  drawHeatmap(stats.heatmap);
  renderTables(stats);
  fillCommands(stats);
}

$("#btn-send").addEventListener("click", () => {
  const prompt = $("#cmd-prompt").value.trim();
  if (!prompt) return toast("Once bir prompt yazin", "err");
  const project = $("#cmd-project").value.trim() || undefined;
  const model = $("#cmd-model").value || undefined;
  openIssue(`run: ${prompt.slice(0, 56)}`, { action: "run", prompt, project, model });
});
$("#btn-model").addEventListener("click", () => {
  const model = $("#model-pick").value;
  if (!model) return toast("Model sec", "err");
  openIssue(`model: ${model}`, { action: "model", model });
});
boot();
