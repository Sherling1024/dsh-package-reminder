#!/usr/bin/env node
import { startIngestServer } from '../lib/http-server.js';
import { createNtfyPoller } from '../lib/ntfy.js';
import { createPackageStore } from '../lib/package-store.js';
import { defaultNtfyStateFile, defaultStateFile } from '../lib/paths.js';

function usage() {
  return [
    '用法：node scripts/serve.mjs [选项]',
    '',
    '选项：',
    '  --state <文件>          包裹状态文件（默认 ~/.dsh/state/package-reminder.json）',
    '  --host <地址>           监听地址（默认 127.0.0.1；给手机直连可设 0.0.0.0）',
    '  --port <端口>           监听端口（默认 17654）',
    '  --token <令牌>          HTTP 鉴权令牌（也可用 PACKAGE_REMINDER_TOKEN）',
    '  --ntfy-topic <话题>     同时轮询 ntfy 话题（也可用 PACKAGE_REMINDER_NTFY_TOPIC）',
    '  --ntfy-base-url <地址>  ntfy 服务地址（默认 https://ntfy.sh）',
    '  --ntfy-token <令牌>     ntfy 访问令牌（也可用 PACKAGE_REMINDER_NTFY_TOKEN）',
    '  --ntfy-interval <毫秒>  轮询间隔（默认 15000）',
    '  --help                  显示本帮助',
  ].join('\n');
}

function parseArgs(argv) {
  const args = {
    stateFile: defaultStateFile(),
    ntfyStateFile: defaultNtfyStateFile(),
    host: process.env.PACKAGE_REMINDER_HOST || '127.0.0.1',
    port: Number(process.env.PACKAGE_REMINDER_PORT || 17654),
    token: process.env.PACKAGE_REMINDER_TOKEN || '',
    ntfyTopic: process.env.PACKAGE_REMINDER_NTFY_TOPIC || '',
    ntfyBaseUrl: process.env.PACKAGE_REMINDER_NTFY_BASE_URL || 'https://ntfy.sh',
    ntfyToken: process.env.PACKAGE_REMINDER_NTFY_TOKEN || '',
    ntfyInterval: Number(process.env.PACKAGE_REMINDER_NTFY_INTERVAL_MS || 15000),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value == null) throw new Error(`${arg} 缺少参数`);
      return value;
    };
    if (arg === '--help' || arg === '-h') {
      console.log(usage());
      process.exit(0);
    } else if (arg === '--state') {
      args.stateFile = next();
    } else if (arg === '--ntfy-state') {
      args.ntfyStateFile = next();
    } else if (arg === '--host') {
      args.host = next();
    } else if (arg === '--port') {
      args.port = Number(next());
    } else if (arg === '--token') {
      args.token = next();
    } else if (arg === '--ntfy-topic') {
      args.ntfyTopic = next();
    } else if (arg === '--ntfy-base-url') {
      args.ntfyBaseUrl = next();
    } else if (arg === '--ntfy-token') {
      args.ntfyToken = next();
    } else if (arg === '--ntfy-interval') {
      args.ntfyInterval = Number(next());
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (!args.stateFile) throw new Error('--state 缺少路径');
  if (!Number.isFinite(args.port)) throw new Error('端口必须是数字');
  if (!Number.isFinite(args.ntfyInterval) || args.ntfyInterval < 1000) throw new Error('ntfy 轮询间隔不能小于 1000 毫秒');
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const store = createPackageStore({ stateFile: args.stateFile });
  const server = await startIngestServer({
    store,
    host: args.host,
    port: args.port,
    token: args.token,
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : args.port;
  console.log(`HTTP Webhook 已启动：http://${args.host}:${actualPort}/sms`);
  console.log(`健康检查：http://${args.host}:${actualPort}/health`);
  if (!args.token) {
    console.log('未配置 token：只接受本机回环请求。给手机直连前请设置 --token。');
  }
  console.log(`状态文件：${args.stateFile}`);

  let poller = null;
  if (args.ntfyTopic) {
    poller = createNtfyPoller({
      store,
      stateFile: args.ntfyStateFile,
      topic: args.ntfyTopic,
      baseUrl: args.ntfyBaseUrl,
      token: args.ntfyToken,
      since: 'all',
      intervalMs: args.ntfyInterval,
      logger: console,
    });
    poller.start();
    console.log(`ntfy 轮询已启动（话题已隐藏），间隔 ${Math.round(args.ntfyInterval / 1000)} 秒`);
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n正在停止…');
    if (poller) await poller.stop();
    await new Promise((resolve) => server.close(resolve));
    process.exit(0);
  };
  process.once('SIGINT', () => { void shutdown(); });
  process.once('SIGTERM', () => { void shutdown(); });
}

main().catch((error) => {
  console.error(`serve 启动失败：${error?.message ?? error}`);
  process.exitCode = 1;
});
