/**
 * HTTP client for the fnOS Video (飞牛影视) web API.
 *
 * This is not an official public API. The login, request-signature prefix, and
 * endpoint paths were reconstructed from the web client served at /v on the
 * NAS. Requests use the administrator account, a SHA-256 password login, an
 * MD5 authx signature, and the Trim-MC-token returned by login.
 */
import { createHash } from 'node:crypto';

const SITE_KEY = 'NDzZTVxnRKP8Z0jXg1VAMonaG8akvh';
const API_KEY = '16CCEB3D-AB42-077D-36A1-F355324E4237';
const CLIENT_HEADERS = {
  'X-Trim-Client': 'web',
  'X-Trim-Client-Version': '640',
};

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const md5 = (value) => createHash('md5').update(value, 'utf8').digest('hex');

function encodeParams(params) {
  if (!params) return '';
  const entries = Object.keys(params)
    .filter((key) => params[key] !== null && params[key] !== undefined)
    .sort()
    .map((key) => [key, String(params[key])]);
  return new URLSearchParams(entries).toString().replaceAll('+', '%20');
}

export class MediaApiError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'MediaApiError';
    this.code = code;
  }
}

export class MediaClient {
  constructor(baseUrl, username, password, options = {}) {
    if (!username) throw new Error('飞牛影视登录账号为空');
    if (!password) throw new Error('飞牛影视登录密码为空');
    let url;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new Error('飞牛影视地址无效');
    }
    this.origin = url.origin;
    this.basePath = url.pathname.replace(/\/+$/, '') || '/v';
    this.username = username;
    this.password = password;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 20000;
    this.token = '';
    this.tokenAt = 0;
    this.user = null;
  }

  _headers(signPath, method, bodyString, queryString, token) {
    const nonce = String(Math.floor(Math.random() * 900000) + 100000);
    const timestamp = String(Date.now());
    const bodyHash = method === 'GET'
      ? md5(decodeURIComponent(queryString || ''))
      : md5(bodyString ?? '');
    const source = [SITE_KEY, signPath, nonce, timestamp, bodyHash, API_KEY].join('_');
    const headers = {
      ...CLIENT_HEADERS,
      authx: `nonce=${nonce}&timestamp=${timestamp}&sign=${md5(source)}`,
    };
    if (token) headers.Authorization = token;
    return headers;
  }

  async _request(path, { method = 'GET', data, params, token, signal } = {}) {
    const methodUpper = method.toUpperCase();
    const query = encodeParams(params);
    const body = data === undefined ? undefined : JSON.stringify(data);
    const signPath = `${this.basePath}${path}`;
    const full = `${this.origin}${signPath}${query ? `?${query}` : ''}`;
    const headers = this._headers(signPath, methodUpper, body, query, token);
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(full, {
      method: methodUpper,
      headers,
      body,
      signal: requestSignal,
    });
    const text = await response.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new MediaApiError('飞牛影视返回了无法解析的内容', undefined);
    }
    return { status: response.status, json };
  }

  async _login(options = {}) {
    const { signal } = options;
    const body = {
      username: this.username,
      password: sha256(this.password),
      app_name: 'trimemedia-web',
    };
    const response = await this._request('/api/v2/user/loginByPassword', {
      method: 'POST',
      data: body,
      signal,
    });
    const result = response.json;
    if (response.status >= 400 || result?.code !== 0 || !result?.data?.token) {
      throw new MediaApiError(
        String(result?.msg || '飞牛影视登录失败，请检查管理员账号和密码'),
        result?.code,
      );
    }
    this.token = result.data.token;
    this.tokenAt = Date.now();
    return result.data;
  }

  async ensureLogin(options = {}) {
    if (!this.token) await this._login(options);
    return this.token;
  }

  _needsAuth(response) {
    return response.status === 401 || response.json?.code === -2 || response.json?.code === 401;
  }

  async _callRaw(path, options = {}) {
    await this.ensureLogin({ signal: options.signal });
    let response = await this._request(path, { ...options, token: this.token });
    if (this._needsAuth(response)) {
      this.token = '';
      await this._login({ signal: options.signal });
      response = await this._request(path, { ...options, token: this.token });
    }
    return response;
  }

  async _call(path, options = {}) {
    const response = await this._callRaw(path, options);
    if (response.status >= 400) {
      throw new MediaApiError(
        `飞牛影视接口请求失败（HTTP ${response.status}）`,
        response.json?.code,
      );
    }
    if (response.json?.code === 0) return response.json.data;
    throw new MediaApiError(
      String(response.json?.msg || '飞牛影视接口返回失败'),
      response.json?.code,
    );
  }

  async userInfo(options = {}) {
    const data = await this._call('/api/v1/user/info', options);
    this.user = data;
    return data;
  }

  async listLibraries(options = {}) {
    const data = await this._call('/api/v1/mdb/list', options);
    return Array.isArray(data) ? data : [];
  }

  async runningTasks(options = {}) {
    const data = await this._call('/api/v1/task/running', options);
    if (!Array.isArray(data)) throw new MediaApiError('扫盘任务列表格式异常');
    return Array.isArray(data) ? data : [];
  }

  async scanLibrary(guid, options = {}) {
    const response = await this._callRaw(`/api/v1/mdb/scan/${encodeURIComponent(guid)}`, {
      ...options,
      method: 'POST',
      data: {},
    });
    const result = response.json;
    if (result?.code === -14) {
      return { started: false, alreadyRunning: true, code: -14, message: '该媒体库已经在扫盘中' };
    }
    if (result?.code !== 0) {
      throw new MediaApiError(String(result?.msg || '发起飞牛影视扫盘失败'), result?.code);
    }
    return { started: true, alreadyRunning: false, code: 0, message: '已发起扫盘' };
  }

  async itemList({ page = 1, pageSize = 200, ancestorGuid, signal } = {}) {
    const data = {
      ancestor_guid: ancestorGuid,
      page,
      page_size: pageSize,
      exclude_grouped_video: 1,
      tags: { type: ['Movie', 'TV', 'Directory', 'Video'] },
    };
    const result = await this._call('/api/v1/item/list', {
      method: 'POST',
      data,
      signal,
    });
    return {
      total: Number(result?.total ?? 0),
      items: Array.isArray(result?.list) ? result.list : [],
    };
  }

  async listLibraryItems(libraryGuid, options = {}) {
    const pageSize = 200;
    const maxPages = 20;
    const items = [];
    let total = 0;
    for (let page = 1; page <= maxPages; page += 1) {
      const result = await this.itemList({
        page,
        pageSize,
        ancestorGuid: libraryGuid,
        signal: options.signal,
      });
      total = result.total;
      items.push(...result.items);
      if (items.length >= total || result.items.length === 0) break;
    }
    return { total, items };
  }

  async seasons(itemGuid, options = {}) {
    const data = await this._call(`/api/v1/season/list/${encodeURIComponent(itemGuid)}`, options);
    return Array.isArray(data) ? data : [];
  }

  async episodes(seasonGuid, options = {}) {
    const data = await this._call(`/api/v1/episode/list/${encodeURIComponent(seasonGuid)}`, options);
    return Array.isArray(data) ? data : [];
  }
}

export function normalizeTitle(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

export function yearOf(value) {
  const match = /^(\d{4})/.exec(String(value ?? ''));
  return match ? Number(match[1]) : null;
}

/**
 * Find the media item for a title in one media library and, for TV/anime,
 * verify that the requested season has locally indexed episodes.
 */
export async function verifyTitleInLibrary(client, {
  libraryGuid,
  tmdbId,
  title,
  year,
  type,
  season,
  signal,
} = {}) {
  const expectedType = String(type || '').toLowerCase() === 'movie' ? 'Movie' : 'TV';
  const expectedTitle = normalizeTitle(title);
  const expectedYear = Number(year) || null;
  const list = await client.listLibraryItems(libraryGuid, { signal });
  const scored = [];
  for (const item of list.items) {
    if (!item || typeof item.title !== 'string') continue;
    if (String(item.type || '') !== expectedType) continue;
    const same = normalizeTitle(item.title) === expectedTitle;
    const id = Number(item.tmdb_id ?? item.tmdbId);
    if (id && tmdbId && id !== Number(tmdbId)) continue;
    const exact = id && id === Number(tmdbId);
    if (!exact && (!same || (expectedYear && yearOf(item.release_date) && yearOf(item.release_date) !== expectedYear))) continue;
    let score = exact ? 8 : 2;
    if (expectedYear && yearOf(item.release_date) === expectedYear) score += 2;
    scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0]?.item ?? null;
  if (!best) {
    return {
      present: false,
      reason: 'item_not_found',
      message: '飞牛影视媒体库中没有找到这个作品',
      libraryGuid,
      searched: list.total,
    };
  }
  if (expectedType === 'Movie') {
    return {
      present: true,
      reason: 'movie_found',
      item: best,
      libraryGuid,
      type: 'movie',
      message: '电影已出现在飞牛影视媒体库中',
    };
  }
  let seasonList = [];
  try {
    seasonList = await client.seasons(best.guid, { signal });
  } catch (error) {
    return {
      present: false,
      reason: 'season_lookup_failed',
      message: `已找到剧集条目，但读取季列表失败：${error instanceof Error ? error.message : String(error)}`,
      item: best,
      libraryGuid,
      type: 'tv',
    };
  }
  const target = seasonList.find((entry) => Number(entry?.season_number) === Number(season));
  if (!target) {
    return {
      present: false,
      reason: 'season_not_found',
      message: `已找到剧集条目，但没有找到第 ${season} 季`,
      item: best,
      seasons: seasonList,
      libraryGuid,
      type: 'tv',
    };
  }
  let episodeCount = Number(target.local_number_of_episodes ?? 0);
  if (target.local_number_of_episodes == null && target.guid) {
    const episodes = await client.episodes(target.guid, { signal });
    episodeCount = episodes.filter(e => (e?.season_number == null || Number(e.season_number) === Number(season))
      && (e?.is_local === true || e?.is_local === 1 || Boolean(e?.file_path))).length;
  }
  if (!Number.isSafeInteger(episodeCount)) episodeCount = 0;
  if (episodeCount > 0) {
    return {
      present: true,
      reason: 'season_found',
      item: best,
      season: target,
      episodeCount,
      libraryGuid,
      type: 'tv',
      message: `第 ${season} 季已出现在飞牛影视媒体库中`,
    };
  }
  return {
    present: false,
    reason: 'season_empty',
    message: `已找到第 ${season} 季条目，但还没有本地剧集`,
    item: best,
    season: target,
    episodeCount: 0,
    libraryGuid,
    type: 'tv',
  };
}
