import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startIngestServer } from '../lib/http-server.js';
import { createPackageStore } from '../lib/package-store.js';

const fixtures = JSON.parse(await (await import('node:fs/promises')).readFile(
  new URL('./fixtures/synthetic-sms.json', import.meta.url),
  'utf8',
));

const silent = { info() {}, warn() {} };

async function setupServer() {
  const dir = await mkdtemp(join(tmpdir(), 'package-reminder-http-'));
  const store = createPackageStore({ stateFile: join(dir, 'state.json') });
  const server = await startIngestServer({ store, host: '127.0.0.1', port: 0, token: 'secret-token', logger: silent });
  const port = server.address().port;
  return {
    store,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function postJson(baseUrl, text, headers = {}) {
  const response = await fetch(`${baseUrl}/sms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ text }),
  });
  return { status: response.status, body: await response.json() };
}

test('HTTP Webhook 鉴权、入库、去重、健康检查', async () => {
  const env = await setupServer();
  try {
    const health = await fetch(`${env.baseUrl}/health`).then((r) => r.json());
    assert.deepEqual(health, { ok: true, service: 'package-reminder', pending: 0 });

    const unauthorized = await postJson(env.baseUrl, fixtures[0].text);
    assert.equal(unauthorized.status, 401);

    const first = await postJson(env.baseUrl, fixtures[0].text, { authorization: 'Bearer secret-token' });
    assert.equal(first.status, 200);
    assert.equal(first.body.matched, true);
    assert.equal(first.body.created, true);
    assert.equal(first.body.pickupCode, '6-2-9001');
    assert.equal(first.body.rawText, undefined);

    const again = await postJson(env.baseUrl, fixtures[0].text, { 'x-webhook-token': 'secret-token' });
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.created, false);

    const jd1 = await postJson(env.baseUrl, fixtures[1].text, { authorization: 'Bearer secret-token' });
    const jd2 = await postJson(env.baseUrl, fixtures[2].text, { authorization: 'Bearer secret-token' });
    assert.equal(jd1.body.created, true);
    assert.equal(jd2.body.duplicate, true);

    const plain = await fetch(`${env.baseUrl}/?token=secret-token`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: fixtures[3].text,
    });
    assert.equal(plain.status, 200);
    assert.equal((await plain.json()).created, true);

    const nonPickup = await postJson(env.baseUrl, '【中国移动】您的话费余额为 30 元。', {
      authorization: 'Bearer secret-token',
    });
    assert.equal(nonPickup.status, 200);
    assert.equal(nonPickup.body.matched, false);

    const badJson = await fetch(`${env.baseUrl}/sms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret-token' },
      body: '{oops',
    });
    assert.equal(badJson.status, 400);

    const wrongMethod = await fetch(`${env.baseUrl}/sms`, { method: 'GET' });
    assert.equal(wrongMethod.status, 405);

    const healthAfter = await fetch(`${env.baseUrl}/health`).then((r) => r.json());
    assert.equal(healthAfter.pending, 3);
    assert.equal((await env.store.summary()).total, 3);
  } finally {
    await env.close();
  }
});

test('非回环监听必须配置 token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'package-reminder-http-'));
  const store = createPackageStore({ stateFile: join(dir, 'state.json') });
  try {
    await assert.rejects(
      () => startIngestServer({ store, host: '0.0.0.0', port: 0, token: '', logger: silent }),
      /必须配置 http\.token/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
