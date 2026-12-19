import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { dshHome } from './settings.js';

const valid = /^batch_[0-9]+_[0-9a-f]{32}$/;
export const ttl = 86400000;
const root = () => join(dshHome(), 'fnos-xunying-autosave', 'batches');
function scope(s) {
  return createHash('sha256').update(JSON.stringify([dshHome(), s.nasBaseUrl, s.mediaBaseUrl, s.nasUsername,
    s.xunyingBaseUrl, s.xunyingStorageId, s.remoteMountPath, s.xunyingRootFolder, s.mediaLibraryName, ...(s.monitorPoints?.[0]?.platform || s.monitorPoints?.length > 1 || (s.monitorPoints?.[0]?.storageId || '') !== (s.xunyingStorageId || '') ? [s.monitorPoints] : [])])).digest('hex');
}
export function restore(id, settings) {
  if (!valid.test(id)) return null;
  let data;
  try { data = JSON.parse(readFileSync(join(root(), id), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (data.schema !== 1 || data.scope !== scope(settings) || data.batch?.id !== id
    || !Number.isFinite(data.batch.updatedAt) || Date.now() - data.batch.updatedAt > ttl) return null;
  return data.batch;
}
export function save(batch, settings) {
  if (!valid.test(batch.id)) throw new Error('无效批次编号');
  mkdirSync(root(), { recursive: true, mode: 0o700 });
  const temp = join(root(), `${batch.id}.${randomUUID()}.tmp`);
  // Never serialize clients, settings, credentials, raw API payloads or error bodies.
  const items = batch.items.map(i => {
    const { tmdbId, type, season, title, year, seasonCount, explicitSeason, storageId, status, libraryGuid,
      libraryName, savePath, needsScan, groupSize, workflowRunId, existingRun, resultKind, awaitingSince,
      failureKind, mountReady, episodeCount, pointIndex, query } = i;
    return { tmdbId, type, season, title, year, seasonCount, explicitSeason, storageId, status, libraryGuid,
      libraryName, savePath, needsScan, groupSize, workflowRunId, existingRun, resultKind, awaitingSince,
      failureKind, mountReady, episodeCount, pointIndex, query, notification: i.notification && { kind: i.notification.kind },
      libraryEntry: i.libraryEntry && { type: i.libraryEntry.type, title: i.libraryEntry.title, year: i.libraryEntry.year } };
  });
  const { id, phase, phaseStarted, history, status, force, createdAt, mountStarted, activityPolled, polls } = batch;
  const libraries = batch.libraries.map(l => ({ ...l, scanError: '' }));
  const state = { id, phase, phaseStarted, history, status, force, createdAt, mountStarted, activityPolled, polls,
    updatedAt: Date.now(), items, libraries, warnings: [], refresh: { ...batch.refresh, error: '' } };
  writeFileSync(temp, JSON.stringify({ schema: 1, scope: scope(settings), batch: state }), { flag: 'wx', mode: 0o600, flush: true });
  renameSync(temp, join(root(), id));
}
export function cleanup() {
  try {
    for (const name of readdirSync(root())) {
      if (!valid.test(name) && !/^batch_[0-9]+_[0-9a-f]{32}\.[0-9a-f-]+\.tmp$/.test(name)) continue;
      const path = join(root(), name);
      if (Date.now() - statSync(path).mtimeMs > ttl) unlinkSync(path);
    }
  } catch { /* best effort; restore enforces expiry independently */ }
}
