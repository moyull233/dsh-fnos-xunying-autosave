/**
 * Non-secret settings for the fnOS Video x Mediary Scout auto-save plugin.
 *
 * Secrets (the NAS password and the Mediary Scout Agent API token) never live here;
 * they are stored as DeepSeek Harness credential records. This file only holds
 * URLs, the administrator user name, the remote-mount/media-library mapping and
 * workflow timing.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const DEFAULT_SETTINGS = Object.freeze({
  nasBaseUrl: 'http://localhost:5666',
  nasUsername: '',
  mediaBaseUrl: '',
  xunyingBaseUrl: 'http://localhost:3000',
  remoteMountPath: '',
  mediaLibraryName: '',
  xunyingRootFolder: 'Mediary Scout',
  defaultSeasonMode: 'first',
  xunyingStorageId: '',
  waitMs: 120000,
  scanWaitMs: 600000,
  requestTimeoutMs: 20000,
  scanPollIntervalMs: 1500,
});

const SEASON_MODES = new Set(['first', 'all', 'ask']);

export function dshHome() {
  return resolve(process.env.DSH_HOME || join(homedir(), '.dsh'));
}

export function settingsFilePath() {
  return join(dshHome(), 'fnos-xunying-autosave', 'settings.json');
}

function text(value) {
  return String(value ?? '').trim();
}

/** http(s) origin without a trailing slash. Bare host:port gets http://. */
export function normalizeBaseUrl(value, label) {
  const raw = text(value);
  if (!raw) return '';
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    throw new Error(`${label}格式无效`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${label}只支持 http/https`);
  }
  if (url.search || url.hash) throw new Error(`${label}不能带查询参数或 #`);
  return url.origin;
}

/** Media web root: normally <NAS>/v; an empty value derives it from the NAS URL. */
export function normalizeMediaBaseUrl(value, label = '飞牛影视地址') {
  const raw = text(value);
  if (!raw) return '';
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    throw new Error(`${label}格式无效`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${label}只支持 http/https`);
  }
  if (url.search || url.hash) throw new Error(`${label}不能带查询参数或 #`);
  const pathname = url.pathname.replace(/\/+$/, '');
  url.pathname = pathname === '' ? '/v' : pathname.endsWith('/v') ? pathname : `${pathname}/v`;
  return url.toString().replace(/\/+$/, '');
}

export function resolveMediaBase(settings) {
  if (text(settings.mediaBaseUrl)) return normalizeMediaBaseUrl(settings.mediaBaseUrl);
  const nas = normalizeBaseUrl(settings.nasBaseUrl, '飞牛 NAS 地址');
  if (!nas) return '';
  return `${nas}/v`;
}

/** fnOS paths used here are concrete /vol... roots; reject parents and relatives. */
export function normalizeRemoteMountPath(value) {
  const raw = text(value);
  if (!raw) return '';
  if (!raw.startsWith('/')) throw new Error('远程挂载路径必须以 / 开头');
  const parts = raw.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((part) => part === '.' || part === '..')) {
    throw new Error('远程挂载路径无效');
  }
  if (!parts[0].startsWith('vol')) throw new Error('远程挂载路径应以 /vol 开头');
  return `/${parts.join('/')}`;
}

export function normalizeFolderName(value, label) {
  const raw = text(value);
  if (!raw) return '';
  const cleaned = raw.replace(/^\/+|\/+$/g, '');
  if (!cleaned || cleaned.includes('/') || cleaned === '.' || cleaned === '..') {
    throw new Error(`${label}必须是单个目录名`);
  }
  return cleaned;
}

function positiveInteger(value, label, min, max) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${label}必须是 ${min}–${max} 之间的整数`);
  }
  return n;
}

/** Strict normalization for a save request. Optional fields may be blank. */
export function normalizeSettings(input) {
  if (typeof input !== 'object' || input === null) throw new Error('设置内容无效');
  const seasonMode = text(input.defaultSeasonMode) || DEFAULT_SETTINGS.defaultSeasonMode;
  if (!SEASON_MODES.has(seasonMode)) throw new Error('默认季数规则无效');
  const waitMs = positiveInteger(input.waitMs, '单次等待上限', 10000, 600000);
  const scanWaitMs = positiveInteger(input.scanWaitMs, '扫盘等待上限', 30000, 3600000);
  const requestTimeoutMs = positiveInteger(input.requestTimeoutMs, '接口超时', 5000, 120000);
  const scanPollIntervalMs = positiveInteger(input.scanPollIntervalMs, '扫盘轮询间隔', 500, 30000);
  return {
    nasBaseUrl: normalizeBaseUrl(input.nasBaseUrl ?? DEFAULT_SETTINGS.nasBaseUrl, '飞牛 NAS 地址'),
    nasUsername: text(input.nasUsername),
    mediaBaseUrl: normalizeMediaBaseUrl(input.mediaBaseUrl),
    xunyingBaseUrl: normalizeBaseUrl(input.xunyingBaseUrl ?? DEFAULT_SETTINGS.xunyingBaseUrl, '巡影地址'),
    remoteMountPath: normalizeRemoteMountPath(input.remoteMountPath),
    mediaLibraryName: text(input.mediaLibraryName),
    xunyingRootFolder: normalizeFolderName(input.xunyingRootFolder ?? DEFAULT_SETTINGS.xunyingRootFolder, '巡影媒体根目录')
      || DEFAULT_SETTINGS.xunyingRootFolder,
    defaultSeasonMode: seasonMode,
    xunyingStorageId: text(input.xunyingStorageId),
    waitMs: waitMs ?? DEFAULT_SETTINGS.waitMs,
    scanWaitMs: scanWaitMs ?? DEFAULT_SETTINGS.scanWaitMs,
    requestTimeoutMs: requestTimeoutMs ?? DEFAULT_SETTINGS.requestTimeoutMs,
    scanPollIntervalMs: scanPollIntervalMs ?? DEFAULT_SETTINGS.scanPollIntervalMs,
  };
}

/** Lenient normalization for a stored file: bad fields fall back individually. */
export function sanitizeSettings(input) {
  const result = { ...DEFAULT_SETTINGS };
  if (typeof input !== 'object' || input === null) return result;
  for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
    if (input[key] === undefined) continue;
    try {
      const normalized = normalizeSettings({ ...DEFAULT_SETTINGS, ...result, [key]: input[key] });
      result[key] = normalized[key];
    } catch {
      result[key] = fallback;
    }
  }
  return result;
}

/** Current settings; a missing or unreadable file means defaults. */
export function readSettings() {
  try {
    const raw = readFileSync(settingsFilePath(), 'utf8');
    return sanitizeSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Atomic write, private to the harness user. */
export function writeSettings(settings) {
  const file = settingsFilePath();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, ...settings }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export function settingsSummary(settings) {
  const nas = settings.nasBaseUrl || DEFAULT_SETTINGS.nasBaseUrl;
  const library = settings.mediaLibraryName || '自动匹配';
  const xy = settings.xunyingBaseUrl || DEFAULT_SETTINGS.xunyingBaseUrl;
  return `NAS ${nas} · 媒体库 ${library} · 巡影 ${xy}`;
}
