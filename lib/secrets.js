/**
 * Secret storage through DeepSeek Harness credential records.
 *
 * Two api-key records keep the NAS password and the Mediary Scout Agent API
 * token separate. Values are never returned in settings responses, logs, or
 * tool results; only their configured state is reported.
 */
export const OWNER = 'dsh-fnos-xunying-autosave';
export const NAS_PASSWORD_KEY = `${OWNER}/nas-password`;
export const XUNYING_TOKEN_KEY = `${OWNER}/xunying-token`;

function keyOf(record) {
  if (!record || typeof record !== 'object') return '';
  if (record.kind === 'api-key') return typeof record.key === 'string' ? record.key : '';
  return '';
}

async function readRecord(credentials, key) {
  if (!credentials || typeof credentials.readRecord !== 'function') return undefined;
  try {
    return await credentials.readRecord(key);
  } catch {
    return undefined;
  }
}

export async function readSecrets(credentials) {
  const [nasRecord, xyRecord] = await Promise.all([
    readRecord(credentials, NAS_PASSWORD_KEY),
    readRecord(credentials, XUNYING_TOKEN_KEY),
  ]);
  return {
    nasPassword: keyOf(nasRecord).trim(),
    xunyingToken: keyOf(xyRecord).trim(),
  };
}

export async function secretStatus(credentials) {
  const secrets = await readSecrets(credentials);
  return {
    nasPassword: { configured: Boolean(secrets.nasPassword) },
    xunyingToken: { configured: Boolean(secrets.xunyingToken) },
  };
}

/**
 * Save only non-empty new values. A blank field means "keep the existing value".
 * Returning false means the credential service did not accept the write.
 */
export async function saveSecrets(credentials, patch) {
  if (!credentials || typeof credentials.modifyRecord !== 'function') {
    throw new Error('当前会话没有可用的凭据存储，无法保存密码或 Token');
  }
  const changes = [];
  if (typeof patch.nasPassword === 'string' && patch.nasPassword.trim()) {
    changes.push([NAS_PASSWORD_KEY, patch.nasPassword.trim()]);
  }
  if (typeof patch.xunyingToken === 'string' && patch.xunyingToken.trim()) {
    changes.push([XUNYING_TOKEN_KEY, patch.xunyingToken.trim()]);
  }
  for (const [key, value] of changes) {
    await credentials.modifyRecord(key, async () => ({ kind: 'api-key', key: value }));
  }
  return changes.map(([key]) => key);
}

export function requireSecrets(secrets) {
  if (!secrets.nasPassword) {
    throw new Error('尚未保存飞牛 NAS 管理员密码。请打开 设置 → 插件 → 已安装 → 飞牛影视巡影自动转存扩展 填写密码并保存。');
  }
  if (!secrets.xunyingToken) {
    throw new Error('尚未保存巡影 Agent API Token。请打开 设置 → 插件 → 已安装 → 飞牛影视巡影自动转存扩展 填写 Token 并保存。');
  }
}
