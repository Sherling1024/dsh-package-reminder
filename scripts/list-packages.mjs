#!/usr/bin/env node
import { createPackageStore } from '../lib/package-store.js';
import { defaultStateFile } from '../lib/paths.js';

function usage() {
  return '用法：node scripts/list-packages.mjs [--state 文件] [--status pending|picked_up] [--json]';
}

function parseArgs(argv) {
  const args = { stateFile: defaultStateFile(), status: undefined, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      console.log(usage());
      process.exit(0);
    } else if (arg === '--state') {
      args.stateFile = argv[++index];
    } else if (arg === '--status') {
      args.status = argv[++index];
    } else if (arg === '--json') {
      args.json = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (!args.stateFile) throw new Error('--state 缺少路径');
  return args;
}

function statusText(status) {
  return status === 'pending' ? '待取' : '已取';
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const store = createPackageStore({ stateFile: args.stateFile });
  const items = store.list({ status: args.status });

  items.then((packages) => {
    if (args.json) {
      console.log(JSON.stringify(packages, null, 2));
      return;
    }
    if (!packages.length) {
      console.log('没有符合条件的包裹。');
      return;
    }
    console.log(`共 ${packages.length} 个包裹：`);
    packages.forEach((item, index) => {
      const tracking = item.trackingTail ? ` 运单尾号=${item.trackingTail}` : '';
      console.log(`${index + 1}. [${statusText(item.status)}] ${item.pickupCode} @ ${item.location} (${item.id})${tracking}`);
      console.log(`   入库 ${item.receivedAt}${item.pickedAt ? `，取走 ${item.pickedAt}` : ''}`);
    });
  }).catch((error) => {
    console.error(`list-packages 失败：${error?.message ?? error}`);
    process.exitCode = 1;
  });
}

main();
