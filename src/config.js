/**
 * @fileoverview Configuration loader, `.env` parser, data directory setup, and
 * public config sanitization for SongBird.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");
export const DATA_DIR = path.join(ROOT_DIR, "data");
export const LIBRARY_DIR = path.join(DATA_DIR, "library");
export const ARTWORK_DIR = path.join(DATA_DIR, "artwork");
export const LYRICS_DIR = path.join(DATA_DIR, "lyrics");
export const CONFIG_PATH = path.join(DATA_DIR, "config.json");
export const ENV_PATH = path.join(ROOT_DIR, ".env");

/** Parses a `.env` file into key/value pairs. */
function parseDotEnv(content) {
  const out = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/** Ensures all required local data directories exist. */
export async function ensureDataDirs() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.mkdir(LIBRARY_DIR, { recursive: true });
  await fsp.mkdir(ARTWORK_DIR, { recursive: true });
  await fsp.mkdir(LYRICS_DIR, { recursive: true });
}

/** Loads configuration from `config.json`, environment variables, and `.env`. */
export function loadConfig() {
  let envVars = {};
  if (fs.existsSync(ENV_PATH)) {
    envVars = parseDotEnv(fs.readFileSync(ENV_PATH, "utf8"));
  }

  let saved = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      saved = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    } catch {
      saved = {};
    }
  }

  const get = (savedKey, envKey, fallback = "") =>
    saved[savedKey] ?? process.env[envKey] ?? envVars[envKey] ?? fallback;

  return {
    port: Number(get("port", "PORT", 47821)) || 47821,
    r2AccountId: String(get("r2AccountId", "R2_ACCOUNT_ID", "")).trim(),
    r2AccessKeyId: String(get("r2AccessKeyId", "R2_ACCESS_KEY_ID", "")).trim(),
    r2SecretAccessKey: String(get("r2SecretAccessKey", "R2_SECRET_ACCESS_KEY", "")).trim(),
    r2Bucket: String(get("r2Bucket", "R2_BUCKET", "")).trim(),
    r2PublicUrl: String(get("r2PublicUrl", "R2_PUBLIC_URL", "")).trim().replace(/\/+$/, ""),
    cfAnalyticsToken: String(get("cfAnalyticsToken", "CF_ANALYTICS_TOKEN", "")).trim(),
    bufferSize: Math.max(1, Math.min(25, Number(get("bufferSize", "BUFFER_SIZE", 7)) || 7)),
    graceSeconds: Math.max(5, Math.min(300, Number(get("graceSeconds", "GRACE_SECONDS", 45)) || 45)),
  };
}

/** Saves partial configuration updates to `data/config.json`. */
export async function saveConfig(partial) {
  await ensureDataDirs();
  const current = loadConfig();
  const next = {
    ...current,
    ...partial,
  };
  next.r2PublicUrl = String(next.r2PublicUrl || "").trim().replace(/\/+$/, "");
  next.bufferSize = Math.max(1, Math.min(25, Number(next.bufferSize) || 7));
  next.graceSeconds = Math.max(5, Math.min(300, Number(next.graceSeconds) || 45));
  await fsp.writeFile(CONFIG_PATH, JSON.stringify(next, null, 2), "utf8");
  return next;
}

/** Returns true when all required Cloudflare R2 settings are present. */
export function isR2Configured(cfg) {
  return Boolean(
    cfg.r2AccountId &&
      cfg.r2AccessKeyId &&
      cfg.r2SecretAccessKey &&
      cfg.r2Bucket &&
      cfg.r2PublicUrl
  );
}

/** Redacts the R2 secret key before sending config to the browser UI. */
export function sanitizePublicConfig(cfg) {
  return {
    port: cfg.port,
    r2AccountId: cfg.r2AccountId,
    r2AccessKeyId: cfg.r2AccessKeyId,
    r2SecretAccessKey: cfg.r2SecretAccessKey ? "••••••••" : "",
    hasSecretKey: Boolean(cfg.r2SecretAccessKey),
    r2Bucket: cfg.r2Bucket,
    r2PublicUrl: cfg.r2PublicUrl,
    cfAnalyticsToken: cfg.cfAnalyticsToken ? "••••••••" : "",
    hasAnalyticsToken: Boolean(cfg.cfAnalyticsToken),
    bufferSize: cfg.bufferSize,
    graceSeconds: cfg.graceSeconds,
    configured: isR2Configured(cfg),
  };
}
