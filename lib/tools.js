/**
 * Model-facing tools. The plugin exposes two tools:
 *   - fnos_xunying_search: read-only search and tracking lookup
 *   - fnos_xunying_autosave: submit, wait, refresh, scan and verify a batch
 */
import { readSettings } from './settings.js';
import { readSecrets } from './secrets.js';
import { advanceAutosave, searchXunying } from './workflow.js';

function textBlock(text) {
  return [{ type: 'text', text: String(text) }];
}

function lossless(value) {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
}

function typeLabel(type) {
  return type === 'movie' ? '电影' : '剧集';
}

function seasonSummary(candidate) {
  if (candidate.type === 'movie') return '';
  if (candidate.seasonCount) return `，共 ${candidate.seasonCount} 季`;
  const known = candidate.seasons?.map(n => `第 ${n} 季`).join('、');
  return `，总季数未知${known ? `，已知：${known}` : ''}`;
}

function trackedSummary(candidate) {
  if (candidate.tracked == null) return '追踪状态未知';
  if (!Array.isArray(candidate.trackedSeasons) || candidate.trackedSeasons.length === 0) return '未在巡影追踪';
  const parts = candidate.trackedSeasons.map((entry) => {
    const season = entry.seasonNumber ? `第 ${entry.seasonNumber} 季` : '';
    const status = entry.status === 'completed' ? '已完成' : entry.status === 'active' ? '追更中' : (entry.status || '已追踪');
    const progress = entry.totalEpisodes
      ? `（${entry.obtainedCount ?? 0}/${entry.totalEpisodes}）`
      : '';
    return `${season}${status}${progress}`;
  });
  return `已追踪：${parts.join('；')}`;
}

function candidateLines(candidates) {
  return candidates.map((candidate, index) => {
    const busy = candidate.busy == null ? '，活动状态未知' : candidate.busy ? '，有正在运行的获取任务' : '，无活动任务';
    return `${index + 1}. 《${candidate.title}》（${candidate.year ?? '年份未知'} · ${typeLabel(candidate.type)}） tmdbId=${candidate.tmdbId}${seasonSummary(candidate)}；${trackedSummary(candidate)}${busy}`;
  }).join('\n');
}

function searchRender(_args, value) {
  const candidates = Array.isArray(value?.candidates) ? value.candidates : [];
  const warnings = Array.isArray(value?.warnings) ? value.warnings : [];
  const lines = [];
  if (candidates.length === 0) {
    lines.push(`巡影没有搜到「${value?.query ?? ''}」的匹配结果。可以换一个更准确的名字，或提供年份。`);
  } else {
    lines.push(`巡影搜索「${value?.query ?? ''}」找到 ${candidates.length} 个候选：`);
    lines.push(candidateLines(candidates));
    if (candidates.length > 1) {
      lines.push('有多个候选时请先让用户选择，不要猜；用户选定后再用 tmdbId 调用 fnos_xunying_autosave。');
    } else {
      lines.push('用户确认候选和季数后再提交；总季数未知时不要把已知季视为全季。');
    }
  }
  if (warnings.length > 0) lines.push(`提示：${warnings.join('；')}`);
  return textBlock(lines.join('\n'));
}

const stages = { submitting: '提交检查', waiting_acquisition: '巡影监控', checking_presence: '检查入库', refreshing: '挂载刷新', waiting_mount: '等待目录', scanning: '扫库', verifying: '验证', done: '结束' };
const outcomes = { verified: '验证通过', already_present: '已在库', acquisition_failed: '获取失败', reserved: '已预定', refresh_failed: '刷新失败', scan_failed: '扫库失败', verify_failed: '验证失败', not_found_after_scan: '未找到本地媒体', needs_selection: '待选择', error: '处理失败' };

function autosaveRender(_args, value) {
  const lines = [`status=${value.status} · ${value.progress || value.phase}`];
  if (value.batchId) lines.push(`batchId=${value.batchId}`);
  if (value.history?.length) lines.push(`阶段：${value.history.map(h => stages[h.phase] || h.phase).join(' → ')}`);
  if (value.refresh?.requested || value.refresh?.done) {
    lines.push(value.refresh.done ? value.refresh.ok ? '挂载刷新后目录已可见' : '挂载刷新或目录检查失败' : '已请求刷新挂载，等待目录可见');
  }
  for (const l of value.scans || []) {
    const state = l.scanFailed ? '扫库失败' : l.scanDone ? '扫库已结束' : l.scanStarted ? l.scanExisting ? '已接管现有扫库任务' : '已请求扫库，等待结束' : '等待发起扫库';
    lines.push(`${l.name || l.guid}：${state}${l.startedAt ? `，开始 ${new Date(l.startedAt).toISOString()}` : ''}${l.finishedAt ? `，结束 ${new Date(l.finishedAt).toISOString()}` : ''}`);
  }
  for (const i of value.items || []) {
    const details = [outcomes[i.status] || (i.status === 'acquired' && value.phase === 'waiting_acquisition' ? '巡影已获取，等待其他季' : i.progress),
      i.workflowRunId && `巡影任务 ${i.workflowRunId}`, i.notificationKind, i.mountReady === true ? '目录已可见' : i.mountReady === false ? '目录尚未就绪' : '',
      i.episodeCount != null && `本地 ${i.episodeCount} 集`, i.message, i.failureReason, i.refreshError, i.scanError, i.error];
    lines.push(`《${i.title}》${i.season ? `第 ${i.season} 季` : ''}：${details.filter(Boolean).join('；')}`);
    if (i.candidates?.length) lines.push(candidateLines(i.candidates));
  }
  if (value.warnings?.length) lines.push(`提示：${value.warnings.join('；')}`);
  if (value.summary) lines.push(`汇总：${value.summary}`);
  if (value.status === 'needs_input') lines.push('请用户确认后仅为待选择的作品新建批次。');
  if (value.status === 'in_progress') lines.push('用相同 batchId 继续调用 fnos_xunying_autosave，不重复提交 items。');
  return textBlock(lines.join('\n'));
}

function validateItem(item) {
  if (!item || typeof item !== 'object') throw new Error('items 里的每个作品都必须是对象');
  const tmdbId = Number(item.tmdbId);
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) throw new Error('作品缺少有效的 tmdbId');
  const type = String(item.type || '').toLowerCase();
  if (type !== 'tv' && type !== 'movie') throw new Error('作品 type 必须是 tv 或 movie');
  const normalized = {
    tmdbId,
    type,
    title: typeof item.title === 'string' ? item.title : '',
    year: item.year === undefined || item.year === null || item.year === '' ? null : Number(item.year),
    query: typeof item.query === 'string' ? item.query : '',
    seasonCount: item.seasonCount === undefined || item.seasonCount === null ? null : Number(item.seasonCount),
    storageId: typeof item.storageId === 'string' ? item.storageId : '',
  };
  if (item.season !== undefined && item.season !== null) {
    normalized.season = Number(item.season);
    if (!Number.isInteger(normalized.season) || normalized.season <= 0) throw new Error('season 必须是正整数');
  }
  if (Array.isArray(item.seasons)) {
    normalized.seasons = item.seasons.map(Number);
    if (normalized.seasons.some((value) => !Number.isInteger(value) || value <= 0)) {
      throw new Error('seasons 必须是正整数数组');
    }
  }
  return normalized;
}

export function createModelTools(scope) {
  const credentials = scope.credentials;
  const settingsFromDisk = () => readSettings();

  const searchTool = {
    name: 'fnos_xunying_search',
    description: '在巡影（Mediary Scout）搜索影视作品，只读、不提交获取。返回候选的标题、年份、类型、tmdbId、季数，以及是否已在巡影追踪或有正在运行的获取任务。用它在提交前确认片名和候选；有多个候选时先让用户选择。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要搜索的作品名，例如“某部作品”' },
        type: { type: 'string', enum: ['tv', 'movie'], description: '可选；只保留剧集或电影候选' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: searchRender,
    },
    timeoutMs: 60000,
    host: 'independent',
    async execute(args, exec) {
      if (typeof args?.query !== 'string' || !args.query.trim()) throw new Error('query 不能为空');
      const settings = settingsFromDisk();
      const secrets = await readSecrets(credentials);
      return lossless(await searchXunying({
        settings,
        secrets,
        query: args.query.trim(),
        type: args.type === 'tv' || args.type === 'movie' ? args.type : undefined,
        signal: exec.signal,
      }));
    },
  };

  const autosaveTool = {
    name: 'fnos_xunying_autosave',
    description: '把已确认的影视作品提交到巡影获取，并逐季展示巡影监控和目录等待进度、刷新飞牛远程挂载、扫描飞牛影视媒体库、验证入库。首次调用传 items；若返回 status=in_progress，带上相同 batchId 再次调用继续等待，直到 status=completed 后把返回的 summary 作为一条汇总通知发给用户。需要用户先确认候选；有歧义时不要猜。',
    parameters: {
      type: 'object',
      properties: {
        batchId: { type: 'string', description: '续跑已有批次时传入；首次调用不要传' },
        items: {
          type: 'array',
          description: '已确认的作品列表；首次调用必须提供',
          items: {
            type: 'object',
            properties: {
              tmdbId: { type: 'integer', description: 'fnos_xunying_search 返回的 tmdbId' },
              type: { type: 'string', enum: ['tv', 'movie'], description: '作品类型；动漫/剧集用 tv，电影用 movie' },
              title: { type: 'string', description: '候选标题，用于显示和查找文件夹' },
              year: { type: 'integer', description: '候选年份' },
              query: { type: 'string', description: '原始搜索词，用于提示和兜底' },
              season: { type: 'integer', description: '只获取某一季时提供（从 1 开始）' },
              seasons: { type: 'array', items: { type: 'integer' }, description: '要获取的多季列表；从 1 开始' },
              seasonCount: { type: 'integer', description: '候选的总季数（搜索结果里提供）' },
              storageId: { type: 'string', description: '可选；巡影的网盘存储 ID，通常不用传' },
            },
            required: ['tmdbId', 'type'],
            additionalProperties: false,
          },
        },
        force: { type: 'boolean', description: '即使作品已在飞牛影视中，也强制刷新挂载并重新扫盘' },
        waitMs: { type: 'number', description: '本次调用最多等待的毫秒数；不传使用插件设置' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: autosaveRender,
    },
    timeoutMs: 600000,
    host: 'independent',
    async execute(args, exec) {
      if (!args || typeof args !== 'object') throw new Error('参数格式无效');
      if (!args.batchId && (!Array.isArray(args.items) || args.items.length === 0)) {
        throw new Error('首次调用必须提供 items；续跑请提供 batchId');
      }
      const settings = settingsFromDisk();
      const secrets = await readSecrets(credentials);
      const items = Array.isArray(args.items) ? args.items.map(validateItem) : undefined;
      return lossless(await advanceAutosave({
        settings,
        secrets,
        batchId: typeof args.batchId === 'string' ? args.batchId : undefined,
        items,
        force: args.force === true,
        waitMs: args.waitMs === undefined ? undefined : Number(args.waitMs),
        signal: exec.signal,
      }));
    },
  };

  return [searchTool, autosaveTool];
}
