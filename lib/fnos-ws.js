/**
 * Minimal fnOS main WebSocket client used by the plugin.
 *
 * The handshake and encryption protocol were reconstructed from the public
 * fnos-ts-client project (Apache-2.0, Timandes White) and verified against the
 * local fnOS instance. This file deliberately has no dependency on a Node
 * WebSocket package: the runtime already provides a global WebSocket.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  constants as cryptoConstants,
  publicEncrypt,
  randomBytes,
} from 'node:crypto';

const OPEN = 1;
const CONNECTING = 0;

function newReqId() {
  return `${Date.now()}${randomBytes(6).toString('hex')}`;
}

function makeDeviceId() {
  return randomBytes(10).toString('hex');
}

function normalizeWsUrl(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!raw) throw new Error('飞牛 NAS 地址为空');
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    throw new Error('飞牛 NAS 地址格式无效');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('飞牛 NAS 地址只支持 http/https');
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/websocket';
  url.search = '?type=main';
  url.hash = '';
  return url.toString();
}

function delayWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('操作已取消', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('操作已取消', 'AbortError'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export class FnosWebSocketClient {
  constructor(baseUrl, options = {}) {
    this.baseUrl = baseUrl;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 20000;
    this.ws = null;
    this.pending = new Map();
    this.handshake = null;
    this.hmacKey = null;
    this.aesKey = null;
    this.iv = null;
    this.publicKey = null;
    this.sessionId = null;
    this.hostName = '';
    this.admin = false;
    this.loggedIn = false;
    this.heartbeat = null;
    this.connected = false;
  }

  async connectAndLogin(username, password, options = {}) {
    if (!username || !password) throw new Error('飞牛 NAS 管理员账号或密码为空');
    if (typeof WebSocket === 'undefined') throw new Error('当前运行环境不支持 WebSocket');
    const timeout = options.timeoutMs ?? 15000;
    await this._connect(timeout, options.signal);
    await this._login(username, password, timeout, options.signal);
    return { hostName: this.hostName, admin: this.admin };
  }

  _connect(timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let onAbort;
      let clearAbort;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          clearAbort?.();
          this._failConnect(new Error('连接飞牛 NAS 超时'));
        }
      }, timeoutMs);
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearAbort?.();
        this.handshake = null;
        resolve(value);
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearAbort?.();
        this.handshake = null;
        reject(error);
      };
      this.handshake = { resolve: finish, reject: fail };
      const url = normalizeWsUrl(this.baseUrl);
      let ws;
      try {
        ws = new WebSocket(url);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      this.ws = ws;
      this.connected = false;
      onAbort = () => {
        fail(new DOMException('操作已取消', 'AbortError'));
        this.close();
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      clearAbort = () => signal?.removeEventListener?.('abort', onAbort);
      ws.addEventListener('open', () => {
        this._sendRaw({ reqid: newReqId(), req: 'util.crypto.getRSAPub' });
      });
      ws.addEventListener('message', (event) => {
        this._onMessage(event.data);
      });
      ws.addEventListener('error', () => {
        clearAbort();
        fail(new Error('连接飞牛 NAS WebSocket 失败'));
      });
      ws.addEventListener('close', (event) => {
        clearAbort();
        this._onClose(event?.code, event?.reason);
        if (!this.connected) fail(new Error('飞牛 NAS WebSocket 连接已关闭'));
      });
    });
  }

  _onMessage(data) {
    let message;
    try {
      message = JSON.parse(typeof data === 'string' ? data : String(data));
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;

    if (message.data && typeof message.data === 'object' && 'hostName' in message.data) {
      this.hostName = String(message.data.hostName || '');
      this.connected = true;
      this._startHeartbeat();
      const handshake = this.handshake;
      if (handshake) {
        this.handshake = null;
        handshake.resolve(true);
      }
      return;
    }

    if ('pub' in message && 'si' in message) {
      this.publicKey = message.pub;
      this.sessionId = message.si;
      this._sendRaw({ reqid: newReqId(), req: 'appcgi.sysinfo.getHostName' });
      return;
    }

    if (message.res === 'pong') return;

    if (typeof message.reqid !== 'string') return;
    const pending = this.pending.get(message.reqid);
    if (!pending) return;
    if (pending.mode === 'login') {
      this.pending.delete(message.reqid);
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener?.('abort', pending.onAbort);
      pending.resolve(message);
      return;
    }
    if (pending.mode === 'stream') {
      if (Array.isArray(message.files)) pending.files.push(...message.files);
      if ('result' in message || 'errno' in message) {
        this.pending.delete(message.reqid);
        clearTimeout(pending.timer);
        pending.signal?.removeEventListener?.('abort', pending.onAbort);
        pending.resolve({ ...message, files: pending.files });
      }
      return;
    }
    this.pending.delete(message.reqid);
    clearTimeout(pending.timer);
    pending.signal?.removeEventListener?.('abort', pending.onAbort);
    pending.resolve(message);
  }

  _onClose(code, reason) {
    this.connected = false;
    this.loggedIn = false;
    this._stopHeartbeat();
    const suffix = code ? ` (${code}${reason ? ` ${reason}` : ''})` : '';
    const error = new Error(`飞牛 NAS WebSocket 连接已关闭${suffix}`);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener?.('abort', pending.onAbort);
      pending.reject(error);
    }
    this.pending.clear();
    const handshake = this.handshake;
    this.handshake = null;
    handshake?.reject?.(error);
  }

  _failConnect(error) {
    const handshake = this.handshake;
    this.handshake = null;
    handshake?.reject?.(error);
    this.close();
  }

  _sendRaw(value) {
    if (!this.ws || this.ws.readyState !== OPEN) {
      throw new Error('飞牛 NAS WebSocket 尚未连接');
    }
    this.ws.send(JSON.stringify(value));
  }

  _sendSigned(value) {
    if (!this.hmacKey) throw new Error('飞牛 NAS 尚未登录');
    const json = JSON.stringify(value);
    const mac = createHmac('sha256', this.hmacKey).update(json, 'utf8').digest('base64');
    if (!this.ws || this.ws.readyState !== OPEN) throw new Error('飞牛 NAS WebSocket 尚未连接');
    this.ws.send(`${mac}${json}`);
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this.heartbeat = setInterval(() => {
      try {
        if (this.ws && this.ws.readyState === OPEN) this._sendRaw({ req: 'ping' });
      } catch {
        // The close handler owns failure handling.
      }
    }, 25000);
    this.heartbeat.unref?.();
  }

  _stopHeartbeat() {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  _encryptAuthPayload(payload) {
    if (!this.publicKey || !this.sessionId) throw new Error('飞牛 NAS 尚未完成加密握手');
    this.aesKey = randomBytes(32);
    this.iv = randomBytes(16);
    const encryptedKey = publicEncrypt(
      { key: this.publicKey, padding: cryptoConstants.RSA_PKCS1_PADDING },
      this.aesKey,
    ).toString('base64');
    const cipher = createCipheriv('aes-256-cbc', this.aesKey, this.iv);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(payload), 'utf8'),
      cipher.final(),
    ]).toString('base64');
    return {
      req: 'encrypted',
      iv: this.iv.toString('base64'),
      rsa: encryptedKey,
      aes: encrypted,
    };
  }

  _login(username, password, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      const reqid = newReqId();
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.pending.delete(reqid);
          reject(new Error('飞牛 NAS 登录超时'));
        }
      }, timeoutMs);
      const cleanup = () => {
        this.pending.delete(reqid);
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new DOMException('操作已取消', 'AbortError'));
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      this.pending.set(reqid, {
        mode: 'login',
        resolve: (message) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (message?.result === 'fail') {
            reject(new Error(String(message.msg || message.errmsg || '飞牛 NAS 登录失败')));
            return;
          }
          if (message?.result !== 'succ') {
            reject(new Error('飞牛 NAS 登录返回了未知状态'));
            return;
          }
          if (typeof message.secret !== 'string' || !message.secret) {
            if (message.accessToken || message.isBindTwofaSecret || message.isTwofaEnforced) {
              reject(new Error('该飞牛账号需要两步验证。请先在飞牛中信任本设备，或改用未启用两步验证的管理员账号。'));
            } else {
              reject(new Error('飞牛 NAS 登录没有返回会话密钥'));
            }
            return;
          }
          try {
            const decrypted = createDecipheriv('aes-256-cbc', this.aesKey, this.iv);
            this.hmacKey = Buffer.concat([
              decrypted.update(Buffer.from(message.secret, 'base64')),
              decrypted.final(),
            ]);
            this.loggedIn = true;
            this.admin = message.admin === true || message.admin === 1 || message.admin === '1';
            resolve(message);
          } catch {
            reject(new Error('无法解密飞牛 NAS 登录会话'));
          }
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
        timer,
        signal,
        onAbort,
      });
      try {
        this._sendRaw(this._encryptAuthPayload({
          reqid,
          user: username,
          password,
          stay: true,
          deviceType: 'Browser',
          deviceName: 'fnos-xunying-autosave',
          did: makeDeviceId(),
          req: 'user.login',
          si: this.sessionId,
        }));
      } catch (error) {
        this.pending.delete(reqid);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  /**
   * Send a signed request. `stream` accumulates `files` chunks from `file.ls`
   * until a terminal result/errno arrives.
   */
  request(req, payload = {}, options = {}) {
    return new Promise((resolve, reject) => {
      if (!this.loggedIn || !this.hmacKey) {
        reject(new Error('飞牛 NAS 尚未登录'));
        return;
      }
      const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
      const signal = options.signal;
      const reqid = newReqId();
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.pending.delete(reqid);
        signal?.removeEventListener?.('abort', onAbort);
        reject(new Error(`飞牛 NAS 请求超时：${req}`));
      }, timeoutMs);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        this.pending.delete(reqid);
        clearTimeout(timer);
        reject(new DOMException('操作已取消', 'AbortError'));
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      this.pending.set(reqid, {
        mode: options.stream ? 'stream' : 'single',
        files: [],
        resolve: (message) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener?.('abort', onAbort);
          if (message?.result === 'fail' || (message?.errno !== undefined && message.errno !== 0)) {
            reject(new Error(String(message.errmsg || `飞牛 NAS 请求失败：${req}`)));
            return;
          }
          resolve(message);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener?.('abort', onAbort);
          reject(error);
        },
        timer,
        signal,
        onAbort,
      });
      try {
        this._sendSigned({ ...payload, req, reqid });
      } catch (error) {
        this.pending.delete(reqid);
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        reject(error);
      }
    });
  }

  async fileList(path, options = {}) {
    const payload = path && path !== '/' ? { path } : {};
    const response = await this.request('file.ls', payload, { ...options, stream: true });
    return Array.isArray(response.files) ? response.files : [];
  }

  close() {
    this._stopHeartbeat();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener?.('abort', pending.onAbort);
      pending.reject?.(new Error('飞牛 NAS WebSocket 连接已关闭'));
    }
    this.pending.clear();
    this.handshake = null;
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    this.loggedIn = false;
    this.hmacKey = null;
    this.aesKey = null;
    this.iv = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  }
}

export { delayWithSignal };
