import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildNtfyPollUrl, createNtfyPoller, parseNtfyNdjson } from '../lib/ntfy.js';
import { createPackageStore } from '../lib/package-store.js';

const fixtures = JSON.parse(await (await import('node:fs/promises')).readFile(
  new URL('./fixtures/synthetic-sms.json', import.meta.url),
  'utf8',
));
const silent = { info() {}, warn() {} };

function ndjson(events) {
  return events.map((event) => JSON.stringify(event)).join('\n');
}

test('ntfy 轮询 URL 与 NDJSON 解析', () => {
  const url = new URL(buildNtfyPollUrl({ baseUrl: 'https://ntfy.example/', topic: 'pkg_test-1', since: 'all' }));
  assert.equal(url.origin, 'https://ntfy.example');
  assert.equal(url.pathname, '/pkg_test-1/json');
  assert.equal(url.searchParams.get('poll'), '1');
  assert.equal(url.searchParams.get('since'), 'all');
  assert.throws(() => buildNtfyPollUrl({ topic: 'bad topic' }), /topic/);

  const messages = parseNtfyNdjson([
    JSON.stringify({ id: 'm1', event: 'message', message: 'hello', time: 1 }),
    JSON.stringify({ id: 'm2', event: 'keepalive' }),
    '',
    JSON.stringify({ id: 'm3', message: 'world', time: 2 }),
  ].join('\n'));
  assert.deepEqual(messages.map((item) => item.id), ['m1', 'm3']);
  assert.throws(() => parseNtfyNdjson('not json'), /不是合法 JSON/);
});

test('轮询器消费、去重、推进 since 并携带 token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'package-reminder-ntfy-'));
  const stateFile = join(dir, 'state.json');
  const ntfyFile = join(dir, 'ntfy.json');
  const store = createPackageStore({ stateFile });
  const calls = [];
  const responses = [
    ndjson([
      { id: 'm1', event: 'message', topic: 'pkg_test', time: 1766400000, message: fixtures[0].text },
      { id: 'm2', event: 'keepalive' },
    ]),
    ndjson([{ id: 'm3', event: 'message', topic: 'pkg_test', time: 1766400000, message: fixtures[0].text }]),
    ndjson([
      { id: 'm4', event: 'message', topic: 'pkg_test', time: 1766400100, message: fixtures[1].text },
      { id: 'm5', event: 'message', topic: 'pkg_test', time: 1766400101, message: fixtures[2].text },
      { id: 'm6', event: 'message', topic: 'pkg_test', time: 1766400102, message: '【中国移动】您的话费余额为 30 元。' },
    ]),
  ];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const body = responses.shift();
    if (body == null) throw new Error('unexpected fetch');
    return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
  };
  try {
    const poller = createNtfyPoller({
      store,
      stateFile: ntfyFile,
      topic: 'pkg_test',
      baseUrl: 'https://ntfy.example',
      token: 'tok',
      fetchImpl,
      now: () => new Date('2026-12-22T10:00:00.000Z'),
      logger: silent,
    });

    const first = await poller.pollOnce();
    assert.equal(first.fetched, 1);
    assert.equal(first.matched, 1);
    assert.equal(first.created, 1);
    assert.equal(first.since, '1766400000');
    assert.match(calls[0].url, /poll=1/);
    assert.match(calls[0].url, /since=all/);
    assert.equal(calls[0].init.headers.authorization, 'Bearer tok');

    const second = await poller.pollOnce();
    assert.equal(second.fetched, 1);
    assert.equal(second.matched, 1);
    assert.equal(second.created, 0);
    assert.match(calls[1].url, /since=1766400000/);

    const third = await poller.pollOnce();
    assert.equal(third.fetched, 3);
    assert.equal(third.matched, 2);
    assert.equal(third.created, 1);
    assert.equal(third.since, '1766400102');

    const persisted = JSON.parse(await readFile(ntfyFile, 'utf8'));
    assert.equal(persisted.since, '1766400102');
    assert.equal(persisted.lastMessageTime, new Date(1766400102 * 1000).toISOString());

    assert.equal((await store.summary()).total, 2);
    const items = await store.list();
    const jd = items.find((item) => item.pickupCode === 'E17-9001');
    assert.equal(jd.trackingTail, '77529');
    assert.equal(jd.device, null); // 不把 ntfy 话题名当作设备名写入状态
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ntfy 非 2xx 报错，start/stop 可控', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'package-reminder-ntfy-'));
  try {
    const store = createPackageStore({ stateFile: join(dir, 'state.json') });
    const failing = createNtfyPoller({
      store,
      stateFile: join(dir, 'fail.json'),
      topic: 'pkg_test',
      fetchImpl: async () => new Response('', { status: 503 }),
      logger: silent,
    });
    await assert.rejects(() => failing.pollOnce(), /HTTP 503/);

    let calls = 0;
    const poller = createNtfyPoller({
      store,
      stateFile: join(dir, 'ok.json'),
      topic: 'pkg_test',
      intervalMs: 1000,
      fetchImpl: async () => {
        calls += 1;
        return new Response('', { status: 200 });
      },
      logger: silent,
    });
    assert.equal(poller.running, false);
    poller.start();
    assert.equal(poller.running, true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await poller.stop();
    assert.equal(poller.running, false);
    assert.ok(calls >= 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
