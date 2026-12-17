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

/**
 * Reject only an explicit cross-site Fetch-Metadata marker.
 *
 * DSH's WebServer applies its own authenticated Host/Origin trust fence before
 * this handler runs. Re-checking Origin/Referer against Host here caused false
 * 403s behind reverse proxies and gateways that rewrite one authority but not
 * the other, so this route relies on the host fence and keeps only this cheap
 * extra guard for older installations.
 */
export function sameOriginRequest(req) {
  const site = String(req.headers['sec-fetch-site'] || '');
  return site !== 'cross-site';
}

export function errorText(error, fallback = '操作失败') {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  return fallback;
}
