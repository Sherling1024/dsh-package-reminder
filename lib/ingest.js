import { parsePackageSms } from './sms-parser.js';

/**
 * 把一条转发来的短信写进待取清单。
 * 解析器返回 null（不是取件短信）时不算错误，返回 matched: false。
 */
export async function ingestSms(store, text, meta = {}) {
  const parsed = parsePackageSms(text);
  if (!parsed) return { matched: false };

  const result = await store.addPackage({
    ...parsed,
    receivedAt: meta.receivedAt,
    source: parsed.source || meta.source || null,
    device: meta.device || null,
  });

  return {
    matched: true,
    ...result,
  };
}
