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
  if (Array.isArray(candidate.seasons) && candidate.seasons.length > 0) {
    return `，季数：${candidate.seasons.map((value) => `第 ${value} 季`).join('、')}`;
  }
  if (candidate.seasonCount) return `，共 ${candidate.seasonCount} 季`;
  return '';
}

function trackedSummary(candidate) {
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
    const busy = candidate.busy ? '，有正在运行的获取任务' : '';
    return `${index + 1}. 《${candidate.title}》（${candidate.year ?? '年份未知'} · ${typeLabel(candidate.type)}） tmdbId=${candidate.tmdbId}${seasonSummary(candidate)}${candidate.tracked ? `；${trackedSummary(candidate)}` : ''}${busy}`;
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
      lines.push('只有一个候选时可以直接用这个候选调用 fnos_xunying_autosave。');
    }
  }
  if (warnings.length > 0) lines.push(`提示：${warnings.join('；')}`);
  return textBlock(lines.join('\n'));
}

function autosaveRender(_args, value) {
  if (value?.status === 'completed') {
    return textBlock(value.summary || '已完成。');
  }
  if (value?.status === 'needs_input') {
    const lines = [];
    lines.push('需要用户确认后才能继续：');
    if (value.summary) lines.push(value.summary);
    for (const item of Array.isArray(value.items) ? value.items : []) {
      if (item.message) lines.push(`- 《${item.title || '未知作品'}》：${item.message}`);
      if (Array.isArray(item.candidates) && item.candidates.length > 0) {
        lines.push(candidateLines(item.candidates));
      }
    }
    if (value.batchId) {
      lines.push(`用户确认后，用相同 batchId「${value.batchId}」和确定的信息再次调用 fnos_xunying_autosave。`);
    } else {
      lines.push('用户确认后，带上选定作品的 tmdbId、type 和季数再次调用 fnos_xunying_autosave。');
    }
    return textBlock(lines.join('\n'));
  }
  const lines = [];
  lines.push(`仍在处理中（${value?.progress || value?.phase || '进行中'}）。`);
  lines.push(`请用相同 batchId「${value?.batchId || ''}」再次调用 fnos_xunying_autosave 继续等待，直到 status=completed。`);
  lines.push('在 status=completed 之前不要把这句当作最终通知发给用户。');
  const pending = (Array.isArray(value?.items) ? value.items : []).filter((item) => !['verified', 'already_present', 'acquisition_failed', 'reserved', 'refresh_failed', 'scan_failed', 'verify_failed', 'not_found_after_scan', 'needs_selection', 'error'].includes(item.status));
  if (pending.length > 0) {
    lines.push(`当前仍待处理：${pending.map((item) => `《${item.title}》${item.status === 'waiting_acquisition' ? '等待巡影' : item.status === 'acquired' ? '等待刷新/扫盘' : item.status}`).join('；')}`);
  }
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
    description: '把已确认的影视作品提交到巡影获取，并自动等待入库、刷新飞牛远程挂载、扫描飞牛影视媒体库、验证入库。首次调用传 items；若返回 status=in_progress，带上相同 batchId 再次调用继续等待，直到 status=completed 后把返回的 summary 作为一条汇总通知发给用户。需要用户先确认候选；有歧义时不要猜。',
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
