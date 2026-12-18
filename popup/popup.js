/*!
 * 图标书签栏 —— 设置面板逻辑
 */
'use strict';

const DEFAULTS = {
  enabled: true,
  iconSize: 17,
  menuIconSize: 15,
  menuFontSize: 14,
  menuRowPadding: 3,
  menuColumnWidth: 200,
  itemGap: 6,
  mode: 'push',
  filterThreshold: 20,
  menuColumns: 0,
  hoverOpenDelay: 200,
  openInNewTab: true
};

const form = {
  enabled: document.getElementById('enabled'),
  iconSize: document.getElementById('iconSize'),
  iconSizeOut: document.getElementById('iconSizeOut'),
  menuIconSize: document.getElementById('menuIconSize'),
  menuIconSizeOut: document.getElementById('menuIconSizeOut'),
  menuFontSize: document.getElementById('menuFontSize'),
  menuFontSizeOut: document.getElementById('menuFontSizeOut'),
  menuRowPadding: document.getElementById('menuRowPadding'),
  menuRowPaddingOut: document.getElementById('menuRowPaddingOut'),
  menuColumnWidth: document.getElementById('menuColumnWidth'),
  menuColumnWidthOut: document.getElementById('menuColumnWidthOut'),
  itemGap: document.getElementById('itemGap'),
  itemGapOut: document.getElementById('itemGapOut'),
  filterThreshold: document.getElementById('filterThreshold'),
  filterThresholdOut: document.getElementById('filterThresholdOut'),
  menuColumns: document.getElementById('menuColumns'),
  menuColumnsOut: document.getElementById('menuColumnsOut'),
  hoverOpenDelay: document.getElementById('hoverOpenDelay'),
  hoverOpenDelayOut: document.getElementById('hoverOpenDelayOut'),
  openInNewTab: document.getElementById('openInNewTab'),
  status: document.getElementById('status'),
  reset: document.getElementById('reset'),
  diagnose: document.getElementById('diagnose'),
  probeIcon: document.getElementById('probeIcon'),
  clearCache: document.getElementById('clearCache'),
  exportAll: document.getElementById('exportAll'),
  importAll: document.getElementById('importAll'),
  backupBookmarks: document.getElementById('backupBookmarks'),
  diagOut: document.getElementById('diagOut')
};

let statusTimer = 0;

function flash(text) {
  form.status.textContent = text;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { form.status.textContent = ''; }, 1400);
}

function currentValues() {
  const mode = document.querySelector('input[name="mode"]:checked');
  return {
    enabled: form.enabled.checked,
    iconSize: Number(form.iconSize.value),
    menuIconSize: Number(form.menuIconSize.value),
    menuFontSize: Number(form.menuFontSize.value),
    menuRowPadding: Number(form.menuRowPadding.value),
    menuColumnWidth: Number(form.menuColumnWidth.value),
    itemGap: Number(form.itemGap.value),
    // 「覆盖页面」已下线：存进 sync 的值只允许 push / autohide
    mode: mode && (mode.value === 'push' || mode.value === 'autohide') ? mode.value : DEFAULTS.mode,
    filterThreshold: Number(form.filterThreshold.value),
    menuColumns: Number(form.menuColumns.value),
    hoverOpenDelay: Number(form.hoverOpenDelay.value),
    openInNewTab: form.openInNewTab.checked
  };
}

function renderLabels() {
  form.iconSizeOut.textContent = form.iconSize.value + ' px';
  form.menuIconSizeOut.textContent = form.menuIconSize.value + ' px';
  form.menuFontSizeOut.textContent = form.menuFontSize.value + ' px';
  form.menuRowPaddingOut.textContent = form.menuRowPadding.value + ' px';
  form.menuColumnWidthOut.textContent = form.menuColumnWidth.value + ' px';
  form.itemGapOut.textContent = form.itemGap.value + ' px';
  form.filterThresholdOut.textContent = form.filterThreshold.value + ' 项';
  const cols = Number(form.menuColumns.value);
  form.menuColumnsOut.textContent = cols === 0 ? '自适应' : '最多 ' + cols + ' 列';
  const delay = Number(form.hoverOpenDelay.value);
  form.hoverOpenDelayOut.textContent = delay === 0 ? '立即显示' : delay + ' ms';
}

function applyToForm(settings) {
  form.enabled.checked = Boolean(settings.enabled);
  form.iconSize.value = String(settings.iconSize);
  form.menuIconSize.value = String(settings.menuIconSize);
  form.menuFontSize.value = String(settings.menuFontSize);
  form.menuRowPadding.value = String(settings.menuRowPadding);
  form.menuColumnWidth.value = String(settings.menuColumnWidth);
  form.itemGap.value = String(settings.itemGap);
  form.filterThreshold.value = String(settings.filterThreshold);
  form.menuColumns.value = String(settings.menuColumns);
  form.hoverOpenDelay.value = String(settings.hoverOpenDelay);
  form.openInNewTab.checked = Boolean(settings.openInNewTab);
  const radio = document.querySelector('input[name="mode"][value="' + settings.mode + '"]');
  if (radio) radio.checked = true;
  else {
    // 老设置里的 overlay 已经没有对应选项，回落到「总是显示」
    const fallback = document.querySelector('input[name="mode"][value="push"]');
    if (fallback) fallback.checked = true;
  }
  renderLabels();
}

async function save() {
  const values = currentValues();
  renderLabels();
  try {
    await chrome.storage.sync.set(values);
    flash('已保存');
  } catch (error) {
    flash('保存失败');
    console.warn('[图标书签栏] 保存设置失败：', error);
  }
}

async function init() {
  bindBackup();
  let settings = { ...DEFAULTS };
  try {
    const stored = await chrome.storage.sync.get(DEFAULTS);
    settings = { ...DEFAULTS, ...stored };
  } catch {
    /* 读取失败就用默认值 */
  }
  applyToForm(settings);

  form.enabled.addEventListener('change', save);

  form.iconSize.addEventListener('input', renderLabels);
  form.iconSize.addEventListener('change', save);
  form.menuIconSize.addEventListener('input', renderLabels);
  form.menuIconSize.addEventListener('change', save);
  for (const key of ['menuFontSize', 'menuRowPadding', 'menuColumnWidth']) {
    form[key].addEventListener('input', renderLabels);
    form[key].addEventListener('change', save);
  }
  form.itemGap.addEventListener('input', renderLabels);
  form.itemGap.addEventListener('change', save);
  form.filterThreshold.addEventListener('input', renderLabels);
  form.filterThreshold.addEventListener('change', save);
  form.menuColumns.addEventListener('input', renderLabels);
  form.menuColumns.addEventListener('change', save);
  form.hoverOpenDelay.addEventListener('input', renderLabels);
  form.hoverOpenDelay.addEventListener('change', save);
  form.openInNewTab.addEventListener('change', save);

  for (const radio of document.querySelectorAll('input[name="mode"]')) {
    radio.addEventListener('change', save);
  }

  form.reset.addEventListener('click', async () => {
    // 一次性覆盖全部设置项，误触后要逐项调回来，先确认。
    if (!confirm('确定恢复默认设置？\n\n当前调整过的图标尺寸、间距、悬停延迟等会全部重置。')) return;
    applyToForm(DEFAULTS);
    try {
      await chrome.storage.sync.set(DEFAULTS);
      flash('已恢复默认');
    } catch {
      flash('操作失败');
    }
  });

  form.diagnose.addEventListener('click', runDiagnose);

  // 诊断当前标签页的图标获取过程（用于排查某个书签图标反复重新获取）
  form.probeIcon.addEventListener('click', async () => {
    const out = form.diagOut;
    out.hidden = false;
    out.textContent = '正在抓取，最多等 10 秒…';
    const tab = await queryActiveTab();
    if (!tab || !tab.url) {
      out.textContent = '读不到当前标签页的网址。';
      return;
    }
    const res = await sendToBackground({ type: 'ibb:probe-icon', url: tab.url });
    if (!res.ok || !res.report) {
      out.textContent = '诊断失败：' + (res.error || '未知错误');
      return;
    }
    const r = res.report;
    const lines = [];
    lines.push('网址：' + r.url);
    lines.push('来源：' + (r.origin || '（解析失败）'));
    lines.push('');
    lines.push('— 逐步结果 —');
    for (const s of r.steps) lines.push('· ' + s);
    lines.push('');
    lines.push('— 结论 —');
    if (r.fetchResult === 'null(无高清图标)') {
      lines.push('这个站点拿不到高清图标：');
      lines.push('  · 如果它平时是能打开的，说明首页或图标资源超时/被拦截');
      lines.push('  · 书签栏会显示首字母方块，并在 ' + Math.round(3) + ' 天后自动重试');
    } else {
      lines.push('已拿到高清图标（' + r.fetchResult + '，' + r.fetchMs + 'ms）。');
      if (r.afterEntry && r.afterEntry.valueType === 'string') {
        lines.push('已写入持久化缓存，重启后应直接命中。');
      } else {
        lines.push('⚠ 但没能写入持久化缓存，重启后会重新抓取。');
        if (r.afterEntry && r.afterEntry.valueLen > r.maxBytes) {
          lines.push('原因：图标体积 ' + r.afterEntry.valueLen + ' 字节，超过上限 ' + r.maxBytes + ' 字节。');
        }
      }
    }
    out.textContent = lines.join('\n');
  });

  form.clearCache.addEventListener('click', async () => {
    // 清空后所有图标都要重新联网抓一遍，误触代价不小，先确认一次。
    if (!confirm('确定清空全部图标缓存？\n\n清空后书签栏的图标会重新抓取，短时间内可能显示首字母块。')) return;
    const result = await sendToBackground({ type: 'ibb:clear-hd-cache' });
    flash(result.ok ? '已清空 ' + (result.cleared || 0) + ' 条缓存' : '清空失败');
  });
}

/* ================================================================ */
/* 备份与恢复                                                        */
/* ================================================================ */

/**
 * 导出文件名用的本地时间戳：YYYY-MM-DD_HH-MM-SS。
 */
function exportTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    + '_' + pad(date.getHours()) + '-' + pad(date.getMinutes()) + '-' + pad(date.getSeconds());
}

/**
 * 导出设置与图标缓存成一个 JSON 文件。
 *
 * 为什么需要：未打包扩展的 ID 由绝对路径决定（manifest 里没有 key 时）。
 * 一旦改目录名或换机器，ID 就变了，chrome.storage 里的设置和缓存全部
 * 读不到，等于重装。有了这份备份就能搬过去。
 */
function bindBackup() {
  form.exportAll.addEventListener('click', async () => {
    // 图标只对有书签的站点有意义（导出时会按书签树过滤），
    // 所以两者共用一个开关，勾上就一起带上。
    const withBookmarks = Boolean(form.backupBookmarks.checked);
    const result = await sendToBackground({
      type: 'ibb:export-all',
      includeBookmarks: withBookmarks,
      includeCache: withBookmarks
    });
    if (!result.ok) {
      flash('导出失败：' + (result.error || '未知错误'));
      return;
    }
    const data = result.data || {};
    const settingsCount = Object.keys(data.settings || {}).length;
    // 后台已排除索引键；老版本备份没有该字段时回退到自己数
    const cacheCount = typeof data.cacheCount === 'number'
      ? data.cacheCount
      : Object.keys(data.cache || {}).filter((k) => k !== 'hd:__index__').length;
    const bm = data.bookmarkCount || { bookmarks: 0, folders: 0 };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const sizeKb = Math.max(1, Math.round(blob.size / 1024));
    const url = URL.createObjectURL(blob);
    const stamp = exportTimestamp();
    const link = document.createElement('a');
    link.href = url;
    link.download = '图标书签栏备份_' + stamp + '.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    const parts = [settingsCount + ' 项设置', cacheCount + ' 个站点图标'];
    if (data.bookmarks) parts.push(bm.bookmarks + ' 个书签、' + bm.folders + ' 个文件夹');
    flash('已导出 ' + parts.join('、') + '（' + sizeKb + ' KB）');
  });

  form.importAll.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.style.display = 'none';
    document.documentElement.appendChild(input);
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      input.remove();
      if (!file) return;
      let parsed;
      try {
        parsed = JSON.parse(await file.text());
      } catch (error) {
        flash('文件不是有效的 JSON');
        return;
      }
      if (!parsed || parsed.kind !== 'icon-bookmark-bar-backup') {
        flash('这不是本扩展的备份文件');
        return;
      }
      // 备份里带书签时，必须让用户决定怎么处理 —— 直接覆盖是不可逆的
      let bookmarkMode = 'skip';
      if (Array.isArray(parsed.bookmarks) && parsed.bookmarks.length) {
        const bm = parsed.bookmarkCount || { bookmarks: 0, folders: 0 };
        const answer = await askBookmarkMode(bm);
        if (answer === null) return;
        bookmarkMode = answer;
      }
      const result = await sendToBackground({
        type: 'ibb:import-all',
        data: parsed,
        bookmarkMode
      });
      if (!result.ok) {
        flash('导入失败：' + (result.error || '未知错误'));
        return;
      }
      // 设置变了要重新读一遍，界面上的控件才会跟着更新
      try {
        const stored = await chrome.storage.sync.get(DEFAULTS);
        applyToForm({ ...DEFAULTS, ...stored });
        renderLabels();
      } catch {
        /* 读不出来就只提示结果，下次打开面板会自然同步 */
      }
      const parts = [result.settingsCount + ' 项设置', result.cacheCount + ' 个站点图标'];
      if (result.bookmarks) {
        const b = result.bookmarks;
        if (b.createdBookmarks || b.createdFolders) {
          parts.push('写入 ' + b.createdBookmarks + ' 个书签、' + b.createdFolders + ' 个文件夹');
        }
        if (b.removedBookmarks || b.removedFolders) {
          parts.push('删除 ' + b.removedBookmarks + ' 个书签、' + b.removedFolders + ' 个文件夹');
        }
      }
      flash('已导入 ' + parts.join('、'));
    });
    input.click();
  });
}

/**
 * 备份里带书签时，问用户怎么处理。
 *
 * 不用 window.confirm：popup 是独立小窗口，confirm 会把它顶掉、焦点乱跳。
 * 这里用一个内嵌的简易面板，三种选择都明确写清后果。
 *
 * @param {{bookmarks: number, folders: number}} counts
 * @returns {Promise<'skip'|'append'|'replace'|null>} null 表示取消
 */
function askBookmarkMode(counts) {
  return new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'backup-ask';
    const summary = counts.bookmarks + ' 个书签、' + counts.folders + ' 个文件夹';
    mask.innerHTML = [
      '<div class="backup-ask-card">',
      '<div class="backup-ask-title">备份里有书签</div>',
      '<div class="backup-ask-desc">' + summary + '</div>',
      '<button type="button" data-mode="skip">只恢复设置与缓存</button>',
      '<button type="button" data-mode="append">追加到现有书签后面</button>',
      '<button type="button" data-mode="replace" class="danger">清空书签栏后写入</button>',
      '<button type="button" data-mode="cancel" class="plain">取消</button>',
      '</div>'
    ].join('');
    document.body.appendChild(mask);
    const finish = (value) => {
      mask.remove();
      resolve(value);
    };
    mask.addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-mode]');
      if (!btn) return;
      const mode = btn.dataset.mode;
      if (mode === 'cancel') finish(null);
      else finish(mode);
    });
  });
}

/* ================================================================ */
/* 自检                                                              */
/* ================================================================ */

function sendToTab(tabId, message) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, message, (response) => {
        const failed = chrome.runtime.lastError;
        resolve(failed ? { ok: false, error: failed.message } : { ok: true, response });
      });
    } catch (error) {
      resolve({ ok: false, error: String(error) });
    }
  });
}

function queryActiveTab() {
  return new Promise((resolve) => {
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        void chrome.runtime.lastError;
        resolve((tabs && tabs[0]) || null);
      });
    } catch {
      resolve(null);
    }
  });
}

function getBarTree() {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'ibb:get-tree' }, (response) => {
        const failed = chrome.runtime.lastError;
        if (failed || !response || !response.ok) resolve(null);
        else resolve(response.tree);
      });
    } catch {
      resolve(null);
    }
  });
}

function sendToBackground(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const failed = chrome.runtime.lastError;
        resolve(failed ? { ok: false, error: failed.message } : (response || { ok: false }));
      });
    } catch (error) {
      resolve({ ok: false, error: String(error) });
    }
  });
}

function line(label, value) {
  return label + '：' + value;
}

async function runDiagnose() {
  const out = form.diagOut;
  out.hidden = false;
  out.textContent = '检查中…';

  const tab = await queryActiveTab();
  const tree = await getBarTree();
  const topLevel = tree && Array.isArray(tree.children) ? tree.children.length : 0;
  const lines = [];

  lines.push(line('扩展版本', chrome.runtime.getManifest().version));
  lines.push(line('后台书签树', tree ? '正常，顶层 ' + topLevel + ' 项' : '取不到（service worker 异常）'));

  const cache = await sendToBackground({ type: 'ibb:cache-stats' });
  if (cache.ok) {
    lines.push(line('高清图标缓存', '已存 ' + cache.stored + ' 条（上限 ' + cache.limit + '）'));
    lines.push(line('命中统计', '内存 ' + cache.stats.memoryHits + ' 次 / 持久化 ' + cache.stats.storeHits + ' 次'));
    lines.push(line('实际联网抓取', cache.stats.fetches + ' 次'));
    lines.push(line('写盘结果', '成功 ' + cache.stats.persisted + ' / 超限 ' + cache.stats.tooLarge + ' / 失败 ' + cache.stats.persistFailed));
    if (cache.stats.storeHits > 0 && cache.stats.fetches === 0) {
      lines.push('→ 持久化缓存生效：本次启动后没有发起任何新的图标抓取。');
    }
  } else {
    lines.push(line('高清图标缓存', '读不到（' + (cache.error || '未知') + '）'));
  }

  if (!tab || tab.id == null) {
    lines.push(line('当前标签页', '读不到'));
  } else {
    lines.push(line('当前标签页', (tab.url || '').slice(0, 90) || '（无 URL）'));
    const url = tab.url || '';
    const blocked = /^(chrome|edge|about|chrome-extension|devtools|view-source):/i.test(url) ||
      /^https:\/\/chromewebstore\.google\.com/i.test(url) ||
      /^https:\/\/chrome\.google\.com\/webstore/i.test(url);

    if (blocked) {
      lines.push(line('注入状态', '此页面禁止扩展注入（浏览器内置页 / 应用商店），属正常限制'));
      lines.push('');
      lines.push('→ 换一个普通网页（任意 http/https 站点）再试。');
    } else {
      const result = await sendToTab(tab.id, { type: 'ibb:status' });
      if (!result.ok) {
        lines.push(line('注入状态', '未注入'));
        lines.push('');
        lines.push('原因：内容脚本没有在这个标签页里运行。');
        lines.push('→ 这个标签页可能是在安装扩展之前打开的，按 F5 刷新即可。');
        lines.push('→ 刷新后仍不行：到 chrome://extensions 确认扩展已启用，点「重新加载」，再刷新。');
      } else if (!result.response || !result.response.ok) {
        lines.push(line('注入状态', '已注入，但自检无响应'));
        lines.push(String((result.response && result.response.error) || ''));
      } else {
        const status = result.response.status;
        lines.push(line('注入状态', '已注入'));
        lines.push(line('脚本版本', status.version));
        lines.push(line('当前阶段', status.stage));
        lines.push(line('书签栏挂载', status.mounted ? '是（高度 ' + status.height + 'px）' : '否'));
        // 启动各阶段耗时：确认「书签栏是不是在等网站加载」
        if (status.timings && Object.keys(status.timings).length) {
          const t = status.timings;
          const parts = [];
          for (const k of ['ensure-host', 'cached-tree', 'render', 'layout', 'ready']) {
            if (typeof t[k] === 'number') parts.push(k + ' ' + t[k] + 'ms');
          }
          lines.push(line('启动耗时', parts.join(' · ') + '（相对内容脚本启动，不是相对页面导航）'));
        }
        // 首帧书签树的来源：缓存命中就不必等后台冷启动
        if (status.treeSource) {
          lines.push(line('首帧数据', status.treeSource === 'cache'
            ? '本地缓存（不等后台，启动即显示）'
            : '后台应答（缓存未命中，首帧会等后台冷启动）'));
        }
        // 页面缩放补偿：没有这一行说明当前页里跑的是旧脚本，需要刷新页面
        if (typeof status.zoom === 'number') {
          lines.push(line('页面缩放', Math.round(status.zoom * 100) + '%（界面已按 1/' + (Math.round(status.zoom * 100) / 100) + ' 反缩放）'));
        } else {
          lines.push(line('页面缩放', '旧脚本，不支持反缩放 —— 请刷新本页'));
        }
        lines.push(line('Shadow DOM', status.hasShadow ? '已建立' : '未建立'));
        lines.push(line('顶层书签数', status.topLevelCount));
        lines.push(line('启用开关', status.enabled ? '开' : '关'));
        lines.push(line('显示方式', status.mode));
        if (status.warm) {
          const w = status.warm;
          if (w.mode === 'direct-ok') {
            lines.push(line('首帧预取', '直读缓存成功：查询 ' + w.keysAsked + ' 个键，拿到 ' + w.gotKeys + ' 个；高清 ' + w.ready + ' 个，无图标 ' + w.missing + ' 个'));
          } else if (w.mode === 'direct-failed') {
            lines.push(line('首帧预取', '直读缓存失败：' + w.error));
          } else if (w.mode === 'no-storage-api') {
            lines.push(line('首帧预取', '内容脚本拿不到 chrome.storage.local'));
          } else {
            lines.push(line('首帧预取', w.mode));
          }
        } else {
          lines.push(line('首帧预取', '未执行（可能是旧版脚本，请刷新页面）'));
        }
        lines.push(line('图标就绪数', '高清 ' + status.readyCount + ' / 无图标 ' + status.missingCount));
        if (status.errors && status.errors.length) {
          lines.push('');
          lines.push('最近错误：');
          for (const item of status.errors) lines.push('· [' + item.stage + '] ' + item.message);
        }
        if (!status.enabled) {
          lines.push('');
          lines.push('→ 顶部「启用书签栏」开关是关的，打开它。');
        } else if (!status.mounted) {
          lines.push('');
          lines.push('→ 脚本在跑但书签栏没挂上，按 F5 刷新页面再试。');
        } else if (status.topLevelCount === 0) {
          lines.push('');
          lines.push('→ 书签栏是空的：把常用网站加到 Chrome 书签栏（Ctrl+Shift+B 可显示原生书签栏）。');
        }
      }
    }
  }

  out.textContent = lines.join('\n');
}

init();
