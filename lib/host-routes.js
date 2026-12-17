/** Same-origin settings and connection-test routes for the plugin settings page. */
import {
  MAX_BODY_BYTES,
  errorText,
  readBody,
  requestPathname,
  sameOriginRequest,
  writeJSON,
  writeMethodNotAllowed,
} from './http.js';
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  readSettings,
  settingsSummary,
  writeSettings,
} from './settings.js';
import { readSecrets, saveSecrets, secretStatus } from './secrets.js';
import { testConnections } from './workflow.js';

export const ROUTE_PREFIX = '/fnos-xunying-autosave';
const SETTINGS_PATH = `${ROUTE_PREFIX}/settings`;
const TEST_PATH = `${ROUTE_PREFIX}/test`;

async function parseJsonBody(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('请求内容不是有效 JSON');
  }
}

async function handleSettings(req, res, credentials) {
  if (req.method === 'GET') {
    const settings = readSettings();
    writeJSON(res, 200, {
      ok: true,
      settings,
      defaults: DEFAULT_SETTINGS,
      secrets: await secretStatus(credentials),
      summary: settingsSummary(settings),
    });
    return;
  }
  if (req.method !== 'POST') {
    writeMethodNotAllowed(res, 'GET, POST');
    return;
  }
  if (!sameOriginRequest(req)) {
    writeJSON(res, 403, { ok: false, error: '拒绝跨站请求' });
    return;
  }
  try {
    const body = await parseJsonBody(req);
    const input = body && typeof body === 'object' && body.settings && typeof body.settings === 'object'
      ? body.settings
      : body;
    const settings = normalizeSettings(input);
    const changedSecrets = [];
    if (body && typeof body === 'object') {
      const changed = await saveSecrets(credentials, {
        nasPassword: typeof body.nasPassword === 'string' ? body.nasPassword : '',
        xunyingToken: typeof body.xunyingToken === 'string' ? body.xunyingToken : '',
      });
      changedSecrets.push(...changed);
    }
    writeSettings(settings);
    writeJSON(res, 200, {
      ok: true,
      settings,
      secrets: await secretStatus(credentials),
      summary: settingsSummary(settings),
      changedSecrets,
    });
  } catch (error) {
    writeJSON(res, 400, { ok: false, error: errorText(error, '设置保存失败') });
  }
}

async function handleTest(req, res, credentials) {
  if (req.method !== 'POST') {
    writeMethodNotAllowed(res, 'POST');
    return;
  }
  if (!sameOriginRequest(req)) {
    writeJSON(res, 403, { ok: false, error: '拒绝跨站请求' });
    return;
  }
  try {
    const body = await parseJsonBody(req);
    const settingsInput = body && typeof body === 'object' && body.settings && typeof body.settings === 'object'
      ? body.settings
      : readSettings();
    const settings = normalizeSettings(settingsInput);
    const saved = await readSecrets(credentials);
    const secrets = {
      nasPassword: typeof body?.nasPassword === 'string' && body.nasPassword.trim()
        ? body.nasPassword.trim()
        : saved.nasPassword,
      xunyingToken: typeof body?.xunyingToken === 'string' && body.xunyingToken.trim()
        ? body.xunyingToken.trim()
        : saved.xunyingToken,
    };
    const result = await testConnections({ settings, secrets, signal: undefined });
    writeJSON(res, 200, result);
  } catch (error) {
    writeJSON(res, 400, { ok: false, error: errorText(error, '测试连接失败'), checks: [] });
  }
}

/**
 * Register the plugin's prefix route. Returns the web-server disposer.
 */
export function registerSettingsRoutes(webServer, credentials) {
  const handler = async (req, res) => {
    const pathname = requestPathname(req);
    if (pathname === null) {
      writeJSON(res, 400, { ok: false, error: '请求地址无效' });
      return;
    }
    const normalized = pathname.replace(/\/+$/, '') || '/';
    try {
      if (normalized === SETTINGS_PATH) {
        await handleSettings(req, res, credentials);
        return;
      }
      if (normalized === TEST_PATH) {
        await handleTest(req, res, credentials);
        return;
      }
      if (normalized.startsWith(`${ROUTE_PREFIX}/`)) {
        writeJSON(res, 404, { ok: false, error: '接口不存在' });
        return;
      }
      // A prefix handler owns only its own prefix; anything else is passed on
      // by the server's route selection and should not arrive here.
      writeJSON(res, 404, { ok: false, error: '接口不存在' });
    } catch (error) {
      if (res.headersSent) return;
      writeJSON(res, 500, { ok: false, error: errorText(error, '插件设置接口失败') });
    }
  };
  return webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler });
}
