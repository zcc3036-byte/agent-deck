import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const PROJECTS_DIR = path.join(DATA_DIR, 'projects');
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const RUNTIME_DIR = path.join(DATA_DIR, 'runtime');
/** WorkBuddy 内置 CLI 的独立登录态文件（与桌面端的加密登录文件分开保存，互不覆盖） */
export const WB_CLI_AUTH_FILE = path.join(RUNTIME_DIR, 'workbuddy-cli-auth.info');
/** DSH headless 复用桌面账号登录态的 --patch 叠加文件 */
export const DSH_AUTH_OVERLAY = path.join(RUNTIME_DIR, 'dsh-headless-auth.yml');

export const uid = (prefix = 'e', bytes = 5) => `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** 原子写 JSON：先写临时文件再改名，避免半截文件 */
export function writeJsonAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function clampInt(v, min, max, fallback) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function tail(arr, n) {
  return arr.length > n ? arr.slice(arr.length - n) : arr;
}
