/*!
 * 图标书签栏 —— 后台服务（MV3 Service Worker）
 *
 * 职责：
 *  1. 读取「书签栏」文件夹的树结构，按需发给内容脚本；
 *  2. 书签发生变化时，通知所有已注入的页面刷新；
 *  3. 兜底获取网站图标（转成 data URL），供页面 CSP 阻止扩展资源时使用。
 */
'use strict';

const FAVICON_TTL_OK = 30 * 60 * 1000;
const FAVICON_TTL_FAIL = 60 * 1000;
const FAVICON_CACHE_MAX = 800;

/** @type {Map<string, {value: string|null, time: number}>} */
const faviconCache = new Map();

/* 高清图标缓存：按站点来源（origin）缓存，同一站点多个书签共用。
 *
 * 成功抓到的图标永久保留，没有删除型 TTL：不访问的站点不会自己变。访问站点
 * 时，内容脚本把当前页面声明的图标候选交给后台：声明地址变了就立即下载新图
 * 比较；声明没变则按 checkedAt（上次成功联网确认时间）每 7 天最多复查一次。
 * 相同或抓取失败都继续用旧图。用户也可随时右键「刷新图标」强制重抓。
 * 只有手动刷新 / 清空、缓存结构版本变化，或站点数超过 HD_STORE_LIMIT
 * 被淘汰时，旧图标才会真正移除。 */
// 页面声明的候选地址没变时，距上次成功联网确认满这么久才重新下载图标核对
// 内容（7 天，与原生 favicon 的复查节奏一致）。这是「复查间隔」，不是删除
// 期限：未到期的图标照常命中，未访问的站点永不触发，没有定时器。
const HD_REVALIDATE_MS = 7 * 24 * 60 * 60 * 1000;
// 页面声明候选的上限。内容脚本与后台解析必须用同一上限与排序，候选指纹才能
// 对上；只影响记录与比较，真正下载时仍按 HD_MAX_CANDIDATES 截断。
const HD_DECLARED_MAX = 16;
// 访问复查失败（站点临时不可达、超时等）后的冷静期：保留旧图，期间再访问
// 同一站点也不重复联网；过了这段时间，下次访问才再试。
const HD_VISIT_RETRY_MS = 30 * 60 * 1000;
// 「这个站点没有可用高清图标」也要记住，否则每次重启都白抓一遍。
// 但**不能记太久**：用户访问过站点后，Chrome 自己的图标库里就有图标了，
// 太长的失败记录会把这段时间全挡住 —— 表现就是「首字母块永远不更新」。
// 30 分钟足够避免同一批书签反复重抓，又不至于把新图标挡住。
const HD_TTL_FAIL = 30 * 60 * 1000;
// 内存缓存条数。与 HD_STORE_LIMIT 保持同一量级，否则持久化能存 2000 个、
// 内存却只留 600 个，大量命中会退化成「每次都读盘」。
const HD_CACHE_MAX = 2000;
const HD_MIN_SIZE = 48;           // 低于这个真实像素就认为不够清晰
const HD_ACCEPT_SIZE = 32;        // 没有更好的时，32px 也收（总比 16px 强）
const HD_BUDGET_MS = 3500;        // 单个站点的抓取总预算，超时就用已拿到的最好结果
// 读首页 HTML 的超时。部分站点首页近 1 MB，2.5 s 在网络稍慢时就会超时，
// 超时后只剩兜底路径（/apple-touch-icon.png 之类），拿不到它声明的 144px 图标。
const HD_HTML_TIMEOUT_MS = 6000;
const HD_IMAGE_TIMEOUT_MS = 2500; // 单张图片的超时
const HD_MAX_BYTES = 512 * 1024;  // 单个图标体积上限
const HD_HTML_BYTES = 300 * 1024; // 只读页面开头这么多字节来解析 <link>
const HD_MAX_CANDIDATES = 4;      // 每个站点最多试几个候选图标（串行，命中就停）

/* 扩展读不到首页 HTML 的站点：直接尝试其页面实际声明的静态图标地址。
 * chromewebstore.google.com 是 Chrome 的受保护源，Service Worker 里 fetch 首页
 * 会被当成跨域请求拦截（实测 CDP：MissingAllowOriginHeader），解析不到 <link rel=icon>；
 * 它的 /favicon.ico、/apple-touch-icon*.png 又全部 404，只有下面这些 ssl.gstatic.com
 * 上的图标能正常下载（144px PNG）。HTML 能读到时候选仍以页面声明为准。 */
const CHROME_WEB_STORE_ICONS = [
  'https://ssl.gstatic.com/chrome/webstore/images/icon_144px.png',
  'https://ssl.gstatic.com/chrome/webstore/images/icon_96px.png',
  'https://ssl.gstatic.com/chrome/webstore/images/icon_48px.png'
];
const HD_KNOWN_FALLBACK_ICONS = new Map([
  // 新版商店域名。
  ['https://chromewebstore.google.com', CHROME_WEB_STORE_ICONS],
  // 旧版商店域名：旧书签仍是 https://chrome.google.com/webstore/...，访问时 301 到新站，
  // 但缓存按书签原 URL 的 origin 记；旧域名同样是受保护源，读不到 HTML 也取不到 /favicon.ico。
  ['https://chrome.google.com', CHROME_WEB_STORE_ICONS]
]);

/* 持久化缓存：Service Worker 一重启内存就清空，只靠内存缓存会让每个书签
 * 在每次浏览器重启后都重新抓一遍首页 + 若干张图，几十个站点叠加就是
 * 「连接数爆炸」。把结果落到 chrome.storage.local，重启后直接命中。 */
const HD_STORE_PREFIX = 'hd:';
const HD_STORE_INDEX = 'hd:__index__';

/* 书签栏树的本地缓存。内容脚本启动时直接读它渲染首帧，不必等 Service Worker
 * 冷启动——浏览器刚重启时唤醒后台要几百毫秒到数秒，那段时间书签栏只能空着，
 * 表现就是「要等网站加载出来书签栏才出现」。图标缓存早已是同一套做法。 */
const TREE_STORE_KEY = 'ibb:tree-cache';
const TREE_STORE_VER = 1;
/* 缓存结构版本：改了图标挑选逻辑（比如 v1.28.2 起排除 mask-icon）就加一，
 * 旧条目读取时按「无缓存」处理，自动重抓覆盖，不会让旧错误图标一直沿用。 */
const HD_CACHE_VER = 2;
// 声明了 unlimitedStorage，配额不再是硬约束；单条上限放宽到 160KB，
// 这样 100KB 级别的大图标也能落盘，不会每次重启重抓。
const HD_STORE_MAX_BYTES = 160 * 1024;
// 最多保留多少个站点。原来定 400，但书签多的人（800+ 站点）会长期超限：
// 每次抓新图标都要淘汰一批旧站点，被淘汰的下次打开又要重抓，形成
// 「图标先变占位块、再慢慢变回来」的抖动。有 unlimitedStorage，
// 体积不是约束（2000 站点约 40 MB），放宽到 2000 留足余量。
const HD_STORE_LIMIT = 2000;

// 单次补抓上限。书签栏首屏可能有几十个图标，这里要足够覆盖它们；
// 但也不能无限大，否则一个页面就能把并发闸门挤满。
// 真正的并发仍由 withHdSlot（同时 2 个）控制，这里只是队列长度。
const HD_WARM_MAX = 48;

/* 缓存命中统计：让用户能在设置面板里自己确认「到底有没有走缓存」。 */
const hdStats = {
  memoryHits: 0,
  storeHits: 0,
  fetches: 0,
  persisted: 0,
  persistFailed: 0,
  tooLarge: 0
};

/** @type {Map<string, {value: string|null, time: number, failedAt?: number, checkedAt?: number, sourceUrl?: string, pageKey?: string, pageUrl?: string}>} */
const hdIconCache = new Map();
/** @type {Map<string, Promise<{value: string, sourceUrl: string, pageKey: string, pageUrl: string}|null>>} */
const hdInflight = new Map();
/** @type {Set<string>} 正在执行访问复查（候选比对 / 周期复查）的 origin，避免多标签页重复请求 */
const hdRefreshing = new Set();

/* 全局限并发：同时最多抓 2 个站点。没有这道闸门时，一屏几十个书签会
 * 在同一瞬间各自发起首页请求，浏览器的连接数直接拉满。 */
const HD_CONCURRENCY = 2;
let hdActive = 0;
/** @type {Array<() => void>} */
const hdQueue = [];

/**
 * 排队执行，保证同一时刻只有 HD_CONCURRENCY 个站点在抓取。
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function withHdSlot(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      hdActive += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          hdActive -= 1;
          const next = hdQueue.shift();
          if (next) next();
        });
    };
    if (hdActive < HD_CONCURRENCY) run();
    else hdQueue.push(run);
  });
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* ------------------------------------------------------------------ */
/* 图标                                                                */
/* ------------------------------------------------------------------ */

/**
 * 构造 Chrome 内置的 favicon 取图地址（需要 manifest 中的 "favicon" 权限）。
 * @param {string} pageUrl 目标网页地址
 * @param {number} size 期望像素尺寸
 */
function faviconUrl(pageUrl, size) {
  return (
    chrome.runtime.getURL('/_favicon/') +
    '?pageUrl=' + encodeURIComponent(pageUrl) +
    '&size=' + size
  );
}

/**
 * ArrayBuffer 转 base64（分块，避免超长参数导致栈溢出）。
 * @param {ArrayBuffer} buffer
 */
function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/* Chrome 的 /_favicon/ 对「图标库里没有这个站点」的情况会返回一张固定的
 * 601 字节地球占位图（实测任意不存在的域名返回的字节完全一致）。
 * 它长得像图标，但其实等于「没有图标」—— 必须识别出来，否则会把它当真实
 * 图标缓存下来，书签就永远顶着一张地球，永远不更新。 */
const GLOBE_PROBE_URL = 'https://ibb-globe-probe.invalid/';
let globeSignature = null; // Promise<string|null>

/**
 * 取 Chrome 地球占位图的 base64 指纹（进程内只算一次）。
 * @returns {Promise<string|null>}
 */
function getGlobeSignature() {
  if (globeSignature) return globeSignature;
  globeSignature = (async () => {
    try {
      const response = await fetch(faviconUrl(GLOBE_PROBE_URL, 32));
      if (!response.ok) return null;
      const blob = await response.blob();
      if (!blob || !blob.size) return null;
      return toBase64(await blob.arrayBuffer());
    } catch {
      return null;
    }
  })();
  return globeSignature;
}

/**
 * 获取网站图标的 data URL，带内存缓存。
 * @param {string} pageUrl
 * @param {number} size
 * @returns {Promise<string|null>}
 */
async function getFaviconDataUrl(pageUrl, size = 32) {
  const key = size + '|' + pageUrl;
  const cached = faviconCache.get(key);
  if (cached) {
    const ttl = cached.value ? FAVICON_TTL_OK : FAVICON_TTL_FAIL;
    if (Date.now() - cached.time < ttl) return cached.value;
  }

  let value = null;
  try {
    const response = await fetch(faviconUrl(pageUrl, size));
    if (response.ok) {
      const blob = await response.blob();
      if (blob && blob.size > 0) {
        const b64 = toBase64(await blob.arrayBuffer());
        // 地球占位图 = 「图标库里没有」，当作拿不到，交给上层降级
        const globe = await getGlobeSignature();
        if (!globe || b64 !== globe) {
          value = 'data:' + (blob.type || 'image/png') + ';base64,' + b64;
        }
      }
    }
  } catch (error) {
    console.warn('[图标书签栏] 获取网站图标失败：', pageUrl, error);
  }

  if (faviconCache.size >= FAVICON_CACHE_MAX) faviconCache.clear();
  faviconCache.set(key, { value, time: Date.now() });
  // 本地图标库的兜底图也持久化到该 origin 的记录里（可选字段 fallback）。
  // 高清抓不到时，下次重启首帧就能直接显示上次的兜底图，不再先闪首字母。
  if (value) await persistFallbackIcon(pageUrl, value);
  return value;
}

/* ------------------------------------------------------------------ */
/* 高清图标                                                            */
/*                                                                     */
/* 背景：Chrome 的 /_favicon/ 走本地图标库，而库里绝大多数条目只有        */
/* 16×16 像素，在 2x / 2.5x 屏幕上放大后必然发虚。这里绕过图标库，直接     */
/* 去网站抓它自己声明的高清图标（apple-touch-icon / link rel=icon）。     */
/* ------------------------------------------------------------------ */

/**
 * 读出图片的真实像素尺寸（解析文件头，不解码整张图）。
 * @param {Uint8Array} bytes
 * @returns {{width: number, height: number}|null}
 */
function imageSize(bytes) {
  // PNG
  if (bytes.length > 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  // ICO：遍历目录，取最大的一张
  if (bytes.length > 6 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    const count = bytes[4] | (bytes[5] << 8);
    let best = 0;
    for (let i = 0; i < count; i += 1) {
      const offset = 6 + i * 16;
      if (offset + 16 > bytes.length) break;
      const w = bytes[offset] || 256;
      const h = bytes[offset + 1] || 256;
      best = Math.max(best, Math.min(w, h));
    }
    return best ? { width: best, height: best } : null;
  }
  // GIF
  if (bytes.length > 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { width: bytes[6] | (bytes[7] << 8), height: bytes[8] | (bytes[9] << 8) };
  }
  // WebP（VP8X）
  if (bytes.length > 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    if (bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x58) {
      const w = 1 + ((bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) & 0xffffff);
      const h = 1 + ((bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) & 0xffffff);
      return { width: w, height: h };
    }
    return null;
  }
  return null;
}

/**
 * 抓一张图片，返回 data URL 与真实尺寸。
 * @param {string} url
 * @returns {Promise<{dataUrl: string, size: number}|null>}
 */
async function fetchImage(url) {
  try {
    const response = await fetch(url, {
      credentials: 'omit',
      redirect: 'follow',
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(HD_IMAGE_TIMEOUT_MS)
    });
    if (!response.ok) return null;
    const blob = await response.blob();
    if (!blob || blob.size === 0 || blob.size > HD_MAX_BYTES) return null;
    if (!/^image\//i.test(blob.type || '')) return null;

    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const dim = imageSize(bytes);
    const side = dim ? Math.min(dim.width, dim.height) : 0;
    // SVG 是矢量的，任何尺寸都清晰
    const isVector = /svg/i.test(blob.type || '');
    if (!isVector && side < HD_ACCEPT_SIZE) return null;

    return {
      dataUrl: 'data:' + (blob.type || 'image/png') + ';base64,' + toBase64(buffer),
      size: isVector ? 9999 : side
    };
  } catch {
    return null;
  }
}

/**
 * 只读响应流的开头若干字节，读到就断开。
 *
 * 首页动辄近 1 MB，但 <link rel=icon> 都在 <head> 里，前 300 KB 足够。
 * 用流式读取可以在拿够字节后立刻取消，不必等整页下载完 ——
 * 这对慢站点很关键：不这样做就会把整个超时预算耗在下载无关的正文上。
 *
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readStreamHead(response, maxBytes) {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  if (!response.body || typeof response.body.getReader !== 'function') {
    // 没有流支持（或已被消费）就退回整块读取，行为与旧版一致
    const buffer = await response.arrayBuffer();
    return decoder.decode(buffer.slice(0, maxBytes));
  }
  const reader = response.body.getReader();
  /** @type {Uint8Array[]} */
  const parts = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length) {
        parts.push(value);
        total += value.length;
      }
    }
  } finally {
    // 读够了就主动断开，别把剩余正文也拉下来
    try {
      await reader.cancel();
    } catch {
      /* 已经结束或不可取消，忽略 */
    }
  }
  const merged = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const part of parts) {
    if (offset >= merged.length) break;
    const take = Math.min(part.length, merged.length - offset);
    merged.set(part.subarray(0, take), offset);
    offset += take;
  }
  return decoder.decode(merged);
}

/**
 * 从页面 HTML 里找出所有候选图标，分成两组。
 *
 * 为什么要分组：`rel="icon"` 是浏览器标签页用的图标，专门为小尺寸设计；
 * `apple-touch-icon` 是给 iOS 主屏用的，很多站点直接放带文字的完整 logo
 * （有的站点把站名做成整块图片，有的干脆放一张 512px 的网页 banner）。
 * 这类图缩到书签栏 18px 就完全认不出了，而浏览器自己显示的正是标签页图标。
 * 所以优先用 rel="icon"，拿不到够清晰的才退回 apple-touch-icon。
 *
 * @param {string} html
 * @param {string} baseUrl
 * @returns {{icon: string[], touch: string[]}}
 */
function iconCandidatesFromHtml(html, baseUrl) {
  /** @type {{url: string, size: number, kind: 'icon'|'touch'}[]} */
  const found = [];
  const linkPattern = /<link\b[^>]*>/gi;
  let match;
  while ((match = linkPattern.exec(html))) {
    const tag = match[0];
    // rel 可能是 "shortcut icon" 这种带空格的值，引号内要整体取出来
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    if (!relMatch) continue;
    const rel = (relMatch[1] || relMatch[2] || relMatch[3] || '').toLowerCase().trim();
    // 只认浏览器标签页真正会用到的 rel=icon / apple-touch-icon。
    // 刻意排除 rel=mask-icon：它是 Safari 固定标签页专用的单色蒙版 SVG，
    // Chrome 从不拿它当标签页图标。以前把它当候选、又因 .svg 被抬到 9999，
    // 排序后它总排第一，于是书签栏显示成黑色剪影，和浏览器标签页的
    // 彩色 favicon 对不上（不少站点都会中招）。
    const isIconRel =
      rel.split(/\s+/).some((token) => token === 'icon') ||
      rel.indexOf('apple-touch-icon') !== -1;
    if (!isIconRel) {
      continue;
    }

    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    if (!hrefMatch) continue;
    const href = hrefMatch[1] || hrefMatch[2] || hrefMatch[3] || '';
    if (!href) continue;

    let size = 0;
    const sizesMatch = /\bsizes\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    if (sizesMatch) {
      const rawSizes = sizesMatch[1] || sizesMatch[2] || sizesMatch[3] || '';
      const parts = rawSizes.toLowerCase().split(/\s+/);
      for (const part of parts) {
        if (part === 'any') { size = Math.max(size, 9999); continue; }
        const num = parseInt(part, 10);
        if (Number.isFinite(num)) size = Math.max(size, num);
      }
    }
    const isTouch = rel.indexOf('apple-touch-icon') !== -1;
    if (isTouch) size = Math.max(size, 152);
    if (/\.svg(\?|$)/i.test(href)) size = Math.max(size, 9999);

    try {
      found.push({
        url: new URL(href, baseUrl).href,
        size,
        kind: isTouch ? 'touch' : 'icon'
      });
    } catch {
      /* 非法地址直接跳过 */
    }
  }
  found.sort((a, b) => b.size - a.size);
  const pick = (kind) => found.filter((item) => item.kind === kind).map((item) => item.url);
  return { icon: pick('icon'), touch: pick('touch') };
}

/**
 * 规整页面声明的图标候选：只接受 http(s) 绝对地址，按原顺序截断。
 * 后台解析首页 HTML 与内容脚本上报 DOM 声明都走这里，保证两侧指纹一致。
 * @param {{icon?: string[], touch?: string[]}|null|undefined} parsed
 * @returns {{icon: string[], touch: string[]}}
 */
function sanitizeDeclaredCandidates(parsed) {
  /** @type {{icon: string[], touch: string[]}} */
  const out = { icon: [], touch: [] };
  for (const kind of ['icon', 'touch']) {
    const list = parsed && Array.isArray(parsed[kind]) ? parsed[kind] : [];
    for (const raw of list) {
      if (out[kind].length >= HD_DECLARED_MAX) break;
      if (typeof raw !== 'string' || !raw || raw.length > 4096) continue;
      try {
        const url = new URL(raw);
        if (!/^https?:$/.test(url.protocol)) continue;
        out[kind].push(url.href);
      } catch {
        /* 非法地址不参与指纹，也不会被下载 */
      }
    }
  }
  return out;
}

/**
 * 页面声明的图标候选指纹。空声明与未知都返回空串：此时不能据此判断
 * “图标地址变了”，只能交给周期复查或首页抓取兜底。
 * @param {{icon: string[], touch: string[]}} parsed
 */
function hdDeclaredKey(parsed) {
  const icon = parsed && Array.isArray(parsed.icon) ? parsed.icon : [];
  const touch = parsed && Array.isArray(parsed.touch) ? parsed.touch : [];
  if (!icon.length && !touch.length) return '';
  return JSON.stringify({ icon, touch });
}

/**
 * 去掉 URL 的 #片段，用于记录与比较页面地址。
 * @param {string} raw
 */
function hdStripHash(raw) {
  try {
    const url = new URL(raw);
    url.hash = '';
    return url.href;
  } catch {
    return '';
  }
}

/**
 * 页面身份：同一 origin + pathname 视为同一页面（忽略查询串与 hash）。
 * 用于判断访问的是否就是当初读取图标声明的那一页（通常是首页）。
 * @param {string} raw
 */
function hdPageIdentity(raw) {
  try {
    const url = new URL(raw);
    return url.origin + url.pathname;
  } catch {
    return '';
  }
}

/**
 * 把备份里的书签树写回书签栏。
 *
 * @param {any[]} nodes 备份里的纯数据树
 * @param {boolean} replace 是否先清空书签栏
 * @returns {Promise<{createdBookmarks: number, createdFolders: number, removedBookmarks: number, removedFolders: number}>}
 */
async function restoreBookmarks(nodes, replace) {
  const barId = '1';
  let createdBookmarks = 0;
  let createdFolders = 0;
  let removedBookmarks = 0;
  let removedFolders = 0;

  // 导入期间静音变更广播，避免上千条书签触发上千次广播把通道拖垮。
  // 从「清空旧书签」的第一步就要开始静音：中间删除若触发广播与缓存回收，
  // 会把马上要恢复的旧站点图标先清掉，也会让页面在导入中途闪一次空栏。
  importInFlight += 1;
  try {
    if (replace) {
      const existing = await chrome.bookmarks.getChildren(barId);
      for (const child of existing) {
        const counts = await countSubtree(child);
        try {
          await chrome.bookmarks.removeTree(child.id);
          removedBookmarks += counts.bookmarks;
          removedFolders += counts.folders;
        } catch {
          /* 单条删不掉就跳过 */
        }
      }
    }

    const walk = async (list, parentId) => {
      for (const item of list || []) {
        if (!item || typeof item !== 'object') continue;
        const title = typeof item.title === 'string' ? item.title : '';
        try {
          if (typeof item.url === 'string' && item.url) {
            await chrome.bookmarks.create({ parentId, title, url: item.url });
            createdBookmarks += 1;
          } else {
            const folder = await chrome.bookmarks.create({
              parentId,
              title: title || '导入的文件夹'
            });
            createdFolders += 1;
            if (Array.isArray(item.children) && item.children.length) {
              await walk(item.children, folder.id);
            }
          }
        } catch {
          /* 单条失败不影响其余 */
        }
      }
    };
    await walk(nodes, barId);
  } finally {
    importInFlight = Math.max(0, importInFlight - 1);
    if (importInFlight === 0) scheduleBroadcast();
  }

  return { createdBookmarks, createdFolders, removedBookmarks, removedFolders };
}

/**
 * 把书签树压成只含 title / url / children 的纯数据，用于备份。
 * 去掉 id、parentId、dateAdded 等与具体浏览器实例绑定的字段。
 * @param {chrome.bookmarks.BookmarkTreeNode[]} nodes
 * @returns {any[]}
 */
function simplifyForBackup(nodes) {
  const out = [];
  for (const node of nodes || []) {
    if (typeof node.url === 'string') {
      out.push({ title: node.title || node.url, url: node.url });
    } else {
      out.push({ title: node.title || '', children: simplifyForBackup(node.children || []) });
    }
  }
  return out;
}

/**
 * 数备份树里的书签与文件夹数量。
 * @param {any[]} nodes
 */
function countBackupNodes(nodes) {
  let bookmarks = 0;
  let folders = 0;
  const walk = (list) => {
    for (const item of list || []) {
      if (!item) continue;
      if (typeof item.url === 'string') bookmarks += 1;
      else {
        folders += 1;
        walk(item.children);
      }
    }
  };
  walk(nodes);
  return { bookmarks, folders };
}

/**
 * 判断候选是否来自 apple-touch-icon（含兜底路径）。
 * 这类图标常是带文字的完整 logo，只在没有标签页图标可用时才采用。
 * @param {string} url
 */
function isTouchCandidate(url) {
  return /apple-touch-icon/i.test(url);
}

/**
 * 一条缓存记录现在还能不能拿来显示。
 * 成功的图标（非空字符串）永不作废；只有「抓过但没图标」的失败记录会过期。
 * @param {string|null} value
 * @param {number} time
 * @param {number} [now]
 */
function hdRecordUsable(value, time, now = Date.now()) {
  if (typeof value === 'string' && value) return true;
  return typeof time === 'number' && Number.isFinite(time) && now - time < HD_TTL_FAIL;
}

/**
 * 用户访问了某个已缓存图标的站点，现在是否该后台复查一次。
 * 成功缓存不按时间过期，只在访问时触发；这里只挡住复查失败后的短冷却。
 * 成功的周期复查（7 天）由 refreshHdIconAfterVisit 按 checkedAt 判断。
 */
function hdVisitRefreshAllowed(record, now = Date.now()) {
  if (!record || !(typeof record.value === 'string' && record.value)) return false;
  if (typeof record.time !== 'number' || !Number.isFinite(record.time)) return false;
  const failedAt = typeof record.failedAt === 'number' && Number.isFinite(record.failedAt)
    ? record.failedAt
    : 0;
  return now - failedAt >= HD_VISIT_RETRY_MS;
}

/**
 * 按清晰度规则串行尝试候选图标，命中即停，返回选中的图与它的来源 URL。
 * @param {string[]} candidates
 * @returns {Promise<{dataUrl: string, url: string}|null>}
 */
async function pickBestHdIcon(candidates) {
  // 串行试，命中即停。以前是 6 个并行抓，一个站点瞬间就是 6 条连接；
  // 改成串行后绝大多数站点 1~2 次请求就结束。
  //
  // 关键取舍：只要拿到了 rel="icon" 这一档的可用图标（≥32px），就不再
  // 去看 apple-touch-icon。后者经常是带文字的完整 logo —— 有的是整块
  // 站名图片，有的直接放了一张 512px 的网页 banner（带 WEB 角标），
  // 缩到书签栏 18px 完全认不出是什么。宁可 32px 略糊，也要形状正确：
  // 用户认得的是浏览器标签页上那个图标，不是站点的主视觉图。
  const unique = Array.from(new Set(candidates)).slice(0, HD_MAX_CANDIDATES + 2);
  let best = null;
  for (const url of unique) {
    const image = await fetchImage(url).catch(() => null);
    if (!image) continue;
    if (image.size >= HD_MIN_SIZE) return { dataUrl: image.dataUrl, url }; // 够清晰，直接用它
    if (image.size >= HD_ACCEPT_SIZE && (!best || image.size > best.size)) {
      best = { dataUrl: image.dataUrl, url, size: image.size };
      // 标签页图标已到手，且这是 rel=icon 档的最后机会 —— 后面全是
      // apple-touch-icon / 兜底路径，直接用这张，不再往下试。
      if (!isTouchCandidate(url)) return { dataUrl: image.dataUrl, url };
    }
  }
  return best ? { dataUrl: best.dataUrl, url: best.url } : null;
}

/**
 * 联网抓取一个站点的图标及来源元数据，不读写缓存。同一 origin 同时只有
 * 一个首页抓取任务（冷抓取、手动刷新、访问复查的首页兜底共用）。
 *
 * 返回的元数据：
 * - sourceUrl：实际选中的图标地址，下次按周复查同一 URL 的内容变化；
 * - pageKey：读取声明时页面给出的候选指纹（空串表示没读到声明）；
 * - pageUrl：读取声明的页面地址（通常为首页最终地址，跟随重定向）。
 *
 * @param {string} origin
 * @returns {Promise<{value: string, sourceUrl: string, pageKey: string, pageUrl: string}|null>}
 */
function fetchHdIconDetailsFromNetwork(origin) {
  const running = hdInflight.get(origin);
  if (running) return running;
  hdStats.fetches += 1;
  const task = withHdSlot(async () => {
    let parsed = { icon: [], touch: [] };
    let pageKey = '';
    let pageUrl = origin + '/';

    // 1. 读首页，解析它自己声明的图标
    try {
      const response = await fetch(origin + '/', {
        credentials: 'omit',
        redirect: 'follow',
        headers: { 'User-Agent': BROWSER_UA },
        signal: AbortSignal.timeout(HD_HTML_TIMEOUT_MS)
      });
      if (response.ok) {
        // 只读开头这么多字节就够解析 <link> 了，不必等整个首页下载完。
        // 首页动辄近 1 MB，读完再截前 300 KB 纯属浪费，
        // 网络稍慢就会把 2.5 s 超时耗光，于是拿不到它声明的 144px 图标。
        const html = await readStreamHead(response, HD_HTML_BYTES);
        pageUrl = hdStripHash(response.url || origin + '/') || origin + '/';
        parsed = sanitizeDeclaredCandidates(iconCandidatesFromHtml(html, response.url || origin + '/'));
        pageKey = hdDeclaredKey(parsed);
      }
    } catch {
      /* 首页取不到就只靠下面的兜底 */
    }

    // 2. 常见的高清图标兜底路径。favicon.ico 放前面：
    //    它才是浏览器标签页实际用的图标，形状最接近用户预期。
    const candidates = [
      ...parsed.icon,
      ...parsed.touch,
      ...(HD_KNOWN_FALLBACK_ICONS.get(origin) || []),
      origin + '/favicon.ico',
      origin + '/apple-touch-icon.png',
      origin + '/apple-touch-icon-precomposed.png'
    ];
    const picked = await pickBestHdIcon(candidates);
    if (!picked) return null;
    return { value: picked.dataUrl, sourceUrl: picked.url, pageKey, pageUrl };
  }).finally(() => {
    // 只清理自己这一轮；期间若被 forget 后发起了新请求，不能误删新的。
    if (hdInflight.get(origin) === task) hdInflight.delete(origin);
  });
  hdInflight.set(origin, task);
  return task;
}

/**
 * 只要 data URL 的兼容包装（诊断与测试使用）。
 * @param {string} origin
 * @returns {Promise<string|null>}
 */
async function fetchHdIconFromNetwork(origin) {
  const details = await fetchHdIconDetailsFromNetwork(origin);
  return details ? details.value : null;
}

/**
 * 为一个站点找出最清晰可用的图标，结果转成 data URL。
 * 缓存命中（包括很久以前抓的）立即返回；真正没有可用记录的站点才走网络。
 * @param {string} pageUrl
 * @returns {Promise<string|null>}
 */
async function resolveHdIcon(pageUrl) {
  let origin;
  try {
    const parsed = new URL(pageUrl);
    if (!/^https?:$/.test(parsed.protocol)) return null;
    origin = parsed.origin;
  } catch {
    return null;
  }

  const cached = hdIconCache.get(origin);
  if (cached && hdRecordUsable(cached.value, cached.time)) {
    hdStats.memoryHits += 1;
    return cached.value;
  }
  if (hdInflight.has(origin)) {
    const running = await hdInflight.get(origin);
    return running ? running.value : null;
  }

  // 内存里没有（多半是 Service Worker 刚被重启）：先查持久化缓存，
  // 命中就直接用，一个网络请求都不发。时间用原始写入时间，不能把旧图
  // 伪装成刚抓的。
  const stored = await readStoredHdRecord(origin);
  if (stored) {
    hdIconCache.set(origin, recordToMemory(stored));
    hdStats.storeHits += 1;
    return stored.value;
  }
  // await 期间别的书签可能已经把这个站点抓起来了，直接复用它的 Promise
  if (hdInflight.has(origin)) {
    const running = await hdInflight.get(origin);
    return running ? running.value : null;
  }

  const details = await fetchHdIconDetailsFromNetwork(origin);
  const value = details ? details.value : null;
  const time = Date.now();
  evictMemoryIcons();
  /** @type {{value: string|null, time: number, checkedAt?: number, sourceUrl?: string, pageKey?: string, pageUrl?: string}} */
  const record = { value, time };
  const stamp = { time };
  if (value && details) {
    // 冷抓取成功：记录选中的图标地址、读取声明的页面与候选指纹，
    // 之后访问时才能判断“声明地址变了没有”以及按周复查同一 URL。
    record.checkedAt = time;
    record.sourceUrl = details.sourceUrl;
    record.pageKey = details.pageKey;
    record.pageUrl = details.pageUrl;
    stamp.checkedAt = time;
    stamp.sourceUrl = details.sourceUrl;
    stamp.pageKey = details.pageKey;
    stamp.pageUrl = details.pageUrl;
  }
  hdIconCache.set(origin, record);
  // 必须 await：MV3 里 sendResponse 之后 Service Worker 可能立刻被回收，
  // 之前的 fire-and-forget 写法会让写盘静默丢失 —— 这正是「重启浏览器后
  // 图标又全部重新抓一遍」的根因。
  const outcome = await persistHdIcon(origin, value, stamp).catch(() => 'failed');
  if (outcome === 'ok') hdStats.persisted += 1;
  else if (outcome === 'too-large') hdStats.tooLarge += 1;
  else hdStats.persistFailed += 1;
  return value;
}

/**
 * 用户实际打开某站点页面后的静默复查。只处理已缓存成功图标的 origin：
 *
 * 1. 内容脚本上报当前页面 DOM 声明的候选（icon + apple-touch-icon）：
 *    - 与记录中的声明指纹不同、且访问的就是当初读取声明的页面（通常首页）：
 *      立即按清晰度规则下载新候选；内容变了才替换并推送。
 *    - 指纹相同：图标地址没变，纯命中，不联网。
 * 2. 距上次成功确认（checkedAt，旧记录退回 time）满 HD_REVALIDATE_MS：
 *    - 声明未变：只重新下载 sourceUrl 核对内容（不抓首页 HTML）。
 *    - 页面没提供候选、访问的是子页面或旧记录缺元数据：回首页抓取兜底。
 * 3. 抓取失败或空结果：保留旧图、原 time/checkedAt，只记 failedAt，
 *    沿用 HD_VISIT_RETRY_MS 冷却；成功后清 failedAt 并刷新 checkedAt。
 *
 * 没有任何定时器或到期扫描，未访问的站点不会被调用到这里。
 * @param {string} origin
 * @param {{url?: string, candidates?: {icon?: string[], touch?: string[]}}} [visit]
 * @returns {Promise<{origin: string, dataUrl: string, changed: boolean, failed?: boolean}|null>}
 */
async function refreshHdIconAfterVisit(origin, visit = {}) {
  let record = hdIconCache.get(origin);
  if (!record) {
    const stored = await readStoredHdRecord(origin);
    if (stored) {
      record = recordToMemory(stored);
      hdIconCache.set(origin, record);
    }
  }
  const now = Date.now();
  if (!record || !hdVisitRefreshAllowed(record, now)) return null;
  // 已有抓取（冷缓存首次抓取或另一标签页的访问复查）在跑，不重复发请求。
  if (hdInflight.has(origin) || hdRefreshing.has(origin)) return null;

  const oldValue = record.value;
  const oldTime = record.time;
  const oldCheckedAt = typeof record.checkedAt === 'number' && Number.isFinite(record.checkedAt)
    ? record.checkedAt
    : oldTime;
  const oldMeta = {
    checkedAt: oldCheckedAt,
    sourceUrl: typeof record.sourceUrl === 'string' ? record.sourceUrl : '',
    pageKey: typeof record.pageKey === 'string' ? record.pageKey : '',
    pageUrl: typeof record.pageUrl === 'string' ? record.pageUrl : ''
  };
  // 旧版本记录只有 value/time/failedAt；缺任一来源字段就先回首页抓一次补齐。
  const hasMeta = Boolean(
    oldMeta.sourceUrl && oldMeta.pageUrl &&
    typeof record.pageKey === 'string' &&
    typeof record.checkedAt === 'number' && Number.isFinite(record.checkedAt)
  );

  const visitUrl = typeof visit.url === 'string' ? hdStripHash(visit.url) : '';
  const visitCandidates = sanitizeDeclaredCandidates(visit.candidates);
  const visitKey = hdDeclaredKey(visitCandidates);
  const samePage = Boolean(
    visitUrl && oldMeta.pageUrl &&
    hdPageIdentity(visitUrl) === hdPageIdentity(oldMeta.pageUrl)
  );
  const due = now - oldCheckedAt >= HD_REVALIDATE_MS;

  /** @type {'none'|'candidates'|'revalidate'|'homepage'} */
  let mode = 'none';
  if (!hasMeta) {
    mode = 'homepage';
  } else if (visitKey && visitKey !== oldMeta.pageKey) {
    // 只有回到当初读取声明的那一页（通常首页）才允许按新声明立即换图；
    // 子页面常有自己的图标，不能让它改掉整个 origin 共用的书签图标。
    if (samePage) mode = 'candidates';
    else if (due) mode = 'homepage';
  } else if (due) {
    // 声明没变或页面没给出候选：前者只核对同一图标 URL，后者回首页兜底。
    mode = visitKey ? 'revalidate' : 'homepage';
  }
  if (mode === 'none') return { origin, dataUrl: oldValue, changed: false };

  hdRefreshing.add(origin);
  try {
    /** @type {{dataUrl: string, sourceUrl: string}|null} */
    let picked = null;
    /** @type {{checkedAt?: number, sourceUrl: string, pageKey: string, pageUrl: string}|null} */
    let nextMeta = null;

    if (mode === 'candidates') {
      hdStats.fetches += 1;
      // 直接用页面已经声明的候选，不再抓首页 HTML。
      const chosen = await withHdSlot(() =>
        pickBestHdIcon([...visitCandidates.icon, ...visitCandidates.touch])
      ).catch(() => null);
      if (chosen) {
        picked = { dataUrl: chosen.dataUrl, sourceUrl: chosen.url };
        nextMeta = {
          sourceUrl: chosen.url,
          pageKey: visitKey,
          pageUrl: visitUrl || oldMeta.pageUrl
        };
      }
    } else if (mode === 'revalidate') {
      hdStats.fetches += 1;
      // 地址没变：只下载这张图，核对服务器内容是否更新，省掉一次首页请求。
      const image = await withHdSlot(() => fetchImage(oldMeta.sourceUrl).catch(() => null)).catch(() => null);
      if (image && image.dataUrl) {
        picked = { dataUrl: image.dataUrl, sourceUrl: oldMeta.sourceUrl };
        nextMeta = {
          sourceUrl: oldMeta.sourceUrl,
          pageKey: oldMeta.pageKey,
          pageUrl: oldMeta.pageUrl
        };
      } else {
        // 旧地址失效（被删或换路径）：回首页重新发现候选与兜底路径。
        const details = await fetchHdIconDetailsFromNetwork(origin).catch(() => null);
        if (details) {
          picked = { dataUrl: details.value, sourceUrl: details.sourceUrl };
          nextMeta = { sourceUrl: details.sourceUrl, pageKey: details.pageKey, pageUrl: details.pageUrl };
        }
      }
    } else if (mode === 'homepage') {
      const details = await fetchHdIconDetailsFromNetwork(origin).catch(() => null);
      if (details) {
        picked = { dataUrl: details.value, sourceUrl: details.sourceUrl };
        nextMeta = { sourceUrl: details.sourceUrl, pageKey: details.pageKey, pageUrl: details.pageUrl };
      }
    }

    const done = Date.now();
    if (picked && nextMeta) {
      const changed = picked.dataUrl !== oldValue;
      if (changed) evictMemoryIcons();
      // 成功确认（换图或同图）都刷新 checkedAt、清 failedAt；同图保留原 time，
      // 不改图标数据、不广播，只把新的确认时间与来源元数据落盘。
      const nextRecord = {
        value: picked.dataUrl,
        time: changed ? done : oldTime,
        checkedAt: done,
        sourceUrl: nextMeta.sourceUrl,
        pageKey: nextMeta.pageKey,
        pageUrl: nextMeta.pageUrl
      };
      hdIconCache.set(origin, nextRecord);
      const outcome = await persistHdIcon(origin, nextRecord.value, {
        time: nextRecord.time,
        checkedAt: nextRecord.checkedAt,
        sourceUrl: nextRecord.sourceUrl,
        pageKey: nextRecord.pageKey,
        pageUrl: nextRecord.pageUrl
      }).catch(() => 'failed');
      if (outcome === 'ok') hdStats.persisted += 1;
      else if (outcome === 'too-large') hdStats.tooLarge += 1;
      else hdStats.persistFailed += 1;
      if (changed) await broadcastHdIconUpdated(origin, picked.dataUrl);
      return { origin, dataUrl: picked.dataUrl, changed };
    }

    // 复查失败：旧图是永久兜底，不能被 null 覆盖；保留原抓取时间、确认时间
    // 与来源元数据，只记录 failedAt，避免短时间内反复重试同一个失联站点。
    /** @type {{value: string, time: number, failedAt: number, checkedAt?: number, sourceUrl?: string, pageKey?: string, pageUrl?: string}} */
    const failedRecord = { value: oldValue, time: oldTime, failedAt: done };
    const stamp = { time: oldTime, failedAt: done };
    if (hasMeta) {
      failedRecord.checkedAt = oldMeta.checkedAt;
      failedRecord.sourceUrl = oldMeta.sourceUrl;
      failedRecord.pageKey = oldMeta.pageKey;
      failedRecord.pageUrl = oldMeta.pageUrl;
      stamp.checkedAt = oldMeta.checkedAt;
      stamp.sourceUrl = oldMeta.sourceUrl;
      stamp.pageKey = oldMeta.pageKey;
      stamp.pageUrl = oldMeta.pageUrl;
    }
    hdIconCache.set(origin, failedRecord);
    await persistHdIcon(origin, oldValue, stamp).catch(() => 'failed');
    return { origin, dataUrl: oldValue, changed: false, failed: true };
  } finally {
    hdRefreshing.delete(origin);
  }
}

/**
 * 丢掉某个网址所属站点的图标缓存，下次重新抓。
 * 书签网址被改动时调用，否则图标还是旧站点的。
 * @param {string} pageUrl
 */
async function forgetHdIconCache(pageUrl) {
  let origin;
  try {
    origin = new URL(pageUrl).origin;
  } catch {
    return;
  }
  hdIconCache.delete(origin);
  hdInflight.delete(origin);
  dropStoredHdIcon(origin).catch(() => {});
  for (const key of faviconCache.keys()) {
    if (key.endsWith('|' + pageUrl)) faviconCache.delete(key);
  }
}

/* ------------------------------------------------------------------ */
/* 持久化图标缓存                                                      */
/* ------------------------------------------------------------------ */

let hdIndexPromise = null;

/**
 * 读取索引（记录每个 origin 的写入时间，用来淘汰最旧的条目）。
 * @returns {Promise<Record<string, number>>}
 */
function loadHdIndex() {
  if (hdIndexPromise) return hdIndexPromise;
  hdIndexPromise = (async () => {
    try {
      const data = await chrome.storage.local.get(HD_STORE_INDEX);
      const index = data && data[HD_STORE_INDEX];
      return index && typeof index === 'object' ? index : {};
    } catch {
      return {};
    }
  })();
  return hdIndexPromise;
}

/**
 * 内存缓存满了就淘汰最旧的一半，而不是整体清空。
 *
 * 原来的写法是 `hdIconCache.clear()`：一旦到上限，600 个站点的内存缓存
 * 瞬间全失效，接下来每个图标都要走一次 chrome.storage 读盘，表现为
 * 「突然集体闪一下」。改成按时间淘汰一半，热度高的条目能留下来。
 */
/* LRU：记录哪些 origin 近期被读过，用于刷新淘汰顺序。
 *
 * 淘汰按 index 里的时间戳排序，而那个时间戳只在「抓取写入」时更新。
 * 结果是「天天在用、但抓得早」的站点时间戳永远最老，反而先被淘汰。
 * 这里在持久化命中时把 origin 记为脏，攒批写回，避免每次命中都写盘
 * （SW 冷启动后首屏几十个图标会连续命中，逐个写盘开销太大）。 */
let hdTouched = new Set();
let hdTouchedTimer = 0;

function markHdTouched(origin) {
  hdTouched.add(origin);
  if (hdTouchedTimer) return;
  hdTouchedTimer = setTimeout(() => {
    hdTouchedTimer = 0;
    flushHdTouched().catch(() => {});
  }, 30000);
}

async function flushHdTouched() {
  if (!hdTouched.size) return;
  const touched = hdTouched;
  hdTouched = new Set();
  try {
    const index = { ...(await loadHdIndex()) };
    let changed = false;
    const now = Date.now();
    for (const origin of touched) {
      if (origin in index) {
        index[origin] = now;
        changed = true;
      }
    }
    if (!changed) return;
    hdIndexPromise = Promise.resolve(index);
    await chrome.storage.local.set({ [HD_STORE_INDEX]: index });
  } catch {
    /* 写失败不影响图标显示，下次命中会重新标记 */
  }
}

function evictMemoryIcons() {
  if (hdIconCache.size < HD_CACHE_MAX) return;
  const entries = Array.from(hdIconCache.entries());
  entries.sort((a, b) => (a[1].checkedAt || a[1].time) - (b[1].checkedAt || b[1].time));
  const dropCount = Math.ceil(entries.length / 2);
  for (let i = 0; i < dropCount; i++) hdIconCache.delete(entries[i][0]);
}

/**
 * 把记录里的可选字段（失败时间、确认时间、来源元数据、本地兜底图）原样复制到目标对象。
 * 字段缺失或类型不对就不写，保证旧版本只有 value/time 的记录也能读取。
 * @template {{failedAt?: number, checkedAt?: number, sourceUrl?: string, pageKey?: string, pageUrl?: string, fallback?: string}} T
 * @param {any} source
 * @param {T} target
 * @returns {T}
 */
function copyHdOptionalFields(source, target) {
  if (!source || typeof source !== 'object') return target;
  if (typeof source.failedAt === 'number' && Number.isFinite(source.failedAt)) {
    target.failedAt = source.failedAt;
  }
  if (typeof source.checkedAt === 'number' && Number.isFinite(source.checkedAt)) {
    target.checkedAt = source.checkedAt;
  }
  if (typeof source.sourceUrl === 'string' && source.sourceUrl) {
    target.sourceUrl = source.sourceUrl;
  }
  if (typeof source.pageKey === 'string') {
    target.pageKey = source.pageKey;
  }
  if (typeof source.pageUrl === 'string' && source.pageUrl) {
    target.pageUrl = source.pageUrl;
  }
  if (typeof source.fallback === 'string' && source.fallback.startsWith('data:image/')) {
    target.fallback = source.fallback;
  }
  return target;
}

/**
 * 持久化记录转成内存缓存的形状。
 * @param {{value: string|null, time: number, failedAt?: number, checkedAt?: number, sourceUrl?: string, pageKey?: string, pageUrl?: string}} record
 */
function recordToMemory(record) {
  return copyHdOptionalFields(record, { value: record.value, time: record.time });
}

/**
 * 查持久化缓存。返回 undefined 表示「没有可用记录」，否则返回原始记录：
 * value 为字符串是成功图标（永久有效）；value 为 null 是失败记录
 * （只保留 HD_TTL_FAIL，过期后重试）。
 * @param {string} origin
 * @returns {Promise<{value: string|null, time: number, failedAt?: number, checkedAt?: number, sourceUrl?: string, pageKey?: string, pageUrl?: string}|undefined>}
 */
async function readStoredHdRecord(origin) {
  const key = HD_STORE_PREFIX + origin;
  try {
    const data = await chrome.storage.local.get(key);
    const entry = data && data[key];
    if (!entry || typeof entry.time !== 'number') return undefined;
    // 只在明确记录了别的版本号时才当作旧结构丢掉。
    // 早期版本写入的条目根本没有 ver 字段，但 value 格式与现在完全一致
    // （都是 data URL），一律作废会白白丢掉一批可用图标。
    if (entry.ver != null && entry.ver !== HD_CACHE_VER) return undefined;
    const value = typeof entry.value === 'string' && entry.value ? entry.value : null;
    if (!hdRecordUsable(value, entry.time)) return undefined;
    // 命中即算「近期用过」，攒批刷新淘汰顺序（见 markHdTouched）
    markHdTouched(origin);
    return copyHdOptionalFields(entry, { value, time: entry.time });
  } catch {
    return undefined;
  }
}

/**
 * 只要值的旧接口，保留给诊断探针使用。
 * @param {string} origin
 * @returns {Promise<string|null|undefined>}
 */
async function readStoredHdIcon(origin) {
  const record = await readStoredHdRecord(origin);
  return record ? record.value : undefined;
}

/**
 * 把过大的 data URL 图标压到指定长度以内。
 * 书签栏图标最大只显示 28px，2x/3x 屏也就 84px，压到 96~128px 完全够用。
 * 用 OffscreenCanvas 重编码成 JPEG/PNG；实在压不下去就返回 null。
 * @param {string} dataUrl
 * @param {number} maxLen 目标上限（字符数）
 * @returns {Promise<string|null>}
 */
async function shrinkDataUrl(dataUrl, maxLen) {
  // Service Worker 里有 OffscreenCanvas + createImageBitmap，可以直接解码重编码
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap !== 'function') {
    return null;
  }
  let bitmap = null;
  try {
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return null;
    const meta = dataUrl.slice(5, comma);           // 形如 image/png;base64
    const isBase64 = /;base64$/i.test(meta);
    const body = dataUrl.slice(comma + 1);
    let bytes;
    if (isBase64) {
      const binary = atob(body);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    } else {
      const text = decodeURIComponent(body);
      bytes = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: meta.split(';')[0] || 'image/png' });
    bitmap = await createImageBitmap(blob);
  } catch {
    return null;
  }
  if (!bitmap) return null;

  const source = Math.min(bitmap.width, bitmap.height) || 0;
  if (!source) {
    try { bitmap.close(); } catch { /* 忽略 */ }
    return null;
  }

  // 依次尝试：原尺寸 PNG → 缩小 PNG → 缩小 JPEG
  const targets = [
    { side: Math.min(source, 128), type: 'image/png', quality: undefined },
    { side: Math.min(source, 96), type: 'image/png', quality: undefined },
    { side: Math.min(source, 128), type: 'image/jpeg', quality: 0.9 },
    { side: Math.min(source, 96), type: 'image/jpeg', quality: 0.85 },
    { side: Math.min(source, 64), type: 'image/jpeg', quality: 0.8 }
  ];

  for (const t of targets) {
    try {
      const canvas = new OffscreenCanvas(t.side, t.side);
      const ctx2d = canvas.getContext('2d');
      if (!ctx2d) continue;
      // JPEG 不支持透明，先铺白底，避免透明区域变黑
      if (t.type === 'image/jpeg') {
        ctx2d.fillStyle = '#ffffff';
        ctx2d.fillRect(0, 0, t.side, t.side);
      }
      ctx2d.drawImage(bitmap, 0, 0, t.side, t.side);
      const outBlob = await canvas.convertToBlob(
        t.quality === undefined ? { type: t.type } : { type: t.type, quality: t.quality }
      );
      if (!outBlob || !outBlob.size) continue;
      const buf = await outBlob.arrayBuffer();
      const encoded = 'data:' + (outBlob.type || t.type) + ';base64,' + toBase64(buf);
      if (encoded.length <= maxLen) {
        try { bitmap.close(); } catch { /* 忽略 */ }
        return encoded;
      }
    } catch {
      /* 换下一个参数继续试 */
    }
  }

  try { bitmap.close(); } catch { /* 忽略 */ }
  return null;
}

/**
 * 写入持久化缓存，并维护索引、淘汰超额条目。
 * @param {string} origin
 * @param {string|null} value
 * @param {{time?: number, failedAt?: number, checkedAt?: number, sourceUrl?: string, pageKey?: string, pageUrl?: string}} [stamp]
 *   time = 图标成功抓取（或首次失败）的时间；访问复查失败保留旧图时要传原始
 *   time，不能改成现在。failedAt = 最近一次访问复查失败的时间，仅在失败后
 *   写入，复查成功即清除。checkedAt = 最近一次成功联网确认的时间（同图复查
 *   也刷新）。sourceUrl/pageKey/pageUrl = 访问复查用的图标来源与声明元数据。
 * @returns {Promise<'ok'|'skip'|'too-large'|'failed'>}
 */
async function persistHdIcon(origin, value, stamp = {}) {
  // 失败结果也要落盘（value 记成 null），否则「这个站点没图标」这件事
  // 每次重启都会被忘掉，于是每次都要重新抓一遍首页 + 几张图。
  // 靠 HD_TTL_FAIL（30 分钟）兜底过期，不会永久钉死。
  if (typeof value !== 'string' && value !== null) return 'skip';
  const key = HD_STORE_PREFIX + origin;
  // 高清抓取失败重写失败记录时，保留之前持久化的本地兜底图（fallback），
  // 否则每重试一次高清就把重启首帧要用的兜底图弄丢了。
  let preservedFallback = '';
  if (value === null) {
    if (typeof stamp.fallback === 'string' && stamp.fallback.startsWith('data:image/')) {
      preservedFallback = stamp.fallback;
    } else {
      try {
        const prevData = await chrome.storage.local.get(key);
        const prev = prevData && prevData[key];
        if (prev && typeof prev.fallback === 'string' && prev.fallback.startsWith('data:image/')) {
          preservedFallback = prev.fallback;
        }
      } catch {
        /* 读不到旧记录就不带兜底图 */
      }
    }
  }
  // 超大图标不再直接丢弃：先尝试压缩到上限内再存。
  // 丢弃的后果是「这个站点每次重启都要重抓」，用户会看到图标先变占位再出现。
  if (typeof value === 'string' && value.length > HD_STORE_MAX_BYTES) {
    const shrunk = await shrinkDataUrl(value, HD_STORE_MAX_BYTES);
    if (!shrunk) return 'too-large';
    value = shrunk;
  }

  const now = Date.now();
  const time = typeof stamp.time === 'number' && Number.isFinite(stamp.time) ? stamp.time : now;
  const record = { value, time, ver: HD_CACHE_VER };
  if (typeof stamp.failedAt === 'number' && Number.isFinite(stamp.failedAt)) {
    record.failedAt = stamp.failedAt;
  }
  if (typeof stamp.checkedAt === 'number' && Number.isFinite(stamp.checkedAt)) {
    record.checkedAt = stamp.checkedAt;
  }
  if (typeof stamp.sourceUrl === 'string' && stamp.sourceUrl) {
    record.sourceUrl = stamp.sourceUrl;
  }
  if (typeof stamp.pageKey === 'string') {
    record.pageKey = stamp.pageKey;
  }
  if (typeof stamp.pageUrl === 'string' && stamp.pageUrl) {
    record.pageUrl = stamp.pageUrl;
  }
  if (preservedFallback) record.fallback = preservedFallback;
  try {
    const index = { ...(await loadHdIndex()) };
    index[origin] = now;

    const origins = Object.keys(index);
    if (origins.length > HD_STORE_LIMIT) {
      origins.sort((a, b) => index[a] - index[b]);
      const drop = origins.slice(0, origins.length - HD_STORE_LIMIT);
      const stale = [];
      for (const old of drop) {
        stale.push(HD_STORE_PREFIX + old);
        delete index[old];
        hdIconCache.delete(old);
      }
      // 用 remove 显式删除：set 里传 undefined 在部分 Chrome 版本会被当成 null
      await chrome.storage.local.remove(stale);
    }

    try {
      await chrome.storage.local.set({ [key]: record });
      hdIndexPromise = Promise.resolve(index);
      await chrome.storage.local.set({ [HD_STORE_INDEX]: index });
      return 'ok';
    } catch {
      // 配额满了：清空持久化缓存重来一次，别让整个缓存永久失效
      const all = await chrome.storage.local.get(null).catch(() => ({}));
      const stale = Object.keys(all || {}).filter((k) => k.startsWith(HD_STORE_PREFIX));
      if (stale.length) await chrome.storage.local.remove(stale).catch(() => {});
      hdIndexPromise = Promise.resolve({});
      return 'failed';
    }
  } catch {
    /* 存储写失败不影响本次返回 */
    return 'failed';
  }
}

/**
 * 把 Chrome 本地图标库的兜底图写进该 origin 已有记录的 `fallback` 可选字段。
 * 只附加、不新建记录、不改 value/time：高清失败记录仍是失败（后台照旧在 30 分钟后
 * 重试高清），高清成功记录也不降级。重启后内容脚本直读 storage.local 时，
 * 没有高清图就先用这张上次的兜底图直接出首帧，不必先画首字母再等异步取图。
 * @param {string} pageUrl
 * @param {string} dataUrl
 * @returns {Promise<boolean>}
 */
async function persistFallbackIcon(pageUrl, dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return false;
  let origin = '';
  try {
    const parsed = new URL(pageUrl);
    if (!/^https?:$/.test(parsed.protocol)) return false;
    origin = parsed.origin;
  } catch {
    return false;
  }
  if (!origin) return false;
  const key = HD_STORE_PREFIX + origin;
  try {
    const data = await chrome.storage.local.get(key);
    const entry = data && data[key];
    if (!entry || typeof entry.time !== 'number') return false;
    if (entry.ver != null && entry.ver !== HD_CACHE_VER) return false;
    // 已有高清成功图就不需要低清兜底；失败记录（value:null）才附加。
    if (typeof entry.value === 'string' && entry.value) return false;
    if (entry.fallback === dataUrl) return true;
    await chrome.storage.local.set({ [key]: { ...entry, fallback: dataUrl } });
    const mem = hdIconCache.get(origin);
    if (mem) mem.fallback = dataUrl;
    return true;
  } catch {
    return false;
  }
}

/**
 * 删除某个 origin 的持久化缓存。
 * @param {string} origin
 */
async function dropStoredHdIcon(origin) {
  const key = HD_STORE_PREFIX + origin;
  try {
    const index = { ...(await loadHdIndex()) };
    if (!(origin in index)) {
      // 索引里没有也要删掉数据键，否则淘汰逻辑看不到的孤儿条目会一直占空间
      await chrome.storage.local.remove(key);
      return;
    }
    delete index[origin];
    hdIndexPromise = Promise.resolve(index);
    await chrome.storage.local.remove(key);
    await chrome.storage.local.set({ [HD_STORE_INDEX]: index });
  } catch {
    /* 忽略 */
  }
}

/**
 * 清掉已知静态图标源的旧失败记录（value 为 null）。这些站点以前读不到 HTML、
 * 兜底路径也全是 404，失败记录要等 30 分钟才过期，期间重启都只会显示首字母。
 * 更新到带静态候选的版本时作废它们，下一次预热就能直接抓到并落盘。
 */
async function dropStaleKnownIconFailures() {
  for (const origin of HD_KNOWN_FALLBACK_ICONS.keys()) {
    try {
      const key = HD_STORE_PREFIX + origin;
      const data = await chrome.storage.local.get(key);
      const entry = data && data[key];
      if (!entry) continue;
      if (typeof entry.value === 'string' && entry.value) continue;
      await dropStoredHdIcon(origin);
      hdIconCache.delete(origin);
    } catch {
      /* 清理失败不影响启动，30 分钟冷却过后仍会重抓 */
    }
  }
}

/**
 * 更新后主动补齐收藏在文件夹里的已知商店图标。
 * 内容脚本的启动预热只覆盖书签栏第一层；文件夹要等用户展开时才读缓存。
 * 旧版本留下的又只是失败记录，更新清理后文件夹里其实还没有图可读；
 * 所以更新/重载时按当前书签实际用到的已知 origin 抓一次（通常只有 1 个），
 * 让用户不必编辑书签、也不必先把鼠标悬停在那一行上。
 * 已有成功图不重抓，抓取仍走原有 resolveHdIcon/persistHdIcon 流程。
 * @returns {Promise<string[]>} 本次成功补齐的 origin
 */
async function warmKnownBookmarkedIcons() {
  let tree;
  try {
    tree = await getBookmarkBarTree();
  } catch {
    return [];
  }
  const origins = [...collectHttpOrigins(tree.children || [])]
    .filter((origin) => HD_KNOWN_FALLBACK_ICONS.has(origin));
  const warmed = [];
  for (const origin of origins) {
    try {
      const stored = await readStoredHdIcon(origin);
      if (typeof stored === 'string' && stored) continue;
      const dataUrl = await resolveHdIcon(origin + '/');
      if (typeof dataUrl === 'string' && dataUrl) warmed.push(origin);
    } catch {
      /* 单个源失败不影响其他源或更新流程；下次打开/悬停仍按原规则重试 */
    }
  }
  return warmed;
}

/**
 * 递归收集书签树里所有 http(s) 书签的 origin（与图标缓存的键一致）。
 * @param {any[]} nodes
 * @param {Set<string>} [out]
 * @returns {Set<string>}
 */
function collectHttpOrigins(nodes, out = new Set()) {
  for (const node of nodes || []) {
    if (!node) continue;
    if (typeof node.url === 'string') {
      try {
        const parsed = new URL(node.url);
        if (/^https?:$/.test(parsed.protocol)) out.add(parsed.origin);
      } catch {
        /* 非法网址没有可缓存的 origin */
      }
    } else if (Array.isArray(node.children)) {
      collectHttpOrigins(node.children, out);
    }
  }
  return out;
}

/**
 * 删除书签 / 移出书签栏后的缓存回收：只保留当前书签栏里仍有书签引用的
 * origin。同一站点只要还有任意一个书签（含文件夹深层）在用，它的图标缓存
 * 就会保留；彻底没有任何引用时才删除对应 hd:<origin> 并同步索引。
 *
 * 直接读一次 storage 全量而不是只看索引：历史上因旧版本删除书签残留的
 * 孤儿条目、以及索引里缺失/悬空的记录也会在这轮一并修正。
 * 只在 onRemoved / onMoved 后由 broadcastChange 调用，导入期间推迟到结束。
 * @returns {Promise<{removed: number, removedKeys: number}>}
 */
async function pruneOrphanHdIcons() {
  let all;
  let bar;
  try {
    [all, bar] = await Promise.all([
      chrome.storage.local.get(null),
      getBookmarkBarTree()
    ]);
  } catch {
    return { removed: 0, removedKeys: 0 };
  }
  if (!all || typeof all !== 'object') return { removed: 0, removedKeys: 0 };

  const referenced = collectHttpOrigins(bar && bar.children);
  const storedIndex = all[HD_STORE_INDEX];
  const oldIndex = storedIndex && typeof storedIndex === 'object' && !Array.isArray(storedIndex)
    ? storedIndex
    : {};
  /** @type {Record<string, number>} */
  const nextIndex = {};
  for (const [origin, time] of Object.entries(oldIndex)) {
    if (!referenced.has(origin)) continue;
    if (!Object.prototype.hasOwnProperty.call(all, HD_STORE_PREFIX + origin)) continue;
    nextIndex[origin] = time;
  }

  const staleKeys = [];
  const removedOrigins = new Set();
  for (const key of Object.keys(all)) {
    if (!key.startsWith(HD_STORE_PREFIX) || key === HD_STORE_INDEX) continue;
    const origin = key.slice(HD_STORE_PREFIX.length);
    if (!referenced.has(origin)) {
      staleKeys.push(key);
      removedOrigins.add(origin);
      continue;
    }
    // 仍被引用但索引缺失：用原写入时间补回，避免它成为淘汰看不见的孤儿。
    if (!(origin in nextIndex)) {
      const entry = all[key];
      nextIndex[origin] = entry && typeof entry.time === 'number' && Number.isFinite(entry.time)
        ? entry.time
        : Date.now();
    }
  }

  const oldCount = Object.keys(oldIndex).length;
  let indexChanged = oldCount !== Object.keys(nextIndex).length;
  if (!indexChanged) {
    for (const origin of Object.keys(nextIndex)) {
      if (oldIndex[origin] !== nextIndex[origin]) { indexChanged = true; break; }
    }
  }
  if (!staleKeys.length && !indexChanged) return { removed: 0, removedKeys: 0 };

  try {
    if (staleKeys.length) await chrome.storage.local.remove(staleKeys);
    if (indexChanged) await chrome.storage.local.set({ [HD_STORE_INDEX]: nextIndex });
  } catch {
    return { removed: 0, removedKeys: 0 };
  }
  if (indexChanged) hdIndexPromise = Promise.resolve(nextIndex);
  for (const origin of removedOrigins) {
    hdIconCache.delete(origin);
    hdTouched.delete(origin);
  }
  return { removed: removedOrigins.size, removedKeys: staleKeys.length };
}

/* ------------------------------------------------------------------ */
/* 书签树                                                              */
/* ------------------------------------------------------------------ */

/**
 * 只保留渲染需要的字段。
 * @param {chrome.bookmarks.BookmarkTreeNode} node
 */
function simplify(node) {
  /** @type {{id: string, title: string, url?: string, dateAdded?: number, children?: any[]}} */
  const out = { id: node.id, title: node.title || '' };
  if (typeof node.url === 'string') out.url = node.url;
  // 导出 Netscape 格式时要写 ADD_DATE，缺了它导入后所有书签的
  // 「添加时间」都会变成导入那一刻，按时间排序就乱了。
  if (typeof node.dateAdded === 'number') out.dateAdded = node.dateAdded;
  if (Array.isArray(node.children)) out.children = node.children.map(simplify);
  return out;
}

/**
 * 读取书签栏文件夹（Chrome 中固定 id 为 "1"）。
 * @returns {Promise<{id: string, title: string, children: any[]}>}
 */
/** 把书签树写进 storage.local，供内容脚本下次冷启动时直接读。 */
async function cacheBookmarkTree(tree) {
  try {
    await chrome.storage.local.set({
      [TREE_STORE_KEY]: { ver: TREE_STORE_VER, time: Date.now(), tree }
    });
  } catch {
    /* 缓存失败不影响主流程：下次仍可从后台取 */
  }
}

async function getBookmarkBarTree() {
  const roots = await chrome.bookmarks.getTree();
  const topLevel = roots && roots[0] && Array.isArray(roots[0].children) ? roots[0].children : [];

  let bar = topLevel.find((node) => node.id === '1');
  if (!bar) bar = topLevel.find((node) => /bookmarks?\s*bar|书签栏/i.test(node.title || ''));
  if (!bar) bar = topLevel[0];

  if (!bar) return { id: '1', title: '书签栏', children: [] };
  const simplified = simplify(bar);
  return { id: simplified.id, title: simplified.title, children: simplified.children || [] };
}

/* ------------------------------------------------------------------ */
/* 变更广播                                                            */
/* ------------------------------------------------------------------ */

/**
 * 递归收集文件夹内所有 http(s) 书签。
 * @param {chrome.bookmarks.BookmarkTreeNode[]} nodes
 * @param {string[]} out
 * @returns {string[]}
 */
function collectUrls(nodes, out = []) {
  for (const node of nodes || []) {
    if (typeof node.url === 'string') {
      // 后台有权限打开 file://，本地路径书签也要算进来
      if (/^(https?|file):/i.test(node.url) || /^[a-z]:[\\/]/i.test(node.url)) out.push(node.url);
    } else if (Array.isArray(node.children)) {
      collectUrls(node.children, out);
    }
  }
  return out;
}

/**
 * 在新标签页打开文件夹里的所有书签（含子文件夹）。
 * 放到后台做：内容脚本里批量 window.open 会被弹窗拦截。
 * @param {string} folderId
 * @returns {Promise<number>} 打开的数量
 */
async function openFolderBookmarks(folderId) {
  const children = await chrome.bookmarks.getChildren(folderId);
  const urls = collectUrls(children);
  if (!urls.length) return 0;

  // 打开太多会直接把浏览器拖垮，最多 30 个
  const limited = urls.slice(0, 30);
  for (const url of limited) {
    try {
      await chrome.tabs.create({ url, active: false });
    } catch {
      /* 单个失败不影响其余 */
    }
  }
  return limited.length;
}

let broadcastTimer = 0;

/**
 * 导入进行中的标志。批量写库时每条 create 都会触发 onCreated，
 * 809 条就是 809 次广播请求，而每次广播又要向所有标签页发消息、
 * 内容脚本再回头拉整棵树 —— 消息队列会被这种「自己吵自己」淹没，
 * 长连接端口也会被拖到关闭，前端只看到「后台没有响应」。
 * 导入期间直接静音，结束时补发一次。
 */
let importInFlight = 0;
// 是否需要在下一轮变更广播前回收「已没有任何书签引用」的图标缓存。
// 由 onRemoved / onMoved 置位；导入期间不执行，结束时 scheduleBroadcast 会补上。
let iconPruneNeeded = false;

function scheduleBroadcast() {
  // 导入期间不发中间态：结束时由 endImport() 统一补发一次
  if (importInFlight > 0) return;
  clearTimeout(broadcastTimer);
  broadcastTimer = setTimeout(broadcastChange, 180);
}

async function broadcastChange() {
  // 顺手刷新本地缓存：书签变了，内容脚本下次冷启动读到的必须是最新的一份，
  // 否则重启后首帧会先显示旧书签、再被后台纠正一次。
  getBookmarkBarTree().then(cacheBookmarkTree).catch(() => {});

  // 删除 / 移出书签后回收图标缓存。放在广播前完成，页面收到 ibb:changed
  // 重新拉取书签树时，已删站点的 img 不会再从后台内存缓存里被重新要回来。
  if (iconPruneNeeded && importInFlight === 0) {
    iconPruneNeeded = false;
    await pruneOrphanHdIcons().catch(() => { iconPruneNeeded = true; });
  }

  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return;
  }
  await Promise.allSettled(
    tabs
      .filter((tab) => typeof tab.id === 'number')
      .map((tab) => chrome.tabs.sendMessage(tab.id, { type: 'ibb:changed' }))
  );
}

/**
 * 访问站点后发现图标有变：通知各标签页里的书签栏与已展开菜单就地换图。
 * 只是显示层增强，发送失败不影响缓存已经更新的事实。
 * @param {string} origin
 * @param {string} dataUrl
 */
async function broadcastHdIconUpdated(origin, dataUrl) {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return;
  }
  await Promise.allSettled(
    tabs
      .filter((tab) => tab && typeof tab.id === 'number')
      .map((tab) => chrome.tabs.sendMessage(tab.id, {
        type: 'ibb:hd-icon-updated',
        origin,
        dataUrl
      }))
  );
}

for (const eventName of [
  'onCreated',
  'onRemoved',
  'onChanged',
  'onMoved',
  'onChildrenReordered',
  'onImportEnded'
]) {
  const event = chrome.bookmarks[eventName];
  if (event && typeof event.addListener === 'function') event.addListener(scheduleBroadcast);
}

// 删除书签、整删文件夹、把书签移出书签栏：标记需要按剩余引用回收图标缓存。
// 广播仍由上面的统一监听去抖；这里只置位，导入期间的中间删除不会立即执行。
for (const eventName of ['onRemoved', 'onMoved']) {
  const event = chrome.bookmarks[eventName];
  if (event && typeof event.addListener === 'function') {
    event.addListener(() => { iconPruneNeeded = true; });
  }
}

/* ------------------------------------------------------------------ */
/* 消息                                                                */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 长连接端口：批量导入                                                */
/* ------------------------------------------------------------------ */

/**
 * 批量导入走长连接端口而不是 sendMessage。
 *
 * 为什么：sendMessage 的回调通道只在「这条消息处理完」之前有效，
 * 批量写库要跑好几百次 await，中途一旦通道被判定空闲，回调就再也来不了，
 * 前端只能拿到 message port closed —— 也就是「后台没有响应」。
 * 长连接端口由前端自己持有，只要不断开就一直有效，天然适合长任务。
 */
chrome.runtime.onConnect.addListener((port) => {
  if (!port || port.name !== 'ibb-import') return;

  let aborted = false;
  port.onDisconnect.addListener(() => {
    aborted = true;
  });

  port.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type !== 'ibb:run-import') return;

    const parentId = typeof message.parentId === 'string' ? message.parentId : '';
    const nodes = Array.isArray(message.nodes) ? message.nodes : null;
    const replace = message.replace === true;
    if (!parentId || !nodes) {
      port.postMessage({ type: 'ibb:import-done', ok: false, error: 'bad-params' });
      return;
    }

    importInFlight += 1;
    runPortImport(port, { parentId, nodes, replace, isAborted: () => aborted })
      .then((result) => {
        try {
          port.postMessage({ type: 'ibb:import-done', ...result });
        } catch {
          /* 端口已断，结果没人收，忽略 */
        }
      })
      .catch((error) => {
        try {
          port.postMessage({
            type: 'ibb:import-done',
            ok: false,
            error: String((error && error.message) || error)
          });
        } catch {
          /* 同上 */
        }
      })
      .finally(() => {
        importInFlight = Math.max(0, importInFlight - 1);
        // 导入期间被静音的广播，在这里补发一次，让所有页面刷新书签栏
        if (importInFlight === 0) scheduleBroadcast();
      });
  });
});

/**
 * 逐条写库，边写边回报进度。
 * @param {chrome.runtime.Port} port
 * @param {{parentId: string, nodes: any[], replace: boolean, isAborted: () => boolean}} job
 */
async function runPortImport(port, job) {
  let created = 0;
  // 分开记账：界面要显示「书签 N 个、文件夹 M 个」，不能混成一个总数
  let createdBookmarks = 0;
  let createdFolders = 0;
  let failed = 0;
  let removed = 0;
  let removedBookmarks = 0;
  let removedFolders = 0;
  let done = 0;
  /** @type {{title: string, reason: string}[]} */
  const errors = [];
  const total = countTree(job.nodes);

  const report = (force) => {
    // 进度消息不能太密，否则又变成刷屏
    if (!force && done % 20 !== 0) return;
    try {
      port.postMessage({ type: 'ibb:import-progress', done, total, created, failed, removed });
    } catch {
      /* 端口断了就算了 */
    }
  };

  if (job.replace) {
    try {
      const existing = await chrome.bookmarks.getChildren(job.parentId);
      for (const child of existing) {
        // 先按实际内容记好账，再删 —— 删掉之后就数不出来了
        const counts = await countSubtree(child);
        try {
          await chrome.bookmarks.removeTree(child.id);
          removed += 1;
          removedBookmarks += counts.bookmarks;
          removedFolders += counts.folders;
        } catch {
          /* 单条删不掉就跳过 */
        }
      }
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error), created, failed, removed };
    }
  }

  const walk = async (list, pid) => {
    for (const item of list) {
      if (job.isAborted()) return;
      if (!item || typeof item !== 'object') continue;
      const title = typeof item.title === 'string' ? item.title : '';
      try {
        if (typeof item.url === 'string' && item.url) {
          await chrome.bookmarks.create({ parentId: pid, title, url: item.url });
          created += 1;
          createdBookmarks += 1;
        } else {
          const folder = await chrome.bookmarks.create({ parentId: pid, title: title || '导入的文件夹' });
          created += 1;
          createdFolders += 1;
          if (Array.isArray(item.children) && item.children.length) {
            await walk(item.children, folder.id);
          }
        }
      } catch (error) {
        failed += 1;
        if (errors.length < 5) {
          errors.push({ title: title || item.url || '', reason: String((error && error.message) || error) });
        }
      }
      done += 1;
      report(false);
    }
  };

  await walk(job.nodes, job.parentId);
  report(true);
  return { ok: true, created, createdBookmarks, createdFolders, failed, removed, removedBookmarks, removedFolders, errors };
}

/**
 * 数一个已存在的书签子树里有几个书签、几个文件夹（用于删除前记账）。
 * @param {chrome.bookmarks.BookmarkTreeNode} node
 */
async function countSubtree(node) {
  if (node.url) return { bookmarks: 1, folders: 0 };
  let bookmarks = 0;
  let folders = 0;
  const walk = async (parentId) => {
    let children = [];
    try {
      children = await chrome.bookmarks.getChildren(parentId);
    } catch {
      return;
    }
    for (const child of children) {
      if (child.url) bookmarks += 1;
      else {
        folders += 1;
        await walk(child.id);
      }
    }
  };
  // 传进来的是「顶层子项」本身，它自己算一个文件夹
  folders += 1;
  await walk(node.id);
  return { bookmarks, folders };
}

/** 数一棵导入树有多少项（书签 + 文件夹），用于算进度。 */
function countTree(nodes) {
  let total = 0;
  const walk = (list) => {
    for (const item of list || []) {
      if (!item || typeof item !== 'object') continue;
      total += 1;
      if (!(typeof item.url === 'string') && Array.isArray(item.children)) walk(item.children);
    }
  };
  walk(nodes);
  return total;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return;

  // 内容脚本询问当前标签页的页面缩放倍率（用于反缩放自绘界面）
  if (message.type === 'ibb:get-zoom') {
    const tabId = sender && sender.tab ? sender.tab.id : undefined;
    if (typeof tabId !== 'number') {
      sendResponse({ ok: true, zoom: 1 });
      return;
    }
    chrome.tabs.getZoom(tabId)
      .then((zoom) => sendResponse({ ok: true, zoom }))
      .catch(() => sendResponse({ ok: true, zoom: 1 }));
    return true;
  }

  if (message.type === 'ibb:get-tree') {
    getBookmarkBarTree()
      .then((tree) => {
        void cacheBookmarkTree(tree);
        sendResponse({ ok: true, tree });
      })
      .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
    return true;
  }

  if (message.type === 'ibb:move-bookmark') {
    const id = typeof message.id === 'string' ? message.id : '';
    const parentId = typeof message.parentId === 'string' ? message.parentId : '';
    const index = Number(message.index);
    if (!id || !parentId || !Number.isInteger(index) || index < 0) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    chrome.bookmarks.move(id, { parentId, index })
      .then((node) => sendResponse({ ok: true, node: simplify(node) }))
      .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
    return true;
  }

  if (message.type === 'ibb:rename-bookmark') {
    const id = typeof message.id === 'string' ? message.id : '';
    const title = typeof message.title === 'string' ? message.title : '';
    if (!id || !title.trim()) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    chrome.bookmarks.update(id, { title: title.trim() })
      .then((node) => sendResponse({ ok: true, node: simplify(node) }))
      .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
    return true;
  }

  if (message.type === 'ibb:update-url') {
    const id = typeof message.id === 'string' ? message.id : '';
    const url = typeof message.url === 'string' ? message.url.trim() : '';
    if (!id || !url) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    // 网址变了图标也要重抓：先清掉这个 origin 的高清图标缓存
    forgetHdIconCache(url).catch(() => {});
    chrome.bookmarks.update(id, { url })
      .then((node) => sendResponse({ ok: true, node: simplify(node) }))
      .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
    return true;
  }

  if (message.type === 'ibb:create-bookmark') {
    const parentId = typeof message.parentId === 'string' ? message.parentId : '';
    const url = typeof message.url === 'string' ? message.url.trim() : '';
    const title = typeof message.title === 'string' ? message.title.trim() : '';
    if (!parentId || !url) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    // index: 0 让它落在文件夹最上面
    const payload = { parentId, url, title };
    if (message.index === 0) payload.index = 0;
    chrome.bookmarks.create(payload)
      .then((node) => sendResponse({ ok: true, node: simplify(node) }))
      .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
    return true;
  }

  /**
   * 按快照递归复制一个书签/文件夹子树。
   * 快照来自内容脚本右键「复制」，只带 title/url/children，不带原始 id，
   * 所以复制到自身子目录里也不会成环。
   * @param {{title?: string, url?: string, children?: any[]}} snapshot
   * @param {string} parentId
   * @param {number} [index] 只有顶层需要指定位置（0 = 最上面）
   */
  async function cloneBookmarkTree(snapshot, parentId, index) {
    const payload = { parentId, title: snapshot.title || '' };
    if (typeof index === 'number') payload.index = index;
    if (typeof snapshot.url === 'string') {
      payload.url = snapshot.url;
      return chrome.bookmarks.create(payload);
    }
    const folder = await chrome.bookmarks.create(payload);
    for (const child of snapshot.children || []) {
      await cloneBookmarkTree(child, folder.id);
    }
    return folder;
  }

  /**
   * 导入第 1 步：按需清空书签栏（替换模式）。
   * 与写入拆开，是为了让每一批写入都是短消息、短任务 ——
   * 一次性传整棵树在书签多时会让消息体过大 / 任务过久，
   * 前端只会看到「后台没有响应」。
   */
  if (message.type === 'ibb:import-clear') {
    const parentId = typeof message.parentId === 'string' ? message.parentId : '';
    if (!parentId) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    (async () => {
      let removed = 0;
      try {
        const existing = await chrome.bookmarks.getChildren(parentId);
        for (const child of existing) {
          try {
            await chrome.bookmarks.removeTree(child.id);
            removed += 1;
          } catch {
            /* 单条删不掉就跳过 */
          }
        }
        sendResponse({ ok: true, removed });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error), removed });
      }
    })();
    return true;
  }

  /**
   * 导入第 2 步：写入一小批条目。
   * items 里每项形如 { title, url } 或 { title, children, folderKey }，
   * 文件夹先创建再回传真实 id，前端下一批用 parentId 指到它。
   * 这样每批都很小，不会撞上消息体积 / 任务时长上限。
   */
  if (message.type === 'ibb:import-batch') {
    const parentId = typeof message.parentId === 'string' ? message.parentId : '';
    const items = Array.isArray(message.items) ? message.items : null;
    if (!parentId || !items) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    (async () => {
      let created = 0;
      let failed = 0;
      /** @type {{title: string, reason: string}[]} */
      const errors = [];
      /** @type {Record<string, string>} 前端给的临时 key -> 真实文件夹 id */
      const folderIds = {};
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const title = typeof item.title === 'string' ? item.title : '';
        try {
          if (typeof item.url === 'string' && item.url) {
            await chrome.bookmarks.create({ parentId, title, url: item.url });
          } else {
            const folder = await chrome.bookmarks.create({ parentId, title: title || '导入的文件夹' });
            if (typeof item.folderKey === 'string') folderIds[item.folderKey] = folder.id;
          }
          created += 1;
        } catch (error) {
          failed += 1;
          if (errors.length < 5) {
            errors.push({ title: title || item.url || '', reason: String((error && error.message) || error) });
          }
        }
      }
      sendResponse({ ok: true, created, failed, folderIds, errors });
    })();
    return true;
  }

  /**
   * 批量导入：把解析好的书签树写进指定父文件夹。
   * 内容脚本负责解析 HTML，这里只负责落库 —— 逐条 await 保证顺序与层级正确，
   * 一条失败不影响其余条目（最后统一汇报失败数）。
   */
  if (message.type === 'ibb:import-nodes') {
    const parentId = typeof message.parentId === 'string' ? message.parentId : '';
    const nodes = Array.isArray(message.nodes) ? message.nodes : null;
    const replace = message.replace === true;
    if (!parentId || !nodes) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    (async () => {
      let created = 0;
      let failed = 0;
      let removed = 0;

      // 「替换」模式：先清空书签栏现有的直接子项。
      // 只删 parentId 的直接子项，不碰「其他书签」等其它根。
      if (replace) {
        try {
          const existing = await chrome.bookmarks.getChildren(parentId);
          for (const child of existing) {
            try {
              await chrome.bookmarks.removeTree(child.id);
              removed += 1;
            } catch {
              /* 单条删不掉就跳过，继续删其余的 */
            }
          }
        } catch (error) {
          sendResponse({ ok: false, error: String((error && error.message) || error) });
          return;
        }
      }
      /** @type {{title: string, reason: string}[]} */
      const errors = [];

      async function walk(list, pid) {
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const title = typeof item.title === 'string' ? item.title : '';
          try {
            if (typeof item.url === 'string' && item.url) {
              await chrome.bookmarks.create({ parentId: pid, title, url: item.url });
              created += 1;
            } else {
              const folder = await chrome.bookmarks.create({ parentId: pid, title: title || '导入的文件夹' });
              created += 1;
              if (Array.isArray(item.children) && item.children.length) {
                await walk(item.children, folder.id);
              }
            }
          } catch (error) {
            failed += 1;
            if (errors.length < 5) {
              errors.push({ title: title || item.url || '', reason: String((error && error.message) || error) });
            }
          }
        }
      }

      // 导入可能持续十几秒，期间必须周期性调用扩展 API 给 Service Worker 续命，
      // 否则它会在某个 await 间隙被回收，sendResponse 永远发不出去 ——
      // 前端就会看到「后台没有响应」。MV3 里任何 chrome.* 调用都会重置空闲计时。
      const keepAlive = setInterval(() => {
        chrome.runtime.getPlatformInfo().catch(() => {});
      }, 20000);

      try {
        await walk(nodes, parentId);
        sendResponse({ ok: true, created, failed, removed, errors });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error), created, failed });
      } finally {
        clearInterval(keepAlive);
      }
    })();
    return true;
  }

  if (message.type === 'ibb:paste-node') {
    const parentId = typeof message.parentId === 'string' ? message.parentId : '';
    const snapshot = message.node && typeof message.node === 'object' ? message.node : null;
    if (!parentId || !snapshot) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    cloneBookmarkTree(snapshot, parentId, 0)
      .then((node) => sendResponse({ ok: true, node: simplify(node) }))
      .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
    return true;
  }

  if (message.type === 'ibb:create-folder') {
    const parentId = typeof message.parentId === 'string' ? message.parentId : '';
    const title = typeof message.title === 'string' ? message.title.trim() : '';
    if (!parentId) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    chrome.bookmarks.create({ parentId, title: title || '新建文件夹' })
      .then((node) => sendResponse({ ok: true, node: simplify(node) }))
      .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
    return true;
  }

  if (message.type === 'ibb:remove-bookmark') {
    const id = typeof message.id === 'string' ? message.id : '';
    if (!id) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    const task = message.recursive
      ? chrome.bookmarks.removeTree(id)
      : chrome.bookmarks.remove(id);
    task
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
    return true;
  }

  if (message.type === 'ibb:get-favicon') {
    const url = typeof message.url === 'string' ? message.url : '';
    if (!url) {
      sendResponse({ ok: false, dataUrl: null });
      return;
    }
    getFaviconDataUrl(url, 32)
      .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
      .catch(() => sendResponse({ ok: false, dataUrl: null }));
    return true;
  }

  if (message.type === 'ibb:get-hd-icon') {
    const url = typeof message.url === 'string' ? message.url : '';
    if (!url) {
      sendResponse({ ok: false, dataUrl: null });
      return;
    }
    resolveHdIcon(url)
      .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
      .catch(() => sendResponse({ ok: false, dataUrl: null }));
    return true;
  }

  /* 访问触发更新：内容脚本在页面 DOM 就绪后报告当前网址与页面声明的图标
   * 候选。只处理已有成功图标的 origin：声明地址变了（同一页面）立即下载
   * 新图比较；没变时按 checkedAt 每 7 天复查一次；抓到不同图标才替换并推送。
   * 不访问就不会走到这里，因此未访问站点的图标不会变。 */
  if (message.type === 'ibb:refresh-icon-on-visit') {
    let origin = '';
    try {
      const parsed = new URL(String(message.url || ''));
      if (/^https?:$/.test(parsed.protocol)) origin = parsed.origin;
    } catch {
      /* 非网址或非法输入：没有可复查的站点 */
    }
    if (!origin) {
      sendResponse({ ok: true, changed: false, skipped: true });
      return;
    }
    const visit = {
      url: typeof message.url === 'string' ? message.url : '',
      candidates: sanitizeDeclaredCandidates(message.candidates)
    };
    refreshHdIconAfterVisit(origin, visit)
      .then((result) => sendResponse({
        ok: true,
        origin,
        changed: Boolean(result && result.changed),
        dataUrl: result && result.changed ? result.dataUrl : null,
        failed: Boolean(result && result.failed)
      }))
      .catch((error) => sendResponse({ ok: false, origin, changed: false, error: String((error && error.message) || error) }));
    return true;
  }

  /* 批量预取：内容脚本在渲染前把「已经缓存好的」高清图标一次性拿走，
   * 这样书签栏和文件夹菜单的首帧就是高清图，不会先显示 16px 再替换。
   * 只读缓存，一个网络请求都不发。 */
  /* 导出书签时用：把持久化缓存里所有可用的图标一次性交出去。
   * 与 ibb:get-hd-icons 的区别：那个要传 urls 且上限 500 条，用于渲染时批量预取；
   * 这个不传参、直接扫全量存储，因为导出要覆盖整棵书签树（可能上千站点）。
   * 只读缓存、不发任何网络请求；成功图标永久有效，失败记录与结构过旧的跳过。 */
  if (message.type === 'ibb:get-all-hd-icons') {
    (async () => {
      try {
        const all = await chrome.storage.local.get(null);
        /** @type {Record<string, string>} */
        const icons = {};
        for (const [key, entry] of Object.entries(all || {})) {
          if (!key.startsWith(HD_STORE_PREFIX) || key === HD_STORE_INDEX) continue;
          if (!entry || typeof entry.time !== 'number') continue;
          // 缺 ver 字段的是早期写入的条目，value 同样是 data URL，照常可用
          if (entry.ver != null && entry.ver !== HD_CACHE_VER) continue;
          if (typeof entry.value !== 'string' || !entry.value) continue;
          icons[key.slice(HD_STORE_PREFIX.length)] = entry.value;
        }
        sendResponse({ ok: true, icons, count: Object.keys(icons).length });
      } catch (error) {
        sendResponse({ ok: false, icons: {}, error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  if (message.type === 'ibb:get-hd-icons') {
    const urls = Array.isArray(message.urls) ? message.urls.slice(0, 500) : [];
    (async () => {
      try {
        /** @type {Record<string, string>} */
        const icons = {};
        /** @type {string[]} 确认没有高清图标的站点（含抓过失败的），前端据此直接落首字母块 */
        const missing = [];
        /** @type {string[]} */
        const pending = [];
        const seen = new Set();

        for (const raw of urls) {
          let origin;
          try {
            const parsed = new URL(String(raw));
            if (!/^https?:$/.test(parsed.protocol)) continue;
            origin = parsed.origin;
          } catch {
            continue;
          }
          if (seen.has(origin)) continue;
          seen.add(origin);

          const mem = hdIconCache.get(origin);
          if (mem && hdRecordUsable(mem.value, mem.time)) {
            if (typeof mem.value === 'string' && mem.value) icons[origin] = mem.value;
            else missing.push(origin);
            hdStats.memoryHits += 1;
            continue;
          }
          pending.push(origin);
        }

        if (pending.length) {
          // 一次 get(keys[]) 拿完，别为每个 origin 单独 IO
          const keys = pending.map((origin) => HD_STORE_PREFIX + origin);
          const data = await chrome.storage.local.get(keys);
          const now = Date.now();
          for (const origin of pending) {
            const entry = data && data[HD_STORE_PREFIX + origin];
            if (!entry || typeof entry.time !== 'number') continue;
            // 缺 ver 的早期条目照样可用，只有记录了别的版本号才算旧结构
            if (entry.ver != null && entry.ver !== HD_CACHE_VER) continue;
            const value = typeof entry.value === 'string' && entry.value ? entry.value : null;
            if (!hdRecordUsable(value, entry.time, now)) continue;
            // 已知「没图标」的站点也回报给前端，让它在首帧就直接落首字母块，
            // 而不是每次都先试本地图标、再失败、再降级 —— 那才是「丢失重建」的观感来源。
            if (value) icons[origin] = value;
            else missing.push(origin);
            evictMemoryIcons();
            hdIconCache.set(origin, recordToMemory({ ...entry, value, time: entry.time }));
            hdStats.storeHits += 1;
          }
        }

        sendResponse({ ok: true, icons, missing });
      } catch (error) {
        sendResponse({ ok: false, icons: {}, missing: [], error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  /* 后台补抓：文件夹菜单打开时，把这一层还没抓过的图标排队抓一遍并落盘。
   * 这样「第一次打开菜单」是唯一会联网的一次，之后重启都直接命中缓存。
   * 受 withHdSlot 全局并发（2）约束，且单次最多补 HD_WARM_MAX 个，不会炸连接数。 */
  if (message.type === 'ibb:warm-hd-icons') {
    const urls = Array.isArray(message.urls) ? message.urls.slice(0, 200) : [];
    (async () => {
      const seen = new Set();
      /** @type {string[]} */
      const targets = [];
      for (const raw of urls) {
        let origin;
        try {
          const parsed = new URL(String(raw));
          if (!/^https?:$/.test(parsed.protocol)) continue;
          origin = parsed.origin;
        } catch {
          continue;
        }
        if (seen.has(origin)) continue;
        seen.add(origin);
        targets.push(origin);
      }

      // 只补真正没缓存过的。已经在缓存里（无论成功还是失败）的都跳过：
      // 失败记录同样意味着「刚抓过、这个站点没有图标」，重抓纯属浪费，
      // 还会让用户在代理面板里看到本不该有的连接。
      const todo = [];
      for (const origin of targets) {
        if (todo.length >= HD_WARM_MAX) break;
        const mem = hdIconCache.get(origin);
        if (mem && hdRecordUsable(mem.value, mem.time)) continue;
        const stored = await readStoredHdIcon(origin);
        if (stored !== undefined) continue; // 有记录（含 null 失败记录）就不重抓
        todo.push(origin);
      }
      if (!todo.length) {
        sendResponse({ ok: true, warmed: 0 });
        return;
      }
      try {
        await Promise.all(todo.map((origin) => resolveHdIcon(origin + '/').catch(() => null)));
        sendResponse({ ok: true, warmed: todo.length });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  if (message.type === 'ibb:cache-stats') {
    (async () => {
      try {
        const all = await chrome.storage.local.get(null);
        const keys = Object.keys(all || {})
          .filter((k) => k.startsWith(HD_STORE_PREFIX) && k !== HD_STORE_INDEX);
        const index = all && all[HD_STORE_INDEX] && typeof all[HD_STORE_INDEX] === 'object'
          ? all[HD_STORE_INDEX]
          : {};
        sendResponse({
          ok: true,
          stats: { ...hdStats },
          stored: keys.length,
          indexed: Object.keys(index).length,
          limit: HD_STORE_LIMIT,
          maxBytes: HD_STORE_MAX_BYTES
        });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  /**
   * 导出全部本地数据：设置（sync）+ 图标缓存（local）+ 书签栏书签。
   *
   * 用途：改目录名、换机器、重装扩展时把整个使用状态搬过去。
   * 书签本身属于浏览器，这里存的是「书签栏」这一棵子树（纯 title/url 结构），
   * 导入时重建，不依赖任何 id，因此可以跨设备、跨扩展 ID 迁移。
   *
   * @param {boolean} [message.includeBookmarks] 是否带上书签，默认带
   */
  if (message.type === 'ibb:export-all') {
    (async () => {
      try {
        const settings = await chrome.storage.sync.get(null).catch(() => ({}));
        const local = await chrome.storage.local.get(null).catch(() => ({}));

        /** 书签树里实际出现的 origin。用来剔除缓存里的孤儿条目 —— */
        /** 删掉书签后缓存不会自动清理，这些条目占空间但对恢复毫无用处。 */
        const liveOrigins = new Set();
        let tree = null;
        // 即使不导出书签也要读树：过滤孤儿需要知道哪些站点仍是书签。
        // 读不到就退化成「不过滤」，宁可比实际需要的大一点。
        try {
          tree = await getBookmarkBarTree();
          const collect = (nodes) => {
            for (const node of nodes || []) {
              if (typeof node.url === 'string') {
                try {
                  const parsed = new URL(node.url);
                  if (/^https?:$/.test(parsed.protocol)) liveOrigins.add(parsed.origin);
                } catch {
                  /* 非法 url 忽略 */
                }
              } else if (Array.isArray(node.children)) {
                collect(node.children);
              }
            }
          };
          collect(tree.children || []);
        } catch {
          /* 取不到树就不做过滤，宁可比实际需要的大一点 */
        }
        // 只有确认拿到了书签树才过滤；树取失败时 liveOrigins 为空，
        // 此时若照常过滤会把缓存全清掉，必须用 tree 是否存在来把关。
        const filterByBookmarks = Boolean(tree && liveOrigins.size);

        /** @type {Record<string, any>} */
        const cache = {};
        let dropped = 0;
        if (message.includeCache !== false) {
          for (const [key, value] of Object.entries(local || {})) {
            // 索引键 hd:__index__ 也带上（导入后要靠它判断新鲜度），但不算「一个站点」
            if (!key.startsWith(HD_STORE_PREFIX)) continue;
            if (key !== HD_STORE_INDEX && filterByBookmarks) {
              const origin = key.slice(HD_STORE_PREFIX.length);
              if (!liveOrigins.has(origin)) {
                dropped += 1;
                continue;
              }
            }
            cache[key] = value;
          }
        }
        const data = {
          kind: 'icon-bookmark-bar-backup',
          version: 2,
          extensionVersion: chrome.runtime.getManifest().version,
          exportedAt: new Date().toISOString(),
          settings,
          cache,
          cacheCount: Object.keys(cache).filter((k) => k !== HD_STORE_INDEX).length
        };
        if (dropped > 0) data.cacheDropped = dropped;
        if (message.includeBookmarks !== false) {
          try {
            if (!tree) tree = await getBookmarkBarTree();
            // 只留 title / url / children：id、dateAdded 这些换设备后无意义，
            // 带着反而可能在导入时被误当成真实 id 去覆盖别的东西。
            data.bookmarks = simplifyForBackup(tree.children || []);
            data.bookmarkCount = countBackupNodes(data.bookmarks);
          } catch (error) {
            // 书签导出失败不该让整份备份作废，记下来让前端提示即可
            data.bookmarkError = String((error && error.message) || error);
          }
        }
        sendResponse({ ok: true, data });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  /**
   * 导入备份：把设置、缓存与书签写回去。
   *
   * 设置用 sync.set 整体覆盖；缓存逐条写；书签走长连接端口
   * （几百上千条要跑几百次 await，sendMessage 的通道撑不住）。
   * 书签模式由前端确认后传进来：
   *   - 'skip'    只恢复设置与缓存，不碰书签
   *   - 'append'  保留现有书签，把备份内容追加到末尾
   *   - 'replace' 先清空书签栏再写入
   */
  if (message.type === 'ibb:import-all') {
    const payload = message.data;
    if (!payload || typeof payload !== 'object') {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    const bookmarkMode = ['skip', 'append', 'replace'].includes(message.bookmarkMode)
      ? message.bookmarkMode
      : 'skip';
    (async () => {
      try {
        let settingsCount = 0;
        let cacheCount = 0;
        if (payload.settings && typeof payload.settings === 'object') {
          await chrome.storage.sync.set(payload.settings);
          settingsCount = Object.keys(payload.settings).length;
        }
        if (payload.cache && typeof payload.cache === 'object') {
          /** @type {Record<string, any>} */
          const write = {};
          for (const [key, value] of Object.entries(payload.cache)) {
            // 只接受自己的键，避免别人塞进来的脏数据污染存储
            if (key.startsWith(HD_STORE_PREFIX)) write[key] = value;
          }
          cacheCount = Object.keys(write).filter((k) => k !== HD_STORE_INDEX).length;
          if (Object.keys(write).length) await chrome.storage.local.set(write);
        }

        let bookmarks = null;
        if (bookmarkMode !== 'skip' && Array.isArray(payload.bookmarks) && payload.bookmarks.length) {
          bookmarks = await restoreBookmarks(payload.bookmarks, bookmarkMode === 'replace');
        }

        sendResponse({ ok: true, settingsCount, cacheCount, bookmarks });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  /* 刷新单个站点的图标：清掉该 origin 的内存与持久化缓存后立刻重抓一次。
   * 用于站点换了图标、但缓存里还是旧图的情况 —— 用户主动触发，不做后台轮询。 */
  if (message.type === 'ibb:refresh-hd-icon') {
    const url = typeof message.url === 'string' ? message.url : '';
    if (!url) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    (async () => {
      try {
        await forgetHdIconCache(url);
        const dataUrl = await resolveHdIcon(url);
        sendResponse({ ok: true, dataUrl: dataUrl || null });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  if (message.type === 'ibb:clear-hd-cache') {
    (async () => {
      try {
        const all = await chrome.storage.local.get(null);
        const stale = Object.keys(all || {}).filter((k) => k.startsWith(HD_STORE_PREFIX));
        if (stale.length) await chrome.storage.local.remove(stale);
        hdIconCache.clear();
        hdIndexPromise = Promise.resolve({});
        hdStats.memoryHits = 0;
        hdStats.storeHits = 0;
        hdStats.fetches = 0;
        hdStats.persisted = 0;
        hdStats.persistFailed = 0;
        hdStats.tooLarge = 0;
        sendResponse({ ok: true, cleared: stale.length });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  /* 单站点诊断：把某个 URL 的图标获取过程完整跑一遍并报告每一步。
   * 用于定位「某个书签图标总是重新获取」这类只有用户环境才能复现的问题。 */
  if (message.type === 'ibb:probe-icon') {
    const url = typeof message.url === 'string' ? message.url : '';
    if (!url) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    (async () => {
      const report = { url, steps: [] };
      let origin = '';
      try {
        const parsed = new URL(url);
        origin = parsed.origin;
        report.origin = origin;
        report.protocol = parsed.protocol;
      } catch (e) {
        report.steps.push('URL 解析失败：' + e.message);
        sendResponse({ ok: true, report });
        return;
      }

      // 1. 内存缓存
      const mem = hdIconCache.get(origin);
      report.memory = mem
        ? { hasValue: typeof mem.value === 'string', ageSec: Math.round((Date.now() - mem.time) / 1000) }
        : null;
      report.steps.push('内存缓存：' + (mem ? (mem.value ? '有图标' : '记录为无图标') + '，' + Math.round((Date.now() - mem.time) / 1000) + ' 秒前' : '无'));

      // 2. 持久化缓存
      const stored = await readStoredHdIcon(origin);
      report.stored = stored === undefined ? 'none' : (stored === null ? 'null(failed)' : 'len=' + stored.length);
      report.steps.push('持久化缓存：' + report.stored);

      // 3. 原始存储条目
      try {
        const raw = await chrome.storage.local.get(HD_STORE_PREFIX + origin);
        const entry = raw && raw[HD_STORE_PREFIX + origin];
        report.rawEntry = entry
          ? { valueType: entry.value === null ? 'null' : typeof entry.value, valueLen: typeof entry.value === 'string' ? entry.value.length : 0, ageSec: Math.round((Date.now() - entry.time) / 1000) }
          : null;
      } catch (e) {
        report.rawEntry = { error: String(e) };
      }

      // 4. 实际抓取（可能耗时几秒）
      const t0 = Date.now();
      let fetched = null;
      let fetchError = null;
      try {
        fetched = await resolveHdIcon(url);
      } catch (e) {
        fetchError = String((e && e.message) || e);
      }
      report.fetchMs = Date.now() - t0;
      report.fetchResult = fetched === null ? 'null(无高清图标)' : 'len=' + fetched.length;
      if (fetchError) report.fetchError = fetchError;
      report.steps.push('实际抓取：' + report.fetchResult + '，耗时 ' + report.fetchMs + 'ms');

      // 5. 抓取后是否落盘
      try {
        const after = await chrome.storage.local.get(HD_STORE_PREFIX + origin);
        const entry = after && after[HD_STORE_PREFIX + origin];
        report.afterEntry = entry
          ? { valueType: entry.value === null ? 'null' : typeof entry.value, valueLen: typeof entry.value === 'string' ? entry.value.length : 0 }
          : null;
        report.steps.push('抓取后落盘：' + (report.afterEntry ? report.afterEntry.valueType + '(len=' + report.afterEntry.valueLen + ')' : '没有写入'));
      } catch (e) {
        report.afterEntry = { error: String(e) };
      }

      report.stats = { ...hdStats };
      report.maxBytes = HD_STORE_MAX_BYTES;
      sendResponse({ ok: true, report });
    })();
    return true;
  }

  // 打开一个网址。file:// 这类本地路径不能在内容脚本里 window.open ——
  // 页面来源无权导航到 file://，会被浏览器直接拦掉（点了没反应）。
  // 交给后台的 chrome.tabs.create 就没有来源限制。
  if (message.type === 'ibb:open-url') {
    const url = typeof message.url === 'string' ? message.url.trim() : '';
    const active = message.active !== false;
    if (!url) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    chrome.tabs.create({ url, active })
      .then((tab) => sendResponse({ ok: true, tabId: tab && tab.id }))
      .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
    return true;
  }

  if (message.type === 'ibb:open-folder') {
    const id = typeof message.id === 'string' ? message.id : '';
    if (!id) {
      sendResponse({ ok: false, error: 'bad-params' });
      return;
    }
    openFolderBookmarks(id)
      .then((count) => sendResponse({ ok: true, count }))
      .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
    return true;
  }

  return;
});

/* 页面缩放变化：通知对应标签页的内容脚本重新按 1/zoom 计算界面尺寸。 */
if (chrome.tabs && chrome.tabs.onZoomChange && typeof chrome.tabs.onZoomChange.addListener === 'function') {
  chrome.tabs.onZoomChange.addListener((info) => {
    if (!info || typeof info.tabId !== 'number') return;
    chrome.tabs.sendMessage(info.tabId, {
      type: 'ibb:zoom-changed',
      zoom: info.newZoomFactor
    }).catch(() => {
      /* 该标签页没有内容脚本（如 chrome:// 页面），忽略 */
    });
  });
}

/* 安装 / 更新时打一条日志，方便排查权限问题。
 *
 * 这里刻意不做「重载后把内容脚本重新注入已打开标签页」的补救：
 * MV3 的 Service Worker 是懒启动，扩展重新加载后它不会自行启动
 * （实测重载后 8 秒内、乃至切换标签页都唤不醒它），那段补救代码
 * 根本没有执行机会。真正有效的兜底在内容脚本里 —— 检测到上下文
 * 失效时暂存待打开的地址并刷新页面，由刷新后的新脚本接着打开。 */
chrome.runtime.onInstalled.addListener((details) => {
  console.info('[图标书签栏] 已安装/更新：', details.reason);
  // v1.29.35：Chrome 应用商店改用已知静态候选，旧版本留下的失败记录立即作废。
  // 更新与重载都清一次（全新安装没有记录，空跑无副作用）。
  // v1.29.37：清完旧失败记录后，顺带补齐书签（含文件夹内）里实际用到的已知商店图标。
  void (async () => {
    await dropStaleKnownIconFailures();
    try {
      const warmed = await warmKnownBookmarkedIcons();
      if (warmed.length) console.info('[图标书签栏] 已补齐已知商店图标：', warmed);
    } catch {
      /* 更新补偿失败不阻塞安装流程 */
    }
  })();
});
