/**
 * Search, acquisition, remote-mount refresh, media-library scanning and
 * verification for the fnOS Video x Mediary Scout auto-save plugin.
 *
 * A batch is checkpointed before external writes. A tool call advances it until the batch finishes
 * or the call's wait budget is exhausted; calling again with the same batchId
 * resumes from the stored phase. Each work/season gets its own status, while
 * the final message is grouped by work.
 */
import { randomUUID } from 'node:crypto';
import { FnosWebSocketClient, delayWithSignal } from './fnos-ws.js';
import { MediaClient, normalizeTitle, verifyTitleInLibrary } from './media-client.js';
import { XunyingClient, XunyingApiError } from './xunying-client.js';
import { monitorPoints, platformOf, resolveMediaBase } from './settings.js';

import { cleanup, restore, save } from './checkpoint.js';
const busy = globalThis[Symbol.for('fnos-xunying.active')] ??= new Set();
const SUCCESS_NOTIFICATION_KINDS = new Set([
  'movie_init',
  'series_initialized',
  'tracking_initialized',
  'type1_package_init',
  'type2_init',
  'replacement_done',
  'replace_request',
  'tracking_completed',
  'episodes_restored',
  'already_current',
]);
const FAILURE_NOTIFICATION_KINDS = new Set(['no_coverage', 'transfer_failed']);
const STAGE_LIMIT_MS = 30 * 60 * 1000;

function enter(batch, phase) {
  batch.phase = phase;
  batch.phaseStarted = Date.now();
  batch.history.push({ phase, at: batch.phaseStarted });
  touch(batch);
}

function expired(batch) {
  return Date.now() - batch.phaseStarted >= STAGE_LIMIT_MS;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException('操作已取消', 'AbortError');
}

function isFatalXunyingError(error) {
  return error instanceof XunyingApiError && [400, 401, 403, 404].includes(error.status);
}

function normalizeFsPath(value) {
  return `/${String(value ?? '').split('/').filter(Boolean).join('/')}`;
}

function libraryCoversPath(library, path) {
  const target = normalizeFsPath(path);
  const dirs = Array.isArray(library?.dir_list) ? library.dir_list : [];
  return dirs.some((dir) => {
    const base = normalizeFsPath(dir);
    return target === base || target.startsWith(`${base}/`);
  });
}

function categoryFor(item) {
  const type = String(item?.libraryEntry?.type || item?.type || '').toLowerCase();
  if (type === 'movie') return 'Movies';
  if (type === 'anime') return 'Anime';
  return 'TV';
}

function displayTitle(item) {
  return item.libraryEntry?.title || item.title || item.query || '未知作品';
}

function itemYear(item) {
  const value = item.libraryEntry?.year ?? item.year;
  return value === undefined || value === null || value === '' ? null : value;
}

function itemMediaType(item) {
  if (String(item.type || '').toLowerCase() === 'movie') return 'movie';
  return item.libraryEntry?.type || item.type || 'tv';
}

function seasonLabelFor(item, groupSize = 1) {
  if (String(item.type || '').toLowerCase() === 'movie') return '';
  const seasonCount = Number(item.libraryEntry?.number_of_seasons ?? item.seasonCount ?? 0);
  const show = groupSize > 1 || item.explicitSeason || seasonCount > 1;
  return show && item.season ? `第 ${item.season} 季` : '';
}

function combineSeasonLabels(labels) {
  if (labels.length === 0) return '';
  const numbers = labels.map((label) => {
    const match = /第\s*(\d+)\s*季/.exec(label);
    return match ? Number(match[1]) : null;
  });
  if (numbers.every((value) => Number.isInteger(value))) {
    return numbers.length === 1 ? `第 ${numbers[0]} 季` : `第 ${numbers.join('、')} 季`;
  }
  return labels.join('、');
}

function seasonCountFor(item) {
  const value = Number(item.libraryEntry?.number_of_seasons ?? item.seasonCount ?? 0);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function titleFamilyKey(item) {
  return `${item.tmdbId}:${String(item.type || '').toLowerCase()}`;
}

function failureReasonFromNotification(notification) {
  if (!notification || notification.kind === 'no_coverage') return '';
  const lines = String(notification.body || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^[^\p{L}\p{N}（(]+/u, '').trim())
    .filter(Boolean);
  const line = lines.find((entry) => /失败|错误|无法|不足|空间|拦截|异常|受限|禁止/.test(entry))
    || lines.find((entry) => entry.includes('暂未找到'))
    || lines[lines.length - 1]
    || '';
  return line.slice(0, 160);
}

function findTrackedEntry(items, tmdbId, type, season) {
  if (!Array.isArray(items)) return null;
  return items.find((entry) => {
    if (Number(entry?.tmdbId) !== Number(tmdbId)) return false;
    if (String(type || '').toLowerCase() === 'movie') return String(entry.type || '').toLowerCase() === 'movie';
    return entry.type !== 'movie' && Number(entry.seasonNumber) === Number(season);
  }) || null;
}

function findActiveRun(activeRuns, title, season, type, tmdbId) {
  if (!Array.isArray(activeRuns)) return null;
  const wanted = normalizeTitle(title);
  return activeRuns.find((run) => {
    if (run?.tmdbId != null && tmdbId != null) {
      if (Number(run.tmdbId) !== Number(tmdbId)) return false;
    } else if (!wanted || normalizeTitle(run?.title) !== wanted) return false;
    if (run.type && (run.type === 'movie') !== (type === 'movie')) return false;
    if (String(type || '').toLowerCase() === 'movie') return true;
    return Number(run?.seasonNumber) === Number(season);
  }) || null;
}

function selectMediaLibrary(libraries, settings, savePath) {
  const candidates = libraries.filter(l => !settings.mediaLibraryName || l.name === settings.mediaLibraryName);
  const matches = candidates.filter(l => libraryCoversPath(l, savePath));
  if (matches.length === 1) return matches[0];
  if (!matches.length && settings.mediaLibraryName && candidates.length === 1 && !candidates[0].dir_list?.length) return candidates[0];
  return null;
}

// A storage binding takes priority. For unbound drives only read directories;
// never request a refresh or scan on every drive to discover the target.
async function locatePoint(context, item, points, getNas) {
  const id = String(item.libraryEntry?.storageId ?? item.storageId ?? '');
  const brand = platformOf(item.libraryEntry?.storageBrand || context.storageBrands?.get(id));
  const byId = id && points.find(p => p.storageId === id);
  if (brand && byId?.platform && byId.platform !== brand) throw new Error('巡影存储编号与网盘平台不一致');
  const bound = byId || (brand && points.find(p => p.platform === brand));
  if (bound?.storageId && id && bound.storageId !== id) throw new Error('巡影存储编号与监控点不一致');
  if (brand && !bound && points.every(p => p.platform)) throw new Error('转存平台没有对应的监控点');
  if (bound) {
    if (!bound.enabled) throw new Error('目标网盘的监控点已停用');
    return bound;
  }
  const possible = points.filter(p => p.enabled && (!id || !p.storageId));
  if (!possible.length) throw new Error('没有对应的巡影存储编号，请检查监控点');
  if (possible.length === 1 && (points.length === 1 || !id && !brand && points.every(p => p.enabled))) return possible[0];
  const nas = await getNas();
  const found = [];
  for (const point of possible) {
    if (await resolveActualTitlePath(nas, { ...context.settings, ...point }, { ...item }, context.signal)) found.push(point);
  }
  if (found.length !== 1) throw new Error('无法唯一确定转存网盘，请为监控点填写巡影存储编号');
  return found[0];
}

export function pollDelay(batch, interval = 3000) {
  const signature = JSON.stringify([batch.phase, batch.items.map(i => [i.status, i.mountReady, i.workflowRunId]),
    batch.libraries.map(l => [l.scanSeen, l.scanDone, l.scanStarted])]);
  if (batch.polls?.signature !== signature) batch.polls = { signature, since: Date.now() };
  const elapsed = Date.now() - batch.polls.since;
  const [base, max] = batch.phase === 'waiting_acquisition' ? [5000, 10000]
    : batch.phase === 'waiting_mount' ? [2000, 3000] : [Math.max(3000, interval), Math.max(5000, interval)];
  return Math.min(max, base + Math.floor(elapsed / 15000) * 1000);
}

function makeClients(settings, secrets) {
  return {
    xunying: new XunyingClient(settings.xunyingBaseUrl, secrets.xunyingToken, {
      requestTimeoutMs: settings.requestTimeoutMs,
    }),
    media: new MediaClient(resolveMediaBase(settings), settings.nasUsername, secrets.nasPassword, {
      requestTimeoutMs: settings.requestTimeoutMs,
    }),
  };
}

async function connectNas(settings, secrets, signal) {
  const nas = new FnosWebSocketClient(settings.nasBaseUrl, {
    requestTimeoutMs: settings.requestTimeoutMs,
  });
  try {
    await nas.connectAndLogin(settings.nasUsername, secrets.nasPassword, {
      timeoutMs: Math.max(settings.requestTimeoutMs, 15000),
      signal,
    });
    return nas;
  } catch (error) {
    nas.close();
    throw error;
  }
}

function assertXunying(settings) {
  if (!settings.xunyingBaseUrl) throw new Error('尚未配置巡影地址。请打开插件设置填写。');
}

function assertFullConfig(settings, secrets) {
  assertXunying(settings);
  if (!settings.nasBaseUrl) throw new Error('尚未配置飞牛 NAS 地址。请打开插件设置填写。');
  if (!settings.nasUsername) throw new Error('尚未配置飞牛 NAS 管理员账号。请打开插件设置填写。');
  if (!secrets.nasPassword) throw new Error('尚未保存飞牛 NAS 管理员密码。请打开插件设置填写并保存。');
  if (!secrets.xunyingToken) throw new Error('尚未保存巡影 Agent API Token。请打开插件设置填写并保存。');
  if (!settings.remoteMountPath) throw new Error('尚未配置远程挂载路径。请打开插件设置填写。');
}

function libraryInfoFrom(item) {
  return item.libraryEntry || null;
}

function touch(batch) {
  batch.updatedAt = Date.now();
}

function itemSnapshot(item) {
  const groupSize = item.groupSize ?? 1;
  const result = {
    title: displayTitle(item),
    tmdbId: item.tmdbId,
    type: item.type,
    season: item.type === 'movie' ? null : item.season,
    status: item.status,
    message: item.message || '',
    seasonLabel: seasonLabelFor(item, groupSize),
    workflowRunId: item.workflowRunId ?? null,
    notificationKind: item.notification?.kind ?? null,
    mountReady: item.mountReady ?? null,
  };
  if (item.savePath) result.savePath = item.savePath;
  if (item.libraryName) result.libraryName = item.libraryName;
  if (item.episodeCount !== undefined) result.episodeCount = item.episodeCount;
  if (item.failureReason) result.failureReason = item.failureReason;
  if (item.refreshError) result.refreshError = item.refreshError;
  if (item.scanError) result.scanError = item.scanError;
  if (item.error) result.error = item.error;
  if (Array.isArray(item.candidates)) result.candidates = item.candidates;
  if (item.mediaPresence?.message) result.mediaMessage = item.mediaPresence.message;
  return result;
}

function phaseText(phase) {
  switch (phase) {
    case 'submitting': return '正在提交到巡影';
    case 'waiting_acquisition': return '正在等待巡影入库';
    case 'checking_presence': return '正在检查飞牛影视媒体库';
    case 'refreshing': return '正在刷新飞牛远程挂载';
    case 'waiting_mount': return '正在等待挂载目录可见';
    case 'scanning': return '正在扫描飞牛影视媒体库';
    case 'verifying': return '正在验证入库';
    case 'done': return '已完成';
    default: return '处理中';
  }
}

function snapshot(batch) {
  const pending = batch.items.filter((item) => !isFinalStatus(item.status));
  return {
    batchId: batch.id,
    status: batch.status,
    phase: batch.phase,
    progress: phaseText(batch.phase),
    history: batch.history.map(entry => ({ ...entry })),
    refresh: { ...batch.refresh },
    scans: batch.libraries.map(library => ({ ...library })),
    summary: batch.status === 'completed' ? batch.summary : '',
    pendingCount: pending.length,
    force: batch.force,
    items: batch.items.map(item => {
      const scan = batch.libraries.find(l => l.guid === item.libraryGuid);
      const progress = isFinalStatus(item.status) ? item.status : batch.phase === 'scanning'
        ? scan?.scanDone ? '扫库结束' : scan?.scanStarted ? '已开始扫库，等待结束' : '等待发起扫库'
        : phaseText(batch.phase);
      return { ...itemSnapshot(item), progress };
    }),
    warnings: [...new Set(batch.warnings)],
    nextAction: batch.status === 'in_progress'
      ? `用相同 batchId「${batch.id}」再次调用 fnos_xunying_autosave 继续等待，直到 status=completed。`
      : undefined,
  };
}

function isFinalStatus(status) {
  return [
    'verified', 'already_present', 'acquisition_failed', 'reserved',
    'refresh_failed', 'scan_failed', 'verify_failed', 'not_found_after_scan',
    'needs_selection', 'error',
  ].includes(status);
}

function categoryListFor(item) {
  const preferred = categoryFor(item);
  const list = item.type === 'movie' ? ['Movies'] : [...new Set([preferred, 'TV', 'Anime'])];
  return list;
}

async function resolveActualTitlePath(nas, settings, item, signal) {
  const root = `${settings.remoteMountPath}/${settings.xunyingRootFolder}`;
  for (const category of categoryListFor(item)) {
    let entries;
    try {
      entries = await nas.fileList(`${root}/${category}`, { timeoutMs: settings.requestTimeoutMs, signal });
    } catch (error) {
      throwIfAborted(signal);
      item.message = `读取挂载目录失败：${error.message}`;
      continue;
    }
    const match = entries.find((entry) => {
      if (!entry || !entry.dir) return false;
      return String(entry.name || '').includes(`{tmdb-${item.tmdbId}}`);
    });
    if (!match) continue;
    const titlePath = `${root}/${category}/${match.name}`;
    if (item.type === 'movie') {
      item.titleFolderPath = titlePath;
      item.savePath = titlePath;
      return true;
    }
    let seasonEntries;
    try {
      seasonEntries = await nas.fileList(titlePath, { timeoutMs: settings.requestTimeoutMs, signal });
    } catch (error) {
      throwIfAborted(signal);
      item.message = `读取季目录失败：${error.message}`;
      continue;
    }
    const seasonName = `Season ${String(item.season).padStart(2, '0')}`;
    const seasonEntry = seasonEntries.find((entry) => entry?.dir && (entry.name === seasonName || Number(/^Season\s*(\d+)$/i.exec(entry.name)?.[1]) === item.season));
    if (!seasonEntry) continue;
    item.titleFolderPath = titlePath;
    item.savePath = `${titlePath}/${seasonEntry.name}`;
    return true;
  }
  return false;
}

function buildSummary(batch) {
  const groups = new Map();
  for (const item of batch.items) {
    const key = titleFamilyKey(item);
    if (!groups.has(key)) groups.set(key, { title: displayTitle(item), type: item.type, items: [] });
    groups.get(key).items.push(item);
  }
  const lines = [];
  for (const group of groups.values()) {
    const groupItems = group.items;
    const title = group.title;
    const successes = groupItems.filter((item) => item.status === 'verified' || item.status === 'already_present');
    if (successes.length > 0) {
      const labels = successes.map((item) => seasonLabelFor(item, groupItems.length)).filter(Boolean);
      const labelText = combineSeasonLabels(labels);
      const text = successes.every((item) => item.status === 'already_present')
        ? '已在飞牛影视中。'
        : '已入库，可以观看了。';
      lines.push(`《${title}》${labelText}${text}`);
    }
    for (const item of groupItems) {
      if (item.status === 'verified' || item.status === 'already_present') continue;
      const label = seasonLabelFor(item, groupItems.length);
      const prefix = `《${title}》${label || ''}`;
      if (item.status === 'acquisition_failed') {
        if (item.failureKind === 'no_coverage') lines.push(`${prefix}暂无可用资源。`);
        else lines.push(`${prefix}获取失败：${item.failureReason || '巡影未能完成获取'}。`);
      } else if (item.status === 'reserved') {
        lines.push(`${prefix}尚未上映，已在巡影预定，上映后会自动获取。`);
      } else if (item.status === 'refresh_failed') {
        lines.push(`${prefix}已获取，但刷新远程挂载失败：${item.refreshError || '未知原因'}。`);
      } else if (item.status === 'scan_failed') {
        lines.push(`${prefix}已获取，但飞牛影视扫盘失败：${item.scanError || '未知原因'}。`);
      } else if (item.status === 'verify_failed') {
        lines.push(`${prefix}已获取，但验证入库失败：${item.scanError || '未知原因'}。`);
      } else if (item.status === 'not_found_after_scan') {
        lines.push(`${prefix}已转存并完成扫盘，但飞牛影视中暂未找到。`);
      } else if (item.status === 'needs_selection') {
        lines.push(`${prefix}需要先确认匹配的影视条目。`);
      } else if (item.status === 'error') {
        lines.push(`${prefix}处理失败：${item.error || '未知原因'}。`);
      }
    }
  }
  return lines.join('\n');
}

function finalizeBatch(batch) {
  if (batch.phase !== 'done') return;
  batch.force = batch.force ?? false;
  batch.summary = buildSummary(batch);
  const needsInput = batch.items.some((item) => item.status === 'needs_selection' || item.status === 'needs_input');
  batch.status = needsInput ? 'needs_input' : 'completed';
  touch(batch);
}

async function resolveSeasonsForItem(item, settings, xunying, signal) {
  if (String(item.type || '').toLowerCase() === 'movie') {
    return { seasons: [null], explicit: false };
  }
  if (Array.isArray(item.seasons) && item.seasons.length > 0) {
    const seasons = [...new Set(item.seasons.map(Number).filter((value) => Number.isInteger(value) && value > 0))];
    if (seasons.length > 0) return { seasons, explicit: true };
  }
  if (Number.isInteger(Number(item.season)) && Number(item.season) > 0) {
    return { seasons: [Number(item.season)], explicit: true };
  }
  const mode = settings.defaultSeasonMode;
  let count = Number(item.seasonCount);
  if (count === 1) return { seasons: [1], explicit: false };
  if (mode === 'first') return { seasons: [1], explicit: false };
  const query = item.query || item.title;
  if (!count && query) {
    try {
      const candidates = await xunying.searchWeb(query, { signal });
      const candidate = candidates.find(entry => entry.type === 'tv' && Number(entry.tmdbId) === item.tmdbId);
      // Known or tracked seasons alone cannot prove the full series has one season.
      count = Number(candidate?.seasonCount);
      if (count === 1) {
        const known = [...new Set((candidate.seasonNumbers || []).filter(n => Number.isSafeInteger(n) && n > 0 && n <= 1000))];
        if (known.length <= 1) return { seasons: [known[0] ?? 1], explicit: false };
        count = 0;
      }
    } catch {
      throwIfAborted(signal);
    }
  }
  if (mode === 'ask') {
    return { needsInput: true, message: '请先让用户确认要获取哪一季（或哪些季），再带上 season 或 seasons 直接提交。' };
  }
  if (Number.isInteger(count) && count > 0 && count <= 1000) {
    return { seasons: Array.from({ length: count }, (_, index) => index + 1), explicit: false };
  }
  return { needsInput: true, message: `无法确定《${item.title || query || '该作品'}》要获取哪些季，请让用户指定季数。` };
}

function createBatch(settings, items, force) {
  const batchId = `batch_${Date.now()}_${randomUUID().replaceAll('-', '')}`;
  const subItems = [];
  let index = 0;
  const seen = new Set();
  for (const item of items) {
    for (const season of item.seasons) {
      const movie = String(item.type || '').toLowerCase() === 'movie';
      const key = `${item.tmdbId}:${item.type}:${movie ? 'movie' : season}`;
      if (seen.has(key)) continue;
      seen.add(key);
      subItems.push({
        id: `${batchId}:${index}`,
        tmdbId: Number(item.tmdbId),
        type: item.type,
        season: movie ? null : season,
        title: item.title || '',
        year: item.year ?? null,
        query: item.query || item.title || '',
        seasonCount: item.seasonCount ?? null,
        explicitSeason: item.explicitSeason === true,
        storageId: item.storageId || settings.xunyingStorageId || null,
        status: 'pending',
        libraryEntry: null,
        libraryGuid: '',
        libraryName: '',
        savePath: '',
        needsScan: false,
        mediaPresence: null,
        notification: null,
        failureKind: '',
        failureReason: '',
        error: '',
      });
      index += 1;
    }
  }
  const batch = {
    id: batchId,
    phase: 'submitting',
    phaseStarted: Date.now(),
    history: [{ phase: 'submitting', at: Date.now() }],
    status: 'in_progress',
    force: Boolean(force),
    items: subItems,
    libraries: [],
    refresh: { done: false, ok: null, error: '' },
    warnings: [],
    summary: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    advancing: false,
  };
  for (const group of new Set(subItems.map(titleFamilyKey))) {
    const count = subItems.filter((item) => titleFamilyKey(item) === group).length;
    for (const item of subItems) if (titleFamilyKey(item) === group) item.groupSize = count;
  }

  return batch;
}

async function submitPhase(batch, context) {
  const { settings, secrets, xunying, signal } = context;
  const pending = batch.items.filter((item) => item.status === 'pending');
  if (pending.length === 0) return;
  const [library, activity, config] = await Promise.all([
    xunying.library({ signal }),
    xunying.activity({ limit: 100, signal }),
    xunying.config({ signal }),
  ]);
  if (!Array.isArray(library?.items) || !Array.isArray(activity?.active)) throw new Error('无法确认追踪或活动任务，已停止提交以免重复获取');
  const libraryItems = library.items;
  const activeRuns = Array.isArray(activity?.active) ? activity.active : [];
  const storages = Array.isArray(config?.storages) ? config.storages : [];
  const points = monitorPoints(settings, true);
  const eligible = storages.filter(s => points.some(p => p.enabled && (!p.platform || p.platform === platformOf(s.brand)) && (!p.storageId || p.storageId === String(s.id))));
  const defaultStorageId = settings.xunyingStorageId
    || eligible.find(storage => storage.isDefault === true)?.id
    || (eligible.length === 1 ? eligible[0]?.id : null)
    || null;

  for (const item of pending) {
    throwIfAborted(signal);
    const tracked = findTrackedEntry(libraryItems, item.tmdbId, item.type, item.season);
    const running = findActiveRun(activeRuns, tracked?.title || item.title, item.season, item.type, item.tmdbId);
    if (running) {
      item.storageId = running.storageId ?? tracked?.storageId ?? null;
      item.libraryEntry = tracked;
      item.workflowRunId = running.workflowRunId;
      item.existingRun = true;
      item.status = 'waiting_acquisition';
      continue;
    }
    if (tracked) {
      item.storageId = tracked.storageId ?? null;
      item.libraryEntry = tracked;
      item.title = item.title || tracked.title;
      item.year = item.year ?? tracked.year;
      item.resultKind = 'already_tracked';
      item.status = 'waiting_acquisition';
      continue;
    }
    item.storageId ||= defaultStorageId;
    const target = storages.find(s => String(s.id) === String(item.storageId));
    if (points.some(p => p.platform) && ((item.storageId && !eligible.includes(target)) || (!item.storageId && !eligible.length))) {
      item.status = 'error';
      item.error = '巡影中没有对应的已启用网盘，请检查平台及默认存储编号';
      continue;
    }
    // Persist intent before POST. After an ambiguous interruption only monitor.
    item.status = 'waiting_acquisition';
    save(batch, settings);
    try {
      const result = await xunying.acquire({
        query: item.query || item.title,
        type: item.type === 'movie' ? 'movie' : 'tv',
        season: item.type === 'movie' ? null : item.season,
        storageId: item.storageId || defaultStorageId,
        tmdbId: item.tmdbId,
      }, { signal });
      item.acquireStatus = result?.status || '';
      item.acquireMessage = result?.message || '';
      if (result?.status === 'requested') {
        item.storageId = result.storageId ?? item.storageId;
        item.workflowRunId = result.workflowRunId || null;
        item.title = item.title || result.matched?.title || '';
        item.year = item.year ?? result.matched?.year ?? null;
        item.status = 'waiting_acquisition';
      } else if (result?.status === 'already_tracked') {
        item.resultKind = 'already_tracked';
        item.title = item.title || result.matched?.title || '';
        item.workflowRunId = result.workflowRunId || null;
        item.status = 'waiting_acquisition';
      } else if (result?.status === 'reserved') {
        item.status = 'reserved';
      } else if (result?.status === 'ambiguous') {
        item.status = 'needs_selection';
        item.candidates = result.candidates || [];
      } else if (result?.status === 'not_found') {
        item.status = 'acquisition_failed';
        item.failureKind = 'not_found';
        item.failureReason = result.message || '';
      } else if (result?.status === 'unsupported') {
        item.status = 'acquisition_failed';
        item.failureKind = 'unsupported';
        item.failureReason = result.message || '';
      } else {
        item.status = 'error';
        item.error = result?.message || '巡影返回了未知的获取状态';
      }
    } catch (error) {
      throwIfAborted(signal);
      item.status = isFatalXunyingError(error) ? 'error' : 'waiting_acquisition';
      item.message = '提交结果暂未确认，继续监控，不重复提交';
      item.error = error instanceof Error ? error.message : String(error);
    }
  }

  touch(batch);
}

async function waitAcquisitionPhase(batch, context, deadline) {
  const { xunying, signal } = context;
  if (!batch.items.some((item) => item.status === 'waiting_acquisition')) return true;
  let lastActivity = null;
  while (true) {
    throwIfAborted(signal);
    if (expired(batch) && batch.activityPolled) {
      for (const item of batch.items.filter(i => i.status === 'waiting_acquisition')) {
        item.status = 'acquisition_failed';
        item.failureReason = '等待巡影任务结果超时，无法确认是否已转存';
      }
      return true;
    }
    try {
      batch.activityPolled = true;
      lastActivity = await xunying.activity({ limit: 100, signal });
      if (!Array.isArray(lastActivity?.active)) throw new Error('巡影活动列表格式异常');
    } catch (error) {
      if (signal?.aborted) throw error;
      if (isFatalXunyingError(error)) throw error;
      batch.warnings.push(`读取巡影活动失败：${error instanceof Error ? error.message : String(error)}`);
      if (Date.now() >= deadline) return false;
      await delayWithSignal(Math.min(pollDelay(batch), deadline - Date.now()), signal);
      continue;
    }
    const active = Array.isArray(lastActivity?.active) ? lastActivity.active : [];
    const recent = Array.isArray(lastActivity?.recent) ? lastActivity.recent : [];
    for (const item of batch.items) {
      if (item.status !== 'waiting_acquisition') continue;
      const current = item.workflowRunId
        ? active.find(run => String(run.workflowRunId) === String(item.workflowRunId))
        : findActiveRun(active, displayTitle(item), item.season, item.type, item.tmdbId);
      if (current) {
        item.storageId = current.storageId ?? item.storageId;
        item.workflowRunId ||= current.workflowRunId;
        item.existingRun = true;
        item.awaitingSince = null;
        item.message = `巡影任务：${current.status || '运行中'}`;
        continue;
      }
      let notification = null;
      if (item.workflowRunId) {
        notification = recent.find((entry) => String(entry.id) === `notification_${item.workflowRunId}`)
          || recent.find((entry) => String(entry.workflowRunId) === String(item.workflowRunId))
          || null;
      }
      if (notification) {
        item.notification = {
          id: notification.id,
          kind: notification.kind,
          title: notification.title,
          body: notification.body,
          createdAt: notification.createdAt,
        };
        if (FAILURE_NOTIFICATION_KINDS.has(notification.kind)) {
          item.status = 'acquisition_failed';
          item.failureKind = notification.kind;
          item.failureReason = failureReasonFromNotification(notification);
        } else if (SUCCESS_NOTIFICATION_KINDS.has(notification.kind)) {
          item.status = 'acquired';
          item.message = '巡影任务完成';
          item.resultKind = item.resultKind || 'requested';
          item.acquiredAt = Date.now();
        }
        if (item.status !== 'waiting_acquisition') continue;
      }
      item.awaitingSince ??= Date.now();
      item.message = '等待巡影终态通知或库内获取记录';
      const trackedOnly = item.resultKind === 'already_tracked' && !item.existingRun && !item.workflowRunId;
      if (trackedOnly || Date.now() - item.awaitingSince >= 30000) {
        try {
          const entry = findTrackedEntry((await xunying.library({ signal })).items, item.tmdbId, item.type, item.season);
          if (entry && (Number(entry.obtainedCount) > 0 || entry.status === 'completed')) {
            item.libraryEntry = entry;
            item.status = 'acquired';
            item.message = '巡影无活动任务，已查到获取记录';
          }
        } catch (error) {
          throwIfAborted(signal);
          item.message = `等待巡影库确认：${error.message}`;
        }
      }
    }
    if (!batch.items.some((item) => item.status === 'waiting_acquisition')) return true;
    if (Date.now() >= deadline) return false;
    await delayWithSignal(Math.min(pollDelay(batch), deadline - Date.now()), signal);
  }
}

async function presencePhase(batch, context) {
  const { settings, xunying, media, signal } = context;
  let libraryItems = [];
  try {
    const library = await xunying.library({ signal });
    libraryItems = Array.isArray(library?.items) ? library.items : [];
  } catch (error) {
    if (isFatalXunyingError(error)) throw error;
    batch.warnings.push(`读取巡影库失败：${error instanceof Error ? error.message : String(error)}`);
  }

  let mediaLibraries;
  try {
    mediaLibraries = await media.listLibraries({ signal });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    for (const item of batch.items) {
      if (item.status === 'acquired') {
        item.status = 'scan_failed';
        item.scanError = `无法读取飞牛影视媒体库：${message}`;
      }
    }
    enter(batch, 'done');
    touch(batch);
    return;
  }

  const points = monitorPoints(settings, true);
  let nas;
  const getNas = async () => nas ??= await connectNas(settings, context.secrets, signal);
  if (points.some(p => p.platform)) {
    const config = await xunying.config({ signal });
    context.storageBrands = new Map((config.storages || []).map(s => [String(s.id), s.brand]));
  }
  try {
  for (const item of batch.items) {
    if (item.status !== 'acquired') continue;
    const entry = findTrackedEntry(libraryItems, item.tmdbId, item.type, item.season);
    if (entry) {
      item.libraryEntry = entry;
      item.title = item.title || entry.title;
      item.year = item.year ?? entry.year;
      item.seasonCount = item.seasonCount ?? entry.number_of_seasons ?? null;
    }
    if (!item.title) item.title = displayTitle(item);
    let point;
    try {
      point = await locatePoint(context, item, points, getNas);
      item.pointIndex = points.indexOf(point);
    } catch (error) {
      throwIfAborted(signal);
      item.status = 'refresh_failed';
      item.refreshError = error.message;
      continue;
    }
    const category = categoryFor(item);
    const year = itemYear(item);
    const folderTitle = `${item.title} (${year ?? '—'}) {tmdb-${item.tmdbId}}`;
    const titleFolder = `${point.remoteMountPath}/${point.xunyingRootFolder}/${category}/${folderTitle}`;
    const seasonFolder = item.type === 'movie' ? '' : `Season ${String(item.season).padStart(2, '0')}`;
    item.savePath = seasonFolder ? `${titleFolder}/${seasonFolder}` : titleFolder;
    const library = selectMediaLibrary(mediaLibraries, point, item.savePath);
    if (!library) {
      item.status = 'scan_failed';
      item.scanError = '没有找到包含该目录的飞牛影视媒体库';
      continue;
    }
    item.libraryGuid = library.guid;
    item.libraryName = library.name;
    let presence = null;
    try {
      presence = await verifyTitleInLibrary(media, {
        libraryGuid: library.guid,
        tmdbId: item.tmdbId,
        title: item.title,
        year: itemYear(item),
        type: itemMediaType(item),
        season: item.type === 'movie' ? null : item.season,
        signal,
      });
    } catch (error) {
      item.preCheckError = error instanceof Error ? error.message : String(error);
      item.needsScan = true;
      continue;
    }
    item.mediaPresence = presence;
    if (presence.present && !batch.force && item.resultKind === 'already_tracked' && !item.existingRun && !item.workflowRunId) {
      item.status = 'already_present';
      item.verified = true;
      item.episodeCount = presence.episodeCount;
    } else {
      item.needsScan = true;
    }
  }

  } finally { nas?.close(); }
  const affected = new Map();
  for (const item of batch.items) {
    if (item.status === 'acquired' && item.needsScan && item.libraryGuid) {
      if (!affected.has(item.libraryGuid)) {
        const source = mediaLibraries.find((library) => library.guid === item.libraryGuid);
        affected.set(item.libraryGuid, {
          guid: item.libraryGuid,
          name: item.libraryName,
          lastUpdateTime: source?.last_update_time ?? null,
          scanStarted: false,
          scanSeen: false,
          scanDone: false,
          scanFailed: false,
          scanExisting: false,
          scanError: '',
          startedAt: null,
        });
      }
    }
  }
  batch.libraries = [...affected.values()];
  for (const item of batch.items) {
    if (item.status === 'acquired' && !item.needsScan && !item.libraryGuid && !item.preCheckError) {
      // An item that did not get a library mapping is already marked
      // scan_failed above. This branch is kept for clarity.
    }
  }
  enter(batch, batch.libraries.length > 0 ? 'refreshing' : 'done');
  touch(batch);
}

async function refreshPhase(batch, context) {
  const { settings, secrets, signal } = context;
  let nas;
  try {
    nas = await connectNas(settings, secrets, signal);
    const points = monitorPoints(settings, true);
    const pending = batch.items.filter(i => i.status === 'acquired' && i.needsScan);
    batch.refresh.sent ??= [];
    for (const index of new Set(pending.map(i => i.pointIndex ?? 0))) {
      if (batch.refresh.sent.includes(index)) continue;
      batch.refresh.sent.push(index);
      batch.refresh.requested = true;
      save(batch, settings);
      try {
        const response = await nas.request('appcgi.mountmgr.cache.refresh', {
          data: { dir: points[index].remoteMountPath },
        }, { timeoutMs: Math.max(settings.requestTimeoutMs, 15000), signal });
        if (response?.result === 'fail') throw new Error(String(response.errmsg || '飞牛远程挂载刷新失败'));
      } catch (error) {
        throwIfAborted(signal);
        for (const item of pending.filter(i => (i.pointIndex ?? 0) === index)) {
          item.status = 'refresh_failed';
          item.refreshError = error.message;
        }
      }
    }
    enter(batch, 'waiting_mount');
  } catch (error) {
    if (signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    batch.refresh = { done: true, ok: false, error: message };
    for (const item of batch.items) {
      if (item.status === 'acquired' && item.needsScan) {
        item.status = 'refresh_failed';
        item.refreshError = message;
      }
    }
    enter(batch, 'done');
    touch(batch);
    return false;
  } finally {
    nas?.close();
  }
  return true;
}

async function waitMount(batch, context, deadline) {
  const { settings, secrets, signal } = context;
  const pending = () => batch.items.filter(i => i.status === 'acquired' && i.needsScan && !i.mountReady);
  let nas;
  try {
    batch.mountStarted ??= Date.now();
    while (pending().length && Date.now() - batch.mountStarted < 120000) {
      throwIfAborted(signal);
      try {
        nas ??= await connectNas(settings, secrets, signal);
        for (const item of pending()) {
          const point = monitorPoints(settings, true)[item.pointIndex ?? 0];
          item.mountReady = await resolveActualTitlePath(nas, { ...settings, ...point }, item, signal);
          if (item.mountReady) item.message = '目标挂载目录已可见';
          if (Date.now() >= deadline && pending().length) return false;
        }
      } catch (error) {
        throwIfAborted(signal);
        batch.refresh.error = error.message;
      }
      if (!pending().length) break;
      if (Date.now() >= deadline) return false;
      await delayWithSignal(Math.min(pollDelay(batch), deadline - Date.now()), signal);
    }
  } finally {
    nas?.close();
  }
  batch.refresh.done = true;
  batch.refresh.ok = !pending().length && !batch.items.some(i => i.status === 'refresh_failed');
  for (const item of pending()) {
    item.status = 'refresh_failed';
    item.refreshError = batch.refresh.error || '等待目标挂载目录可见超时';
  }
  batch.libraries = batch.libraries.filter(l => batch.items.some(i => i.mountReady && i.libraryGuid === l.guid));
  enter(batch, batch.libraries.length ? 'scanning' : 'done');
  touch(batch);
  return true;
}

async function scanPhase(batch, context, deadline) {
  const { settings, media, signal } = context;
  if (!batch.libraries || batch.libraries.length === 0) {
    batch.phase = 'verifying';
    touch(batch);
    return true;
  }
  for (const library of batch.libraries) {
    if (library.scanDone || library.scanFailed) continue;
    if (!library.scanStarted) {
      try {
        const tasks = await media.runningTasks({ signal });
        const existing = tasks.find((task) => String(task?.guid) === String(library.guid));
        if (existing) {
          library.scanStarted = true;
          library.scanSeen = true;
          library.scanExisting = true;
          library.startedAt = Date.now();
        } else {
          const baseline = (await media.listLibraries({ signal })).find(l => l.guid === library.guid);
          library.lastUpdateTime = baseline?.last_update_time ?? null;
          library.scanStarted = true;
          library.startedAt = Date.now();
          save(batch, settings);
          const result = await media.scanLibrary(library.guid, { signal });
          library.scanExisting = Boolean(result.alreadyRunning);
          if (result.alreadyRunning) library.scanSeen = true;
        }
      } catch (error) {
        if (error instanceof Error && error.code === -14) {
          library.scanStarted = true;
          library.scanSeen = true;
          library.scanExisting = true;
          library.startedAt = Date.now();
        } else {
          const message = error instanceof Error ? error.message : String(error);
          library.scanFailed = true;
          library.scanError = message;
          for (const item of batch.items) {
            if (item.status === 'acquired' && item.libraryGuid === library.guid) {
              item.status = 'scan_failed';
              item.scanError = message;
            }
          }
          continue;
        }
      }
    }

    if (!library.announced) {
      library.announced = true;
      return false;
    }
    while (!library.scanDone && !library.scanFailed) {
      throwIfAborted(signal);
      if (Date.now() - library.startedAt >= (settings.scanWaitMs || STAGE_LIMIT_MS)) {
        library.scanFailed = true;
        library.scanError = '等待扫盘任务完成超时';
        break;
      }
      let tasks;
      try {
        tasks = await media.runningTasks({ signal });
      } catch (error) {
        if (signal?.aborted) throw error;
        batch.warnings.push(`读取扫盘任务失败：${error instanceof Error ? error.message : String(error)}`);
        if (Date.now() >= deadline) return false;
        await delayWithSignal(Math.min(pollDelay(batch, settings.scanPollIntervalMs), deadline - Date.now()), signal);
        continue;
      }
      const task = tasks.find((entry) => String(entry?.guid) === String(library.guid));
      if (task) {
        library.scanSeen = true;
      } else if (library.scanSeen) {
        library.scanDone = true;
        break;
      } else if (library.scanStarted) {
        // The scan can be very fast; the task may finish between polls. The
        // media library's last_update_time changes when the scan commits.
        try {
          const libraries = await media.listLibraries({ signal });
          const current = libraries.find((entry) => entry.guid === library.guid);
          if (current?.last_update_time != null && library.lastUpdateTime !== null && String(current.last_update_time) !== String(library.lastUpdateTime)) {
            library.lastUpdateTime = current.last_update_time;
            library.scanSeen = true;
            library.scanDone = true;
            break;
          }
        } catch {
          // keep waiting; absence of a task is not proof of completion
        }
      }
      if (Date.now() >= deadline) return false;
      await delayWithSignal(Math.min(pollDelay(batch, settings.scanPollIntervalMs), deadline - Date.now()), signal);
    }
    if (library.scanDone) library.finishedAt = Date.now();
    if (library.scanFailed) {
      for (const item of batch.items) {
        if (item.status === 'acquired' && item.libraryGuid === library.guid) {
          item.status = 'scan_failed';
          item.scanError = library.scanError || '扫盘失败';
        }
      }
    }
  }
  enter(batch, 'verifying');
  touch(batch);
  return true;
}

async function verifyPhase(batch, context) {
  const { media, signal } = context;
  for (const item of batch.items) {
    if (item.status !== 'acquired' || !item.needsScan) continue;
    if (!item.libraryGuid) {
      item.status = 'scan_failed';
      item.scanError = item.scanError || '缺少媒体库信息';
      continue;
    }
    try {
      const presence = await verifyTitleInLibrary(media, {
        libraryGuid: item.libraryGuid,
        tmdbId: item.tmdbId,
        title: displayTitle(item),
        year: itemYear(item),
        type: itemMediaType(item),
        season: item.type === 'movie' ? null : item.season,
        signal,
      });
      item.mediaPresence = presence;
      if (presence.present) {
        item.status = 'verified';
        item.message = presence.message;
        item.verified = true;
        item.episodeCount = presence.episodeCount;
      } else {
        if (Date.now() - batch.phaseStarted < 60000) {
          item.message = '等待飞牛影视索引更新';
          continue;
        }
        item.status = 'not_found_after_scan';
        item.verified = false;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throwIfAborted(signal);
      item.status = 'verify_failed';
      item.scanError = `验证入库失败：${message}`;
    }
  }
  if (batch.items.some(i => i.status === 'acquired' && i.needsScan)) return;
  enter(batch, 'done');
  touch(batch);
}

async function advanceBatch(batch, context, waitMs) {
  const deadline = Date.now() + waitMs;
  while (true) {
    throwIfAborted(context.signal);
    if (batch.phase === 'done') break;
    if (batch.phase === 'submitting') {
      await submitPhase(batch, context);
      enter(batch, batch.items.some((item) => item.status === 'waiting_acquisition')
        ? 'waiting_acquisition'
        : 'done');
      if (batch.phase !== 'done') return snapshot(batch);
      continue;
    }
    if (batch.phase === 'waiting_acquisition') {
      const done = await waitAcquisitionPhase(batch, context, deadline);
      if (!done) return snapshot(batch);
      enter(batch, batch.items.some(i => i.status === 'acquired') ? 'checking_presence' : 'done');
      touch(batch);
      continue;
    }
    if (batch.phase === 'checking_presence') {
      await presencePhase(batch, context);
      touch(batch);
      if (batch.phase !== 'done') return snapshot(batch);
      continue;
    }
    if (batch.phase === 'refreshing') {
      const ok = await refreshPhase(batch, context);
      if (!ok) break;
      return snapshot(batch);
    }
    if (batch.phase === 'waiting_mount') {
      if (!await waitMount(batch, context, deadline) || batch.phase !== 'done') return snapshot(batch);
      continue;
    }
    if (batch.phase === 'scanning') {
      const done = await scanPhase(batch, context, deadline);
      if (!done || batch.phase === 'verifying') return snapshot(batch);
      continue;
    }
    if (batch.phase === 'verifying') {
      await verifyPhase(batch, context);
      if (batch.phase === 'verifying') {
        if (Date.now() >= deadline) return snapshot(batch);
        await delayWithSignal(Math.min(pollDelay(batch), deadline - Date.now()), context.signal);
      }
      continue;
    }
    throw new Error(`未知流程阶段：${batch.phase}`);
  }
  finalizeBatch(batch);
  return snapshot(batch);
}

/** Read-only search in Mediary Scout. Never submits an acquisition. */
export async function searchXunying({ settings, secrets, query, type, signal }) {
  assertXunying(settings);
  const xunying = new XunyingClient(settings.xunyingBaseUrl, secrets.xunyingToken, {
    requestTimeoutMs: settings.requestTimeoutMs,
  });
  const warnings = [];
  let candidates = await xunying.searchWeb(query, { signal });
  if (type === 'movie' || type === 'tv') {
    candidates = candidates.filter((candidate) => candidate.type === type);
  }
  let libraryItems = [];
  let activeRuns = [];
  if (secrets.xunyingToken) {
    try {
      const [library, activity] = await Promise.all([
        xunying.library({ signal }),
        xunying.activity({ limit: 100, signal }),
      ]);
      if (!Array.isArray(library?.items) || !Array.isArray(activity?.active)) throw new Error('巡影库或活动数据格式异常');
      libraryItems = library.items;
      activeRuns = Array.isArray(activity?.active) ? activity.active : [];
    } catch (error) {
      if (signal?.aborted) throw error;
      warnings.push(`无法读取巡影库/活动：${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    warnings.push('未配置巡影 Agent API Token，无法检查是否已追踪。请先在插件设置中填写 Token。');
  }

  const enriched = candidates.map((candidate) => {
    const tracked = libraryItems.filter((entry) => Number(entry.tmdbId) === Number(candidate.tmdbId) && (entry.type === 'movie') === (candidate.type === 'movie'));
    const trackedSeasons = tracked.map((entry) => ({
      seasonNumber: entry.seasonNumber ?? null,
      status: entry.status ?? '',
      obtainedCount: entry.obtainedCount ?? 0,
      totalEpisodes: entry.totalEpisodes ?? 0,
      missingAired: Array.isArray(entry.missingAired) ? entry.missingAired : [],
      type: entry.type ?? '',
      year: entry.year ?? null,
    }));
    const active = activeRuns.filter(run => findActiveRun([run], candidate.title, run.seasonNumber, candidate.type, candidate.tmdbId));
    let seasons = [];
    if (candidate.type === 'tv') {
      if (Array.isArray(candidate.seasonNumbers) && candidate.seasonNumbers.length > 0) {
        seasons = candidate.seasonNumbers;
      } else if (candidate.seasonCount) {
        seasons = Array.from({ length: candidate.seasonCount }, (_, index) => index + 1);
      } else if (trackedSeasons.length > 0) {
        seasons = trackedSeasons.map((entry) => entry.seasonNumber).filter((value) => Number.isInteger(value));
      }
      if (candidate.seasonCount) {
        seasons = Array.from({ length: candidate.seasonCount }, (_, index) => index + 1);
      }
      seasons = [...new Set(seasons)].filter(n => n > 0).sort((a, b) => a - b);
    }
    return {
      ...candidate,
      seasons,
      tracked: warnings.length ? null : trackedSeasons.length > 0,
      trackedSeasons,
      activeRuns: active.map((run) => ({
        workflowRunId: run.workflowRunId,
        title: run.title,
        seasonNumber: run.seasonNumber,
        status: run.status,
      })),
      busy: warnings.length ? null : active.length > 0,
    };
  });
  return { query, type: type || null, candidates: enriched, warnings };
}

/**
 * Create or resume a batch. If a season cannot be determined for a TV/anime
 * item under the "ask" default, no batch is created and needs_input is returned.
 */
export async function advanceAutosave({
  settings, secrets, batchId, items, force = false, waitMs, signal,
}) {
  cleanup();
  assertFullConfig(settings, secrets);
  let batch = batchId ? restore(batchId, settings) : null;
  if (batchId && !batch) {
    throw new Error('找不到这个批次、批次已过期或配置已变化。请先核查巡影活动，勿重复提交。');
  }
  if (!batch) {
    assertFullConfig(settings, secrets);
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('请至少提供一部已确认的作品');
    }
    const prepared = [];
    for (const raw of items) {
      if (!raw || !Number.isInteger(Number(raw.tmdbId)) || !['tv', 'movie'].includes(String(raw.type || '').toLowerCase())) {
        throw new Error('每个作品都需要 tmdbId 和 type（tv 或 movie）');
      }
      const item = {
        tmdbId: Number(raw.tmdbId),
        type: String(raw.type).toLowerCase(),
        season: raw.season === undefined || raw.season === null ? null : Number(raw.season),
        seasons: Array.isArray(raw.seasons) ? raw.seasons.map(Number) : undefined,
        title: typeof raw.title === 'string' ? raw.title : '',
        year: raw.year === undefined || raw.year === null || raw.year === '' ? null : Number(raw.year),
        query: typeof raw.query === 'string' ? raw.query : '',
        seasonCount: raw.seasonCount === undefined || raw.seasonCount === null ? null : Number(raw.seasonCount),
        storageId: typeof raw.storageId === 'string' ? raw.storageId : '',
      };
      const xunying = new XunyingClient(settings.xunyingBaseUrl, secrets.xunyingToken, {
        requestTimeoutMs: settings.requestTimeoutMs,
      });
      if (item.tmdbId <= 0 || !Number.isSafeInteger(item.tmdbId)) throw new Error('无效的 TMDB ID');
      if ([item.seasonCount, item.season, ...(item.seasons || [])].some(n => n != null && (!Number.isSafeInteger(n) || n < 1 || n > 1000))) throw new Error('无效的季数');
      const resolved = await resolveSeasonsForItem(item, settings, xunying, signal);
      if (resolved.needsInput) {
        return {
          batchId: null,
          status: 'needs_input',
          phase: 'preparing',
          progress: '需要确认季数',
          summary: '',
          items: [{
            title: item.title || item.query || '未知作品',
            tmdbId: item.tmdbId,
            type: item.type,
            season: item.season,
            status: 'needs_input',
            message: resolved.message,
          }],
          warnings: [],
        };
      }
      prepared.push({
        ...item,
        seasons: resolved.seasons,
        explicitSeason: resolved.explicit,
      });
    }
    batch = createBatch(settings, prepared, force);
  } else if (items) {
    batch.warnings.push('该批次已存在，忽略重复传入的作品列表。');
  }
  if (batch.phase === 'done') { finalizeBatch(batch); return snapshot(batch); }
  if (busy.has(batch.id)) return snapshot(batch);
  const context = {
    settings,
    secrets,
    signal,
    ...makeClients(settings, secrets),
  };
  const effectiveWaitMs = Math.min(Math.max(Number(waitMs) || settings.waitMs, 1000), 500000);
  busy.add(batch.id);
  try {
    save(batch, settings);
    return await advanceBatch(batch, context, effectiveWaitMs);
  } finally {
    busy.delete(batch.id);
    save(batch, settings);
  }
}

/** Read-only connection checks used by the settings page. */
export async function testConnections({ settings, secrets, signal }) {
  const checks = [];
  let ok = true;

  const add = (name, success, message) => {
    checks.push({ name, ok: success, message });
    if (!success) ok = false;
  };

  if (!settings.nasBaseUrl) add('nas', false, '未填写飞牛 NAS 地址');
  else if (!settings.nasUsername) add('nas', false, '未填写飞牛 NAS 管理员账号');
  else if (!secrets.nasPassword) add('nas', false, '未保存飞牛 NAS 管理员密码');
  else {
    let nas;
    try {
      nas = await connectNas(settings, secrets, signal);
      const mounts = await nas.request('appcgi.mountmgr.list', {}, {
        timeoutMs: Math.max(settings.requestTimeoutMs, 15000),
        signal,
      });
      const mountList = Array.isArray(mounts?.rsp) ? mounts.rsp : [];
      for (const point of monitorPoints(settings, true).filter(p => p.enabled)) {
        const found = mountList.some(mount => normalizeFsPath(mount.mountPoint) === point.remoteMountPath);
        add('nas', found, `${found ? '找到' : '未找到'}远程挂载：${point.remoteMountPath}`);
      }
    } catch (error) {
      add('nas', false, `飞牛 NAS 登录失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      nas?.close?.();
    }
  }

  if (!settings.nasBaseUrl) add('media', false, '未填写飞牛 NAS 地址');
  else if (!secrets.nasPassword) add('media', false, '未保存飞牛 NAS 管理员密码');
  else if (!settings.nasUsername) add('media', false, '未填写飞牛 NAS 管理员账号');
  else {
    try {
      const media = new MediaClient(resolveMediaBase(settings), settings.nasUsername, secrets.nasPassword, {
        requestTimeoutMs: settings.requestTimeoutMs,
      });
      const libraries = await media.listLibraries({ signal });
      for (const point of monitorPoints(settings, true).filter(p => p.enabled)) {
        const target = `${point.remoteMountPath}/${point.xunyingRootFolder}`;
        const chosen = ['Movies', 'TV', 'Anime'].map(c => selectMediaLibrary(libraries, point, `${target}/${c}`)).find(Boolean);
        add('media', Boolean(chosen), chosen ? `飞牛影视登录成功；${target} → ${chosen.name}` : `未找到唯一对应的媒体库：${target}`);
      }
    } catch (error) {
      add('media', false, `飞牛影视登录失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (!settings.xunyingBaseUrl) add('xunying', false, '未填写巡影地址');
  else if (!secrets.xunyingToken) add('xunying', false, '未保存巡影 Agent API Token');
  else {
    try {
      const xunying = new XunyingClient(settings.xunyingBaseUrl, secrets.xunyingToken, {
        requestTimeoutMs: settings.requestTimeoutMs,
      });
      const config = await xunying.config({ signal });
      const storages = Array.isArray(config?.storages) ? config.storages : [];
      const quark = storages.find((storage) => String(storage.brand || '').toLowerCase() === 'quark');
      if (quark) add('xunying', true, `巡影 Agent API 连接成功；找到夸克存储 ${quark.id}`);
      else if (storages.length > 0) add('xunying', true, `巡影 Agent API 连接成功，但未发现夸克存储（当前 ${storages.length} 个存储）`);
      else add('xunying', false, '巡影 Agent API 连接成功，但没有已连接的网盘存储');
    } catch (error) {
      add('xunying', false, `巡影 Agent API 连接失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { ok, checks };
}
