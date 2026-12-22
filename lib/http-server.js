import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

import { ingestSms } from './ingest.js';

const MAX_BODY_BYTES = 64 * 1024;

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function isLoopbackAddress(address) {
  if (!address) return false;
  return address === '127.0.0.1'
    || address === '::1'
    || address === '::ffff:127.0.0.1';
}

export function isLoopbackHost(host) {
  if (host == null || host === '') return true;
  return host === 'localhost'
    || host === '127.0.0.1'
    || host === '::1'
    || host === '[::1]';
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

function readToken(req, url) {
  const authorization = req.headers.authorization;
  if (typeof authorization === 'string' && /^Bearer\s+/i.test(authorization)) {
    return authorization.replace(/^Bearer\s+/i, '').trim();
  }
  const header = req.headers['x-webhook-token'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  const query = url.searchParams.get('token');
  return query && query.trim() ? query.trim() : null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.pause();
        reject(Object.assign(new Error(`请求体超过 ${MAX_BODY_BYTES} 字节`), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function asDateTime(value) {
  if (value == null || value === '') return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value < 1e12 ? value * 1000 : value);
  }
  const text = String(value).trim();
  if (/^\d{10,13}$/.test(text)) {
    const number = Number(text);
    return new Date(number < 1e12 ? number * 1000 : number);
  }
  const date = new Date(text);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function firstString(object, keys) {
  for (const key of keys) {
    const value = object?.[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

function parsePayload(rawBody, contentType) {
  const body = rawBody.trim();
  if (!body) throw Object.assign(new Error('短信内容为空'), { statusCode: 400 });

  if (contentType.includes('application/json')) {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw Object.assign(new Error('JSON 解析失败'), { statusCode: 400 });
    }
    if (typeof parsed === 'string') return { text: parsed, meta: {} };
    const text = firstString(parsed, ['text', 'msg', 'message', 'content', 'body', 'sms', 'org_content']);
    if (!text) throw Object.assign(new Error('JSON 里缺少短信正文字段'), { statusCode: 400 });
    return {
      text,
      meta: {
        receivedAt: asDateTime(parsed.receivedAt ?? parsed.timestamp ?? parsed.time ?? parsed.date),
        device: firstString(parsed, ['device_mark', 'device', 'device_name']),
      },
    };
  }

  if (contentType.includes('application/x-www-form-urlencoded')) {
    const form = new URLSearchParams(body);
    const text = form.get('text') || form.get('msg') || form.get('message')
      || form.get('content') || form.get('body') || form.get('sms');
    if (!text) throw Object.assign(new Error('表单里缺少短信正文字段'), { statusCode: 400 });
    return { text, meta: { receivedAt: asDateTime(form.get('receivedAt') ?? form.get('timestamp')) } };
  }

  // SmsForwarder 在非 JSON 模板里会做 URL 编码；只对“看起来像编码串”的正文解码。
  let text = body;
  if (/%[0-9A-Fa-f]{2}/.test(text) && !/[\u4e00-\u9fff]/.test(text)) {
    try {
      text = decodeURIComponent(text.replace(/\+/g, ' '));
    } catch {
      // 解码失败就按原文处理，让解析器去判断
    }
  }
  return { text, meta: {} };
}

function publicResult(result) {
  if (!result.matched) return { ok: true, matched: false };
  const item = result.package;
  return {
    ok: true,
    matched: true,
    created: result.created,
    duplicate: result.duplicate,
    ignored: result.ignored,
    reopened: result.reopened,
    id: item.id,
    pickupCode: item.pickupCode,
    location: item.location,
    status: item.status,
  };
}

export function createIngestServer({ store, token = '', logger = console } = {}) {
  if (!store) throw new Error('createIngestServer 需要 store');

  return createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      json(res, 400, { ok: false, error: 'bad request' });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      try {
        const summary = await store.summary();
        json(res, 200, { ok: true, service: 'package-reminder', pending: summary.pending });
      } catch (error) {
        logger.warn?.(`[package-reminder] health 读取状态失败：${error?.message ?? error}`);
        json(res, 500, { ok: false, error: 'state unavailable' });
      }
      return;
    }

    if (req.method !== 'POST' || !['/sms', '/'].includes(url.pathname)) {
      const status = ['/sms', '/'].includes(url.pathname) ? 405 : 404;
      json(res, status, { ok: false, error: status === 405 ? 'method not allowed' : 'not found' });
      return;
    }

    if (token) {
      const provided = readToken(req, url);
      if (!provided || !safeEqual(provided, token)) {
        json(res, 401, { ok: false, error: 'invalid token' });
        return;
      }
    } else if (!isLoopbackAddress(req.socket.remoteAddress)) {
      json(res, 403, { ok: false, error: 'token required for non-loopback requests' });
      return;
    }

    try {
      const rawBody = await readBody(req);
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      const { text, meta } = parsePayload(rawBody, contentType);
      const result = await ingestSms(store, text, {
        receivedAt: meta.receivedAt,
        source: 'http',
        device: meta.device,
      });
      json(res, 200, publicResult(result));
    } catch (error) {
      const status = Number(error?.statusCode) || 500;
      if (status >= 500) {
        logger.warn?.(`[package-reminder] 接收短信失败：${error?.message ?? error}`);
      }
      json(res, status, { ok: false, error: status >= 500 ? 'internal error' : String(error?.message ?? 'bad request') });
    }
  });
}

export async function startIngestServer({
  store,
  host = '127.0.0.1',
  port = 17654,
  token = '',
  logger = console,
} = {}) {
  if (!isLoopbackHost(host) && !token) {
    throw new Error('监听非回环地址时必须配置 http.token');
  }
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 0 || numericPort > 65535) {
    throw new Error(`无效端口：${port}`);
  }

  const server = createIngestServer({ store, token, logger });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(numericPort, host);
  });
  return server;
}
