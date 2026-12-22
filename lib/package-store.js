import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { makePackageId, makePackageKey } from './sms-parser.js';

export const PACKAGE_STATUS = Object.freeze({
  pending: 'pending',
  pickedUp: 'picked_up',
});

const PICKED_DUPLICATE_WINDOW_MS = 48 * 60 * 60 * 1000;

function emptyState() {
  return { version: 1, updatedAt: null, packages: [] };
}

function asDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function clone(value) {
  return structuredClone(value);
}

function normalizeState(value) {
  if (!value || typeof value !== 'object') return emptyState();
  if (value.version != null && value.version !== 1) {
    throw new Error(`不支持的状态文件版本：${value.version}`);
  }
  if (!Array.isArray(value.packages)) {
    throw new Error('状态文件格式错误：packages 必须是数组');
  }
  return {
    version: 1,
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
    packages: value.packages.filter((item) => item && typeof item === 'object'),
  };
}

/**
 * 待取包裹存储。
 *
 * - 每次写入前从磁盘重读，避免和在跑的 CLI 进程互相覆盖；
 * - 同一进程内的写入串行化；
 * - 先写临时文件再 rename，避免半截 JSON；
 * - 文件默认在 ~/.dsh/state/package-reminder.json（由调用方传入）。
 */
export function createPackageStore({ stateFile, now = () => new Date() } = {}) {
  if (!stateFile) throw new Error('createPackageStore 需要 stateFile');

  let queue = Promise.resolve();

  function nowDate() {
    const value = now();
    const date = asDate(value);
    if (!date) throw new Error('now() 必须返回有效日期');
    return date;
  }

  async function readState() {
    let raw;
    try {
      raw = await readFile(stateFile, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyState();
      throw new Error(`读取状态文件失败：${error?.message ?? error}`);
    }
    try {
      return normalizeState(JSON.parse(raw));
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(`状态文件不是合法 JSON：${stateFile}`);
      }
      throw error;
    }
  }

  async function writeState(state) {
    await mkdir(dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    const payload = JSON.stringify({ ...state, updatedAt: nowDate().toISOString() }, null, 2);
    try {
      await writeFile(tmp, payload, 'utf8');
      await rename(tmp, stateFile);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw new Error(`写入状态文件失败：${error?.message ?? error}`);
    }
  }

  function mutate(fn) {
    const run = queue.catch(() => {}).then(async () => {
      const state = await readState();
      const result = await fn(state);
      await writeState(state);
      return result;
    });
    queue = run.catch(() => {});
    return run;
  }

  async function addPackage(input) {
    if (!input || typeof input !== 'object') throw new Error('addPackage 需要包裹对象');

    const pickupCode = String(input.pickupCode ?? '').trim().toUpperCase();
    const location = String(input.location ?? '').trim();
    if (!pickupCode) throw new Error('包裹缺少取件码');
    if (!location) throw new Error('包裹缺少取件点');

    const key = input.key || makePackageKey(pickupCode, location);
    const id = input.id || makePackageId(pickupCode, location);

    return mutate(async (state) => {
      const incoming = {
        id,
        key,
        pickupCode,
        location,
        address: input.address ?? null,
        carrier: input.carrier ?? null,
        source: input.source ?? null,
        device: input.device ?? null,
        trackingTail: input.trackingTail ?? null,
        rawText: String(input.rawText ?? ''),
      };

      const occurredAt = nowDate();
      const receivedAt = asDate(input.receivedAt) ?? occurredAt;
      const nowIso = occurredAt.toISOString();
      const existing = state.packages.find((item) => item.key === key);

      if (existing) {
        if (existing.status === PACKAGE_STATUS.pending) {
          existing.address = existing.address || incoming.address;
          existing.carrier = existing.carrier || incoming.carrier;
          existing.source = existing.source || incoming.source;
          existing.device = existing.device || incoming.device;
          existing.trackingTail = existing.trackingTail || incoming.trackingTail;
          existing.rawText = existing.rawText || incoming.rawText;
          existing.lastSeenAt = nowIso;
          existing.duplicateCount = Number(existing.duplicateCount) + 1 || 1;
          existing.updatedAt = nowIso;
          return { created: false, duplicate: true, ignored: false, reopened: false, package: clone(existing) };
        }

        // 已取走：48 小时内同一段短信再次到达，视为转发器重试；不同短信才认为取件码被复用。
        const pickedAt = asDate(existing.pickedAt);
        const sameText = existing.rawText === incoming.rawText;
        const withinWindow = pickedAt && occurredAt.getTime() - pickedAt.getTime() < PICKED_DUPLICATE_WINDOW_MS;
        if (sameText && withinWindow) {
          existing.lastSeenAt = nowIso;
          return { created: false, duplicate: true, ignored: true, reopened: false, package: clone(existing) };
        }

        existing.status = PACKAGE_STATUS.pending;
        existing.receivedAt = receivedAt.toISOString();
        existing.updatedAt = nowIso;
        existing.lastSeenAt = nowIso;
        existing.pickedAt = null;
        existing.address = incoming.address;
        existing.carrier = incoming.carrier;
        existing.source = incoming.source;
        existing.device = incoming.device;
        existing.trackingTail = incoming.trackingTail;
        existing.rawText = incoming.rawText;
        existing.reopenCount = Number(existing.reopenCount) + 1 || 1;
        existing.duplicateCount = 0;
        return { created: false, duplicate: false, ignored: false, reopened: true, package: clone(existing) };
      }

      const record = {
        ...incoming,
        status: PACKAGE_STATUS.pending,
        receivedAt: receivedAt.toISOString(),
        createdAt: nowIso,
        updatedAt: nowIso,
        lastSeenAt: nowIso,
        pickedAt: null,
        duplicateCount: 0,
        reopenCount: 0,
      };
      state.packages.push(record);
      return { created: true, duplicate: false, ignored: false, reopened: false, package: clone(record) };
    });
  }

  async function markPicked(idOrCode) {
    const query = String(idOrCode ?? '').trim();
    if (!query) throw new Error('markPicked 需要包裹 id 或取件码');

    return mutate(async (state) => {
      const matches = state.packages.filter((item) => {
        if (item.id === query) return true;
        if (item.key === query) return true;
        return String(item.pickupCode).toUpperCase() === query.toUpperCase();
      });
      if (!matches.length) throw new Error(`找不到包裹：${query}`);
      const target = matches.find((item) => item.status === PACKAGE_STATUS.pending) || matches[0];
      if (target.status === PACKAGE_STATUS.pickedUp) {
        return { changed: false, package: clone(target) };
      }
      const nowIso = nowDate().toISOString();
      target.status = PACKAGE_STATUS.pickedUp;
      target.pickedAt = nowIso;
      target.updatedAt = nowIso;
      return { changed: true, package: clone(target) };
    });
  }

  async function list({ status } = {}) {
    const state = await readState();
    const wanted = status ? String(status) : null;
    if (wanted && !Object.values(PACKAGE_STATUS).includes(wanted)) {
      throw new Error(`未知状态：${wanted}`);
    }
    const packages = wanted ? state.packages.filter((item) => item.status === wanted) : state.packages;
    return clone(packages).sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)));
  }

  async function get(idOrCode) {
    const query = String(idOrCode ?? '').trim();
    if (!query) return null;
    const packages = await list();
    return packages.find((item) => item.id === query || item.key === query
      || String(item.pickupCode).toUpperCase() === query.toUpperCase()) || null;
  }

  async function summary() {
    const packages = await list();
    const pending = packages.filter((item) => item.status === PACKAGE_STATUS.pending).length;
    return {
      total: packages.length,
      pending,
      pickedUp: packages.length - pending,
    };
  }

  return {
    stateFile,
    addPackage,
    markPicked,
    list,
    get,
    summary,
  };
}
