/* 抖包选品辅助 · 罗盘内容脚本（运行在隔离世界）
 * 职责：接收主世界 hook（compass-quota-hook.js）旁路读取到的 flow_more 短视频数据，
 * 转发给后台 Service Worker 推送后端入库（product_videos 表）。
 * 主世界没有 chrome.runtime API，所以必须经隔离世界中转。
 */
(function () {
  'use strict';
  if (window.__DBXH_COMPASS_CONTENT_LOADED__) return;
  window.__DBXH_COMPASS_CONTENT_LOADED__ = true;

  var TAG = '[抖包选品·罗盘]';

  // productId -> 待推视频（合并去重，3s 去抖一次推完；后端按 (product_id, vid) upsert，幂等）
  var pending = {};
  var timers = {};

  /* ---------- 违规达人打标 ---------- */
  var bannedAuthors = {};   // 已确认违规的作者昵称
  var checkingAuthors = {}; // 正在查询中的昵称（防重复请求）
  var tagScheduled = false;
  var tagTimer = null;

  /* ---------- 违规词 ---------- */
  var bannedWords = [];     // 违规词库（后台启用中的词）
  var bannedWordsAt = 0;

  function loadBannedWords(force) {
    if (!force && bannedWordsAt && Date.now() - bannedWordsAt < 5 * 60 * 1000) return;
    chrome.runtime.sendMessage({ type: 'GET_BANNED_WORDS' }, function (res) {
      bannedWordsAt = Date.now();
      if (chrome.runtime.lastError || !res || !res.ok) return; // 未登录/失败：静默
      bannedWords = (res.data && res.data.words) || [];
      if (bannedWords.length) console.log(TAG, '违规词库已加载', bannedWords.length, '个');
      try { window.dispatchEvent(new CustomEvent('dbxh:badwords-loaded')); } catch (e) { /* ignore */ }
    });
  }

  // 返回命中的违规词（未命中返回空串）
  function bannedWordHit(text) {
    var t = String(text || '');
    if (!t || !bannedWords.length) return '';
    for (var i = 0; i < bannedWords.length; i++) {
      if (bannedWords[i] && t.indexOf(bannedWords[i]) !== -1) return bannedWords[i];
    }
    return '';
  }

  // 入库前过滤：命中违规达人的视频直接丢弃（违规词暂不过滤）
  function filterVideos(items, cb) {
    var kept = [];
    var dropped = 0;
    for (var i = 0; i < items.length; i++) {
      var v = items[i];
      if (!v || !v.vid) continue;
      if (bannedAuthors[String(v.author || '').trim()]) { dropped++; continue; }
      kept.push(v);
    }
    var names = [];
    var seen = {};
    for (var j = 0; j < kept.length; j++) {
      var a = String((kept[j] && kept[j].author) || '').trim();
      if (a && !seen[a]) { seen[a] = 1; names.push(a); }
    }
    if (!names.length) {
      if (dropped) console.log(TAG, '采集过滤：跳过违规达人视频', dropped, '条');
      cb(kept);
      return;
    }
    chrome.runtime.sendMessage({ type: 'CHECK_INFLUENCER_BANNED', payload: { names: names } }, function (res) {
      var hit = [];
      if (!chrome.runtime.lastError && res && res.ok) hit = (res.data && res.data.banned) || [];
      var set = {};
      for (var k = 0; k < hit.length; k++) {
        set[hit[k]] = 1;
        bannedAuthors[hit[k]] = 1;
      }
      var out = [];
      for (var m = 0; m < kept.length; m++) {
        if (set[String((kept[m] && kept[m].author) || '').trim()]) { dropped++; continue; }
        out.push(kept[m]);
      }
      if (dropped) console.log(TAG, '采集过滤：跳过违规达人视频', dropped, '条');
      cb(out);
    });
  }

  loadBannedWords();

  function scheduleTag() {
    if (tagScheduled) return;
    tagScheduled = true;
    setTimeout(function () {
      tagScheduled = false;
      applyOverlays();
    }, 300);
  }

  function applyOverlays() {
    applyTags();
    applyButtons();
  }

  function checkAuthors(videos) {
    var names = [];
    for (var i = 0; i < videos.length; i++) {
      var a = String((videos[i] && videos[i].author) || '').trim();
      if (a && !bannedAuthors[a] && !checkingAuthors[a]) {
        names.push(a);
        checkingAuthors[a] = 1;
      }
    }
    if (!names.length) return;
    chrome.runtime.sendMessage({ type: 'CHECK_INFLUENCER_BANNED', payload: { names: names } }, function (res) {
      for (var j = 0; j < names.length; j++) delete checkingAuthors[names[j]];
      if (chrome.runtime.lastError || !res || !res.ok) return; // 未登录/查询失败：静默跳过
      var hit = (res.data && res.data.banned) || [];
      if (!hit.length) return;
      for (var k = 0; k < hit.length; k++) bannedAuthors[hit[k]] = 1;
      console.log('[抖包选品·罗盘]', '命中违规达人：', hit.join('、'));
      scheduleTag();
    });
  }

  // 在页面上把命中作者名后面插入「高危达人」标签（Shadow DOM 隔离样式）
  function applyTags() {
    var names = Object.keys(bannedAuthors);
    if (!names.length) return;
    try {
      var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
      var node;
      while ((node = walker.nextNode())) {
        var t = (node.textContent || '').trim();
        if (!t || !bannedAuthors[t]) continue;
        var el = node.parentElement;
        if (!el || el.querySelector('.dbxh-banned-host')) continue;
        var nextEl = el.nextElementSibling;
        if (nextEl && nextEl.classList && nextEl.classList.contains('dbxh-banned-host')) continue;

        var host = document.createElement('span');
        host.className = 'dbxh-banned-host';
        host.style.cssText = 'display:inline-block;vertical-align:middle;margin-left:4px;line-height:0;';
        var sr = host.attachShadow({ mode: 'open' });
        sr.innerHTML =
          '<style>:host{all:initial}' +
          '.tag{display:inline-block;font:600 11px/18px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;' +
          'color:#fff;background:#f53f3f;border-radius:9px;padding:0 7px;white-space:nowrap;' +
          'box-shadow:0 1px 4px rgba(0,0,0,.15)}</style>' +
          '<span class="tag">高危达人</span>';
        try {
          el.insertAdjacentElement('afterend', host);
        } catch (e) {
          try { el.parentElement && el.parentElement.appendChild(host); } catch (e2) {}
        }
      }
    } catch (e) {
      /* ignore */
    }
  }

  // 罗盘 tab 切换/翻页会重建 DOM：页面一变就补标。
  // 定时只作兜底（MutationObserver 抓不到的场景），不再每 2s 全量扫。
  var overlayScanTimer = 0;
  var overlayLastScan = 0;
  function scheduleOverlayScan() {
    if (overlayScanTimer) return;
    // 页面 DOM 变得很频繁（播放器/悬浮层），扫描最快 1s 一次，别把主线程拖慢
    var wait = Math.max(300, 1000 - (Date.now() - overlayLastScan));
    overlayScanTimer = setTimeout(function () {
      overlayScanTimer = 0;
      overlayLastScan = Date.now();
      applyOverlays();
    }, wait);
  }
  // 插件自己注入的节点不算触发源，否则会反复自激
  function isOwnNode(n) {
    if (!n || n.nodeType !== 1) return false;
    if (String(n.id || '').indexOf('dbxh-') === 0) return true;
    return String(n.className || '').indexOf('dbxh-') !== -1;
  }
  try {
    new MutationObserver(function (list) {
      for (var i = 0; i < list.length; i++) {
        var nodes = list[i].addedNodes.length ? list[i].addedNodes : list[i].removedNodes;
        for (var j = 0; j < nodes.length; j++) {
          if (isOwnNode(nodes[j])) continue;
          scheduleOverlayScan();
          return;
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) { /* ignore */ }
  setInterval(function () {
    applyOverlays();
  }, 5000);

  /* ---------- 视频「添加素材」按钮 ---------- */
  var latestVideos = {};   // vid -> 视频对象（title/cover/author/vid/...）
  var currentProductId = '';
  var selectedVids = {};   // 已勾选的 vid

  // 行内 / 表格共用同一套按钮样式，保证两处入口表现一致
  var MATERIAL_CSS = ':host{all:initial}' +
    'button{font:600 11px/18px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;' +
    'color:#1966FF;background:#f2f6ff;border:1px solid #bcd2ff;border-radius:9px;padding:0 8px;' +
    'cursor:pointer;white-space:nowrap}' +
    'button:hover{background:#e6efff}' +
    'button:disabled{cursor:default;opacity:.7}' +
    'button.done{color:#00a870;background:#e8fff3;border-color:#a8e6c9;opacity:1}' +
    'button.fail{color:#f53f3f;background:#ffeceb;border-color:#ffc9c6;opacity:1}';

  var DOWNLOAD_CSS = ':host{all:initial}' +
    'button{font:600 11px/18px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;' +
    'color:#7a5af8;background:#f5f3ff;border:1px solid #d4c8ff;border-radius:9px;padding:0 8px;' +
    'cursor:pointer;white-space:nowrap}' +
    'button:hover{background:#ede9ff}' +
    'button:disabled{cursor:default;opacity:.7}' +
    'button.done{color:#00a870;background:#e8fff3;border-color:#a8e6c9;opacity:1}' +
    'button.fail{color:#f53f3f;background:#ffeceb;border-color:#ffc9c6;opacity:1}';

  function updateBatchButton() {
    var host = document.getElementById('dbxh-batch-host');
    if (!host || !host.shadowRoot) return;
    var b = host.shadowRoot.querySelector('button');
    if (!b || b.classList.contains('busy')) return;
    var n = Object.keys(selectedVids).length;
    b.disabled = n === 0;
    b.textContent = '一键添加素材（' + n + '）';
  }

  function syncCheckboxes() {
    var hosts = document.querySelectorAll('.dbxh-check-host');
    for (var i = 0; i < hosts.length; i++) {
      var cb = hosts[i].shadowRoot && hosts[i].shadowRoot.querySelector('input');
      if (cb) cb.checked = !!selectedVids[hosts[i].getAttribute('data-vid')];
    }
    updateBatchButton();
  }

  // 短视频列表底部「一键添加素材」按钮
  function ensureBatchHost() {
    // 找「短视频列表」标题元素（按钮就挂在标题右侧）
    var titleEl = null;
    try {
      var tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
      var tn;
      while ((tn = tw.nextNode())) {
        if ((tn.textContent || '').trim() === '短视频列表') {
          var cand = tn.parentElement;
          if (cand && cand.getBoundingClientRect().height > 0 && cand.getBoundingClientRect().height < 80) {
            titleEl = cand;
            break;
          }
        }
      }
    } catch (e) {}
    // 罗盘新结构：标题位于 [class*="skuDataTable"] 卡片（header + 表格）内，
    // 按钮挂到卡片末尾（列表下方），避免挤在标题行里被布局隐藏。
    var boxEl = null;
    var mountEl = null;
    if (titleEl) {
      var p = titleEl.parentElement;
      for (var d = 0; d < 6 && p; d++) {
        if (String(p.className || '').indexOf('skuDataTable') > -1) {
          boxEl = p;
          break;
        }
        p = p.parentElement;
      }
      mountEl = boxEl || titleEl;
    } else {
      // 没有「短视频列表」标题时（如竞品详情「短视频信息」表格）挂到表格卡片底部
      var table = rowTable();
      if (!table) return;
      var card = null;
      var q = table.parentElement;
      for (var n = 0; q && n < 6; n++) {
        if (String(q.className || '').indexOf('skuDataTable') > -1) {
          card = q;
          break;
        }
        q = q.parentElement;
      }
      boxEl = card || table.parentElement || table;
      mountEl = boxEl;
    }

    var existing = document.getElementById('dbxh-batch-host');
    if (existing) {
      // 已挂在目标容器内部且可见 → 完成
      if (existing.parentElement === mountEl && existing.getBoundingClientRect().height > 0) {
        return;
      }
      try { existing.remove(); } catch (e) {}
    }

    var host = document.createElement('div');
    host.id = 'dbxh-batch-host';
    host.style.cssText = boxEl
      ? 'display:flex;justify-content:flex-end;margin:12px 0 4px;'
      : 'display:inline-flex;align-items:center;vertical-align:middle;margin-left:14px;';
    var sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML =
      '<style>:host{all:initial}' +
      'button{font:600 12px/26px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#fff;' +
      'background:#FF3D6E;border:0;border-radius:13px;padding:0 14px;cursor:pointer;' +
      'box-shadow:0 2px 8px rgba(255,61,110,.3);white-space:nowrap}' +
      'button:hover{filter:brightness(1.06)}' +
      'button:disabled{opacity:.45;cursor:default;box-shadow:none;filter:none}' +
      'button.done{background:#00a870;box-shadow:0 2px 8px rgba(0,168,112,.3)}' +
      'button.fail{background:#f53f3f}</style>' +
      '<button disabled>一键添加素材（0）</button>';
    var btn = sr.querySelector('button');
    btn.addEventListener('click', function () {
      var vids = Object.keys(selectedVids);
      if (!vids.length) return;
      var videos = [];
      for (var i = 0; i < vids.length; i++) {
        if (latestVideos[vids[i]]) videos.push(latestVideos[vids[i]]);
      }
      if (!videos.length) return;
      // 播放器/原画直链已判定不合规的，直接跳过，不再提交
      var preSkip = 0;
      videos = videos.filter(function (v) {
        var d = v && dimsCache[v.vid];
        var pb = v && window.__dbxhProbe.cached(v);
        if ((d && d.state === 'bad') ||
            (pb && pb.state === 'bad' && (pb.src === 'hd' || pb.src === 'meta'))) {
          preSkip++;
          return false;
        }
        return true;
      });
      if (!videos.length) {
        btn.textContent = '所选素材均不合规';
        btn.classList.add('fail');
        setTimeout(function () {
          btn.classList.remove('fail');
          updateBatchButton();
        }, 2500);
        return;
      }
      btn.classList.add('busy');
      btn.disabled = true;
      btn.textContent = '检查尺寸…';
      window.__dbxhProbe.checkList(videos, { concurrency: 4, deadlineMs: 9000 }).then(function (ck) {
        ck = reconcileSkipped(ck);
        if (!ck.valid.length) {
          btn.classList.remove('busy');
          btn.textContent = '所选素材均不合规';
          btn.classList.add('fail');
          setTimeout(function () {
            btn.classList.remove('fail');
            updateBatchButton();
          }, 2500);
          return;
        }
        btn.textContent = '添加中…';
        chrome.runtime.sendMessage(
          { type: 'ADD_VIDEOS_MATERIAL', payload: { productId: currentProductId, videos: ck.valid } },
          function (res) {
            btn.classList.remove('busy');
            if (chrome.runtime.lastError || !res || !res.ok) {
              var emsg = (res && res.error) || '';
              btn.textContent = isComplianceError(emsg) ? '所选素材均不合规' : '失败，重试';
              btn.title = emsg;
              btn.classList.add('fail');
              setTimeout(function () {
                btn.classList.remove('fail');
                updateBatchButton();
              }, 1500);
              if (emsg) console.warn('[抖包选品·罗盘]', '批量添加素材失败', emsg);
              return;
            }
            var n = (res.data && res.data.count);
            if (n == null) n = ck.valid.length;
            var rejected = (res.data && res.data.rejected) || 0;
            var skippedAll = ck.skipped.length + preSkip + rejected;
            btn.textContent = '✓ 已添加 ' + n + ' 条' +
              (skippedAll ? '，跳过 ' + skippedAll + ' 条不合规' : '');
            btn.classList.add('done');
            selectedVids = {};
            syncCheckboxes();
            console.log('[抖包选品·罗盘]', '批量素材已添加', n, '条', '跳过不合规', skippedAll, '条');
            setTimeout(function () {
              btn.classList.remove('done');
              updateBatchButton();
            }, 3000);
          }
        );
      });
    });
    try {
      // 有表格卡片容器 → 追加到列表下方；旧结构 → 紧贴「短视频列表」标题右侧
      mountEl.appendChild(host);
    } catch (e) {
      /* ignore */
    }
  }

  // 按标题前 12 字定位标题元素（CSS 截断不改 textContent）
  // 定位视频行的「发布时间」元素（每行时间精确到分钟，基本唯一；标题常重复不可靠）
  // 返回 { el, used }：el 为发布时间所在元素，used 记入已占用集合防多个视频抢同一行
  function findAnchor(video, used) {
    var ts = Number(video && video.publishTime) || 0;
    if (ts > 0) {
      var d = new Date(ts * 1000);
      var mm = ('0' + (d.getMonth() + 1)).slice(-2);
      var dd = ('0' + d.getDate()).slice(-2);
      var hh = ('0' + d.getHours()).slice(-2);
      var mi = ('0' + d.getMinutes()).slice(-2);
      var needle = mm + '/' + dd + ' ' + hh + ':' + mi;
      try {
        var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
        var node;
        while ((node = walker.nextNode())) {
          var t = (node.textContent || '').trim();
          if (t.indexOf(needle) === -1) continue;
          var el = node.parentElement;
          if (!el || used.has(el)) continue;
          if (el.getBoundingClientRect().width <= 0) continue;
          used.add(el);
          return el;
        }
      } catch (e) {
        /* ignore */
      }
    }
    // 兜底：按完整标题完全相等匹配（前缀匹配会误中商品标题，故不用前缀）
    var title = String((video && video.title) || '').trim();
    if (title.length < 6) return null;
    try {
      var w2 = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
      var n2;
      while ((n2 = w2.nextNode())) {
        if ((n2.textContent || '').trim() !== title) continue;
        var el2 = n2.parentElement;
        if (!el2 || used.has(el2)) continue;
        if (el2.getBoundingClientRect().width <= 0) continue;
        used.add(el2);
        return el2;
      }
    } catch (e) {
      /* ignore */
    }
    return null;
  }

  function applyButtons() {
    // 详情页 URL 自带商品ID，先拿来用（避免等 flow_more 数据到了才渲染行内按钮）
    if (!currentProductId) currentProductId = pidFromUrl();
    if (!currentProductId) return;
    ensureBatchHost();
    // 详情页表格行：统一「下载 / 添加素材」按钮（原 compass-row-tools.js 已合并进来）
    var rowHandled = applyRowButtons();
    var vids = Object.keys(latestVideos);
    var pending = [];
    // 有「短视频信息」表格时：下载/添加素材只保留最后一列的行内按钮，
    // 不再按标题锚点四处注入（否则同一行会出现多套按钮）
    var tableMode = !!rowTable();
    for (var p = 0; p < vids.length; p++) {
      var pv = latestVideos[vids[p]];
      if (!pv || !pv.vid) continue;
      if (tableMode) {
        var tr = rowForVid(pv.vid);
        if (!tr || tr.querySelector('.dbxh-check-host')) continue;
        pending.push({ v: pv, needBtn: false, needCk: true, needDl: false });
        continue;
      }
      // 行内按钮已接管的视频：不再重复注入「添加素材/下载」，但勾选框必须保留（批量要用）
      var rowOwned = !!rowHandled[pv.vid];
      var needBtn = !rowOwned && !document.querySelector('.dbxh-material-host[data-vid="' + pv.vid + '"]');
      var needCk = !document.querySelector('.dbxh-check-host[data-vid="' + pv.vid + '"]');
      var needDl = !rowOwned && !document.querySelector('.dbxh-dl-host[data-vid="' + pv.vid + '"]');
      if (needBtn || needCk || needDl) pending.push({ v: pv, needBtn: needBtn, needCk: needCk, needDl: needDl });
    }
    if (!pending.length) {
      updateBatchButton();
      return; // 全部就位，跳过 DOM 遍历
    }
    var used = new WeakSet();
    for (var i = 0; i < pending.length; i++) {
      var v = pending[i].v;
      var anchor = tableMode ? null : findAnchor(v, used);
      var rowEl0 = tableMode ? rowForVid(v.vid) : (anchor ? null : rowForVid(v.vid));
      // 行内按钮接管的视频可能找不到时间/标题锚点，退回到表格行本身
      if (!anchor && !rowEl0) continue;

      // ① 选择框（发布时间前）
      if (pending[i].needCk) {
        var cHost = document.createElement('span');
        cHost.className = 'dbxh-check-host';
        cHost.setAttribute('data-vid', v.vid);
        cHost.style.cssText = 'display:inline-block;vertical-align:middle;margin-right:6px;line-height:0;';
        var cSr = cHost.attachShadow({ mode: 'open' });
        cSr.innerHTML =
          '<style>:host{all:initial}input{width:13px;height:13px;accent-color:#FF3D6E;cursor:pointer;' +
          'vertical-align:middle;margin:0}</style><input type="checkbox" />';
        var cb = cSr.querySelector('input');
        cb.checked = !!selectedVids[v.vid];
        (function (vid, checkbox) {
          checkbox.addEventListener('change', function () {
            if (checkbox.checked) selectedVids[vid] = 1;
            else delete selectedVids[vid];
            updateBatchButton();
          });
        })(v.vid, cb);
        try {
          if (anchor) {
            // checkbox 放进「发布时间」flex 行最前面（作为 flex 子元素，不挤占行外空间）
            var rowEl = anchor.parentElement || anchor;
            if (rowEl && rowEl.style && String(rowEl.style.display || '') .indexOf('flex') > -1) {
              rowEl.insertBefore(cHost, rowEl.firstChild);
            } else {
              rowEl.parentElement.insertBefore(cHost, rowEl);
            }
          } else if (rowEl0) {
            // 表格行：勾选框放在首列最前面（优先塞进首列的 flex 行）
            var cell = rowEl0.firstElementChild || rowEl0;
            var flexRow = cell.firstElementChild;
            var into = (flexRow && String(flexRow.getAttribute('style') || '').indexOf('flex') > -1) ? flexRow : cell;
            into.insertBefore(cHost, into.firstChild);
          }
        } catch (e) {
          /* ignore */
        }
      }

      // ② 单条「添加素材」按钮（发布时间右侧，留 8px 间距）
      if (pending[i].needBtn) {
        var host = document.createElement('span');
        host.className = 'dbxh-material-host';
        host.setAttribute('data-vid', v.vid);
        host.style.cssText = 'display:inline-block;vertical-align:middle;margin-left:8px;line-height:0;';
        var sr = host.attachShadow({ mode: 'open' });
        sr.innerHTML = '<style>' + MATERIAL_CSS + '</style><button>＋ 添加素材</button>';
        var btn = sr.querySelector('button');
        // 重扫后重建的按钮：这条视频之前已经添加成功过，直接显示已添加
        if (isAdded(v.vid)) {
          btn.textContent = '✓ 已添加';
          btn.classList.add('done');
        }
        (function (video, button) {
          button.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            if (button.classList.contains('done')) return;
            button.textContent = '检查尺寸…';
            button.disabled = true;
            button.classList.remove('fail');
            button.removeAttribute('data-bad');
            window.__dbxhProbe.checkVideo(video).then(function (r) {
              r = preferVerified(video, r);
              if (r && r.state === 'bad') {
                markBad(button, r);
                return; // 不合规：保持禁用，不进素材库
              }
              button.textContent = '添加中…';
              chrome.runtime.sendMessage(
                { type: 'ADD_VIDEO_MATERIAL', payload: { productId: currentProductId, video: video } },
                function (res) {
                  button.disabled = false;
                  if (chrome.runtime.lastError || !res) {
                    button.textContent = '失败，重试';
                    button.classList.add('fail');
                    return;
                  }
                  if (res.ok) {
                    button.textContent = '✓ 已添加';
                    button.classList.add('done');
                    rememberAdded(video.vid);
                    console.log('[抖包选品·罗盘]', '素材已添加', video.vid, (res.data && res.data.shareUrl) || '');
                  } else if (isComplianceError(res.error)) {
                    markBad(button, { state: 'bad', w: 0, h: 0, reason: res.error });
                    console.warn('[抖包选品·罗盘]', '素材被合规拦截', video.vid, res.error);
                  } else {
                    button.textContent = '失败，重试';
                    button.classList.add('fail');
                    console.warn('[抖包选品·罗盘]', '添加素材失败', res.error);
                  }
                }
              );
            });
          });
        })(v, btn);
        try {
          // 按钮插到「时间」元素之后（同一 flex 行的兄弟节点）→ 不挤压时间文本
          anchor.insertAdjacentElement('afterend', host);
          // 保证单行：发布时间/时间不换行，按钮不被压缩
          anchor.style.whiteSpace = 'nowrap';
          if (anchor.previousElementSibling) anchor.previousElementSibling.style.whiteSpace = 'nowrap';
          host.style.flexShrink = '0';
          host.style.whiteSpace = 'nowrap';
        } catch (e) {
          /* ignore */
        }
      }

      // ③ 「↓ 下载」按钮（服务端解析原画直链 → 浏览器下载）
      if (pending[i].needDl) {
        var dhost = document.createElement('span');
        dhost.className = 'dbxh-dl-host';
        dhost.setAttribute('data-vid', v.vid);
        dhost.style.cssText =
          'display:inline-block;vertical-align:middle;margin-left:6px;line-height:0;flex-shrink:0;';
        var dsr = dhost.attachShadow({ mode: 'open' });
        dsr.innerHTML = '<style>' + DOWNLOAD_CSS + '</style><button>↓ 下载</button>';
        var dbtn = dsr.querySelector('button');
        (function (video, button) {
          button.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            if (button.classList.contains('done') || button.disabled) return;
            button.textContent = '解析中…';
            button.disabled = true;
            button.classList.remove('fail');
            chrome.runtime.sendMessage(
              { type: 'PARSE_VIDEO', payload: { url: 'https://www.douyin.com/video/' + video.vid } },
              function (res) {
                if (chrome.runtime.lastError || !res || !res.ok) {
                  button.textContent = '解析失败';
                  button.classList.add('fail');
                  button.disabled = false;
                  return;
                }
                var d = (res && res.data) || {};
                chrome.runtime.sendMessage(
                  {
                    type: 'DOWNLOAD_URL',
                    payload: {
                      url: d.url,
                      vid: video.vid,
                      productId: currentProductId,
                      seq: Object.keys(latestVideos).indexOf(video.vid) + 1,
                      filename: d.title || video.title || video.vid
                    }
                  },
                  function (res2) {
                    if (chrome.runtime.lastError || !res2 || !res2.ok) {
                      button.textContent = '下载失败';
                      button.classList.add('fail');
                      button.disabled = false;
                      return;
                    }
                    button.textContent = '✓ 已下载';
                    button.classList.add('done');
                    console.log('[抖包选品·罗盘]', '视频已下载', video.vid);
                  }
                );
              }
            );
          });
        })(v, dbtn);
        try {
          var base = document.querySelector('.dbxh-material-host[data-vid="' + v.vid + '"]') || anchor;
          base.insertAdjacentElement('afterend', dhost);
        } catch (e) {
          /* ignore */
        }
      }
    }
    updateBatchButton();
  }

  /* ---------- 竞品详情页表格行：统一「下载 / 添加素材」 ----------
   * 原 compass-row-tools.js 合并到这里：与列表内按钮共用同一套样式与状态机，
   * 数据源 = 已采集视频（封面索引） + 密文 ref（点击时现场解析） + 行文本兜底。
   */
  var rowRefs = [];        // 只有密文 video_ref 的行
  var refCoverIndex = {};  // 封面地址/封面 hash -> ref 行
  var refVid = {};         // ref -> 已解析出的 vid
  var rowItems = [];       // [{ row, video, ref }] 表格行 → 视频，供播放器浮层导航
  var playerRowSig = '';   // 行集合签名，用于识别翻页并重置播放器序号
  var playerRowEls = [];   // 上一次的行元素，用于区分「翻页」和「同一页数据补齐」
  var dimsCache = {};      // vid -> 播放器真实宽高探测结果
  // vid -> 已成功添加素材。罗盘整行重渲染会把插件注入的按钮节点一起删掉，
  // 2s 重扫后又会插一个全新的「＋ 添加素材」，表现就是「点一次没反应、要再点一遍」。
  // 这里按 vid 记住成功结果（sessionStorage 兜住 SPA 重载），重扫注入时直接渲染成已添加。
  var addedCache = (function () {
    try {
      var o = JSON.parse(sessionStorage.getItem('dbxh_added_vids') || '{}');
      return (o && typeof o === 'object') ? o : {};
    } catch (e) { return {}; }
  })();
  function _addedKey(vid, pid) {
    var p = pid || currentProductId || pidFromUrl() || '';
    return p + ':' + vid;
  }
  function isAdded(vid, pid) {
    return !!(vid && addedCache[_addedKey(vid, pid)]);
  }
  function rememberAdded(vid, pid) {
    if (!vid) return;
    addedCache[_addedKey(vid, pid)] = 1;
    try {
      var keys = Object.keys(addedCache);
      if (keys.length > 800) {
        keys.slice(0, keys.length - 800).forEach(function (k) { delete addedCache[k]; });
      }
      sessionStorage.setItem('dbxh_added_vids', JSON.stringify(addedCache));
    } catch (e) { /* ignore */ }
  }
  var playerOverlay = null;
  var playerWatchTimer = null;
  var autoOpened = false;  // 本页是否已自动弹开播放器
  var currentRowIndex = -1;

  /* ---------- MAIN world 行数据桥（compass-inject.js 写入 <html data-dbxh-compass-rows>） ----------
   * 隔离世界读不到 React Fiber，只能靠封面/标题匹配行；标题互为前缀时容易把
   * 相邻视频的尺寸状态套错行。这里优先使用页面回传的真实 video_id / video_ref。
   */
  var bridgePlayer = null;   // 播放器当前视频的 base
  var bridgeByVid = {};      // vid -> base
  var bridgeLastT = 0;
  // 行元素 -> 视频ID / 密文 ref。存在隔离世界的 WeakMap 里而不是只写 DOM 属性：
  // 属性会被 React 重渲染抹掉，WeakMap 不会；行元素被替换时绑定自动失效（正是想要的效果）
  var bridgeRowIdByRow = new WeakMap();
  var bridgeRowRefByRow = new WeakMap();
  var bridgeRequestedRows = new WeakSet();  // 已主动请求过桥的行，避免无限轮询
  var bridgeRequestAt = 0;
  var bridgeSnapSig = '';    // 上一轮快照的视频集合签名，用来识别翻页
  // 抖音作品ID是 18~20 位纯数字；合集ID/达人抖音号/商品ID 长度不同，不能当视频ID用
  var AWEME_ID_RE = /^\d{18,20}$/;

  // 行上没拿到绑定时，让主世界立即重扫一次（代替干等轮询）
  function requestBridgeRows(force) {
    var now = Date.now();
    if (!force && now - bridgeRequestAt < 800) return;
    bridgeRequestAt = now;
    try { document.dispatchEvent(new CustomEvent('dbxh-compass-row-request')); } catch (e) { /* ignore */ }
  }

  function readBridgeRows(noRender) {
    var raw = null;
    try { raw = document.documentElement.getAttribute('data-dbxh-compass-rows'); } catch (e) { return; }
    if (!raw) return;
    var d = null;
    try { d = JSON.parse(raw); } catch (e) { return; }
    if (!d || !d.t || d.t === bridgeLastT) return;
    bridgeLastT = d.t;
    bridgePlayer = d.player || null;
    var els = document.querySelectorAll('tr[class*="table-row-level-0"]');
    var rows = d.rows || [];
    // ① 收快照：补 latestVideos，并记下本轮出现过的 vid/ref（识别翻页、判断旧绑定是否失效）
    var snapVids = {};
    for (var i = 0; i < rows.length; i++) {
      var entry = rows[i] || {};
      var b = entry.base || {};
      if (!b.video_id && !b.video_ref) continue;
      if (b.video_id) {
        bridgeByVid[b.video_id] = b;
        snapVids[b.video_id] = 1;
      }
      if (b.video_ref) snapVids['ref:' + b.video_ref] = 1;
      var vid = String(b.video_id || '');
      if (!AWEME_ID_RE.test(vid)) continue;
      var lv = latestVideos[vid];
      if (!lv) {
        latestVideos[vid] = {
          vid: vid,
          title: b.video_title || '',
          cover: b.video_image || '',
          author: b.author_name || '',
          publishTime: 0,
          videoUrl: b.video_url || '',
          duration: b.video_duration || 0,
          sizeBytes: 0
        };
      } else {
        if (!lv.title && b.video_title) lv.title = b.video_title;
        if (!lv.cover && b.video_image) lv.cover = b.video_image;
        if (!lv.author && b.author_name) lv.author = b.author_name;
        if (!lv.videoUrl && b.video_url) lv.videoUrl = b.video_url;
        if (!lv.duration && b.video_duration) lv.duration = b.video_duration;
      }
    }
    // ② 行绑定以「主世界同步写在行上的属性」为准（主世界读 Fiber 和写属性是同一时刻，
    //    不存在行序号错位）；再存进 WeakMap：React 抹掉属性到主世界下一次补写之间绑定仍然可用
    for (var wi = 0; wi < els.length; wi++) {
      var we = els[wi];
      var wv = we.getAttribute('data-dbxh-vid');
      if (wv && AWEME_ID_RE.test(wv)) bridgeRowIdByRow.set(we, wv);
      var wr = we.getAttribute('data-dbxh-ref');
      if (wr) bridgeRowRefByRow.set(we, wr);
    }
    // ③ 翻页（本轮视频集合变了）：清掉行上不属于本轮视频的旧绑定，
    //    否则上一页那条（可能已加过素材）会被当成这一行的视频
    var snapSig = Object.keys(snapVids).sort().join(',');
    if (bridgeSnapSig && snapSig && snapSig !== bridgeSnapSig) {
      // 这一页的视频集合换了：清掉不属于本轮视频的旧绑定
      for (var ci = 0; ci < els.length; ci++) {
        var ce = els[ci];
        var cv = ce.getAttribute('data-dbxh-vid');
        if (cv && !snapVids[cv]) {
          ce.removeAttribute('data-dbxh-vid');
          bridgeRowIdByRow.delete(ce);
        }
        var cr = ce.getAttribute('data-dbxh-ref');
        if (cr && !snapVids['ref:' + cr]) {
          ce.removeAttribute('data-dbxh-ref');
          bridgeRowRefByRow.delete(ce);
        }
      }
    }
    if (snapSig) bridgeSnapSig = snapSig;
    if (!noRender) {
      try { scheduleTag(); } catch (e) { /* ignore */ }
    }
  }

  document.addEventListener('dbxh-compass-rows', function () { readBridgeRows(); });
  setInterval(function () { readBridgeRows(); }, 600);

  function pidFromUrl() {
    var m = location.search.match(/[?&]product_id=(\d{10,25})/);
    return m ? m[1] : '';
  }

  function normUrl(u) {
    return String(u || '').split('?')[0].replace(/^https?:\/\//, '');
  }

  function coverToken(u) {
    var m = normUrl(u).match(/\/tos-cn-[^\/]+\/([^~?]+)/);
    return m ? m[1] : '';
  }

  function sendBg(type, payload) {
    return new Promise(function (resolve, reject) {
      try {
        chrome.runtime.sendMessage({ type: type, payload: payload || {} }, function (res) {
          var err = chrome.runtime.lastError;
          if (err) { reject(new Error(err.message)); return; }
          if (!res) { reject(new Error('插件后台未启动')); return; }
          if (!res.ok) { reject(new Error(res.error || '请求失败')); return; }
          resolve(res.data);
        });
      } catch (e) { reject(e); }
    });
  }

  function videoArray() {
    var out = [];
    for (var k in latestVideos) {
      if (Object.prototype.hasOwnProperty.call(latestVideos, k)) out.push(latestVideos[k]);
    }
    return out;
  }

  function buildCoverIndex() {
    var idx = {};
    videoArray().forEach(function (v) {
      if (!v || !v.vid) return;
      [v.cover_origin, v.cover].forEach(function (u) {
        var k = normUrl(u);
        if (k) idx[k] = v;
        var t = coverToken(u);
        if (t) idx[t] = v;
      });
    });
    return idx;
  }

  function indexRefRows(rows) {
    var added = [];
    (rows || []).forEach(function (r) {
      if (!r || !r.ref) return;
      var item = null;
      for (var i = 0; i < rowRefs.length; i++) {
        if (rowRefs[i].ref === r.ref) { item = rowRefs[i]; break; }
      }
      if (item) {
        if (!item.title && r.title) item.title = r.title;
        if (!item.cover && r.cover) item.cover = r.cover;
        if (!item.author && r.author) item.author = r.author;
        if (!item.publishTime && r.publishTime) item.publishTime = r.publishTime;
      } else {
        rowRefs.push(r);
        item = r;
        added.push(r);
      }
      var k = normUrl(item.cover);
      if (k) refCoverIndex[k] = item;
      var t = coverToken(item.cover);
      if (t) refCoverIndex[t] = item;
    });
    if (added.length) {
      // ref 行也能参与违规达人打标（复用统一名单）
      checkAuthors(added.map(function (r) { return { author: String(r.author || '').trim() }; }));
    }
  }

  function rowVideoFor(row, coverIndex, usedVids) {
    // 行 → 视频的匹配可信度：bridge/cover/title 视为确认，fuzzy 只用来挂按钮、不套已添加状态
    row.__dbxhConf = '';
    // 页面 React Fiber 回传的行视频 ID 最准（封面是签名地址、标题又会互相前缀）。
    // 属性优先（是主世界最近一次写的），React 抹掉属性后回退到 WeakMap 里的绑定
    var attrVid = row.getAttribute('data-dbxh-vid');
    var bridgeVid = (attrVid && AWEME_ID_RE.test(attrVid)) ? attrVid : bridgeRowIdByRow.get(row);
    if (bridgeVid && AWEME_ID_RE.test(bridgeVid) && (!usedVids || !usedVids[bridgeVid])) {
      var bv = latestVideos[bridgeVid];
      if (!bv) {
        var b = bridgeByVid[bridgeVid] || {};
        bv = {
          vid: bridgeVid,
          title: b.video_title || '',
          cover: b.video_image || '',
          author: b.author_name || '',
          publishTime: 0,
          videoUrl: b.video_url || '',
          duration: b.video_duration || 0,
          sizeBytes: 0
        };
        latestVideos[bridgeVid] = bv;
      }
      row.__dbxhConf = 'bridge';
      return bv;
    }
    var img = row.querySelector('img');
    if (img) {
      var src = img.getAttribute('src') || img.src || '';
      var hit = coverIndex[normUrl(src)] || coverIndex[coverToken(src)];
      if (hit) {
        row.__dbxhConf = 'cover';
        return hit;
      }
    }
    // 封面地址对不上（签名/镜像/尺寸变体）时，退回「标题 + 达人」文本匹配
    var text = (row.innerText || '').replace(/\s+/g, '');
    if (!text) return null;
    // 行内文本节点（标题列），CSS 截断不改 textContent
    var cells = [];
    try {
      var tw = document.createTreeWalker(row, NodeFilter.SHOW_TEXT, null);
      var tn;
      while ((tn = tw.nextNode())) {
        var ct = String(tn.textContent || '').replace(/\s+/g, '');
        if (ct.length >= 8) cells.push(ct);
      }
    } catch (e) { /* ignore */ }
    var best = null;
    var bestLen = 0;
    var exact = null;
    var list = videoArray();
    for (var i = 0; i < list.length; i++) {
      if (usedVids && usedVids[list[i].vid]) continue;
      var title = String(list[i].title || '').replace(/\s+/g, '');
      if (title.length < 8) continue;
      var author = String(list[i].author || '').replace(/\s+/g, '');
      if (author && text.indexOf(author) === -1) continue;
      // ① 标题与行内某个文本节点完全相等：最可靠
      if (!exact && cells.indexOf(title) !== -1) { exact = list[i]; continue; }
      // ② 包含匹配只能算兜底（行内没有完整标题时）。同一商品的视频标题常互为前缀，
      // 翻到第二页时上一页的视频还留在 latestVideos 里，容易把上一页那条套到这一行，
      // 所以这种匹配不当作「确认」，也不允许套用「✓ 已添加」状态
      if (title.length <= bestLen) continue;
      if (text.indexOf(title) === -1) continue;
      best = list[i];
      bestLen = title.length;
    }
    if (exact) { row.__dbxhConf = 'title'; return exact; }
    if (best) { row.__dbxhConf = 'fuzzy'; return best; }
    return null;
  }

  function rowRefFor(row, usedRefs) {
    // 同 rowVideoFor：属性优先（主世界最近一次写的），被 React 抹掉后退回 WeakMap
    var bridgeRef = row.getAttribute('data-dbxh-ref') || bridgeRowRefByRow.get(row);
    if (bridgeRef && (!usedRefs || !usedRefs[bridgeRef])) {
      for (var bi = 0; bi < rowRefs.length; bi++) {
        if (rowRefs[bi].ref === bridgeRef) return rowRefs[bi];
      }
    }
    var img = row.querySelector('img');
    if (img) {
      var src = img.getAttribute('src') || img.src || '';
      var hit = refCoverIndex[normUrl(src)] || refCoverIndex[coverToken(src)];
      if (hit) return hit;
    }
    var text = (row.innerText || '').replace(/\s+/g, '');
    if (!text) return null;
    var best = null;
    var bestLen = 0;
    for (var i = 0; i < rowRefs.length; i++) {
      if (usedRefs && usedRefs[rowRefs[i].ref]) continue;
      var title = String(rowRefs[i].title || '').replace(/\s+/g, '');
      if (title.length < 8 || title.length <= bestLen) continue;
      if (text.indexOf(title) === -1) continue;
      var author = String(rowRefs[i].author || '').replace(/\s+/g, '');
      if (author && text.indexOf(author) === -1) continue;
      best = rowRefs[i];
      bestLen = title.length;
    }
    return best;
  }

  // 现场解析：MAIN world 用页面自己的 entity_by_ref 换真实 vid
  function resolveRefVideo(rr) {
    if (rr.vid) return Promise.resolve(rr.vid);
    if (refVid[rr.ref]) return Promise.resolve(refVid[rr.ref]);
    return new Promise(function (resolve, reject) {
      var reqId = 'rr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      var timer = setTimeout(function () { cleanup(); reject(new Error('解析超时')); }, 20000);
      function cleanup() {
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
      }
      function onMsg(e) {
        var d = e.data;
        if (!d || !d.__dbxh || d.type !== 'COMPASS_REF_RESULT' || d.reqId !== reqId) return;
        cleanup();
        if (d.vid) {
          refVid[rr.ref] = String(d.vid);
          rr.vid = String(d.vid);
          resolve(rr.vid);
        } else {
          reject(new Error('平台未返回视频ID'));
        }
      }
      window.addEventListener('message', onMsg);
      window.postMessage({ __dbxh: true, type: 'COMPASS_RESOLVE_REF', ref: rr.ref, reqId: reqId }, '*');
    });
  }

  function adoptedVideo(vid, rr) {
    var v = {
      vid: vid,
      title: rr.title || '',
      cover: rr.cover || '',
      author: rr.author || '',
      publishTime: rr.publishTime || 0
    };
    latestVideos[vid] = v;
    return v;
  }

  function markBad(button, r) {
    if (!button || button.classList.contains('done')) return;
    button.setAttribute('data-bad', '1');
    button.textContent = window.__dbxhProbe.label(r);
    button.title = r.reason || '';
    button.classList.remove('ok');
    button.classList.add('fail');
    button.disabled = true;
  }

  // 撤销误判：直链探测可能是低清变体，播放器实测合规后要能把「不合规」恢复成可点
  function unmarkBad(button) {
    if (!button || button.classList.contains('done') || button.classList.contains('busy')) return;
    if (button.getAttribute('data-bad') !== '1') return;
    button.removeAttribute('data-bad');
    button.classList.remove('fail');
    button.textContent = '＋ 添加素材';
    button.title = '';
    button.disabled = false;
  }

  function clearBadForVid(vid) {
    vid = String(vid || '');
    if (!vid) return;
    // 原画直链/元数据已判定不合规：播放器（转码流）实测合规不能撤销禁用
    var pb = window.__dbxhProbe.cached({ vid: vid });
    if (pb && pb.state === 'bad' && (pb.src === 'hd' || pb.src === 'meta')) return;
    var hosts = document.querySelectorAll('.dbxh-material-host[data-vid="' + vid + '"]');
    for (var i = 0; i < hosts.length; i++) {
      var sr = hosts[i].shadowRoot;
      unmarkBad(sr && sr.querySelector('button'));
    }
  }

  // 直链探测进行中/返回后，播放器已实测合规的结论优先，避免被低清变体翻案；
  // 但 hd_url 原画直链 / 元数据的判定与 relay 实际下载一致，不能被播放器转码流推翻
  function preferVerified(video, r) {
    if (!r || r.state !== 'bad') return r;
    if (r.src === 'hd' || r.src === 'meta') return r;
    var vid = video && video.vid;
    var d = vid ? dimsCache[vid] : null;
    return (d && d.verified && d.state === 'ok') ? d : r;
  }

  // 批量结果里，播放器已实测合规的视频不应当作「不合规」跳过
  function reconcileSkipped(ck) {
    if (!ck || !ck.skipped || !ck.skipped.length) return ck;
    var keep = [];
    for (var i = 0; i < ck.skipped.length; i++) {
      var s = ck.skipped[i];
      var d = s && s.video && dimsCache[s.video.vid];
      if (s && s.src !== 'hd' && s.src !== 'meta' && d && d.verified && d.state === 'ok') {
        ck.valid.push(s.video);
      } else keep.push(s);
    }
    ck.skipped = keep;
    return ck;
  }

  function isComplianceError(msg) {
    return /不合规|素材不合规|已被千川拒收|作品不可用/.test(String(msg || ''));
  }

  // 统一的「添加素材」动作：有 vid 直接加，只有密文 ref 则先解析
  function bindMaterial(button, target) {
    try {
      if (target.video) {
        var vid0 = target.video.vid;
        var vd = dimsCache[vid0];
        var pb = window.__dbxhProbe.cached(target.video);
        // 原画/元数据判定优先；其次是播放器实测；再次是转码直链探测
        var cachedBad = null;
        if (pb && pb.state === 'bad' && (pb.src === 'hd' || pb.src === 'meta')) cachedBad = pb;
        else if (vd && vd.state === 'bad') cachedBad = vd;
        else if (!(vd && vd.verified && vd.state === 'ok') && pb && pb.state === 'bad') cachedBad = pb;
        if (cachedBad) markBad(button, cachedBad);
      }
    } catch (e) { /* ignore */ }

    button.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (button.disabled || button.classList.contains('done')) return;
      var pid = currentProductId || pidFromUrl();
      if (!pid) return;
      // 播放器已经量出真实宽高且不合规：直接拦下，不再请求
      var known = target.video ? dimsCache[target.video.vid] : null;
      if (known && known.state === 'bad') { markBad(button, known); return; }
      var pb0 = target.video ? window.__dbxhProbe.cached(target.video) : null;
      if (pb0 && pb0.state === 'bad' && (pb0.src === 'hd' || pb0.src === 'meta')) {
        markBad(button, pb0);
        return;
      }
      button.removeAttribute('data-bad');
      button.classList.remove('fail');
      button.disabled = true;
      Promise.resolve()
        .then(function () {
          if (target.video) return target.video;
          button.textContent = '解析ID…';
          return resolveRefVideo(target.ref).then(function (vid) { return adoptedVideo(vid, target.ref); });
        })
        .then(function (video) {
          var d = dimsCache[video.vid];
          if (d && d.state === 'bad') { markBad(button, d); return null; }
          var pb1 = window.__dbxhProbe.cached(video);
          if (pb1 && pb1.state === 'bad' && (pb1.src === 'hd' || pb1.src === 'meta')) {
            markBad(button, pb1);
            return null;
          }
          button.textContent = '检查尺寸…';
          // 播放器已实测过这一条且合规：不再用直链复核，避免低清变体把结论翻回「不合规」
          var verifiedOk = !!(d && d.verified && d.state === 'ok');
          var check = verifiedOk ? Promise.resolve({ state: 'ok', verified: true })
            : window.__dbxhProbe.checkVideo(video);
          return check.then(function (r) {
            r = preferVerified(video, r);
            if (r && r.state === 'bad') { markBad(button, r); return null; }
            button.textContent = '添加中…';
            return sendBg('ADD_VIDEO_MATERIAL', { productId: pid, video: video }).then(function () {
              button.textContent = '✓ 已添加';
              button.classList.add('done');
              button.disabled = false;
              rememberAdded(video.vid);
            });
          });
        })
        .catch(function (err) {
          var msg = (err && err.message) || '';
          if (isComplianceError(msg)) {
            markBad(button, { state: 'bad', w: 0, h: 0, reason: msg });
            console.warn(TAG, '添加素材被合规拦截', msg);
            return;
          }
          button.textContent = '失败，重试';
          button.classList.add('fail');
          button.disabled = false;
          console.warn(TAG, '添加素材失败', msg);
        });
    });
  }

  // 只过滤明显无效的地址：抖音冷 CDN 直链可能只有约 140 字符且不带查询参数
  function usablePlayUrl(u) {
    return typeof u === 'string' && /^https?:\/\//i.test(u) && u.length >= 30;
  }

  function bindDownload(button, target) {
    button.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (button.disabled || button.classList.contains('done')) return;
      var pid = currentProductId || pidFromUrl();
      button.disabled = true;
      button.classList.remove('fail');
      button.textContent = '解析中…';
      Promise.resolve()
        .then(function () {
          if (target.video) return target.video.vid;
          return resolveRefVideo(target.ref);
        })
        .then(function (vid) {
          return sendBg('RESOLVE_PLAY_URL', { vid: vid }).then(
            function (d) { return { url: (d && d.url) || '' }; },
            function (err) { return { url: '', error: (err && err.message) || '解析失败' }; }
          ).then(function (d) {
            // 解析失败/空直链：退回采集时保存的直链
            var saved = target.video && usablePlayUrl(target.video.videoUrl) ? target.video.videoUrl : '';
            var url = usablePlayUrl(d.url) ? d.url : saved;
            if (!url) throw new Error(d.error || '无直链');
            return sendBg('DOWNLOAD_URL', {
              url: url,
              vid: vid,
              productId: pid,
              filename: String((target.video && target.video.title) || (target.ref && target.ref.title) || vid).slice(0, 60)
            });
          });
        })
        .then(function () {
          button.textContent = '✓ 已下载';
          button.classList.add('done');
          button.disabled = false;
        })
        .catch(function (err) {
          var reason = (err && err.message) || '下载失败';
          button.textContent = '下载失败';
          button.title = String(reason).slice(0, 120);
          button.classList.add('fail');
          button.disabled = false;
          console.warn(TAG, '下载失败', reason);
        });
    });
  }

  // 行内工具按钮挂在第二列（用户支付金额）里
  function rowToolCell(row) {
    return row.children[1] || row.lastElementChild;
  }

  function makeRowBar(row, target) {
    var wrap = document.createElement('div');
    wrap.className = 'dbxh-row-tools';
    wrap.setAttribute('data-dbxh-row', '1');
    wrap.setAttribute('data-dbxh-conf', row.__dbxhConf || '');
    wrap.style.cssText = 'display:flex;gap:6px;align-items:center;justify-content:flex-end;margin-top:4px;';

    var dhost = document.createElement('span');
    dhost.style.cssText = 'display:inline-block;line-height:0;';
    var dsr = dhost.attachShadow({ mode: 'open' });
    dsr.innerHTML = '<style>' + DOWNLOAD_CSS + '</style><button>↓ 下载</button>';
    bindDownload(dsr.querySelector('button'), target);

    var mhost = document.createElement('span');
    mhost.className = 'dbxh-material-host';
    if (target.video) mhost.setAttribute('data-vid', target.video.vid);
    else mhost.setAttribute('data-ref', target.ref.ref);
    mhost.style.cssText = 'display:inline-block;line-height:0;';
    var msr = mhost.attachShadow({ mode: 'open' });
    msr.innerHTML = '<style>' + MATERIAL_CSS + '</style><button>＋ 添加素材</button>';
    var mbtn = msr.querySelector('button');
    // 只靠「标题包含」兜底匹配到的行不套用已添加状态：翻页后容易对上上一页那条视频
    if (target.video && isAdded(target.video.vid) && row.__dbxhConf !== 'fuzzy') {
      mbtn.textContent = '✓ 已添加';
      mbtn.classList.add('done');
    }
    bindMaterial(mbtn, target);

    wrap.appendChild(dhost);
    wrap.appendChild(mhost);
    try { rowToolCell(row).appendChild(wrap); } catch (e) { /* ignore */ }
    return wrap;
  }

  function rowTable() {
    var tables = document.querySelectorAll('table');
    for (var i = 0; i < tables.length; i++) {
      if ((tables[i].innerText || '').indexOf('短视频信息') !== -1) return tables[i];
    }
    return null;
  }

  function rowForVid(vid) {
    for (var i = 0; i < rowItems.length; i++) {
      var it = rowItems[i];
      if (it && it.video && it.video.vid === vid) return it.row;
    }
    return null;
  }

  // 返回 {vid:1}：已由表格行按钮接管的视频，列表内不再重复注入
  function applyRowButtons() {
    var handled = {};
    var table = rowTable();
    if (!table) return handled;
    var coverIndex = buildCoverIndex();
    var rows = table.querySelectorAll('tbody tr');
    rowItems = [];
    // 同一视频/ref 只归属一行：标题互为前缀（如「…狗笼」和「…狗笼冬款」）时避免都匹配到第一条
    var usedVids = {};
    var usedRefs = {};
    var needBridge = false;
    for (var i = 0; i < rows.length; i++) {
      try {
      var row = rows[i];
      if (!row || !row.lastElementChild) continue;
      // 跳过 rc-table 的隐藏测量行，避免 rowItems 序号错位
      if (row.getAttribute('aria-hidden') === 'true' || String(row.className || '').indexOf('measure') !== -1) continue;
      // 这一行还没拿到绑定：向主世界要一次行数据（每行只请求一次，避免轮询风暴）
      if (!bridgeRowIdByRow.get(row) && !bridgeRowRefByRow.get(row) && !bridgeRequestedRows.has(row)) {
        bridgeRequestedRows.add(row);
        needBridge = true;
      }
      var target = rowVideoFor(row, coverIndex, usedVids);
      var rr = target ? null : rowRefFor(row, usedRefs);
      if (target) {
        handled[target.vid] = 1;
        usedVids[target.vid] = 1;
      }
      if (rr) usedRefs[rr.ref] = 1;
      // 保留 DOM 顺序，播放器「上一个/下一个」按这个顺序走
      rowItems.push({ row: row, video: target || null, ref: rr || null });
      var existing = row.querySelector('.dbxh-row-tools');
      if (existing) {
        var isPh = existing.getAttribute('data-ph') === '1';
        var hasRefBtn = !!existing.querySelector('.dbxh-material-host[data-ref]');
        // 行匹配到的视频变了（同标题/同达人兜底匹配误中）→ 重建按钮，避免按钮挂着别的 vid
        var mh = existing.querySelector('.dbxh-material-host');
        var mhVid = (mh && mh.getAttribute('data-vid')) || '';
        // 这一行现在没匹配到视频时也要判 stale：翻页后行被复用，
        // 旧按钮会一直挂着上一页那条视频的「✓ 已添加」
        var staleVid = !!(mhVid && (!target || mhVid !== target.vid));
        // 匹配可信度从「确认」掉到「标题包含兜底」，且按钮当前是「✓ 已添加」时重建，
        // 否则行里还挂着上一轮按确认状态渲染出来的已添加
        var mhConf = existing.getAttribute('data-dbxh-conf') || '';
        var mhBtn = mh && mh.shadowRoot && mh.shadowRoot.querySelector('button');
        var shownDone = !!(mhBtn && mhBtn.classList.contains('done'));
        var staleConf = !!(mhVid && target && mhVid === target.vid && shownDone &&
          mhConf && row.__dbxhConf === 'fuzzy' && mhConf !== 'fuzzy');
        // 占位/密文按钮 → 数据到位后升级成真按钮
        var drop = target ? (isPh || hasRefBtn || staleVid || staleConf)
          : (rr ? (isPh || staleVid) : !isPh);
        if (drop) {
          try { existing.remove(); } catch (e) { /* ignore */ }
          existing = null;
        }
      }
      if (existing) continue;

      if (target) { makeRowBar(row, { video: target }); continue; }
      if (rr) { makeRowBar(row, { ref: rr }); continue; }

      // 平台没给 video_id（对方关闭竞对详情）→ 占位说明，不重复刷
      var bar = document.createElement('div');
      bar.className = 'dbxh-row-tools';
      bar.setAttribute('data-ph', '1');
      bar.style.cssText = 'display:flex;justify-content:flex-end;margin-top:4px;';
      var tip = document.createElement('span');
      tip.textContent = '无视频ID';
      tip.title = '罗盘未返回该视频的 video_id（对方关闭了竞对详情），无法下载/添加素材';
      tip.style.cssText = 'font-size:11px;color:#b0b6bf;border:1px dashed #e2e6ee;border-radius:999px;padding:1px 8px';
      bar.appendChild(tip);
      rowToolCell(row).appendChild(bar);
      } catch (e) {
        // 单行异常不能拖垮整张表（曾因字段笔误导致行集合只剩 1 条、播放器停在 1/1）
        if (!window.__dbxhRowBtnErr) {
          window.__dbxhRowBtnErr = 1;
          console.warn(TAG, '行按钮渲染异常', e);
        }
      }
    }
    // 有行没拿到绑定：立即请主世界重扫一次（主世界回传后会再触发一轮渲染）
    if (needBridge) requestBridgeRows(true);
    // 翻页后整组行会重建：重置播放器定位，避免沿用上一页的序号导致上下按钮失效
    var sig = rowItems.map(function (it) {
      return it.video ? it.video.vid : (it.ref ? it.ref.ref : '');
    }).join('|') + '#' + rowItems.length;
    // 同一页只是数据补齐（占位/密文升级成真实视频）时行元素不变，保留当前序号；
    // 只有整组行被换掉（翻页）才重置，避免播放器刚打开就被打回 0/N
    var nowEls = rowItems.map(function (it) { return it.row; });
    var samePage = nowEls.length === playerRowEls.length;
    if (samePage) {
      for (var ri = 0; ri < nowEls.length; ri++) {
        if (nowEls[ri] !== playerRowEls[ri]) { samePage = false; break; }
      }
    }
    if (playerRowSig && sig !== playerRowSig && !samePage) {
      currentRowIndex = -1;
      manualRowEl = null;
      // 翻页：等这一页行数据就绪后，让播放器从第一条视频开始播
      markPageFlip();
    }
    playerRowEls = nowEls;
    playerRowSig = sig;
    return handled;
  }

  /* ---------- 罗盘播放器浮层：下载 / 添加素材 / 上一个 / 下一个 ---------- */
  var playerOpenedAt = 0;
  var manualRowEl = null;   // 用户手动点过的行，标题重复时以它为准
  var lastPlayerDimsSig = '';   // 上一次读到的「视频ID+宽高」
  var lastPlayerDimsCount = 0;  // 连续相同次数：切换视频时豁免旧尺寸残留

  var PLAYER_CSS = ''
    + ':host{all:initial}'
    + '.wrap{display:flex;flex-direction:column;align-items:center;gap:5px;padding:5px 6px;border-radius:14px;'
    + 'background:rgba(15,18,25,.58);backdrop-filter:blur(6px);box-shadow:0 4px 14px rgba(0,0,0,.3);'
    + 'font:12px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;white-space:nowrap}'
    + '.line{display:flex;align-items:center;justify-content:center;gap:4px}'
    + '.r1{display:flex;align-items:center;gap:4px}'
    + '.au{display:none;align-items:center;gap:3px;max-width:110px;overflow:hidden}'
    + '.au.on{display:flex}'
    + '.au .nm{color:#fff;font-size:11px;max-width:72px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.95}'
    + '.au .bad{display:none;font-size:10px;font-weight:700;color:#fff;background:#f53f3f;border-radius:8px;'
    + 'padding:1px 5px;line-height:14px;flex-shrink:0}'
    + '.au.risk .bad{display:inline-block}'
    + '.r1.add{margin-left:2px;padding-left:5px;border-left:1px solid rgba(255,255,255,.22)}'
    + '.r1 button{border:0;border-radius:13px;padding:4px 8px;cursor:pointer;font-size:12px;font-weight:600;'
    + 'color:#fff;letter-spacing:.2px;background:linear-gradient(135deg,#1966FF,#4d8cff);'
    + 'box-shadow:0 2px 6px rgba(25,102,255,.35);transition:transform .12s ease,opacity .12s ease}'
    + '.r1 button:hover{transform:translateY(-1px)}'
    + '.r1 button:active{transform:translateY(0)}'
    + '.r1 button.dl{background:linear-gradient(135deg,#7a5af8,#9f7aea);box-shadow:0 2px 6px rgba(122,90,248,.35)}'
    + '.r1 button.bak{background:linear-gradient(135deg,#5b6472,#8a94a6);box-shadow:0 2px 6px rgba(91,100,114,.3)}'
    + '.r1 button:disabled{opacity:.5;cursor:default;box-shadow:none;transform:none}'
    + '.r1 button.done{background:linear-gradient(135deg,#00a870,#2fc98a);box-shadow:0 2px 6px rgba(0,168,112,.3)}'
    + '.r1 button.fail{background:linear-gradient(135deg,#f53f3f,#ff7a7a);box-shadow:0 2px 6px rgba(245,63,63,.3)}'
    + '.r1 button.ok:after{content:"";display:inline-block;width:6px;height:6px;margin-left:5px;'
    + 'border-radius:50%;background:#8affc1;vertical-align:middle}'
    + '.nav{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;'
    + 'padding-top:4px;border-top:1px solid rgba(255,255,255,.14)}'
    + '.nav button{all:unset;cursor:pointer;color:#fff;font-size:11px;font-weight:600;line-height:1;'
    + 'padding:4px 12px;border-radius:11px;background:rgba(255,255,255,.16);transition:background .12s ease}'
    + '.nav button:hover{background:rgba(255,255,255,.28)}'
    + '.nav button:disabled{opacity:.35;cursor:default;background:transparent}'
    + '.idx{font-size:11px;min-width:34px;text-align:center;color:#fff;opacity:.95;'
    + 'font-variant-numeric:tabular-nums}';

  function applyShadowCSS(sr, css) {
    try {
      var sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      sr.adoptedStyleSheets = [sheet];
      return true;
    } catch (e) {
      return false;
    }
  }

  function playerRoot() {
    return document.querySelector('[class*="dorami-video-mask"]') ||
      document.querySelector('[class*="dorami-video-wrapper"]') ||
      document.querySelector('[class*="dorami-video-player-container"]') ||
      document.querySelector('[class*="dorami-video-container"]');
  }

  function playerVideos() {
    var root = playerRoot();
    if (!root) return [];
    return Array.prototype.slice.call(root.querySelectorAll('video'));
  }

  function playerVisible(root) {
    if (!root) return false;
    try { return root.getClientRects().length > 0; } catch (e) { return false; }
  }

  // 播放器 DOM 里可能同时挂着隐藏预览/预加载的 video，取面积最大的那个主播放器
  function activePlayerVideo(root) {
    root = root || playerRoot();
    if (!root) return null;
    var list = root.querySelectorAll('video');
    var best = null, bestArea = -1;
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      var w = Number(el.videoWidth || 0), h = Number(el.videoHeight || 0);
      if (!w || !h) continue;
      var r;
      try { r = el.getBoundingClientRect(); } catch (e) { r = null; }
      var area = r ? Math.max(1, r.width | 0) * Math.max(1, r.height | 0) : 1;
      if (area > bestArea) { best = el; bestArea = area; }
    }
    return best || root.querySelector('video');
  }

  // 播放器里拿到的是真实宽高，比直链探测可靠（罗盘接口通常不给直链）
  function playerDims() {
    try {
      var v = activePlayerVideo();
      var d = v ? window.__dbxhProbe.fromVideoElement(v) : null;
      return d ? { width: d.width, height: d.height } : null;
    } catch (e) {
      return null;
    }
  }

  // 把播放器量出的不合规结果同步到对应表格行的「添加素材」按钮
  function markMaterialByVid(vid, r) {
    if (!vid || !r || r.state !== 'bad') return;
    r.verified = true;
    dimsCache[vid] = r;
    var hosts = document.querySelectorAll('.dbxh-material-host[data-vid="' + vid + '"]');
    for (var i = 0; i < hosts.length; i++) {
      var btn = hosts[i].shadowRoot && hosts[i].shadowRoot.querySelector('button');
      if (btn) markBad(btn, r);
    }
    if (hosts.length) return;
    // 兜底：行内按钮的 data-vid 可能与行数据不一致（历史误匹配），按 vid 找到所属行直接标红
    for (var j = 0; j < rowItems.length; j++) {
      var it = rowItems[j];
      if (!it || !it.video || it.video.vid !== vid) continue;
      var mh = it.row.querySelector('.dbxh-material-host');
      var b = mh && mh.shadowRoot && mh.shadowRoot.querySelector('button');
      if (b) { markBad(b, r); break; }
    }
  }

  // 播放器实测结果落库：合规要能覆盖直链探测的误判，不合规也只对确认在播的视频生效
  function applyPlayerDims(vid, dims) {
    var r;
    try { r = window.__dbxhProbe.classify(dims.width, dims.height); } catch (e) { return; }
    if (!r || (r.state !== 'ok' && r.state !== 'bad')) return;
    r.verified = true;
    var prev = dimsCache[vid];
    // 同一结论不重复改 DOM
    if (prev && prev.state === r.state && prev.w === r.w && prev.h === r.h) return;
    if (r.state === 'ok') {
      try { window.__dbxhProbe.remember(vid, r); } catch (e2) { /* ignore */ }
      dimsCache[vid] = r;
      if (!prev || prev.state !== 'ok') clearBadForVid(vid);
    } else {
      dimsCache[vid] = r;
      markMaterialByVid(vid, r);
    }
  }

  // 自动播放：先尝试有声播放，被浏览器拦截则降级静音播放
  function ensurePlaying() {
    playerVideos().forEach(function (v) {
      try {
        if (v.muted) v.muted = false;
        if (!v.volume) v.volume = 1;
        if (v.paused) {
          var p = v.play();
          if (p && p.catch) {
            p.catch(function () {
              try { v.muted = true; v.play(); } catch (e) { /* ignore */ }
            });
          }
        }
      } catch (e) { /* ignore */ }
    });
  }

  var autoClicking = false;   // 插件自己触发的封面点击，避免当成用户手动操作

  function clickRowCover(i) {
    var item = rowItems[i];
    if (!item || !item.row) return false;
    var el = item.row.querySelector('[class*="sp-img-default"]') || item.row.querySelector('img');
    if (!el) return false;
    // 封面外层那个 cursor:pointer 的 div 才是打开播放器的入口
    var clickable = el.closest('[style*="cursor: pointer"]') || el;
    currentRowIndex = i;
    autoClicking = true;
    try { clickable.click(); } catch (e) { autoClicking = false; return false; }
    autoClicking = false;
    return true;
  }

  /* 翻页后播放器停在上一页那条视频上 → 主动切到这一页的第一条 */
  var pageFlipAt = 0;          // 最近一次翻页时间
  var firstRowLeft = 0;        // 还剩几次「切到第一条」的尝试
  var lastFirstRowClickAt = 0;

  function markPageFlip() {
    // 同一页数据分批到达也会让签名变：3 秒内合并成一次，避免反复把播放器拉回第一条
    if (firstRowLeft && pageFlipAt && Date.now() - pageFlipAt < 3000) return;
    pageFlipAt = Date.now();
    firstRowLeft = 4;
    lastAutoClickAt = 0;
    // 播放器若被页面一起重建/关掉，允许重新自动弹开（否则 autoOpened 会挡住）
    autoOpened = false;
  }

  function maybePlayFirstRowAfterFlip(root, pv) {
    if (!firstRowLeft || !rowItems.length) return;
    if (Date.now() - pageFlipAt > 8000) { firstRowLeft = 0; return; }
    var i = firstPlayableRowIndex();
    if (i < 0) return;
    var first = rowItems[i];
    // 用户已经切到别的行：以用户为准，别再拉回第一条
    if (manualRowEl && currentRowIndex >= 0 && currentRowIndex !== i) { firstRowLeft = 0; return; }
    var wantVid = first && first.video ? first.video.vid : '';
    // 已经在播这一页第一条：收工
    if (wantVid) {
      if (pv && pv.vid === wantVid) { firstRowLeft = 0; return; }
    } else if (currentRowIndex === i) {
      firstRowLeft = 0;
      return;
    }
    // 点开的是图片预览不是播放器：等它关掉再试
    if (document.querySelector('[class*="img-preview"]')) return;
    if (Date.now() - lastFirstRowClickAt < 1200) return;
    lastFirstRowClickAt = Date.now();
    firstRowLeft--;
    if (!clickRowCover(i)) return;
    manualRowEl = first.row;
    setTimeout(ensurePlaying, 600);
    setTimeout(ensurePlaying, 1600);
  }

  var lastAutoClickAt = 0;

  function collectRowsFallback() {
    if (rowItems.length) return;
    var table = rowTable();
    if (!table) return;
    var rows = table.querySelectorAll('tbody tr');
    var arr = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (!row || !row.lastElementChild) continue;
      if (row.getAttribute('aria-hidden') === 'true' || String(row.className || '').indexOf('measure') !== -1) continue;
      arr.push({ row: row, video: null, ref: null });
    }
    rowItems = arr;
  }

  function maybeAutoOpenPlayer() {
    if (autoOpened) return;
    collectRowsFallback();
    if (!rowItems.length) return;
    // 页面刚渲染时按钮可能还没挂上，3 秒重试一次，直到播放器真的弹出来
    if (Date.now() - lastAutoClickAt < 3000) return;
    lastAutoClickAt = Date.now();
    // 如果点开的是图片预览而不是播放器，先不重复点
    if (document.querySelector('[class*="img-preview"]')) return;
    var i = 0;
    for (; i < rowItems.length; i++) {
      if (rowItems[i].video || rowItems[i].ref) break;
    }
    if (i >= rowItems.length) i = 0;
    if (clickRowCover(i) && !window.__dbxhAutoOpenLogged) {
      window.__dbxhAutoOpenLogged = 1;
      console.log(TAG, '自动打开播放器');
    }
  }

  function normText(s) {
    return String(s || '').replace(/\s+/g, '');
  }

  function vidIndex(vid) {
    if (!vid) return -1;
    for (var i = 0; i < rowItems.length; i++) {
      if (rowItems[i] && rowItems[i].video && rowItems[i].video.vid === vid) return i;
    }
    return -1;
  }

  // 第一个可操作的视频行（有 video_id 或密文 ref）：播放器定位不到时默认落在这里
  function firstPlayableRowIndex() {
    for (var i = 0; i < rowItems.length; i++) {
      if (rowItems[i] && (rowItems[i].video || rowItems[i].ref)) return i;
    }
    return rowItems.length ? 0 : -1;
  }

  function playerTitleText(root) {
    var titleEl = root && (root.querySelector('.ecom-dorami-video-title') ||
      root.querySelector('.ecom-dorami-video-header') || root.querySelector('[class*="video-title"]'));
    return titleEl ? normText(titleEl.innerText) : '';
  }

  // 用直链 item_id / 封面 / 标题定位当前行。标题必须唯一命中，避免共享前缀的相邻行误判。
  function syncPlayerIndex(root) {
    var v = activePlayerVideo(root);
    if (!v) return currentRowIndex;
    var poster = v.getAttribute('poster') || '';
    var pk = coverToken(poster);
    var titleText = playerTitleText(root);
    var vsrc = v.currentSrc || v.getAttribute('src') || '';
    var vm = String(vsrc).match(/[?&](?:item_id|aweme_id|video_id)=(\d{15,25})/);
    var pi = vm ? vidIndex(vm[1]) : -1;
    if (pi >= 0) { currentRowIndex = pi; return pi; }
    // 用户手动点的行：只有播放器内容仍是它时才保持
    if (manualRowEl) {
      var mText = normText(manualRowEl.innerText);
      if (titleText && mText.indexOf(titleText) !== -1) return currentRowIndex;
      var mImg = manualRowEl.querySelector('[class*="sp-img-default"]');
      var mSrc = mImg ? (mImg.getAttribute('src') || mImg.getAttribute('data-src') || '') : '';
      if (pk && mSrc && coverToken(mSrc) === pk) return currentRowIndex;
    }
    if (pk) {
      for (var i = 0; i < rowItems.length; i++) {
        var cv = rowItems[i].video && rowItems[i].video.cover;
        if (cv && coverToken(cv) === pk) { currentRowIndex = i; return i; }
      }
    }
    if (titleText && titleText.length >= 8) {
      var exact = [], partial = [];
      for (var j = 0; j < rowItems.length; j++) {
        var vv = rowItems[j].video;
        if (!vv || !vv.title) continue;
        var t = normText(vv.title);
        if (t.length < 8) continue;
        if (t === titleText) exact.push(j);
        else if (titleText.indexOf(t) !== -1 || t.indexOf(titleText) !== -1) partial.push(j);
      }
      var hit = exact.length === 1 ? exact[0] : (exact.length === 0 && partial.length === 1 ? partial[0] : -1);
      if (hit >= 0) { currentRowIndex = hit; return hit; }
      // 翻页后新行可能只有密文 ref（接口还没返回 video_id），用行文本里的标题反查
      for (var k = 0; k < rowItems.length; k++) {
        if (!rowItems[k].ref) continue;
        var rowText = normText(rowItems[k].row.innerText);
        if (rowText && rowText.indexOf(titleText) !== -1) { currentRowIndex = k; return k; }
      }
    }
    // 无法确认当前行：返回 -1，绝不能沿用上一个视频的序号
    return -1;
  }

  // 解析播放器当前真正在播的视频（主世界行数据桥 > 直链 item_id > 封面 > 唯一标题）
  function resolvePlayVid(root) {
    root = root || playerRoot();
    var out = { vid: '', index: -1 };
    var b = bridgePlayer;
    var bid = b && String(b.video_id || '');
    var domTitle = playerTitleText(root);
    var bt = normText(b && b.video_title);
    if (bid && /^\d{15,25}$/.test(bid) &&
      (!domTitle || !bt || bt === domTitle || domTitle.indexOf(bt) !== -1 || bt.indexOf(domTitle) !== -1)) {
      out.vid = bid;
      out.index = vidIndex(bid);
      if (out.index >= 0) currentRowIndex = out.index;
      return out;
    }
    var idx = syncPlayerIndex(root);
    out.index = idx;
    if (idx >= 0 && rowItems[idx]) {
      var it = rowItems[idx];
      // 主世界桥写到行上的真实 video_id 最可靠，其次是行数据/密文 ref
      var attr = it.row && it.row.getAttribute('data-dbxh-vid');
      if (attr && /^\d{15,25}$/.test(attr)) { out.vid = attr; return out; }
      if (it.video && it.video.vid) { out.vid = it.video.vid; return out; }
      if (it.ref && refVid[it.ref.ref]) { out.vid = refVid[it.ref.ref]; return out; }
    }
    // 播放器记录只有密文 ref 时，用已解析过的 ref 反查
    if (b && b.video_ref && refVid[b.video_ref]) {
      out.vid = String(refVid[b.video_ref]);
      out.index = vidIndex(out.vid);
      return out;
    }
    var v = activePlayerVideo(root);
    if (!v) return out;
    var vsrc = v.currentSrc || v.getAttribute('src') || '';
    var vm = String(vsrc).match(/[?&](?:item_id|aweme_id|video_id)=(\d{15,25})/);
    if (vm) { out.vid = vm[1]; out.index = vidIndex(vm[1]); }
    return out;
  }

  function overlayParent() {
    return document.querySelector('.ecom-dorami-video-container') ||
      document.querySelector('.ecom-dorami-video-player-container');
  }

  function targetFromPlayer() {
    var root = playerRoot();
    if (!root) return null;
    var pv = resolvePlayVid(root);
    if (pv.vid && latestVideos[pv.vid]) return { video: latestVideos[pv.vid] };
    var titleEl = root.querySelector('.ecom-dorami-video-title');
    var text = titleEl ? normText(titleEl.innerText) : '';
    if (!text) return null;
    var list = videoArray();
    for (var i = 0; i < list.length; i++) {
      var t = normText(list[i].title);
      if (t.length >= 8 && text.indexOf(t) !== -1) return { video: list[i] };
    }
    return null;
  }

  function ensurePlayerOverlay() {
    var parent = overlayParent();
    if (!parent) return null;
    if (playerOverlay && playerOverlay.parentElement === parent &&
        playerOverlay.shadowRoot && playerOverlay.shadowRoot.querySelector('.r1.add')) return playerOverlay;
    if (playerOverlay) {
      try { playerOverlay.remove(); } catch (e) { /* ignore */ }
      playerOverlay = null;
    }
    var host = document.createElement('div');
    host.id = 'dbxh-player-tools';
    // 挂在播放器卡片里，跟随卡片拖动，始终可见
    host.style.cssText = 'position:absolute;top:38px;right:6px;z-index:9999;pointer-events:auto;';
    var sr = host.attachShadow({ mode: 'open' });
    var html = '<div class="wrap">'
      + '<div class="line">'
      + '<div class="au"><span class="nm"></span><span class="bad">高危达人</span></div>'
      + '<div class="r1 dl"></div>'
      + '<div class="r1 add"></div>'
      + '</div>'
      + '<div class="nav"><button data-prev>上一个</button><span class="idx">0/0</span><button data-next>下一个</button></div>'
      + '</div>';
    if (applyShadowCSS(sr, PLAYER_CSS)) sr.innerHTML = html;
    else sr.innerHTML = '<style>' + PLAYER_CSS + '</style>' + html;
    sr.querySelector('[data-prev]').addEventListener('click', function () { stepPlayer(-1); });
    sr.querySelector('[data-next]').addEventListener('click', function () { stepPlayer(1); });
    // 播放器卡片是 react-draggable：拦住按下事件，避免拖拽逻辑吞掉按钮点击
    var wrapEl = sr.querySelector('.wrap');
    if (wrapEl) {
      ['mousedown', 'touchstart', 'click'].forEach(function (ev) {
        wrapEl.addEventListener(ev, function (e) { e.stopPropagation(); });
      });
    }
    parent.appendChild(host);
    playerOverlay = host;
    if (!window.__dbxhPlayerOverlayLogged) {
      window.__dbxhPlayerOverlayLogged = 1;
      console.log(TAG, '播放器浮层已注入', parent.className);
    }
    return host;
  }

  // 播放器切到的作者可能只来自表格数据桥、没走过名单查询：补一次（同作者 5 分钟内不重复）
  var playerAuthorTried = {};
  function ensurePlayerAuthorChecked(name) {
    if (!name || bannedAuthors[name] || checkingAuthors[name]) return;
    if (Date.now() - (playerAuthorTried[name] || 0) < 5 * 60 * 1000) return;
    playerAuthorTried[name] = Date.now();
    checkAuthors([{ author: name }]);
  }

  // 备用：在抖音打开当前在播视频的原页面（与工具条序号/按钮同一套定位，切换后跟着变）
  function currentPlayVid() {
    var vid = '';
    try {
      var pv = resolvePlayVid(playerRoot());
      if (pv && pv.vid) vid = String(pv.vid);
    } catch (e) { /* ignore */ }
    if (!vid) {
      var t = targetFromPlayer();
      if (t && t.video && t.video.vid) vid = String(t.video.vid);
    }
    if (!vid) {
      var b = bridgePlayer;
      if (b && b.video_id && /^\d{15,25}$/.test(String(b.video_id))) vid = String(b.video_id);
      else if (b && b.video_ref && refVid[b.video_ref]) vid = String(refVid[b.video_ref]);
    }
    return vid;
  }

  function flashBackup(btn, text) {
    if (!btn) return;
    btn.textContent = text;
    btn.disabled = true;
    setTimeout(function () { btn.textContent = '备用'; btn.disabled = false; }, 1500);
  }

  function openDouyinBackup(btn) {
    var tries = 0;
    (function attempt() {
      // 切换视频后主世界桥/播放器数据可能晚到，短暂重试再下结论
      var vid = currentPlayVid() || String((btn && btn.getAttribute('data-vid')) || '');
      if (!vid && tries++ < 4) { setTimeout(attempt, 250); return; }
      if (!vid) { flashBackup(btn, '未匹配到视频ID'); return; }
      window.open('https://www.douyin.com/video/' + vid, '_blank');
    })();
  }

  function renderPlayerOverlay(force) {
    var host = ensurePlayerOverlay();
    if (!host) return;
    var sr = host.shadowRoot;
    var dlBox = sr.querySelector('.r1.dl');
    var addBox = sr.querySelector('.r1.add');
    var idxEl = sr.querySelector('.idx');
    var prev = sr.querySelector('[data-prev]');
    var next = sr.querySelector('[data-next]');
    var total = rowItems.length;
    var root = playerRoot();
    var pv = resolvePlayVid(root);
    var i = pv.index >= 0 ? pv.index : currentRowIndex;
    // 刚打开/翻页后行数据还没定位到当前视频：默认落在第一个视频上，避免控制条停在 0/N
    if (i < 0 && total > 0) i = firstPlayableRowIndex();
    if (i >= 0 && currentRowIndex < 0) currentRowIndex = i;
    var item = i >= 0 ? rowItems[i] : null;
    var target = item && (item.video ? { video: item.video } : (item.ref ? { ref: item.ref } : null));
    // 播放器实际在播的视频优先：行序号在切换瞬间可能还是上一条
    if (pv.vid && latestVideos[pv.vid] && (!target || !target.video || target.video.vid !== pv.vid)) {
      target = { video: latestVideos[pv.vid] };
    }
    if (!target) target = targetFromPlayer();
    // 当前在播视频的达人：命中违规名单时在工具条左侧显示昵称 + 红标
    var auEl = sr.querySelector('.au');
    var curAuthor = '';
    if (target && target.video && target.video.author) curAuthor = String(target.video.author).trim();
    if (!curAuthor && target && target.ref && target.ref.author) curAuthor = String(target.ref.author).trim();
    if (!curAuthor && pv.vid && latestVideos[pv.vid] && latestVideos[pv.vid].author) {
      curAuthor = String(latestVideos[pv.vid].author).trim();
    }
    if (!curAuthor && bridgePlayer && bridgePlayer.author_name &&
      (!pv.vid || String(bridgePlayer.video_id || '') === pv.vid)) {
      curAuthor = String(bridgePlayer.author_name).trim();
    }
    if (curAuthor) ensurePlayerAuthorChecked(curAuthor);
    if (auEl) {
      var risky = !!(curAuthor && bannedAuthors[curAuthor]);
      var nmEl = auEl.querySelector('.nm');
      if (nmEl) nmEl.textContent = curAuthor;
      auEl.classList.toggle('on', !!curAuthor);
      auEl.classList.toggle('risk', risky);
      auEl.title = curAuthor ? (curAuthor + (risky ? '（高危达人）' : '')) : '';
    }
    var dims = playerDims();
    var dimState = null;
    if (dims) {
      try { dimState = window.__dbxhProbe.classify(dims.width, dims.height); } catch (e) { dimState = null; }
    }
    // 尺寸只对「确认在播」的这个视频生效；认不出是哪个视频时不下结论，避免误标相邻行
    var dimMatchesTarget = !!(target && target.video && dims && pv.vid && target.video.vid === pv.vid);
    var targetState = target && target.video && dimsCache[target.video.vid];
    var key = i + '|' + (item && item.video ? item.video.vid : (item && item.ref ? item.ref.ref : 'none')) + '|' + total
      + '|' + (dims ? dims.width + 'x' + dims.height : '')
      + '|' + (pv.vid || '')
      + '|' + (target ? (target.video ? 'v' + target.video.vid : 'ref') : 'none')
      + '|' + (targetState ? targetState.state + (targetState.verified ? '*' : '') : '');

    function updateNav() {
      idxEl.textContent = (i >= 0 ? i + 1 : 0) + '/' + total;
      prev.disabled = i <= 0;
      // 序号未知时仍允许「下一个」从第一行开始，避免翻页后整条控制条锁死
      next.disabled = i < 0 ? total === 0 : i >= total - 1;
    }

    if (!force && dlBox.getAttribute('data-key') === key) {
      updateNav();
      return;
    }
    dlBox.setAttribute('data-key', key);
    dlBox.innerHTML = '';
    addBox.innerHTML = '';
    var dl = document.createElement('button');
    dl.className = 'dl';
    dl.textContent = '↓ 下载';
    var bak = document.createElement('button');
    bak.className = 'bak';
    bak.textContent = '备用';
    bak.title = '在抖音打开该视频原页面';
    if (target && target.video) bak.setAttribute('data-vid', target.video.vid);
    bak.addEventListener('click', function () { openDouyinBackup(bak); });
    var add = document.createElement('button');
    add.className = 'add';
    add.textContent = '＋ 添加素材';
    if (!target) {
      dl.disabled = true;
      add.disabled = true;
    } else {
      bindDownload(dl, target);
      if (dimMatchesTarget && dimState.state === 'bad') {
        // 播放器量出真实分辨率不合规：直接标红禁用
        markBad(add, dimState);
      } else {
        if (dimMatchesTarget && dimState.state === 'ok') {
          // 播放器实测合规：立即纠正直链探测的误判，把行内按钮恢复成可点
          dimState.verified = true;
          dimsCache[target.video.vid] = dimState;
          try { window.__dbxhProbe.remember(target.video.vid, dimState); } catch (e2) { /* ignore */ }
          clearBadForVid(target.video.vid);
        }
        bindMaterial(add, target);
        if (dimMatchesTarget && dimState.state === 'ok') {
          add.classList.add('ok');
          add.title = '尺寸 ' + dims.width + '×' + dims.height + '，符合千川要求';
        }
      }
    }
    dlBox.appendChild(dl);
    dlBox.appendChild(bak);
    addBox.appendChild(add);
    updateNav();
  }

  function stepPlayer(delta) {
    // 用户自己翻视频了：取消「翻页后回第一条」的自动动作，别把用户拽回去
    firstRowLeft = 0;
    // 序号未知（刚翻页/刚打开）时，「下一个」从第一行开始
    var t = currentRowIndex < 0 ? (delta > 0 ? 0 : -1) : currentRowIndex + delta;
    if (t < 0 || t >= rowItems.length) return;
    if (!clickRowCover(t)) return;
    currentRowIndex = t;
    renderPlayerOverlay(true);
    setTimeout(ensurePlaying, 600);
    setTimeout(ensurePlaying, 1600);
  }

  function removePlayerOverlay() {
    if (playerOverlay) {
      try { playerOverlay.remove(); } catch (e) { /* ignore */ }
      playerOverlay = null;
    }
    playerOpenedAt = 0;
    lastPlayerDimsSig = '';
    lastPlayerDimsCount = 0;
  }

  function playerTick() {
    try {
      var root = playerRoot();
      if (root && playerVisible(root)) {
        if (!autoOpened) autoOpened = true;
        if (!playerOpenedAt) {
          playerOpenedAt = Date.now();
          setTimeout(ensurePlaying, 300);
          setTimeout(ensurePlaying, 1200);
        }
        // 行集合必须和当前表格一致，否则分页会停在 1/1、上下按钮也失效
        try {
          var liveTable = rowTable();
          var liveN = 0;
          if (liveTable) {
            var trs = liveTable.querySelectorAll('tbody tr');
            for (var li = 0; li < trs.length; li++) {
              var ltr = trs[li];
              if (!ltr || !ltr.lastElementChild) continue;
              if (ltr.getAttribute('aria-hidden') === 'true' || String(ltr.className || '').indexOf('measure') !== -1) continue;
              liveN++;
            }
          }
          if (liveN && liveN !== rowItems.length) {
            if (!window.__dbxhRowSyncWarned) {
              window.__dbxhRowSyncWarned = 1;
              console.warn(TAG, '播放器行集合与表格不一致，重建：table=' + liveN + ' rowItems=' + rowItems.length);
            }
            applyRowButtons();
          }
        } catch (e2) { /* ignore */ }
        readBridgeRows(true);
        var pv = resolvePlayVid(root);
        var vEl = activePlayerVideo(root);
        var dims = vEl && vEl.readyState >= 1 ? window.__dbxhProbe.fromVideoElement(vEl) : null;
        // 必须能确认「在播的是这条视频」才落尺寸判定：
        // 行序号在切换瞬间还是上一条，旧尺寸会把新行误标成不合规。
        if (dims && pv.vid) {
          var sig = pv.vid + '|' + dims.width + 'x' + dims.height;
          if (sig === lastPlayerDimsSig) lastPlayerDimsCount++;
          else { lastPlayerDimsSig = sig; lastPlayerDimsCount = 1; }
          // 连续 3 次（约 1.8s）读到同一结果才生效，等切源/数据桥都稳定下来
          if (lastPlayerDimsCount >= 3) {
            applyPlayerDims(pv.vid, { width: dims.width, height: dims.height });
          }
        } else {
          lastPlayerDimsSig = '';
          lastPlayerDimsCount = 0;
        }
        // 翻页后：把播放器切到这一页的第一条视频
        maybePlayFirstRowAfterFlip(root, pv);
        renderPlayerOverlay(false);
        if (Date.now() - playerOpenedAt < 8000) ensurePlaying();
      } else {
        removePlayerOverlay();
        maybeAutoOpenPlayer();
      }
    } catch (err) {
      if (!window.__dbxhPlayerTickErr) {
        window.__dbxhPlayerTickErr = 1;
        console.warn(TAG, '播放器浮层异常', err);
      }
    }
  }

  function startPlayerWatch() {
    if (playerWatchTimer) return;
    playerWatchTimer = setInterval(playerTick, 600);
    // 用户点某一行封面时立刻记下序号：标题重复的视频靠标题匹配会定位到第一行
    document.addEventListener('click', function (e) {
      var row = e.target && e.target.closest ? e.target.closest('tr') : null;
      if (!row || !rowItems.length) return;
      for (var i = 0; i < rowItems.length; i++) {
        if (rowItems[i].row === row) {
          manualRowEl = row;
          // 用户手动点的行：不再自动跳回第一条
          if (!autoClicking) firstRowLeft = 0;
          if (currentRowIndex !== i) {
            currentRowIndex = i;
            renderPlayerOverlay(true);
          }
          return;
        }
      }
    }, true);
    // 用户点画面后解除静音（自动播放常被浏览器拦截声音）
    document.addEventListener('click', function () {
      if (!playerRoot()) return;
      playerVideos().forEach(function (v) {
        try { v.muted = false; v.volume = 1; } catch (e) { /* ignore */ }
      });
    }, true);
  }

  startPlayerWatch();

  // 详情页：先用已采集视频补出行内按钮（数据到了会升级密文/占位按钮）
  (function initDetailRows() {
    startPlayerWatch();
    var pid = pidFromUrl();
    if (!pid) return;
    if (!currentProductId) currentProductId = pid;
    sendBg('GET_PRODUCT_VIDEOS', { productId: pid, limit: 500 }).then(function (d) {
      var items = (d && d.items) || [];
      for (var i = 0; i < items.length; i++) {
        var v = items[i];
        if (!v || !v.vid) continue;
        var old = latestVideos[v.vid] || {};
        // 后端返回的 hd_url 是原画直链（与 relay 实际下载一致），duration/size 用于
        // 与补素材同一口径的预检；合并时保留桥接数据已有的非空字段
        latestVideos[v.vid] = {
          vid: v.vid,
          title: old.title || v.title || '',
          cover: old.cover || v.cover || '',
          cover_origin: old.cover_origin || v.cover_origin || '',
          author: old.author || v.author || '',
          publishTime: old.publishTime || v.publish_time || 0,
          videoUrl: old.videoUrl || v.video_url || v.videoUrl || '',
          hd_url: v.hd_url || v.hdUrl || old.hd_url || old.hdUrl || '',
          duration: old.duration || v.duration || 0,
          sizeBytes: old.sizeBytes || v.size_bytes || v.sizeBytes || 0
        };
      }
      checkAuthors(items.map(function (it) { return { author: it.author || '' }; }));
      applyOverlays();
    }).catch(function () { /* ignore */ });
  })();

  // 密文 ref 行 → 索引后刷新按钮
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || !d.__dbxh || d.type !== 'COMPASS_ROW_REFS') return;
    if (String(d.productId || '').replace(/\D/g, '') !== pidFromUrl()) return;
    indexRefRows(d.rows || []);
    applyOverlays();
  });

  // 后台 CDP 抓到的新视频 / 密文 ref → 同步进行内数据源
  try {
    chrome.runtime.onMessage.addListener(function (msg) {
      if (!msg) return;
      if (msg.type === 'RANK_ROW_REFS_FROM_CDP') {
        if (String(msg.productId || '') !== pidFromUrl()) return;
        indexRefRows(msg.rows || []);
        applyOverlays();
        return;
      }
      if (msg.type !== 'RANK_VIDEOS_FROM_CDP') return;
      if (String(msg.productId || '') !== pidFromUrl()) return;
      var list = msg.videos || [];
      for (var i = 0; i < list.length; i++) {
        if (list[i] && list[i].vid) latestVideos[list[i].vid] = list[i];
      }
      checkAuthors(list);
      applyOverlays();
    });
  } catch (e) { /* ignore */ }

  // 页面结构变化时补标 / 补按钮
  try {
    var mo = new MutationObserver(function () {
      if (Object.keys(bannedAuthors).length || Object.keys(latestVideos).length) scheduleTag();
    });
    if (document.body) mo.observe(document.body, { childList: true, subtree: true });
    else document.addEventListener('DOMContentLoaded', function () {
      mo.observe(document.body, { childList: true, subtree: true });
    });
  } catch (e) {
    /* ignore */
  }

  // 补视频文件大小：扩展后台发 HEAD（不受页面 CORS 限制），直链新鲜时探测准确
  function enrichSizes(items, done) {
    var queue = [];
    for (var i = 0; i < items.length; i++) {
      if (items[i] && items[i].videoUrl && !items[i].sizeBytes) queue.push(items[i]);
    }
    if (!queue.length) { done(); return; }
    var idx = 0;
    var active = 0;
    var finished = 0;
    var LIMIT = 3;
    var called = false;
    var timer = setTimeout(finish, 2000); // 兜底：最多等 2 秒
    function finish() {
      if (called) return;
      called = true;
      clearTimeout(timer);
      done();
    }
    function launch() {
      while (active < LIMIT && idx < queue.length) {
        (function (v) {
          active++;
          chrome.runtime.sendMessage(
            { type: 'HEAD_SIZE', payload: { url: v.videoUrl } },
            function (res) {
              active--;
              finished++;
              if (!chrome.runtime.lastError && res && res.ok && res.data && res.data.sizeBytes > 0) {
                v.sizeBytes = res.data.sizeBytes;
              }
              if (finished >= queue.length) finish();
              else launch();
            }
          );
        })(queue[idx++]);
      }
    }
    launch();
  }

  function notifyVideosUpdated(pid) {
    try {
      window.dispatchEvent(new CustomEvent('dbxh:videos-updated', { detail: { productId: String(pid) } }));
    } catch (e) { /* ignore */ }
  }

  function pushVideos(pid, items, silent, attempt) {
    attempt = attempt || 0;
    chrome.runtime.sendMessage(
      { type: 'PUSH_COMPASS_VIDEOS', payload: { productId: pid, videos: items } },
      function (res) {
        if (chrome.runtime.lastError) {
          console.warn('[抖包选品·罗盘]', '视频入库推送失败', chrome.runtime.lastError.message);
          return;
        }
        if (res && res.ok) {
          if (!silent) console.log('[抖包选品·罗盘]', '视频已入库', pid, items.length + ' 条');
          notifyVideosUpdated(pid);
          return;
        }
        var msg = String((res && res.error) || '');
        // 限流/网络抖动：退避重试，避免翻页靠后的批次直接丢掉
        if (attempt < 3 && (!res || /频繁|429|稍后|超时|timeout/i.test(msg))) {
          setTimeout(function () { pushVideos(pid, items, silent, attempt + 1); }, 1500 * (attempt + 1));
          if (!silent) console.warn('[抖包选品·罗盘]', '视频入库受限，' + (attempt + 1) + 's 后重试：', msg);
          return;
        }
        if (!silent) console.warn('[抖包选品·罗盘]', '视频入库失败', msg);
      }
    );
  }

  function flush(pid) {
    var items = pending[pid] || [];
    delete pending[pid];
    delete timers[pid];
    if (!items.length) return;
    filterVideos(items, function (list) {
      if (!list.length) return;
      // ① 立即入库（不等大小探测，用户能最快看到列表）
      pushVideos(pid, list, false);
      // ② 大小探测完成后二次更新（后端按 product_id+vid upsert，只补 size）
      enrichSizes(list, function () { pushVideos(pid, list, true); });
    });
  }

  function flushLegacy(pid) {
    var items = pending[pid] || [];
    delete pending[pid];
    delete timers[pid];
    if (!items.length) return;
    filterVideos(items, function (list) {
      if (!list.length) return;
      enrichSizes(list, function () {
        chrome.runtime.sendMessage(
          { type: 'PUSH_COMPASS_VIDEOS', payload: { productId: pid, videos: list } },
          function (res) {
            if (chrome.runtime.lastError) {
              console.warn('[抖包选品·罗盘]', '视频入库推送失败', chrome.runtime.lastError.message);
              return;
            }
            if (res && res.ok) {
              console.log('[抖包选品·罗盘]', '视频已入库', pid, list.length + ' 条');
              notifyVideosUpdated(pid);
            } else {
              console.warn('[抖包选品·罗盘]', '视频入库失败', res && res.error);
            }
          }
        );
      });
    });
  }

  window.addEventListener('message', function (ev) {
    if (!ev.data || !ev.data.__dbxh) return;
    // 允许同源子 iframe 转发的消息（iframe 采集通道），否则会被误丢弃
    if (ev.source !== window) {
      var fromOwnFrame = false;
      try { fromOwnFrame = !!(ev.source && ev.source.parent === window); } catch (e) { fromOwnFrame = false; }
      if (!fromOwnFrame) return;
    }
    if (ev.data.type === 'AP_STATUS') {
      // 详情页全自动采集进度（平台总数/已抓取页）→ 转给弹窗显示
      var apDetail = { productId: String(ev.data.productId || ''), status: ev.data.status || {} };
      window.__dbxhApStatus = apDetail;
      try {
        window.dispatchEvent(new CustomEvent('dbxh:ap-status', { detail: apDetail }));
      } catch (e) { /* ignore */ }
      return;
    }
    if (ev.data.type !== 'COMPASS_VIDEOS') return;
    var pid = String(ev.data.productId || '');
    var videos = ev.data.videos || [];
    if (!pid || !videos.length) return;

    // 弹窗还空着 → 用这条消息直接渲染（省掉入库+轮询的 2-3 秒）
    try {
      if (typeof window.__dbxhPanelFill === 'function') window.__dbxhPanelFill(videos);
    } catch (e) { /* ignore */ }

    // 违规达人检查（异步，命中后自动打标）
    checkAuthors(videos);

    // 缓存视频（供「添加素材」按钮定位标题）
    currentProductId = pid;
    for (var kv = 0; kv < videos.length; kv++) {
      var vd = videos[kv];
      if (vd && vd.vid) latestVideos[vd.vid] = vd;
    }
    scheduleTag();

    if (!pending[pid]) pending[pid] = [];
    var known = {};
    for (var i = 0; i < pending[pid].length; i++) known[pending[pid][i].vid] = 1;
    for (var j = 0; j < videos.length; j++) {
      var v = videos[j];
      if (v && v.vid && !known[v.vid]) {
        pending[pid].push(v);
        known[v.vid] = 1;
      }
    }
    clearTimeout(timers[pid]);
    timers[pid] = setTimeout(function () { flush(pid); }, 800);
  });

  /* ---------- URL 带 dbxh_tab：自动切到指定榜单 tab（商品榜页 React 组件不吃 click()，派发完整鼠标事件链） ---------- */
  (function autoSwitchTab() {
    try {
      var m = location.href.match(/[?&]dbxh_tab=([^&]+)/);
      if (!m) return;
      var tabName = decodeURIComponent(m[1]).trim();
      if (!tabName) return;
      try {
        var clean = location.href
          .replace(/([?&])dbxh_tab=[^&]*/, '$1')
          .replace(/[?&](?=&|$)/g, '');
        history.replaceState(null, '', clean);
      } catch (e) { /* ignore */ }

      var tries = 0;
      var done = false;
      var timer = setInterval(function () {
        tries++;
        if (done || tries > 40) { clearInterval(timer); return; }
        var el = null;
        var all = document.querySelectorAll('div,span,a,li');
        for (var i = 0; i < all.length; i++) {
          if (all[i].children.length === 0 && (all[i].textContent || '').trim() === tabName) {
            var r = all[i].getBoundingClientRect();
            if (r.width > 0) { el = all[i]; break; }
          }
        }
        if (!el) return;
        // 已经在目标 tab？看页面标题是否已含目标关键词（简单判断：点一次即可，重复点无副作用）
        try {
          var rect = el.getBoundingClientRect();
          var cx = rect.left + rect.width / 2;
          var cy = rect.top + rect.height / 2;
          var base = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 };
          el.dispatchEvent(new PointerEvent('pointerdown', base));
          el.dispatchEvent(new MouseEvent('mousedown', base));
          el.dispatchEvent(new PointerEvent('pointerup', base));
          el.dispatchEvent(new MouseEvent('mouseup', base));
          el.dispatchEvent(new MouseEvent('click', base));
          done = true;
          clearInterval(timer);
          console.log('[抖包选品·罗盘]', '已自动切到榜单:', tabName);
        } catch (e) { /* ignore */ }
      }, 1200);
    } catch (e) { /* ignore */ }
  })();

  /* ---------- URL 带 dbxh_kw：商品榜自动搜商品标题（插件详情页「罗盘」按钮入口） ----------
   * 跳到 merchandise-product-rank?dbxh_kw=标题 后，等搜索框渲染出来，
   * 填入标题并回车（React 受控输入需走原生 setter + input 事件）。
   * 延迟 3.5s 启动：若同时带 dbxh_tab，先让 tab 切换完成（切榜会重置搜索条件）。
   */
  /* ---------- 页面加载即自动切类目（不依赖 dbxh_pid，任何罗盘页都生效） ----------
   * 老大直接在罗盘搜索时也要切类目（之前只在从百应点罗盘时才触发） */
  /* 按店铺名在罗盘结果里定位行：只认和百应同一家店的商品（避免同名不同店） */
  function dbxhLocateShopRow(shopName) {
    if (!shopName) return false;
    var rows = Array.prototype.slice.call(document.querySelectorAll('tr'));
    for (var i = 0; i < rows.length; i++) {
      var t = rows[i].innerText || '';
      if (t.length < 40) continue;
      if (t.indexOf(shopName) > -1) {
        try {
          rows[i].style.outline = '2px solid #00b578';
          rows[i].style.background = 'rgba(0,181,120,0.10)';
          rows[i].scrollIntoView({ block: 'center' });
        } catch (e) { /* ignore */ }
        console.log('[抖包选品·罗盘] 已定位到店铺行:', shopName);
        return true;
      }
    }
    console.log('[抖包选品·罗盘] 未找到店铺行:', shopName);
    return false;
  }

  /* 从后端查商品的真实类目（百应 pack_detail 递归提取的） */
  function dbxhFetchCategory(pid) {
    return fetch('http://127.0.0.1:8765/api/v1/products/ext-category/' + encodeURIComponent(pid), { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) { return (j && j.data) || null; })
      .catch(function () { return null; });
  }

  /* 优先用真实类目切（有 category 就用，没有才关键词猜） */
  function dbxhSelectCategory(pid, kw) {  // kw 已废弃（不再按商品名猜）
    return dbxhFetchCategory(pid).then(function (cat) {
      if (cat && cat.shop) { try { window.__dbxhShop = cat.shop; } catch (e) { /* ignore */ } }
      if (cat && cat.category) {
        console.log('[抖包选品·罗盘] 用真实类目:', cat.category, '/', cat.category2 || '');
        // category 是二级名（如"时尚饰品"），category2 是三级；只匹配到二级
        // 只用二级名匹配（三级名如"耳饰"在多处重复，会误命中珠宝文玩）
        return dbxhSwitchCategoryByFiber(cat.category, cat.category).then(function (ok) {
          if (ok) {
            // 切完 2 秒后再确认一次：页面可能被自身逻辑重置
            setTimeout(function () {
              var now = '';
              try {
                var els = document.querySelectorAll('.aurora-cascader');
                for (var i = 0; i < els.length; i++) {
                  if (!els[i].offsetParent) continue;
                  var node = els[i], key = null;
                  for (var j = 0; j < 10 && node; j++, node = node.parentElement) {
                    key = Object.keys(node).find(function (k) { return k.indexOf('__reactFiber') === 0; });
                    if (key) break;
                  }
                  if (!key) continue;
                  var f = node[key];
                  for (var u = 0; u < 80 && f; u++, f = f.return) {
                    var pr = f.memoizedProps;
                    if (pr && Array.isArray(pr.options) && typeof pr.onChange === 'function' && pr.value) {
                      now = JSON.stringify(pr.value); break;
                    }
                  }
                  break;
                }
              } catch (e) { /* ignore */ }
              console.log('[抖包选品·罗盘] 2 秒后类目校验:', now || '(读不到)');
              // 如果类目被重置（不含目标 id），再切一次
              if (now && now.indexOf(String(cat.category)) > -1) return;
              dbxhSwitchCategoryByFiber(cat.category, cat.category);
            }, 2000);
            return true;
          }
          console.log('[抖包选品·罗盘] 真实类目匹配失败，回退关键词');
          return false;
        });
      }
      console.log('[抖包选品·罗盘] 数据库没有该商品的真实类目，保持当前类目不变');
      return Promise.resolve(false);
    });
  }



  (function autoSearchRank() {
    try {
      var m = location.href.match(/[?&]dbxh_kw=([^&]+)/);
      if (!m) return;
      var kw = decodeURIComponent(m[1]).trim();
      if (!kw) return;
      try { window.__dbxhKw = kw; } catch (e) { /* ignore */ }
      // 抢在清 URL 之前把 pid 存下来（后面 autoCategoryOnLoad 要用）
      try {
        var mp = location.href.match(/[?&]dbxh_pid=(\d+)/);
        if (mp) window.__dbxhPid = mp[1];
        var ms = location.href.match(/[?&]dbxh_shop=([^&]+)/);
        if (ms) window.__dbxhShop = decodeURIComponent(ms[1]);
        // 隔离世界的 window 与主世界不共享，pid 必须用 postMessage 交给 MAIN
        if (window.__dbxhPid) window.postMessage({ __dbxh: true, kind: 'set_pid', pid: window.__dbxhPid }, '*');
      } catch (e) { /* ignore */ }
      // 立即清掉参数：刷新/分享不重复触发搜索
      try {
        var clean = location.href
          .replace(/([?&])dbxh_kw=[^&]*/, '$1')
          .replace(/[?&](?=&|$)/g, '');
        history.replaceState(null, '', clean);
      } catch (e) { /* ignore */ }
      setTimeout(function () {
        var tries = 0;
        var timer = setInterval(function () {
        tries++;
        if (tries > 160) { clearInterval(timer); return; } // ~40s 放弃（250ms 间隔）
        var input = null;
        var inputs = document.querySelectorAll('input');
        for (var i = 0; i < inputs.length; i++) {
          if ((inputs[i].placeholder || '').indexOf('商品名') > -1) { input = inputs[i]; break; }
        }
        if (!input) return;
        clearInterval(timer);
        try {
          var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(input, kw);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          setTimeout(function () {
            var opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
            input.dispatchEvent(new KeyboardEvent('keydown', opts));
            input.dispatchEvent(new KeyboardEvent('keyup', opts));
            console.log('[抖包选品·罗盘]', '商品榜已自动搜索:', kw.slice(0, 30));
            // 兜底：若被 tab 切换重置了搜索条件，2 秒后补搜一次
            setTimeout(function () {
              try {
                var listTxt = (document.body.innerText || '');
                if (listTxt.indexOf(kw.slice(0, 8)) === -1) {
                  var inp2 = null;
                  var ins2 = document.querySelectorAll('input');
                  for (var k = 0; k < ins2.length; k++) {
                    if ((ins2[k].placeholder || '').indexOf('商品名') > -1) { inp2 = ins2[k]; break; }
                  }
                  if (inp2 && inp2.value !== kw) {
                    var st2 = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                    st2.call(inp2, kw);
                    inp2.dispatchEvent(new Event('input', { bubbles: true }));
                    var o2 = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
                    inp2.dispatchEvent(new KeyboardEvent('keydown', o2));
                    inp2.dispatchEvent(new KeyboardEvent('keyup', o2));
                    console.log('[抖包选品·罗盘]', '补搜一次:', kw.slice(0, 20));
                  }
                }
              } catch (e2) { /* ignore */ }
            }, 2000);
          }, 150);
        } catch (e) { /* ignore */ }
      }, 250);
      }, 400);
    } catch (e) { /* ignore */ }
  })();



  /* ---------- 商品带货视频弹窗（罗盘短视频榜入口：URL 带 dbxh_pid） ----------
   * 1) 调 flow_more 拿该商品全量带货视频（含 video_id）
   * 2) 弹窗展示，用户勾选后「添加素材」→ 进个人素材库（同时后端按商品归档公共素材）
   * 3) 采集到的视频全部同步到该商品 ID 的公共素材库（后端 _upsert_product_videos 自动做）
   */
  (function videoPanel() {
    var isDetailPage = /\/shop\/chance\/rank-product\/detail/.test(location.pathname);
    // 详情页默认不自动采集；弹窗开关开启（或 URL 带 dbxh_auto=1）才进入
    function startPanel() {
    var mPid = location.href.match(/[?&]dbxh_pid=(\d+)/);
    var pid = mPid ? mPid[1] : '';
    if (!pid && isDetailPage) {
      var mDetail = location.href.match(/[?&]product_id=(\d{10,25})/);
      if (mDetail) pid = mDetail[1];
    }
    if (!pid) return;
    if (mPid) {
      try {
        history.replaceState(null, '', location.href
          .replace(/([?&])dbxh_pid=[^&]*/, '$1')
          .replace(/[?&](?=&|$)/g, ''));
      } catch (e) { /* ignore */ }
    }

    function pad(n) { return (n < 10 ? '0' : '') + n; }
    function ymd(d) {
      return d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' 00:00:00';
    }

    /* ---------- 详情页：自动切到「视频分析」（自己重试，不依赖别的脚本） ---------- */
    function findTabEl(name) {
      var els = document.querySelectorAll('div,span,a,li');
      for (var i = 0; i < els.length; i++) {
        if ((els[i].innerText || '').trim() === name && els[i].offsetParent) return els[i];
      }
      return null;
    }

    function clickEl(el) {
      if (!el) return false;
      var r = el.getBoundingClientRect();
      if (!r || !r.width) return false;
      var x = Math.round(r.left + Math.min(30, r.width / 2));
      var y = Math.round(r.top + r.height / 2);
      // 罗盘 tab 只认真实点击，走后台 CDP
      try {
        chrome.runtime.sendMessage({ type: 'CDP_CLICK_AT', payload: { x: x, y: y } }, function () {});
        return true;
      } catch (e) {
        try { el.click(); } catch (e2) { /* ignore */ }
        return false;
      }
    }

    function autoSwitchVideoTab(tries) {
      tries = tries || 0;
      var el = findTabEl('视频分析');
      if (el) {
        // 已经选中就不重复点
        var cls = String(el.className || '');
        var active = /active|selected|current/i.test(cls) ||
          (el.parentElement && /active|selected|current/i.test(String(el.parentElement.className || '')));
        if (!active) clickEl(el);
        console.log('[抖包选品·罗盘]', '详情页已切到「视频分析」');
        return true;
      }
      if (tries < 24) {
        setTimeout(function () { autoSwitchVideoTab(tries + 1); }, 500);
      }
      return false;
    }

    if (isDetailPage) autoSwitchVideoTab(0);

    // 弹窗里有视频未解析高清时，调服务端解析（标高清 + 记录高清直链），完成后刷新
    function maybeProbeHd(items, titleEl) {
      var need = false;
      for (var i = 0; i < items.length; i++) {
        if (!items[i].hdParsedAt && items[i].shareUrl) { need = true; break; }
      }
      if (!need) return;
      chrome.runtime.sendMessage(
        { type: 'PROBE_HD', payload: { productId: pid } },
        function (res) {
          if (chrome.runtime.lastError || !res || !res.ok) return;
          var hd = (res.data && res.data.hd) || 0;
          chrome.runtime.sendMessage(
            { type: 'GET_PRODUCT_VIDEOS', payload: { productId: pid } },
            function (r2) {
              if (!r2 || !r2.ok || !r2.data || !r2.data.items) return;
              currentVideosCache = r2.data.items;
              renderWithBan(mapItems(r2.data.items), { productId: pid, title: titleEl });
              console.log('[抖包选品·罗盘]', '高清解析完成，高清版 ' + hd + ' 条');
            }
          );
        }
      );
    }

    var currentVideosCache = [];
    try { window.__dbxhSelVids = null; } catch (e) { /* ignore */ }

    // 弹窗里有视频缺大小时，调服务端探测（HEAD 直链，不受 CORS 限制），完成后刷新
    function maybeProbeSizes(items, titleEl) {
      var missing = false;
      for (var i = 0; i < items.length; i++) {
        if (!items[i].size_bytes && !items[i].sizeBytes) { missing = true; break; }
      }
      if (!missing) return;
      chrome.runtime.sendMessage(
        { type: 'PROBE_SIZES', payload: { productId: pid } },
        function (res) {
          if (chrome.runtime.lastError || !res || !res.ok) return;
          var filled = (res.data && res.data.filled) || 0;
          if (!filled) return;
          chrome.runtime.sendMessage(
            { type: 'GET_PRODUCT_VIDEOS', payload: { productId: pid } },
            function (r2) {
              if (!r2 || !r2.ok || !r2.data || !r2.data.items) return;
              renderWithBan(mapItems(r2.data.items), { productId: pid, title: titleEl });
              console.log('[抖包选品·罗盘]', '视频大小已补全', filled, '条');
            }
          );
        }
      );
    }

    function fmtSize(n) {
      if (!n) return '';
      if (n >= 1048576) return (n / 1048576).toFixed(1) + 'MB';
      if (n >= 1024) return Math.round(n / 1024) + 'KB';
      return n + 'B';
    }

    function fmtTime(ts) {
      if (!ts) return '';
      var n = Number(ts);
      if (!n) return '';
      if (n > 1e12) n = Math.floor(n / 1000);
      var d = new Date(n * 1000);
      function p(x) { return (x < 10 ? '0' : '') + x; }
      return d.getFullYear() + '/' + p(d.getMonth() + 1) + '/' + p(d.getDate()) +
        ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    // 后端返回的视频记录 → 弹窗卡片结构
    function mapItems(items) {
      var out = [];
      for (var i = 0; i < items.length; i++) {
        var x = items[i] || {};
        var vid = String(x.vid || '');
        if (!vid) continue;
        out.push({
          vid: vid,
          title: x.title || '',
          cover: x.cover || '',
          coverOrigin: x.cover_origin || x.coverOrigin || '',
          duration: x.duration || 0,
          author: x.author || '',
          publishTime: x.publish_time || x.publishTime || 0,
          sizeBytes: Number(x.size_bytes || x.sizeBytes || 0),
          hd: Number(x.hd_flag || 0) === 1,
          hdUrl: x.hd_url || '',
          hdParsedAt: x.hd_parsed_at || '',
          videoUrl: x.video_url || x.videoUrl || x.hd_url || x.hdUrl || '',
          shareUrl: x.share_url || ('https://www.douyin.com/video/' + vid)
        });
      }
      return out;
    }

    /* 切到「短视频榜」tab（榜单页） */
    function switchToShortVideoRank() {
      return new Promise(function (resolve) {
        var tries = 0;
        var timer = setInterval(function () {
          if (++tries > 40) { clearInterval(timer); resolve(false); return; }
          var els = document.querySelectorAll('[class*=tab],div,span,a,li');
          for (var i = 0; i < els.length; i++) {
            var e = els[i];
            if (e.children.length > 2) continue;
            if ((e.textContent || '').trim() === '短视频榜') {
              clearInterval(timer);
              try { e.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })); } catch (x) {}
              console.log('[抖包选品·罗盘]', '已切到「短视频榜」');
              setTimeout(function () { resolve(true); }, 3500);
              return;
            }
          }
        }, 400);
      });
    }

    /* 按商品名匹配罗盘二级类目，并在 aurora-cascader 下拉里点「一级→二级」
     * 映射表基于实际抓取的类目树（19 一级 / 46 二级） */

    /* 在榜单页搜索商品名 */
    function searchOnRankPage(kw) {
      // 照千川 content-compass.js:2219 _0x4e7030：{type:'qc_compass_search', text, enter}
      return new Promise(function (resolve) {
        try {
          var input = null;
          var ins = document.querySelectorAll('input');
          for (var i2 = 0; i2 < ins.length; i2++) {
            if ((ins[i2].placeholder || '').indexOf('商品') > -1 && ins[i2].offsetParent !== null) { input = ins[i2]; break; }
          }
          if (input) input.focus();
          chrome.runtime.sendMessage(
            { type: 'qc_compass_search', payload: { text: String(kw || ''), enter: true } },
            function (res) {
              var err = chrome.runtime.lastError;
              console.log('[抖包选品·罗盘]', 'CDP 搜索:', (res && res.ok) ? '成功' : ('失败 ' + ((res && (res.message || res.err)) || (err && err.message) || '未知')));
              resolve(!!(res && res.ok));
            }
          );
        } catch (e) {
          console.log('[抖包选品·罗盘]', 'CDP 搜索异常', e && e.message);
          resolve(false);
        }
      });
    }

    /* 榜单页采集：hover 缩略图 → 浮层 → 逐个点开视频 → 拿播放器里的直链
     * 完全不打开详情页。返回 [{url, title}]，最多 10 条。 */
    function collectFromRankPage(productId) {
      var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
      return (async function () {
        var out = [];
        try {
          // 定位该商品所在行：优先按商品名匹配，其次取第一条数据行
          var kw2 = (window.__dbxhKw || '').trim();
          var allRows = Array.prototype.slice.call(document.querySelectorAll('tr')).filter(function (tr) {
            var t = (tr.innerText || '').trim();
            return t.length > 15 && t.indexOf('序号') === -1 && t.indexOf('带货短视频') === -1;
          });
          var tr = null;
          if (kw2) {
            var probe = kw2.slice(0, 10);
            for (var ri = 0; ri < allRows.length; ri++) {
              if ((allRows[ri].innerText || '').indexOf(probe) > -1) { tr = allRows[ri]; break; }
            }
          }
          if (!tr && allRows.length) tr = allRows[0];   // 兜底：搜索结果第一条
          if (!tr) {
            console.log('[抖包选品·罗盘]', '榜单页没有商品数据行');
            return out;
          }
          console.log('[抖包选品·罗盘]', '目标行:', (tr.innerText || '').replace(/\s+/g, ' ').slice(0, 40));
          // 悬停「带货短视频」所在的扩展卡（老大指认：行内第 5 个卡片容器）
          function hoverEl(el) {
            if (!el) return;
            try {
              var r = el.getBoundingClientRect();
              var opt = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
              ['mouseover', 'mouseenter', 'pointerover', 'mousemove'].forEach(function (n) {
                el.dispatchEvent(new MouseEvent(n, opt));
              });
            } catch (e) { /* ignore */ }
          }
          var thumb = null;
          var candidates = [];
          // 优先：行内第 5 个卡（td/div 混排取第 5 个）
          var cards = Array.prototype.slice.call(tr.querySelectorAll('td, [class*=card], [class*=cover]'));
          if (cards.length >= 5) candidates.push(cards[4]);
          // 其次：带货短视频列（第3列）及其内部容器
          var cell3 = tr.querySelector('td:nth-child(3)');
          if (cell3) {
            candidates.push(cell3);
            var subs = cell3.querySelectorAll('div');
            if (subs.length) candidates.push(subs[0]);
          }
          // 最后：行内所有 div
          var divs = Array.prototype.slice.call(tr.querySelectorAll('div'));
          divs.forEach(function (d) { candidates.push(d); });

          // 先点第 5 个卡（老大指认：直接点击就出「带货短视频」卡片）
          for (var ci = 0; ci < candidates.length && !thumb; ci++) {
            var cand = candidates[ci];
            if (!cand) continue;
            try {
              var rr0 = cand.getBoundingClientRect();
              var opt0 = { bubbles: true, cancelable: true, view: window, clientX: rr0.left + rr0.width / 2, clientY: rr0.top + rr0.height / 2, button: 0 };
              cand.dispatchEvent(new MouseEvent('mouseover', opt0));
              cand.dispatchEvent(new MouseEvent('mousedown', opt0));
              cand.dispatchEvent(new MouseEvent('mouseup', opt0));
              cand.dispatchEvent(new MouseEvent('click', opt0));
            } catch (e) { /* ignore */ }
            await sleep(1300);
            if (document.querySelectorAll('.videoItem-taMVjW, [class*=videoItem]').length) {
              thumb = cand;
              console.log('[抖包选品·罗盘]', '第 ' + (ci + 1) + ' 个候选点击后出现浮层（class=' + String(cand.className).slice(0, 28) + '）');
              break;
            }
          }
          if (!thumb) { console.log('[抖包选品·罗盘]', '没有任何卡片能触发浮层'); return out; }

          // 触发浮层（重试 3 次，覆盖 JS 与 mouseenter）
          var total = 0;
          for (var attempt = 0; attempt < 3 && !total; attempt++) {
            var cx = 0, cy = 0;
            try { var tr2 = thumb.getBoundingClientRect(); cx = tr2.left + tr2.width / 2; cy = tr2.top + tr2.height / 2; } catch (e) {}
            ['mouseover', 'mouseenter', 'pointerover'].forEach(function (evName) {
              try {
                thumb.dispatchEvent(new MouseEvent(evName, { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy }));
                if (thumb.parentElement) thumb.parentElement.dispatchEvent(new MouseEvent(evName, { bubbles: true, clientX: cx, clientY: cy }));
              } catch (e) { /* ignore */ }
            });
            await sleep(2500);
            total = document.querySelectorAll('.videoItem-taMVjW, [class*=videoItem], [class*=coverList] > div').length;
            console.log('[抖包选品·罗盘]', '第 ' + (attempt + 1) + ' 次 hover → 浮层视频数:', total);
          }

          // 真正的点击序列（React 对 element.click() 支持不稳定，用完整鼠标序列 + 重试）
          function realClick(el) {
            try {
              var r = el.getBoundingClientRect();
              var cx = r.left + r.width / 2;
              var cy = r.top + r.height / 2;
              var opt = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 };
              el.dispatchEvent(new MouseEvent('mouseover', opt));
              el.dispatchEvent(new MouseEvent('mousedown', opt));
              el.dispatchEvent(new MouseEvent('mouseup', opt));
              el.dispatchEvent(new MouseEvent('click', opt));
              el.click();
            } catch (e) { /* ignore */ }
          }
          function closePlayer() {
            var cands = document.querySelectorAll('[class*=closeIcon], [class*=close-], [aria-label="close"], [class*=drawer] [class*=close]');
            for (var ci = 0; ci < cands.length; ci++) {
              try {
                if (cands[ci].getBoundingClientRect().width > 0) { cands[ci].click(); return; }
              } catch (e) { /* ignore */ }
            }
          }

          for (var k = 0; k < Math.min(total, 10); k++) {
            var got = false;
            for (var retry = 0; retry < 3 && !got; retry++) {
              try {
                // 每条都要重新 hover（浮层已关）
                try {
                  var rt = thumb.getBoundingClientRect();
                  var ot = { bubbles: true, cancelable: true, view: window, clientX: rt.left + rt.width / 2, clientY: rt.top + rt.height / 2, button: 0 };
                  thumb.dispatchEvent(new MouseEvent('mouseover', ot));
                  thumb.dispatchEvent(new MouseEvent('click', ot));
                } catch (e) { /* ignore */ }
                await sleep(1300);
                var items = document.querySelectorAll('.videoItem-taMVjW, [class*=videoItem], [class*=coverList] > div');
                if (!items[k]) { await sleep(600); continue; }
                realClick(items[k]);
                await sleep(3000);
                var v = document.querySelector('video');
                var src0 = v ? (v.currentSrc || v.src || '') : '';
                if (src0 && src0.indexOf('http') === 0 && src0.indexOf('blob:') !== 0) {
                  var title = '';
                  try {
                    var tEl = document.querySelector('[class*=drawer] [class*=title], [class*=panel] [class*=title], [class*=videoTitle]');
                    if (tEl) title = (tEl.textContent || '').trim();
                  } catch (e) { /* ignore */ }
                  out.push({ url: src0, title: title.slice(0, 80) });
                  got = true;
                  console.log('[抖包选品·罗盘]', '榜单页采到视频 ' + out.length + '/' + total + (retry ? '（第' + (retry + 1) + '次成功）' : ''));
                }
              } catch (e1) { /* 单条失败重试 */ }
              if (!got) { closePlayer(); await sleep(900); }
            }
            // 关闭播放器再下一条
            closePlayer();
            await sleep(900);
          }
        } catch (e) {
          console.warn('[抖包选品·罗盘]', '榜单页采集异常', e);
        }
        return out;
      })();
    }

    // 混合采集：① 先内嵌 iframe（前台渲染，3~8 秒出数据）
    //           ② 8 秒还没数据 → 降级后台标签页（更稳，但慢 2-3 倍）
    var collectTabId = 0;
    var collectSettled = false;

    function startCollect() {
      console.log('[抖包选品·罗盘]', '榜单页准备采集', pid);
      try { window.__dbxhCollectDone = false; } catch (e) { /* ignore */ }
      if (window.__dbxhPanelHint) window.__dbxhPanelHint('正在切到「短视频榜」并搜索商品…');
      var t0 = Date.now();
      var tMark = function (label) { console.log('[抖包选品·罗盘]', '[计时]', label, Date.now() - t0 + 'ms'); };
      switchToShortVideoRank()
        .then(function () { tMark('切短视频榜'); })
        .then(function () {
          if (window.__dbxhPid && typeof dbxhSelectCategory === 'function') {
            return dbxhSelectCategory(window.__dbxhPid, window.__dbxhKw || '').then(function (ok) {
              tMark('切类目' + (ok ? '(真实)' : '(跳过)'));
            });
          }
          return Promise.resolve();
        })
        .then(function () { return searchOnRankPage(window.__dbxhKw || ''); })
        .then(function () {
          tMark('搜索完成');
          // 搜索完成后自动 CDP 真实鼠标悬停到「带货短视频」列，触发浮层拿 10 条视频
          setTimeout(function () {
            try {
              chrome.runtime.sendMessage({ type: 'CDP_HOVER_VIDEOS', payload: {} }, function (res) {
                var err = chrome.runtime.lastError;
                console.log('[抖包选品·罗盘]', 'CDP 悬停视频列:', (res && res.ok) ? '成功' : ('失败 ' + ((res && (res.error || res.message)) || (err && err.message) || '未知')));
              });
            } catch (e) { /* ignore */ }
          }, 1500);
          // 店铺定位已停用（按千川：直接用接口里的 product_info.id 入库，不判断店铺）
          if (window.__dbxhPanelHint) {
            window.__dbxhPanelHint('正在从罗盘接口读取视频数据…', {
              url: location.href,
              label: '刷新榜单'
            });
          }
          console.log('[抖包选品·罗盘]', '已就绪：请在榜单里点开视频，插件会自动收录');
        })
        .catch(function (e) { console.log('[抖包选品·罗盘]', '榜单准备失败', e && e.message); });
    }

    // 轮询后端，直到拿到该商品的已采集视频（前 15 次 800ms，之后 1.5s，最长 30 秒）
    function pollVideos(onDone) {
      var tries = 0;
      var startedAt = Date.now();
      var stopped = false;
      var timer = null;

      function schedule() {
        if (stopped) return;
        if (Date.now() - startedAt > 30000) {
          stopped = true;
          try { if (window.__dbxhCollectDone) return; } catch (e) { /* ignore */ }
          onDone([], '罗盘接口未返回视频数据（该商品近期可能无带货视频，或商品 ID 未匹配上）');
          return;
        }
        timer = setTimeout(tick, tries < 15 ? 800 : 1500);
      }

      function tick() {
        if (stopped) return;
        tries++;
        chrome.runtime.sendMessage(
          { type: 'GET_PRODUCT_VIDEOS', payload: { productId: pid } },
          function (res) {
            if (stopped) return;
            if (chrome.runtime.lastError) { schedule(); return; }
            var items = (res && res.ok && res.data && res.data.items) || [];
            if (items.length) {
              stopped = true;
              clearTimeout(timer);
              onDone(mapItems(items), null);
              return;
            }
            schedule();
          }
        );
      }

      tick();
    }

    // 渲染前先批量查「违规达人名单」，命中的在标题上方标红
    function renderWithBan(videos, meta) {
      var authors = [];
      for (var i = 0; i < videos.length; i++) {
        var a = videos[i] && videos[i].author;
        if (a && authors.indexOf(a) === -1) authors.push(a);
      }
      if (!authors.length) { render(videos, meta, null); return; }
      chrome.runtime.sendMessage(
        { type: 'CHECK_INFLUENCER_BANNED', payload: { names: authors } },
        function (res) {
          var bannedSet = {};
          if (!chrome.runtime.lastError && res && res.ok && res.data && res.data.banned) {
            for (var j = 0; j < res.data.banned.length; j++) bannedSet[res.data.banned[j]] = 1;
          }
          render(videos, meta, bannedSet);
        }
      );
    }

    // 采集到新视频（含详情页自动翻页）后，弹窗自动刷新
    if (window.__dbxhVPanelHook) {
      try { window.removeEventListener('dbxh:videos-updated', window.__dbxhVPanelHook); } catch (e) { /* ignore */ }
    }
    var panelRefreshTimer = 0;
    window.__dbxhVPanelHook = function (ev) {
      var d = (ev && ev.detail) || {};
      if (String(d.productId || '') !== String(pid)) return;
      if (!document.getElementById('dbxh-vpanel')) return; // 弹窗已关闭
      clearTimeout(panelRefreshTimer);
      panelRefreshTimer = setTimeout(function () {
        chrome.runtime.sendMessage(
          { type: 'GET_PRODUCT_VIDEOS', payload: { productId: pid } },
          function (res) {
            if (chrome.runtime.lastError || !res || !res.ok || !res.data) return;
            var items = res.data.items || [];
            if (!items.length) return;
            currentVideosCache = items;
            renderWithBan(mapItems(items), { productId: pid, title: lastMetaTitle });
            console.log('[抖包选品·罗盘]', '弹窗已自动刷新', items.length, '条');
          }
        );
      }, 800);
    };
    window.addEventListener('dbxh:videos-updated', window.__dbxhVPanelHook);

    // 显示采集进度：平台总数 / 成功 / 失败
    var lastApStatus = (window.__dbxhApStatus && String(window.__dbxhApStatus.productId) === String(pid))
      ? window.__dbxhApStatus.status : null;
    var lastRenderedCount = 0;

    function paintStatus(sr) {
      var el = null;
      try { el = sr.getElementById('st'); } catch (e) { el = null; }
      if (!el) return;
      var s = lastApStatus || {};
      var okCount = lastRenderedCount;
      var parts = [];
      if (s.platformTotal) parts.push('平台 <b>' + s.platformTotal + '</b> 条');
      parts.push('成功 <b class="ok">' + okCount + '</b> 条');
      if (s.platformTotal && s.platformTotal > okCount) {
        parts.push('未入库 <b class="bad">' + (s.platformTotal - okCount) + '</b> 条');
      }
      if (!s.done) parts.push('<span class="muted">采集中' + (s.page ? '（第 ' + s.page + ' 页）' : '') + '…</span>');
      el.innerHTML = parts.join('<span class="sep">·</span>');
    }

    if (window.__dbxhApHook) {
      try { window.removeEventListener('dbxh:ap-status', window.__dbxhApHook); } catch (e) { /* ignore */ }
    }
    window.__dbxhApHook = function (ev) {
      var d = (ev && ev.detail) || {};
      if (String(d.productId || '') !== String(pid)) return;
      lastApStatus = d.status || {};
      var host = document.getElementById('dbxh-vpanel');
      if (host && host.shadowRoot) paintStatus(host.shadowRoot);
    };
    window.addEventListener('dbxh:ap-status', window.__dbxhApHook);

    var lastMetaTitle = '';
    var lastRenderedVideos = [];

    // 违规词库加载完成后重渲染，补上「违规词」标识
    if (window.__dbxhBwHook) {
      try { window.removeEventListener('dbxh:badwords-loaded', window.__dbxhBwHook); } catch (e) { /* ignore */ }
    }
    window.__dbxhBwHook = function () {
      if (!lastRenderedVideos.length) return;
      if (!document.getElementById('dbxh-vpanel')) return;
      renderWithBan(lastRenderedVideos, { productId: pid, title: lastMetaTitle });
    };
    window.addEventListener('dbxh:badwords-loaded', window.__dbxhBwHook);

    function render(videos, meta, bannedSet) {
      if (meta && meta.title) lastMetaTitle = meta.title;
      lastRenderedCount = videos.length;
      lastRenderedVideos = videos;
      if (!bannedWords.length) loadBannedWords();
      var old = document.getElementById('dbxh-vpanel');
      if (old) old.remove();
      var host = document.createElement('div');
      host.id = 'dbxh-vpanel';
      host.style.cssText =
        'position:fixed;right:18px;bottom:18px;z-index:2147483600;width:430px;max-height:72vh;' +
        'display:flex;flex-direction:column;font:13px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;';
      var sr = host.attachShadow({ mode: 'open' });
      var cards = videos.map(function (v, i) {
        var t = (v.title || '（无标题）').replace(/"/g, '&quot;');
        var au = (v.author || '').replace(/"/g, '&quot;');
        var pt = v.publishTime ? fmtTime(v.publishTime) : '';
        var bw = bannedWordHit(v.title);
        var isBannedAuthor = !!(bannedSet && bannedSet[v.author]);
        return (
          '<label class="card">' +
          '<input type="checkbox" data-idx="' + i + '"' +
          ((typeof window.__dbxhSelVids === 'object' && window.__dbxhSelVids)
            ? (window.__dbxhSelVids[String(v.vid)] ? ' checked' : '')
            : ' checked') + '>' +
          '<div class="cov" data-play="' + i + '">' +
          ((v.coverOrigin || v.cover)
            ? '<img src="' + (v.coverOrigin || v.cover).replace(/"/g, '&quot;') + '"' +
              ' data-fb="' + (v.cover || '').replace(/"/g, '&quot;') + '"' +
              ' loading="lazy" decoding="async"' +
              ' fetchpriority="' + (i < 3 ? 'high' : 'low') + '"' +
              ' onerror="if(this.dataset.fb&&this.getAttribute(\'src\')!==this.dataset.fb){this.setAttribute(\'src\',this.dataset.fb)}else{this.style.display=\'none\'}">'
            : '<span>▶</span>') +
          '<i class="play">▶</i>' +
          '<i class="dur">' + (v.duration ? Math.round(v.duration) + 's' : '') +
          (v.sizeBytes ? (v.duration ? ' · ' : '') + fmtSize(v.sizeBytes) : '') + '</i>' +
          '</div>' +
          '<div class="info">' +
          ((v.hd || isBannedAuthor || bw) ? '<div class="tags">' +
            (v.hd ? '<span class="hd">高清</span>' : '') +
            (isBannedAuthor ? '<span class="bad">违规达人</span>' : '') +
            (bw ? '<span class="word" title="命中违规词：' + bw.replace(/"/g, '&quot;') + '">违规词</span>' : '') +
            '</div>' : '') +
          '<div class="tt" title="' + t + '">' + (v.title || '（无标题）') + '</div>' +
          (au ? '<div class="au"><span class="dot"></span>' + au + '</div>' : '<div class="au muted">达人未知</div>') +
          (pt ? '<div class="pt">发布时间：' + pt + '</div>' : '') +
          '</div>' +
          '</label>'
        );
      }).join('');
      sr.innerHTML =
        '<style>:host{all:initial}' +
        '.p{background:#fff;border-radius:12px;box-shadow:0 10px 40px rgba(0,0,0,.22);display:flex;flex-direction:column;overflow:hidden;border:1px solid #e8e8e8}' +
        '.h{display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-bottom:1px solid #f0f0f0;background:#fafbff}' +
        '.h b{font-size:14px;color:#1f2329}.h span{font-size:12px;color:#8a919f;margin-left:8px}' +
        '.x{cursor:pointer;color:#8a919f;font-size:18px;line-height:1;padding:0 4px}.x:hover{color:#333}' +
        '.st{padding:7px 14px;background:#f7f9ff;border-bottom:1px solid #eef1f8;font-size:11.5px;color:#4e5969}' +
        '.st b{font-weight:700;color:#1f2329}.st b.ok{color:#0f9d58}.st b.bad{color:#f53f3f}' +
        '.st .sep{color:#c9ced8;margin:0 6px}.st .muted{color:#8a919f}' +
        '.b{overflow:auto;padding:10px 12px;display:flex;flex-direction:column;gap:9px}' +
        '.card{display:flex;gap:10px;border:1px solid #eee;border-radius:10px;cursor:pointer;position:relative;background:#fff;padding:8px}' +
        '.card:hover{border-color:#d8e3ff;background:#fafbff}' +
        '.card input{position:absolute;left:6px;top:6px;z-index:3;width:16px;height:16px;cursor:pointer}' +
        '.cov{position:relative;width:76px;min-width:76px;aspect-ratio:9/16;background:#eef1f5;border-radius:7px;overflow:hidden;display:flex;align-items:center;justify-content:center;color:#b8c0cc;font-size:20px}' +
        '.cov img{width:100%;height:100%;object-fit:cover;display:block}' +
        '.cov{background:linear-gradient(100deg,#eef1f5 30%,#f6f8fb 50%,#eef1f5 70%);' +
        'background-size:200% 100%;animation:covShimmer 1.2s infinite}' +
        '@keyframes covShimmer{0%{background-position:150% 0}100%{background-position:-50% 0}}' +
        '.cov .play{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:26px;height:26px;line-height:26px;text-align:center;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;font-style:normal;font-size:11px;padding-left:2px}' +
        '.cov .dur{position:absolute;right:4px;bottom:4px;background:rgba(0,0,0,.62);color:#fff;font-style:normal;font-size:10px;padding:0 4px;border-radius:6px}' +
        '.info{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center;gap:5px}' +
        '.tags{display:flex;gap:4px;align-self:flex-start;margin-bottom:2px}' +
        '.hd{display:inline-block;font-size:10px;font-weight:700;color:#fff;' +
        'background:#165dff;border-radius:4px;padding:0 5px;line-height:15px}' +
        '.bad{display:inline-block;font-size:10px;font-weight:700;color:#fff;' +
        'background:#f53f3f;border-radius:4px;padding:0 5px;line-height:15px}' +
        '.word{display:inline-block;font-size:10px;font-weight:700;color:#fff;' +
        'background:#ff7d00;border-radius:4px;padding:0 5px;line-height:15px}' +
        '.tt{font-size:12.5px;color:#1f2329;line-height:1.4;max-height:36px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}' +
        '.au{font-size:11.5px;color:#4e5969;display:flex;align-items:center;gap:4px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}' +
        '.au .dot{width:14px;height:14px;border-radius:50%;background:linear-gradient(135deg,#ffb3c7,#ff7f9e);flex-shrink:0}' +
        '.au.muted{color:#b0b6bf}' +
        '.pt{font-size:11px;color:#8a919f}' +
        '.f{display:flex;align-items:center;gap:8px;padding:10px 12px;border-top:1px solid #f0f0f0;background:#fff}' +
        '.f label{font-size:12px;color:#666;display:flex;align-items:center;gap:4px;cursor:pointer}' +
        '.f .sp{flex:1}' +
        '.f button{font:600 12.5px/30px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#fff;background:#FF3D6E;border:0;border-radius:8px;padding:0 16px;cursor:pointer}' +
        '.f button:disabled{opacity:.6;cursor:default}' +
        '.f button.ghost{background:#f2f4f8;color:#4e5969;border:1px solid #dde2ea;padding:0 9px;font-weight:500}' +
        '.f button.ghost:hover{background:#e9edf5}' +
        '.err{padding:26px 16px;text-align:center;color:#8a919f;font-size:12.5px;line-height:1.7}' +
        '.err b{color:#f53f3f;display:block;margin-bottom:6px;font-size:13px}' +
        '.cov{cursor:pointer}' +
        '.pl{position:fixed;inset:0;background:rgba(0,0,0,.72);display:flex;align-items:center;justify-content:center;z-index:9}' +
        '.pl .box{width:min(460px,88vw);background:#000;border-radius:12px;overflow:hidden;position:relative;box-shadow:0 16px 50px rgba(0,0,0,.5)}' +
        '.pl video{width:100%;max-height:70vh;display:block;background:#000}' +
        '.pl .x{position:absolute;right:6px;top:6px;width:26px;height:26px;line-height:26px;text-align:center;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;cursor:pointer;font-style:normal;z-index:2}' +
        '.pl .tip{display:flex;align-items:center;gap:8px;padding:9px 11px;background:#111;color:#e6e6e6;font-size:12px}' +
        '.pl .tip span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
        '.pl .tip a{color:#ff7fa2;text-decoration:none;white-space:nowrap}' +
        '.pl .noplay{padding:18px 12px;color:#c9c9c9;font-size:12.5px;text-align:center;line-height:1.6}' +
        '.pl .tap{position:absolute;left:50%;top:45%;transform:translate(-50%,-50%);width:58px;height:58px;' +
        'border-radius:50%;background:rgba(0,0,0,.55);color:#fff;font-size:22px;display:flex;align-items:center;' +
        'justify-content:center;cursor:pointer;z-index:3;padding-left:4px}</style>' +
        '<div class="p">' +
        '<div class="h"><div><b>带货视频</b><span>' + (meta.title || '') + '</span></div><div class="x">✕</div></div>' +
        '<div class="st" id="st"></div>' +
        (videos.length
          ? '<div class="b">' + cards + '</div>' +
            '<div class="f"><label><input type="checkbox" id="all" checked>全选</label>' +
            '<button id="onlyhd" class="ghost" title="只勾选已标记为高清的视频">只选高清</button>' +
            '<button id="dl" class="ghost" title="下载选中视频的原画文件（走解析接口）">下载选中</button>' +
            '<span class="sp"></span>' +
            '<button id="add">添加选中素材（' + videos.length + '）</button></div>'
          : (meta.collecting
              ? '<div class="err collecting"><b>' + (meta.error || '正在采集该商品视频…') + '</b>' +
                (isDetailPage
                  ? '正在读取本页「视频分析」列表，抓到后自动入库，通常 5~10 秒…'
                  : '正在后台打开罗盘商品页抓取视频，通常 10~20 秒完成，请稍候…') +
                '</div>'
              : '<div class="err"><b>' + (meta.error || '暂无视频') + '</b>' +
                '罗盘该商品近期无带货视频，或账号数据额度已用尽。<br>可到百应商品详情页「带货内容」采集。</div>')) +
        '</div>';
      document.documentElement.appendChild(host);
      paintStatus(sr);

      sr.querySelector('.x').addEventListener('click', function () { host.remove(); });

      // ---- 点封面播放（直链失效时回退到抖音原视频）----
      function escAttr(s) {
        return String(s == null ? '' : s)
          .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
      }
      function openPlayer(v) {
        var oldP = sr.querySelector('.pl');
        if (oldP) oldP.remove();
        var share = String(v.shareUrl || ('https://www.douyin.com/video/' + v.vid));
        var box = document.createElement('div');
        box.className = 'pl';
        box.innerHTML =
          '<div class="box">' +
          '<div class="x">✕</div>' +
          '<div class="noplay" id="loading">正在解析播放地址…</div>' +
          '<div class="tip"><span>' + escAttr((v.title || '').slice(0, 46)) + '</span>' +
          '<a href="' + escAttr(share) + '" target="_blank" rel="noreferrer">抖音原视频</a></div>' +
          '</div>';
        sr.appendChild(box);
        box.querySelector('.x').addEventListener('click', function (e) { e.stopPropagation(); box.remove(); });
        box.addEventListener('click', function (e) { if (e.target === box) box.remove(); });

        var videoEl = null;
        function mount(src) {
          if (!src) return false;
          if (!videoEl) {
            videoEl = document.createElement('video');
            videoEl.controls = true;
            videoEl.autoplay = true;
            videoEl.playsInline = true;
            videoEl.setAttribute('playsinline', '');
            videoEl.preload = 'metadata';
            box.querySelector('.box').insertBefore(videoEl, box.querySelector('.tip'));
            videoEl.addEventListener('error', function () {
              if (box.querySelector('.noplay')) return;
              var tipEl = document.createElement('div');
              tipEl.className = 'noplay';
              tipEl.textContent = '这条直链已失效，点下面「抖音原视频」观看';
              box.querySelector('.box').insertBefore(tipEl, box.querySelector('.tip'));
            });
          }
          videoEl.src = src;
          var p = videoEl.play();
          if (p && p.catch) {
            p.catch(function () {
              // 浏览器拦了自动播放（异步回调丢手势）→ 给一个大播放按钮
              if (box.querySelector('.tap')) return;
              var tap = document.createElement('div');
              tap.className = 'tap';
              tap.textContent = '▶';
              tap.addEventListener('click', function (e) {
                e.stopPropagation();
                var r = videoEl.play();
                if (r && r.catch) r.catch(function () {});
                tap.remove();
              });
              box.querySelector('.box').appendChild(tap);
            });
          }
          return true;
        }

        var loading = box.querySelector('#loading');
        chrome.runtime.sendMessage(
          { type: 'RESOLVE_PLAY_URL', payload: { vid: String(v.vid) } },
          function (res) {
            var err = chrome.runtime.lastError;
            var url = res && res.ok && res.data && res.data.url;
            if (url) {
              if (loading) loading.remove();
              mount(url);
              return;
            }
            // 解析失败 → 退回已存直链（可能已过期）
            if (v.videoUrl && mount(v.videoUrl)) {
              if (loading) loading.remove();
              return;
            }
            if (loading) {
              loading.textContent =
                '解析失败：' + ((res && res.error) || (err && err.message) || '未知原因') +
                '，点下面「抖音原视频」观看';
            }
          }
        );
      }

      Array.prototype.forEach.call(sr.querySelectorAll('.cov[data-play]'), function (el) {
        el.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          var idx = Number(el.getAttribute('data-play'));
          var v = videos[idx];
          if (v) openPlayer(v);
        });
      });

      var addBtn = sr.querySelector('#add');
      if (!addBtn) return;
      function currentBoxes() {
        return Array.prototype.slice.call(sr.querySelectorAll('.b input[type=checkbox]'));
      }
      function syncAll() {
        // 实时查询 DOM，避免重渲染后引用失效导致计数错误
        var bs = currentBoxes();
        // 记录当前勾选（重渲染时用来恢复，避免「只选高清」被重置成全选）
        try {
          var keep = {};
          for (var bi = 0; bi < bs.length; bi++) {
            if (!bs[bi].checked) continue;
            var vi = Number(bs[bi].getAttribute('data-idx'));
            var vv2 = videos[vi];
            if (vv2 && vv2.vid) keep[String(vv2.vid)] = 1;
          }
          window.__dbxhSelVids = keep;
        } catch (e) { /* ignore */ }
        var n = 0;
        for (var i = 0; i < bs.length; i++) if (bs[i].checked) n++;
        addBtn.textContent = '添加选中素材（' + n + '）';
        addBtn.disabled = n === 0;
        var allNow = sr.querySelector('#all');
        if (allNow) allNow.checked = n > 0 && n === bs.length;
      }
      var allBox = sr.querySelector('#all');
      currentBoxes().forEach(function (b) { b.addEventListener('change', syncAll); });
      allBox.addEventListener('change', function () {
        currentBoxes().forEach(function (b) { b.checked = allBox.checked; });
        syncAll();
      });
      // 下载选中：逐个走解析接口拿原画直链，再交给浏览器下载
      var dlBtn = sr.querySelector('#dl');
      function bg(type, payload) {
        return new Promise(function (resolve, reject) {
          chrome.runtime.sendMessage({ type: type, payload: payload }, function (res) {
            if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
            if (!res || !res.ok) return reject(new Error((res && res.error) || '请求失败'));
            resolve(res.data);
          });
        });
      }
      if (dlBtn) {
        dlBtn.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          if (dlBtn.disabled) return;
          var picked = currentBoxes().filter(function (b) { return b.checked; })
            .map(function (b) {
              var i = Number(b.getAttribute('data-idx'));
              var vv = videos[i];
              if (vv) vv.__seq = i + 1;
              return vv;
            })
            .filter(Boolean);
          if (!picked.length) return;
          dlBtn.disabled = true;
          var ok = 0;
          var lastErr = '';
          function next(i) {
            if (i >= picked.length) {
              dlBtn.textContent = '✓ 已下载 ' + ok + '/' + picked.length;
              if (lastErr) dlBtn.title = String(lastErr).slice(0, 120);
              dlBtn.disabled = false;
              console.log('[抖包选品·罗盘]', '弹窗批量下载完成', ok + '/' + picked.length, lastErr || '');
              return;
            }
            var v = picked[i];
            dlBtn.textContent = '下载中 ' + (i + 1) + '/' + picked.length;
            var share = v.shareUrl || ('https://www.douyin.com/video/' + v.vid);
            bg('PARSE_VIDEO', { url: share })
              .then(function (d) {
                // 解析失败/空直链：退回采集时保存的直链
                var url = usablePlayUrl(d && d.url) ? d.url : (usablePlayUrl(v.videoUrl) ? v.videoUrl : '');
                if (!url) throw new Error('未拿到下载地址');
                return bg('DOWNLOAD_URL', {
                  url: url,
                  vid: v.vid,
                  productId: pid,
                  seq: v.__seq || 0,
                  filename: d.title || v.title || v.vid
                });
              })
              .then(function () { ok++; })
              .catch(function (err) {
                lastErr = (err && err.message) || '下载失败';
                console.warn('[抖包选品·罗盘]', '下载失败', v.vid, lastErr);
              })
              .then(function () { next(i + 1); });
          }
          next(0);
        });
      }

      // 只选高清：一键勾选带「高清」标签的视频
      var onlyHd = sr.querySelector('#onlyhd');
      if (onlyHd) {
        onlyHd.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          currentBoxes().forEach(function (b) {
            var idx = Number(b.getAttribute('data-idx'));
            var v = videos[idx];
            b.checked = !!(v && v.hd);
          });
          syncAll();
        });
      }
      syncAll();

      // 弹窗外露「更新提示文案」入口（采集各阶段实时反馈，不重建弹窗）
      window.__dbxhPanelHint = function (txt, opts) {
        try {
          if (sr.querySelectorAll('.card').length > 0) return; // 已有列表就不再改提示
          var b = sr.querySelector('.err b');
          var sub = sr.querySelector('.err');
          if (!b || !sub) return;
          b.textContent = txt;
          var tail = sub.querySelector('.hint-tail');
          if (!tail) {
            tail = document.createElement('div');
            tail.className = 'hint-tail';
            tail.style.cssText = 'margin-top:10px;font-size:12px';
            sub.appendChild(tail);
          }
          tail.innerHTML = '';
          if (opts && opts.url) {
            var a = document.createElement('a');
            a.href = opts.url;
            a.target = '_blank';
            a.rel = 'noreferrer';
            a.textContent = opts.label || '打开罗盘详情页查看';
            a.style.cssText = 'color:#FF3D6E;font-weight:600;text-decoration:none;margin-right:12px';
            tail.appendChild(a);
          }
          if (opts && opts.retry) {
            var rb = document.createElement('span');
            rb.textContent = '重试';
            rb.style.cssText = 'cursor:pointer;color:#7a5af8;font-weight:600;text-decoration:underline';
            rb.addEventListener('click', function () { try { opts.retry(); } catch (e) {} });
            tail.appendChild(rb);
          }
        } catch (e) { /* ignore */ }
      };

      // 弹窗已经就绪：把渲染入口暴露出去，收到 iframe 抓到的原始数据就能立刻显示（不等入库/轮询）
      window.__dbxhPanelFill = function (rawVideos) {
        try {
          if (!rawVideos || !rawVideos.length) return;
          if (sr.querySelectorAll('.card').length > 0) return; // 已有数据就不覆盖
          var mapped = [];
          for (var i = 0; i < rawVideos.length; i++) {
            var r = rawVideos[i] || {};
            if (!r.vid) continue;
            mapped.push({
              vid: String(r.vid),
              title: r.title || '',
              cover: r.cover || '',
              coverOrigin: r.cover || '',
              duration: r.duration || 0,
              author: r.author || '',
              publishTime: r.publishTime || 0,
              sizeBytes: r.sizeBytes || r.size_bytes || 0,
              hd: false,
              hdUrl: r.hdUrl || r.hd_url || '',
              hdParsedAt: '',
              videoUrl: r.videoUrl || r.video_url || '',
              shareUrl: 'https://www.douyin.com/video/' + r.vid
            });
          }
          if (!mapped.length) return;
          currentVideosCache = mapped;
          renderWithBan(mapped, { productId: pid, title: titleEl });
          console.log('[抖包选品·罗盘]', '弹窗直填 ' + mapped.length + ' 条（未等入库）');
        } catch (e) { /* ignore */ }
      };

      // 高清标签增量刷新：后端解析出一条就点亮一条（不重建弹窗，保留勾选状态）
      (function watchHd() {
        var tries = 0;
        var timer = setInterval(function () {
          tries++;
          if (tries > 40) { clearInterval(timer); return; }
          chrome.runtime.sendMessage(
            { type: 'GET_PRODUCT_VIDEOS', payload: { productId: pid } },
            function (res) {
              if (chrome.runtime.lastError || !res || !res.ok) return;
              var its = (res.data && res.data.items) || [];
              for (var k = 0; k < its.length; k++) {
                if (Number(its[k].hd_flag) !== 1) continue;
                for (var i = 0; i < videos.length; i++) {
                  if (videos[i].vid !== its[k].vid || videos[i].hd) continue;
                  videos[i].hd = true;
                  videos[i].hdUrl = its[k].hd_url || '';
                  var cb = sr.querySelector('.b input[type=checkbox][data-idx="' + i + '"]');
                  var card = cb && cb.closest('.card');
                  var info = card && card.querySelector('.info');
                  if (info && !info.querySelector('.hd')) {
                    var tags = info.querySelector('.tags');
                    if (!tags) {
                      tags = document.createElement('div');
                      tags.className = 'tags';
                      info.insertBefore(tags, info.firstChild);
                    }
                    var sp = document.createElement('span');
                    sp.className = 'hd';
                    sp.textContent = '高清';
                    tags.insertBefore(sp, tags.firstChild);
                  }
                  console.log('[抖包选品·罗盘]', '高清标签已点亮：' + (videos[i].title || videos[i].vid).slice(0, 16));
                }
              }
            }
          );
        }, 1500);
      })();

      addBtn.addEventListener('click', function () {
        var picked = currentBoxes().filter(function (b) { return b.checked; })
          .map(function (b) { return videos[Number(b.getAttribute('data-idx'))]; })
          .filter(Boolean);
        // 播放器/原画直链已判定不合规的直接剔除
        picked = picked.filter(function (v) {
          var d = v && dimsCache[v.vid];
          var pb = v && window.__dbxhProbe.cached(v);
          if (d && d.state === 'bad') return false;
          if (pb && pb.state === 'bad' && (pb.src === 'hd' || pb.src === 'meta')) return false;
          return true;
        });
        if (!picked.length) {
          addBtn.textContent = '所选素材均不合规';
          addBtn.disabled = false;
          return;
        }
        addBtn.disabled = true;
        addBtn.textContent = '检查尺寸…';
        window.__dbxhProbe.checkList(picked, { concurrency: 4, deadlineMs: 9000 }).then(function (ck) {
          ck = reconcileSkipped(ck);
          if (!ck.valid.length) {
            addBtn.textContent = '所选素材均不合规';
            addBtn.disabled = false;
            return;
          }
          var list = ck.valid;
          addBtn.textContent = '添加中 0/' + list.length;
          var done = 0, ok = 0, rejected = 0;
          list.forEach(function (v) {
            chrome.runtime.sendMessage(
              { type: 'ADD_VIDEO_MATERIAL', payload: { productId: pid, video: v } },
              function (res) {
                done++;
                if (!chrome.runtime.lastError && res && res.ok) {
                  ok++;
                  rememberAdded(v.vid, pid);
                } else if (res && isComplianceError(res.error)) {
                  rejected++;
                }
                addBtn.textContent = '添加中 ' + done + '/' + list.length;
                if (done === list.length) {
                  var skipped = ck.skipped.length + rejected;
                  addBtn.textContent = '✓ 已添加 ' + ok + '/' + list.length +
                    (skipped ? '，跳过 ' + skipped + ' 条不合规' : '');
                  addBtn.disabled = false;
                  console.log('[抖包选品·罗盘]', '弹窗批量添加完成', ok + '/' + list.length, '跳过不合规', skipped);
                }
              }
            );
          });
        });
      });
    }

    // 先查已有素材；没有就启动 iframe 采集并轮询
    setTimeout(function () {
      var titleEl = '';
      try { titleEl = window.__dbxhKw || ''; } catch (e) { /* ignore */ }
      if (!titleEl) {
        try {
          var inputs = document.querySelectorAll('input');
          for (var i = 0; i < inputs.length; i++) {
            if ((inputs[i].placeholder || '').indexOf('商品名') > -1) { titleEl = inputs[i].value || ''; break; }
          }
        } catch (e) { /* ignore */ }
      }

      if (!titleEl && isDetailPage) {
        try {
          var cands = document.querySelectorAll('[class*=product-name],[class*=productName],[class*=title]');
          for (var ci = 0; ci < cands.length; ci++) {
            var tx = (cands[ci].innerText || '').trim();
            if (tx && tx.length >= 6 && tx.length <= 120) { titleEl = tx; break; }
          }
          if (!titleEl) titleEl = (document.title || '').replace(/[-|].*$/, '').trim();
        } catch (e) { /* ignore */ }
      }

      // 扩展后台可能处于冷启动，消息首次会失败 → 重试 4 次（每次 1.2s）
      function fetchVideosRetry(attempt, cb) {
        chrome.runtime.sendMessage(
          { type: 'GET_PRODUCT_VIDEOS', payload: { productId: pid } },
          function (res) {
            var failed = chrome.runtime.lastError || !res || !res.ok;
            if (failed && attempt < 2) {
              console.log('[抖包选品·罗盘]', '查询视频失败(' + ((res && res.error) || (chrome.runtime.lastError && chrome.runtime.lastError.message) || '?') + ')，重试', attempt + 1);
              setTimeout(function () { fetchVideosRetry(attempt + 1, cb); }, 500);
              return;
            }
            cb(res);
          }
        );
      }

      fetchVideosRetry(0, function (res) {
          var items = (res && res.ok && res.data && res.data.items) || [];
          if (items.length) {
            renderWithBan(mapItems(items), { productId: pid, title: titleEl });
            console.log('[抖包选品·罗盘]', '弹窗展示已采集视频', items.length, '条');
            maybeProbeSizes(items, titleEl);
            maybeProbeHd(items, titleEl);
            return;
          }
          // 没有历史数据 → 起采集
          render([], { productId: pid, title: titleEl, error: '正在采集该商品视频…', collecting: true }, null);
          if (isDetailPage) {
            // 详情页：切到「视频分析」，后台 CDP 监听 flow_more 自动入库
            autoSwitchVideoTab(0);
          } else {
            startCollect();
          }
          pollVideos(function (videos, err) {
            if (videos.length) {
              renderWithBan(videos, { productId: pid, title: titleEl });
              console.log('[抖包选品·罗盘]', '弹窗视频已拉到', videos.length, '条（已同步公共素材库）');
              collectSettled = true;
              var stale = document.getElementById('dbxh-collect-frame');
              if (stale) stale.remove();
              if (collectTabId) {
                chrome.runtime.sendMessage({ type: 'CLOSE_COLLECT_TAB', payload: { tabId: collectTabId } }, function () {});
                collectTabId = 0;
              }
              // 新采集这批也要补大小 + 高清解析（原先只在「已有数据」路径触发）
              var rawItems = [];
              for (var q = 0; q < videos.length; q++) {
                rawItems.push({ vid: videos[q].vid, shareUrl: videos[q].shareUrl, hdParsedAt: videos[q].hdParsedAt, sizeBytes: videos[q].sizeBytes });
              }
              maybeProbeSizes(rawItems, titleEl);
              maybeProbeHd(rawItems, titleEl);
            } else {
              render([], { productId: pid, title: titleEl, error: err || '未采集到视频' });
              try {
                if (window.__dbxhPanelHint) {
                  window.__dbxhPanelHint('采集超时：20 秒内没拿到视频', {
                    url: 'https://compass.jinritemai.com/shop/chance/rank-product/detail?product_id=' +
                      encodeURIComponent(pid),
                    label: '打开罗盘详情页查看',
                    retry: restart
                  });
                }
              } catch (e) { /* ignore */ }
            }
          });
      });
    }, 300);
    }

    // 非详情页照旧自动启动；详情页需弹窗开关开启或 URL 带 dbxh_auto=1
    if (!isDetailPage) {
      startPanel();
      return;
    }
    if (/[?&]dbxh_auto=1/.test(location.search)) {
      try { document.documentElement.setAttribute('data-dbxh-auto', '1'); } catch (e) { /* ignore */ }
      startPanel();
      return;
    }
    try {
      chrome.runtime.sendMessage({ type: 'GET_STATE' }, function (res) {
        try {
          var s = (res && res.ok && res.data && res.data.settings) || {};
          if (!s.compassAutoCollect) return;
          var pages = Math.max(1, Math.min(Number(s.compassAutoPages) || 10, 60));
          // 下发到 DOM，供 MAIN world 的 compass-quota-hook 读取（跨 world 只能靠 DOM/存储）
          document.documentElement.setAttribute('data-dbxh-auto', '1');
          document.documentElement.setAttribute('data-dbxh-pages', String(pages));
          startPanel();
        } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
  })();

  console.log('[抖包选品·罗盘]', '罗盘内容脚本已就绪');
})();

  /* ---------- 插件升级提醒（非强制：顶部黄条；强制：全屏遮罩锁死） ---------- */
  (function checkUpdateNotice() {
    try {
      // 只在顶层页面显示（iframe 内不重复提示）
      if (window.top !== window) return;
      setTimeout(function () {
        chrome.runtime.sendMessage({ type: 'CHECK_UPDATE' }, function (res) {
          try {
            if (chrome.runtime.lastError || !res || !res.ok || !res.data) return;
            var d = res.data;
            if (!d.hasUpdate && !d.force) return;
            var ignored = '';
            try { ignored = localStorage.getItem('dbxh.skipVer') || ''; } catch (e) {}
            if (!d.force && ignored === d.latest) return;
            if (document.getElementById('dbxh-update-host')) return;

            var host = document.createElement('div');
            host.id = 'dbxh-update-host';
            host.style.cssText =
              'all:initial;position:fixed;left:0;top:0;width:100%;height:0;z-index:2147483647;';
            var sr = host.attachShadow({ mode: 'open' });
            var btn = d.url ? d.url : 'http://127.0.0.1:8765/dashboard';
            var notes = (d.notes || '').replace(/</g, '&lt;').slice(0, 90);

            if (d.force) {
              // 强制升级：全屏遮罩，挡掉所有操作
              host.style.height = '100%';
              sr.innerHTML =
                '<style>:host{all:initial}' +
                '.mask{position:fixed;inset:0;background:rgba(15,18,28,.72);display:flex;align-items:center;justify-content:center;' +
                'font:14px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;z-index:2147483647}' +
                '.box{width:420px;max-width:92vw;background:#fff;border-radius:14px;padding:26px 24px;text-align:center;' +
                'box-shadow:0 16px 48px rgba(0,0,0,.28)}' +
                '.t{font-size:17px;font-weight:700;color:#1f2329;margin-bottom:10px}' +
                '.v{color:#f53f3f;font-weight:700}' +
                '.n{color:#5c6270;font-size:13px;margin-bottom:18px;word-break:break-all}' +
                'a.go{display:inline-block;background:#FF3D6E;color:#fff;text-decoration:none;padding:10px 26px;' +
                'border-radius:999px;font-weight:600}' +
                '.tip{margin-top:12px;font-size:12px;color:#9096a3}</style>' +
                '<div class="mask"><div class="box">' +
                '<div class="t">插件需要升级后使用</div>' +
                '<div class="n">当前版本 <span class="v">v' + d.current + '</span>，最新版本 <span class="v">v' + d.latest + '</span><br>' +
                (notes ? notes + '<br>' : '') +
                '旧版本功能已停用，请下载安装最新版。</div>' +
                '<a class="go" href="' + btn + '" target="_blank" rel="noreferrer">立即下载 v' + d.latest + '</a>' +
                '<div class="tip">安装后在扩展管理页点「刷新」</div>' +
                '</div></div>';
            } else {
              sr.innerHTML =
                '<style>:host{all:initial}' +
                '.bar{position:fixed;left:0;right:0;top:0;z-index:2147483647;display:flex;align-items:center;gap:10px;' +
                'background:#fff7e6;border-bottom:1px solid #ffd591;padding:8px 14px;' +
                'font:13px/1.4 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#874d00}' +
                '.bar b{color:#d46b08}.sp{flex:1}' +
                'a.go{color:#fff;background:#fa8c16;text-decoration:none;padding:4px 12px;border-radius:999px;font-weight:600}' +
                '.x{cursor:pointer;color:#ad8b65;font-size:16px;line-height:1;padding:0 2px}</style>' +
                '<div class="bar"><span>发现新版本 <b>v' + d.latest + '</b>（当前 v' + d.current + '）' +
                (notes ? ' · ' + notes : '') + '</span>' +
                '<span class="sp"></span>' +
                '<a class="go" href="' + btn + '" target="_blank" rel="noreferrer">立即下载</a>' +
                '<span class="x" title="本版本不再提示">✕</span></div>';
              // 顶部条会盖住页面，给 body 让位
              try { document.documentElement.style.paddingTop = '34px'; } catch (e) {}
              var closeEl = sr.querySelector('.x');
              if (closeEl) closeEl.addEventListener('click', function () {
                try { localStorage.setItem('dbxh.skipVer', d.latest); } catch (e) {}
                try { document.documentElement.style.paddingTop = ''; } catch (e) {}
                host.remove();
              });
            }
            document.documentElement.appendChild(host);
            console.log('[抖包选品] 插件版本提示:', d.current, '→', d.latest, d.force ? '(强制)' : '');
          } catch (e) { /* ignore */ }
        });
      }, 1800);
    } catch (e) { /* ignore */ }
  })();

;

  /* ---------- React Fiber 桥（照千川看门狗方案）：直接调 onChange 切类目 ----------
   * 不能模拟点击 Cascader（React 不认）；必须在 MAIN world 里读 fiber.props 并调 onChange(vals, picked)
   * 参考文档：罗盘类目自动切换_代码与实现.md
   */


  /* content script 侧：读类目树 */
  function dbxhGetScopeTree() {
    return new Promise(function (resolve) {
      function onMsg(e) {
        var d = e.data;
        if (d && d.__dbxh && d.kind === 'scope_tree_result') {
          window.removeEventListener('message', onMsg);
          resolve(Array.isArray(d.tree) ? d.tree : []);
        }
      }
      window.addEventListener('message', onMsg);
      window.postMessage({ __dbxh: true, kind: 'scope_tree' }, '*');
      setTimeout(function () {
        window.removeEventListener('message', onMsg);
        resolve([]);
      }, 2500);
    });
  }

  /* content script 侧：下发切类目 */
  function dbxhSetScope(vals) {
    window.postMessage({ __dbxh: true, kind: 'scope_set', vals: (vals || []).map(String) }, '*');
  }

  /* 按类目名在树里找 [l1_id, l2_id]（打分匹配，文档 3.3 节） */
  function dbxhMatchScopeByNames(tree, names) {
    if (!tree || !tree.length || !names || !names.length) return null;
    var nameSet = {};
    names.forEach(function (n) { if (n) nameSet[String(n).trim()] = 1; });
    var nameHit = function (label) {
      if (!label) return false;
      // 只做精确匹配（含双向包含会误命中，如「家装建材」被「智能家居」的行业名扫到）
      return !!nameSet[label];
    };
    var best = null;
    (function dfs(list, path) {
      for (var i = 0; i < list.length; i++) {
        var node = list[i];
        var v = String(node.v || '').trim();
        var l = String(node.l || '').trim();
        var score = nameHit(l) ? 1 : 0;
        var depth = path.length + 1;
        if (score && (!best || depth > best.depth || (depth === best.depth && score > best.s))) {
          best = { depth: depth, s: score, vals: path.concat([v]) };
        }
        dfs(node.children || [], path.concat([v]));
      }
    })(tree, []);
    // 只取两级（行业 + 一级类目），不要往下钻三四级（会切到更窄的类目导致数据少）
    return best && best.depth >= 2 ? best.vals.slice(0, 2) : null;
  }


  /* 用 Fiber 桥切类目（替代模拟点击） */
  function dbxhSwitchCategoryByFiber(l1Name, l2Name) {
    return dbxhGetScopeTree().then(function (tree) {
      if (!tree || !tree.length) {
        console.log('[抖包选品·罗盘]', 'Fiber 桥没拿到类目树');
        return false;
      }
      var vals = dbxhMatchScopeByNames(tree, [l2Name, l1Name]);
      if (!vals || !vals.length) {
        console.log('[抖包选品·罗盘]', 'Fiber 桥匹配不到类目:', l1Name, '/', l2Name);
        return false;
      }
      dbxhSetScope(vals);
      console.log('[抖包选品·罗盘]', 'Fiber 桥已下发切类目:', vals.join(','));
      return true;
    });
  }

  /* ---------- 接收 background 的 CDP Network 抓到的榜单视频 ---------- */
  try {
    chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
      if (!msg || msg.type !== 'RANK_VIDEOS_FROM_CDP') return;
      var list = Array.isArray(msg.videos) ? msg.videos : [];
      var pid = String(msg.productId || '').trim();
      if (!pid || !list.length) return;
      console.log('[抖包选品·罗盘] CDP-NET 收到榜单视频:', list.length, '条 (pid=' + pid.slice(-6) + ')');
      try {
        chrome.runtime.sendMessage(
          { type: 'PUSH_COMPASS_VIDEOS', payload: { productId: pid, videos: list } },
          function (res) {
            console.log('[抖包选品·罗盘] CDP-NET 入库', list.length, '条:', (res && res.ok) ? '成功' : '失败');
            if (res && res.ok) {
              try { window.__dbxhCollectDone = true; } catch (e1) {}
              setTimeout(function () {
                try {
                  chrome.runtime.sendMessage({ type: 'GET_PRODUCT_VIDEOS', payload: { productId: pid } }, function (r2) {
                    try {
                      if (r2 && r2.ok && r2.data && r2.data.items && r2.data.items.length && typeof window.__dbxhPanelFill === 'function') {
                        window.__dbxhPanelFill(r2.data.items);
                      }
                    } catch (e2) {}
                  });
                } catch (e3) {}
              }, 1000);
            }
          }
        );
      } catch (e) {}
      sendResponse({ ok: true });
      return true;
    });
  } catch (e) { /* ignore */ }

  /* ---------- 接收罗盘榜单视频（照千川：rank_src:true，按接口里的 product_id 入库） ---------- */
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || !d.__dbxh || d.type !== 'COMPASS_RANK_VIDEOS') return;
    var list = Array.isArray(d.videos) ? d.videos : [];
    var pid = String(d.productId || '').trim();
    if (!pid || !list.length) return;
    console.log('[抖包选品·罗盘] 收到榜单视频:', list.length, '条 (pid=' + pid.slice(-6) + ', rank_src=' + !!d.rank_src + ')');
    var vids = [];
    var skipped = 0;
    for (var i = 0; i < list.length; i++) {
      var v = list[i] || {};
      // 只入库 15~25 位抖音作品ID；罗盘榜单的 11 位商品视频ID 拼不出可播放链接
      if (!/^\d{15,25}$/.test(String(v.vid || ''))) { skipped++; continue; }
      vids.push({
        vid: String(v.vid),
        title: String(v.title || ''),
        cover: String(v.cover || ''),
        author: String(v.author || ''),
        videoUrl: String(v.videoUrl || ''),
        duration: Number(v.duration || 0),
        shareUrl: String(v.shareUrl || ('https://www.douyin.com/video/' + v.vid)),
        publishTime: Number(v.publishTime || 0),
        sizeBytes: 0
      });
    }
    if (skipped) console.log('[抖包选品·罗盘] 榜单视频跳过 ' + skipped + ' 条（非 15~25 位作品ID）');
    if (!vids.length) return;
    try {
      chrome.runtime.sendMessage(
        { type: 'PUSH_COMPASS_VIDEOS', payload: { productId: pid, videos: vids } },
        function (res) {
          console.log('[抖包选品·罗盘] 榜单视频入库', vids.length, '条:', (res && res.ok) ? '成功' : '失败');
          if (res && res.ok) {
            try { window.__dbxhCollectDone = true; } catch (e1) { /* ignore */ }
            setTimeout(function () {
              try {
                chrome.runtime.sendMessage({ type: 'GET_PRODUCT_VIDEOS', payload: { productId: pid } }, function (r2) {
                  try {
                    if (r2 && r2.ok && r2.data && r2.data.items && r2.data.items.length && typeof window.__dbxhPanelFill === 'function') {
                      window.__dbxhPanelFill(r2.data.items);
                    }
                  } catch (e2) { /* ignore */ }
                });
              } catch (e3) { /* ignore */ }
            }, 1200);
          }
        }
      );
    } catch (e) { /* ignore */ }
  });

  /* ---------- 接收 MAIN world 抓到的整页视频（罗盘视频分析表） ----------
   * 数据来源：compass-inject.js 从 React Fiber props.data 拿的 10 条记录
   * 字段：video_base_info.{video_id, video_title, video_url, video_image, video_duration}
   */
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || !d.__dbxh || d.kind !== 'compass_videos') return;
    var pid = String(d.pid || window.__dbxhPid || (location.href.match(/[?&]dbxh_pid=(\d+)/) || [])[1] || '');
    if (!pid) { console.log('[抖包选品·罗盘] 整页视频：无 pid，跳过入库'); return; }
    var list = Array.isArray(d.videos) ? d.videos : [];
    var vids = [];
    var skipped = 0;
    for (var i = 0; i < list.length; i++) {
      var v = list[i] || {};
      var b = v.video_base_info || {};
      // 只认 15~25 位抖音作品ID：优先 aweme 系列字段，罗盘的 video_id 可能是 11 位商品视频ID
      var cands = [b.aweme_item_id, b.aweme_id, v.aweme_item_id, v.aweme_id, b.video_id, v.video_id];
      var vid = '';
      for (var ci = 0; ci < cands.length; ci++) {
        var cc = String(cands[ci] == null ? '' : cands[ci]).trim();
        if (/^\d{15,25}$/.test(cc)) { vid = cc; break; }
      }
      if (!vid) { skipped++; continue; }
      if (b.video_id) {
        // 视频分析页格式（video_base_info）
        vids.push({
          vid: vid,
          title: String(b.video_title || ''),
          cover: String(b.video_image || ''),
          author: String(((v.author_info || {}).author_nick_name) || ''),
          videoUrl: String(b.video_url || ''),
          duration: b.video_duration ? Math.round(b.video_duration / 1000) : 0,
          shareUrl: 'https://www.douyin.com/video/' + vid,
          publishTime: Number(b.create_time || 0),
          sizeBytes: 0
        });
      } else {
        // 商品榜浮层格式（video_list：video_id/video_name/video_play_url/video_img/author_name/publish_ts）
        vids.push({
          vid: vid,
          title: String(v.video_name || ''),
          cover: String(v.video_img || ''),
          author: String(v.author_name || ''),
          videoUrl: String(v.video_play_url || ''),
          duration: 0,
          shareUrl: 'https://www.douyin.com/video/' + vid,
          publishTime: Number(v.publish_ts || 0),
          sizeBytes: 0
        });
      }
    }
    if (skipped) console.log('[抖包选品·罗盘] 整页视频跳过 ' + skipped + ' 条（非 15~25 位作品ID）');
    if (!vids.length) return;
    console.log('[抖包选品·罗盘] 整页视频入库:', vids.length, '条', vids.slice(0, 2).map(function (x) { return x.vid; }).join(','));
    try {
      chrome.runtime.sendMessage(
        { type: 'PUSH_COMPASS_VIDEOS', payload: { productId: pid, videos: vids } },
        function (res) {
          console.log('[抖包选品·罗盘] 整页视频入库结果:', (res && res.ok) ? '成功' : '失败');
          if (res && res.ok) {
            try { window.__dbxhCollectDone = true; } catch (e1) { /* ignore */ }
            setTimeout(function () {
              try {
                chrome.runtime.sendMessage(
                  { type: 'GET_PRODUCT_VIDEOS', payload: { productId: pid } },
                  function (r2) {
                    try {
                      if (r2 && r2.ok && r2.data && r2.data.items && r2.data.items.length) {
                        if (typeof window.__dbxhPanelFill === 'function') window.__dbxhPanelFill(r2.data.items);
                      }
                    } catch (e2) { /* ignore */ }
                  }
                );
              } catch (e3) { /* ignore */ }
            }, 1200);
          }
        }
      );
    } catch (e) { /* ignore */ }
  });
