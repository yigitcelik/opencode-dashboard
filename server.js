import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const HOST = "127.0.0.1";
const DB_SRC = path.join(os.homedir(), ".local/share/opencode/opencode.db");
const CONFIG_PATH = path.join(os.homedir(), ".config/opencode/opencode.jsonc");
const CONFIG_PATH_JSON = path.join(os.homedir(), ".config/opencode/opencode.json");
const PROJECTS_ROOT = process.env.PROJECTS_ROOT || path.join(os.homedir(), "Desktop/github");
const PUBLIC_DIR = path.join(__dirname, "public");

const DAY = 86400000;

/* ---------- helpers ---------- */

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 256 * 1024) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new Error("invalid JSON")); }
    });
    req.on("error", reject);
  });
}

function withDb(fn) {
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

function pad2(n) { return String(n).padStart(2, "0"); }
function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function stripJsonc(s) {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'\\])\/\/[^\n]*/gm, "$1")
    .replace(/,(\s*[}\]])/g, "$1");
}

function readConfig() {
  const p = fs.existsSync(CONFIG_PATH) ? CONFIG_PATH : CONFIG_PATH_JSON;
  if (!fs.existsSync(p)) return null;
  try { return { path: p, data: JSON.parse(stripJsonc(fs.readFileSync(p, "utf8"))) }; }
  catch { return null; }
}

function modelString(m) {
  if (!m) return "";
  if (typeof m === "string") {
    try { const j = JSON.parse(m); return `${j.providerID}/${j.id}`; } catch { return m; }
  }
  return `${m.providerID}/${m.id}`;
}

/* ---------- stats ---------- */

function stats() {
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

/* ---------- models / config ---------- */

let modelsCache = { at: 0, list: null };

function modelsFromConfig() {
  const cfg = readConfig();
  if (!cfg) return [];
  const out = [];
  for (const [pid, p] of Object.entries(cfg.data.provider || {})) {
    for (const mid of Object.keys(p.models || {})) out.push(`${pid}/${mid}`);
  }
  return out.sort();
}

function listModels() {
  return new Promise((resolve) => {
    if (modelsCache.list && Date.now() - modelsCache.at < 5 * 60 * 1000) return resolve(modelsCache.list);
    const child = spawn("opencode", ["models"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const to = setTimeout(() => { child.kill(); resolve(modelsCache.list || modelsFromConfig()); }, 15000);
    child.stdout.on("data", (c) => (out += c));
    child.on("error", () => { clearTimeout(to); resolve(modelsCache.list || modelsFromConfig()); });
    child.on("close", (code) => {
      clearTimeout(to);
      if (code === 0) {
        const list = out.split("\n").map((s) => s.trim()).filter((s) => s.includes("/")).sort();
        if (list.length) { modelsCache = { at: Date.now(), list }; return resolve(list); }
      }
      resolve(modelsCache.list || modelsFromConfig());
    });
  });
}

function setDefaultModel(model, target) {
  if (!/^[\w.\-]+\/[\w.\-]+$/.test(model)) throw new Error("gecersiz model adi");
  const key = target === "small_model" ? "small_model" : "model";
  const p = fs.existsSync(CONFIG_PATH) ? CONFIG_PATH : CONFIG_PATH_JSON;
  if (!fs.existsSync(p)) throw new Error("opencode config bulunamadi");
  const src = fs.readFileSync(p, "utf8");
  const re = new RegExp(`^([ \\t]*"${key}"\\s*:\\s*)"[^"]*"`, "m");
  if (!re.test(src)) throw new Error(`config icinde "${key}" anahtari bulunamadi`);
  fs.writeFileSync(p, src.replace(re, `$1"${model}"`));
  const cfg = readConfig();
  return { path: p, model: cfg?.data?.model, small_model: cfg?.data?.small_model };
}

/* ---------- projects & sessions ---------- */

function listProjects() {
  const found = new Map();
  if (fs.existsSync(PROJECTS_ROOT)) {
    for (const e of fs.readdirSync(PROJECTS_ROOT, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const full = path.join(PROJECTS_ROOT, e.name);
      found.set(full, { name: e.name, dir: full, git: fs.existsSync(path.join(full, ".git")) });
    }
  }
  try {
    withDb((db) => {
      for (const r of db.prepare(`SELECT DISTINCT directory FROM session`).all()) {
        if (r.directory && r.directory !== "/" && !found.has(r.directory) && fs.existsSync(r.directory) && !r.directory.startsWith(PROJECTS_ROOT)) {
          found.set(r.directory, { name: path.basename(r.directory), dir: r.directory, git: fs.existsSync(path.join(r.directory, ".git")) });
        }
      }
    });
  } catch { /* db okunamazsa sadece klasorleri dondur */ }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name, "tr"));
}

/* ---------- terminal ---------- */

function appleEsc(s) { return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"'); }

function openTerminal(dir, mode, sessionId) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error("gecersiz dizin");
  let cmd = "opencode";
  if (mode === "continue") cmd = "opencode -c";
  if (mode === "session") {
    if (!/^[A-Za-z0-9_-]+$/.test(sessionId || "")) throw new Error("gecersiz session id");
    cmd = `opencode --session ${sessionId}`;
  }
  const script = `tell application "Terminal" to activate\ntell application "Terminal" to do script "cd \\"${appleEsc(dir)}\\" && ${cmd}"`;
  spawn("osascript", ["-e", script], { stdio: "ignore" });
  return { ok: true, cmd, dir };
}

/* ---------- prompt jobs ---------- */

const jobs = new Map();
let jobSeq = 1;

const ATTACH_URL = process.env.OPENCODE_ATTACH !== undefined
  ? (process.env.OPENCODE_ATTACH || null)
  : "http://127.0.0.1:4096";
let attachProbe = { at: 0, ok: false };

function probeAttach() {
  return new Promise((resolve) => {
    if (!ATTACH_URL) return resolve(null);
    if (Date.now() - attachProbe.at < 15000) return resolve(attachProbe.ok ? ATTACH_URL : null);
    const req = http.get(ATTACH_URL + "/", { timeout: 500 }, (res) => {
      res.resume();
      attachProbe = { at: Date.now(), ok: true };
      resolve(ATTACH_URL);
    });
    req.on("error", () => { attachProbe = { at: Date.now(), ok: false }; resolve(null); });
    req.on("timeout", () => { req.destroy(); attachProbe = { at: Date.now(), ok: false }; resolve(null); });
  });
}


function capAppend(job, field, text) {
  job[field] = ((job[field] || "") + text).slice(-200000);
}

function startJob({ prompt, model, dir, title, auto, mcp }) {
  if (!prompt || !prompt.trim()) throw new Error("bos prompt");
  if (dir && (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory())) throw new Error("gecersiz dizin");
  const cwd = dir || process.cwd();
  return probeAttach().then((attach) => startJobInner({ prompt, model, dir, cwd, title, auto, mcp, attach }));
}

function startJobInner({ prompt, model, dir, cwd, title, auto, mcp, attach }) {
  const args = ["run", "--format", "json"];
  if (attach) {
    args.push("--attach", attach);
    args.push("--pure");
    if (dir) args.push("--dir", dir);
  } else if (!mcp) {
    args.push("--pure");
  }
  if (model) {
    if (!/^[\w.\-]+\/[\w.\-]+$/.test(model)) throw new Error("gecersiz model");
    args.push("-m", model);
  }
  if (auto) args.push("--auto");
  args.push("--title", String(title || prompt.trim().slice(0, 48)));
  args.push("--", prompt);

  const id = String(jobSeq++);
  const job = {
    id, status: "running", prompt, model: model || null, dir: cwd, auto: !!auto, mcp: !!mcp, attach: attach || null,
    output: "", raw: "", stderr: "", exit: null, started: Date.now(), ended: null,
  };
  jobs.set(id, job);

  const child = spawn("opencode", args, { cwd, env: process.env });
  job.child = child;
  const guard = setTimeout(() => {
    if (!job.ended) {
      job.status = "timeout";
      child.kill();
      capAppend(job, "output", "\n[is 10 dakikayi asinca durduruldu]\n");
    }
  }, 10 * 60 * 1000);
  let lineBuf = "";
  child.stdout.on("data", (c) => {
    lineBuf += c.toString("utf8");
    const lines = lineBuf.split("\n");
    lineBuf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.type === "text" && ev.part?.text) capAppend(job, "output", ev.part.text);
        else if (ev.type === "error" || ev.error) capAppend(job, "output", `\n[hata] ${JSON.stringify(ev.error || ev)}\n`);
        else if (ev.type === "step_finish" && ev.part?.cost) capAppend(job, "output", `\n[step bitti · maliyet $${ev.part.cost.toFixed(4)}]\n`);
        else capAppend(job, "raw", line + "\n");
      } catch { capAppend(job, "raw", line + "\n"); }
    }
  });
  child.stderr.on("data", (c) => capAppend(job, "stderr", c.toString("utf8")));
  child.on("error", (e) => {
    job.status = "failed"; job.exit = -1; job.ended = Date.now();
    capAppend(job, "output", `\n[opencode baslatilamadi: ${e.message}]\n`);
  });
  child.on("close", (code) => {
    clearTimeout(guard);
    if (lineBuf.trim()) capAppend(job, "raw", lineBuf + "\n");
    if (!job.ended) {
      job.status = job.status === "killed" || job.status === "timeout" ? job.status : code === 0 ? "done" : "failed";
      job.exit = code; job.ended = Date.now();
    }
  });

  for (const [k, j] of jobs) {
    if (j.ended && Date.now() - j.ended > 30 * 60 * 1000) jobs.delete(k);
  }
  return job;
}

function jobPublic(job) {
  return {
    id: job.id, status: job.status, prompt: job.prompt, model: job.model, dir: job.dir, attach: job.attach,
    output: job.output.slice(-60000), raw: job.raw.slice(-20000), stderr: job.stderr.slice(-8000),
    exit: job.exit, started: job.started, ended: job.ended,
  };
}

/* ---------- http ---------- */

function opencodeVersion() {
  return new Promise((resolve) => {
    execFile("opencode", ["--version", "--pure"], { timeout: 10000 }, (err, out) => {
      resolve(err ? "bilinmiyor" : out.trim().split("\n").pop().trim());
    });
  });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    if (p.startsWith("/api/")) {
      if (req.method === "GET" && p === "/api/health") {
        const version = await opencodeVersion();
        let dbSize = 0;
        try { dbSize = fs.statSync(DB_SRC).size; } catch { /* yok */ }
        const running = [...jobs.values()].filter((j) => !j.ended).length;
        const attach = await probeAttach();
        return json(res, 200, { ok: true, version, dbExists: fs.existsSync(DB_SRC), dbSize, runningJobs: running, attach: !!attach, uptime: process.uptime() });
      }
      if (req.method === "GET" && p === "/api/stats") return json(res, 200, stats());
      if (req.method === "GET" && p === "/api/export") {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="opencode-stats-${dayKey(Date.now())}.json"`,
        });
        return res.end(JSON.stringify(stats(), null, 2));
      }
      if (req.method === "GET" && p === "/api/models") return json(res, 200, { models: await listModels(), refresh: url.searchParams.get("refresh") === "1" });
      if (req.method === "GET" && p === "/api/config") {
        const cfg = readConfig();
        return json(res, 200, { model: cfg?.data?.model || null, small_model: cfg?.data?.small_model || null, path: cfg?.path || null });
      }
      if (req.method === "POST" && p === "/api/model") {
        const b = await readBody(req);
        return json(res, 200, setDefaultModel(b.model, b.target));
      }
      if (req.method === "GET" && p === "/api/projects") return json(res, 200, { projects: listProjects(), root: PROJECTS_ROOT });
      if (req.method === "GET" && p === "/api/sessions") {
        const s = stats();
        return json(res, 200, { sessions: s.recentSessions });
      }
      if (req.method === "POST" && p === "/api/prompt") {
        const b = await readBody(req);
        const job = await startJob(b);
        return json(res, 200, { jobId: job.id });
      }
      const jobMatch = p.match(/^\/api\/jobs\/(\d+)(\/kill)?$/);
      if (jobMatch && req.method === "GET") {
        const job = jobs.get(jobMatch[1]);
        if (!job) return json(res, 404, { error: "is bulunamadi" });
        return json(res, 200, jobPublic(job));
      }
      if (jobMatch && req.method === "POST") {
        const job = jobs.get(jobMatch[1]);
        if (!job) return json(res, 404, { error: "is bulunamadi" });
        if (!job.ended) { job.status = "killed"; job.child?.kill(); }
        return json(res, 200, jobPublic(job));
      }
      if (req.method === "POST" && p === "/api/terminal") {
        const b = await readBody(req);
        return json(res, 200, openTerminal(b.dir, b.mode, b.sessionId));
      }
      return json(res, 404, { error: "endpoint yok" });
    }

    if (req.method !== "GET") return json(res, 405, { error: "method yok" });
    const rel = p === "/" ? "index.html" : p.slice(1);
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404); return res.end("404");
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    json(res, 400, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`opencode-dashboard http://${HOST}:${PORT}`);
});
