/**
 * Mediary Scout (巡影) client.
 *
 * - The supported Agent API (Bearer token) is used for config, library,
 *   activity, and acquire.
 * - The server-rendered search page is used for a read-only search so the user
 *   can be asked to choose between candidates before anything is submitted.
 */
export class XunyingApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'XunyingApiError';
    this.status = status;
    this.code = code;
  }
}

function normalizeBaseUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('巡影地址为空');
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    throw new Error('巡影地址格式无效');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('巡影地址只支持 http/https');
  }
  return url.toString().replace(/\/+$/, '');
}

function unescapeRsc(value) {
  return String(value)
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function parseSearchCandidates(html) {
  const candidates = new Map();
  const linkPattern = /\\"href\\":\\"\/show\/(\d+)\?from=search\\u0026t=(tv|movie)\\",\\"children\\":\\"((?:[^"\\]|\\.)*?)\\"/g;
  for (const match of html.matchAll(linkPattern)) {
    const tmdbId = Number(match[1]);
    const type = match[2] === 'movie' ? 'movie' : 'tv';
    const title = unescapeRsc(match[3]);
    if (!Number.isInteger(tmdbId) || !title || title === '查看详情') continue;
    const key = `${type}:${tmdbId}`;
    if (candidates.has(key)) continue;
    const from = match.index ?? 0;
    const next = html.slice(from + match[0].length).search(/\\"href\\":\\"\/show\/\d+\?from=search/);
    const context = html.slice(from, next < 0 ? from + 5000 : from + match[0].length + next);
    const yearMatch = /\\"children\\":\[(\d{4}),\\" · \\",\\"(剧集|电影|综艺|动漫|纪录片)\\"/.exec(context);
    const tmdbNeedle = `\\"tmdbId\\":${tmdbId}`;
    const numbers = new Set();
    let seasonCount = null;
    if (type === 'tv') {
      for (const [block] of html.matchAll(/\{[^{}]*\}/g)) {
        if (!block.includes(tmdbNeedle) || Number(/\\"tmdbId\\":(\d+)/.exec(block)?.[1]) !== tmdbId || /\\"type\\":\\"movie\\"/.test(block)) continue;
        const options = /seasonNumbers\\":\[([^\]]*)\]/.exec(block)?.[1];
        for (const number of (options || '').split(',').map(Number)) {
          if (Number.isSafeInteger(number) && number > 0) numbers.add(number);
        }
        const total = Number(/totalSeasonCount\\":(\d+)/.exec(block)?.[1]);
        if (total > 0 && total <= 1000) seasonCount = Math.max(seasonCount || 0, total);
      }
      const countText = /\\"children\\":\[\\"共 \\",(\d+),\\" 季\\"\]/.exec(context);
      if (countText && Number(countText[1]) <= 1000) seasonCount = Math.max(seasonCount || 0, Number(countText[1]));
    }
    const seasonNumbers = [...numbers].sort((a, b) => a - b);
    candidates.set(key, {
      tmdbId,
      type,
      title,
      year: yearMatch ? Number(yearMatch[1]) : null,
      kindLabel: yearMatch ? yearMatch[2] : null,
      seasonNumbers,
      seasonCount,
    });
  }
  return [...candidates.values()];
}

export class XunyingClient {
  constructor(baseUrl, token, options = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.token = String(token || '').trim();
    this.requestTimeoutMs = options.requestTimeoutMs ?? 20000;
  }

  async _fetch(url, options = {}) {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    return fetch(url, { ...options, signal });
  }

  async _api(path, { method = 'GET', data, signal } = {}) {
    if (!this.token) {
      throw new XunyingApiError('尚未保存巡影 Agent API Token。请打开 设置 → 插件 → 已安装 → 飞牛影视巡影自动转存扩展 填写 Token 并保存。');
    }
    const headers = { Authorization: `Bearer ${this.token}`, Accept: 'application/json' };
    let body;
    if (data !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(data);
    }
    let response;
    try {
      response = await this._fetch(`${this.baseUrl}${path}`, { method, headers, body, signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new XunyingApiError(`无法连接巡影：${error instanceof Error ? error.message : String(error)}`);
    }
    const text = await response.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new XunyingApiError('巡影返回了无法解析的内容', response.status);
    }
    if (response.status === 401) {
      throw new XunyingApiError('巡影 Agent API Token 无效或已更换，请在插件设置中更新 Token。', response.status);
    }
    if (response.status === 403) {
      throw new XunyingApiError('巡影拒绝了此操作（可能是只读 demo 模式或权限不足）。', response.status);
    }
    if (response.status === 404) {
      if (!json || typeof json !== 'object' || !('status' in json)) {
        throw new XunyingApiError('巡影 Agent API 未启用：找不到接口。请检查巡影 Docker 部署是否配置了 MEDIA_TRACK_AGENT_TOKEN。', response.status);
      }
      return { status: 'not_found', httpStatus: 404, ...json };
    }
    if (response.status === 409) {
      return { status: 'ambiguous', httpStatus: 409, ...json };
    }
    if (!response.ok) {
      throw new XunyingApiError(String(json?.error || json?.message || `巡影接口请求失败（HTTP ${response.status}）`), response.status);
    }
    return json;
  }

  async config(options = {}) {
    return this._api('/api/agent/config', options);
  }

  async library(options = {}) {
    return this._api('/api/agent/library', options);
  }

  async activity(options = {}) {
    const limit = options.limit ?? 50;
    return this._api(`/api/agent/activity?limit=${encodeURIComponent(String(limit))}`, options);
  }

  async acquire(input, options = {}) {
    const body = {
      query: input.query || '',
      type: input.type ?? null,
      season: input.season ?? null,
      storageId: input.storageId ?? null,
      tmdbId: input.tmdbId ?? null,
    };
    return this._api('/api/agent/acquire', { method: 'POST', data: body, signal: options.signal });
  }

  async quarkStorage(options = {}) {
    const config = await this.config(options);
    const storages = Array.isArray(config?.storages) ? config.storages : [];
    const quark = storages.find((storage) => String(storage.brand || '').toLowerCase() === 'quark');
    return { config, storages, quark: quark || null };
  }

  /** Read-only search against the Mediary Scout web page. */
  async searchWeb(query, options = {}) {
    const params = new URLSearchParams({ tab: 'search', q: query });
    const url = `${this.baseUrl}/?${params.toString()}`;
    let response;
    try {
      response = await this._fetch(url, { method: 'GET', headers: { Accept: 'text/html' }, signal: options.signal });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new XunyingApiError(`无法打开巡影搜索页：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      throw new XunyingApiError(`巡影搜索页请求失败（HTTP ${response.status}）`);
    }
    const html = await response.text();
    return parseSearchCandidates(html);
  }
}

export { parseSearchCandidates };
