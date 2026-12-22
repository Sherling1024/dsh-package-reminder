import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fixtures = JSON.parse(await (await import('node:fs/promises')).readFile(
  new URL('./fixtures/synthetic-sms.json', import.meta.url),
  'utf8',
));

async function run(script, args) {
  const { stdout } = await execFileAsync(process.execPath, [join(root, 'scripts', script), ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  return stdout;
}

test('CLI：入库、列表、标记已取', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'package-reminder-cli-'));
  const stateFile = join(dir, 'state.json');
  try {
    const first = await run('simulate-sms.mjs', ['--state', stateFile, fixtures[0].text]);
    assert.match(first, /新增/);
    assert.match(first, /6-2-9001/);

    const noMatch = await run('simulate-sms.mjs', ['--state', stateFile, '【中国移动】您的话费余额为 30 元。']);
    assert.match(noMatch, /不是取件短信/);

    const list = JSON.parse(await run('list-packages.mjs', ['--state', stateFile, '--json']));
    assert.equal(list.length, 1);
    assert.equal(list[0].pickupCode, '6-2-9001');

    const picked = await run('mark-picked.mjs', ['--state', stateFile, '6-2-9001']);
    assert.match(picked, /已取走/);

    const pending = JSON.parse(await run('list-packages.mjs', ['--state', stateFile, '--status', 'pending', '--json']));
    assert.equal(pending.length, 0);
    const all = JSON.parse(await run('list-packages.mjs', ['--state', stateFile, '--json']));
    assert.equal(all[0].status, 'picked_up');

    await assert.rejects(
      () => run('mark-picked.mjs', ['--state', stateFile, 'NOPE-000']),
      (error) => error.code !== 0 && /找不到包裹/.test(error.stderr),
    );
  } catch (error) {
    // 某些受限沙箱会禁止 Node 再派生 Node 子进程（EPERM）；这不是 CLI 逻辑失败。
    if (error?.code === 'EPERM') {
      t.skip('当前环境禁止子进程，CLI 子进程测试跳过；请在普通终端运行 npm run test:cli');
      return;
    }
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
