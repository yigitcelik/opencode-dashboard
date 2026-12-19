import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DB_SRC = path.join(os.homedir(), ".local/share/opencode/opencode.db");
export const DAY = 86400000;

export function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocdash-"));
  const base = path.join(dir, "db.sqlite");
  try {
    fs.copyFileSync(DB_SRC, base);
    for (const suffix of ["-wal", "-shm"]) {
      if (fs.existsSync(DB_SRC + suffix)) fs.copyFileSync(DB_SRC + suffix, base + suffix);
    }
    const db = new DatabaseSync(base);
    try { return fn(db); } finally { db.close(); }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function pad2(n) { return String(n).padStart(2, "0"); }
export function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function modelString(m) {
  if (!m) return "";
  if (typeof m === "string") {
    try { const j = JSON.parse(m); return `${j.providerID}/${j.id}`; } catch { return m; }
  }
  return `${m.providerID}/${m.id}`;
}

export function stats() {
  return withDb((db) => {
    const since = Date.now() - 90 * DAY;

    const sessions = db.prepare(
      `SELECT id, directory, title, model, cost, tokens_input, tokens_output, tokens_reasoning,
              tokens_cache_read, tokens_cache_write, time_created, time_updated
       FROM session ORDER BY time_updated DESC`
    ).all();

    const msgCounts = new Map(
      db.prepare(`SELECT session_id sid, count(*) n FROM message GROUP BY session_id`).all()
        .map((r) => [r.sid, r.n])
    );

    const msgs = db.prepare(
      `SELECT m.data d, m.time_created t FROM message m WHERE m.time_created >= ?`
    ).all(since);

    const daily = new Map();
    const models = new Map();
    const heatmap = Array.from({ length: 7 }, () =>
      Array.from({ length: 24 }, () => ({ t: 0, m: 0, c: 0 }))
    );
    let winMessages = 0;

    for (const row of msgs) {
      let d;
      try { d = JSON.parse(row.d); } catch { continue; }
      if (d.role !== "assistant") continue;
      winMessages++;
      const tk = d.tokens || {};
      const cache = tk.cache || {};
      const tokIn = tk.input || 0, tokOut = tk.output || 0, tokRe = tk.reasoning || 0;
      const tokCr = cache.read || 0, tokCw = cache.write || 0;
      const total = tk.total ?? tokIn + tokOut + tokRe + tokCr + tokCw;
      const cost = d.cost || 0;
      const model = `${d.providerID || "?"}/${d.modelID || "?"}`;
      const date = dayKey(row.t);

      const dk = daily.get(date) || { date, input: 0, output: 0, reasoning: 0, cost: 0, messages: 0 };
      dk.input += tokIn; dk.output += tokOut; dk.reasoning += tokRe; dk.cost += cost; dk.messages++;
      daily.set(date, dk);

      const mk = models.get(model) || { model, messages: 0, input: 0, output: 0, reasoning: 0, cost: 0 };
      mk.messages++; mk.input += tokIn; mk.output += tokOut; mk.reasoning += tokRe; mk.cost += cost;
      models.set(model, mk);

      const dt = new Date(row.t);
      const cell = heatmap[dt.getDay()][dt.getHours()];
      cell.t += total; cell.m++; cell.c += cost;
    }

    const totals = {
      sessions: sessions.length,
      messages: db.prepare(`SELECT count(*) n FROM message`).get().n,
      recentMessages: winMessages,
      input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0,
    };
    for (const s of sessions) {
      totals.input += s.tokens_input || 0;
      totals.output += s.tokens_output || 0;
      totals.reasoning += s.tokens_reasoning || 0;
      totals.cacheRead += s.tokens_cache_read || 0;
      totals.cacheWrite += s.tokens_cache_write || 0;
      totals.cost += s.cost || 0;
    }

    const projects = db.prepare(
      `SELECT s.directory dir, p.name pname,
              count(*) n,
              sum(s.tokens_input) ti, sum(s.tokens_output) tot, sum(s.tokens_reasoning) tre,
              sum(s.tokens_cache_read) cr, sum(s.tokens_cache_write) cw,
              sum(s.cost) cost, max(s.time_updated) last
       FROM session s LEFT JOIN project p ON p.id = s.project_id
       GROUP BY s.directory
       ORDER BY (ti + tot) DESC`
    ).all().map((r) => ({
      dir: r.dir,
      name: r.pname || path.basename(r.dir),
      sessions: r.n,
      input: r.ti || 0, output: r.tot || 0, reasoning: r.tre || 0,
      cacheRead: r.cr || 0, cacheWrite: r.cw || 0,
      cost: r.cost || 0, last: r.last,
    }));

    const dailyList = [];
    for (let i = 29; i >= 0; i--) {
      const k = dayKey(Date.now() - i * DAY);
      dailyList.push(daily.get(k) || { date: k, input: 0, output: 0, reasoning: 0, cost: 0, messages: 0 });
    }

    const recentSessions = sessions.slice(0, 20).map((s) => ({
      id: s.id,
      title: s.title,
      dir: s.directory,
      model: modelString(s.model),
      cost: s.cost || 0,
      input: s.tokens_input || 0,
      output: s.tokens_output || 0,
      messages: msgCounts.get(s.id) || 0,
      updated: s.time_updated,
    }));

    return {
      totals,
      daily: dailyList,
      models: [...models.values()].sort((a, b) => (b.input + b.output) - (a.input + a.output)),
      projects,
      heatmap,
      recentSessions,
      lastActivity: sessions[0] ? sessions[0].time_updated : 0,
      updatedAt: Date.now(),
    };
  });
}

/* Pages icin paylasima uygun (scrub edilmis) veri: oturum basliklari ve tam yollar yok. */
export function publicStats() {
  const s = stats();
  return {
    totals: s.totals,
    daily: s.daily,
    models: s.models,
    projects: s.projects.map((p) => ({
      name: p.name, sessions: p.sessions, input: p.input, output: p.output,
      reasoning: p.reasoning, cost: p.cost, last: p.last,
    })),
    heatmap: s.heatmap,
    updatedAt: s.updatedAt,
  };
}

/* stats.json dosyasini yazar; gercekten veri degistiyse true doner (updatedAt hariç). */
export function writePublicStats(file) {
  const s = publicStats();
  let changed = true;
  try {
    const old = JSON.parse(fs.readFileSync(file, "utf8"));
    changed = JSON.stringify({ ...old, updatedAt: 0 }) !== JSON.stringify({ ...s, updatedAt: 0 });
  } catch { /* dosya yoksa yaz */ }
  if (changed || !fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(s));
  }
  return changed;
}
