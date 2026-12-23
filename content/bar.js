/*!
 * 图标书签栏 —— 页面注入脚本
 *
 * 在页面顶部注入一条自绘书签栏（Shadow DOM 隔离样式，不受页面 CSS 干扰）：
 *   · 书签：只显示网站图标，鼠标悬停显示「名称 + 网址」
 *   · 文件夹：保留文字（可用 emoji 命名），点击展开下拉菜单
 *
 * 数据来源：chrome.bookmarks（经后台 Service Worker 中转）
 * 图标来源：MV3 内置的 /_favicon/ 接口；被页面 CSP 拦截时回退到后台取 data URL
 */
'use strict';

(() => {
  // 重新加载扩展后，后台会重新注入本脚本。旧实例此时还占着页面，
  // 且它的 chrome.* 已全部失效 —— 连 onMessage 都收不到，没法用消息
  // 让它退出。所以在 window 上留一个纯 JS 的交接函数：它不依赖任何
  // 扩展 API，新脚本调一下就能让旧实例把书签栏和监听器全部拆掉。
  if (window.__IBB_BAR_LOADED__) {
    try {
      if (typeof window.__IBB_BAR_DISPOSE__ === 'function') {
        window.__IBB_BAR_DISPOSE__();
      } else {
        return; // 旧实例没有交接函数（早期版本），只能让它留着
      }
    } catch {
      return;
    }
  }
  window.__IBB_BAR_LOADED__ = true;

  /**
   * 版本号直接读 manifest，避免写死后与真实加载的版本不一致
   * （写死曾导致错误条显示的版本与扩展实际版本对不上，误导排查）。
   */
  const VERSION = (() => {
    try {
      return chrome.runtime.getManifest().version || '0.0.0';
    } catch {
      return '0.0.0';
    }
  })();

  /** 扩展上下文是否还有效：重新加载扩展后，旧页面里的脚本会失效。 */
  function extensionAlive() {
    try {
      if (!chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') return false;
      // 扩展重新加载后，chrome.runtime 对象还在、sendMessage 也还是函数，
      // 只有 id 变成 undefined（实测）。这是唯一可靠的失效信号 ——
      // 以前写成「id 为 undefined 时返回 true」，等于把失效当成存活，
      // 导致点击本地书签直接报 Extension context invalidated。
      return typeof chrome.runtime.id === 'string' && chrome.runtime.id.length > 0;
    } catch {
      return false;
    }
  }

  /**
   * 把 chrome.runtime.lastError 翻译成人话，避免只看到 no-response。
   * @param {{message?: string}|undefined} lastError
   */
  function describeRuntimeError(lastError) {
    const raw = String((lastError && lastError.message) || '').trim();
    if (!raw) return 'no-response';
    if (/context invalidated|receiving end does not exist/i.test(raw)) {
      return '扩展已重新加载，当前页面里还是旧脚本，请刷新本页后重试';
    }
    if (/message port closed/i.test(raw)) {
      return '后台没有响应（service worker 可能刚被回收），请重试一次';
    }
    return raw;
  }

  /* ================================================================ */
  /* 常量与状态                                                        */
  /* ================================================================ */

  const DEFAULT_SETTINGS = {
    enabled: true,
    iconSize: 17,
    menuIconSize: 15,        // 文件夹菜单里的图标尺寸（与书签栏独立）
    menuFontSize: 14,        // 文件夹菜单里的字号（px）
    menuRowPadding: 3,       // 文件夹菜单行的上下内边距（px），与字号一起决定行高
    menuColumnWidth: 200,    // 文件夹菜单单列的最小宽度（px），决定一列能放多宽的标题
    itemGap: 6,              // 图标之间的间距（像素）
    mode: 'push',            // push = 总是显示（页面下移让位） | autohide = 自动隐藏
    filterThreshold: 20,     // 菜单条目超过该数量时显示搜索框
    menuColumns: 0,          // 文件夹菜单最多几列：0 = 自动（按可用高度算），1~8 = 上限
    hoverOpenDelay: 200,     // 文件夹悬停多久才展开（毫秒），避免鼠标扫过就弹菜单
    openInNewTab: true       // 点击书签默认在新标签页打开（false = 当前标签页）
  };

  /** 菜单容器的最大宽度：列数上限就是按它算出来的，改这里要同步改 .menu 的 max-width。 */
  const MENU_MAX_WIDTH = 1160;
  /** 菜单最多允许的列数（与设置面板滑块的上限一致）。 */
  const MENU_MAX_COLUMNS = 8;

  const state = {
    settings: { ...DEFAULT_SETTINGS },
    tree: null,
    host: null,
    shadow: null,
    bar: null,
    barMore: null,
    layer: null,
    menus: [],               // 当前打开的下拉菜单栈
    tipEl: null,
    tipTimer: 0,
    hoverCloseTimer: 0,      // 鼠标离开后延迟收起菜单的计时器
    hoverOpenTimer: 0,       // 鼠标悬停后延迟展开菜单的计时器
    pointerX: -1,            // 最近一次鼠标位置（用于判断是否还停在菜单上）
    pointerY: -1,
    clipboard: null,         // 右键「复制」的书签快照（纯数据，不含原始 id）
    contextMenu: null,
    dialog: null,
    dialogResolve: null,     // 当前对话框的 resolve，用于外部关闭时正确收尾
    height: 0,
    originalMarginTop: null,
    mounted: false,
    readyTimer: 0,         // 首帧门控的兜底计时器
    zoom: 1,               // 浏览器页面缩放倍率（1 = 100%）
    styleEl: null,         // adoptedStyleSheets 不可用时的 <style> 兜底
    stripInfo: null,       // 当前错误提示的文案与选项，缩放变化时重建用
    stripRebuilding: false, // 缩放重画错误条时跳过淡入
    dpr: 0,                // 最近一次 devicePixelRatio
    baseDpr: 0,            // 「缩放 100%」对应的 devicePixelRatio（= 屏幕缩放比）
    destroyed: false,      // 已被新注入的脚本接管，旧实例停手
    observers: []          // 需要在新脚本接管时断开的 MutationObserver
  };

  /**
   * 拖动状态：书签栏与下拉菜单共用一套。
   * source 记录被拖动条目的归属，drop 记录当前落点。
   */
  const drag = {
    active: false,
    pointerId: -1,
    el: null,
    /** @type {{id: string, node: any, parentId: string, fromMenu: boolean}|null} */
    source: null,
    /** @type {{kind: 'index', parentId: string, index: number}|{kind: 'into', folderId: string, el: Element}|null} */
    drop: null,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    ghost: null,
    barIndicator: null,
    menuIndicator: null,
    press: null,
    raf: 0,
    suppressClickUntil: 0
  };

  const ICON_CACHE = new Map(); // url -> Promise<string|null>

  /* ================================================================ */
  /* 诊断：让失败可见，而不是静默什么都不显示                          */
  /* ================================================================ */

  const diag = {
    stage: 'init',
    errors: [],
    // 启动计时：定位「新标签页里书签栏要等网站加载才出现」
    t0: typeof performance !== 'undefined' && performance.now ? performance.now() : 0,
    timings: {}
  };

  function noteStage(stage) {
    diag.stage = stage;
    if (!diag.timings[stage]) {
      diag.timings[stage] = Math.round(performance.now() - diag.t0);
    }
  }

  /**
   * 把提示条摆到右上角，并且避开书签栏本身。
   *
   * 书签栏是 position:fixed 贴在视口顶部的，提示条如果也贴 top:16px
   * 就会正好压在上面那排图标上。所以这里实时量一下书签栏的底边，
   * 有书签栏就排在它下方，没有（被关掉 / autohide 收起了）就退回 16px。
   * @param {HTMLElement} strip
   */
  function placeStrip(strip) {
    if (!strip || !strip.isConnected) return;
    const unit = zoomUnit();
    let top = 16 * unit;
    try {
      const host = state.host;
      if (host && host.isConnected) {
        const rect = host.getBoundingClientRect();
        // 只在书签栏真的可见（有高度、没被 transform 移出视口）时让位
        if (rect.height > 0 && rect.bottom > 0 && rect.top < 4 * unit) {
          top = rect.bottom + 12 * unit;
        }
      }
    } catch {
      /* 量不到就用默认值，提示条位置差点无所谓 */
    }
    strip.style.top = top + 'px';
  }

  /**
   * 在页面右上角显示一条提示（不依赖 Shadow DOM，尽量保证能显示出来）。
   * @param {string} text
   * @param {{actionLabel?: string, action?: () => void, autoHideMs?: number, tone?: 'error'|'success'}} [options]
   */
  function showErrorStrip(text, options = {}) {
    if (!document.documentElement) return;
    // 记住最近一条提示：页面缩放变化时按新倍率重画（见 applyZoom）
    state.stripInfo = { text, options };
    let strip = document.getElementById('ibb-error-strip');
    if (!strip) {
      strip = document.createElement('div');
      strip.id = 'ibb-error-strip';
      // 右上角浮层卡片，而不是横贯页面顶部的通栏：
      // 通栏会整条盖住书签栏，把用户正在用的东西挡住。
      // top 由下面的 placeStrip() 动态算，要避开书签栏本身。
      strip.setAttribute('style', [
        'position:fixed', 'right:' + sc(16) + 'px', 'bottom:auto',
        'z-index:2147483647',
        'display:flex', 'align-items:flex-start', 'gap:' + sc(10) + 'px',
        'max-width:min(' + sc(420) + 'px, calc(100vw - ' + sc(32) + 'px))',
        'box-sizing:border-box',
        'padding:' + sc(9) + 'px ' + sc(11) + 'px',
        'border-radius:' + sc(8) + 'px',
        'background:#c5221f',
        'color:#fff',
        'font:' + sc(12) + 'px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif',
        'text-align:left',
        'box-shadow:0 ' + sc(8) + 'px ' + sc(24) + 'px rgba(0,0,0,.28)',
        'opacity:0',
        'transform:translateY(' + (-sc(8)) + 'px)',
        'transition:opacity .16s ease, transform .16s ease'
      ].join(';'));
      if (state.stripRebuilding) {
        // 缩放变化时原地重画：直接显示，不再闪一次淡入
        strip.style.transition = 'none';
        strip.style.opacity = '1';
        strip.style.transform = 'translateY(0)';
      }
      document.documentElement.appendChild(strip);
      placeStrip(strip);
      // 下一帧再淡入，避免「啪」地出现
      if (!state.stripRebuilding) {
        requestAnimationFrame(() => {
          strip.style.opacity = '1';
          strip.style.transform = 'translateY(0)';
        });
      }
    }

    // 复用时也要重新定位：书签栏可能刚被打开/收起，高度变了
    placeStrip(strip);

    // 成功提示用绿色，避免「已添加到文件夹」也显示成报错
    strip.style.background = options.tone === 'success'
      ? '#1a7f37'
      : (options.tone === 'warn' ? '#b06000' : (options.tone === 'info' ? '#1f2933' : '#c5221f'));

    const label = document.createElement('div');
    label.setAttribute('style', 'flex:1 1 auto;white-space:pre-wrap;word-break:break-word');
    label.textContent = '[图标书签栏 v' + VERSION + '] ' + text;

    const actions = document.createElement('div');
    actions.setAttribute('style', 'flex:0 0 auto;display:flex;gap:' + sc(6) + 'px;align-items:center');

    if (typeof options.action === 'function' && options.actionLabel) {
      const button = document.createElement('button');
      button.textContent = options.actionLabel;
      button.setAttribute('style', [
        'cursor:pointer', 'border:1px solid rgba(255,255,255,.65)',
        'background:rgba(255,255,255,.16)', 'color:#fff',
        'font:inherit', 'font-weight:600', 'padding:' + sc(2) + 'px ' + sc(9) + 'px',
        'border-radius:' + sc(4) + 'px', 'line-height:1.6'
      ].join(';'));
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        try {
          options.action();
        } catch {
          /* 动作失败就不再纠缠，错误条本身已经说明了问题 */
        }
      });
      actions.appendChild(button);
    }

    const close = document.createElement('button');
    close.textContent = '✕';
    close.setAttribute('title', '关闭');
    close.setAttribute('style', [
      'cursor:pointer', 'border:0', 'background:transparent', 'color:#fff',
      'font:inherit', 'font-size:' + sc(13) + 'px', 'padding:0 ' + sc(2) + 'px', 'opacity:.8'
    ].join(';'));
    close.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      removeErrorStrip(strip);
    });
    actions.appendChild(close);

    strip.textContent = '';
    strip.appendChild(label);
    strip.appendChild(actions);

    // 临时性提示（例如「不能拖进自己」）自动消失，长期故障则保留
    if (options.autoHideMs && options.autoHideMs > 0) {
      clearTimeout(strip._ibbTimer);
      strip._ibbTimer = setTimeout(() => removeErrorStrip(strip), options.autoHideMs);
    } else {
      clearTimeout(strip._ibbTimer);
      strip._ibbTimer = 0;
    }
  }

  /**
   * 移除错误提示条，并忘掉它的内容 —— 否则缩放变化时会把用户已经关掉的
   * 提示又重建出来。
   * @param {HTMLElement} [strip]
   */
  function removeErrorStrip(strip) {
    const el = strip || document.getElementById('ibb-error-strip');
    if (el) el.remove();
    state.stripInfo = null;
  }

  /**
   * 记录一次失败：控制台 + 页面错误条。
   * @param {string} stage
   * @param {unknown} error
   */
  function reportFatal(stage, error) {
    const message = String((error && error.message) || error || '未知错误');
    diag.errors.push({ stage, message });
    console.error('[图标书签栏] 阶段「' + stage + '」失败：', error);
    showErrorStrip('阶段「' + stage + '」失败：' + message, {
      actionLabel: '刷新页面',
      action: () => location.reload()
    });
  }

  /**
   * 命令失败时的统一提示：旧脚本失效给出「刷新页面」按钮，
   * 其余情况显示具体原因并在几秒后自动消失。
   * @param {string} prefix
   * @param {{error?: string, stale?: boolean}} result
   */
  function showCommandFailure(prefix, result) {
    const reason = (result && result.error) || '未知错误';
    const stale = Boolean(result && result.stale) || /刷新本页/.test(reason);
    showErrorStrip(prefix + '：' + reason, stale
      ? { actionLabel: '刷新页面', action: () => location.reload() }
      : { autoHideMs: 6000 });
  }

  /** 供 popup 自检使用 */
  function statusReport() {
    const children = state.tree && Array.isArray(state.tree.children) ? state.tree.children : [];
    return {
      version: VERSION,
      stage: diag.stage,
      errors: diag.errors.slice(-3),
      enabled: state.settings.enabled,
      mode: state.settings.mode,
      mounted: Boolean(state.host && state.host.isConnected),
      hasShadow: Boolean(state.shadow),
      topLevelCount: children.length,
      height: state.height,
      zoom: state.zoom,
      timings: diag.timings,
      // 首帧书签树的来源：cache = 直读本地缓存（不等后台），runtime = 等后台应答
      treeSource: diag.treeSource || null,
      // 首帧预取的诊断信息：定位「重启后先显示占位块再变成图标」
      warm: diag.warm || null,
      readyCount: HD_READY.size,
      missingCount: HD_MISSING.size,
      settings: state.settings
    };
  }

  // 自检通道：即使 boot 失败也要能应答，所以放在模块顶层立即注册
  try {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || message.type !== 'ibb:status') return false;
      try {
        sendResponse({ ok: true, status: statusReport() });
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
      return false;
    });
  } catch {
    /* 扩展上下文失效（如刚被卸载）时忽略 */
  }

  // 页面缩放变化：后台 onZoomChange 推送后立即按新倍率重建样式。
  // 放在模块顶层注册，避免 boot 尚未完成时丢掉消息。
  try {
    chrome.runtime.onMessage.addListener((message) => {
      if (!message || message.type !== 'ibb:zoom-changed') return false;
      applyZoom(message.zoom);
      return false;
    });
  } catch {
    /* 扩展上下文失效时忽略 */
  }
  // 后台在访问站点后抓到了不同的图标：就地把书签栏、溢出菜单与已展开菜单换图。
  // 与缩放的监听一样放在模块顶层注册，避免 boot 尚未完成时漏掉消息。
  try {
    chrome.runtime.onMessage.addListener((message) => {
      if (!message || message.type !== 'ibb:hd-icon-updated') return false;
      applyUpdatedHdIcon(message.origin, message.dataUrl);
      return false;
    });
  } catch {
    /* 扩展上下文失效时忽略 */
  }

  /**
   * 扩展重新加载后，后台会把新脚本重新注入本页面。此时本实例手里的
   * chrome.* 全部失效，必须把自己彻底停掉，让新实例独占页面：
   * 拆掉书签栏、断开观察器、撤销页面下移，否则会留下一条点不动的死栏。
   */
  function teardown() {
    if (state.destroyed) return;
    state.destroyed = true;
    try { closeAllPopups(); } catch { /* 已被页面清掉 */ }
    for (const ob of state.observers) {
      try { ob.disconnect(); } catch { /* 已断开 */ }
    }
    state.observers.length = 0;
    try { restorePageOffset(); } catch { /* html 可能已不存在 */ }
    try { removeErrorStrip(); } catch { /* 同上 */ }
    if (state.host) {
      try { state.host.remove(); } catch { /* 已脱离文档 */ }
    }
    state.host = null;
    state.shadow = null;
    state.bar = null;
    state.barMore = null;
    state.layer = null;
    state.mounted = false;
  }

  // 把交接函数挂到 window 上，供重新注入的新脚本调用。
  // 不用 chrome.* 通道：扩展重载后旧实例的消息监听器已经失效，收不到消息。
  try {
    window.__IBB_BAR_DISPOSE__ = () => {
      teardown();
      try { delete window.__IBB_BAR_DISPOSE__; } catch { window.__IBB_BAR_DISPOSE__ = null; }
    };
  } catch {
    /* 页面禁写 window 时忽略 */
  }

  /* ================================================================ */
  /* 小工具                                                            */
  /* ================================================================ */

  function clamp(value, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  function faviconUrlFor(url, size) {
    try {
      return chrome.runtime.getURL('/_favicon/') +
        '?pageUrl=' + encodeURIComponent(url) + '&size=' + size;
    } catch {
      return '';
    }
  }

  function firstGlyph(text) {
    const source = (text || '').trim();
    if (!source) return '?';
    const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter
      ? new Intl.Segmenter('zh', { granularity: 'grapheme' })
      : null;
    if (segmenter) {
      const first = segmenter.segment(source)[Symbol.iterator]().next();
      if (first && first.value && first.value.segment) return first.value.segment.toUpperCase();
    }
    return Array.from(source)[0].toUpperCase();
  }

  /**
   * 判断一段文字是否「只由 emoji 组成」（允许中间有空格）。
   * 用户习惯用 emoji 给文件夹当图标，这类名字应当按图标渲染，
   * 而不是按文字渲染，否则字号太小、字形还会被行盒裁掉。
   * @param {string} text
   */
  function isEmojiOnly(text) {
    const source = (text || '').trim();
    if (!source) return false;
    // \p{Extended_Pictographic} 覆盖绝大多数彩色 emoji；
    // 另外放行 ZWJ、变体选择符、肤色修饰符。
    const emojiRe = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u200d|\ufe0f|\u20e3|\s)+$/u;
    if (emojiRe.test(source) && /\p{Extended_Pictographic}/u.test(source)) return true;
    // 国旗是 Regional Indicator 两两组合，不属于 Extended_Pictographic
    if (/^(?:\p{Regional_Indicator}|\s)+$/u.test(source) && /\p{Regional_Indicator}/u.test(source)) return true;
    // 键帽组合（1️⃣ #️⃣ *️⃣）：基字符是 ASCII 数字或 #/*，必须带 U+20E3
    if (source.includes('\u20e3') && /^[#*0-9\ufe0f\u20e3\s]+$/.test(source)) return true;
    return false;
  }

  function hashHue(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) % 360;
    return hash;
  }

  function hostnameOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return url || '';
    }
  }

  function countBookmarks(node) {
    if (!node) return 0;
    if (typeof node.url === 'string') return 1;
    return (node.children || []).reduce((sum, child) => sum + countBookmarks(child), 0);
  }

  /**
   * 统计一棵树里的书签与文件夹数量（不含传入的根节点本身）。
   *
   * 之前各处口径不一：导出只数书签、导入把文件夹也算成「项」、删除又只数
   * 顶层子项，同一个操作看起来数字对不上。统一走这里，两样分开返回。
   * @param {any} node
   * @returns {{bookmarks: number, folders: number}}
   */
  function countTree(node) {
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
    if (node) {
      if (typeof node.url === 'string') bookmarks += 1;
      else walk(node.children);
    }
    return { bookmarks, folders };
  }

  /**
   * 把计数拼成一句人话：「794 个书签、15 个文件夹」。
   * 数量为 0 的那一半不显示，避免出现「0 个文件夹」这种噪音。
   * @param {{bookmarks: number, folders: number}} counts
   */
  function describeCounts(counts) {
    const parts = [];
    if (counts.bookmarks) parts.push(counts.bookmarks + ' 个书签');
    if (counts.folders) parts.push(counts.folders + ' 个文件夹');
    // 两样都是 0 时明确说「没有书签」，不要含糊地只报一个 0
    return parts.length ? parts.join('、') : '没有书签';
  }

  function findNode(node, id) {
    if (!node) return null;
    if (node.id === id) return node;
    if (!Array.isArray(node.children)) return null;
    for (const child of node.children) {
      const found = findNode(child, id);
      if (found) return found;
    }
    return null;
  }

  /* ================================================================ */
  /* 图标：优先直接用 /_favicon/，失败再向后台要 data URL，最后用首字母块 */
  /* ================================================================ */

  function resolveIconViaBackground(url) {
    if (ICON_CACHE.has(url)) return ICON_CACHE.get(url);
    const task = new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'ibb:get-favicon', url }, (response) => {
          void chrome.runtime.lastError;
          const dataUrl = response && response.ok && typeof response.dataUrl === 'string' ? response.dataUrl : null;
          if (dataUrl) {
            // 记进内存：本页后续重绘（刷新书签、设置变化）也能直接用兜底图。
            const origin = originOf(url);
            if (origin) FB_READY.set(origin, dataUrl);
          }
          resolve(dataUrl);
        });
      } catch {
        resolve(null);
      }
    });
    ICON_CACHE.set(url, task);
    return task;
  }

  const HD_CACHE = new Map(); // origin -> Promise<string|null>

  /* 已缓存好的高清图标：渲染前从后台批量取一次，命中就能首帧直接上高清图，
   * 不用先显示 16px 再等异步替换（那种「先糊后清」正是重启后最显眼的破绽）。 */
  const HD_READY = new Map(); // origin -> dataUrl
  /* 上次显示过的 Chrome 本地图标库兜底图（低清，来自 hd 记录的 fallback 字段）。
   * 高清没抓到或失败记录过期时，首帧先直接显示它，再照常尝试升级高清。 */
  const FB_READY = new Map(); // origin -> dataUrl
  /* 后台已确认「这个站点没有可用高清图标」的 origin。这些站点直接首帧落
   * 首字母块，不再每次加载都走一遍「试本地图标 → 失败 → 降级」的链路。 */
  const HD_MISSING = new Set();

  /* 与后台保持一致的持久化缓存约定，用于内容脚本直读 storage.local
   * （绕开 Service Worker 冷启动，浏览器刚重启时也能首帧拿到图标）。 */
  /* 与后台一致的「书签栏树」本地缓存约定。启动时先读它渲染首帧，
   * 不必等 Service Worker 冷启动。 */
  const TREE_STORE_KEY = 'ibb:tree-cache';
  const TREE_STORE_VER = 1;

  const HD_STORE_PREFIX = 'hd:';
  // 与后台 background.js 的 HD_CACHE_VER 保持一致：旧结构缓存直接忽略，
  // 否则改进了图标挑选逻辑后，旧错误图标还会被直读命中继续显示。
  const HD_CACHE_VER = 2;
  // 与后台保持一致：成功图标永久有效、没有时间 TTL；只有失败记录保留 30 分钟。
  // 用户访问过站点后 Chrome 图标库就有图标了，太长的失败缓存会把新图标挡住。
  const HD_TTL_FAIL_MS = 30 * 60 * 1000;

  /* 与 background.js 的 HD_KNOWN_FALLBACK_ICONS 对应：这些 origin 有已知的静态图标地址。
   * 普通站点只预取书签栏第一层；这里有稳定来源，收藏在文件夹深处也值得在页面加载后
   * 自动补抓一次（仅首次/重试到期），这样首次展开文件夹就不用等悬停或手动刷新。
   * 正式候选列表与下载校验仍只在后台维护，这里只用来挑选书签。 */
  const BUILTIN_ICON_ORIGINS = new Set([
    'https://chromewebstore.google.com',
    'https://chrome.google.com'
  ]);

  /* 本页面内已经排过补抓队的 origin。refresh() 会被多次调用，
   * 没有这个集合就会对同一站点反复发补抓请求。 */
  let WARM_REQUESTED = new Set();

  /* 滚动时跟踪的「可能贴顶」元素集合：只对这些做重新判定，
   * 避免每帧遍历整页 DOM。 */
  const fixedWatch = new Set();

  /** @param {string} url */
  function originOf(url) {
    try {
      return new URL(url).origin;
    } catch {
      return '';
    }
  }

  /**
   * 递归收集树里所有 http(s) 书签的网址。
   * @param {any[]} nodes
   * @param {string[]} out
   */
  function collectTreeUrls(nodes, out = []) {
    for (const node of nodes || []) {
      if (typeof node.url === 'string') {
        if (/^https?:/i.test(node.url)) out.push(node.url);
      } else if (Array.isArray(node.children)) {
        collectTreeUrls(node.children, out);
      }
    }
    return out;
  }

  /**
   * 递归挑出收藏在任意层级、且后台有已知静态图标候选的书签 URL。
   * 只用于定向预热这些少量 origin，不改变其他文件夹条目的按需加载。
   * @param {any[]} nodes
   * @param {string[]} out
   */
  function collectBuiltinIconUrls(nodes, out = []) {
    for (const node of nodes || []) {
      if (typeof node.url === 'string') {
        if (!/^https?:/i.test(node.url)) continue;
        const origin = originOf(node.url);
        if (origin && BUILTIN_ICON_ORIGINS.has(origin)) out.push(node.url);
      } else if (Array.isArray(node.children)) {
        collectBuiltinIconUrls(node.children, out);
      }
    }
    return out;
  }

  /**
   * 向后台批量要「已经在缓存里」的高清图标，填充 HD_READY。
   * 只读缓存、不发网络请求，所以很快；万一后台冷启动慢，最多等 900ms 就放行。
   * @param {any[]} nodes
   */
  async function warmHdIcons(nodes) {
    // 预取书签栏**第一层**的书签；唯一例外是后台有已知静态图标源的商店书签，
    // 无论藏在哪层文件夹都一并直读/预热（数量极少，不会重现全树 641 个 origin 的问题）。
    // 之前递归收集了所有子文件夹（用户那里是 641 个 origin），但绝大多数
    // 在首屏根本看不见，白白查了 570 个空键，还拖慢首帧。
    // 文件夹内的图标由「打开菜单时补抓」负责。
    const urls = [];
    const seen = new Set();
    for (const node of nodes || []) {
      if (typeof node.url === 'string' && /^https?:/i.test(node.url)) {
        urls.push(node.url);
        seen.add(node.url);
      }
    }
    for (const url of collectBuiltinIconUrls(nodes)) {
      if (!seen.has(url)) { urls.push(url); seen.add(url); }
    }
    if (!urls.length) return;

    // 第一优先：内容脚本自己直读 chrome.storage.local。
    // 走消息要等 Service Worker 冷启动（浏览器刚重启时常常几百毫秒到数秒），
    // 那段时间图标就是空的 —— 这正是「重启后先空一下再出现」的根源。
    // storage.local 是本地库读取，不需要唤醒后台，通常几毫秒就返回。
    const filledByStorage = await readStoredIconsDirect(urls);
    if (filledByStorage) return;

    const task = new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'ibb:get-hd-icons', urls }, (response) => {
          void chrome.runtime.lastError;
          const icons = response && response.ok && response.icons ? response.icons : null;
          if (icons) {
            for (const [origin, dataUrl] of Object.entries(icons)) {
              if (typeof dataUrl === 'string' && dataUrl) HD_READY.set(origin, dataUrl);
            }
          }
          const missing = response && response.ok && Array.isArray(response.missing) ? response.missing : null;
          if (missing) for (const origin of missing) HD_MISSING.add(origin);
          resolve(null);
        });
      } catch {
        resolve(null);
      }
    });

    // 冷启动时后台可能要几百毫秒甚至更久才应答；书签栏不能陪着一起等。
    // 超时就先用占位块渲染，图标到了再由 warmMissingIcons 回填。
    await Promise.race([task, new Promise((resolve) => setTimeout(resolve, 300))]);
  }

  /**
   * 直接读 chrome.storage.local 里已缓存的高清图标，填进 HD_READY / HD_MISSING。
   * 不经过 Service Worker，所以不受它冷启动影响。
   * @param {string[]} urls
   * @returns {Promise<boolean>} 是否至少处理成功（拿到键值）一次
   */
  async function readStoredIconsDirect(urls) {
    diag.warm = { mode: 'direct-start', at: Date.now() };
    if (!chrome.storage || !chrome.storage.local) {
      diag.warm = { mode: 'no-storage-api', at: Date.now() };
      return false;
    }

    const origins = [];
    const seen = new Set();
    for (const url of urls) {
      const origin = originOf(url);
      if (!origin || seen.has(origin)) continue;
      seen.add(origin);
      origins.push(origin);
    }
    if (!origins.length) return false;

    const keys = origins.map((origin) => HD_STORE_PREFIX + origin);
    let data;
    try {
      data = await chrome.storage.local.get(keys);
    } catch (e) {
      diag.warm = { mode: 'direct-failed', error: String(e && e.message || e), at: Date.now() };
      return false;
    }
    if (!data) {
      diag.warm = { mode: 'direct-null-data', at: Date.now() };
      return false;
    }

    const now = Date.now();
    for (const origin of origins) {
      const entry = data[HD_STORE_PREFIX + origin];
      if (!entry || typeof entry.time !== 'number') continue;
      if (entry.ver !== HD_CACHE_VER) continue; // 旧结构缓存，交给后台重抓
      const value = typeof entry.value === 'string' && entry.value ? entry.value : null;
      if (typeof entry.fallback === 'string' && entry.fallback.startsWith('data:image/')) {
        // 低清兜底图没有时间 TTL：哪怕高清失败记录已过期，也先显示上次的图标。
        FB_READY.set(origin, entry.fallback);
      }
      if (value) {
        // 成功的图标永久可用，不管缓存多久都直接显示；是否更新只由访问触发。
        HD_READY.set(origin, value);
      } else if (now - entry.time < HD_TTL_FAIL_MS) {
        HD_MISSING.add(origin);
      }
    }
    diag.warm = {
      mode: 'direct-ok',
      origins: origins.length,
      ready: HD_READY.size,
      fallback: FB_READY.size,
      missing: HD_MISSING.size,
      keysAsked: keys.length,
      gotKeys: Object.keys(data).length,
      at: Date.now()
    };
    return true;
  }

  /**
   * 读取当前页面 DOM 声明的图标候选（rel=icon / apple-touch-icon）。
   * 规则与后台 iconCandidatesFromHtml 保持一致：排除 mask-icon，按声明的
   * sizes 从大到小排，最多 16 个；地址以当前页面 URL 为基准解析。
   * 这一步只读已经加载的 DOM，不发任何网络请求。
   * @returns {{icon: string[], touch: string[]}}
   */
  function readPageIconCandidates() {
    /** @type {{url: string, size: number, kind: 'icon'|'touch'}[]} */
    const found = [];
    try {
      const links = document.querySelectorAll('link[rel][href]');
      for (const link of links) {
        const rel = String(link.getAttribute('rel') || '').toLowerCase().trim();
        const isTouch = rel.indexOf('apple-touch-icon') !== -1;
        const isIcon = rel.split(/\s+/).some((token) => token === 'icon');
        if (!isTouch && !isIcon) continue;
        const href = link.getAttribute('href') || '';
        if (!href) continue;

        let size = 0;
        const rawSizes = String(link.getAttribute('sizes') || '').toLowerCase();
        for (const part of rawSizes.split(/\s+/)) {
          if (part === 'any') { size = Math.max(size, 9999); continue; }
          const num = parseInt(part, 10);
          if (Number.isFinite(num)) size = Math.max(size, num);
        }
        if (isTouch) size = Math.max(size, 152);
        if (/\.svg(\?|$)/i.test(href)) size = Math.max(size, 9999);

        try {
          const resolved = new URL(href, location.href);
          if (!/^https?:$/.test(resolved.protocol)) continue;
          found.push({ url: resolved.href, size, kind: isTouch ? 'touch' : 'icon' });
        } catch {
          /* 非法地址跳过 */
        }
      }
    } catch {
      return { icon: [], touch: [] };
    }
    found.sort((a, b) => b.size - a.size);
    const pick = (kind) => found
      .filter((item) => item.kind === kind)
      .map((item) => item.url)
      .slice(0, 16);
    return { icon: pick('icon'), touch: pick('touch') };
  }

  /**
   * 告诉后台「用户刚打开了这个页面」，并带上页面已经声明的图标候选，
   * 由后台判断声明地址是否变化、是否到了 7 天复查时间。只在真实页面加载时
   * 调用；不阻塞渲染，也不主动改界面：后台抓到不同图标才推送
   * ibb:hd-icon-updated，同图或失败则保留原图。
   */
  function notifyIconVisit() {
    let url = '';
    try {
      url = String(location.href || '');
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(url)) return;

    const send = () => {
      let candidates = { icon: [], touch: [] };
      try {
        candidates = readPageIconCandidates();
      } catch {
        /* 读不到候选就不带，后台会按 checkedAt 做周期复查兜底 */
      }
      try {
        chrome.runtime.sendMessage({ type: 'ibb:refresh-icon-on-visit', url, candidates }, (response) => {
          void chrome.runtime.lastError;
          // 正常路径由后台广播就地换图；这里用本次应答再兜底应用一次，幂等。
          if (response && response.ok && response.changed && response.dataUrl) {
            applyUpdatedHdIcon(response.origin, response.dataUrl);
          }
        });
      } catch {
        /* 扩展上下文失效时忽略，不影响页面 */
      }
    };

    // boot() 可能在 document_start 后很快完成，此时 <head> 里的 <link> 还没解析；
    // 等 DOMContentLoaded 再读声明，才能拿到页面真正的图标候选。
    try {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', send, { once: true });
        return;
      }
    } catch {
      /* 读不到状态就立即尝试 */
    }
    send();
  }

  /**
   * 后台补抓一批还没缓存的图标（受后台并发与数量上限约束），完成后回填 HD_READY。
   * 不阻塞渲染：调用方先画，抓到后由 paintReadyIcons 贴上去。
   * @param {string[]} urls
   * @param {HTMLElement} [grid]
   */
  function warmMissingIcons(urls, grid) {
    if (!WARM_REQUESTED) WARM_REQUESTED = new Set();
    const missing = urls.filter((url) => {
      const origin = originOf(url);
      if (!origin) return false;
      if (HD_READY.has(origin)) return false;
      // 已经确认过「这个站点拿不到图标」的，不要再排队重抓 ——
      // 否则每次打开页面都会为它重新发一轮请求（连不上的站点尤其明显）。
      if (HD_MISSING.has(origin)) return false;
      // 同一页面里已经排过队的也不要重复发（refresh 会被调用多次）
      if (WARM_REQUESTED.has(origin)) return false;
      return true;
    });
    if (!missing.length) return;
    for (const url of missing) {
      const origin = originOf(url);
      if (origin) WARM_REQUESTED.add(origin);
    }

    try {
      chrome.runtime.sendMessage({ type: 'ibb:warm-hd-icons', urls: missing }, (warm) => {
        void chrome.runtime.lastError;
        if (!warm || !warm.ok) return;
        chrome.runtime.sendMessage({ type: 'ibb:get-hd-icons', urls: missing }, (again) => {
          void chrome.runtime.lastError;
          const fresh = again && again.ok && again.icons ? again.icons : null;
          if (fresh) {
            for (const [origin, dataUrl] of Object.entries(fresh)) {
              if (typeof dataUrl === 'string' && dataUrl) HD_READY.set(origin, dataUrl);
            }
          }
          const miss = again && again.ok && Array.isArray(again.missing) ? again.missing : null;
          if (miss) for (const origin of miss) HD_MISSING.add(origin);
          const root = grid || (state.bar ? state.bar : null);
          if (root) paintReadyIcons(root);
          // 补抓完成时若有文件夹菜单开着，也把里面还在占位的同一站点一并换成高清图。
          for (const entry of state.menus) if (entry && entry.el) paintReadyIcons(entry.el);
        });
      });
    } catch {
      /* 忽略 */
    }
  }

  /**
   * 向后台要站点的高清图标（绕过 Chrome 本地 16px 图标库）。
   * @param {string} url
   * @returns {Promise<string|null>}
   */
  function resolveHdIconViaBackground(url) {
    const origin = originOf(url);
    if (!origin) return Promise.resolve(null);
    if (HD_READY.has(origin)) return Promise.resolve(HD_READY.get(origin));
    if (HD_CACHE.has(origin)) return HD_CACHE.get(origin);
    const task = new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'ibb:get-hd-icon', url }, (response) => {
          void chrome.runtime.lastError;
          resolve(response && response.ok ? response.dataUrl : null);
        });
      } catch {
        resolve(null);
      }
    });
    HD_CACHE.set(origin, task);
    return task;
  }

  /**
   * 是不是本地路径书签：file:// 协议，或形如 C:\ 的盘符绝对路径
   * （Chrome 里存成 file:/// 但手工录入可能只写了路径）。
   * @param {string} url
   */
  function isLocalPath(url) {
    const text = String(url || '').trim();
    if (!text) return false;
    if (/^file:\/\//i.test(text)) return true;
    return /^[a-z]:[\\/]/i.test(text);
  }

  /**
   * 本地路径书签的专属图标：琥珀色文件夹（与 Chrome 自带书签夹呼应）。
   * 用内联 SVG 而不是图片，这样尺寸直接跟随 --ibb-icon，深浅背景下都清晰。
   */
  function localPathIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'fav fav-local');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6c.7 0 1.35.33 1.75.9l.6.85c.2.28.52.45.87.45H18.5A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z" fill="#F2A33C"/>'
      + '<path d="M3 10h18v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z" fill="#FFD08A"/>';
    return svg;
  }

  function letterTile(title, url, className) {
    const tile = document.createElement('span');
    tile.className = 'tile ' + (className || '');
    const glyph = firstGlyph(title || hostnameOf(url));
    tile.textContent = glyph;
    tile.style.background = 'hsl(' + hashHue(url || title || glyph) + ', 62%, 46%)';
    return tile;
  }

  /**
   * 用持久化的本地兜底图直接生成 <img>。
   * @param {{title: string, url: string}} node
   * @param {string} dataUrl
   * @param {boolean} requested true = 不再升级（高清已确认不可用）
   */
  function fallbackImgFromCache(node, dataUrl, requested) {
    const img = document.createElement('img');
    img.className = 'fav';
    img.alt = '';
    img.draggable = false;
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.dataset.ibbUrl = node.url || '';
    img.dataset.ibbFallback = 'true';
    if (requested) img.dataset.hdRequested = 'true';
    img.src = dataUrl;
    return img;
  }

  /**
   * 创建图标元素。
   *
   * 三条渲染路径，互斥：
   *  1) 缓存命中高清图 → 首帧直接 <img>，不闪。
   *  2) 已知拿不到高清图 → 有上次持久化的本地兜底图就直接显示它，否则首帧首字母块、
   *     异步问 Chrome 本地图标库，拿不到就保持首字母。
   *  3) 冷缓存或失败记录已过期 → 有本地兜底图先显示它、没有才用首字母块占位，
   *     同时照常尝试高清升级；拿到后原地换成 <img>。
   *
   * 关键：第 3 条不再用 /_favicon/ 占位。图标库没有该站点时它返回的是
   * Chrome 通用地球图标，会先闪一个地球再变成真实图标 —— 那正是用户看到的
   * 「立刻地球图标，1 秒后变成站点图标」。首字母块是本地生成的，零延迟、
   * 零请求，也不会误导。
   *
   * @param {{title: string, url: string}} node
   * @param {{lazy?: boolean}} [options] lazy = 先占位，等鼠标悬停再抓高清图
   */
  function createIcon(node, options = {}) {
    // 本地路径（file://）没有 favicon 可取，直接上专属图标，
    // 不走「首字母块 → 抓图 → 失败」的链路，避免闪一下地球或字母。
    if (isLocalPath(node.url)) {
      const local = localPathIcon();
      local.dataset.ibbUrl = node.url || '';
      local.dataset.hdRequested = 'true';
      local.dataset.ibbLocal = 'true';
      return local;
    }

    const origin = originOf(node.url);
    const ready = origin ? HD_READY.get(origin) : '';
    const knownMissing = origin ? HD_MISSING.has(origin) : false;
    const cachedFallback = origin ? FB_READY.get(origin) : '';

    // 路径 1：缓存命中，首帧就是高清图
    if (ready) {
      const img = document.createElement('img');
      img.className = 'fav';
      img.alt = '';
      img.draggable = false;
      img.decoding = 'async';
      img.referrerPolicy = 'no-referrer';
      img.dataset.ibbUrl = node.url || '';
      img.dataset.hdRequested = 'true';
      img.src = ready;
      return img;
    }

    // 路径 2：已知拿不到「高清图」，但 Chrome 自己的图标库里可能已经有图标
    // （用户访问过该站点后就会填进去）。所以先问本地图标库，拿不到再落首字母块。
    // 以前这里直接返回首字母块，导致「打开过网站、Chrome 标签页上都有图标了，
    // 书签栏却还是字母」。
    if (knownMissing) {
      // 上次已经拿到过本地兜底图：首帧直接显示它，不再先画首字母等后台应答。
      if (cachedFallback) return fallbackImgFromCache(node, cachedFallback, true);
      const fallback = document.createElement('img');
      fallback.className = 'fav';
      fallback.alt = '';
      fallback.draggable = false;
      fallback.decoding = 'async';
      fallback.referrerPolicy = 'no-referrer';
      fallback.dataset.ibbUrl = node.url || '';
      fallback.dataset.hdRequested = 'true';
      fallback.src = faviconUrlFor(node.url, 32);
      const tile = letterTile(node.title, node.url);
      tile.dataset.ibbUrl = node.url || '';
      tile.dataset.hdRequested = 'true';
      // 图标库没有该站点时 /_favicon/ 会返回地球占位图，后台已按字节指纹过滤，
      // 这里拿不到就保持首字母块。
      resolveIconViaBackground(node.url).then((dataUrl) => {
        if (dataUrl && tile.isConnected) {
          fallback.src = dataUrl;
          fallback.dataset.ibbFallback = 'true';
          tile.replaceWith(fallback);
        }
      }).catch(() => {});
      return tile;
    }

    // 路径 3：冷缓存，或高清失败记录已过期。
    // 有上次持久化的本地兜底图就先显示它（不标 hdRequested，仍会照常升级高清）；
    // 完全没有才用首字母块占位（不用 /_favicon/ 直接当占位，避免地球图标闪现）。
    let placeholder;
    if (cachedFallback) {
      placeholder = fallbackImgFromCache(node, cachedFallback, false);
    } else {
      placeholder = letterTile(node.title, node.url);
      placeholder.dataset.ibbUrl = node.url || '';
      placeholder.dataset.ibbPlaceholder = 'true';
    }

    /** 把占位块换成真实图标 */
    const apply = (dataUrl) => {
      if (!dataUrl) return;
      if (!placeholder.isConnected) return;
      const img = document.createElement('img');
      img.className = 'fav';
      img.alt = '';
      img.draggable = false;
      img.decoding = 'async';
      img.referrerPolicy = 'no-referrer';
      img.dataset.ibbUrl = node.url || '';
      img.dataset.hdRequested = 'true';
      img.src = dataUrl;
      placeholder.replaceWith(img);
    };

    const upgrade = () => {
      if (placeholder.dataset.hdRequested === 'true') return;
      placeholder.dataset.hdRequested = 'true';
      resolveHdIconViaBackground(node.url).then((dataUrl) => {
        if (dataUrl) {
          apply(dataUrl);
          return;
        }
        // 拿不到高清图：退一步用 Chrome 本地图标库的图标。
        // 后台会过滤掉 601 字节的地球占位图，拿不到就保持首字母块。
        resolveIconViaBackground(node.url).then((favicon) => {
          if (favicon) apply(favicon);
          // 否则保持首字母块，不做任何事
        });
      });
    };

    if (options.lazy) {
      placeholder.dataset.ibbLazy = 'true';
      placeholder._ibbUpgrade = upgrade;
    } else {
      upgrade();
    }

    return placeholder;
  }

  /* ================================================================ */
  /* 样式（构造样式表，避免页面 CSP 拦截 <style>）                      */
  /* ================================================================ */

  const CSS_TEXT = `
:host {
  position: fixed !important;
  top: 0 !important;
  left: 0 !important;
  right: 0 !important;
  z-index: 2147483647 !important;
  display: block !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  background: transparent !important;
  transition: transform .18s ease !important;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", Roboto, sans-serif;
  -webkit-font-smoothing: antialiased;
}

:host([data-hidden="true"]) { display: none !important; }

/* 首帧门控：宿主已挂载但图标还没就位时先隐藏。
   否则会看到一条空栏，接着图标一个个冒出来 —— 这就是「重启后先变空再出现」。 */
:host([data-ready="false"]) { visibility: hidden !important; }

.bar {
  display: flex;
  align-items: center;
  gap: var(--ibb-gap, 2px);
  box-sizing: border-box;
  padding: 3px 6px;
  background: #f6f7f9;
  border-bottom: 1px solid rgba(0, 0, 0, .13);
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  -ms-overflow-style: none;
}
.bar::-webkit-scrollbar { width: 0; height: 0; display: none; }
.bar > [data-ibb-hidden="true"] { display: none !important; }
.bar[data-dragging="true"] { cursor: grabbing; }

/* 首层条目放不下时收进这个按钮。采用原生书签栏的做法：
   栏内保持一行，多余的在右端折叠成 « 菜单，而不是让图标被裁掉。 */
.more {
  flex: 0 0 auto;
  margin-left: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: calc(var(--ibb-icon) + 5px);
  height: calc(var(--ibb-icon) + 5px);
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: #5f6368;
  font: inherit;
  font-size: calc(var(--ibb-icon) * .84);
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
}
.more[hidden] { display: none !important; }
.more:hover, .more:focus-visible, .more[data-open="true"] { background: rgba(0, 0, 0, .09); }
.bar[data-dragging="true"] .item,
.bar[data-dragging="true"] .folder { cursor: grabbing; }

.item {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: calc(var(--ibb-icon) + 5px);
  height: calc(var(--ibb-icon) + 5px);
  border-radius: 4px;
  text-decoration: none;
  outline: none;
  cursor: default;
  touch-action: none;
}
.item:hover, .item:focus-visible { background: rgba(0, 0, 0, .09); }
.item[data-dragging="source"], .folder[data-dragging="source"] { opacity: .3; }
.item[data-dragging="ghost"], .folder[data-dragging="ghost"] { margin: 0 !important; }

.fav {
  width: var(--ibb-icon);
  height: var(--ibb-icon);
  object-fit: contain;
  border-radius: 3px;
  display: block;
}

/* 本地路径书签的专属图标（内联 SVG）：不加圆角背景，直接铺满图标框。 */
.fav-local {
  flex: 0 0 auto;
  overflow: visible;
}

.tile {
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: var(--ibb-icon);
  height: var(--ibb-icon);
  border-radius: 4px;
  color: #fff;
  font-size: calc(var(--ibb-icon) * .58);
  font-weight: 600;
  line-height: 1;
  flex: 0 0 auto;
  user-select: none;
}

.folder {
  flex: 0 0 auto;
  position: relative;
  display: flex;
  align-items: center;
  gap: 2px;
  box-sizing: border-box;
  height: calc(var(--ibb-icon) + 5px);
  /* 横向留白收紧：相邻文件夹之间只剩「3+3+gap」，不再显得松散 */
  padding: 0 3px;
  border-radius: 5px;
  color: #3c4043;
  font-size: 12.5px;
  /* line-height: 1 时内容盒只有 12.5px 高，emoji 字形的墨迹会超出 em 框
     上下，再被 .bar 的 overflow-y: hidden 裁掉。给足行高让字形完整。 */
  line-height: 1.45;
  white-space: nowrap;
  cursor: default;
  user-select: none;
  outline: none;
  touch-action: none;
}
.folder:hover, .folder:focus-visible, .folder[data-open="true"] { background: rgba(0, 0, 0, .09); }
.folder .label {
  max-width: 220px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  /* emoji 是彩色字形，墨迹明显超出 em 框；裁切会把上下削掉。
     这里不裁切纵向，只在需要时用省略号收横向。 */
  padding-block: 1px;
  line-height: 1.45;
}

/* 纯 emoji 名字按「图标」渲染：与网站图标同尺寸，
   并且取消横向省略号，避免一个 emoji 就被截成半个。 */
.folder[data-emoji="true"] {
  padding: 0 2px;
  gap: 1px;
  /* emoji 字形几乎填满 em 框，比同尺寸的 favicon 显大；
     这里压到图标的 0.78 倍，视觉上才和网站图标一样高 */
  font-size: calc(var(--ibb-icon) * .78);
  line-height: 1;
}
.folder[data-emoji="true"] .label {
  max-width: none;
  overflow: visible;
  text-overflow: clip;
  padding-block: 0;
  line-height: 1.15;
  /* emoji 字形本身带内边距，这里用 flex 居中把视觉重心摆正 */
  display: inline-flex;
  align-items: center;
}
.folder[data-emoji="true"] .caret {
  width: 5px;
  height: 5px;
  opacity: .5;
}
.caret {
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  opacity: 0;
  transition: opacity .12s ease;
  pointer-events: none;
}
.folder:hover .caret, .folder:focus-visible .caret, .folder[data-open="true"] .caret { opacity: .5; }
.folder[data-open="true"] .caret { transform: rotate(180deg); }

.layer { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; }
.layer > * { pointer-events: auto; }

.ghost {
  position: fixed;
  margin: 0;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  background: rgba(26, 115, 232, .14);
  border: 1px solid rgba(26, 115, 232, .5);
  box-shadow: 0 6px 18px rgba(0, 0, 0, .25);
  opacity: .92;
  transform: translate(-50%, -50%) scale(1.08);
  pointer-events: none !important;
  z-index: 2147483647;
}
.ghost .fav, .ghost .tile { opacity: .9; }

.drop-indicator {
  position: fixed;
  width: 2px;
  border-radius: 1px;
  background: #1a73e8;
  box-shadow: 0 0 0 1px rgba(26, 115, 232, .25);
  pointer-events: none !important;
  z-index: 2147483647;
}

/* 拖动到文件夹上：整个文件夹高亮，表示“放进去” */
.folder[data-drop-into="true"],
.row[data-drop-into="true"] {
  background: rgba(26, 115, 232, .18) !important;
  box-shadow: inset 0 0 0 1.5px rgba(26, 115, 232, .8);
  border-radius: 5px;
}

.menu {
  position: fixed;
  box-sizing: border-box;
  min-width: var(--ibb-menu-min-width, 190px);
  max-width: min(1160px, calc(100vw - 12px));
  padding: 5px;
  border-radius: 8px;
  background: #fff;
  color: #202124;
  border: 1px solid rgba(0, 0, 0, .12);
  box-shadow: 0 10px 28px rgba(0, 0, 0, .2);
  display: flex;
  flex-direction: column;
  font-size: var(--ibb-menu-font, 12.5px);
  z-index: 2147483647;
  /* 列数多、条目多时，网格可能比 max-width 还宽。
     这里兜住，超出的部分在网格内部横向滚动，不让菜单顶出屏幕。 */
  overflow: hidden;
}

/* 行容器：默认单列行流；条目多到一列放不下时，由 layoutMenuColumns
   切成多列（那时才改成 column 流并写入显式行数）。 */
.menu .menu-grid {
  display: grid;
  grid-auto-flow: row;
  align-content: start;
  gap: 0 4px;
  min-width: 0;
  max-width: 100%;
  /* 绝不横向滚动：列宽由 layoutMenuColumns 算好后写死，条目名过长就省略号截断。
     纵向溢出按需由 layoutMenuColumns 设 max-height + overflow-y: auto。 */
  overflow-x: hidden;
}

.filter {
  box-sizing: border-box;
  width: 100%;
  margin: 0 0 4px;
  padding: 4px 8px;
  border-radius: 5px;
  border: 1px solid rgba(0, 0, 0, .2);
  background: rgba(0, 0, 0, .02);
  color: inherit;
  font-size: 12px;
  font-family: inherit;
  outline: none;
}
.filter:focus { border-color: #1a73e8; }

.row {
  display: flex;
  align-items: center;
  gap: var(--ibb-menu-gap, 7px);
  box-sizing: border-box;
  /* 上下内边距由「行高」设置推导（见 applyMenuMetrics） */
  padding: var(--ibb-menu-row-pad, 2px) 8px;
  border-radius: 5px;
  color: inherit;
  text-decoration: none;
  white-space: nowrap;
  line-height: var(--ibb-menu-line-height, 1.35);
  cursor: default;
  outline: none;
  /* 列宽是固定像素，行内容必须能收缩，否则文字会把格子撑宽 */
  overflow: hidden;
  min-width: 0;
}
.row:hover, .row:focus-visible { background: #e8f0fe; }
/* 文件夹菜单里的图标尺寸独立于书签栏，由 --ibb-menu-icon 控制 */
.row .fav, .row .tile { --ibb-icon: var(--ibb-menu-icon, 15px); }
.row .name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.row .arrow { flex: 0 0 auto; opacity: .45; font-size: 11px; }
.row[hidden] { display: none; }
.empty { padding: 8px 10px; color: #80868b; }
.sep { height: 1px; margin: 4px 6px; background: rgba(0, 0, 0, .09); }

.tip {
  position: fixed;
  box-sizing: border-box;
  max-width: 360px;
  padding: 6px 9px;
  border-radius: 6px;
  /* 白底黑字：和菜单、对话框保持同一套浅色外观，不再是一块深色浮层 */
  background: #fff;
  color: #202124;
  border: 1px solid rgba(0, 0, 0, .12);
  /* 字号走 CSS 变量，由 applyTipFontSize() 写入并做缩放补偿。
     原来写死 12px / 11px，既偏小，也不随页面缩放补偿，非 100% 缩放下会失真。 */
  font-size: var(--ibb-tip-font, 13px);
  line-height: 1.45;
  box-shadow: 0 8px 22px rgba(0, 0, 0, .22);
  pointer-events: none;
  z-index: 2147483647;
}
.tip .t { font-weight: 600; word-break: break-word; }
.tip .u {
  margin-top: 2px;
  color: #5f6368;
  /* 网址比标题略小一点点即可，原来 11px 明显偏小、行内小字难认 */
  font-size: calc(var(--ibb-tip-font, 13px) * .92);
  word-break: break-all;
}
.tip[hidden] { display: none; }

.ctx {
  position: fixed;
  box-sizing: border-box;
  min-width: 176px;
  padding: 5px;
  border-radius: 8px;
  background: #fff;
  color: #202124;
  border: 1px solid rgba(0, 0, 0, .12);
  box-shadow: 0 10px 28px rgba(0, 0, 0, .22);
  font-size: 12.5px;
  z-index: 2147483647;
}
.ctx .row { gap: 8px; padding: 6px 9px; cursor: default; }
.ctx .row .ico { flex: 0 0 auto; width: 15px; text-align: center; opacity: .7; }
.ctx .row.danger { color: #c5221f; }
.ctx .row.danger .ico { opacity: .9; }
.ctx .row[data-disabled="true"],
.ctx .row.disabled { opacity: .38; pointer-events: none; }
.ctx .sep { margin: 4px 6px; }

.dialog-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, .38);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2147483647;
}
.dialog {
  box-sizing: border-box;
  width: 340px;
  max-width: calc(100vw - 32px);
  padding: 16px;
  border-radius: 10px;
  background: #fff;
  color: #202124;
  border: 1px solid rgba(0, 0, 0, .12);
  box-shadow: 0 18px 48px rgba(0, 0, 0, .3);
  /* 字号走 CSS 变量，由 applyDialogFontSize() 写入并做缩放补偿。
     原来写死 13px / 12px，既偏小，也不随页面缩放补偿。 */
  font-size: var(--ibb-dialog-font, 14px);
}
.dialog .title { font-weight: 600; font-size: calc(var(--ibb-dialog-font, 14px) * 1.04); margin-bottom: 4px; }
.dialog .desc {
  color: #5f6368;
  /* 说明文字原来是 12px，比正文小一档还偏小，读起来吃力 */
  font-size: calc(var(--ibb-dialog-font, 14px) * .94);
  line-height: 1.5;
  margin-bottom: 10px;
  word-break: break-all;
}
.dialog input[type="text"] {
  box-sizing: border-box;
  width: 100%;
  padding: 7px 9px;
  border-radius: 6px;
  border: 1px solid rgba(0, 0, 0, .24);
  background: #fff;
  color: inherit;
  font-size: inherit;
  font-family: inherit;
  outline: none;
}
.dialog input[type="text"]:focus { border-color: #1a73e8; box-shadow: 0 0 0 2px rgba(26, 115, 232, .18); }
.dialog .field { margin-bottom: 9px; }
.dialog .field:last-of-type { margin-bottom: 0; }
.dialog .field > span {
  display: block;
  margin-bottom: 4px;
  color: #5f6368;
  font-size: calc(var(--ibb-dialog-font, 14px) * .86);
}
.dialog .actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}
.dialog button {
  box-sizing: border-box;
  padding: 6px 14px;
  border-radius: 6px;
  border: 1px solid rgba(0, 0, 0, .18);
  background: #fff;
  color: #202124;
  font-size: 12.5px;
  font-family: inherit;
  cursor: pointer;
}
.dialog button:hover { background: rgba(0, 0, 0, .05); }
.dialog button.primary { background: #1a73e8; border-color: #1a73e8; color: #fff; }
.dialog button.primary:hover { background: #1765cc; }
.dialog button.danger { background: #c5221f; border-color: #c5221f; color: #fff; }
.dialog button.danger:hover { background: #a91b19; }

.menu .row[data-dragging="source"] { opacity: .35; }
.menu-drag-indicator {
  position: fixed;
  height: 2px;
  border-radius: 1px;
  background: #1a73e8;
  box-shadow: 0 0 0 1px rgba(26, 115, 232, .25);
  pointer-events: none !important;
  z-index: 2147483647;
}

@media (prefers-color-scheme: dark) {
  .bar { background: #23262b; border-bottom-color: rgba(255, 255, 255, .12); }
  .item:hover, .item:focus-visible, .folder:hover, .folder[data-open="true"] { background: rgba(255, 255, 255, .12); }
  .more { color: #9aa0a6; }
  .more:hover, .more:focus-visible, .more[data-open="true"] { background: rgba(255, 255, 255, .12); }
  .folder { color: #e3e5e8; }
  .menu { background: #2b2f36; color: #e8eaed; border-color: rgba(255, 255, 255, .14); }
  .row:hover, .row:focus-visible { background: rgba(138, 180, 248, .18); }
  .filter { border-color: rgba(255, 255, 255, .22); background: rgba(255, 255, 255, .05); }
  .sep { background: rgba(255, 255, 255, .12); }
  .empty { color: #9aa0a6; }
  .tip { background: #2b2f36; color: #e8eaed; border-color: rgba(255, 255, 255, .14); }
  .tip .u { color: #9aa0a6; }
  .ctx { background: #2b2f36; color: #e8eaed; border-color: rgba(255, 255, 255, .14); }
  .ctx .row.danger { color: #f28b82; }
  .dialog { background: #2b2f36; color: #e8eaed; border-color: rgba(255, 255, 255, .14); }
  .dialog .desc { color: #9aa0a6; }
  .dialog input[type="text"] { background: #202329; border-color: rgba(255, 255, 255, .22); }
  .dialog button { background: #353a42; color: #e8eaed; border-color: rgba(255, 255, 255, .18); }
  .dialog button:hover { background: #3f444d; }
  .dialog button.primary { background: #1a73e8; border-color: #1a73e8; color: #fff; }
  .dialog button.danger { background: #c5221f; border-color: #c5221f; color: #fff; }
}

@media print {
  :host { display: none !important; }
}
`;

  /**
   * 页面缩放倍率 → 视觉补偿系数。
   * 浏览器缩放（Ctrl+/-）会放大页面 CSS 像素：fixed 元素、innerWidth/innerHeight
   * 以及我们写死的 px 尺寸会一起变大。想让书签栏保持固定的物理大小，就把所有
   * 固定尺寸乘以 1/zoom；位置和鼠标坐标仍用页面 CSS 坐标，不需要换算。
   */
  function zoomUnit() {
    const z = Number(state.zoom);
    if (!Number.isFinite(z) || z <= 0) return 1;
    // 浏览器缩放范围有限（Chrome 25%~500%），夹一下避免异常值把界面缩没
    return 1 / Math.min(5, Math.max(0.25, z));
  }

  /** 设计稿上的固定像素 → 当前缩放下的页面 CSS 像素。 */
  function sc(value) {
    return value * zoomUnit();
  }

  function scaledNumber(n) {
    return String(Math.round(n * 1000) / 1000);
  }

  /**
   * 把 CSS_TEXT 里的固定 px 长度全部按 1/zoom 缩放。
   * vw/vh/% 不匹配、保持不变 —— 它们本来就是视口/容器相对值。
   */
  function buildCssText() {
    const unit = zoomUnit();
    if (unit === 1) return CSS_TEXT;
    return CSS_TEXT.replace(/(-?(?:\d+\.?\d*|\.\d+))px\b/g, (match, raw) => {
      const value = parseFloat(raw);
      if (!Number.isFinite(value)) return match;
      return scaledNumber(value * unit) + 'px';
    });
  }

  /**
   * 把「当前缩放倍率对应」的样式表挂到 Shadow DOM 上。
   *
   * 必须在每次 refresh 里都调用：样式表是按 unit 缓存的，若缩放变化时宿主
   * 恰好还没建好（applyZoom 会提前返回），只有重新挂一次才能追上新的倍率。
   */
  function applyStyles() {
    if (!state.shadow) return;
    try {
      if (state.styleEl) state.styleEl.textContent = buildCssText();
      else state.shadow.adoptedStyleSheets = [getSheet()];
    } catch {
      /* 极端环境下样式更新失败就维持旧样式 */
    }
  }

  let sheet = null;
  let sheetUnit = 1;
  function getSheet() {
    const unit = zoomUnit();
    if (sheet && sheetUnit === unit) return sheet;
    const next = new CSSStyleSheet();
    next.replaceSync(buildCssText());
    sheet = next;
    sheetUnit = unit;
    return sheet;
  }

  /* ================================================================ */
  /* DOM 构建                                                          */
  /* ================================================================ */

  function ensureHost() {
    if (state.host && state.host.isConnected) return state.host;

    const host = document.createElement('div');
    host.id = 'icon-bookmark-bar-host';
    host.setAttribute('data-ibb', 'bar');
    // 渲染完成前先不显示：否则宿主挂上去到图标就位之间的那几十毫秒里，
    // 用户会看到一条「空栏」，接着图标一个个冒出来 —— 这就是「重启后
    // 先变空、再出现」的观感。renderBar 之后才把 data-ready 置为 true。
    host.dataset.ready = 'false';
    const shadow = host.attachShadow({ mode: 'open' });
    try {
      shadow.adoptedStyleSheets = [getSheet()];
      state.styleEl = null;
    } catch {
      /* 下面退回 <style> 标签 */
      const style = document.createElement('style');
      style.textContent = buildCssText();
      shadow.appendChild(style);
      state.styleEl = style;
    }

    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.setAttribute('part', 'bar');
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'more';
    more.hidden = true;
    more.textContent = '»';
    more.setAttribute('aria-label', '更多书签');
    more.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (drag.active || Date.now() < drag.suppressClickUntil) return;
      const top = state.menus[0];
      if (top && top.anchor === more) {
        closeMenus();
        return;
      }
      const rest = hiddenBarNodes();
      if (!rest.length) return;
      closeMenus();
      openMenu(more, { id: barParentId(), title: '更多书签', children: rest }, 0);
    });
    bar.appendChild(more);

    const layer = document.createElement('div');
    layer.className = 'layer';
    shadow.append(bar, layer);

    state.host = host;
    state.shadow = shadow;
    state.bar = bar;
    state.barMore = more;
    state.layer = layer;

    // 滚轮纵向滚动 → 横向滚动书签栏
    bar.addEventListener('wheel', (event) => {
      if (bar.scrollWidth <= bar.clientWidth) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      bar.scrollLeft += event.deltaY;
      event.preventDefault();
    }, { passive: false });

    // 空白处右键：添加当前标签页 / 新建书签 / 新建文件夹
    bar.addEventListener('contextmenu', (event) => {
      if (event.target !== bar) return; // 条目自己已经处理
      event.preventDefault();
      event.stopPropagation();
      openBlankContextMenu(event.clientX, event.clientY);
    });

    // 自动隐藏模式：鼠标离开书签栏就收起（拖动过程中不收起）
    host.addEventListener('mouseleave', () => {
      if (drag.active) return;
      if (state.settings.mode === 'autohide' && state.settings.enabled) {
        host.style.transform = 'translateY(-100%)';
      }
    });

    document.documentElement.appendChild(host);
    return host;
  }

  function applyIconSize() {
    const size = clamp(state.settings.iconSize, 12, 40);
    if (state.host) state.host.style.setProperty('--ibb-icon', sc(size) + 'px');
  }

  function applyMenuIconSize() {
    const size = clamp(state.settings.menuIconSize, 12, 40);
    if (state.host) state.host.style.setProperty('--ibb-menu-icon', sc(size) + 'px');
  }

  /** 文件夹菜单的字号、行高与列宽。三者互相牵连，集中在这里写入 CSS 变量。 */
  function applyMenuMetrics() {
    if (!state.host) return;
    const font = clamp(state.settings.menuFontSize, 10, 20);
    // 行高用倍数表达，跟随字号自动伸缩；padding 决定额外的疏密
    const pad = clamp(state.settings.menuRowPadding, 0, 14);
    const colWidth = clamp(state.settings.menuColumnWidth, 120, 420);
    state.host.style.setProperty('--ibb-menu-font', sc(font) + 'px');
    state.host.style.setProperty('--ibb-menu-row-pad', sc(pad) + 'px');
    state.host.style.setProperty('--ibb-menu-min-width', sc(colWidth) + 'px');
  }

  function applyItemGap() {
    const gap = clamp(state.settings.itemGap, 0, 24);
    if (state.host) state.host.style.setProperty('--ibb-gap', sc(gap) + 'px');
  }

  /**
   * 悬停提示的字号。比文件夹菜单字号略大一档：气泡是深色浮层里读一小段
   * 文字，字号太小会明显吃力；菜单则要在一屏里塞下更多行，不宜跟着放大。
   */
  function applyTipFontSize() {
    if (!state.host) return;
    const font = clamp(state.settings.menuFontSize, 10, 20) + 1;
    state.host.style.setProperty('--ibb-tip-font', sc(font) + 'px');
  }

  /**
   * 对话框字号。比提示气泡略小、比菜单字号略大：对话框里是要阅读并做决定
   * 的文字，太小吃力；但它不是常驻界面，不必跟着菜单设置一起变。
   */
  function applyDialogFontSize() {
    if (!state.host) return;
    const font = clamp(state.settings.menuFontSize, 10, 20) + 1;
    state.host.style.setProperty('--ibb-dialog-font', sc(font) + 'px');
  }

  /* ================================================================ */
  /* 悬停提示                                                          */
  /* ================================================================ */

  function hideTooltip() {
    clearTimeout(state.tipTimer);
    state.tipTimer = 0;
    if (state.tipEl) state.tipEl.hidden = true;
  }

  function ensureTip() {
    if (state.tipEl && state.tipEl.isConnected) return state.tipEl;
    const tip = document.createElement('div');
    tip.className = 'tip';
    tip.hidden = true;
    state.layer.appendChild(tip);
    state.tipEl = tip;
    return tip;
  }

  function positionTip(tip, anchorRect) {
    const gap = sc(6);
    const edge = sc(6);
    const rect = tip.getBoundingClientRect();
    let top = anchorRect.bottom + gap;
    if (top + rect.height > window.innerHeight - edge) {
      top = Math.max(edge, anchorRect.top - rect.height - gap);
    }
    let left = anchorRect.left + anchorRect.width / 2 - rect.width / 2;
    left = Math.min(Math.max(edge, left), window.innerWidth - rect.width - edge);
    tip.style.top = top + 'px';
    tip.style.left = left + 'px';
  }

  /**
   * @param {Element} anchor
   * @param {string} title
   * @param {string} subtitle
   */
  function showTooltip(anchor, title, subtitle) {
    clearTimeout(state.tipTimer);
    // 悬停提示的延迟跟「悬停展开延迟」共用同一个设置项：
    // 鼠标只是划过去时不至于闪一堆气泡，停住则按用户设定的时长显示。
    const delay = hoverOpenDelay();
    const show = () => {
      // 右键菜单开着时不再弹悬停提示：鼠标还停在那一行，mouseleave 不会触发，
      // 不拦的话提示会在延迟到点后冒出来并被右键菜单压住/糊在一起。
      if (state.contextMenu) return;
      const tip = ensureTip();
      tip.textContent = '';
      const t = document.createElement('div');
      t.className = 't';
      t.textContent = title || subtitle || '';
      tip.appendChild(t);
      // 「是否显示网址」不再做成设置项，统一显示：书签只显示图标，
      // 不显示网址的话悬停提示的价值就不大了。
      if (subtitle) {
        const u = document.createElement('div');
        u.className = 'u';
        u.textContent = subtitle;
        tip.appendChild(u);
      }
      // 提到图层末尾再显示。tip、menu、ctx 的 z-index 都是 2147483647，
      // 同值时谁后挂载谁在上面；而菜单是打开时才 append 的，天然排在
      // tip 之后 —— 于是「鼠标停在文件夹菜单某一行」时，提示会被菜单整个盖住。
      // 显示前把 tip 挪到 layer 末尾，保证它永远压在最上层。
      // tip 是 pointer-events:none，挪动不会抢走菜单的鼠标事件。
      if (state.layer && state.layer.lastElementChild !== tip) {
        state.layer.appendChild(tip);
      }
      tip.hidden = false;
      positionTip(tip, anchor.getBoundingClientRect());
    };
    if (delay <= 0) {
      show();
      return;
    }
    state.tipTimer = setTimeout(() => {
      state.tipTimer = 0;
      show();
    }, delay);
  }

  /* ================================================================ */
  /* 书签栏条目                                                        */
  /* ================================================================ */

  /**
   * 打开一个书签。默认开新标签页，可以在设置里改成当前标签页。
   * Ctrl/Cmd/中键/Shift 这些修饰键由浏览器原生处理，这里只接管「无修饰键的普通点击」。
   * @param {{url: string}} node
   * @param {MouseEvent} [event]
   */
  function openBookmark(node, event) {
    const url = node && node.url;
    if (!url) return;
    // 本地路径（file:// 或 C:\ 这类盘符路径）在页面里打不开：页面来源无权
    // 导航到 file://，window.open 会被静默拦掉，表现为「点了没反应」。
    // 交给后台的 chrome.tabs.create，它没有来源限制。
    // 注意这一支要在修饰键判断之前：Ctrl/中键点击 <a href="file://"> 同样会被拦。
    if (isLocalPath(url)) {
      // 扩展刚被重新加载时，本脚本的 chrome.* 已失效，后台又不会自己醒来
      // （MV3 的 Service Worker 是懒启动，实测重载后一直不启动）。
      // 这种情况没法发消息，只能刷新页面换上新脚本 —— 把要打开的地址
      // 暂存起来，刷新后由新实例接手，用户不用再点一次。
      if (!extensionAlive()) {
        stashPendingOpen(normalizeLocalUrl(url));
        return;
      }
      sendCommand({ type: 'ibb:open-url', url: normalizeLocalUrl(url), active: true })
        .then((result) => {
          if (!result.ok) showCommandFailure('打开本地文件失败', result);
        })
        .catch(() => {});
      return;
    }
    // 带修饰键时保留 <a target="_blank"> 的原生行为，让浏览器自己决定
    if (event && (event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1)) return;
    if (state.settings.openInNewTab) {
      window.open(url, '_blank', 'noopener');
      return;
    }
    window.location.href = url;
  }

  /**
   * 扩展上下文失效时点书签的应急处理：把地址暂存到 sessionStorage，
   * 然后刷新页面。刷新后新注入的脚本会调 takePendingOpen() 取回地址，
   * 由它经后台正常打开 —— 用户只需要点这一次。
   *
   * 用 sessionStorage 而不是 localStorage：它随标签页生命周期存续，
   * 不会跨标签页、也不会永久残留。
   * @param {string} url
   */
  function stashPendingOpen(url) {
    try {
      sessionStorage.setItem('ibb:pending-open', JSON.stringify({ url, at: Date.now() }));
    } catch {
      /* 隐私模式等场景下不可写，退化为什么都不做 */
    }
    try {
      location.reload();
    } catch {
      /* 忽略 */
    }
  }

  /**
   * 取出 stashPendingOpen() 暂存的地址。
   * 只认 30 秒内的记录：超时说明是用户早先误触留下的，不该突然弹窗。
   * @returns {string|null}
   */
  function takePendingOpen() {
    try {
      const raw = sessionStorage.getItem('ibb:pending-open');
      if (!raw) return null;
      sessionStorage.removeItem('ibb:pending-open');
      const data = JSON.parse(raw);
      if (!data || typeof data.url !== 'string') return null;
      if (!Number.isFinite(data.at) || Date.now() - data.at > 30000) return null;
      return data.url;
    } catch {
      return null;
    }
  }

  /**
   * 把本地路径统一成 file:// 形式。
   * Chrome 里存的多半已是 file:///C:/…，但手工录入的可能只有 C:\…。
   * @param {string} url
   */
  function normalizeLocalUrl(url) {
    const text = String(url || '').trim();
    if (/^file:\/\//i.test(text)) return text;
    if (/^[a-z]:[\\/]/i.test(text)) return 'file:///' + text.replace(/\\/g, '/');
    return text;
  }

  function makeBookmarkItem(node) {
    const a = document.createElement('a');
    a.className = 'item';
    a.href = node.url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.draggable = false;
    a.dataset.bookmarkId = node.id;
    a.setAttribute('role', 'link');
    a.appendChild(createIcon(node));

    // 普通左键点击按设置决定「新标签页 / 当前标签页」；
    // 拖动刚结束时不要顺带打开，避免拖完就跳走。
    a.addEventListener('click', (event) => {
      if (drag.active || Date.now() < drag.suppressClickUntil) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (isLocalPath(node.url) || !state.settings.openInNewTab) {
        event.preventDefault();
        openBookmark(node, event);
      }
      // 新标签页模式交给 <a target="_blank"> 原生处理，右键菜单「在新标签页打开」也能用
    });

    a.addEventListener('mouseenter', () => {
      if (drag.active) return;
      showTooltip(a, node.title || node.url, node.url);
    });
    a.addEventListener('mouseleave', hideTooltip);
    // 只有键盘导航（:focus-visible）才弹提示。
    // 鼠标点击书签打开新标签页后，这个 <a> 会拿到焦点；关掉那个标签页时
    // 浏览器把焦点还回来并触发 focus —— 若不区分，鼠标明明在别处，
    // 书签栏上却会冒出这个书签的提示气泡。
    a.addEventListener('focus', () => {
      if (!a.matches(':focus-visible')) return;
      // 双保险：焦点回来时鼠标并不在这个书签上（典型场景就是关掉刚打开的
      // 标签页），此时不该弹提示。
      if (!pointerOver(a)) return;
      showTooltip(a, node.title || node.url, node.url);
    });
    a.addEventListener('blur', hideTooltip);

    bindDrag(a, node, { parentId: barParentId(), fromMenu: false });
    bindContextMenu(a, node, { parentId: barParentId() });
    return a;
  }

  function makeFolderItem(node) {
    const btn = document.createElement('div');
    btn.className = 'folder';
    btn.tabIndex = 0;
    btn.setAttribute('role', 'button');
    btn.dataset.folderId = node.id;

    // 文件夹始终显示文字名称，只有普通书签才收敛成纯图标。
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = node.title || '未命名文件夹';
    // 纯 emoji 名字（用户拿 emoji 当图标用）按图标尺寸渲染
    if (isEmojiOnly(node.title)) btn.dataset.emoji = 'true';
    btn.appendChild(label);

    const caret = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    caret.setAttribute('class', 'caret');
    caret.setAttribute('viewBox', '0 0 8 8');
    caret.innerHTML = '<path d="M1 2.5 L4 6 L7 2.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>';
    btn.appendChild(caret);

    btn.addEventListener('mouseenter', () => {
      if (drag.active) return;
      if (state.menus.length && state.menus[0].anchor !== btn) closeMenus();
      // 文件夹悬停直接展开，不再弹「名称 + 书签数量」的气泡：
      // 菜单本身就写着名字，多一个气泡只会在展开前闪一下。
      hideTooltip();
      cancelHoverClose();
      if (!(state.menus.length && state.menus[0].anchor === btn)) {
        scheduleHoverOpen(() => openMenu(btn, node, 0));
      }
    });
    // 鼠标离开文件夹就收起它展开的菜单（延迟一点点，好让鼠标能移进菜单里）。
    btn.addEventListener('mouseleave', () => {
      hideTooltip();
      // 还没到点就离开 → 取消这次展开，鼠标扫过不会弹菜单
      cancelHoverOpen();
      scheduleHoverClose();
    });

    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (drag.active || Date.now() < drag.suppressClickUntil) return;
      cancelHoverOpen();
      const top = state.menus[0];
      if (top && top.anchor === btn) {
        // 悬停刚把菜单弹出来时，这一次点击是「确认」而不是「切换」：
        // 直接收起会让人觉得「刚展开就消失」。改成接管为点击态，保持展开。
        if (top.byHover) {
          top.byHover = false;
          return;
        }
        closeMenus();
        return;
      }
      openMenu(btn, node, 0);
    });

    btn.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        cancelHoverOpen();
        openMenu(btn, node, 0);
      }
    });

    bindDrag(btn, node, { parentId: barParentId(), fromMenu: false });
    bindContextMenu(btn, node, { parentId: barParentId() });
    return btn;
  }

  function barParentId() {
    return state.tree && state.tree.id ? state.tree.id : '1';
  }

  function renderBar() {
    const bar = state.bar;
    if (!bar) return;
    bar.textContent = '';

    const children = state.tree && Array.isArray(state.tree.children) ? state.tree.children : [];
    if (!children.length) {
      const empty = document.createElement('div');
      empty.className = 'folder';
      empty.style.opacity = '.6';
      empty.textContent = '书签栏是空的';
      bar.appendChild(empty);
    } else {
      for (const node of children) {
        if (typeof node.url === 'string') bar.appendChild(makeBookmarkItem(node));
        else if (Array.isArray(node.children)) bar.appendChild(makeFolderItem(node));
      }
    }
    if (state.barMore) {
      state.barMore.hidden = true;
      delete state.barMore.dataset.open;
      bar.appendChild(state.barMore);
    }
    layoutBarOverflow();
  }

  /** 当前被折叠进「更多」按钮的首层节点，顺序与书签树一致。 */
  function hiddenBarNodes() {
    if (!state.bar) return [];
    const hiddenIds = new Set();
    for (const el of state.bar.children) {
      if (el.dataset && el.dataset.ibbHidden === 'true' && el.dataset.ibbId) {
        hiddenIds.add(el.dataset.ibbId);
      }
    }
    if (!hiddenIds.size) return [];
    const children = state.tree && Array.isArray(state.tree.children) ? state.tree.children : [];
    return children.filter((node) => hiddenIds.has(node.id));
  }

  /**
   * 首层条目超过栏宽时折叠：只保留放得下的前缀，其余收进右端的 « 按钮。
   * 之前超出宽度的图标被 overflow 裁掉，既看不见也点不到；窗口变窄、
   * 图标放大后同样会触发，所以 resize、缩放、设置变化后都要重新算一遍。
   */
  function layoutBarOverflow() {
    const bar = state.bar;
    const more = state.barMore;
    if (!bar || !more || !bar.isConnected) return;
    const items = Array.from(bar.children).filter((el) => el.dataset.ibbItem === 'true');
    for (const el of items) delete el.dataset.ibbHidden;
    more.hidden = true;
    if (!items.length || bar.clientWidth <= 0) return;

    const cs = getComputedStyle(bar);
    const inner = bar.clientWidth
      - (parseFloat(cs.paddingLeft) || 0)
      - (parseFloat(cs.paddingRight) || 0);
    const gap = parseFloat(cs.columnGap || cs.gap) || 0;

    // 先让「更多」按钮参与测量，否则拿不到它的宽度
    more.hidden = false;
    const widths = items.map((el) => el.getBoundingClientRect().width);
    const moreWidth = more.getBoundingClientRect().width;

    let total = 0;
    for (let i = 0; i < widths.length; i += 1) total += widths[i] + (i ? gap : 0);
    if (total <= inner + 0.5) {
      more.hidden = true;
      return;
    }

    const reserve = moreWidth + gap;
    let used = 0;
    let visible = 0;
    for (let i = 0; i < widths.length; i += 1) {
      const extra = widths[i] + (visible > 0 ? gap : 0);
      if (used + extra + reserve > inner + 0.5) break;
      used += extra;
      visible += 1;
    }
    for (let i = visible; i < items.length; i += 1) items[i].dataset.ibbHidden = 'true';
    const rest = items.length - visible;
    more.setAttribute('aria-label', '还有 ' + rest + ' 个书签');
    more.title = '还有 ' + rest + ' 个书签';

    // 展开中的溢出菜单指向旧列表，布局重算后直接收掉
    const top = state.menus[0];
    if (top && top.anchor === more) closeMenus();
    more.hidden = false;
  }

  /* ================================================================ */
  /* 下拉菜单                                                          */
  /* ================================================================ */

  // 每次打开/关闭菜单都递增；openMenu 直读 storage 期间若被更新的一次打开或关闭取代，
  // 旧的异步流程必须放弃挂载，避免关掉后菜单又冒出来或两个菜单叠在一起。
  let menuOpenSeq = 0;

  function closeMenus() {
    menuOpenSeq += 1;
    cancelHoverClose();
    cancelHoverOpen();
    for (const entry of state.menus) {
      entry.el.remove();
      if (entry.anchor && entry.anchor.dataset) entry.anchor.dataset.open = 'false';
    }
    state.menus = [];
    hideTooltip();
  }

  /* 鼠标离开文件夹/菜单后，等这么久再收起。
     留一点缓冲，是为了让鼠标能从文件夹平滑移进它展开的菜单里；
     间隙只有几像素，正常移动不会超过这个时间。 */
  const HOVER_CLOSE_DELAY = 180;

  function cancelHoverClose() {
    clearTimeout(state.hoverCloseTimer);
    state.hoverCloseTimer = 0;
  }

  /** 悬停展开延迟：0 表示立即展开，最大 2000ms（设置面板滑块同范围）。 */
  function hoverOpenDelay() {
    const value = Number(state.settings.hoverOpenDelay);
    return Number.isFinite(value) ? Math.min(2000, Math.max(0, value)) : 0;
  }

  function cancelHoverOpen() {
    clearTimeout(state.hoverOpenTimer);
    state.hoverOpenTimer = 0;
  }

  /**
   * 悬停到文件夹后延迟展开。鼠标只是从书签栏上扫过时，定时器会在到点前被
   * cancelHoverOpen() 取消，菜单不会闪出来；延迟为 0 时同步展开，保持旧手感。
   * @param {() => void} open
   */
  function scheduleHoverOpen(open) {
    cancelHoverOpen();
    // 右键菜单开着时不再响应悬停，避免下拉菜单盖到右键菜单上
    if (state.contextMenu) return;
    const delay = hoverOpenDelay();
    // 打开后标记「这次是悬停打开的」，供 click 区分「悬停刚弹出」与「用户点开的」
    const run = () => {
      const result = open();
      if (result && typeof result.then === 'function') {
        // openMenu 现在要先直读 storage.local 取该文件夹的缓存图标，菜单会晚几毫秒挂载；
        // byHover 必须标在实际挂载的那一项上，否则随后点击会被当成再次展开。
        result.then((entry) => {
          if (entry && state.menus.includes(entry)) entry.byHover = true;
        }).catch(() => {});
        return;
      }
      const entry = state.menus[state.menus.length - 1];
      if (entry) entry.byHover = true;
    };
    if (delay <= 0) {
      run();
      return;
    }
    state.hoverOpenTimer = setTimeout(() => {
      state.hoverOpenTimer = 0;
      if (drag.active) return;
      // 鼠标提前离开时 mouseleave 已经 cancelHoverOpen()，这里不必再查坐标
      // （用 pointerOnPopup 复查会误伤：键盘/程序触发且没有 mousemove 的场景下坐标是 -1）
      run();
    }, delay);
  }

  /**
   * 鼠标此刻是否停在这个元素上。
   * 用最近一次 mousemove 的坐标反查，而不是依赖 mouseenter ——
   * 焦点回来时不会触发 mouseenter，坐标才是可靠的判断依据。
   * @param {Element} el
   */
  function pointerOver(el) {
    const shadow = state.shadow;
    if (!el || !shadow || typeof shadow.elementFromPoint !== 'function') return false;
    if (state.pointerX < 0 || state.pointerY < 0) return false;
    let hit = null;
    try {
      hit = shadow.elementFromPoint(state.pointerX, state.pointerY);
    } catch {
      return false;
    }
    if (!hit) return false;
    return hit === el || (typeof el.contains === 'function' && el.contains(hit));
  }

  /** 鼠标此刻是否还停在某个菜单或文件夹条目上。 */
  function pointerOnPopup() {
    const shadow = state.shadow;
    if (!shadow || typeof shadow.elementFromPoint !== 'function') return false;
    if (state.pointerX < 0 || state.pointerY < 0) return false;
    let el = null;
    try {
      el = shadow.elementFromPoint(state.pointerX, state.pointerY);
    } catch {
      return false;
    }
    if (!el || typeof el.closest !== 'function') return false;
    return Boolean(el.closest('.menu, .folder, .row'));
  }

  /**
   * 鼠标离开文件夹（或菜单）后收起菜单。
   * 到点会再确认一次鼠标位置：如果已经移进菜单里，就保持展开，
   * 否则把菜单全部收起 —— 即「鼠标离开文件夹，它就不再展开」。
   */
  function scheduleHoverClose() {
    if (!state.menus.length) return;
    cancelHoverClose();
    state.hoverCloseTimer = setTimeout(() => {
      state.hoverCloseTimer = 0;
      if (drag.active) return;
      if (pointerOnPopup()) return;
      // 右键菜单开着时不能只收下拉菜单 —— 那会留下一个孤零零的右键菜单
      // 浮在空处，用户也不知道自己在操作哪一项。要收就一起收。
      if (state.contextMenu) {
        closeContextMenu();
        closeMenus();
        return;
      }
      closeMenus();
    }, HOVER_CLOSE_DELAY);
  }

  /**
   * @param {any} node
   * @param {number} depth
   * @param {string} parentId 该行所属文件夹的 id
   */
  function makeMenuRow(node, depth, parentId) {
    const meta = { parentId, fromMenu: true };

    if (typeof node.url === 'string') {
      const row = document.createElement('a');
      row.className = 'row';
      row.href = node.url;
      row.target = '_blank';
      row.rel = 'noopener';
      row.dataset.bookmarkId = node.id;
      // 菜单里的图标按需加载：悬停到这一行时才去抓高清图
      const icon = createIcon(node, { lazy: true });
      row.appendChild(icon);
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = node.title || node.url;
      row.appendChild(name);

      row.addEventListener('mouseenter', () => {
        if (drag.active) return;
        if (typeof icon._ibbUpgrade === 'function') icon._ibbUpgrade();
        closeMenusBeyond(depth);
        // 右键菜单开着时不弹提示，避免和右键菜单叠在一起
        if (state.contextMenu) return;
        showTooltip(row, node.title || node.url, node.url);
      });
      row.addEventListener('mouseleave', hideTooltip);
      row.addEventListener('click', (event) => {
        if (drag.active || Date.now() < drag.suppressClickUntil) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        // 本地路径与「当前标签页」模式都要显式跳转；新标签页模式交给 <a target="_blank">
        if (isLocalPath(node.url) || !state.settings.openInNewTab) {
          event.preventDefault();
          openBookmark(node, event);
        }
        closeMenus();
      });
      bindDrag(row, node, meta);
      bindContextMenu(row, node, { parentId });
      return row;
    }

    const row = document.createElement('div');
    row.className = 'row';
    row.tabIndex = 0;
    row.dataset.folderId = node.id;
    const glyph = document.createElement('span');
    glyph.className = 'tile';
    glyph.textContent = '📁';
    glyph.style.background = 'transparent';
    glyph.style.fontSize = sc(15) + 'px';
    glyph.style.width = sc(16) + 'px';
    glyph.style.height = sc(16) + 'px';
    row.appendChild(glyph);

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = node.title || '未命名文件夹';
    row.appendChild(name);

    const arrow = document.createElement('span');
    arrow.className = 'arrow';
    arrow.textContent = '▸';
    row.appendChild(arrow);

    const open = () => {
      closeMenusBeyond(depth);
      openMenu(row, node, depth + 1);
    };
    row.addEventListener('mouseenter', () => {
      if (drag.active) return;
      // 子文件夹同样悬停即展开；已经不显示气泡，避免展开前闪一下名字。
      hideTooltip();
      cancelHoverClose();
      // 只展开比自己更深的一层，同一层已经开着就不再重建（否则行内微动会闪）。
      if (!state.menus[depth + 1] || state.menus[depth + 1].anchor !== row) {
        scheduleHoverOpen(() => {
          if (!row.isConnected) return;
          if (state.menus[depth + 1] && state.menus[depth + 1].anchor === row) return;
          open();
        });
      }
    });
    // 鼠标离开子文件夹行同样收起它展开的下层菜单
    row.addEventListener('mouseleave', () => {
      hideTooltip();
      cancelHoverOpen();
      scheduleHoverClose();
    });
    row.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (drag.active || Date.now() < drag.suppressClickUntil) return;
      // 点击已立即展开，别让还在排队的悬停定时器再重建一次（会闪）
      cancelHoverOpen();
      open();
    });
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        open();
      }
    });
    bindDrag(row, node, meta);
    bindContextMenu(row, node, { parentId });
    return row;
  }

  function closeMenusBeyond(depth) {
    while (state.menus.length > depth + 1) {
      const entry = state.menus.pop();
      entry.el.remove();
      if (entry.anchor && entry.anchor.dataset) entry.anchor.dataset.open = 'false';
    }
  }

  /**
   * 菜单打开后，用「已经缓存好」的高清图标补齐还没就位的行。
   * 只读缓存、不发网络请求；懒加载仍然保留给真正没缓存的条目。
   * @param {HTMLElement} grid
   * @param {any[]} children
   */
  function hydrateMenuIcons(grid, children) {
    const urls = [];
    for (const child of children) {
      if (typeof child.url !== 'string') continue;
      const origin = originOf(child.url);
      // 直读预热已经填过高清或兜底图的 origin 无需再问后台；显示已经就位。
      if (!origin || HD_READY.has(origin) || FB_READY.has(origin)) continue;
      urls.push(child.url);
    }
    if (!urls.length) return;

    try {
      chrome.runtime.sendMessage({ type: 'ibb:get-hd-icons', urls }, (response) => {
        void chrome.runtime.lastError;
        const icons = response && response.ok && response.icons ? response.icons : null;
        if (icons) {
          for (const [origin, dataUrl] of Object.entries(icons)) {
            if (typeof dataUrl === 'string' && dataUrl) HD_READY.set(origin, dataUrl);
          }
          paintReadyIcons(grid);
        }
        const miss = response && response.ok && Array.isArray(response.missing) ? response.missing : null;
        if (miss && miss.length) {
          for (const origin of miss) HD_MISSING.add(origin);
          paintMissingIcons(grid);
        }
        // 剩下的确实是没抓过的 —— 这里**刻意不补抓**。
        //
        // 以前这里会调 warmMissingIcons(urls, grid) 把整个文件夹的图标
        // 一次性抓完，代价是「打开一个含 N 个站点的文件夹 = N 次起步的
        // 网络请求」（每站至少一次首页 + 若干张图）。而用户往往只是打开
        // 看看、并不点进去，这笔开销完全是白付的。
        //
        // 现在改为纯按需：每行图标由 makeMenuRow 里的 lazy 占位块 +
        // _ibbUpgrade 负责，鼠标悬停到哪一行才抓哪一行。打开文件夹本身
        // 零网络请求，只读缓存。未缓存的条目先显示首字母块，悬停即出图。
      });
    } catch {
      /* 忽略 */
    }
  }

  /**
   * 后台在访问站点后确认图标有更新：同步本页的图标表，并把书签栏、溢出菜单
   * 与已展开的文件夹菜单里该站点的旧图就地换成新图。没有显示的页面只更新
   * 内存表，下次渲染直接命中新图。重复调用结果相同。
   * @param {string} origin
   * @param {string} dataUrl
   */
  function applyUpdatedHdIcon(origin, dataUrl) {
    if (typeof origin !== 'string' || !origin) return;
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return;
    HD_READY.set(origin, dataUrl);
    HD_MISSING.delete(origin);
    HD_CACHE.set(origin, Promise.resolve(dataUrl));
    const roots = [];
    if (state.bar) roots.push(state.bar);
    for (const entry of state.menus) if (entry && entry.el) roots.push(entry.el);
    for (const root of roots) {
      // 仍在上游的占位块（首帧尚未贴图）直接换成新图
      paintReadyIcons(root);
      for (const img of root.querySelectorAll('img.fav')) {
        if (!img.isConnected) continue;
        if (originOf(img.dataset.ibbUrl || '') !== origin) continue;
        if (img.dataset.ibbLocal === 'true') continue;
        img.dataset.hdRequested = 'true';
        delete img.dataset.ibbFallback;
        if (img.src !== dataUrl) img.src = dataUrl;
      }
    }
  }

  /**
   * 把 HD_READY 里已有的高清图贴到网格内尚未升级的图标上。
   * @param {HTMLElement} grid
   */
  function paintReadyIcons(grid) {
    // 占位块（首帧的 span.tile）换成高清图
    for (const tile of grid.querySelectorAll('.tile[data-ibb-placeholder="true"]')) {
      if (!tile.isConnected) continue;
      const origin = originOf(tile.dataset.ibbUrl || '');
      const ready = origin ? HD_READY.get(origin) : '';
      if (!ready) continue;
      const img = document.createElement('img');
      img.className = 'fav';
      img.alt = '';
      img.draggable = false;
      img.decoding = 'async';
      img.referrerPolicy = 'no-referrer';
      img.dataset.ibbUrl = tile.dataset.ibbUrl || '';
      img.dataset.hdRequested = 'true';
      img.src = ready;
      tile.replaceWith(img);
    }
    for (const img of grid.querySelectorAll('img.fav')) {
      if (!img.isConnected) continue;
      if (img.dataset.hdRequested === 'true') continue;
      const origin = originOf(img.dataset.ibbUrl || '');
      const ready = origin ? HD_READY.get(origin) : '';
      if (!ready) continue;
      img.dataset.hdRequested = 'true';
      img.src = ready;
    }
  }

  /**
   * 强制重抓某个站点的图标并就地更新所有引用它的图标元素。
   *
   * 扩展只在实际访问站点时后台复查图标；若想立刻强制更新，提供这个手动入口：
   * 清掉该 origin 的缓存、重抓一次，
   * 再把页面上所有指向该站点的 <img>/占位块换成新图。
   * @param {string} url
   */
  function refreshBookmarkIcon(url) {
    const origin = originOf(url);
    if (!origin) return Promise.resolve(false);
    // 先把本地状态清干净，否则 paintReadyIcons 还会读到旧值
    HD_READY.delete(origin);
    HD_MISSING.delete(origin);
    HD_CACHE.delete(origin);
    if (WARM_REQUESTED) WARM_REQUESTED.delete(origin);

    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'ibb:refresh-hd-icon', url }, (response) => {
          void chrome.runtime.lastError;
          const dataUrl = response && response.ok && typeof response.dataUrl === 'string'
            ? response.dataUrl
            : null;
          if (dataUrl) {
            HD_READY.set(origin, dataUrl);
            // 页面上该站点的所有图标：书签栏、已展开的菜单都换掉
            const roots = [];
            if (state.bar) roots.push(state.bar);
            for (const entry of state.menus) if (entry && entry.el) roots.push(entry.el);
            for (const root of roots) {
              for (const img of root.querySelectorAll('img.fav')) {
                if (originOf(img.dataset.ibbUrl || '') === origin) {
                  img.dataset.hdRequested = 'true';
                  img.src = dataUrl;
                }
              }
            }
          } else {
            HD_MISSING.add(origin);
          }
          resolve(Boolean(dataUrl));
        });
      } catch {
        resolve(false);
      }
    });
  }

  /**
   * 把「已知拿不到高清图」的行换成首字母块。
   * 处理的是这种情况：渲染时 HD_MISSING 还没到（首帧），先挂了 /_favicon/
   * 的通用地球图标；等批量结果回来后再纠正成首字母方块。
   * @param {HTMLElement} root
   */
  function paintMissingIcons(root) {
    // 占位块已经是首字母块了，只需标记成不再请求
    for (const tile of root.querySelectorAll('.tile[data-ibb-placeholder="true"]')) {
      if (!tile.isConnected) continue;
      const origin = originOf(tile.dataset.ibbUrl || '');
      if (!origin || !HD_MISSING.has(origin)) continue;
      tile.dataset.hdRequested = 'true';
      delete tile.dataset.ibbPlaceholder;
    }
    for (const img of root.querySelectorAll('img.fav')) {
      if (!img.isConnected) continue;
      const url = img.dataset.ibbUrl || '';
      const origin = originOf(url);
      if (!origin || !HD_MISSING.has(origin)) continue;
      // 已经有高清图的不动
      if (String(img.src || '').startsWith('data:image')) continue;
      const row = img.parentElement;
      // 标题来源：菜单行有 dataset.search，书签栏的 .item 只有 href，
      // 取不到就用主机名，避免生成一个没有文字的空白方块。
      const title = (row && (row.dataset.search || row.getAttribute('aria-label'))) || hostnameOf(url) || '';
      img.dataset.hdRequested = 'true';
      // 没有「高清图」不代表没有图标：先问 Chrome 本地图标库（用户访问过站点后
      // 那里就有图标了，后台会滤掉地球占位图），拿不到才降级成首字母块。
      resolveIconViaBackground(url).then((favicon) => {
        if (!favicon) {
          if (img.isConnected) img.replaceWith(letterTile(title, url));
          return;
        }
        if (img.isConnected) {
          img.src = favicon;
          img.dataset.ibbFallback = 'true';
        }
      }).catch(() => {
        if (img.isConnected) img.replaceWith(letterTile(title, url));
      });
    }
  }

  /**
   * 在 anchor 下方（或上方）打开一个文件夹菜单。
   * @param {Element} anchor
   * @param {{title: string, children?: any[]}} node
   * @param {number} depth
   * @returns {Promise<{el: HTMLElement, anchor: Element, node: any} | null>} 实际挂载的菜单项；被取代或已关闭时为 null
   */
  async function openMenu(anchor, node, depth) {
    const openSeq = ++menuOpenSeq;
    cancelHoverClose();
    closeMenusBeyond(depth - 1);
    if (state.menus.length > depth) {
      const stale = state.menus.pop();
      stale.el.remove();
      if (stale.anchor && stale.anchor.dataset) stale.anchor.dataset.open = 'false';
    }

    hideTooltip();
    const menu = document.createElement('div');
    menu.className = 'menu';
    menu.setAttribute('role', 'menu');
    // 鼠标在菜单里时取消「离开即收起」的计时；移出菜单则重新计时
    menu.addEventListener('mouseenter', () => {
      cancelHoverOpen();
      cancelHoverClose();
    });
    menu.addEventListener('mouseleave', () => {
      hideTooltip();
      scheduleHoverClose();
    });

    const children = Array.isArray(node.children) ? node.children : [];
    // 文件夹菜单和书签栏顶层走同一条首帧路径：建行之前直接读 storage.local，
    // 把该文件夹内已缓存的高清图/上次兜底图先放进 HD_READY/FB_READY。
    // 这样重启后展开文件夹首帧就是图标，不必等 Service Worker 冷启动回消息
    // 再补画（以前要过几秒才从首字母变成图标）。只读该层直接子项的键，
    // 不递归子文件夹、不发网络请求；没缓存过的行仍保持按需加载。
    if (children.length) {
      const preloadUrls = [];
      for (const child of children) {
        if (typeof child.url !== 'string' || !/^https?:/i.test(child.url)) continue;
        const origin = originOf(child.url);
        if (!origin || HD_READY.has(origin) || FB_READY.has(origin) || HD_MISSING.has(origin)) continue;
        preloadUrls.push(child.url);
      }
      if (preloadUrls.length) {
        await readStoredIconsDirect(preloadUrls);
        if (openSeq !== menuOpenSeq || !anchor.isConnected) return null;
      }
    }
    let input = null;

    if (children.length > clamp(state.settings.filterThreshold, 3, 200)) {
      input = document.createElement('input');
      input.className = 'filter';
      input.type = 'text';
      input.placeholder = '筛选「' + (node.title || '') + '」…';
      input.addEventListener('input', () => {
        const keyword = input.value.trim().toLowerCase();
        for (const row of menu.querySelectorAll('.row')) {
          const haystack = (row.dataset.search || '').toLowerCase();
          row.hidden = Boolean(keyword) && !haystack.includes(keyword);
        }
      });
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          if (input.value) {
            input.value = '';
            input.dispatchEvent(new Event('input'));
          } else {
            closeMenus();
          }
        }
      });
      menu.appendChild(input);
    }

    if (!children.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '（空文件夹）';
      menu.appendChild(empty);
    } else {
      const grid = document.createElement('div');
      grid.className = 'menu-grid';
      for (const child of children) {
        const row = makeMenuRow(child, depth, node.id);
        row.dataset.search = [child.title || '', child.url || ''].join(' ');
        grid.appendChild(row);
      }
      menu.appendChild(grid);
      hydrateMenuIcons(grid, children);
    }

    state.layer.appendChild(menu);
    const entry = { el: menu, anchor, node };
    state.menus.push(entry);
    if (anchor.dataset) anchor.dataset.open = 'true';

    // 定位：优先贴 anchor 下方，越界则翻转到上方/左侧
    const anchorRect = anchor.getBoundingClientRect();
    // 行高收紧后单屏能放更多行，可用高度也放宽到视口的 82%
    const maxHeight = Math.max(sc(160), window.innerHeight * 0.82);
    menu.style.maxHeight = maxHeight + 'px';

    layoutMenuColumns(menu, maxHeight);

    const rect = menu.getBoundingClientRect();
    const edge = sc(6);
    let left;
    if (depth === 0) {
      left = anchorRect.left;
    } else {
      left = anchorRect.right + sc(2);
      if (left + rect.width > window.innerWidth - edge) left = anchorRect.left - rect.width - sc(2);
    }
    left = Math.min(Math.max(edge, left), Math.max(edge, window.innerWidth - rect.width - edge));

    let top;
    if (depth === 0) {
      top = anchorRect.bottom + sc(4);
      if (top + rect.height > window.innerHeight - edge) top = Math.max(edge, anchorRect.top - rect.height - sc(4));
    } else {
      top = anchorRect.top - sc(5);
      if (top + rect.height > window.innerHeight - edge) top = Math.max(edge, window.innerHeight - rect.height - edge);
    }

    menu.style.left = left + 'px';
    menu.style.top = Math.max(edge, top) + 'px';

    if (input) input.focus({ preventScroll: true });
    return entry;
  }

  /**
   * 把菜单行按可用高度切成若干列，纵向放不下就横向展开，避免滚动。
   * @param {HTMLElement} menu
   * @param {number} maxHeight
   */
  function layoutMenuColumns(menu, maxHeight) {
    const grid = menu.querySelector('.menu-grid');
    if (!grid) return;

    const rows = Array.from(grid.children);
    if (!rows.length) return;

    grid.style.gridTemplateRows = 'none';
    grid.style.gridAutoFlow = 'row';
    grid.style.gridAutoColumns = '';
    grid.style.maxHeight = '';
    grid.style.overflowY = '';
    grid.style.width = '';

    // 量一行的高度（含 padding），行高一致时用它算每列能放多少行。
    // 注意：菜单刚插入 DOM 时可能还没完成布局，getBoundingClientRect 会返回
    // 接近 0 的值（实测 5.05px），据此算出的「每列行数」会离谱地大，
    // 于是本该分 4 列却只分 2 列。用 CSS 里的行高兜底。
    const measuredRow = rows[0].getBoundingClientRect().height;
    // 兜底行高 = max(图标, 字号×1.35) + 上下 padding×2；取不到实测值时用它
    const menuIcon = clamp(state.settings.menuIconSize, 12, 40);
    const menuFont = clamp(state.settings.menuFontSize, 10, 20);
    const menuPad = clamp(state.settings.menuRowPadding, 0, 14);
    const FALLBACK_ROW = sc(Math.max(menuIcon, menuFont * 1.35) + menuPad * 2);
    const rowHeight = measuredRow >= sc(12) ? measuredRow : FALLBACK_ROW;

    // 菜单里除网格外的固定开销（内边距、边框、搜索框）。
    // 不能用「菜单高 - 网格高」反推：测量时网格还没分行，所有行堆在一列里，
    // 高度会撑破 max-height，相减得到的差值严重失真，会把每列行数算成 1。
    const menuStyle = window.getComputedStyle(menu);
    let chrome = num(menuStyle.paddingTop) + num(menuStyle.paddingBottom)
      + num(menuStyle.borderTopWidth) + num(menuStyle.borderBottomWidth);
    for (const child of Array.from(menu.children)) {
      if (child === grid) continue;
      const rect = child.getBoundingClientRect();
      const cs = window.getComputedStyle(child);
      chrome += rect.height + num(cs.marginTop) + num(cs.marginBottom);
    }

    const usable = Math.max(rowHeight, maxHeight - chrome - sc(2));
    const perColumn = Math.max(1, Math.floor(usable / rowHeight));

    // 一列就够、不用分列时，仍要按「列宽」设置约束单列宽度：
    // 菜单默认由内容撑开，用户调小列宽却看不到变化会以为设置失效。
    const colWidthSetting = clamp(state.settings.menuColumnWidth, 120, 420);
    if (rows.length <= perColumn) {
      const widest = rows.reduce((w, row) => Math.max(w, row.scrollWidth + sc(16)), 0);
      const oneCol = Math.max(sc(120), Math.min(widest, sc(colWidthSetting)));
      grid.style.gridAutoColumns = oneCol + 'px';
      grid.style.gridTemplateColumns = oneCol + 'px';
      return; // 一列就够，不用分
    }

    // 用户设置的是「最大列数」，不是「固定列数」：
    // 条目少的文件夹仍然只占它需要的列数，不会被硬撑成 N 列。
    const wantedMax = clamp(state.settings.menuColumns, 0, MENU_MAX_COLUMNS);

    // 列宽估算：按内容，但**不参与列数决策**。
    // 关键教训：之前用最长标题（可达 360px）去算能放几列，结果长标题的文件夹
    // 只能排 2 列，用户设 6 列也不生效。列数应该由「条目需要几列」和「用户上限」
    // 决定，列宽最后再按列数均分并截断文字。
    const minCol = sc(colWidthSetting);
    // 内容期望宽度的上限跟着列宽设置走：设得窄就整体更紧凑，设得宽就允许更长标题
    const desiredCap = sc(Math.min(colWidthSetting * 2, 460));
    const desired = rows.reduce((widest, row) => {
      return Math.max(widest, Math.min(desiredCap, row.scrollWidth + sc(16)));
    }, minCol);

    // 网格可用宽度：按 .menu 的 CSS 上限推导，而不是量 clientWidth
    // （测量时网格还没铺开，clientWidth 会偏小）。
    // .menu: max-width = min(MENU_MAX_WIDTH, 100vw - 12px)，padding 5px×2，border 1px×2。
    const gap = sc(4);
    const menuMaxWidth = Math.min(sc(MENU_MAX_WIDTH), window.innerWidth - sc(12));
    const gridMaxWidth = Math.max(sc(120), menuMaxWidth - sc(5) * 2 - sc(1) * 2 - sc(2));

    // 一列至少要这么宽才读得下书名；太窄会把标题截成几个字，失去意义。
    // 用于推算「宽度能容纳几列」：旧菜单宽 880px 时只能容 4 列，用户设 5 列也不生效，
    // 所以菜单宽度上限放宽到 1160px，这里仍取 170px 的可读下限。
    const MIN_COL = sc(Math.max(100, colWidthSetting - 20));

    // 列数上限由三方面共同约束：
    //  a) 视口/菜单宽度能容纳多少列（按 MIN_COL 估算）
    //  b) 用户设置的上限（0 = 自适应，1~8 = 最多几列）
    //  c) 条目真正需要几列 —— 4 列就排得下时不必凑满 5 列
    const needed = Math.ceil(rows.length / perColumn);
    // 留 2px 余量，避免浮点/边框取整导致最后一列差一两像素
    const widthLimit = Math.max(1, Math.floor((gridMaxWidth - sc(2) + gap) / (MIN_COL + gap)));
    const softLimit = wantedMax > 0 ? wantedMax : widthLimit;
    const columns = Math.max(1, Math.min(widthLimit, softLimit, needed, MENU_MAX_COLUMNS));

    if (columns <= 1) {
      // 单列时也要尊重「列宽」设置：菜单默认宽度由内容撑开，
      // 用户调小列宽却看到菜单纹丝不动，会以为设置没生效。
      grid.style.gridAutoColumns = Math.min(desired, sc(colWidthSetting)) + 'px';
      grid.style.gridTemplateColumns = grid.style.gridAutoColumns;
      // 只允许一列时，行数可能超过可用高度 → 内部纵向滚动
      if (rows.length * rowHeight > usable + sc(1)) {
        grid.style.maxHeight = usable + 'px';
        grid.style.overflowY = 'auto';
      }
      return;
    }

    const rowsPerColumn = Math.ceil(rows.length / columns);

    // 列宽取「均分可用宽度」与「内容期望宽度」的较小值：
    // 保证 列数 × 列宽 + 间距 ≤ 容器宽度，所以永远不会出现横向滚动条。
    // 纵向滚动条会吃掉约 10~17px 的宽度，这里预留出来；
    // 否则内容刚好铺满时会因为滚动条而多出一条横向滚动条。
    const scrollbarReserve = rowsPerColumn * rowHeight > usable + sc(1) ? sc(16) : 0;
    const evenWidth = Math.floor((gridMaxWidth - sc(2) - scrollbarReserve - gap * (columns - 1)) / columns);
    // 「列宽」设置同时是每列的宽度上限：调小它，列就变窄（标题更多省略号），
    // 而不是被可用宽度均分掉、用户看不到任何变化。
    const columnWidth = Math.max(sc(60), Math.min(desired, evenWidth, sc(colWidthSetting)));

    // 必须显式给出每列的行数，否则 column 流会把每个条目单独摊成一列
    grid.style.gridAutoFlow = 'column';
    // 用确定的像素宽度（不是 max-content），避免内容撑宽网格
    grid.style.gridAutoColumns = columnWidth + 'px';
    grid.style.gridTemplateRows = 'repeat(' + rowsPerColumn + ', auto)';

    // 高度兜底：即使分列，整块网格也不能顶出视口 → 超出就内部滚动
    if (rowsPerColumn * rowHeight > usable + sc(1)) {
      grid.style.maxHeight = usable + 'px';
      grid.style.overflowY = 'auto';
    }
  }

  /**
   * 把 CSS 长度值转成数字，取不到时按 0 处理。
   * @param {string} value
   * @returns {number}
   */
  function num(value) {
    const parsed = parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  /* ================================================================ */
  /* 拖动排序                                                          */
  /* ================================================================ */

  function barItems() {
    if (!state.bar) return [];
    return Array.from(state.bar.children).filter(
      (el) => el.dataset.ibbItem === 'true' && el.dataset.ibbHidden !== 'true'
    );
  }

  function topLevelIds() {
    const children = state.tree && Array.isArray(state.tree.children) ? state.tree.children : [];
    return children.map((node) => node.id);
  }

  function treeNodeById(id) {
    if (!id) return null;
    if (state.tree && state.tree.id === id) return state.tree;
    return findNode(state.tree, id);
  }

  function childrenOf(parentId) {
    const node = treeNodeById(parentId);
    return node && Array.isArray(node.children) ? node.children : [];
  }

  function isFolderNode(node) {
    return Boolean(node) && typeof node.url !== 'string';
  }

  /**
   * childId 是否就是 node 本身或它的后代。
   * @param {any} node
   * @param {string} childId
   */
  function containsNode(node, childId) {
    if (!node || !childId) return false;
    if (node.id === childId) return true;
    if (!Array.isArray(node.children)) return false;
    return node.children.some((child) => containsNode(child, childId));
  }

  function ensureGhost() {
    if (drag.ghost && drag.ghost.isConnected) return drag.ghost;
    const ghost = document.createElement('div');
    ghost.className = 'ghost';
    state.layer.appendChild(ghost);
    drag.ghost = ghost;
    return ghost;
  }

  function ensureBarIndicator() {
    if (drag.barIndicator && drag.barIndicator.isConnected) return drag.barIndicator;
    const indicator = document.createElement('div');
    indicator.className = 'drop-indicator';
    indicator.hidden = true;
    state.layer.appendChild(indicator);
    drag.barIndicator = indicator;
    return indicator;
  }

  function ensureMenuIndicator() {
    if (drag.menuIndicator && drag.menuIndicator.isConnected) return drag.menuIndicator;
    const indicator = document.createElement('div');
    indicator.className = 'menu-drag-indicator';
    indicator.hidden = true;
    state.layer.appendChild(indicator);
    drag.menuIndicator = indicator;
    return indicator;
  }

  function hideIndicators() {
    if (drag.barIndicator) drag.barIndicator.hidden = true;
    if (drag.menuIndicator) drag.menuIndicator.hidden = true;
  }

  function clearDropHighlights() {
    if (!state.layer) return;
    for (const el of state.layer.querySelectorAll('[data-drop-into="true"]')) {
      delete el.dataset.dropInto;
    }
  }

  function clearDragVisuals() {
    if (drag.ghost) {
      drag.ghost.remove();
      drag.ghost = null;
    }
    hideIndicators();
    clearDropHighlights();
    if (drag.el && drag.el.dataset) delete drag.el.dataset.dragging;
    if (state.bar) delete state.bar.dataset.dragging;
  }

  /**
   * 书签栏落点：文件夹中部 → 拖入；其余按条目中点算插入位置。
   * @param {number} clientX
   * @returns {{kind: 'into', folderId: string, el: Element}
   *          |{kind: 'index', parentId: string, index: number, left: number}}
   */
  function computeBarDrop(clientX) {
    const barId = state.tree ? state.tree.id : '1';
    const items = barItems();

    for (const el of items) {
      const folderId = el.dataset.folderId;
      if (!folderId) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < sc(8)) continue;
      const zone = rect.width * 0.28;
      if (clientX >= rect.left + zone && clientX <= rect.right - zone) {
        return { kind: 'into', folderId, el };
      }
    }

    for (let i = 0; i < items.length; i += 1) {
      const rect = items[i].getBoundingClientRect();
      if (clientX < rect.left + rect.width / 2) {
        return { kind: 'index', parentId: barId, index: i, left: rect.left };
      }
    }
    if (!items.length) return { kind: 'index', parentId: barId, index: 0, left: sc(8) };
    const last = items[items.length - 1].getBoundingClientRect();
    return { kind: 'index', parentId: barId, index: items.length, left: last.right };
  }

  /**
   * 下拉菜单落点：文件夹行中部 → 拖入；其余按行中点算插入位置。
   * @param {number} clientX
   * @param {number} clientY
   */
  function computeMenuDrop(clientX, clientY) {
    for (let i = state.menus.length - 1; i >= 0; i -= 1) {
      const entry = state.menus[i];
      if (!entry.el || !entry.el.isConnected) continue;
      const rect = entry.el.getBoundingClientRect();
      const insideX = clientX >= rect.left - sc(12) && clientX <= rect.right + sc(12);
      const insideY = clientY >= rect.top - sc(6) && clientY <= rect.bottom + sc(6);
      if (!insideX || !insideY) continue;

      const parentId = entry.node && entry.node.id ? entry.node.id : '1';
      const rows = Array.from(entry.el.querySelectorAll('.row')).filter((row) => !row.hidden);

      for (const row of rows) {
        const folderId = row.dataset.folderId;
        if (!folderId) continue;
        const rowRect = row.getBoundingClientRect();
        if (rowRect.width < sc(8)) continue;
        // 菜单是纵向排列的，命中区必须同时校验 Y，否则会把别的行的位置算到这一行头上
        if (clientY < rowRect.top || clientY > rowRect.bottom) continue;
        const zone = rowRect.width * 0.28;
        if (clientX >= rowRect.left + zone && clientX <= rowRect.right - zone) {
          return { kind: 'into', folderId, el: row };
        }
      }

      for (let j = 0; j < rows.length; j += 1) {
        const rowRect = rows[j].getBoundingClientRect();
        if (clientY < rowRect.top + rowRect.height / 2) {
          return { kind: 'index', parentId, index: j, top: rowRect.top, menuEl: entry.el };
        }
      }

      const tail = rows.length ? rows[rows.length - 1].getBoundingClientRect() : rect;
      return { kind: 'index', parentId, index: rows.length, top: tail.bottom, menuEl: entry.el };
    }
    return null;
  }

  function updateDragVisuals() {
    drag.raf = 0;
    if (!drag.active || !drag.el || !state.bar) return;

    const ghost = ensureGhost();
    ghost.style.left = drag.lastX + 'px';
    ghost.style.top = drag.lastY + 'px';

    clearDropHighlights();
    hideIndicators();

    const barRect = state.bar.getBoundingClientRect();
    const overBar = drag.lastY >= barRect.top - sc(24) && drag.lastY <= barRect.bottom + sc(24);
    // 菜单优先：下拉菜单常常紧贴书签栏下沿，先判断指针是否落在菜单里，
    // 否则「拖进文件夹菜单」会被误判成「栏内排序」。
    const drop = computeMenuDrop(drag.lastX, drag.lastY) || (overBar ? computeBarDrop(drag.lastX) : null);
    drag.drop = drop || null;

    if (!drop) return;

    if (drop.kind === 'into') {
      if (drop.el && drop.el.dataset) drop.el.dataset.dropInto = 'true';
      return;
    }

    if (drop.menuEl) {
      const indicator = ensureMenuIndicator();
      const menuRect = drop.menuEl.getBoundingClientRect();
      indicator.hidden = false;
      indicator.style.left = Math.round(menuRect.left + sc(4)) + 'px';
      indicator.style.top = Math.round(drop.top - sc(1)) + 'px';
      indicator.style.width = Math.round(menuRect.width - sc(8)) + 'px';
      return;
    }

    const indicator = ensureBarIndicator();
    indicator.hidden = false;
    indicator.style.left = Math.round(drop.left) + 'px';
    indicator.style.top = Math.round(barRect.top + sc(2)) + 'px';
    indicator.style.height = Math.round(barRect.height - sc(4)) + 'px';

    // 拖到书签栏边缘时自动横向滚动
    const edge = sc(36);
    if (drag.lastX < barRect.left + edge) state.bar.scrollLeft -= 8;
    else if (drag.lastX > barRect.right - edge) state.bar.scrollLeft += 8;
  }

  function scheduleDragVisuals() {
    if (drag.raf) return;
    drag.raf = requestAnimationFrame(updateDragVisuals);
  }

  /**
   * @param {PointerEvent} event
   * @param {Element} el
   * @param {{id: string, title?: string, url?: string, children?: any[]}} node
   * @param {{parentId: string, fromMenu?: boolean}} meta
   */
  function startDrag(event, el, node, meta) {
    drag.active = true;
    drag.pointerId = event.pointerId;
    drag.el = el;
    drag.source = {
      id: node.id,
      node,
      parentId: meta.parentId,
      fromMenu: Boolean(meta.fromMenu)
    };
    drag.drop = null;
    drag.startX = event.clientX;
    drag.startY = event.clientY;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    drag.suppressClickUntil = Date.now() + 400;

    el.dataset.dragging = 'source';
    if (state.bar) state.bar.dataset.dragging = 'true';
    if (!meta.fromMenu) closeMenus();
    hideTooltip();

    try {
      el.setPointerCapture(event.pointerId);
    } catch {
      /* 个别环境不支持指针捕获，忽略 */
    }

    const ghost = ensureGhost();
    ghost.textContent = '';
    const rect = el.getBoundingClientRect();
    ghost.style.width = rect.width + 'px';
    ghost.style.height = rect.height + 'px';
    const clone = el.cloneNode(true);
    clone.dataset.dragging = 'ghost';
    clone.removeAttribute('id');
    clone.removeAttribute('href');
    ghost.appendChild(clone);
    ghost.style.left = event.clientX + 'px';
    ghost.style.top = event.clientY + 'px';

    scheduleDragVisuals();
  }

  function endDrag(commit) {
    if (!drag.active) return;
    const source = drag.source;
    const drop = drag.drop;
    const el = drag.el;

    drag.active = false;
    clearDragVisuals();
    drag.el = null;
    drag.source = null;
    drag.drop = null;
    drag.suppressClickUntil = Date.now() + 400;

    if (!commit || !source || !drop) return;

    let parentId;
    let index;

    if (drop.kind === 'into') {
      parentId = drop.folderId;
      index = childrenOf(parentId).length;
    } else {
      parentId = drop.parentId;
      index = drop.index;
      const siblings = childrenOf(parentId);
      const from = siblings.findIndex((node) => node.id === source.id);
      if (from >= 0) {
        // 移除自身后，右侧目标下标要减一
        if (from < index) index -= 1;
        if (index === from) return;
      }
    }

    if (isFolderNode(source.node) && containsNode(source.node, parentId)) {
      showErrorStrip('不能把文件夹拖进它自己或它的子文件夹里。', { autoHideMs: 4000 });
      return;
    }

    if (source.fromMenu) closeMenus();
    moveBookmark(source.id, parentId, index);
    if (el) el.dataset.pendingMove = 'true';
  }

  function moveBookmark(id, parentId, index) {
    sendCommand({ type: 'ibb:move-bookmark', id, parentId, index })
      .then((result) => {
        // 无论成败都重画，避免界面停留在拖动后的乐观状态
        if (!result.ok) {
          showErrorStrip('移动失败：' + (result.error || '未知错误'), {
            actionLabel: /刷新本页/.test(result.error || '') ? '刷新页面' : '',
            action: /刷新本页/.test(result.error || '') ? () => location.reload() : null,
            autoHideMs: /刷新本页/.test(result.error || '') ? 0 : 6000
          });
        }
        refresh(true).catch(() => {});
      })
      .catch(() => refresh(true).catch(() => {}));
  }

  /* ================================================================ */
  /* 书签编辑：重命名 / 删除                                           */
  /* ================================================================ */

  /**
   * 统一的请求封装：返回 { ok, error, node }。
   * @param {object} payload
   * @returns {Promise<{ok: boolean, error?: string, node?: any}>}
   */
  function sendCommandOnce(payload) {
    return new Promise((resolve) => {
      try {
        if (!extensionAlive()) {
          resolve({ ok: false, error: '扩展已重新加载，当前页面里还是旧脚本，请刷新本页后重试', stale: true });
          return;
        }
        // 超时兜底：正常情况下回调一定会来，但 service worker 被回收时
        // 回调可能永远不触发，那会让导入流程无限等待、进度条卡住。
        const timer = setTimeout(() => {
          resolve({ ok: false, error: '后台没有响应（可能已超时），请重试一次' });
        }, 20000);
        chrome.runtime.sendMessage(payload, (response) => {
          clearTimeout(timer);
          // 必须读取 lastError，否则 Chrome 会在控制台报
          // "Unchecked runtime.lastError"，而这里也拿不到真实原因。
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            const text = describeRuntimeError(lastError);
            resolve({ ok: false, error: text, stale: /刷新本页/.test(text) });
            return;
          }
          resolve(response || { ok: false, error: 'no-response' });
        });
      } catch (error) {
        resolve({ ok: false, error: String((error && error.message) || error) });
      }
    });
  }

  /**
   * 带一次重试的命令发送：service worker 被回收后首次唤醒常常没有响应，
   * 等一小会儿再发一次通常就成功了，避免把可恢复的抖动报成失败。
   */
  async function sendCommand(payload) {
    const first = await sendCommandOnce(payload);
    if (first.ok || first.stale) return first;
    const retriable = /no-response|后台没有响应/.test(first.error || '');
    if (!retriable) return first;
    await new Promise((resolve) => setTimeout(resolve, 220));
    const second = await sendCommandOnce(payload);
    if (second.ok) return second;
    // 两次都失败时保留更具体的那条错误
    return second.error && second.error !== 'no-response' ? second : first;
  }

  function closeContextMenu() {
    if (!state.contextMenu) return;
    state.contextMenu.remove();
    state.contextMenu = null;
  }

  function closeDialog() {
    if (!state.dialog) return;
    state.dialog.remove();
    state.dialog = null;
    // 让等待中的 openDialog 拿到「取消」，否则调用方会一直挂着
    if (typeof state.dialogResolve === 'function') {
      const done = state.dialogResolve;
      state.dialogResolve = null;
      done(null);
    }
  }

  function closeAllPopups() {
    closeContextMenu();
    closeDialog();
    closeMenus();
  }

  /**
   * 通用对话框：可带输入框，返回 Promise<输入值|null>。
   * @param {{title: string, desc?: string, value?: string, placeholder?: string,
   *          confirmText?: string, danger?: boolean, input?: boolean}} options
   * @returns {Promise<string|null>}
   */
  function openDialog(options) {
    closeContextMenu();
    closeMenus();
    closeDialog();

    const mask = document.createElement('div');
    mask.className = 'dialog-mask';
    const box = document.createElement('div');
    box.className = 'dialog';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');

    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = options.title;
    box.appendChild(title);

    if (options.desc) {
      const desc = document.createElement('div');
      desc.className = 'desc';
      desc.textContent = options.desc;
      box.appendChild(desc);
    }

    let input = null;
    if (options.input !== false) {
      input = document.createElement('input');
      input.type = 'text';
      input.value = options.value || '';
      input.placeholder = options.placeholder || '';
      box.appendChild(input);
    }

    const actions = document.createElement('div');
    actions.className = 'actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = '取消';
    // 可选的「第二个操作」按钮：三选一的场景（取消 / 追加 / 替换）用。
    // 它比确定按钮更危险，所以放左边、样式跟随 danger。
    let secondary = null;
    if (options.secondaryText) {
      secondary = document.createElement('button');
      secondary.type = 'button';
      secondary.className = options.secondaryDanger === false ? '' : 'danger';
      secondary.textContent = options.secondaryText;
    }
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = options.danger ? 'danger' : 'primary';
    confirm.textContent = options.confirmText || '确定';
    if (secondary) actions.append(cancel, secondary, confirm);
    else actions.append(cancel, confirm);
    box.appendChild(actions);
    mask.appendChild(box);
    state.layer.appendChild(mask);
    state.dialog = mask;

    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        mask.remove();
        if (state.dialog === mask) state.dialog = null;
        if (state.dialogResolve === done) state.dialogResolve = null;
        resolve(value);
      };
      state.dialogResolve = done;

      cancel.addEventListener('click', () => done(null));
      if (secondary) secondary.addEventListener('click', () => done(options.secondaryValue || 'secondary'));
      confirm.addEventListener('click', () => done(input ? input.value : 'ok'));
      mask.addEventListener('mousedown', (event) => {
        if (event.target === mask) done(null);
      });
      mask.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          done(null);
        } else if (event.key === 'Enter' && (!input || event.target === input)) {
          event.preventDefault();
          done(input ? input.value : 'ok');
        }
      });

      if (input) {
        input.focus({ preventScroll: true });
        input.select();
      } else {
        confirm.focus({ preventScroll: true });
      }
    });
  }

  /**
   * 重命名一个书签或文件夹。
   * @param {{id: string, title: string, url?: string}} node
   */
  async function renameNode(node) {
    const isFolder = typeof node.url !== 'string';
    const value = await openDialog({
      title: isFolder ? '重命名文件夹' : '重命名书签',
      desc: isFolder ? '文件夹名称（可用 emoji 当图标）' : node.url,
      value: node.title || '',
      placeholder: isFolder ? '文件夹名称' : '书签名称',
      confirmText: '保存'
    });
    if (value === null) return;
    const title = value.trim();
    if (!title) {
      showErrorStrip('名称不能为空。', { autoHideMs: 3000 });
      return;
    }
    if (title === (node.title || '')) return;
    const result = await sendCommand({ type: 'ibb:rename-bookmark', id: node.id, title });
    if (!result.ok) showCommandFailure('重命名失败', result);
    refresh(true).catch(() => {});
  }

  /**
   * 多字段表单对话框：返回 Promise<{字段名: 值}|null>。
   * @param {{title: string, desc?: string, fields: Array<{key: string, label: string,
   *          value?: string, placeholder?: string}>, confirmText?: string}} options
   * @returns {Promise<Record<string, string>|null>}
   */
  function openFormDialog(options) {
    closeContextMenu();
    closeMenus();
    closeDialog();

    const mask = document.createElement('div');
    mask.className = 'dialog-mask';
    const box = document.createElement('div');
    box.className = 'dialog';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');

    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = options.title;
    box.appendChild(title);

    if (options.desc) {
      const desc = document.createElement('div');
      desc.className = 'desc';
      desc.textContent = options.desc;
      box.appendChild(desc);
    }

    /** @type {HTMLInputElement[]} */
    const inputs = [];
    for (const field of options.fields) {
      const wrap = document.createElement('label');
      wrap.className = 'field';
      const caption = document.createElement('span');
      caption.textContent = field.label;
      const input = document.createElement('input');
      input.type = 'text';
      input.value = field.value || '';
      input.placeholder = field.placeholder || '';
      input.dataset.key = field.key;
      wrap.append(caption, input);
      box.appendChild(wrap);
      inputs.push(input);
    }

    const actions = document.createElement('div');
    actions.className = 'actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = '取消';
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = 'primary';
    confirm.textContent = options.confirmText || '保存';
    actions.append(cancel, confirm);
    box.appendChild(actions);
    mask.appendChild(box);
    state.layer.appendChild(mask);
    state.dialog = mask;

    return new Promise((resolve) => {
      let settled = false;
      const read = () => {
        /** @type {Record<string, string>} */
        const out = {};
        for (const input of inputs) out[input.dataset.key] = input.value;
        return out;
      };
      const done = (value) => {
        if (settled) return;
        settled = true;
        mask.remove();
        if (state.dialog === mask) state.dialog = null;
        if (state.dialogResolve === done) state.dialogResolve = null;
        resolve(value);
      };
      state.dialogResolve = done;

      cancel.addEventListener('click', () => done(null));
      confirm.addEventListener('click', () => done(read()));
      mask.addEventListener('mousedown', (event) => {
        if (event.target === mask) done(null);
      });
      mask.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          done(null);
        } else if (event.key === 'Enter' && inputs.includes(event.target)) {
          event.preventDefault();
          done(read());
        }
      });

      if (inputs[0]) {
        inputs[0].focus({ preventScroll: true });
        inputs[0].select();
      } else {
        confirm.focus({ preventScroll: true });
      }
    });
  }

  /**
   * 规范化用户输入的网址：缺协议时补 https://。
   * @param {string} raw
   * @returns {string|null} 合法则返回规范化后的网址，否则 null
   */
  function normalizeUrl(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    // 本地路径：file:///C:/... 或直接写 C:\...，统一成 file:// 形式
    if (/^file:\/\//i.test(text)) return text;
    if (/^[a-z]:[\\/]/i.test(text)) return 'file:///' + text.replace(/\\/g, '/');
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : 'https://' + text;
    try {
      const parsed = new URL(withScheme);
      if (!/^https?:$/.test(parsed.protocol)) return null;
      if (!parsed.hostname) return null;
      return parsed.href;
    } catch {
      return null;
    }
  }

  /**
   * 修改书签的名称和网址。
   * @param {{id: string, title: string, url: string}} node
   */
  async function editBookmark(node) {
    const values = await openFormDialog({
      title: '修改书签',
      desc: '名称留空则用网址代替；网址会自动补全 https://，本地路径填 file:///C:/… 或 C:\\…',
      fields: [
        { key: 'title', label: '名称', value: node.title || '', placeholder: '书签名称' },
        { key: 'url', label: '网址', value: node.url || '', placeholder: 'https://example.com' }
      ],
      confirmText: '保存'
    });
    if (!values) return;

    const nextUrl = normalizeUrl(values.url);
    if (!nextUrl) {
      showErrorStrip('网址格式不对，需要是 http/https 地址或本地路径。', { autoHideMs: 4000 });
      return;
    }
    const nextTitle = values.title.trim() || nextUrl;

    const titleChanged = nextTitle !== (node.title || '');
    const urlChanged = nextUrl !== (node.url || '');
    if (!titleChanged && !urlChanged) return;

    let result = { ok: true };
    if (titleChanged) {
      result = await sendCommand({ type: 'ibb:rename-bookmark', id: node.id, title: nextTitle });
      if (!result.ok) {
        showCommandFailure('保存名称失败', result);
        return;
      }
    }
    if (urlChanged) {
      result = await sendCommand({ type: 'ibb:update-url', id: node.id, url: nextUrl });
      if (!result.ok) {
        showCommandFailure('保存网址失败', result);
        return;
      }
    }
    refresh(true).catch(() => {});
  }

  /**
   * 删除一个书签（文件夹会连同内容一起删除）。
   * @param {{id: string, title: string, url?: string, children?: any[]}} node
   */
  async function removeNode(node) {
    const isFolder = typeof node.url !== 'string';
    const total = isFolder ? countBookmarks(node) : 0;
    const desc = isFolder
      ? '将删除文件夹「' + (node.title || '未命名') + '」及其中的 ' + total + ' 个书签，此操作无法撤销。'
      : '将删除书签「' + (node.title || node.url) + '」，此操作无法撤销。';
    const ok = await openDialog({
      title: isFolder ? '删除文件夹' : '删除书签',
      desc,
      input: false,
      confirmText: '删除',
      danger: true
    });
    if (ok === null) return;
    const result = await sendCommand({
      type: 'ibb:remove-bookmark',
      id: node.id,
      recursive: isFolder
    });
    if (!result.ok) showCommandFailure('删除失败', result);
    refresh(true).catch(() => {});
  }

  /**
   * 打开右键菜单。
   * @param {number} clientX
   * @param {number} clientY
   * @param {object} node 书签或文件夹节点
   * @param {{depth?: number, parentId?: string, index?: number}} meta
   */
  /**
   * 把节点转成可复制的纯数据快照。
   * 不带原始 id，粘贴时按新节点重建，所以复制文件夹到它自己的子目录里也不会成环。
   * @param {any} node
   * @returns {{title: string, url?: string, children?: any[]}}
   */
  function snapshotNode(node) {
    const snap = { title: node.title || '' };
    if (typeof node.url === 'string') {
      snap.url = node.url;
      return snap;
    }
    snap.children = (node.children || []).map(snapshotNode);
    return snap;
  }

  /** 剪贴板里那一项的可读描述，用于菜单文案。 */
  function clipboardLabel() {
    const snap = state.clipboard;
    if (!snap) return '';
    const name = snap.title || snap.url || '未命名';
    return snap.url ? '粘贴「' + name + '」' : '粘贴文件夹「' + name + '」';
  }

  /**
   * 粘贴到目标文件夹：书签落在最上面（index 0）。
   * @param {any} target 文件夹节点；书签栏空白处的粘贴传 null，落到书签栏根目录
   */
  async function pasteInto(target) {
    const snap = state.clipboard;
    if (!snap) return;
    const parentId = target ? target.id : barParentId();
    const result = await sendCommand({ type: 'ibb:paste-node', parentId, node: snap, index: 0 });
    if (!result.ok) {
      showCommandFailure('粘贴失败', result);
      return;
    }
    refresh(true).catch(() => {});
  }

  function openContextMenu(clientX, clientY, node, meta = {}) {
    closeContextMenu();
    hideTooltip();

    const isFolder = typeof node.url !== 'string';
    const menu = document.createElement('div');
    menu.className = 'ctx';
    menu.setAttribute('role', 'menu');

    const addRow = (label, icon, handler, extra = {}) => {
      const row = document.createElement('div');
      row.className = 'row' + (extra.danger ? ' danger' : '') + (extra.disabled ? ' disabled' : '');
      row.tabIndex = 0;
      row.setAttribute('role', 'menuitem');
      if (extra.disabled) row.setAttribute('aria-disabled', 'true');
      const ico = document.createElement('span');
      ico.className = 'ico';
      ico.textContent = icon;
      const text = document.createElement('span');
      text.className = 'name';
      text.textContent = label;
      row.append(ico, text);
      row.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (extra.disabled) return;
        closeContextMenu();
        handler();
      });
      row.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (extra.disabled) return;
          closeContextMenu();
          handler();
        }
      });
      menu.appendChild(row);
      return row;
    };

    if (!isFolder) {
      addRow('打开', '↗', () => {
        openBookmark(node);
      });
      addRow('在新标签页打开', '⧉', () => {
        // 本地路径不能 window.open（会被拦），统一走 openBookmark
        if (isLocalPath(node.url)) {
          openBookmark(node);
          return;
        }
        window.open(node.url, '_blank', 'noopener');
      });
    } else {
      addRow('展开文件夹', '▸', () => {
        const anchor = meta.anchor || state.bar;
        if (anchor) openMenu(anchor, node, meta.depth || 0);
      });
      addRow('添加当前标签页到此处', '➕', () => {
        addCurrentTabToFolder(node).catch(() => {});
      });
      addRow('打开文件夹内全部书签', '⧉', () => {
        openWholeFolder(node).catch(() => {});
      });
    }

    // 复制 / 粘贴：剪贴板为空时粘贴项置灰不可点
    addRow('复制', '⧉', () => {
      state.clipboard = snapshotNode(node);
    });
    if (isFolder) {
      addRow(clipboardLabel() || '粘贴', '📋', () => {
        pasteInto(node).catch(() => {});
      }, { disabled: !state.clipboard });
    } else {
      // 书签本身不能容纳子项，粘贴落到它所在的文件夹
      const parentNode = treeNodeById(meta.parentId);
      addRow(clipboardLabel() || '粘贴', '📋', () => {
        pasteInto(parentNode).catch(() => {});
      }, { disabled: !state.clipboard });
    }

    const sep = document.createElement('div');
    sep.className = 'sep';
    menu.appendChild(sep);

    if (isFolder) {
      addRow('重命名', '✎', () => {
        renameNode(node).catch(() => {});
      });
    } else {
      // 名称和网址放在同一个对话框里改，比分成两项更顺手
      addRow('修改书签', '✎', () => {
        editBookmark(node).catch(() => {});
      });
      // 成功图标永久保留，只在访问站点时后台复查有无变化；这里保留一个随时
      // 强制重抓的手动入口。
      addRow('刷新图标', '⟳', () => {
        if (isLocalPath(node.url)) return;
        refreshBookmarkIcon(node.url).catch(() => {});
      }, { disabled: isLocalPath(node.url) });
    }
    addRow('删除', '🗑', () => {
      removeNode(node).catch(() => {});
    }, { danger: true });

    state.layer.appendChild(menu);
    state.contextMenu = menu;

    const rect = menu.getBoundingClientRect();
    const edge = sc(6);
    let left = clientX;
    let top = clientY;
    if (left + rect.width > window.innerWidth - edge) left = Math.max(edge, window.innerWidth - rect.width - edge);
    if (top + rect.height > window.innerHeight - edge) top = Math.max(edge, window.innerHeight - rect.height - edge);
    menu.style.left = Math.max(edge, left) + 'px';
    menu.style.top = Math.max(edge, top) + 'px';

    const first = menu.querySelector('.row');
    if (first) first.focus({ preventScroll: true });
  }

  /**
   * 给条目绑定拖动排序（鼠标与触摸都支持）。
   * @param {Element} el
   * @param {{id: string}} node
   * @param {{parentId: string, fromMenu?: boolean}} meta
   */
  function bindDrag(el, node, meta) {
    el.dataset.ibbItem = 'true';
    el.dataset.ibbId = node.id;

    el.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.isPrimary === false) return;
      drag.press = { x: event.clientX, y: event.clientY, pointerId: event.pointerId, el };
      // 立刻捕获指针，保证快速拖动时 pointermove 不会丢
      try {
        el.setPointerCapture(event.pointerId);
      } catch {
        /* 忽略 */
      }
    });

    el.addEventListener('pointermove', (event) => {
      const press = drag.press;
      if (!press || press.el !== el) return;
      if (drag.active) {
        if (event.pointerId !== drag.pointerId) return;
        drag.lastX = event.clientX;
        drag.lastY = event.clientY;
        scheduleDragVisuals();
        return;
      }
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < sc(5)) return;
      startDrag(event, el, node, meta);
      drag.lastX = event.clientX;
      drag.lastY = event.clientY;
      scheduleDragVisuals();
    });

    const finish = (event, commit) => {
      if (drag.active && event.pointerId === drag.pointerId) {
        endDrag(commit);
        drag.press = null;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      drag.press = null;
    };

    el.addEventListener('pointerup', (event) => finish(event, true));
    el.addEventListener('pointercancel', (event) => finish(event, false));

    // 拖动刚结束时屏蔽误触点击
    el.addEventListener('click', (event) => {
      if (Date.now() < drag.suppressClickUntil) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, true);
  }

  /** 导出时把文本塞进 HTML 属性/内容里，必须转义这五个字符。 */
  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /**
   * 把书签树渲染成 Netscape Bookmark 格式。
   * 这是 Chrome「导出书签」用的同一种格式，导出的文件能直接再导回浏览器。
   * @param {any[]} nodes
   * @param {string} indent
   * @param {Map<string, string>} iconTable origin -> data URL，见 iconAttrFor
   * @returns {string}
   */
  function bookmarksToHtml(nodes, indent, iconTable) {
    let out = '';
    for (const node of nodes || []) {
      // ADD_DATE 是 Unix 秒。缺了它，导入后所有书签的「添加时间」都会
      // 变成导入那一刻，按时间排序的结果就全乱了。
      const dateAttr = typeof node.dateAdded === 'number'
        ? ' ADD_DATE="' + Math.floor(node.dateAdded / 1000) + '"'
        : '';
      if (typeof node.url === 'string') {
        const title = escapeHtml(node.title || node.url);
        // ICON 内嵌 base64 图标，导入后能立刻显示，不必重新抓取。
        // 只对已经缓存过的站点写，没缓存的留空（浏览器会自己补）。
        const icon = iconAttrFor(node.url, iconTable);
        out += indent + '<DT><A HREF="' + escapeHtml(node.url) + '"' + dateAttr + icon + '>' + title + '</A>\n';
      } else {
        const title = escapeHtml(node.title || '未命名文件夹');
        // 注意：PERSONAL_TOOLBAR_FOLDER 只加在最外层「书签栏」那一行，
        // 由 exportBookmarks 自己拼，不能在这里按层级判断 —— 这个函数
        // 递归处理的是「某一层的所有兄弟」，无法区分谁是书签栏本身。
        out += indent + '<DT><H3' + dateAttr + '>' + title + '</H3>\n';
        out += indent + '<DL><p>\n';
        out += bookmarksToHtml(node.children, indent + '    ', iconTable);
        out += indent + '</DL><p>\n';
      }
    }
    return out;
  }

  /**
   * 取某个站点的高清图标，转成 ICON 属性（没有就返回空串）。
   *
   * 图标表由调用方传入：导出时是「全量持久化缓存」（见 ibb:get-all-hd-icons），
   * 而不是 HD_READY —— 后者只有当前页面悬停过的那几十个站点，
   * 用它导出会导致文件夹里的书签几乎全都没有图标。
   * @param {string} url
   * @param {Map<string, string>} iconTable origin -> data URL
   * @returns {string}
   */
  function iconAttrFor(url, iconTable) {
    const origin = originOf(url);
    if (!origin || !iconTable) return '';
    const dataUrl = iconTable.get(origin);
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return '';
    return ' ICON="' + dataUrl.replace(/"/g, '&quot;') + '"';
  }

  /**
   * 向后台要全量持久化图标缓存（origin -> data URL）。
   * 只读 chrome.storage.local，不发网络请求。失败时返回空表，导出仍可继续。
   * @returns {Promise<Map<string, string>>}
   */
  function fetchAllHdIcons() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'ibb:get-all-hd-icons' }, (response) => {
          void chrome.runtime.lastError;
          const icons = response && response.ok && response.icons ? response.icons : null;
          resolve(new Map(icons ? Object.entries(icons) : []));
        });
      } catch {
        resolve(new Map());
      }
    });
  }

  /**
   * 导出文件名用的本地时间戳：YYYY-MM-DD_HH-MM-SS。
   */
  function exportTimestamp(date = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
      + '_' + pad(date.getHours()) + '-' + pad(date.getMinutes()) + '-' + pad(date.getSeconds());
  }

  /**
   * 导出书签栏为 HTML 文件并触发下载。
   * 用 Blob + <a download>，不需要 downloads 权限。
   */
  async function exportBookmarks() {
    // 重新拉一次树，保证导出的是当前真实数据（state.tree 可能是几分钟前的）
    const tree = await fetchTree().catch(() => null) || state.tree;
    if (!tree) {
      showErrorStrip('读取书签失败，请稍后重试。', { autoHideMs: 4000 });
      return;
    }
    // 取全量持久化缓存里的图标：HD_READY 只有当前页面悬停过的几十个站点，
    // 用它导出会让文件夹里的书签几乎全都没有图标（实测 620 个里只有 7 个）。
    // 这个请求只读本地存储、不发网络请求；失败也不影响导出，只是没有图标。
    const iconTable = await fetchAllHdIcons();
    const body = bookmarksToHtml(tree.children, '    ', iconTable);
    const html = [
      '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
      '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
      '<TITLE>Bookmarks</TITLE>',
      '<H1>Bookmarks</H1>',
      '<DL><p>',
      // 书签栏那一层打上 PERSONAL_TOOLBAR_FOLDER，导入时才会被认成书签栏
      '    <DT><H3' + (typeof tree.dateAdded === 'number'
        ? ' ADD_DATE="' + Math.floor(tree.dateAdded / 1000) + '"'
        : '') + ' PERSONAL_TOOLBAR_FOLDER="true">' + escapeHtml(tree.title || '书签栏') + '</H3>',
      '    <DL><p>',
      body,
      '    </DL><p>',
      '</DL><p>',
      ''
    ].join('\n');

    const stamp = exportTimestamp();
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = '书签栏_' + stamp + '.html';
    a.style.display = 'none';
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    // 立刻 revoke 会让部分浏览器拿不到内容，延迟释放
    setTimeout(() => URL.revokeObjectURL(url), 10000);

    showErrorStrip('已导出 ' + describeCounts(countTree(tree)), { autoHideMs: 3000, tone: 'success' });
  }

  /**
   * 解析 Netscape Bookmark 格式的 HTML（Chrome 导出的就是这种）。
   * 用 DOMParser 而不是正则：<DT> / <DL> 的嵌套在真实文件里很随意
   * （经常缺 </DT>），正则解析会错位，交给浏览器的 HTML 解析器最稳。
   * @param {string} text
   * @returns {any[]} 书签树
   */
  function parseBookmarksHtml(text) {
    const doc = new DOMParser().parseFromString(text, 'text/html');
    const rootDl = doc.querySelector('dl');
    if (!rootDl) return [];

    /**
     * 读一个 <DL> 的直接子项。
     * 结构是 <DL><DT><H3>夹名</H3><DL>…</DL> 或 <DT><A HREF>…</A>，
     * 所以只遍历直接子节点，遇到 H3 就继续读它紧跟的 DL。
     * @param {Element} dl
     * @returns {any[]}
     */
    function readDl(dl) {
      const out = [];
      for (const child of Array.from(dl.children)) {
        if (child.tagName !== 'DT') continue;
        const h3 = child.querySelector(':scope > H3');
        if (h3) {
          const node = { title: (h3.textContent || '').trim(), children: [] };
          // 文件夹的 DL 是 <DT> 的兄弟节点（Chrome 导出格式），也可能嵌在里面
          let sub = child.querySelector(':scope > DL');
          if (!sub) {
            let next = child.nextElementSibling;
            while (next && next.tagName !== 'DL' && next.tagName !== 'DT') next = next.nextElementSibling;
            if (next && next.tagName === 'DL') sub = next;
          }
          if (sub) node.children = readDl(sub);
          out.push(node);
          continue;
        }
        const a = child.querySelector(':scope > A');
        if (a) {
          const url = a.getAttribute('href') || '';
          if (!url) continue;
          out.push({ title: (a.textContent || '').trim() || url, url });
        }
      }
      return out;
    }

    const parsed = readDl(rootDl);
    // Chrome 导出的文件最外层固定是「书签栏 / Bookmarks Bar」这一层容器，
    // 那是浏览器的根节点，不是用户建的文件夹。直接展开它，否则导入后会
    // 多出一层同名文件夹，所有内容都缩进里面 —— 看起来就像「导入失败」。
    if (parsed.length === 1 && !parsed[0].url && Array.isArray(parsed[0].children)) {
      const rootTitle = parsed[0].title || '';
      if (/^(书签栏|bookmarks?\s*bar|bar)$/i.test(rootTitle.trim())) {
        return parsed[0].children;
      }
    }
    return parsed;
  }

  /** 统计一棵导入树里的书签与文件夹数量。 */
  function countImportTree(nodes) {
    let bookmarks = 0;
    let folders = 0;
    const walk = (list) => {
      for (const item of list || []) {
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
   * 导入书签：选文件 → 解析 → 预览确认 → 写入书签栏。
   */
  async function importBookmarks() {
    const file = await pickFile('.html,.htm,text/html');
    if (!file) return;

    let nodes;
    try {
      nodes = parseBookmarksHtml(await file.text());
    } catch (error) {
      showErrorStrip('解析失败：' + String((error && error.message) || error), { autoHideMs: 4000 });
      return;
    }
    if (!nodes.length) {
      showErrorStrip('这个文件里没找到书签，请确认是浏览器导出的 HTML。', { autoHideMs: 4500 });
      return;
    }

    const counts = countImportTree(nodes);
    const summary = '文件里有 ' + counts.bookmarks + ' 个书签、' + counts.folders + ' 个文件夹。';
    const choice = await openDialog({
      title: '导入书签',
      desc: summary + '\n\n追加：保留现有书签，把导入内容加到书签栏末尾。\n替换：先清空书签栏，再写入导入内容（无法撤销）。',
      input: false,
      confirmText: '追加',
      secondaryText: '替换',
      secondaryValue: 'replace'
    });
    if (choice === null) return;

    if (choice === 'replace') {
      // 替换是不可逆的，单独再确认一次
      const sure = await openDialog({
        title: '确认替换',
        desc: '将删除书签栏现有的全部 ' + describeCounts(countTree(state.tree)) + '，再写入导入内容。此操作无法撤销。',
        input: false,
        confirmText: '确认替换',
        danger: true
      });
      if (sure === null) return;
    }

    const total = counts.bookmarks + counts.folders;
    showErrorStrip('正在导入 0/' + total + '…', { autoHideMs: 0, tone: 'info' });

    // 关键：整棵树一次性塞进一条消息，在书签多时消息体过大、任务过久，
    // MV3 通道会先断开，前端只能看到「后台没有响应」。
    // 改成按批写入：每批 40 项，每批都是独立的短消息、短任务。
    const stats = await runImport(nodes, {
      replace: choice === 'replace',
      onProgress: (done, reportedTotal) => {
        const shown = reportedTotal > 0 ? reportedTotal : total;
        showErrorStrip('正在导入 ' + done + '/' + shown + '…', { autoHideMs: 0, tone: 'info' });
      }
    });

    refresh(true).catch(() => {});
    if (!stats.ok) {
      showCommandFailure('导入失败', stats);
      return;
    }
    const failed = stats.failed || 0;
    // 口径统一：一律「书签 N 个、文件夹 M 个」，不再混用「项」。
    // removed 是删除前的实际统计（书签+文件夹），created 同理。
    // 兜底：万一后台是老版本、没回分类字段，用总数近似，别显示成 0。
    const writtenCounts = (stats.createdBookmarks || stats.createdFolders)
      ? { bookmarks: stats.createdBookmarks || 0, folders: stats.createdFolders || 0 }
      : { bookmarks: stats.created || 0, folders: 0 };
    const written = describeCounts(writtenCounts);
    const removedText = stats.removed
      ? '删除 ' + describeCounts(
        (stats.removedBookmarks || stats.removedFolders)
          ? { bookmarks: stats.removedBookmarks || 0, folders: stats.removedFolders || 0 }
          : { bookmarks: stats.removed || 0, folders: 0 }
      ) + '，'
      : '';
    showErrorStrip(
      (choice === 'replace' ? '已替换：' + removedText + '写入 ' + written : '已导入 ' + written)
        + (failed ? '，' + failed + ' 项失败' : ''),
      { autoHideMs: 3500, tone: failed ? 'warn' : 'success' }
    );
  }

  /**
   * 把解析好的书签树写进书签栏。
   *
   * 走长连接端口（port），不走 sendMessage。
   *
   * 为什么必须这样：sendMessage 的回调通道只在「这一条消息处理完」之前
   * 有效。整棵树一次写要好几百次 await，中途通道一旦被判定空闲就永久关闭，
   * 回调再也不来，前端只能拿到 message port closed —— 也就是界面上那句
   * 「后台没有响应（service worker 可能刚被回收）」。分批发也没用：只要
   * 单批仍然要跑若干次 await，就有同样的窗口期。
   * 长连接端口由前端自己持有，只要不主动断开就一直有效，天然适合长任务。
   *
   * 另外后台在导入期间会静音书签变更广播：794 条书签就是 794 次
   * onCreated，每次广播又要给所有标签页发消息、内容脚本再回头拉整棵树，
   * 这种「自己吵自己」会把消息队列淹掉，正是通道被拖垮的帮凶。
   *
   * @param {any[]} nodes 解析好的树
   * @param {{replace?: boolean, onProgress?: (done: number, total: number) => void}} options
   * @returns {Promise<{ok: boolean, created?: number, failed?: number, removed?: number, error?: string}>}
   */
  function runImport(nodes, options = {}) {
    return new Promise((resolve) => {
      if (!extensionAlive()) {
        resolve({ ok: false, error: '扩展已重新加载，当前页面里还是旧脚本，请刷新本页后重试', stale: true });
        return;
      }

      let port;
      try {
        port = chrome.runtime.connect({ name: 'ibb-import' });
      } catch (error) {
        resolve({ ok: false, error: String((error && error.message) || error) });
        return;
      }

      let settled = false;
      // 兜底：正常情况下后台写完会回 ibb:import-done，
      // 但万一端口异常关闭而 onDisconnect 没带原因，别让界面永远转圈。
      const timer = setTimeout(() => {
        finish({ ok: false, error: '导入超时，请重试一次' });
      }, 120000);

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          port.disconnect();
        } catch {
          /* 已经断了 */
        }
        resolve(result);
      };

      port.onMessage.addListener((message) => {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'ibb:import-progress') {
          if (typeof options.onProgress === 'function') {
            options.onProgress(Number(message.done) || 0, Number(message.total) || 0);
          }
          return;
        }
        if (message.type === 'ibb:import-done') {
          finish({
            ok: message.ok === true,
            created: Number(message.created) || 0,
            createdBookmarks: Number(message.createdBookmarks) || 0,
            createdFolders: Number(message.createdFolders) || 0,
            failed: Number(message.failed) || 0,
            removed: Number(message.removed) || 0,
            removedBookmarks: Number(message.removedBookmarks) || 0,
            removedFolders: Number(message.removedFolders) || 0,
            error: message.error
          });
        }
      });

      port.onDisconnect.addListener(() => {
        // 后台回完 ibb:import-done 后端口可能先断，此时已经 settled，不影响结果
        const lastError = chrome.runtime.lastError;
        if (settled) return;
        finish({
          ok: false,
          error: lastError && lastError.message
            ? describeRuntimeError(lastError)
            : '与后台的连接中断了，请重试一次'
        });
      });

      try {
        port.postMessage({
          type: 'ibb:run-import',
          parentId: barParentId(),
          nodes,
          replace: options.replace === true
        });
      } catch (error) {
        finish({ ok: false, error: String((error && error.message) || error) });
      }
    });
  }

  /**
   * 选一个本地文件，返回 File 或 null。
   * @param {string} accept
   * @returns {Promise<File|null>}
   */
  function pickFile(accept) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = accept;
      input.style.display = 'none';
      document.documentElement.appendChild(input);
      let settled = false;
      let focusTimer = 0;
      const done = (file) => {
        if (settled) return;
        settled = true;
        clearTimeout(focusTimer);
        input.remove();
        resolve(file);
      };
      // change 是权威信号：选完文件一定会触发，此时必须优先采纳。
      input.addEventListener('change', () => done(input.files && input.files[0] ? input.files[0] : null));
      // 用户点「取消」时不会触发 change，只能靠窗口重新获得焦点兜底。
      // 关键：这个兜底必须等得足够久，并且一旦 change 先到就作废 ——
      // 之前固定 500ms，文件稍大一点（解析前读取要时间）就会被兜底抢先
      // 判成「没选文件」，表现为「导入失败」。
      window.addEventListener('focus', () => {
        clearTimeout(focusTimer);
        focusTimer = setTimeout(() => done(null), 1500);
      }, { once: true });
      input.click();
    });
  }

  /**
   * 在书签栏空白处右键：添加当前标签页 / 新建书签 / 新建文件夹。
   * @param {number} clientX
   * @param {number} clientY
   */
  function openBlankContextMenu(clientX, clientY) {
    closeContextMenu();
    hideTooltip();

    const menu = document.createElement('div');
    menu.className = 'ctx';
    menu.setAttribute('role', 'menu');

    const addRow = (label, icon, handler, extra = {}) => {
      const row = document.createElement('div');
      row.className = 'row' + (extra.disabled ? ' disabled' : '');
      row.tabIndex = 0;
      row.setAttribute('role', 'menuitem');
      if (extra.disabled) row.setAttribute('aria-disabled', 'true');
      const ico = document.createElement('span');
      ico.className = 'ico';
      ico.textContent = icon;
      const text = document.createElement('span');
      text.className = 'name';
      text.textContent = label;
      row.append(ico, text);
      row.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (extra.disabled) return;
        closeContextMenu();
        handler();
      });
      row.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (extra.disabled) return;
          closeContextMenu();
          handler();
        }
      });
      menu.appendChild(row);
      return row;
    };

    addRow(clipboardLabel() || '粘贴到书签栏', '📋', () => {
      pasteInto(null).catch(() => {});
    }, { disabled: !state.clipboard });
    addRow('添加当前标签页', '➕', () => {
      addCurrentTab().catch(() => {});
    });
    addRow('新建书签', '🔖', () => {
      createBookmarkDialog().catch(() => {});
    });
    addRow('新建文件夹', '📁', () => {
      createFolderDialog().catch(() => {});
    });

    const sep = document.createElement('div');
    sep.className = 'sep';
    menu.appendChild(sep);

    addRow('导出书签…', '⤓', () => {
      exportBookmarks().catch((error) => {
        showErrorStrip('导出失败：' + String((error && error.message) || error), { autoHideMs: 4000 });
      });
    });
    addRow('导入书签…', '⤒', () => {
      importBookmarks().catch((error) => {
        showErrorStrip('导入失败：' + String((error && error.message) || error), { autoHideMs: 4000 });
      });
    });

    state.layer.appendChild(menu);
    state.contextMenu = menu;

    const rect = menu.getBoundingClientRect();
    const edge = sc(6);
    let left = clientX;
    let top = clientY;
    if (left + rect.width > window.innerWidth - edge) left = Math.max(edge, window.innerWidth - rect.width - edge);
    if (top + rect.height > window.innerHeight - edge) top = Math.max(edge, window.innerHeight - rect.height - edge);
    menu.style.left = Math.max(edge, left) + 'px';
    menu.style.top = Math.max(edge, top) + 'px';

    const first = menu.querySelector('.row');
    if (first) first.focus({ preventScroll: true });
  }

  /**
   * 把当前标签页加进书签栏。
   */
  async function addCurrentTab() {
    const url = location.href;
    if (!/^https?:/i.test(url)) {
      showErrorStrip('这个页面不能加书签（只支持 http/https 页面）。', { autoHideMs: 4000 });
      return;
    }
    const title = document.title || url;
    const result = await sendCommand({
      type: 'ibb:create-bookmark',
      parentId: barParentId(),
      url,
      title
    });
    if (!result.ok) {
      showCommandFailure('添加书签失败', result);
      return;
    }
    refresh(true).catch(() => {});
  }

  /**
   * 把当前标签页加到指定文件夹，并放在最上面。
   * @param {{id: string, title: string}} folder
   */
  async function addCurrentTabToFolder(folder) {
    const url = location.href;
    if (!/^https?:/i.test(url)) {
      showErrorStrip('这个页面不能加书签（只支持 http/https 页面）。', { autoHideMs: 4000 });
      return;
    }
    const result = await sendCommand({
      type: 'ibb:create-bookmark',
      parentId: folder.id,
      url,
      title: document.title || url,
      index: 0
    });
    if (!result.ok) {
      showCommandFailure('添加到文件夹失败', result);
      return;
    }
    refresh(true).catch(() => {});
    showErrorStrip('已添加到「' + (folder.title || '文件夹') + '」顶部', {
      autoHideMs: 2500,
      tone: 'success'
    });
  }

  /**
   * 在新标签页打开文件夹里的全部书签。
   * @param {{id: string, title: string, children?: any[]}} folder
   */
  async function openWholeFolder(folder) {
    const total = countBookmarks(folder);
    if (!total) {
      showErrorStrip('「' + (folder.title || '文件夹') + '」里没有书签。', { autoHideMs: 3000 });
      return;
    }
    const result = await sendCommand({ type: 'ibb:open-folder', id: folder.id });
    if (!result.ok) {
      showCommandFailure('打开文件夹失败', result);
      return;
    }
    const count = Number(result.count) || 0;
    if (!count) {
      showErrorStrip('「' + (folder.title || '文件夹') + '」里没有可打开的网址。', { autoHideMs: 3000 });
      return;
    }
    showErrorStrip('已打开 ' + count + ' 个标签页' + (total > count ? '（上限 30 个）' : ''), {
      autoHideMs: 2500,
      tone: 'success'
    });
  }

  /**
   * 新建书签：让用户填名称和网址。
   */
  async function createBookmarkDialog() {
    const values = await openFormDialog({
      title: '新建书签',
      desc: '网址会自动补全 https://；本地路径填 file:///C:/… 或 C:\\…',
      fields: [
        { key: 'title', label: '名称', value: '', placeholder: '书签名称（留空用网址）' },
        { key: 'url', label: '网址', value: '', placeholder: 'https://example.com' }
      ],
      confirmText: '创建'
    });
    if (!values) return;

    const url = normalizeUrl(values.url);
    if (!url) {
      showErrorStrip('网址格式不对，需要是 http/https 地址或本地路径。', { autoHideMs: 4000 });
      return;
    }
    const result = await sendCommand({
      type: 'ibb:create-bookmark',
      parentId: barParentId(),
      url,
      title: values.title.trim() || url
    });
    if (!result.ok) {
      showCommandFailure('创建书签失败', result);
      return;
    }
    refresh(true).catch(() => {});
  }

  /**
   * 新建文件夹。
   */
  async function createFolderDialog() {
    const name = await openDialog({
      title: '新建文件夹',
      desc: '文件夹名称（可用 emoji 当图标）',
      value: '',
      placeholder: '文件夹名称',
      confirmText: '创建'
    });
    if (name === null) return;
    const result = await sendCommand({
      type: 'ibb:create-folder',
      parentId: barParentId(),
      title: name.trim() || '新建文件夹'
    });
    if (!result.ok) {
      showCommandFailure('创建文件夹失败', result);
      return;
    }
    refresh(true).catch(() => {});
  }

  /**
   * 右键菜单：重命名 / 删除。
   * @param {Element} el
   * @param {any} node
   * @param {{parentId: string}} meta
   */
  function bindContextMenu(el, node, meta) {
    el.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      // 右键不是「悬停」：鼠标此刻仍停在文件夹上，mouseleave 不会触发，
      // 不主动取消的话悬停定时器到点会把下拉菜单弹出来，把右键菜单顶掉。
      cancelHoverOpen();
      cancelHoverClose();
      // 只有右键「书签栏上的文件夹」时才收起下拉菜单（否则它会盖住右键菜单）。
      // 右键菜单「里面」的条目时必须保持展开 —— 收起菜单等于把用户正在操作
      // 的容器抽走，右键菜单会浮在空处。
      if (!el.closest('.menu')) closeMenus();
      hideTooltip();
      openContextMenu(event.clientX, event.clientY, node, { parentId: meta.parentId, anchor: el });
    });
  }

  /* ================================================================ */
  /* 高度与页面挤压                                                    */
  /* ================================================================ */

  function measureHeight() {
    if (!state.bar) return 0;
    // 不能 Math.ceil：书签栏高度已按 1/zoom 缩放，取整会让 150% 下多出 1 个物理像素。
    // 保留两位小数，页面 margin-top / 顶栏下移才能在不同缩放倍率下视觉一致。
    const raw = state.bar.getBoundingClientRect().height;
    state.height = Math.round(raw * 100) / 100;
    return state.height;
  }

  function applyPageOffset() {
    const html = document.documentElement;
    if (!html) return;

    if (state.settings.mode !== 'push' || !state.settings.enabled) {
      restorePageOffset();
      return;
    }

    if (state.originalMarginTop === null) {
      state.originalMarginTop = html.style.getPropertyValue('margin-top') || '';
    }
    const height = measureHeight();
    html.style.setProperty('margin-top', height + 'px', 'important');
    // 暴露给页面自己用：扩展内置的新标签页靠它算可用高度，
    // 否则 body 的 100vh 会多出书签栏那一段，凭空多一条滚动条。
    html.style.setProperty('--ibb-bar-height', height + 'px');

    // margin-top 只能推开「文档流」里的内容。很多站点的
    // 顶栏是 position: fixed（相对视口定位），margin 对它完全无效，会被书签栏
    // 直接盖住。这里额外把贴顶的 fixed / sticky 元素整体下移，补上这段高度。
    // 先清掉上一轮的下移，避免 height 变化时叠加位移。
    clearShifted();
    applyFixedOffset(height);
    applyAppShellOffset(height);
  }

  /** 清掉所有下移痕迹（不动 fixedWatch，滚动同步还要用它）。 */
  function clearShifted() {
    if (!document.body) return;
    for (const el of document.body.querySelectorAll('[data-ibb-shifted]')) {
      unshiftElement(el);
    }
  }

  /**
   * computed transform 是否等价于「没有变换」。
   *
   * translateZ(0)、translate3d(0,0,0) 这类 GPU 提升写法很常见，
   * computed 值是恒等矩阵而不是 'none'，不能当成「有真实变换」。
   * @param {string} value
   */
  function isIdentityTransform(value) {
    if (!value || value === 'none') return true;
    return (
      value === 'matrix(1, 0, 0, 1, 0, 0)' ||
      value === 'matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)'
    );
  }

  /**
   * 把元素下移 height 像素，并记住原始 transform 以便还原。
   *
   * 页面自己的 transform 不能丢（可能是动画或定位的一部分），所以：
   * - 恒等矩阵：直接覆盖成 translateY，视觉上没有任何损失；
   * - 真实变换：把 translateY 串到最前面，CSS 里最左侧的变换最后生效，
   *   位移就发生在最终坐标系中，正好是 height 像素。
   *
   * @param {HTMLElement} el
   * @param {number} height
   * @param {CSSStyleDeclaration} cs
   */
  function shiftElement(el, height, cs) {
    const shift = 'translateY(' + height + 'px)';
    const own = el.style.transform || '';
    const computed = cs && cs.transform ? cs.transform : 'none';

    // 第一次处理时记下内联原值，还原时照它恢复
    if (el.dataset.ibbShiftedOriginal === undefined) {
      el.dataset.ibbShiftedOriginal = own;
    }

    // 恒等矩阵直接覆盖；真实变换串在最前面，位移发生在最终坐标系中
    const next = isIdentityTransform(computed) ? shift : shift + ' ' + own;
    el.style.setProperty('transform', next, 'important');
    el.dataset.ibbShifted = String(height);
  }

  /**
   * 还原 shiftElement 的改动。
   * @param {HTMLElement} el
   */
  function unshiftElement(el) {
    const original = el.dataset.ibbShiftedOriginal;
    if (original) el.style.setProperty('transform', original, 'important');
    else el.style.removeProperty('transform');
    delete el.dataset.ibbShifted;
    delete el.dataset.ibbShiftedOriginal;
  }

  /**
   * 容器里是否有「贴着顶部、横向够宽」的定位子元素（顶栏的典型特征）。
   * 用于确认一个绝对定位容器确实是应用外壳，而不是普通的满宽遮罩层。
   * @param {Element} container
   */
  function hasTopAnchoredChild(container) {
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
    const nodes = container.querySelectorAll('*');
    let checked = 0;
    for (const child of nodes) {
      if (checked >= 400) break;   // 大页面别遍历太久
      checked += 1;
      if (child.hasAttribute('data-ibb')) continue;
      let cs;
      try {
        cs = getComputedStyle(child);
      } catch {
        continue;
      }
      if (cs.position !== 'absolute' && cs.position !== 'fixed' && cs.position !== 'sticky') continue;
      const rect = child.getBoundingClientRect();
      if (rect.top > 2 || rect.bottom <= 0) continue;
      if (rect.height < 16) continue;
      if (rect.width < Math.min(240, viewportWidth * 0.35)) continue;
      return true;
    }
    return false;
  }

  /**
   * 处理「应用型整页布局」：绝对定位铺满视口的容器。
   *
   * 应用型整页布局的站点用 #layoutApp{position:absolute;inset:0} 撑满视口，
   * 内部顶栏是 absolute 而不是 fixed。绝对定位相对初始包含块计算，
   * 不受 html 的 margin-top 影响 —— 实测 margin 加上了，容器仍在 top:0，
   * 顶栏照旧被书签栏盖住。
   *
   * 这里改成给容器设 top，而不是 translateY：
   * 容器同时有 bottom:0，改 top 会让高度自动收缩，内容重新排布，
   * 底部不会被挤出视口（网盘左下角还有容量条）。
   *
   * @param {number} height
   */
  function applyAppShellOffset(height) {
    if (!height || !document.body) return;

    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
    if (!viewportWidth || !viewportHeight) return;

    // 先还原上一轮，避免书签栏高度变化时叠加
    for (const el of document.body.querySelectorAll('[data-ibb-shell]')) {
      const original = el.dataset.ibbShellOriginal;
      if (original) el.style.setProperty('top', original, 'important');
      else el.style.removeProperty('top');
      delete el.dataset.ibbShell;
      delete el.dataset.ibbShellOriginal;
    }

    let best = null;
    let bestArea = 0;

    for (const el of document.body.querySelectorAll('*')) {
      if (el === state.host || el.id === 'icon-bookmark-bar-host') continue;
      if (el.hasAttribute('data-ibb')) continue;

      let cs;
      try {
        cs = getComputedStyle(el);
      } catch {
        continue;
      }
      if (cs.position !== 'absolute') continue;
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;

      const rect = el.getBoundingClientRect();
      if (rect.top > 2) continue;                                  // 必须贴顶
      if (rect.width < viewportWidth * 0.9) continue;              // 铺满宽度
      // 高度不再要求「铺满视口」。这类站点的外壳只设了 top/left/right
      // 和 height，没有 bottom，实测高度远小于视口，旧条件（>= 视口 80%）
      // 直接把它排除，内部 absolute 顶栏就被书签栏压住了。
      // 改为「够高 + 里面确实有贴顶内容」即可。
      if (rect.height < Math.min(120, viewportHeight * 0.2)) continue;
      if (parseFloat(cs.top) >= height) continue;                  // 已让开
      // 防误伤：只有「里面确实装着贴顶的定位元素」才当成应用外壳。
      // 放宽高度条件后，若不加这道校验，任何贴顶的满宽绝对定位容器
      // （比如某些站点的整页遮罩层）都会被平白下移一段。
      if (!hasTopAnchoredChild(el)) continue;

      const area = rect.width * rect.height;
      if (area > bestArea) {
        bestArea = area;
        best = { el, cs };
      }
    }

    if (!best) return;

    best.el.dataset.ibbShellOriginal = best.el.style.top || '';
    best.el.dataset.ibbShell = String(height);
    best.el.style.setProperty('top', height + 'px', 'important');
  }

  /**
   * 把贴顶的 fixed / sticky 元素下移，避免被书签栏遮挡。
   * 用 translateY 而不是改 top：不破坏页面自己的定位逻辑，还原时零残留。
   * @param {number} height
   */
  function applyFixedOffset(height) {
    if (!height) return;

    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
    const candidates = document.body ? document.body.querySelectorAll('*') : [];
    let count = 0;

    for (const el of candidates) {
      // 书签栏自己和它的宿主不算
      if (el === state.host || el.id === 'icon-bookmark-bar-host') continue;
      if (el.hasAttribute('data-ibb')) continue;

      let cs;
      try {
        cs = getComputedStyle(el);
      } catch {
        continue;
      }
      if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;

      const rect = el.getBoundingClientRect();
      // 只处理「贴在视口顶部、横向铺得开」的条状元素（顶栏、工具条）
      if (rect.height < 16 || rect.height > window.innerHeight * 0.5) continue;
      if (rect.width < Math.min(240, viewportWidth * 0.35)) continue;
      if (rect.top > 2) continue;              // 必须紧贴顶部
      if (rect.bottom <= 0) continue;          // 已经完全滚出

      // 页面自己已经留出安全区的不重复推
      if (cs.top && parseFloat(cs.top) >= height) continue;
      // 已经位移过的跳过，避免重复叠加
      if (el.dataset.ibbShifted) continue;

      shiftElement(el, height, cs);
      fixedWatch.add(el);
      count += 1;
      if (count >= 8) break;                   // 兜底上限，别把整页元素都改一遍
    }
  }

  /**
   * 滚动时重新判定：顶栏可能刚切成 fixed（或刚从 fixed 切回文档流）。
   * 只检查已记录的元素 + 新发现的贴顶元素，开销很小。
   * @param {number} height
   */
  function syncFixedOffset(height) {
    if (!height || !document.body) return;

    // 已跟踪的元素：不再贴顶了就还原，仍贴顶就保持位移
    for (const el of Array.from(fixedWatch)) {
      if (!el.isConnected) {
        fixedWatch.delete(el);
        continue;
      }
      let cs;
      try {
        cs = getComputedStyle(el);
      } catch {
        fixedWatch.delete(el);
        continue;
      }
      const rect = el.getBoundingClientRect();
      const stillFixed = (cs.position === 'fixed' || cs.position === 'sticky');
      const stillTop = rect.top <= 2 && rect.bottom > 0;
      if (stillFixed && stillTop) {
        if (el.dataset.ibbShifted !== String(height)) {
          unshiftElement(el);
          shiftElement(el, height, cs);
        }
        continue;
      }
      // 不再需要位移
      unshiftElement(el);
      fixedWatch.delete(el);
    }

    // 新出现的贴顶元素（顶栏刚切成 fixed 就是这种情况）
    if (fixedWatch.size < 8) applyFixedOffset(height);
  }

  /** 还原 applyFixedOffset 改过的元素。 */
  function restoreFixedOffset() {
    if (!document.body) return;
    for (const el of document.body.querySelectorAll('[data-ibb-shifted]')) {
      unshiftElement(el);
    }
    fixedWatch.clear();
  }

  /** 完全还原页面偏移（关闭扩展、切到其他模式时调用）。 */
  function restorePageOffset() {
    restoreFixedOffset();
    if (document.body) {
      for (const el of document.body.querySelectorAll('[data-ibb-shell]')) {
        const original = el.dataset.ibbShellOriginal;
        if (original) el.style.setProperty('top', original, 'important');
        else el.style.removeProperty('top');
        delete el.dataset.ibbShell;
        delete el.dataset.ibbShellOriginal;
      }
    }
    const html = document.documentElement;
    if (!html) return;
    if (state.originalMarginTop !== null) {
      html.style.removeProperty('margin-top');
      if (state.originalMarginTop) html.style.setProperty('margin-top', state.originalMarginTop);
      state.originalMarginTop = null;
    }
    html.style.removeProperty('--ibb-bar-height');
  }

  function applyAutohide() {
    if (!state.host) return;
    if (state.settings.mode !== 'autohide' || !state.settings.enabled) {
      state.host.style.transform = '';
      state.host.dataset.autohide = 'false';
      return;
    }
    state.host.dataset.autohide = 'true';
    state.host.style.transform = 'translateY(-100%)';
  }

  /* ================================================================ */
  /* 全屏时隐藏                                                        */
  /* ================================================================ */

  function syncFullscreen() {
    if (!state.host) return;
    const fullscreen = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    state.host.dataset.hidden = fullscreen ? 'true' : 'false';
    if (fullscreen) {
      closeMenus();
      if (state.settings.mode === 'push' && state.originalMarginTop !== null) {
        document.documentElement.style.removeProperty('margin-top');
        state.originalMarginTop = null;
      }
    } else {
      applyPageOffset();
    }
  }

  /* ================================================================ */
  /* 数据加载与整体刷新                                                */
  /* ================================================================ */

  /**
   * 直接读 storage.local 里的书签树缓存（不经过 Service Worker）。
   * @returns {Promise<any|null>}
   */
  async function readCachedTree() {
    if (!chrome.storage || !chrome.storage.local) return null;
    try {
      const data = await chrome.storage.local.get(TREE_STORE_KEY);
      const entry = data && data[TREE_STORE_KEY];
      if (!entry || entry.ver !== TREE_STORE_VER || !entry.tree) return null;
      // 缓存只用于首帧占位，超过一天就当作过期，等后台给新的
      if (typeof entry.time !== 'number' || Date.now() - entry.time > 24 * 60 * 60 * 1000) return null;
      return entry.tree;
    } catch {
      return null;
    }
  }

  function fetchTree() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'ibb:get-tree' }, (response) => {
          void chrome.runtime.lastError;
          if (response && response.ok) resolve(response.tree);
          else resolve(null);
        });
      } catch {
        resolve(null);
      }
    });
  }

  async function loadSettings() {
    try {
      const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
      state.settings = { ...DEFAULT_SETTINGS, ...stored };
    } catch {
      state.settings = { ...DEFAULT_SETTINGS };
    }
    // 「覆盖页面」已下线：老用户 sync 里可能还留着 mode: 'overlay'，
    // 直接当成「总是显示」处理，否则会既不下移页面也不自动隐藏。
    if (state.settings.mode !== 'push' && state.settings.mode !== 'autohide') {
      state.settings.mode = 'push';
    }
  }

  async function refresh(rebuildTree = false) {
    if (!document.documentElement) return;

    if (!state.settings.enabled) {
      destroy();
      return;
    }

    noteStage('ensure-host');
    ensureHost();
    // 每次刷新都重挂样式：缩放可能在宿主重建期间变化，缓存的样式表会落后一档
    applyStyles();
    applyIconSize();
    applyMenuIconSize();
    applyMenuMetrics();
    applyTipFontSize();
    applyDialogFontSize();
    applyItemGap();
    // 兜底：万一后面某步抛错，1.5s 后也要让书签栏显示出来，
    // 不能因为首帧门控把整条栏永久藏起来。
    clearTimeout(state.readyTimer);
    state.readyTimer = setTimeout(() => {
      if (state.host && state.host.dataset.ready !== 'true') state.host.dataset.ready = 'true';
    }, 600);

    if (rebuildTree || !state.tree) {
      noteStage('fetch-tree');
      // 首帧优先用本地缓存的书签树：不必等 Service Worker 冷启动，
      // 浏览器刚重启时书签栏能立刻出现，随后再被后台的真值覆盖。
      if (!state.tree) {
        const cached = await readCachedTree();
        if (cached && !state.tree) {
          diag.treeSource = 'cache';
          state.tree = cached;
          // 首帧前先直读本地图标缓存：命中就首帧直接出站点图标，不再先画首字母
          // 占位、等后台返回书签树重绘后才换图。正常情况下只读 storage.local，
          // 不唤醒后台、不发网络请求；未缓存的仍走原来的占位与补抓路径。
          await warmHdIcons(cached.children);
          renderBar();
          if (state.bar) paintMissingIcons(state.bar);
          // 已知商店书签若在文件夹里且还没缓存，页面一显示就定向补抓，不等用户展开。
          warmMissingIcons(collectBuiltinIconUrls(cached.children), state.bar);
          measureHeight();
          applyPageOffset();
          applyAutohide();
          syncFullscreen();
          if (state.host) state.host.dataset.ready = 'true';
          noteStage('cached-tree');
        }
      }
      const tree = await fetchTree();
      if (tree) {
        state.tree = tree;
        if (!diag.treeSource) diag.treeSource = 'runtime';
      } else if (!state.tree) {
        // 拿不到书签树：这是「不显示」最常见的原因之一，明确报出来
        reportFatal('fetch-tree', new Error('后台没有返回书签树（service worker 可能未启动）'));
      }
    }

    // 渲染前先把「已经缓存好」的高清图标拿到手，让首帧就是高清图。
    // 只读缓存不发请求；后台冷启动慢时最多等 900ms 就放行。
    noteStage('warm-icons');
    const barNodes = state.tree ? state.tree.children : [];
    await warmHdIcons(barNodes);

    noteStage('render');
    renderBar();
    if (state.bar) paintMissingIcons(state.bar);
    // 书签栏里还没抓过的站点：后台排队补抓一次，抓到后贴上去并落盘。
    // 只补第一层（首屏可见的那些），文件夹内的交给菜单打开时补。
    // 这样重启后书签栏首帧就是高清，不会再从占位块开始。
    const visibleUrls = [];
    for (const node of barNodes) {
      if (typeof node.url === 'string' && /^https?:/i.test(node.url)) visibleUrls.push(node.url);
    }
    for (const url of collectBuiltinIconUrls(barNodes)) {
      if (!visibleUrls.includes(url)) visibleUrls.push(url);
    }
    warmMissingIcons(visibleUrls, state.bar);
    noteStage('layout');
    measureHeight();
    applyPageOffset();
    applyAutohide();
    syncFullscreen();
    // 图标都已就位，可以显示书签栏了
    if (state.host) state.host.dataset.ready = 'true';
    noteStage(diag.errors.length ? 'degraded' : 'ready');
  }

  /**
   * 向后台询问当前标签页的页面缩放倍率。
   * tabs.getZoom 不需要额外权限。
   *
   * 问不到时返回 0（未知），**不能返回 1**：调用方会拿返回值去 applyZoom()，
   * 而 1 表示「确认是 100% 缩放」，会把已有的 1/zoom 补偿清掉。
   * 典型触发场景：重新加载扩展后，旧内容脚本的 chrome.runtime.id 失效，
   * 此时切回标签页会走到这里 —— 若返回 1，125% 缩放下书签栏会突然放大 1.25 倍，
   * 直到刷新页面重新注入脚本才恢复。返回 0 则保留 DPR 推算出的正确倍率。
   * @returns {Promise<number>} 缩放倍率；0 表示未知
   */
  function fetchZoom() {
    return new Promise((resolve) => {
      try {
        if (!extensionAlive()) { resolve(0); return; }
        chrome.runtime.sendMessage({ type: 'ibb:get-zoom' }, (response) => {
          void chrome.runtime.lastError;
          const z = response && response.ok ? Number(response.zoom) : 0;
          resolve(Number.isFinite(z) && z > 0 ? z : 0);
        });
      } catch {
        resolve(0);
      }
    });
  }

  /**
   * 带超时的 fetchZoom：Service Worker 冷启动时后台可能几百毫秒到几秒才应答，
   * 首帧不能一直等它。超时先用 DPR 推算的倍率顶上，拿到后再精确校正。
   * @param {number} ms
   */
  function fetchZoomWithTimeout(ms) {
    return Promise.race([
      fetchZoom(),
      new Promise((resolve) => setTimeout(() => resolve(0), ms))
    ]);
  }

  /**
   * 用 devicePixelRatio 直接算出当前缩放倍率。
   *
   * 浏览器缩放会等比放大 DPR（实测 100%→1.1 时 DPR 2→2.2），所以
   * zoom = 当前 DPR / 「缩放 100% 时的 DPR」。这里用绝对值而不是增量比例，
   * 消息早晚到都不会累乘出错。
   * @returns {number} 算不出来时返回 0
   */
  function zoomFromDpr() {
    const dpr = window.devicePixelRatio;
    const base = state.baseDpr;
    if (!Number.isFinite(dpr) || dpr <= 0 || !Number.isFinite(base) || base <= 0) return 0;
    return dpr / base;
  }

  /** 缩放变化后本地即时补偿（不等后台消息），随后仍会向后台核对准确值。 */
  function syncZoomFromDpr() {
    const next = zoomFromDpr();
    if (!next) return;
    if (Math.abs(next - state.zoom) > 0.001) applyZoom(next);
  }

  /**
   * 应用新的页面缩放倍率：重建样式表并重算所有随缩放变化的固定像素。
   * 位置、鼠标坐标、视口尺寸仍用页面 CSS 坐标，所以只有尺寸需要补偿。
   * @param {number} value
   */
  function applyZoom(value) {
    const raw = Number(value);
    if (!Number.isFinite(raw) || raw <= 0) return;
    const next = Math.min(5, Math.max(0.25, raw));
    const dpr = window.devicePixelRatio;
    if (Number.isFinite(dpr) && dpr > 0) {
      state.dpr = dpr;
      // 基准 DPR 跟着「当前倍率」一起更新：换显示器导致 DPR 变化时不会误判成缩放
      state.baseDpr = dpr / next;
    }
    if (Math.abs(next - state.zoom) < 0.001) return;
    state.zoom = next;
    if (!state.settings.enabled || !state.host || !state.shadow) return;

    // 菜单/提示/右键菜单的定位是按旧倍率算的，直接收起避免尺寸错位；
    // 对话框由样式表驱动，会按新倍率自动重排，保留输入内容。
    closeMenus();
    closeContextMenu();
    hideTooltip();

    applyStyles();
    applyIconSize();
    applyMenuIconSize();
    applyMenuMetrics();
    applyTipFontSize();
    applyDialogFontSize();
    applyItemGap();
    layoutBarOverflow();
    measureHeight();
    applyPageOffset();

    // 错误提示条是 light DOM 内联样式，按新倍率重建
    const strip = document.getElementById('ibb-error-strip');
    if (strip) {
      const info = state.stripInfo;
      removeErrorStrip(strip);
      if (info) {
        state.stripRebuilding = true;
        try {
          showErrorStrip(info.text, info.options);
        } finally {
          state.stripRebuilding = false;
        }
      }
    }
  }

  function destroy() {
    closeAllPopups();
    cancelHoverClose();
    cancelHoverOpen();
    hideTooltip();
    if (state.host) state.host.remove();
    state.host = null;
    state.shadow = null;
    state.bar = null;
    state.barMore = null;
    state.layer = null;
    state.tipEl = null;
    // 还原页面偏移，包括被下移过的 fixed 顶栏
    restorePageOffset();
  }

  /* ================================================================ */
  /* 事件                                                              */
  /* ================================================================ */

  function bindGlobalEvents() {
    // 记录鼠标位置：收起菜单前要靠它判断鼠标是否已经移进菜单里
    document.addEventListener('mousemove', (event) => {
      state.pointerX = event.clientX;
      state.pointerY = event.clientY;
    }, { passive: true, capture: true });

    // 自动隐藏模式：鼠标靠近顶部时滑出
    document.addEventListener('mousemove', (event) => {
      if (!state.host || state.settings.mode !== 'autohide' || !state.settings.enabled) return;
      if (state.host.dataset.hidden === 'true') return;
      const nearTop = event.clientY <= sc(6);
      const insideBar = event.clientY <= state.height + sc(2);
      if (nearTop) {
        state.host.style.transform = 'translateY(0)';
      } else if (!insideBar) {
        state.host.style.transform = 'translateY(-100%)';
      }
    }, { passive: true });

    // 指针在窗口外松开时收尾，避免拖影残留
    window.addEventListener('pointerup', (event) => {
      if (drag.active && event.pointerId === drag.pointerId) endDrag(true);
      drag.press = null;
    }, true);
    window.addEventListener('pointercancel', () => {
      if (drag.active) endDrag(false);
      drag.press = null;
    }, true);
    window.addEventListener('blur', () => {
      if (drag.active) endDrag(false);
      drag.press = null;
      hideTooltip();
    });

    // 切换标签页时 mouseleave 不会触发，提示会一直挂着：
    // 点书签打开新标签页 → 提示显示中 → 切到新标签页 → 关掉它回到本页，
    // 鼠标其实停在标签栏的关闭按钮上，书签栏却还显示着那个书签的提示。
    // 所以页面一旦不可见就收起；重新可见时也先收起，等下一次真实悬停再显示
    // （此刻 state.pointerX/Y 是离开前的旧坐标，不可信）。
    document.addEventListener('visibilitychange', () => {
      hideTooltip();
    });

    // 点击别处、滚动、缩放时关闭菜单
    document.addEventListener('mousedown', (event) => {
      if (!state.menus.length && !state.contextMenu) return;
      const path = event.composedPath ? event.composedPath() : [];
      if (path.includes(state.host)) return;
      closeMenus();
      closeContextMenu();
    }, true);

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (state.dialog || state.contextMenu || state.menus.length) {
        event.preventDefault();
        closeAllPopups();
      }
    }, true);

    window.addEventListener('scroll', () => {
      if (state.menus.length) closeMenus();
    }, { passive: true, capture: true });

    let zoomTimer = 0;
    window.addEventListener('resize', () => {
      closeMenus();
      layoutBarOverflow();
      applyPageOffset();
      // 兜底：onZoomChange 消息偶尔丢失时，用 resize 再问一次后台当前缩放。
      // 拖动窗口时 resize 会连续触发，去抖避免频繁打扰后台。
      // 先本地按 DPR 变化即时补偿，再问后台要准确值（DPR 也可能因换显示器而变）
      syncZoomFromDpr();
      clearTimeout(zoomTimer);
      zoomTimer = setTimeout(() => {
        fetchZoom().then((z) => {
          if (z > 0 && Math.abs(z - state.zoom) > 0.001) applyZoom(z);
        }).catch(() => {});
      }, 250);
    }, { passive: true });

    /* 很多站点的顶栏平时是普通文档流元素，滚动到一定位置才切成 position: fixed。
     * 只在 refresh() 里算一次会漏掉它们，结果就是「一滚动，顶栏就钻到书签栏底下」。
     * 这里在滚动时重新判定，用 rAF 节流，且只在候选集合可能变化时才真正扫描。 */
    let scrollRaf = 0;
    const onScroll = () => {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        if (!state.settings.enabled) return;
        if (state.settings.mode !== 'push') return;
        if (document.fullscreenElement) return;
        syncFixedOffset(state.height);
      });
    };
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });

    document.addEventListener('fullscreenchange', syncFullscreen);
    document.addEventListener('webkitfullscreenchange', syncFullscreen);

    // 切回标签页 / 从往返缓存恢复时核对一次缩放：这两种情况下
    // resize 和 onZoomChange 都可能不触发（例如后台标签页里改了缩放）。
    const recheckZoom = () => {
      syncZoomFromDpr();
      fetchZoom().then((z) => {
        if (z > 0 && Math.abs(z - state.zoom) > 0.001) applyZoom(z);
      }).catch(() => {});
    };
    window.addEventListener('focus', recheckZoom);
    window.addEventListener('pageshow', recheckZoom);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') recheckZoom();
    });

    // 后台推送「书签已变化」
    chrome.runtime.onMessage.addListener((message) => {
      if (message && message.type === 'ibb:changed') {
        refresh(true).catch(() => {});
      }
    });
    // 设置变化即时生效
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync' && area !== 'local') return;
      let touched = false;
      for (const key of Object.keys(changes)) {
        if (key in DEFAULT_SETTINGS) touched = true;
      }
      if (!touched) return;
      loadSettings().then(() => refresh(false)).catch(() => {});
    });

    // 页面整块重写 DOM 时，保证书签栏还在
    const observer = new MutationObserver(() => {
      if (!state.settings.enabled) return;
      if (state.host && !state.host.isConnected && document.documentElement) {
        document.documentElement.appendChild(state.host);
      }
    });
    observer.observe(document.documentElement, { childList: true });
    state.observers.push(observer);

    // 很多站点的顶栏是页面加载后异步插入的（或滚动时才变 fixed）。
    // 用去抖重新应用一次偏移，避免它们没被下移而压到书签栏底下。
    let offsetTimer = 0;
    const reapply = () => {
      clearTimeout(offsetTimer);
      offsetTimer = setTimeout(() => {
        if (!state.settings.enabled) return;
        if (state.settings.mode !== 'push') return;
        if (document.fullscreenElement) return;
        applyPageOffset();
      }, 350);
    };
    window.addEventListener('resize', reapply, { passive: true });

    // 只在 body 直接子元素增减时重算（顶栏基本都在这一层），
    // 不监听整个 subtree —— 那会在 SPA 里每帧都触发，白白耗性能。
    let domTimer = 0;
    const domObserver = new MutationObserver(() => {
      clearTimeout(domTimer);
      domTimer = setTimeout(() => {
        if (!state.settings.enabled || state.settings.mode !== 'push') return;
        if (document.fullscreenElement) return;
        applyPageOffset();
      }, 600);
    });
    if (document.body) {
      domObserver.observe(document.body, { childList: true });
    }
    state.observers.push(domObserver);
  }

  /* ================================================================ */
  /* 启动                                                              */
  /* ================================================================ */

  async function boot() {
    try {
      noteStage('load-settings');
      await loadSettings();
      if (!state.settings.enabled) {
        noteStage('disabled');
        return;
      }
      // 首帧就要按当前页面缩放渲染，否则 150% 下会先闪一下大号书签栏。
      // 但后台冷启动时不能干等：最多 400ms，超时先用 DPR 推算的倍率顶上。
      const z = await fetchZoomWithTimeout(400);
      state.dpr = window.devicePixelRatio;
      if (z > 0) {
        state.zoom = z;
        if (state.dpr > 0) state.baseDpr = state.dpr / state.zoom;
      } else {
        // 后台还没应答：假定 100%，让 DPR 兜底在下一帧修正
        state.zoom = 1;
        state.baseDpr = state.dpr > 0 ? state.dpr : 0;
        fetchZoom().then((zz) => {
          if (zz > 0 && Math.abs(zz - state.zoom) > 0.001) applyZoom(zz);
        }).catch(() => {});
      }
      await refresh(true);
      bindGlobalEvents();
      // 当前页面已正常渲染：借这次真实访问让后台复查本站点已缓存图标是否有更新。
      // 非 http(s) 页面、未缓存图标的站点由 notifyIconVisit / 后台过滤掉。
      notifyIconVisit();
      // 只有确实没有记录到失败时，才清掉残留的错误条
      if (!diag.errors.length) {
        removeErrorStrip();
      }
      // 上一次因为扩展刚重载、上下文失效而没能打开的本地书签：
      // 现在脚本是新的，接着把它打开。
      const pending = takePendingOpen();
      if (pending) {
        sendCommand({ type: 'ibb:open-url', url: pending, active: true })
          .then((result) => {
            if (!result.ok) showCommandFailure('打开本地文件失败', result);
          })
          .catch(() => {});
      }
    } catch (error) {
      reportFatal(diag.stage, error);
      throw error;
    }
  }

  /**
   * 等待 <html> 出现后再启动。
   * 注意：不能用 { once: true } —— 若首次 readystatechange 时
   * documentElement 仍为 null，监听器已被移除，书签栏将永不启动。
   */
  function waitForRoot() {
    if (document.documentElement) {
      boot().catch((error) => console.warn('[图标书签栏] 初始化失败：', error));
      return;
    }
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      if (document.documentElement) {
        clearInterval(timer);
        boot().catch((error) => console.warn('[图标书签栏] 初始化失败：', error));
      } else if (tries > 200) {
        clearInterval(timer);
      }
    }, 10);
    document.addEventListener('readystatechange', () => {
      if (document.documentElement) {
        clearInterval(timer);
        boot().catch((error) => console.warn('[图标书签栏] 初始化失败：', error));
      }
    });
  }

  waitForRoot();
})();
