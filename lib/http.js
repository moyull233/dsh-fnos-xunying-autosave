/** Plain Node HTTP helpers for the plugin's same-origin settings routes. */
export const MAX_BODY_BYTES = 64 * 1024;

export function writeJSON(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

export function writeMethodNotAllowed(res, allow) {
  res.writeHead(405, { Allow: allow, 'Cache-Control': 'no-store' });
  res.end();
}

export function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new Error('请求内容过大'));
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

export function requestPathname(req) {
  try {
    return new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    return null;
  }
}

/** Reject cross-site browser requests. DSH's web server handles authentication. */
export function sameOriginRequest(req) {
  const site = String(req.headers['sec-fetch-site'] || '');
  if (site === 'same-origin' || site === 'none') return true;
  if (site) return false;
  const hosts = new Set([
    String(req.headers.host || ''),
    String(req.headers['x-forwarded-host'] || ''),
  ].filter(Boolean));
  for (const header of ['origin', 'referer']) {
    const value = String(req.headers[header] || '');
    if (!value) continue;
    let valueHost;
    try {
      valueHost = new URL(value).host;
    } catch {
      return false;
    }
    if (!hosts.has(valueHost)) return false;
  }
  return true;
}

export function errorText(error, fallback = '操作失败') {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  return fallback;
}
