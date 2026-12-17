/** Bundled skill provider for the auto-save workflow. */
import { readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL_NAME = 'fnos-xunying-autosave';
const PROVIDER = 'dsh-fnos-xunying-autosave';
const SKILL_ROOT = fileURLToPath(new URL('../skill/', import.meta.url));
const SKILL_PATH = join(SKILL_ROOT, 'SKILL.md');

function parseSkill(raw, path) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw);
  if (frontmatter?.[1] === undefined) throw new Error(`${path} has no YAML frontmatter`);
  const descriptionMatch = /\bdescription:\s*"(.*)"/u.exec(frontmatter[1]);
  const description = descriptionMatch?.[1];
  if (typeof description !== 'string' || description.length === 0) {
    throw new Error(`${path} has no description`);
  }
  return { description, content: raw.slice(frontmatter[0].length).trim() };
}

async function readSkill(signal) {
  const raw = await readFile(SKILL_PATH, { encoding: 'utf8', signal });
  return parseSkill(raw, SKILL_PATH);
}

export function registerSkillProvider(scope) {
  const resourceBase = {
    kind: 'directory',
    path: SKILL_ROOT.split(sep).join('/'),
  };
  return scope.skills.registerProvider((control) => ({
    name: PROVIDER,
    async list(options) {
      try {
        const skill = await readSkill(options.signal);
        return {
          candidates: [{
            name: SKILL_NAME,
            description: skill.description,
            invocation: { modelInvocable: true, userInvocable: true },
            provider: PROVIDER,
            source: 'bundled',
            rank: 600,
            resourceBase,
            locator: SKILL_PATH,
            path: SKILL_PATH,
          }],
          complete: true,
        };
      } catch (error) {
        if (options.signal?.aborted === true) throw error;
        scope.logger?.warn?.(`${PROVIDER}: skill is unavailable: ${String(error)}`);
        control.invalidate?.();
        return { candidates: [], complete: false };
      }
    },
    async get(candidate, options) {
      const { rank: _rank, locator: _locator, ...summary } = candidate;
      return { ...summary, ...(await readSkill(options.signal)) };
    },
  }));
}
