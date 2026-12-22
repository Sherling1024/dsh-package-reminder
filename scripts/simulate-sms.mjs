#!/usr/bin/env node
import { readFile } from 'node:fs/promises';

import { ingestSms } from '../lib/ingest.js';
import { createPackageStore } from '../lib/package-store.js';
import { defaultStateFile } from '../lib/paths.js';

function usage() {
  return [
    '用法：node scripts/simulate-sms.mjs [--state 文件] [--received-at ISO时间] [--stdin] [短信正文]',
    '',
    '不带正文时从标准输入读取；也可以把单条短信作为最后一个参数传入。',
    '示例：node scripts/simulate-sms.mjs --state ./tmp/state.json "【中通快递】请凭6-2-2228到..."',
  ].join('\n');
}

function parseArgs(argv) {
  const args = { stateFile: defaultStateFile(), receivedAt: undefined, stdin: false, textParts: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      console.log(usage());
      process.exit(0);
    } else if (arg === '--state') {
      args.stateFile = argv[++index];
    } else if (arg === '--received-at') {
      args.receivedAt = argv[++index];
    } else if (arg === '--stdin') {
      args.stdin = true;
    } else {
      args.textParts.push(arg);
    }
  }
  if (!args.stateFile) throw new Error('--state 缺少路径');
  return args;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let text = args.textParts.join(' ');
  if (args.stdin || !text.trim()) text = await readStdin();
  if (!text.trim()) throw new Error('没有收到短信正文');

  let receivedAt;
  if (args.receivedAt) {
    receivedAt = new Date(args.receivedAt);
    if (!Number.isFinite(receivedAt.getTime())) throw new Error(`无效时间：${args.receivedAt}`);
  }

  const store = createPackageStore({ stateFile: args.stateFile });
  const result = await ingestSms(store, text, { receivedAt, source: 'cli' });
  if (!result.matched) {
    console.log('不是取件短信，未入库。');
    return;
  }
  const item = result.package;
  const action = result.created ? '新增' : result.reopened ? '重新打开' : result.ignored ? '已取走且未变化，忽略' : '重复，已合并';
  const tracking = item.trackingTail ? `，运单尾号 ${item.trackingTail}` : '';
  console.log(`${action}：${item.pickupCode} @ ${item.location}${tracking}（${item.id}，${item.status}）`);
}

main().catch((error) => {
  console.error(`simulate-sms 失败：${error?.message ?? error}`);
  process.exitCode = 1;
});
