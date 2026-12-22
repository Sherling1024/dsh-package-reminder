#!/usr/bin/env node
import { createPackageStore } from '../lib/package-store.js';
import { defaultStateFile } from '../lib/paths.js';

function usage() {
  return '用法：node scripts/mark-picked.mjs [--state 文件] <包裹id或取件码>';
}

function parseArgs(argv) {
  const args = { stateFile: defaultStateFile(), query: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      console.log(usage());
      process.exit(0);
    } else if (arg === '--state') {
      args.stateFile = argv[++index];
    } else if (arg.startsWith('--')) {
      throw new Error(`未知参数：${arg}`);
    } else if (!args.query) {
      args.query = arg;
    } else {
      throw new Error(`多余的参数：${arg}`);
    }
  }
  if (!args.query) throw new Error(usage());
  if (!args.stateFile) throw new Error('--state 缺少路径');
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const store = createPackageStore({ stateFile: args.stateFile });
  const result = await store.markPicked(args.query);
  const item = result.package;
  if (!result.changed) {
    console.log(`${item.pickupCode} 已经是已取状态（${item.pickedAt ?? '未知时间'}）。`);
  } else {
    console.log(`已取走：${item.pickupCode} @ ${item.location}（${item.id}，${item.pickedAt}）`);
  }
}

main().catch((error) => {
  console.error(`mark-picked 失败：${error?.message ?? error}`);
  process.exitCode = 1;
});
