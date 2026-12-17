/**
 * Host half of the 飞牛影视巡影自动转存扩展 bundle.
 *
 * The plugin registers:
 * - same-origin settings/test routes on DSH's web server
 * - two model-facing tools (search and auto-save)
 * - one bundled skill
 *
 * The browser half (settings page) is a separate client module.
 */
import { registerSettingsRoutes } from './lib/host-routes.js';
import { createModelTools } from './lib/tools.js';
import { registerSkillProvider } from './lib/skill.js';

export const name = 'dsh-fnos-xunying-autosave';

function withEffect(scope, callback, label) {
  if (typeof scope?.effect === 'function') return scope.effect(callback, label);
  return callback();
}

export function apply(ctx) {
  if (typeof ctx?.inject !== 'function') return;

  ctx.inject(['webServer', 'credentials'], (scope) => {
    withEffect(
      scope,
      () => registerSettingsRoutes(scope.webServer, scope.credentials),
      'fnos-xunying-autosave: settings routes',
    );
  });

  ctx.inject(['tools', 'credentials'], (scope) => {
    const tools = createModelTools(scope);
    for (const tool of tools) {
      withEffect(
        scope,
        () => scope.tools.register(tool),
        `fnos-xunying-autosave: tool ${tool.name}`,
      );
    }
  });

  ctx.inject(['skills'], (scope) => {
    withEffect(
      scope,
      () => registerSkillProvider(scope),
      'fnos-xunying-autosave: skill',
    );
  });
}
