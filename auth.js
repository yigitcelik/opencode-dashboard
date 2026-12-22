/**
 * Dashboard kimlik doğrulama katmanı.
 *
 * - Şifre ilk açılışta rastgele üretilir ve sadece şifreli olmayan (600 izinli)
 *   yerel dosyaya yazılır; repoya/oplog'a girmez.
 * - Saklanan değer scrypt hash + salt'tır; şifre karşılaştırması sabit zamanlıdır.
 * - Oturumlar HttpOnly + SameSite=Strict çerezle, CSRF token'ı çift gönderimle korunur.
 * - Başarısız girişler IP başına kilitlenir (5 deneme / 15 dk).
 * - Yerel plugin (prompt-optimizer) için ayrı bir bearer token vardır.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DATA_DIR = process.env.OPENCODE_DASHBOARD_DATA_DIR
  || path.join(os.homedir(), ".local/share/opencode-dashboard");
const AUTH_FILE = process.env.OPENCODE_DASHBOARD_AUTH_FILE
  || path.join(DATA_DIR, "auth.json");
const PASSWORD_FILE = path.join(path.dirname(AUTH_FILE), "password.txt");

const SESSION_MS = 8 * 60 * 60 * 1000;
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;
const FAIL_DELAY_MS = 250;

let store = null;
const sessions = new Map();
const failures = new Map();

function hashPassword(password, saltHex) {
  return crypto.scryptSync(String(password), Buffer.from(saltHex, "hex"), 32);
}

function writePrivate(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, content, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* en iyi çaba */ }
}

function writePasswordFile(password) {
  writePrivate(PASSWORD_FILE, password + "\n");
  return PASSWORD_FILE;
}

function loadStore() {
  try {
    const raw = JSON.parse(fs.readFileSync(AUTH_FILE, "utf8"));
    if (!raw.passwordSalt || !raw.passwordHash || !raw.localToken) return null;
    return raw;
  } catch {
    return null;
  }
}

/** Sunucu açılışında bir kez çağrılır. */
export function initAuth() {
  const envPassword = process.env.DASHBOARD_PASSWORD;
  let created = false;
  let passwordFile = null;
  let data = loadStore();

  if (!data) {
    const password = envPassword || crypto.randomBytes(18).toString("base64url");
    const salt = crypto.randomBytes(16).toString("hex");
    data = {
      version: 1,
      passwordSalt: salt,
      passwordHash: hashPassword(password, salt).toString("hex"),
      localToken: crypto.randomBytes(32).toString("hex"),
      createdAt: Date.now(),
    };
    writePrivate(AUTH_FILE, JSON.stringify(data, null, 2) + "\n");
    created = true;
    if (!envPassword) passwordFile = writePasswordFile(password);
  } else if (envPassword) {
    // Ortam değişkeniyle şifre değiştirme (launchd vb. için).
    data.passwordHash = hashPassword(envPassword, data.passwordSalt).toString("hex");
    writePrivate(AUTH_FILE, JSON.stringify(data, null, 2) + "\n");
  }

  store = data;
  return { created, passwordFile, authFile: AUTH_FILE, dataDir: DATA_DIR };
}

export function checkPassword(password) {
  if (!store) return false;
  const expected = Buffer.from(store.passwordHash, "hex");
  const actual = hashPassword(password, store.passwordSalt);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function checkLocalToken(token) {
  if (!store || typeof token !== "string") return false;
  const expected = Buffer.from(store.localToken, "hex");
  const actual = Buffer.from(token, "hex");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function localToken() {
  try { return store?.localToken || JSON.parse(fs.readFileSync(AUTH_FILE, "utf8")).localToken || ""; }
  catch { return ""; }
}

function cleanSessions() {
  const now = Date.now();
  for (const [token, s] of sessions) if (s.expiresAt <= now) sessions.delete(token);
}

export function createSession(meta = {}) {
  cleanSessions();
  const token = crypto.randomBytes(32).toString("hex");
  const session = {
    token,
    csrf: crypto.randomBytes(32).toString("hex"),
    createdAt: Date.now(),
    expiresAt: Date.now() + SESSION_MS,
    ip: meta.ip || null,
    ua: meta.ua || null,
  };
  sessions.set(token, session);
  return session;
}

export function getSession(token) {
  if (!token || typeof token !== "string") return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (s.expiresAt <= Date.now()) { sessions.delete(token); return null; }
  return s;
}

export function destroySession(token) {
  if (token) sessions.delete(token);
}

export function clientIp(req) {
  return String(req.socket?.remoteAddress || "unknown").replace(/^::ffff:/, "");
}

export function failureState(ip) {
  const f = failures.get(ip);
  if (!f) return { locked: false, attempts: 0, retryAfterMs: 0 };
  if (f.until) {
    if (Date.now() < f.until) return { locked: true, attempts: MAX_FAILURES, retryAfterMs: f.until - Date.now() };
    failures.delete(ip);
    return { locked: false, attempts: 0, retryAfterMs: 0 };
  }
  return { locked: false, attempts: f.count, retryAfterMs: 0 };
}

export function recordFailure(ip) {
  const f = failures.get(ip) || { count: 0, until: 0 };
  f.count += 1;
  if (f.count >= MAX_FAILURES) {
    f.until = Date.now() + LOCK_MS;
    f.count = 0;
  }
  failures.set(ip, f);
}

export function clearFailures(ip) { failures.delete(ip); }

export function delayFailure() {
  return new Promise((resolve) => setTimeout(resolve, FAIL_DELAY_MS));
}

export function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); }
    catch { out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}

export function cookieFlags(req, httpOnly = true) {
  const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const secure = process.env.DASHBOARD_COOKIE_SECURE === "1" || forwarded === "https";
  return [
    "Path=/",
    `Max-Age=${Math.floor(SESSION_MS / 1000)}`,
    httpOnly ? "HttpOnly" : null,
    "SameSite=Strict",
    secure ? "Secure" : null,
  ].filter(Boolean).join("; ");
}

export function securityHeaders() {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "geolocation=(), camera=(), microphone=(), payment=()",
    "Content-Security-Policy": [
      "default-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "font-src 'self'",
    ].join("; "),
  };
}

export const paths = { AUTH_FILE, PASSWORD_FILE, DATA_DIR };
export const limits = { MAX_FAILURES, LOCK_MS, SESSION_MS };
