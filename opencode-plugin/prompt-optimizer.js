/**
 * prompt-optimizer
 *
 * OpenCode Desktop (V2) ve CLI (V1) üzerinden girilen prompt'ları yerel
 * Prompt Optimization MCP (/optimize, 127.0.0.1:5050) ile sıkıştırır ve
 * tahmini token tasarrufunu dashboard defterine (/api/mcp/record) kaydeder.
 *
 * Hiçbir hata kullanıcının prompt'unu engellemez: servisler kapalıysa
 * prompt olduğu gibi geçer.
 *
 * Kapatmak için: PROMPT_OPTIMIZER_DISABLED=1
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const AUTH_FILE = process.env.OPENCODE_DASHBOARD_AUTH_FILE
  || path.join(os.homedir(), ".local/share/opencode-dashboard/auth.json");
const MCP_URL = process.env.PROMPT_OPTIMIZER_MCP_URL || "http://127.0.0.1:5050";
const DASHBOARD_URL = process.env.OPENCODE_DASHBOARD_URL || "http://127.0.0.1:8787";
const MIN_LENGTH = Number(process.env.PROMPT_OPTIMIZER_MIN_LENGTH || 8);
const DISABLED = process.env.PROMPT_OPTIMIZER_DISABLED === "1";

function dashboardToken() {
  // Dashboard artık giriş korumalı; yerel plugin bu token ile kayıt yapar.
  try { return JSON.parse(fs.readFileSync(AUTH_FILE, "utf8")).localToken || ""; }
  catch { return ""; }
}

function recordSavings(data, source) {
  // Admission'ı geciktirmemek için fire-and-forget.
  const token = dashboardToken();
  fetch(`${DASHBOARD_URL}/api/mcp/record`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { "x-dashboard-token": token } : {}),
    },
    body: JSON.stringify({
      originalTokens: data.original_tokens,
      optimizedTokens: data.optimized_tokens,
      source,
    }),
    signal: AbortSignal.timeout(2000),
  }).catch(() => {});
}

async function optimize(text, source) {
  if (DISABLED) return null;
  const value = typeof text === "string" ? text.trim() : "";
  if (value.length < MIN_LENGTH || value.startsWith("/")) return null;

  try {
    const res = await fetch(`${MCP_URL}/optimize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: value, lang: "auto" }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;

    const data = await res.json();
    if (!data?.optimized_prompt || data.optimized_prompt === value) return null;

    recordSavings(data, source);
    return data.optimized_prompt;
  } catch {
    return null;
  }
}

/* ---------- V2 (OpenCode Desktop 2.x) ---------- */

async function handleV2Prompt(event, source = "desktop") {
  const prompt = event?.prompt;
  if (!prompt || typeof prompt.text !== "string") return;
  // Dosya/mention offset'leri bozulmasın.
  if (prompt.files?.length) return;

  const optimized = await optimize(prompt.text, source);
  if (optimized) prompt.text = optimized;
}

/* ---------- V1 (OpenCode CLI 1.x) ---------- */

async function handleV1ChatMessage(input, output, source = "cli") {
  const parts = Array.isArray(output?.parts) ? output.parts : [];
  const idx = parts.findIndex(
    (p) => p && p.type === "text" && typeof p.text === "string" && !p.synthetic
  );
  if (idx < 0) return;

  const optimized = await optimize(parts[idx].text, source);
  if (optimized) parts[idx].text = optimized;
}

// V2: varsayılan export, id + setup. V1 1.18.29+: aynı objenin server() metodu.
export default {
  id: "prompt-optimizer",

  async setup(ctx) {
    await ctx.session.hook("prompt", async (event) => handleV2Prompt(event, "desktop"));
  },

  async server() {
    return {
      "chat.message": async (input, output) => handleV1ChatMessage(input, output, "cli"),
    };
  },
};

// V1'in eski fonksiyon export formatı (1.18.29 öncesi).
export const PromptOptimizer = async () => ({
  "chat.message": async (input, output) => handleV1ChatMessage(input, output, "cli"),
});
