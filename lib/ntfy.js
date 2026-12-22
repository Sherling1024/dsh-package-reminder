import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { ingestSms } from './ingest.js';

const TOPIC_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function normalizeBaseUrl(baseUrl) {
  const value = String(baseUrl || 'https://ntfy.sh').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(value)) throw new Error(`无效的 ntfy 地址：${baseUrl}`);
  return value;
}

export function buildNtfyPollUrl({ baseUrl = 'https://ntfy.sh', topic, since = 'all' } = {}) {
  if (!TOPIC_PATTERN.test(String(topic || ''))) {
    throw new Error('ntfy topic 只能包含字母、数字、下划线和连字符，长度 1-64');
  }
  const url = new URL(`${normalizeBaseUrl(baseUrl)}/${encodeURIComponent(topic)}/json`);
  url.searchParams.set('poll', '1');
  url.searchParams.set('since', String(since || 'all'));
  return url.toString();
}

export function parseNtfyNdjson(text) {
  const messages = [];
  const lines = String(text || '').split(/\r?\n/);
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      throw new Error(`ntfy 第 ${index + 1} 行不是合法 JSON`);
    }
    if (!event || typeof event !== 'object') return;
    if (event.event && event.event !== 'message') return;
    if (typeof event.message === 'string' && event.message.trim()) messages.push(event);
  });
  return messages;
}

function asTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && /^\d{10,13}$/.test(value.trim())) {
    const number = Number(value);
    return number < 1e12 ? number * 1000 : number;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

/**
 * ntfy 公共话题轮询器。
 *
 * ntfy 的轮询接口是一次性 HTTP GET，不需要长连接/VPN。状态文件只保存
 * since 游标（Unix 秒），消息本身在 store 里去重。
 */
export function createNtfyPoller({
  store,
  stateFile,
  topic,
  baseUrl = 'https://ntfy.sh',
  token = '',
  since = 'all',
  intervalMs = 15000,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  logger = console,
  ingest = ingestSms,
} = {}) {
  if (!store) throw new Error('createNtfyPoller 需要 store');
  if (!stateFile) throw new Error('createNtfyPoller 需要 stateFile');
  if (typeof fetchImpl !== 'function') throw new Error('createNtfyPoller 需要可用的 fetch');
  if (!TOPIC_PATTERN.test(String(topic || ''))) {
    throw new Error('ntfy topic 只能包含字母、数字、下划线和连字符，长度 1-64');
  }
  const period = Number(intervalMs);
  if (!Number.isFinite(period) || period < 1000) throw new Error('intervalMs 不能小于 1000');

  let timer = null;
  let inFlight = null;
  let stopped = true;

  async function readState() {
    try {
      const raw = await readFile(stateFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          version: 1,
          since: parsed.since ?? since,
          lastMessageTime: parsed.lastMessageTime ?? null,
          lastPollAt: parsed.lastPollAt ?? null,
        };
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger.warn?.(`[package-reminder] ntfy 游标读取失败，按初始 since 继续：${error?.message ?? error}`);
      }
    }
    return { version: 1, since, lastMessageTime: null, lastPollAt: null };
  }

  async function writeState(state) {
    await mkdir(dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
      await rename(tmp, stateFile);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function pollOnce() {
    const state = await readState();
    const url = buildNtfyPollUrl({ baseUrl, topic, since: state.since });
    const headers = { accept: 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;

    const response = await fetchImpl(url, { method: 'GET', headers });
    if (!response.ok) {
      throw new Error(`ntfy 返回 HTTP ${response.status}`);
    }
    const body = await response.text();
    const messages = parseNtfyNdjson(body);

    let matched = 0;
    let created = 0;
    let maxTimeMs = Number.isFinite(asTimeMs(state.lastMessageTime))
      ? asTimeMs(state.lastMessageTime)
      : NaN;

    for (const message of messages) {
      const timeMs = asTimeMs(message.time);
      const receivedAt = Number.isFinite(timeMs) ? new Date(timeMs) : undefined;
      const result = await ingest(store, message.message, {
        receivedAt,
        source: 'ntfy',
      });
      if (result.matched) {
        matched += 1;
        if (result.created) created += 1;
      }
      if (Number.isFinite(timeMs) && (!Number.isFinite(maxTimeMs) || timeMs > maxTimeMs)) {
        maxTimeMs = timeMs;
      }
    }

    // 不改写 since 的情况下，重复拉到的消息由 store 去重；只有成功处理完整批才推进游标。
    const nextSince = Number.isFinite(maxTimeMs) ? String(Math.floor(maxTimeMs / 1000)) : state.since;
    await writeState({
      version: 1,
      since: nextSince,
      lastMessageTime: Number.isFinite(maxTimeMs) ? new Date(maxTimeMs).toISOString() : null,
      lastPollAt: now().toISOString(),
    });

    return { fetched: messages.length, matched, created, since: nextSince };
  }

  async function tick() {
    if (inFlight) return inFlight;
    inFlight = pollOnce()
      .catch((error) => {
        logger.warn?.(`[package-reminder] ntfy 轮询失败：${error?.message ?? error}`);
        return null;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  function start() {
    if (!stopped) return poller;
    stopped = false;
    void tick();
    timer = setInterval(() => { void tick(); }, period);
    timer.unref?.();
    return poller;
  }

  async function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    if (inFlight) await inFlight.catch(() => {});
  }

  const poller = {
    topic,
    baseUrl,
    pollOnce,
    start,
    stop,
    get running() { return !stopped; },
  };
  return poller;
}
