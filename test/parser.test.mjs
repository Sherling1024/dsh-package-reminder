import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { isDashedPickupCode, makePackageKey, parsePackageSms } from '../lib/sms-parser.js';

const fixtures = JSON.parse(await readFile(new URL('./fixtures/synthetic-sms.json', import.meta.url), 'utf8'));

test('11 条合成短信解析为 10 个唯一包裹', () => {
  const parsed = fixtures.map((item) => ({ id: item.id, sms: parsePackageSms(item.text) }));
  for (const item of parsed) assert.ok(item.sms, `${item.id} 应该被识别`);

  assert.equal(new Set(parsed.map((item) => item.sms.key)).size, 10);

  const byId = Object.fromEntries(parsed.map((item) => [item.id, item.sms]));
  assert.deepEqual(
    [byId['zt-campus'].pickupCode, byId['zt-campus'].location, byId['zt-campus'].carrier],
    ['6-2-9001', '华南理工大学北区校园服务中心', '中通快递'],
  );
  assert.equal(byId['zt-campus'].address, '华南理工大学北区网院大楼首层驿站');

  assert.equal(byId['jd-first'].pickupCode, 'E17-9001');
  assert.equal(byId['jd-first'].location, '华南理工大学北区京东自提点');
  assert.equal(byId['jd-first'].trackingTail, '77529');
  assert.equal(byId['jd-first'].carrier, '京东快递');
  assert.equal(byId['jd-first'].key, byId['jd-duplicate'].key);
  assert.equal(byId['jd-duplicate'].trackingTail, null);

  assert.equal(byId['jts-campus'].carrier, '极兔速递');
  assert.equal(byId['yd-campus'].carrier, '韵达快递');
  assert.equal(byId['sf-cainiao'].pickupCode, 'D-9005');
  assert.equal(byId['sf-cainiao'].location, '华南理工大学北区菜鸟驿站');
  assert.equal(byId['sf-cainiao'].trackingTail, '9005');
  assert.equal(byId['cainiao'].pickupCode, '10-5-9006');
  assert.equal(byId['sf-cainiao-2'].pickupCode, 'H-9009');
});

test('非取件短信、验证码和缺少地点的文本不入库', () => {
  const negatives = [
    '',
    '   ',
    '【中国移动】您的话费余额为 30 元。',
    '【银行】验证码 123456，请勿泄露。',
    '【快递】请凭 1-2-3456 取件，验证码 888888。',
    '【快递】请凭 1-2-3456 取件。',
    null,
    undefined,
  ];
  for (const text of negatives) assert.equal(parsePackageSms(text), null, String(text));
});

test('key/id 稳定且取件码大写', () => {
  assert.equal(makePackageKey('e17-215', '某驿站'), '某驿站::E17-215');
  const a = parsePackageSms(fixtures[0].text);
  const b = parsePackageSms(fixtures[0].text);
  assert.equal(a.id, b.id);
  assert.match(a.id, /^[0-9a-f]{12}$/);
  assert.equal(isDashedPickupCode('E17-215'), true);
  assert.equal(isDashedPickupCode('123456'), false);
});
