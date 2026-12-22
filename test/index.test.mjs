import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../index.js';

test('Host 插件 apply：启动 HTTP 入口并响应入库', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'package-reminder-plugin-'));
  const logs = [];
  let cleanup;
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });

  const logger = {
    info: (line) => {
      logs.push(line);
      if (line.includes('HTTP Webhook 已启动')) started(line);
    },
    warn: (line) => logs.push(`WARN ${line}`),
  };
  const ctx = {
    logger: () => logger,
    effect: (fn) => {
      cleanup = fn();
      return cleanup;
    },
  };

  try {
    apply(ctx, {
      stateDir: dir,
      http: { enabled: true, host: '127.0.0.1', port: 0, token: 'plugin-test-token' },
      ntfy: { enabled: false },
    });
    const line = await Promise.race([
      startedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('插件 HTTP 未启动')), 3000)),
    ]);
    const port = Number(line.match(/:(\d+)\/sms/)?.[1]);
    assert.ok(port > 0);

    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.pending, 0);

    const response = await fetch(`http://127.0.0.1:${port}/sms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer plugin-test-token' },
      body: JSON.stringify({ text: '【中通快递】您有1个快递到了，请凭6-2-2228到校园服务中心取件，咨询电话18819277160。' }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.matched, true);
    assert.equal(body.pickupCode, '6-2-2228');

    const list = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal((await list.json()).pending, 1);
  } finally {
    if (cleanup) cleanup();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await rm(dir, { recursive: true, force: true });
  }
});
