import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPackageStore } from '../lib/package-store.js';
import { parsePackageSms } from '../lib/sms-parser.js';

const fixtureFile = new URL('./fixtures/synthetic-sms.json', import.meta.url);
const fixtures = JSON.parse(await (await import('node:fs/promises')).readFile(fixtureFile, 'utf8'));

async function tempState() {
  const dir = await mkdtemp(join(tmpdir(), 'package-reminder-store-'));
  return {
    dir,
    stateFile: join(dir, 'state.json'),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test('入库、重复合并、已取与重新打开', async () => {
  const { stateFile, cleanup } = await tempState();
  let nowMs = Date.parse('2026-12-22T10:00:00.000Z');
  const now = () => new Date(nowMs);
  try {
    const store = createPackageStore({ stateFile, now });

    const first = await store.addPackage(parsePackageSms(fixtures[0].text));
    assert.equal(first.created, true);
    assert.equal(first.package.status, 'pending');

    const jd1 = await store.addPackage(parsePackageSms(fixtures[1].text));
    const jd2 = await store.addPackage(parsePackageSms(fixtures[2].text));
    assert.equal(jd1.created, true);
    assert.equal(jd2.created, false);
    assert.equal(jd2.duplicate, true);
    assert.equal(jd2.package.key, jd1.package.key);
    assert.equal(jd2.package.trackingTail, '77529');
    assert.equal(jd2.package.duplicateCount, 1);

    for (const fixture of fixtures.slice(3)) await store.addPackage(parsePackageSms(fixture.text));

    let items = await store.list();
    assert.equal(items.length, 10);
    assert.equal(items.filter((item) => item.status === 'pending').length, 10);
    assert.deepEqual(await store.summary(), { total: 10, pending: 10, pickedUp: 0 });

    // 重新实例化，确认从磁盘恢复。
    const reloaded = createPackageStore({ stateFile, now });
    items = await reloaded.list();
    assert.equal(items.length, 10);
    assert.equal(items.find((item) => item.pickupCode === 'E17-9001').trackingTail, '77529');

    const picked = await reloaded.markPicked('E17-9001');
    assert.equal(picked.changed, true);
    assert.equal(picked.package.status, 'picked_up');
    assert.equal(picked.package.pickedAt, '2026-12-22T10:00:00.000Z');
    assert.deepEqual(await reloaded.summary(), { total: 10, pending: 9, pickedUp: 1 });

    // 48 小时内同一段短信重发：按转发器重试忽略。
    nowMs += 60 * 60 * 1000;
    const retry = await reloaded.addPackage(parsePackageSms(fixtures[1].text));
    assert.equal(retry.ignored, true);
    assert.equal(retry.duplicate, true);
    assert.equal(retry.package.status, 'picked_up');
    assert.equal((await reloaded.summary()).pending, 9);

    // 超过 48 小时：取件码复用，重新打开。
    nowMs += 48 * 60 * 60 * 1000;
    const reopened = await reloaded.addPackage(parsePackageSms(fixtures[1].text));
    assert.equal(reopened.reopened, true);
    assert.equal(reopened.package.status, 'pending');
    assert.equal(reopened.package.pickedAt, null);
    assert.equal(reopened.package.reopenCount, 1);
    assert.equal((await reloaded.summary()).pending, 10);

    // 取走后立刻收到同一取件码但不同短信：视为复用，重新打开。
    await reloaded.markPicked('E17-9001');
    nowMs += 60 * 1000;
    const newText = await reloaded.addPackage(parsePackageSms(fixtures[2].text));
    assert.equal(newText.reopened, true);
    assert.equal(newText.package.status, 'pending');

    const raw = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(raw.version, 1);
    assert.equal(raw.packages.length, 10);
  } finally {
    await cleanup();
  }
});

test('并发写入不会互相覆盖', async () => {
  const { stateFile, cleanup } = await tempState();
  try {
    const store = createPackageStore({ stateFile });
    const results = await Promise.all(fixtures.map((fixture) => store.addPackage(parsePackageSms(fixture.text))));
    assert.equal(results.filter((result) => result.created).length, 10);
    assert.equal(results.filter((result) => result.duplicate).length, 1);
    assert.equal((await store.list()).length, 10);
  } finally {
    await cleanup();
  }
});

test('未知取件码报错，非法状态版本拒绝读取', async () => {
  const { stateFile, cleanup } = await tempState();
  try {
    const store = createPackageStore({ stateFile });
    await assert.rejects(() => store.markPicked('NOPE-000'), /找不到包裹/);
    await writeFile(stateFile, JSON.stringify({ version: 2, packages: [] }), 'utf8');
    await assert.rejects(() => store.list(), /不支持的状态文件版本/);
  } finally {
    await cleanup();
  }
});
