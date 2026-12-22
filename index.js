/**
 * dsh-package-reminder — host half.
 *
 * 阶段 1：把转发来的快递短信变成“待取包裹”状态。
 * 两个入口都是可选的：
 *   - HTTP Webhook：手机端（如 SmsForwarder）POST 短信到本机端口；
 *   - ntfy 轮询：手机端发布到 ntfy 话题，本机定时拉取，不需要 Tailscale。
 */
import { join } from 'node:path';

import { startIngestServer } from './lib/http-server.js';
import { createNtfyPoller } from './lib/ntfy.js';
import { createPackageStore } from './lib/package-store.js';
import { stateDir as defaultStateDir } from './lib/paths.js';

export const name = 'package-reminder';

function makeLogger(ctx) {
  try {
    if (typeof ctx?.logger === 'function') return ctx.logger('package-reminder');
  } catch {}
  return console;
}

function booleanConfig(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

export function apply(ctx, config = {}) {
  const log = makeLogger(ctx);
  const stateDir = config.stateDir || defaultStateDir();
  const stateFile = config.stateFile || join(stateDir, 'package-reminder.json');
  const store = createPackageStore({ stateFile });

  const httpConfig = config.http && typeof config.http === 'object' ? config.http : {};
  const httpEnabled = booleanConfig(httpConfig.enabled, true);
  const httpHost = httpConfig.host || '127.0.0.1';
  const httpPort = Number(httpConfig.port ?? 17654);
  const httpToken = httpConfig.token || process.env.PACKAGE_REMINDER_TOKEN || '';

  const ntfyConfig = config.ntfy && typeof config.ntfy === 'object' ? config.ntfy : {};
  const ntfyEnabled = booleanConfig(ntfyConfig.enabled, false);
  const ntfyTopic = ntfyConfig.topic || '';
  const ntfyToken = ntfyConfig.token || process.env.PACKAGE_REMINDER_NTFY_TOKEN || '';
  const ntfyStateFile = ntfyConfig.stateFile || join(stateDir, 'package-reminder-ntfy.json');
  const ntfyIntervalMs = Number(ntfyConfig.intervalMs ?? 15000);

  let server = null;
  let poller = null;
  let stopped = false;

  ctx.effect(() => {
    if (httpEnabled) {
      startIngestServer({
        store,
        host: httpHost,
        port: httpPort,
        token: httpToken,
        logger: log,
      }).then((started) => {
        if (stopped) {
          started.close();
          return;
        }
        server = started;
        const address = started.address();
        const actualPort = typeof address === 'object' && address ? address.port : httpPort;
        log.info?.(`[package-reminder] HTTP Webhook 已启动：http://${httpHost}:${actualPort}/sms`);
      }).catch((error) => {
        log.warn?.(`[package-reminder] HTTP Webhook 启动失败：${error?.message ?? error}`);
      });
    }

    if (ntfyEnabled) {
      if (!ntfyTopic) {
        log.warn?.('[package-reminder] 已启用 ntfy 但未配置 ntfy.topic，跳过轮询');
      } else {
        try {
          poller = createNtfyPoller({
            store,
            stateFile: ntfyStateFile,
            topic: ntfyTopic,
            baseUrl: ntfyConfig.baseUrl || 'https://ntfy.sh',
            token: ntfyToken,
            since: ntfyConfig.since || 'all',
            intervalMs: ntfyIntervalMs,
            logger: log,
          });
          poller.start();
          log.info?.(`[package-reminder] ntfy 轮询已启动（话题已隐藏），间隔 ${Math.round(ntfyIntervalMs / 1000)} 秒`);
        } catch (error) {
          log.warn?.(`[package-reminder] ntfy 轮询启动失败：${error?.message ?? error}`);
        }
      }
    }

    if (!httpEnabled && !ntfyEnabled) {
      log.warn?.('[package-reminder] HTTP 和 ntfy 都未启用，短信入口为空');
    }

    return () => {
      stopped = true;
      if (server) {
        server.close();
        server = null;
      }
      if (poller) {
        void poller.stop();
        poller = null;
      }
    };
  }, 'package-reminder: ingestion');
}
