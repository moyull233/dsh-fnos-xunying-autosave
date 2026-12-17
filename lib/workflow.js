/**
 * Search, acquisition, remote-mount refresh, media-library scanning and
 * verification for the fnOS Video x Mediary Scout auto-save plugin.
 *
 * A batch is kept in memory. A tool call advances it until the batch finishes
 * or the call's wait budget is exhausted; calling again with the same batchId
 * resumes from the stored phase. Each work/season gets its own status, while
 * the final message is grouped by work.
 */
import { randomUUID } from 'node:crypto';
import { FnosWebSocketClient, delayWithSignal } from './fnos-ws.js';
import { MediaClient, normalizeTitle, verifyTitleInLibrary } from './media-client.js';
import { XunyingClient, XunyingApiError } from './xunying-client.js';
import { resolveMediaBase } from './settings.js';

const MAX_BATCH_AGE_MS = 24 * 60 * 60 * 1000;
const batches = new Map();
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
const RUNNING_STATUSES = new Set(['queued', 'running']);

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
    return Number(entry.seasonNumber) === Number(season);
  }) || null;
}

function findActiveRun(activeRuns, title, season, type) {
  if (!Array.isArray(activeRuns)) return null;
  const wanted = normalizeTitle(title);
  if (!wanted) return null;
  return activeRuns.find((run) => {
    if (normalizeTitle(run?.title) !== wanted) return false;
    if (String(type || '').toLowerCase() === 'movie') return true;
    return Number(run?.seasonNumber) === Number(season);
  }) || null;
}

function selectMediaLibrary(libraries, settings, savePath) {
  const candidates = libraries.filter((library) => libraryCoversPath(library, savePath));
  if (settings.mediaLibraryName) {
    const named = candidates.find((library) => library.name === settings.mediaLibraryName);
    if (named) return named;
  }
  if (candidates.length > 0) {
    return candidates.sort((a, b) => {
      const lengthOf = (library) => Math.max(0, ...(Array.isArray(library.dir_list) ? library.dir_list : []).map((dir) => normalizeFsPath(dir).length));
      return lengthOf(b) - lengthOf(a);
    })[0];
  }
  if (settings.mediaLibraryName) {
    const named = libraries.find((library) => library.name === settings.mediaLibraryName);
    if (named) return named;
  }
  return null;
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
  await nas.connectAndLogin(settings.nasUsername, secrets.nasPassword, {
    timeoutMs: Math.max(settings.requestTimeoutMs, 15000),
    signal,
  });
  return nas;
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
  if (!settings.remoteMountPath) throw new Error('尚未配置夸克远程挂载路径。请打开插件设置填写。');
}

function libraryInfoFrom(item) {
  return item.libraryEntry || null;
}

function pruneBatches() {
  const now = Date.now();
  for (const [id, batch] of batches) {
    if (batch.advancing) continue;
    if (now - batch.updatedAt > MAX_BATCH_AGE_MS) batches.delete(id);
  }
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
    summary: batch.status === 'completed' ? batch.summary : '',
    pendingCount: pending.length,
    force: batch.force,
    items: batch.items.map(itemSnapshot),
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
  const list = [preferred, 'Movies', 'TV', 'Anime'].filter((value, index, array) => array.indexOf(value) === index);
  return list;
}

async function resolveActualTitlePath(nas, settings, item, signal) {
  const root = `${settings.remoteMountPath}/${settings.xunyingRootFolder}`;
  for (const category of categoryListFor(item)) {
    let entries;
    try {
      entries = await nas.fileList(`${root}/${category}`, { timeoutMs: settings.requestTimeoutMs, signal });
    } catch {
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
    } catch {
      seasonEntries = [];
    }
    const seasonName = `Season ${String(item.season).padStart(2, '0')}`;
    const seasonEntry = seasonEntries.find((entry) => entry?.dir && entry.name === seasonName);
    item.titleFolderPath = titlePath;
    item.savePath = seasonEntry ? `${titlePath}/${seasonEntry.name}` : titlePath;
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
  if (mode === 'ask') {
    return { needsInput: true, message: '请先让用户确认要获取哪一季（或哪些季），再带上 season 或 seasons 直接提交。' };
  }
  if (mode === 'first') return { seasons: [1], explicit: false };
  const count = Number(item.seasonCount);
  if (Number.isInteger(count) && count > 0) {
    return { seasons: Array.from({ length: count }, (_, index) => index + 1), explicit: false };
  }
  const query = item.query || item.title;
  if (query) {
    try {
      const candidates = await xunying.searchWeb(query, { signal });
      const candidate = candidates.find((entry) => Number(entry.tmdbId) === Number(item.tmdbId));
      if (candidate) {
        const fromAction = Array.isArray(candidate.seasonNumbers) && candidate.seasonNumbers.length > 0
          ? candidate.seasonNumbers
          : candidate.seasonCount
            ? Array.from({ length: candidate.seasonCount }, (_, index) => index + 1)
            : [];
        if (fromAction.length > 0) return { seasons: fromAction, explicit: false };
      }
    } catch {
      // fall through to the explicit needs-input answer
    }
  }
  return { needsInput: true, message: `无法确定《${item.title || query || '该作品'}》要获取哪些季，请让用户指定季数。` };
}

function createBatch(settings, items, force) {
  const batchId = `batch_${Date.now()}_${randomUUID().slice(0, 8)}`;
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
  batches.set(batchId, batch);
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
  const libraryItems = Array.isArray(library?.items) ? library.items : [];
  const activeRuns = Array.isArray(activity?.active) ? activity.active : [];
  const storages = Array.isArray(config?.storages) ? config.storages : [];
  const defaultStorageId = settings.xunyingStorageId
    || storages.find((storage) => String(storage.brand || '').toLowerCase() === 'quark')?.id
    || storages[0]?.id
    || null;

  for (const item of pending) {
    const tracked = findTrackedEntry(libraryItems, item.tmdbId, item.type, item.season);
    if (tracked) {
      item.libraryEntry = tracked;
      item.title = item.title || tracked.title;
      item.year = item.year ?? tracked.year;
      item.resultKind = 'already_tracked';
      const active = findActiveRun(activeRuns, tracked.title, item.season, item.type);
      if (active) {
        item.workflowRunId = active.workflowRunId;
        item.status = 'waiting_acquisition';
        item.existingRun = true;
      } else {
        item.status = 'acquired';
      }
      continue;
    }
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
        item.workflowRunId = result.workflowRunId || null;
        item.title = item.title || result.matched?.title || '';
        item.year = item.year ?? result.matched?.year ?? null;
        item.status = 'waiting_acquisition';
      } else if (result?.status === 'already_tracked') {
        item.resultKind = 'already_tracked';
        item.title = item.title || result.matched?.title || '';
        const active = findActiveRun(activeRuns, item.title, item.season, item.type);
        if (active) {
          item.workflowRunId = active.workflowRunId;
          item.status = 'waiting_acquisition';
          item.existingRun = true;
        } else {
          item.status = 'acquired';
        }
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
      if (isFatalXunyingError(error)) throw error;
      item.status = 'error';
      item.error = error instanceof Error ? error.message : String(error);
    }
  }

  // If an already-tracked work has an active run that was not in the snapshot
  // taken before submission, pick it up now.
  try {
    const activityAfter = await xunying.activity({ limit: 100, signal });
    const activeAfter = Array.isArray(activityAfter?.active) ? activityAfter.active : [];
    for (const item of batch.items) {
      if (item.status !== 'acquired' || item.resultKind !== 'already_tracked') continue;
      const active = findActiveRun(activeAfter, displayTitle(item), item.season, item.type);
      if (active) {
        item.workflowRunId = active.workflowRunId;
        item.status = 'waiting_acquisition';
        item.existingRun = true;
      }
    }
  } catch (error) {
    if (isFatalXunyingError(error)) throw error;
    batch.warnings.push(`提交后读取巡影活动失败：${error instanceof Error ? error.message : String(error)}`);
  }
  touch(batch);
}

async function waitAcquisitionPhase(batch, context, deadline) {
  const { xunying, signal } = context;
  if (!batch.items.some((item) => item.status === 'waiting_acquisition')) return true;
  const pollMs = 2000;
  let lastActivity = null;
  while (true) {
    throwIfAborted(signal);
    try {
      lastActivity = await xunying.activity({ limit: 100, signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (isFatalXunyingError(error)) throw error;
      batch.warnings.push(`读取巡影活动失败：${error instanceof Error ? error.message : String(error)}`);
      if (Date.now() >= deadline) return false;
      await delayWithSignal(pollMs, signal);
      continue;
    }
    const active = Array.isArray(lastActivity?.active) ? lastActivity.active : [];
    const recent = Array.isArray(lastActivity?.recent) ? lastActivity.recent : [];
    for (const item of batch.items) {
      if (item.status !== 'waiting_acquisition') continue;
      let notification = null;
      if (item.workflowRunId) {
        notification = recent.find((entry) => String(entry.id) === `notification_${item.workflowRunId}`)
          || recent.find((entry) => String(entry.id).includes(item.workflowRunId))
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
        } else {
          item.status = 'acquired';
          item.resultKind = item.resultKind || 'requested';
          item.acquiredAt = Date.now();
        }
        continue;
      }
      const activeRun = item.workflowRunId
        ? active.find((run) => run.workflowRunId === item.workflowRunId)
        : null;
      if (!item.workflowRunId) {
        const fallback = findActiveRun(active, displayTitle(item), item.season, item.type);
        if (fallback) {
          item.workflowRunId = fallback.workflowRunId;
          item.existingRun = true;
        } else {
          // No run ever existed for this already-tracked entry.
          item.status = 'acquired';
          item.resultKind = item.resultKind || 'already_tracked';
          continue;
        }
      } else if (!activeRun) {
        item.awaitingSince = item.awaitingSince || Date.now();
        if (Date.now() - item.awaitingSince > 30000) {
          item.message = '巡影任务尚未显示进度';
        }
      }
    }
    if (!batch.items.some((item) => item.status === 'waiting_acquisition')) return true;
    if (Date.now() >= deadline) return false;
    await delayWithSignal(pollMs, signal);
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
    batch.phase = 'done';
    touch(batch);
    return;
  }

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
    const category = categoryFor(item);
    const year = itemYear(item);
    const folderTitle = `${item.title} (${year ?? '—'}) {tmdb-${item.tmdbId}}`;
    const titleFolder = `${settings.remoteMountPath}/${settings.xunyingRootFolder}/${category}/${folderTitle}`;
    const seasonFolder = item.type === 'movie' ? '' : `Season ${String(item.season).padStart(2, '0')}`;
    item.savePath = seasonFolder ? `${titleFolder}/${seasonFolder}` : titleFolder;
    const library = selectMediaLibrary(mediaLibraries, settings, item.savePath);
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
    if (presence.present && !batch.force) {
      item.status = 'already_present';
      item.verified = true;
      item.episodeCount = presence.episodeCount;
    } else {
      item.needsScan = true;
    }
  }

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
  batch.phase = batch.libraries.length > 0 ? 'refreshing' : 'done';
  touch(batch);
}

async function refreshPhase(batch, context) {
  const { settings, secrets, signal } = context;
  let nas;
  try {
    nas = await connectNas(settings, secrets, signal);
    const response = await nas.request('appcgi.mountmgr.cache.refresh', {
      data: { dir: settings.remoteMountPath },
    }, { timeoutMs: Math.max(settings.requestTimeoutMs, 15000), signal });
    if (response?.result === 'fail') {
      throw new Error(String(response.errmsg || '飞牛远程挂载刷新失败'));
    }
    batch.refresh = { done: true, ok: true, error: '' };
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
    batch.phase = 'done';
    touch(batch);
    return false;
  }

  // Resolve the actual title/season directory after the refresh. This is
  // informational and never blocks scanning or verification.
  try {
    for (const item of batch.items) {
      if (!['acquired', 'already_present'].includes(item.status)) continue;
      try {
        const found = await resolveActualTitlePath(nas, settings, item, signal);
        if (!found) item.message = item.message || '未在挂载目录中找到作品文件夹';
      } catch (error) {
        batch.warnings.push(`读取作品文件夹失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    nas.close();
  }
  batch.phase = 'scanning';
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
          const result = await media.scanLibrary(library.guid, { signal });
          library.scanStarted = true;
          library.startedAt = Date.now();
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

    while (!library.scanDone && !library.scanFailed) {
      throwIfAborted(signal);
      let tasks;
      try {
        tasks = await media.runningTasks({ signal });
      } catch (error) {
        if (signal?.aborted) throw error;
        batch.warnings.push(`读取扫盘任务失败：${error instanceof Error ? error.message : String(error)}`);
        if (Date.now() >= deadline) return false;
        await delayWithSignal(settings.scanPollIntervalMs, signal);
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
          if (current && library.lastUpdateTime !== null && current.last_update_time !== library.lastUpdateTime) {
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
      await delayWithSignal(settings.scanPollIntervalMs, signal);
    }
    if (library.scanFailed) {
      for (const item of batch.items) {
        if (item.status === 'acquired' && item.libraryGuid === library.guid) {
          item.status = 'scan_failed';
          item.scanError = library.scanError || '扫盘失败';
        }
      }
    }
  }
  batch.phase = 'verifying';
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
        title: displayTitle(item),
        year: itemYear(item),
        type: itemMediaType(item),
        season: item.type === 'movie' ? null : item.season,
        signal,
      });
      item.mediaPresence = presence;
      if (presence.present) {
        item.status = 'verified';
        item.verified = true;
        item.episodeCount = presence.episodeCount;
      } else {
        item.status = 'not_found_after_scan';
        item.verified = false;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      item.status = 'verify_failed';
      item.scanError = `验证入库失败：${message}`;
    }
  }
  batch.phase = 'done';
  touch(batch);
}

async function advanceBatch(batch, context, waitMs) {
  const deadline = Date.now() + waitMs;
  while (true) {
    throwIfAborted(context.signal);
    if (batch.phase === 'done') break;
    if (batch.phase === 'submitting') {
      await submitPhase(batch, context);
      batch.phase = batch.items.some((item) => item.status === 'waiting_acquisition')
        ? 'waiting_acquisition'
        : 'checking_presence';
      touch(batch);
      continue;
    }
    if (batch.phase === 'waiting_acquisition') {
      const done = await waitAcquisitionPhase(batch, context, deadline);
      if (!done) return snapshot(batch);
      batch.phase = 'checking_presence';
      touch(batch);
      continue;
    }
    if (batch.phase === 'checking_presence') {
      await presencePhase(batch, context);
      touch(batch);
      continue;
    }
    if (batch.phase === 'refreshing') {
      const ok = await refreshPhase(batch, context);
      if (!ok) break;
      continue;
    }
    if (batch.phase === 'scanning') {
      const done = await scanPhase(batch, context, deadline);
      if (!done) return snapshot(batch);
      continue;
    }
    if (batch.phase === 'verifying') {
      await verifyPhase(batch, context);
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
      libraryItems = Array.isArray(library?.items) ? library.items : [];
      activeRuns = Array.isArray(activity?.active) ? activity.active : [];
    } catch (error) {
      if (signal?.aborted) throw error;
      warnings.push(`无法读取巡影库/活动：${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    warnings.push('未配置巡影 Agent API Token，无法检查是否已追踪。请先在插件设置中填写 Token。');
  }

  const enriched = candidates.map((candidate) => {
    const tracked = libraryItems.filter((entry) => Number(entry.tmdbId) === Number(candidate.tmdbId));
    const trackedSeasons = tracked.map((entry) => ({
      seasonNumber: entry.seasonNumber ?? null,
      status: entry.status ?? '',
      obtainedCount: entry.obtainedCount ?? 0,
      totalEpisodes: entry.totalEpisodes ?? 0,
      missingAired: Array.isArray(entry.missingAired) ? entry.missingAired : [],
      type: entry.type ?? '',
      year: entry.year ?? null,
    }));
    const active = activeRuns.filter((run) => normalizeTitle(run?.title) === normalizeTitle(candidate.title));
    let seasons = [];
    if (candidate.type === 'tv') {
      if (Array.isArray(candidate.seasonNumbers) && candidate.seasonNumbers.length > 0) {
        seasons = candidate.seasonNumbers;
      } else if (candidate.seasonCount) {
        seasons = Array.from({ length: candidate.seasonCount }, (_, index) => index + 1);
      } else if (trackedSeasons.length > 0) {
        seasons = trackedSeasons.map((entry) => entry.seasonNumber).filter((value) => Number.isInteger(value));
      }
      seasons = [...new Set(seasons)].sort((a, b) => a - b);
    }
    return {
      ...candidate,
      seasons,
      tracked: trackedSeasons.length > 0,
      trackedSeasons,
      activeRuns: active.map((run) => ({
        workflowRunId: run.workflowRunId,
        title: run.title,
        seasonNumber: run.seasonNumber,
        status: run.status,
      })),
      busy: active.length > 0,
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
  pruneBatches();
  let batch = batchId ? batches.get(batchId) : null;
  if (batchId && !batch && !Array.isArray(items)) {
    throw new Error('找不到这个批次，可能插件进程已重启。请重新提供作品信息开始新的批次。');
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
  if (batch.advancing) return snapshot(batch);
  batch.advancing = true;
  const context = {
    settings,
    secrets,
    signal,
    ...makeClients(settings, secrets),
  };
  const effectiveWaitMs = Math.min(Math.max(Number(waitMs) || settings.waitMs, 1000), 500000);
  try {
    return await advanceBatch(batch, context, effectiveWaitMs);
  } finally {
    batch.advancing = false;
    touch(batch);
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
      const target = normalizeFsPath(settings.remoteMountPath);
      const found = mountList.find((mount) => normalizeFsPath(`/${mount.mountPoint || ''}`) === target);
      if (found) add('nas', true, `飞牛 NAS 登录成功，管理员账号可用；找到远程挂载「${found.comment || found.name || settings.remoteMountPath}」`);
      else add('nas', true, `飞牛 NAS 登录成功，但没有在远程挂载列表中找到 ${settings.remoteMountPath || '（未填写路径）'}`);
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
      const target = settings.remoteMountPath;
      const matched = libraries.filter((library) => libraryCoversPath(library, target));
      const chosen = settings.mediaLibraryName
        ? matched.find((library) => library.name === settings.mediaLibraryName) || libraries.find((library) => library.name === settings.mediaLibraryName)
        : matched[0];
      if (chosen) add('media', true, `飞牛影视登录成功；媒体库「${chosen.name}」已对应 ${target || '配置的路径'}`);
      else add('media', false, `飞牛影视登录成功，但没有找到对应 ${target || settings.remoteMountPath || '远程挂载路径'} 的媒体库`);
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
