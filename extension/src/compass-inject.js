/* 抖包选品 · 罗盘 MAIN world 注入脚本
 * 职责：读 React Fiber 的类目 Cascader props（options + onChange），并提供 onChange 直调桥。
 * 为什么必须 MAIN world：__reactFiber$ 是页面 JS 环境的 expando，隔离世界拿不到。
 */
(function () {
  'use strict';
  if (window.__DBXH_MAIN_LOADED__) return;
  window.__DBXH_MAIN_LOADED__ = true;

  /* ---------------- 挂起「登录态检查」，避免未选店铺时立刻跳登录页 ----------------
   * 罗盘的跳转判断靠这几个接口串联：
   *   /ecomauth/loginv1/common_login_check
   *   /ecomauth/loginv1/get_account_info
   *   https://fxg-sso.jinritemai.com/passport/sso/aff/check_login/
   * 把它们挂起（永不返回）后，页面会停在详情页，详情数据接口照常返回真实数据。
   * 登录页自身不拦截，方便用户重新选择店铺。
   */
  (function holdLoginCheck() {
    try {
      if (/^\/login/.test(location.pathname)) return;   // 登录页不拦
      var RE = /ecomauth\/loginv1\/(common_login_check|get_account_info|get_login_info)|passport\/sso\/aff\/check_login/i;
      var enabled = false;   // 默认关闭：只在 URL 显式带 dbxh_hold=1 时启用
      try {
        if (/[?&]dbxh_hold=1/.test(location.search)) enabled = true;
      } catch (e) { /* ignore */ }
      if (!enabled) return;

      var of = window.fetch;
      if (typeof of === 'function') {
        window.fetch = function (input) {
          var u = typeof input === 'string' ? input : (input && input.url) || '';
          if (RE.test(String(u))) {
            try { console.log('[抖包选品·罗盘] 已挂起登录校验', String(u).split('?')[0]); } catch (e) { /* ignore */ }
            return new Promise(function () { /* 永不 resolve */ });
          }
          return of.apply(this, arguments);
        };
      }

      var ox = XMLHttpRequest.prototype.open;
      var os = XMLHttpRequest.prototype.send;
      var blocked = new WeakMap();
      XMLHttpRequest.prototype.open = function (method, url) {
        try { blocked.set(this, RE.test(String(url || ''))); } catch (e) { /* ignore */ }
        return ox.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function () {
        if (blocked.get(this)) {
          try { console.log('[抖包选品·罗盘] 已挂起登录校验(XHR)'); } catch (e) { /* ignore */ }
          return;
        }
        return os.apply(this, arguments);
      };
    } catch (e) { /* ignore */ }
  })();

  function findCascaderProps() {
    var result = [];
    var els = document.querySelectorAll('.aurora-cascader');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!el.offsetParent) continue;
      var node = el, fiberKey = null;
      for (var j = 0; j < 10 && node; j++, node = node.parentElement) {
        fiberKey = Object.keys(node).find(function (k) {
          return k.indexOf('__reactFiber') === 0 || k.indexOf('__reactInternalInstance') === 0;
        });
        if (fiberKey) break;
      }
      if (!fiberKey) continue;
      var fiber = node[fiberKey];
      for (var u = 0; u < 80 && fiber; u++, fiber = fiber.return) {
        var props = fiber.memoizedProps || fiber.pendingProps;
        if (props && Array.isArray(props.options) && typeof props.onChange === 'function') {
          result.push(props);   // 不 break：Cascader 自己的 + 外层业务组件的都要（后者才真正改 state）
        }
      }
    }
    return result;
  }

  function toTree(list, depth) {
    return (Array.isArray(list) ? list : []).map(function (o) {
      return {
        v: String(o.value !== undefined ? o.value : (o.cate_id !== undefined ? o.cate_id : '')),
        l: String(o.label !== undefined ? o.label : (o.cate_name !== undefined ? o.cate_name : (o.name || ''))),
        children: depth < 4 ? toTree(o.children, depth + 1) : undefined
      };
    });
  }

  function setScope(vals) {
    vals = (vals || []).map(String);
    var ok = false;
    var propsList = findCascaderProps();
    for (var i = 0; i < propsList.length; i++) {
      var p = propsList[i];
      try {
        var picked = [], list = p.options;
        for (var k = 0; k < vals.length; k++) {
          var v = vals[k];
          var opt = (list || []).find(function (x) {
            return String(x.value !== undefined ? x.value : x.cate_id) === v;
          });
          if (!opt) break;
          picked.push(opt);
          list = opt.children;
        }
        if (vals.length && picked.length === vals.length) {
          p.onChange(vals, picked);
          ok = true;
        }
      } catch (e) { /* ignore */ }
    }
    return ok;
  }

  /* ---------- 罗盘视频分析表：从 React Fiber 拿整页 10 条视频（照千川文档） ---------- */
  function getFiber(el) {
    var keys = Object.keys(el);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0) return el[k];
    }
    return null;
  }

  function findPageData(fiber) {
    var f = fiber, i = 0;
    while (f && i++ < 80) {
      var p = f.memoizedProps;
      if (p && Array.isArray(p.data) && p.data.some(function (x) {
        return x && typeof x === 'object' && x.video_base_info;
      })) return p.data;
      f = f.return;
    }
    return null;
  }

  function findRowRecord(fiber) {
    var f = fiber, i = 0;
    var keys = ['record', 'rowData', 'data', 'item', 'row'];
    while (f && i++ < 30) {
      var p = f.memoizedProps;
      if (p && typeof p === 'object') {
        for (var k = 0; k < keys.length; k++) {
          var v = p[keys[k]];
          if (v && typeof v === 'object' && !Array.isArray(v) && v.video_base_info) return v;
        }
      }
      f = f.return;
    }
    return null;
  }

  /* ---------- 行/播放器数据桥：把 React Fiber 里的视频基础字段写回 DOM ----------
   * 隔离世界拿不到 __reactFiber$，行内匹配只能靠封面/标题启发式，容易把
   * 「上一个视频」的尺寸套到当前行。这里按行把真实 video_id 写到 <html> 上，
   * 隔离世界优先用它绑定行按钮、识别播放器当前在播的视频。
   */
  var BRIDGE_ATTR = 'data-dbxh-compass-rows';
  var BRIDGE_BAGS = ['base_info', 'baseInfo', 'video_base_info', 'videoBaseInfo',
    'video_info', 'videoInfo', 'item_base_info', 'itemBaseInfo', 'aweme_info', 'awemeInfo', 'item'];
  var BRIDGE_ID_KEYS = ['video_id', 'aweme_id', 'videoId', 'awemeId'];
  var BRIDGE_ID_EXTRA = ['item_id', 'itemId'];
  var BRIDGE_REF_KEYS = ['video_ref', 'videoRef'];
  // 抖音作品ID是 18~20 位纯数字；合集ID/达人抖音号/商品ID长度不同，
  // 当成 video_id 拿去解析必然失败，还会把行绑到别的视频上
  var BRIDGE_VID_RE = /^\d{18,20}$/;
  var bridgeSig = '';
  var bridgeAt = 0;

  function bStr(v) {
    if (typeof v === 'string') return v.trim();
    if (Array.isArray(v)) {
      for (var i = 0; i < v.length; i++) { var s = bStr(v[i]); if (s) return s; }
      return '';
    }
    if (v && typeof v === 'object') return bStr(v.url || v.url_list || v.uri || v.src || '');
    return '';
  }

  function bNum(v) {
    var n = Number(v);
    return isFinite(n) ? n : 0;
  }

  // 只接受字符串/数字 ID，避免把对象 String 成 "[object Object]"
  function bIdText(v) {
    if (typeof v === 'string') return v.trim();
    if (typeof v === 'number' && isFinite(v)) return String(v);
    return '';
  }

  function bHasKey(node, keys) {
    for (var i = 0; i < keys.length; i++) {
      if (node[keys[i]] != null && String(node[keys[i]]).trim()) return true;
    }
    return false;
  }

  function bFind(node, depth, chain, seen, keys) {
    if (!node || typeof node !== 'object' || depth > 4 || seen.indexOf(node) !== -1) return null;
    seen.push(node);
    var next = chain.concat([node]);
    if (bHasKey(node, keys)) return { node: node, chain: next };
    var keysAll = BRIDGE_BAGS.concat(Object.keys(node));
    for (var i = 0; i < keysAll.length; i++) {
      var child = node[keysAll[i]];
      if (child && typeof child === 'object') {
        var found = bFind(child, depth + 1, next, seen, keys);
        if (found) return found;
      }
    }
    return null;
  }

  function bPick(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
    var found = bFind(record, 0, [], [], BRIDGE_ID_KEYS) ||
      bFind(record, 0, [], [], BRIDGE_REF_KEYS);
    if (!found) return null;

    // 外层先铺、内层覆盖：video_id 在最内层，封面/标题可能散落在父层
    var merged = {};
    for (var i = 0; i < found.chain.length; i++) {
      var layer = found.chain[i];
      for (var k in layer) {
        if (Object.prototype.hasOwnProperty.call(layer, k)) merged[k] = layer[k];
      }
    }

    var ids = [];
    var m, tv;
    for (m = 0; m < BRIDGE_ID_KEYS.length; m++) {
      tv = bIdText(merged[BRIDGE_ID_KEYS[m]]);
      if (tv) ids.push(tv);
    }
    for (m = 0; m < BRIDGE_ID_EXTRA.length; m++) {
      tv = bIdText(merged[BRIDGE_ID_EXTRA[m]]);
      if (tv) ids.push(tv);
    }
    var vid = '';
    for (m = 0; m < ids.length; m++) {
      if (BRIDGE_VID_RE.test(ids[m])) { vid = ids[m]; break; }
    }
    if (!vid && ids.length) vid = ids[0];
    var ref = '';
    for (m = 0; m < BRIDGE_REF_KEYS.length; m++) {
      tv = bIdText(merged[BRIDGE_REF_KEYS[m]]);
      if (tv) { ref = tv; break; }
    }
    if (!vid && !ref) return null;

    var author = merged.author_info || merged.authorInfo || {};
    return {
      video_id: vid,
      video_ref: ref,
      video_url: bStr(merged.video_url || merged.video_play_url || merged.play_url ||
        merged.videoUrl || merged.playUrl),
      video_image: bStr(merged.video_image || merged.video_cover || merged.video_cover_url ||
        merged.cover || merged.cover_url || merged.poster),
      video_title: bStr(merged.video_title || merged.title || merged.desc || merged.item_title),
      author_name: bStr(author.author_nick_name || author.nick_name || author.nickName ||
        merged.author_nick_name || merged.author_name),
      video_duration: bNum(merged.video_duration != null ? merged.video_duration : merged.duration)
    };
  }

  function bRowSiblings(row) {
    var out = [];
    var parent = row && row.parentElement;
    if (!parent) return out;
    for (var c = parent.firstElementChild; c; c = c.nextElementSibling) {
      if (c.tagName !== 'TR') continue;
      if (c.getAttribute('aria-hidden') === 'true' || String(c.className || '').indexOf('measure') !== -1) continue;
      out.push(c);
    }
    return out;
  }

  function bRowBase(row) {
    var sibs = bRowSiblings(row);
    var rowIdx = sibs.indexOf(row);
    var fiber = getFiber(row), hop = 0;
    while (fiber && hop++ < 50) {
      var p = fiber.memoizedProps || fiber.pendingProps;
      if (p && typeof p === 'object') {
        var direct = bPick(p.record) || bPick(p.rowData) || bPick(p.item);
        if (direct) return direct;
        var keys = Object.keys(p);
        for (var k = 0; k < keys.length; k++) {
          if (!/^(record|row|rowData|item|current|video)/i.test(keys[k])) continue;
          var val = p[keys[k]];
          if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
          var hit = bPick(val);
          if (hit) return hit;
        }
        // 行组件没拿到 record 时，用表格 dataSource 按行序号兜底
        if (rowIdx >= 0 && sibs.length) {
          var arrKeys = ['data', 'dataSource', 'records', 'rows', 'list'];
          for (var a = 0; a < arrKeys.length; a++) {
            var arr = p[arrKeys[a]];
            if (!Array.isArray(arr) || arr.length !== sibs.length) continue;
            var cand = bPick(arr[rowIdx]);
            if (cand) return cand;
          }
        }
      }
      fiber = fiber.return;
    }
    return null;
  }

  // 播放器浮层：从 dorami 播放器容器的 Fiber 里找「当前在播」的视频
  function bPlayerBase() {
    var containers = document.querySelectorAll('[class*="dorami-video-player-container"]');
    if (!containers.length) return null;
    var titleEl = document.querySelector('[class*="dorami-video-title"]');
    var domTitle = titleEl ? String(titleEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
    var matched = null, fallback = null;
    for (var c = 0; c < containers.length && !matched; c++) {
      var f = getFiber(containers[c]), hop = 0;
      while (f && hop++ < 30) {
        var p = f.memoizedProps;
        if (p && typeof p === 'object') {
          var keys = Object.keys(p);
          for (var k = 0; k < keys.length; k++) {
            if (!/video|record|item|current|aweme/i.test(keys[k])) continue;
            var v = p[keys[k]];
            if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
            var base = bPick(v);
            if (!base) continue;
            if (!domTitle) { if (!fallback) fallback = base; continue; }
            if (!base.video_title) continue;
            var t = String(base.video_title).replace(/\s+/g, ' ').trim();
            // 必须和播放器标题对得上，避免拿到表格里其他行的视频
            if (t === domTitle || domTitle.indexOf(t) !== -1 || t.indexOf(domTitle) !== -1) {
              matched = base;
              break;
            }
          }
        }
        if (matched) break;
        f = f.return;
      }
    }
    return matched || fallback;
  }

  function publishRowBridge(force) {
    // 只在商品竞对详情页做行数据桥，其他罗盘页面不必扫 Fiber
    try { if (location.pathname.indexOf('/rank-product/detail') === -1) return; } catch (e) { return; }
    var now = Date.now();
    if (!force && now - bridgeAt < 600) return;
    bridgeAt = now;
    var rows = document.querySelectorAll('tr[class*="table-row-level-0"]');
    if (!rows.length) return;
    var out = [], player = null;
    try {
      for (var i = 0; i < rows.length; i++) {
        var base = bRowBase(rows[i]);
        if (!base) continue;
        // React 重渲染会丢掉自建属性，这里每轮补回（内容脚本也依赖它绑定行按钮）
        if (base.video_id) rows[i].setAttribute('data-dbxh-vid', base.video_id);
        if (base.video_ref) rows[i].setAttribute('data-dbxh-ref', base.video_ref);
        out.push({ index: i, base: base });
      }
      player = bPlayerBase();
    } catch (e) {
      return;
    }
    var sig = JSON.stringify(out.map(function (e) {
      return [e.index, e.base.video_id || '', e.base.video_ref || '', (e.base.video_title || '').slice(0, 16)];
    })) + '|' + (player ? (player.video_id || '') + '|' + (player.video_ref || '') : '');
    // force：内容脚本按需请求时即便数据没变也要重发（行元素重建后属性丢了，需要重绑）
    if (sig === bridgeSig && !force) return;
    bridgeSig = sig;
    try {
      document.documentElement.setAttribute(BRIDGE_ATTR, JSON.stringify({
        t: now, rows: out, player: player
      }));
      document.dispatchEvent(new CustomEvent('dbxh-compass-rows'));
    } catch (e) { /* ignore */ }
  }

  // 内容脚本按需请求立即重扫（代替纯轮询：翻页/行重建后能第一时间拿到绑定）
  document.addEventListener('dbxh-compass-row-request', function () {
    try { publishRowBridge(true); } catch (e) { /* ignore */ }
  });

  var lastVideoSig = '';
  var sentRankSigs = Object.create(null);   // 商品榜每行视频去重（pid|vids）
  var panelPid = '';                        // 面板商品 ID：非空时严格匹配，只入库该商品
  try {
    var mInit = location.href.match(/[?&]dbxh_pid=(\d+)/);
    if (mInit) panelPid = mInit[1];         // 注入早于 URL 清理，先抢一份
  } catch (e) { /* ignore */ }
  function scanVideoRows() {
    try {
      var rows = document.querySelectorAll("table tbody tr, [class*='table'] [class*='-row']");
      var pageData = null;
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        if (row.parentElement && row.parentElement.closest('[data-dbxh-vid]')) continue;
        var fiber = getFiber(row);
        if (!fiber) continue;
        if (!pageData) pageData = findPageData(fiber);
        if (!pageData || !pageData.length) continue;
        var rec = findRowRecord(fiber);
        if (!rec) {
          var sibs = Array.prototype.slice.call(row.parentElement.children).filter(function (x) {
            return x.tagName === row.tagName && !x.hasAttribute('aria-hidden');
          });
          var idx = sibs.indexOf(row);
          if (idx >= 0 && sibs.length === pageData.length) rec = pageData[idx];
        }
        if (rec && rec.video_base_info && rec.video_base_info.video_id) {
          var vid = String(rec.video_base_info.video_id);
          if (!BRIDGE_VID_RE.test(vid)) continue;
          if (row.getAttribute('data-dbxh-vid') !== vid) row.setAttribute('data-dbxh-vid', vid);
        }
      }
      // 整页上报（vid 签名变化才发）
      if (pageData && pageData.length) {
        var sig = pageData.map(function (r) {
          return (r.video_base_info || {}).video_id || '';
        }).filter(Boolean).sort().join(',');
        if (sig && sig !== lastVideoSig) {
          lastVideoSig = sig;
          window.postMessage({ __dbxh: true, kind: 'compass_videos', videos: pageData }, '*');
          console.log('[抖包选品·罗盘] 已抓取整页视频:', pageData.length, '条');
        }
      }

      // ---- 商品榜「带货短视频」：行 record.product_info.id + videoWrapper 的 props.list（2026-10-26 实测）----
      // DOM 类名已从 videoItem-* 改成 videoWrapper-* / moreVideo-*，老逻辑已失效；且数据不依赖悬浮。
      var rankRows = document.querySelectorAll('tr[class*="aurora-table-row"]');
      for (var ri = 0; ri < rankRows.length; ri++) {
        var tr = rankRows[ri];
        if (tr.className.indexOf('measure') !== -1) continue;

        var recPid = '';
        var rf = getFiber(tr);
        var rHop = 0;
        while (rf && rHop++ < 30) {
          var rp = rf.memoizedProps;
          if (rp && rp.record && rp.record.product_info) {
            recPid = String(rp.record.product_info.id || rp.record.product_info.product_id || '');
            break;
          }
          rf = rf.return;
        }
        if (!recPid) continue;

        var wrap = tr.querySelector('[class*=videoWrapper]');
        if (!wrap) continue;
        var wf = getFiber(wrap);
        var wHop = 0, vList = null;
        while (wf && wHop++ < 60) {
          var wp = wf.memoizedProps;
          if (wp && Array.isArray(wp.list) && wp.list.length && wp.list[0] && wp.list[0].video_id) {
            vList = wp.list;
            break;
          }
          wf = wf.return;
        }
        if (!vList || !vList.length) continue;

        // 严格按商品 ID 匹配：只在面板商品 ID === 该行商品 ID 时入库
        if (panelPid && String(panelPid) !== String(recPid)) continue;

        var rSig = recPid + '|' + vList.map(function (x) { return String(x.video_id || ''); }).filter(Boolean).sort().join(',');
        if (!rSig || sentRankSigs[rSig]) continue;
        sentRankSigs[rSig] = 1;
        window.postMessage(
          { __dbxh: true, kind: 'compass_videos', pid: recPid, videos: vList, src: 'rank_video_list' },
          '*'
        );
        console.log('[抖包选品·罗盘] 命中目标商品视频:', recPid, vList.length, '条');
      }

      // ---- 商品榜「带货短视频」浮层：数据在 record.video_list（实测结构）----
      var floatItems = document.querySelectorAll('.videoItem-taMVjW, [class*=videoItem]');
      if (floatItems.length) {
        var fFiber = getFiber(floatItems[0]);
        if (fFiber) {
          var ff = fFiber, fd = 0;
          while (ff && fd++ < 80) {
            var fp = ff.memoizedProps;
            if (fp && fp.record && Array.isArray(fp.record.video_list) && fp.record.video_list.length) {
              var vList = fp.record.video_list;
              var fSig = vList.map(function (x) { return String(x.video_id || ''); }).filter(Boolean).sort().join(',');
              if (fSig && fSig !== lastVideoSig) {
                lastVideoSig = fSig;
                // 给每个卡片标记 vid
                for (var vi = 0; vi < floatItems.length && vi < vList.length; vi++) {
                  var vv = vList[vi] || {};
                  if (vv.video_id) floatItems[vi].setAttribute('data-dbxh-vid', String(vv.video_id));
                }
                window.postMessage({ __dbxh: true, kind: 'compass_videos', videos: vList, src: 'video_list' }, '*');
                console.log('[抖包选品·罗盘] 已抓取浮层视频:', vList.length, '条');
              }
              break;
            }
            ff = ff.return;
          }
        }
      }

    } catch (e) { /* ignore */ }
    // 单独 try：前面任一采集逻辑抛错也不能影响行数据桥
    try { publishRowBridge(); } catch (e) { /* ignore */ }
  }
  setInterval(scanVideoRows, 800);
  setTimeout(scanVideoRows, 3000);

  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || !d.__dbxh) return;
    if (d.kind === 'scope_tree') {
      var p = findCascaderProps()[0];
      window.postMessage({
        __dbxh: true,
        kind: 'scope_tree_result',
        tree: toTree(p ? p.options : [], 0)
      }, '*');
    }
    if (d.kind === 'set_pid' && d.pid) {
      panelPid = String(d.pid);
    }
    if (d.kind === 'want_videos') {
      lastVideoSig = '';
      scanVideoRows();
    }
    if (d.kind === 'scope_set') {
      var ok = setScope(d.vals);
      window.postMessage({ __dbxh: true, kind: 'scope_set_result', ok: ok }, '*');
    }
  });

  console.log('[抖包选品·罗盘] MAIN world 注入脚本已就绪');
})();
