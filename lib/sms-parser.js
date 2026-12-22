import { createHash } from 'node:crypto';

/**
 * 快递短信解析器。
 *
 * 输入是 SmsForwarder 转发过来的短信正文（纯文本），输出一条统一的包裹记录；
 * 不是取件短信时返回 null。解析是纯函数，方便单测和以后接入别的转发通道。
 */

const PICKUP_HINT = /(取件|取走|提取|自提|免费取|请凭|可凭|凭.{0,16}(?:到|取))/;
const CODE_DASHED = '[A-Za-z0-9]{1,8}(?:-[A-Za-z0-9]{1,8})+';
const CODE_DASHED_RE = new RegExp(CODE_DASHED, 'i');

const CARRIERS = [
  [/中通/, '中通快递'],
  [/极兔/, '极兔速递'],
  [/韵达/, '韵达快递'],
  [/顺丰/, '顺丰速运'],
  [/京东/, '京东快递'],
];

/** 统一全角冒号与空白，方便后面的正则匹配；不改变 rawText。 */
function normalizeForParse(text) {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\u3000/g, ' ')
    .replace(/：/g, ':')
    .trim();
}

function detectSource(text) {
  const match = text.match(/【([^】]{1,20})】/);
  return match ? match[1].trim() : null;
}

function detectCarrier(text) {
  for (const [pattern, name] of CARRIERS) {
    if (pattern.test(text)) return name;
  }
  return null;
}

function detectTrackingTail(text) {
  const patterns = [
    /运单尾号(?:为)?\s*([A-Za-z0-9]{3,})/i,
    /尾号\s*[:：]?\s*([A-Za-z0-9]{3,})/i,
    /顺丰快递\s*([A-Za-z0-9]{3,})/i,
    /快递单号\s*[:：]?\s*([A-Za-z0-9]{3,})/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match[1];
  }
  return null;
}

function extractCode(text) {
  const patterns = [
    // 取件码 E17-215 / 取件码 6-2-2228
    new RegExp(`取件码\\s*[:：]?\\s*(${CODE_DASHED})`, 'i'),
    // 请凭 6-2-2228 到 / 可凭 D-5667 到 / 凭 H-1744 免费取
    new RegExp(`凭\\s*(${CODE_DASHED})(?=\\s*(?:到|取|免费|可|$))`, 'i'),
    // 纯数字取件码：取件码 123456 / 请凭 123456 到
    /取件码\s*[:：]?\s*(\d{4,12})/,
    /凭\s*(\d{4,12})(?=\s*(?:到|取|免费|可|$))/,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match[1].toUpperCase();
  }
  return null;
}

function extractAddress(text) {
  const match = text.match(/地址\s*[:：]?\s*([^。\n]+)/);
  return match ? match[1].trim().replace(/[，,；;]$/, '') : null;
}

function detectLocation(text) {
  const explicitAddress = extractAddress(text);

  // 京东：不同短信会写“人工货架”或“网络教育学院京东自提点”，统一成同一个点，
  // 这样同一取件码的两次提醒才能合并。
  if (/京东/.test(text) && /(自提点|自提|人工货架)/.test(text)) {
    const detail = explicitAddress
      || text.match(/到([^。，,]{2,60}?京东自提点(?:人工货架)?)/)?.[1]?.trim()
      || null;
    return { location: '华南理工大学北区京东自提点', address: detail };
  }

  if (/菜鸟驿站/.test(text)) {
    const detail = explicitAddress
      || text.match(/(?:到|在)([^。，,]{2,60}?菜鸟驿站)(?:里面)?/)?.[1]?.trim()
      || null;
    return { location: '华南理工大学北区菜鸟驿站', address: detail };
  }

  if (/(校园服务中心|网院大楼)/.test(text)) {
    const detail = explicitAddress
      || text.match(/到([^。，,]{2,60}?(?:校园服务中心|网院大楼)[^。，,]*)/)?.[1]?.trim()
      || null;
    return { location: '华南理工大学北区校园服务中心', address: detail };
  }

  // 非华工北区的短信：尽量从“到……取件/取走/提取”里抓一个地点，不写死。
  const generic = text.match(/到([^。，,]{2,40}?)(?:取件|取走|提取|自提|免费取)/);
  if (generic) {
    return { location: generic[1].trim(), address: explicitAddress };
  }

  return null;
}

export function makePackageKey(pickupCode, location) {
  return `${String(location).trim()}::${String(pickupCode).trim().toUpperCase()}`;
}

export function makePackageId(pickupCode, location) {
  return createHash('sha256')
    .update(makePackageKey(pickupCode, location))
    .digest('hex')
    .slice(0, 12);
}

/**
 * 解析一条短信。
 *
 * @param {string} rawText 短信正文
 * @returns {null | {
 *   id: string, key: string, pickupCode: string, location: string,
 *   address: string|null, carrier: string|null, source: string|null,
 *   trackingTail: string|null, rawText: string
 * }}
 */
export function parsePackageSms(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;

  const original = rawText.trim();
  const text = normalizeForParse(original);

  if (!PICKUP_HINT.test(text)) return null;

  // 必须能识别出取件码与取件点，二者缺一就不入库，避免把验证码/广告当成包裹。
  const pickupCode = extractCode(text);
  if (!pickupCode) return null;

  const place = detectLocation(text);
  if (!place) return null;

  const source = detectSource(text);
  const carrier = detectCarrier(text);

  return {
    id: makePackageId(pickupCode, place.location),
    key: makePackageKey(pickupCode, place.location),
    pickupCode,
    location: place.location,
    address: place.address,
    carrier,
    source,
    trackingTail: detectTrackingTail(text),
    rawText: original,
  };
}

export function isDashedPickupCode(value) {
  return CODE_DASHED_RE.test(String(value));
}
