import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stats, writePublicStats, withDb, dayKey, DB_SRC } from "./stats.js";
import {
  initAuth, checkPassword, checkLocalToken, createSession, getSession, destroySession,
  clientIp, failureState, recordFailure, clearFailures, delayFailure,
  parseCookies, cookieFlags, securityHeaders,
} from "./auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const HOST = "127.0.0.1";
const PYTHON = process.env.PYTHON || "python3";
const CONFIG_PATH = path.join(os.homedir(), ".config/opencode/opencode.jsonc");
const CONFIG_PATH_JSON = path.join(os.homedir(), ".config/opencode/opencode.json");
const PROJECTS_ROOT = process.env.PROJECTS_ROOT || path.join(os.homedir(), "Desktop/github");
const PUBLIC_DIR = path.join(__dirname, "public");
const DAY = 86400000;
const SECURITY_HEADERS = securityHeaders();
const authInfo = initAuth();

// --- MCP (Model Control Panel) Integration ---
// Use python3 from PATH; dashboard assumes prompt_optimization_mcp/app.py is sibling to this repo
const MCP_APP_REL_PATH = "prompt_optimization_mcp/app.py";
const MCP_PORT = 5050;
const MCP_URL = `http://127.0.0.1:${MCP_PORT}`;
let mcpProcess = null;
let mcpReady = false;
let mcpStartPromise = null;
const MCP_START_TIMEOUT = 15000; // 15 saniye
const MCP_RESTART_DELAY = 3000; // 3 sanika

/* ---------- helpers ---------- */

function run(cmd, args, cwd, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { cwd: cwd || __dirname, env: process.env });
    let out = "", err = "";
    const to = setTimeout(() => c.kill(), timeoutMs);
    c.stdout.on("data", (x) => (out += x));
    c.stderr.on("data", (x) => (err += x));
    c.on("error", (e) => { clearTimeout(to); reject(e); });
    c.on("close", (code) => {
      clearTimeout(to);
      code === 0 ? resolve(out.trim()) : reject(new Error(err.slice(0, 400) || `exit ${code}`));
    });
  });
}

function json(res, code, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS, ...extra });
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
    mcpSavings: job.mcpSavings ?? null,
    mcpSavedTokens: job.mcpSavedTokens ?? 0,
    mcpOriginalTokens: job.mcpOriginalTokens ?? 0,
    mcpOptimizedTokens: job.mcpOptimizedTokens ?? 0,
    mcpOriginalPrompt: job.mcpOriginalPrompt ?? null,
    mcpOptimizedPrompt: job.mcpOptimizedPrompt ?? null,
    mcpUsed: !!job.mcpUsed,
  };
}

/* ---------- pages publish ---------- */

let repoSlug = null;
async function getRepoSlug() {
  if (repoSlug) return repoSlug;
  const url = await run("git", ["remote", "get-url", "origin"]);
  const m = url.match(/github\.com[:/]([^/]+\/[^/.]+)/);
  if (!m) throw new Error("origin github reposu cozulemedi: " + url);
  repoSlug = m[1];
  return repoSlug;
}

async function publishPages() {
  const out = path.join(__dirname, "pages/data/stats.json");
  if (!writePublicStats(out)) { publishState.last = Date.now(); return { changed: false }; }
  await run("git", ["add", "pages/data/stats.json"]);
  const st = await run("git", ["status", "--porcelain"]);
  if (!st.includes("stats.json")) { publishState.last = Date.now(); return { changed: false }; }
  await run("git", ["commit", "-m", "pages: istatistikleri yayinla " + new Date().toISOString().slice(0, 16).replace("T", " ")]);
  await run("git", ["push"]);
  publishState.last = Date.now();
  publishState.count++;
  return { changed: true };
}

const publishState = { last: 0, count: 0 };

/* ---------- github issue watcher ---------- */

const WATCH = process.env.WATCH_ISSUES !== "off";
const WATCH_MS = Number(process.env.WATCH_INTERVAL || 60000);
const PUBLISH_MS = process.env.PUBLISH_INTERVAL === "off" ? 0 : Number(process.env.PUBLISH_INTERVAL || 60) * 60000;
const ISSUE_LABEL = "opencode";
const watchState = { lastCheck: 0, running: false, processed: 0, lastError: null, labelReady: false };

const QUICK_ISSUE_PROMPTS = {
  summary: "Bu repoyu incele: amaci, yapisi ve onemli dosyalari madde madde ozetle.",
  review: "Son degisiklikleri incele; bug, guvenlik riski ve iyilestirme onerilerini madde madde yaz.",
  commit: "Tum degisiklikleri incele, uygun bir commit mesaji ile commit et ve GitHub'a push et. .env ve sifre iceren dosyalari ASLA commit etme.",
  agentsmd: "Repoyu analiz et ve AGENTS.md dosyasini olustur/guncelle (proje kurallari, komutlar, convention'lar).",
};

function parseCommand(body) {
  const m = /```opencode\s*([\s\S]*?)```/.exec(body || "");
  if (m) { try { return JSON.parse(m[1]); } catch { /* fallthrough */ } }
  const t = (body || "").trim();
  if (t.startsWith("{")) { try { return JSON.parse(t); } catch { /* fallthrough */ } }
  return { action: "run", prompt: t };
}

function resolveDir(cmd) {
  let dir = null;
  if (cmd.dir) dir = path.resolve(cmd.dir);
  else if (cmd.project) dir = path.join(PROJECTS_ROOT, String(cmd.project).replace(/^\/+/, ""));
  if (dir && (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory())) {
    throw new Error(`dizin bulunamadi: ${dir}`);
  }
  return dir;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function processIssue(issue) {
  const slug = await getRepoSlug();
  const cmd = parseCommand(issue.body);
  let resultText;

  if (cmd.action === "model") {
    const r = setDefaultModel(cmd.model, cmd.target);
    resultText = `Varsayilan model guncellendi: ${cmd.target === "small_model" ? "small_model" : "model"} = ${cmd.model}`;
  } else {
    if (!cmd.dir && !cmd.project) throw new Error("proje belirtilmedi — lutfen sayfada proje klasorunu secip tekrar gonder");
    const dir = resolveDir(cmd);
    let prompt = cmd.prompt;
    if (QUICK_ISSUE_PROMPTS[cmd.action]) prompt = QUICK_ISSUE_PROMPTS[cmd.action];
    if (!prompt || !String(prompt).trim()) throw new Error("prompt bos");
    const job = await startJob({
      prompt: String(prompt),
      model: cmd.model || undefined,
      dir: dir || PROJECTS_ROOT,
      title: `issue #${issue.number}`,
      auto: cmd.auto !== false,
    });
    const deadline = Date.now() + 10 * 60 * 1000;
    while (!jobs.get(job.id)?.ended && Date.now() < deadline) await sleep(3000);
    const j = jobs.get(job.id);
    if (!j) throw new Error("is kayboldu");
    const body = [j.output, j.stderr ? "stderr:\n" + j.stderr : "", j.status === "done" ? "" : `durum: ${j.status} (exit ${j.exit})`]
      .filter(Boolean).join("\n").trim() || "(bos cikti)";
    resultText = body.slice(-30000);
  }

  const comment = `### ⚡ opencode is tamamladi (${new Date().toLocaleString("tr-TR")})\n\n\`\`\`\n${resultText}\n\`\`\``;
  await run("gh", ["issue", "close", String(issue.number), "--repo", slug, "--comment", comment]);
  watchState.processed++;
}

async function watchTick() {
  if (watchState.running) return;
  watchState.running = true;
  try {
    const slug = await getRepoSlug();
    if (!watchState.labelReady) {
      try { await run("gh", ["label", "create", ISSUE_LABEL, "--repo", slug, "--color", "6366f1", "--description", "opencode islem komutu"]); }
      catch { /* zaten var */ }
      watchState.labelReady = true;
    }
    const out = await run("gh", ["issue", "list", "--repo", slug, "--label", ISSUE_LABEL, "--state", "open", "--json", "number,title,body", "--limit", "10"]);
    const issues = JSON.parse(out || "[]");
    for (const issue of issues) {
      try { await processIssue(issue); }
      catch (e) {
        try {
          await run("gh", ["issue", "comment", String(issue.number), "--repo", slug, "--body", `⚠️ is basarisiz: ${String(e.message).slice(0, 1000)}`]);
          await run("gh", ["issue", "close", String(issue.number), "--repo", slug]);
        } catch { /* sessiz */ }
      }
    }
    watchState.lastCheck = Date.now();
    watchState.lastError = null;
  } catch (e) {
    watchState.lastError = e.message;
  } finally {
    watchState.running = false;
  }
}

/* ---------- http ---------- */

function opencodeVersion() {
  return new Promise((resolve) => {
    execFile("opencode", ["--version", "--pure"], { timeout: 10000 }, (err, out) => {
      resolve(err ? "bilinmiyor" : out.trim().split("\n").pop().trim());
    });
  });
}

/* ---------- MCP Integration ---------- */

function isMcpRunning() {
  return new Promise((resolve) => {
    const req = http.get(MCP_URL + "/", { timeout: 3000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
  });
}

async function startMcpServer() {
  // Aynı anda birden fazla python süreci başlamasın
  if (mcpStartPromise) return mcpStartPromise;
  mcpStartPromise = startMcpServerInner();
  try { return await mcpStartPromise; } finally { mcpStartPromise = null; }
}

async function startMcpServerInner() {
  if (await isMcpRunning()) {
    mcpReady = true;
    console.log(`[MCP] Already running on ${MCP_URL}`);
    return true;
  }
  if (mcpReady) return true;
  if (mcpProcess) {
    // Process may have died; kill and restart
    mcpProcess.kill();
    mcpProcess = null;
    mcpReady = false;
  }
  try {
    mcpProcess = spawn(PYTHON, [path.join(__dirname, MCP_APP_REL_PATH)], {
      cwd: __dirname,
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    mcpProcess.stdout.on("data", (d) => (stdout += d));
    mcpProcess.stderr.on("data", (d) => (stderr += d));

    // Sunucu yanıt verene kadar bekle (mcpReady burada ayarlanmazsa timeout kaçınılmazdı)
    const deadline = Date.now() + MCP_START_TIMEOUT;
    while (Date.now() < deadline) {
      if (await isMcpRunning()) {
        mcpReady = true;
        console.log(`[MCP] Server started on ${MCP_URL}`);
        return true;
      }
      if (mcpProcess.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`MCP startup timeout${stderr ? " · " + stderr.slice(-300) : ""}`);
  } catch (e) {
    console.error(`[MCP] Failed to start: ${e.message}`);
    if (mcpProcess) { mcpProcess.kill(); mcpProcess = null; }
    mcpReady = false;
    return false;
  }
}

async function stopMcpServer() {
  if (mcpProcess) {
    mcpProcess.kill();
    mcpProcess = null;
  }
  mcpReady = false;
  console.log("[MCP] Server stopped");
}

async function initMcp() {
  // Avoid starting if already running
  if (mcpReady) return;
  console.log("[MCP] Initializing embedded Python MCP server...");
  const ok = await startMcpServer();
  if (ok) {
    // Periodically check if MCP is still alive; if not, try restart
    const interval = setInterval(async () => {
      if (!(await isMcpRunning())) {
        console.warn("[MCP] MCP process died, attempting restart...");
        await startMcpServer();
      }
    }, 30000);
    // Clear interval after 10 mins of uptime to avoid memory leaks
    setTimeout(() => clearInterval(interval), 600000);
  } else {
    console.warn("[MCP] Could not start embedded server; continuing without it");
  }
}

async function callMcpOptimize(prompt, lang = "auto") {
  if (!mcpReady) {
    const ok = await startMcpServer();
    if (!ok) return { error: "MCP could not start", optimized_prompt: prompt, savings_percent: 0 };
  }
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ prompt, lang });
    const req = http.request(`${MCP_URL}/optimize`, {
      method: "POST",
      timeout: 15000,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
    }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return resolve({ error: `mcp http ${res.statusCode}`, raw: body, optimized_prompt: prompt, savings_percent: 0 });
        }
        try {
          resolve(JSON.parse(body));
        } catch {
          resolve({ error: "invalid json from mcp", raw: body, optimized_prompt: prompt, savings_percent: 0 });
        }
      });
    });
    req.on("error", (e) => reject(e));
    req.on("timeout", () => { req.destroy(); reject(new Error("MCP request timeout")) });
    req.write(payload);
    req.end();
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

/* ---------- MCP savings ledger (persists across restarts) ---------- */

const MCP_SAVINGS_FILE = path.join(os.homedir(), ".local/share/opencode-dashboard/mcp-savings.json");

function emptyMcpSavings() {
  return {
    version: 2, totalOriginalTokens: 0, totalOptimizedTokens: 0, totalSavedTokens: 0,
    promptsOptimized: 0, daily: {}, lastUpdated: 0,
    bySource: { dashboard: { prompts: 0, saved: 0 }, desktop: { prompts: 0, saved: 0 }, cli: { prompts: 0, saved: 0 } },
  };
}

function loadMcpSavings() {
  try {
    const raw = JSON.parse(fs.readFileSync(MCP_SAVINGS_FILE, "utf8"));
    return {
      version: 2,
      totalOriginalTokens: Number(raw.totalOriginalTokens) || 0,
      totalOptimizedTokens: Number(raw.totalOptimizedTokens) || 0,
      totalSavedTokens: Number(raw.totalSavedTokens) || 0,
      promptsOptimized: Number(raw.promptsOptimized) || 0,
      daily: raw.daily && typeof raw.daily === "object" ? raw.daily : {},
      lastUpdated: Number(raw.lastUpdated) || 0,
      bySource: {
        dashboard: { prompts: Number(raw.bySource?.dashboard?.prompts) || 0, saved: Number(raw.bySource?.dashboard?.saved) || 0 },
        desktop: { prompts: Number(raw.bySource?.desktop?.prompts) || 0, saved: Number(raw.bySource?.desktop?.saved) || 0 },
        cli: { prompts: Number(raw.bySource?.cli?.prompts) || 0, saved: Number(raw.bySource?.cli?.saved) || 0 },
      },
    };
  } catch {
    return emptyMcpSavings();
  }
}

function saveMcpSavings(data) {
  fs.mkdirSync(path.dirname(MCP_SAVINGS_FILE), { recursive: true });
  const tmp = MCP_SAVINGS_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, MCP_SAVINGS_FILE);
}

function recordMcpSavings(originalTokens, optimizedTokens, source = "dashboard") {
  const d = loadMcpSavings();
  const saved = Math.max(0, originalTokens - optimizedTokens);
  const src = d.bySource[source] || (d.bySource[source] = { prompts: 0, saved: 0 });
  src.prompts += 1;
  src.saved += saved;
  d.totalOriginalTokens += originalTokens;
  d.totalOptimizedTokens += optimizedTokens;
  d.totalSavedTokens += saved;
  d.promptsOptimized += 1;
  const key = dayKey(Date.now());
  const day = d.daily[key] || { saved: 0, prompts: 0 };
  day.saved += saved;
  day.prompts += 1;
  d.daily[key] = day;
  const keys = Object.keys(d.daily).sort();
  if (keys.length > 90) for (const k of keys.slice(0, keys.length - 90)) delete d.daily[k];
  d.lastUpdated = Date.now();
  saveMcpSavings(d);
  return d;
}

function mcpSavingsSummary() {
  const d = loadMcpSavings();
  return {
    ...d,
    avgSavingsPercent: d.totalOriginalTokens
      ? Math.round((d.totalSavedTokens / d.totalOriginalTokens) * 1000) / 10
      : 0,
  };
}

/* ---------- auth HTTP yardımcıları ---------- */

function sendFile(res, file, code = 200) {
  res.writeHead(code, {
    "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
  });
  fs.createReadStream(file).pipe(res);
}

function safeNext(value) {
  if (typeof value !== "string") return "/";
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/api/")) return "/";
  if (/[\x00-\x1f\\]/.test(value)) return "/";
  return value;
}

function setAuthCookies(req, res, session) {
  res.setHeader("Set-Cookie", [
    `opencode_session=${session.token}; ${cookieFlags(req, true)}`,
    `opencode_csrf=${session.csrf}; ${cookieFlags(req, false)}`,
  ]);
}

function clearAuthCookies(res) {
  res.setHeader("Set-Cookie", [
    "opencode_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict",
    "opencode_csrf=; Path=/; Max-Age=0; SameSite=Strict",
  ]);
}

function sessionFromReq(req) {
  const cookies = parseCookies(req);
  return cookies.opencode_session ? getSession(cookies.opencode_session) : null;
}

function authGuard(req, res) {
  const session = sessionFromReq(req);
  if (session) return session;
  if (req.url.startsWith("/api/")) {
    json(res, 401, { error: "giriş gerekli", login: "/login" });
  } else {
    const target = "/login?next=" + encodeURIComponent((req.url || "/").split("?")[0]);
    res.writeHead(302, { Location: target, "Cache-Control": "no-store", ...SECURITY_HEADERS });
    res.end();
  }
  return null;
}

function csrfGuard(req, res, session) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return true;
  const cookies = parseCookies(req);
  const header = req.headers["x-csrf-token"];
  if (!header || header !== session.csrf || cookies.opencode_csrf !== session.csrf) {
    json(res, 403, { error: "CSRF doğrulaması başarısız" });
    return false;
  }
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    /* ---------- giriş ekranı ve oturum uçları (korumasız) ---------- */
    if (p === "/login" || p === "/login.html" || p === "/login.js") {
      if (p !== "/login.js" && sessionFromReq(req)) {
        res.writeHead(302, { Location: "/", "Cache-Control": "no-store", ...SECURITY_HEADERS });
        return res.end();
      }
      const file = path.join(PUBLIC_DIR, p === "/login" ? "login.html" : p.slice(1));
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404, SECURITY_HEADERS);
        return res.end("404");
      }
      return sendFile(res, file);
    }

    if (req.method === "POST" && p === "/api/auth/login") {
      const ip = clientIp(req);
      const before = failureState(ip);
      if (before.locked) {
        return json(res, 429, { error: `Çok fazla başarısız deneme. ${Math.ceil(before.retryAfterMs / 1000)} sn sonra tekrar dene.` });
      }
      const b = await readBody(req);
      if (!checkPassword(String(b.password || ""))) {
        recordFailure(ip);
        await delayFailure();
        const after = failureState(ip);
        return json(res, 401, {
          error: after.locked
            ? `Çok fazla başarısız deneme. ${Math.ceil(after.retryAfterMs / 1000)} sn sonra tekrar dene.`
            : "Şifre hatalı",
        });
      }
      clearFailures(ip);
      const session = createSession({ ip, ua: req.headers["user-agent"] || "" });
      setAuthCookies(req, res, session);
      return json(res, 200, { ok: true, next: safeNext(b.next) });
    }

    if (req.method === "GET" && p === "/api/auth/session") {
      const session = sessionFromReq(req);
      return json(res, 200, { authenticated: !!session, csrf: session?.csrf || null });
    }

    if (req.method === "POST" && p === "/api/auth/logout") {
      const cookies = parseCookies(req);
      const session = cookies.opencode_session ? getSession(cookies.opencode_session) : null;
      if (session && req.headers["x-csrf-token"] !== session.csrf) {
        return json(res, 403, { error: "CSRF doğrulaması başarısız" });
      }
      if (session) destroySession(session.token);
      clearAuthCookies(res);
      return json(res, 200, { ok: true });
    }

    /* ---------- yerel plugin sadece kendi token'ı ile kayıt yapabilir ---------- */
    const isLocalPlugin = req.method === "POST" && p === "/api/mcp/record"
      && checkLocalToken(String(req.headers["x-dashboard-token"] || ""));
    if (!isLocalPlugin) {
      const session = authGuard(req, res);
      if (!session) return;
      if (!csrfGuard(req, res, session)) return;
    }

    if (p.startsWith("/api/")) {
      if (req.method === "GET" && p === "/api/health") {
        const version = await opencodeVersion();
        let dbSize = 0;
        try { dbSize = fs.statSync(DB_SRC).size; } catch { /* yok */ }
        const running = [...jobs.values()].filter((j) => !j.ended).length;
        const attach = await probeAttach();
        return json(res, 200, { ok: true, version, dbExists: fs.existsSync(DB_SRC), dbSize, runningJobs: running, attach: !!attach, uptime: process.uptime() });
      }
      if (req.method === "GET" && p === "/api/stats") return json(res, 200, { ...stats(), mcpSavings: mcpSavingsSummary() });
      if (req.method === "GET" && p === "/api/mcp/savings") return json(res, 200, mcpSavingsSummary());
      if (req.method === "POST" && p === "/api/mcp/record") {
        const b = await readBody(req);
        const orig = Number(b.originalTokens) || 0;
        const opt = Number(b.optimizedTokens) || 0;
        if (orig <= 0) return json(res, 400, { error: "originalTokens gerekli" });
        const source = ["desktop", "cli", "dashboard"].includes(b.source) ? b.source : "desktop";
        recordMcpSavings(orig, opt, source);
        return json(res, 200, mcpSavingsSummary());
      }
      if (req.method === "GET" && p === "/api/export") {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="opencode-stats-${dayKey(Date.now())}.json"`,
        });
        return res.end(JSON.stringify({ ...stats(), mcpSavings: mcpSavingsSummary() }, null, 2));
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
        let prompt = b.prompt;
        // mcp: opencode MCP sunucularını yükler, optimize: prompt'u MCP ile sıkıştırır
        const useOptimize = b.optimize !== false && !b.attach;
        let optimizedPrompt = prompt;
        let savings = 0;
        let origTokens = 0, optTokens = 0;
        const optLang = b.lang || "auto";

        // Prompt sıkıştırma (varsayılan açık); MCP yoksa normal prompt kullanılır
        if (useOptimize) {
          try {
            const mcpresult = await callMcpOptimize(prompt, optLang);
            if (mcpresult && mcpresult.optimized_prompt) {
              optimizedPrompt = mcpresult.optimized_prompt;
              savings = Number(mcpresult.savings_percent) || 0;
              origTokens = Number(mcpresult.original_tokens) || 0;
              optTokens = Number(mcpresult.optimized_tokens) || 0;
              if (origTokens > 0 && optimizedPrompt !== b.prompt) recordMcpSavings(origTokens, optTokens);
              prompt = optimizedPrompt;
            }
          } catch (e) {
            console.warn("[MCP] optimize atlandı:", e.message);
          }
        }
        
        const job = await startJob({
          prompt: optimizedPrompt,
          model: b.model || undefined,
          dir: b.dir || PROJECTS_ROOT,
          title: String(b.title || (optimizedPrompt || "").trim().slice(0, 48) || "dashboard"),
          auto: b.auto !== false,
          mcp: !!b.mcp,
        });
        
        // Job bilgisine MCP optimizasyon bilgilerini ekle
        job.mcpSavings = savings;
        job.mcpOriginalPrompt = b.prompt;
        job.mcpOptimizedPrompt = optimizedPrompt;
        job.mcpOriginalTokens = origTokens;
        job.mcpOptimizedTokens = optTokens;
        job.mcpSavedTokens = Math.max(0, origTokens - optTokens);
        job.mcpUsed = !!useOptimize && optimizedPrompt !== b.prompt;

        return json(res, 200, {
          jobId: job.id,
          mcpSavings: savings,
          mcpSavedTokens: job.mcpSavedTokens,
          mcpOriginalPrompt: b.prompt,
          mcpOptimizedPrompt: optimizedPrompt,
          mcpTotals: mcpSavingsSummary(),
        });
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
      if (req.method === "POST" && p === "/api/publish") return json(res, 200, await publishPages());
      if (req.method === "GET" && p === "/api/watch") return json(res, 200, { enabled: WATCH, ...watchState, publish: { everyMs: PUBLISH_MS, ...publishState } });
      if (req.method === "POST" && p === "/api/watch/run") { watchTick().catch(() => {}); return json(res, 200, { started: true }); }
      return json(res, 404, { error: "endpoint yok" });
    }

    if (req.method !== "GET") return json(res, 405, { error: "method yok" });
    const rel = p === "/" ? "index.html" : p.slice(1);
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    const inside = path.relative(PUBLIC_DIR, file);
    if (inside.startsWith("..") || path.isAbsolute(inside)
      || rel.split("/").some((x) => x.startsWith("."))
      || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, SECURITY_HEADERS); return res.end("404");
    }
    sendFile(res, file);
  } catch (e) {
    json(res, 400, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`opencode-dashboard http://${HOST}:${PORT} [giriş korumalı]`);
  if (authInfo.created && authInfo.passwordFile) {
    console.log(`[auth] ilk giriş şifresi: ${authInfo.passwordFile} (600 izinli; cat ile oku)`);
  }
  // Initialize MCP server in background
  initMcp();
  if (WATCH) {
    watchTick();
    setInterval(() => watchTick(), WATCH_MS);
    console.log(`issue watcher acik (etiket: "${ISSUE_LABEL}", ${WATCH_MS / 1000}s arayla)`);
  }
  if (PUBLISH_MS) {
    const tick = () => publishPages()
      .then((r) => console.log(r.changed ? "Pages otomatik guncellendi (push edildi)" : "Pages otomatik kontrol: degisiklik yok"))
      .catch((e) => console.error("Pages otomatik guncelleme hatasi:", e.message));
    setTimeout(tick, 60 * 1000);
    setInterval(tick, PUBLISH_MS);
    console.log(`Pages otomatik yayin acik (her ${PUBLISH_MS / 60000} dk)`);
  }
});
