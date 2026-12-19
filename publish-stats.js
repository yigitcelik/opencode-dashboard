#!/usr/bin/env node
/* pages/data/stats.json uretir, commit eder, push eder (Pages guncellemesi). */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writePublicStats } from "./stats.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { cwd: __dirname, env: process.env });
    let out = "", err = "";
    c.stdout.on("data", (x) => (out += x));
    c.stderr.on("data", (x) => (err += x));
    c.on("error", reject);
    c.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `exit ${code}`))));
  });
}

const out = path.join(__dirname, "pages/data/stats.json");
const changed = writePublicStats(out);
console.log(changed ? "yazildi: " + out : "veri degismedi (updatedAt hariç)");

if (process.argv.includes("--push")) {
  if (!changed) { console.log("degisiklik yok"); process.exit(0); }
  await run("git", ["add", "pages/data/stats.json"]);
  const st = await run("git", ["status", "--porcelain"]);
  if (!st.includes("stats.json")) { console.log("degisiklik yok"); process.exit(0); }
  await run("git", ["commit", "-m", "pages: istatistikleri yayinla " + new Date().toISOString().slice(0, 16).replace("T", " ")]);
  await run("git", ["push"]);
  console.log("push edildi");
}
