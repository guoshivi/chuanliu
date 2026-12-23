/* 抖包选品辅助 · 页面桥接脚本（运行在页面主世界）
 * 职责：被动监听巨量百应选品库/选品广场接口返回，抽取商品对象，通过 postMessage 交给隔离世界的内容脚本。
 * 不修改页面 DOM，不阻断任何请求。
 */
(function () {
  'use strict';
  if (window.__DBXH_BRIDGE_LOADED__) return;
  window.__DBXH_BRIDGE_LOADED__ = true;

  var TAG = '[抖包选品]';
  var seenSignature = Object.create(null);
  var lastPostAt = 0;

  // 只关心这些接口形态（选品库 feed / 搜索 / 选品车 / 选品广场）
  var HINTS = [
    /\/pc\/selection\/common\//i,
    /\/pc\/selection\/(feed|search)\//i,
    /\/pc\/selection\/decision\//i,
    /\/pc\/picking\/pool/i,
    /\/pc\/selection_square\//i,
    /\/api\/buyin\/matching\//i,
    /\/pc\/selection_tool\//i
  ];

  function isCandidateUrl(url) {
    if (!url) return false;
    var s = String(url);
    if (s.indexOf('jinritemai.com') === -1 && s.charAt(0) !== '/') return false;
    for (var i = 0; i < HINTS.length; i++) {
      if (HINTS[i].test(s)) return true;
    }
    return false;
  }

  /* ======================= 临时调试（确认完可删除） =======================
   * 目的：确认「商品推广」页(/merch-promoting)的接口里到底有没有「商品分类」字段、
   *       以及商品列表走的是哪个接口。只打日志，不改变任何采集行为。
   * 生效范围：仅 /merch-promoting 页面，或 URL 带 dbxh_debug=1。
   * 日志前缀：[抖包选品]·调试
   */
  var CAT_KEY_RE = /cate|categor|类目|品类|fenlei|industry|行业/i;
  var CAT_SKIP_RE = /img|image|icon|url|link|desc|bg|color/i;
  var debugSeen = Object.create(null);

  function debugOn() {
    try {
      return (
        /\/merch-promoting/.test(location.pathname) ||
        /[?&]dbxh_debug=1/.test(location.search) ||
        localStorage.getItem('dbxh.pickDebug') === '1'
      );
    } catch (e) {
      return false;
    }
  }

  function scanCates(node, out, path, depth) {
    if (!node || typeof node !== 'object' || depth > 10 || out.length >= 80) return;
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length && i < 5 && out.length < 80; i++) {
        scanCates(node[i], out, path + '[' + i + ']', depth + 1);
      }
      return;
    }
    for (var k in node) {
      if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
      var v = node[k];
      var p = path ? path + '.' + k : k;
      if (v && typeof v === 'object') {
        scanCates(v, out, p, depth + 1);
        continue;
      }
      if (!CAT_KEY_RE.test(k) || CAT_SKIP_RE.test(k)) continue;
      var sv = String(v == null ? '' : v).trim();
      if (!sv || sv === '0' || sv === 'null' || sv === 'undefined' || sv.length > 60) continue;
      out.push(p + ' = ' + sv);
    }
  }

  function debugInspect(json, url, candidate) {
    if (!debugOn()) return;
    var key = String(url || '');
    if (debugSeen[key]) return;
    debugSeen[key] = 1;
    var products = [];
    var cats = [];
    try { collect(json, products, 0); } catch (e) {}
    try { scanCates(json, cats, '', 0); } catch (e) {}
    var top = '';
    var dataTop = '';
    try { top = Object.keys(json).slice(0, 8).join(','); } catch (e) {}
    try {
      if (json && json.data && typeof json.data === 'object' && !Array.isArray(json.data)) {
        dataTop = Object.keys(json.data).slice(0, 12).join(',');
      }
    } catch (e) {}
    console.log(
      TAG + '·调试 接口' + (candidate ? '（已接入采集）' : '（未接入）') + ': ' +
        String(url || '').split('?')[0] +
        '\n  顶层键: ' + (top || '(无)') +
        '\n  data 键: ' + (dataTop || '(无)') +
        '\n  商品数: ' + products.length +
        '\n  类目字段: ' + (cats.length ? '\n    ' + cats.join('\n    ') : '(未发现)')
    );
  }
  /* ===================== 临时调试结束 ===================== */

  function looksLikeProduct(o) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
    var hasId = o.product_id != null || o.productId != null;
    if (!hasId) return false;
    // 选品库 material_list：商品名在 base_model.product_info.name，顶层没有 title
    if (o.base_model || o.baseModel) return true;
    return o.title != null || o.product_name != null || o.productName != null || o.name != null;
  }

  function collect(node, out, depth) {
    if (!node || typeof node !== 'object' || depth > 9 || out.length > 300) return;
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length && out.length <= 300; i++) {
        var it = node[i];
        if (looksLikeProduct(it)) out.push(it);
        else if (it && typeof it === 'object') collect(it, out, depth + 1);
      }
      return;
    }
    // 商品对象可能直接出现在对象字段里（如 base_product_info / product_info）
    if (looksLikeProduct(node)) {
      out.push(node);
      return;
    }
    for (var k in node) {
      if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
      var v = node[k];
      if (v && typeof v === 'object') collect(v, out, depth + 1);
    }
  }

  function post(items, url) {
    if (!items || !items.length) return;
    var now = Date.now();
    if (now - lastPostAt < 80) return; // 合并突发响应
    lastPostAt = now;
    try {
      window.postMessage(
        { __dbxh: true, type: 'PRODUCTS', items: items, url: String(url || ''), href: location.href },
        '*'
      );
    } catch (e) {
      console.warn(TAG, 'postMessage 失败', e);
    }
  }

  function handleJson(json, url) {
    try {
      if (!json) return;
      var candidate = isCandidateUrl(url);
      if (debugOn()) debugInspect(json, url, candidate);
      // 调试观察范围更大：非候选接口只打日志，不参与采集（避免污染商品池）
      if (!candidate) return;
      // 商品详情（pack_detail）：单独走 DETAIL 通道
      if (/\/pc\/selection\/decision\/pack_detail/i.test(url || '') && json.data && json.data.model) {
        window.postMessage(
          { __dbxh: true, type: 'DETAIL', data: json.data, url: String(url || '') },
          '*'
        );
        return;
      }
      var found = [];
      collect(json, found, 0);
      if (!found.length) return;
      // 同一响应里去重，避免嵌套对象重复
      var map = Object.create(null);
      var list = [];
      var sig = [];
      for (var i = 0; i < found.length; i++) {
        var it = found[i];
        var pid = it.product_id != null ? it.product_id : it.productId;
        var key = String(pid);
        if (map[key]) continue;
        map[key] = 1;
        list.push(it);
        sig.push(key);
      }
      var signature = url + '|' + sig.sort().join(',');
      if (seenSignature[signature]) return;
      seenSignature[signature] = 1;
      post(list, url);
    } catch (e) {
      console.warn(TAG, '解析响应失败', e);
    }
  }

  /* 百应部分接口把 product_id / promotion_id 以 19 位数字字面量返回，
   * 直接 JSON.parse 会精度失真（3623297285561128569 → 3623297285561128400），
   * 导致「已选过」回查、选品入库用的 ID 和真实商品ID对不上。
   * 解析前先把这些字段的数字字面量转成字符串（只影响本桥接脚本自己的解析，不动页面）。 */
  var BIG_ID_RE = /("(?:product_id|productId|promotion_id|promotionId)"\s*:\s*)(\d{16,})(?![\d.eE])/g;

  function parseJson(text) {
    var s = String(text || '');
    try {
      return JSON.parse(s.replace(BIG_ID_RE, '$1"$2"'));
    } catch (e) {
      return JSON.parse(s); // 兜底：替换意外破坏 JSON 时退回原解析
    }
  }

  function parseMaybe(res) {
    try {
      if (!res) return;
      if (typeof res === 'string') {
        var s = res.trim();
        if (s.charAt(0) !== '{' && s.charAt(0) !== '[') return;
        handleJson(parseJson(s), res.__dbxhUrl);
      } else if (typeof res === 'object') {
        handleJson(res, res.__dbxhUrl);
      }
    } catch (e) {
      /* 非 JSON 响应忽略 */
    }
  }

  // ---------- fetch ----------
  try {
    var rawFetch = window.fetch;
    if (typeof rawFetch === 'function') {
      window.fetch = function () {
        var args = arguments;
        var p = rawFetch.apply(this, args);
        try {
          var url = '';
          if (typeof args[0] === 'string') url = args[0];
          else if (args[0] && typeof args[0] === 'object' && args[0].url) url = args[0].url;
          if (url && (isCandidateUrl(url) || debugOn())) {
            p.then(function (res) {
              try {
                if (!res || !res.ok) return;
                var ct = res.headers && res.headers.get ? res.headers.get('content-type') || '' : '';
                if (ct && ct.indexOf('json') === -1) return;
                res.clone().text().then(function (text) {
                  try {
                    var s = String(text || '').trim();
                    if (s.charAt(0) !== '{' && s.charAt(0) !== '[') return;
                    handleJson(parseJson(s), url);
                  } catch (e) {}
                }).catch(function () {});
              } catch (e) {}
            }).catch(function () {});
          }
        } catch (e) {}
        return p;
      };
    }
  } catch (e) {
    console.warn(TAG, 'fetch 挂钩失败', e);
  }

  // ---------- XMLHttpRequest ----------
  try {
    var XHR = window.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      var rawOpen = XHR.prototype.open;
      var rawSend = XHR.prototype.send;
      XHR.prototype.open = function (method, url) {
        try {
          this.__dbxhUrl = url;
          this.__dbxhHit = isCandidateUrl(url);
          // 调试期：非候选接口也读响应，只用于打日志
          this.__dbxhDbg = !this.__dbxhHit && debugOn();
        } catch (e) {}
        return rawOpen.apply(this, arguments);
      };
      XHR.prototype.send = function () {
        if (this.__dbxhHit || this.__dbxhDbg) {
          var xhr = this;
          try {
            xhr.addEventListener('load', function () {
              try {
                if (xhr.status < 200 || xhr.status >= 300) return;
                var res = xhr.response;
                if (xhr.responseType === 'json') {
                  if (res && typeof res === 'object') handleJson(res, xhr.__dbxhUrl);
                  return;
                }
                if (xhr.responseType && xhr.responseType !== 'text') return;
                var text = typeof res === 'string' ? res : xhr.responseText;
                var s = String(text || '').trim();
                if (s.charAt(0) !== '{' && s.charAt(0) !== '[') return;
                handleJson(parseJson(s), xhr.__dbxhUrl);
              } catch (e) {}
            });
          } catch (e) {}
        }
        return rawSend.apply(this, arguments);
      };
    }
  } catch (e) {
    console.warn(TAG, 'XHR 挂钩失败', e);
  }

  // 供内容脚本主动查询桥接状态
  window.addEventListener('message', function (ev) {
    if (ev.source !== window || !ev.data || !ev.data.__dbxh) return;
    if (ev.data.type === 'PING_BRIDGE') {
      window.postMessage({ __dbxh: true, type: 'BRIDGE_OK' }, '*');
    }
  });

  /* ---------------- 带货视频 vid（只能读主世界的 React fiber） ---------------- */

  var lastVideoKey = '';

  function contentItemFromButton(btn) {
    var el = btn;
    var fiberKey = null;
    for (var i = 0; i < 12 && el; i++) {
      var ks = Object.keys(el);
      for (var j = 0; j < ks.length; j++) {
        if (ks[j].indexOf('__reactFiber$') === 0 || ks[j].indexOf('__reactInternalInstance$') === 0) {
          fiberKey = ks[j];
          break;
        }
      }
      if (fiberKey) break;
      el = el.parentElement;
    }
    if (!fiberKey || !el) return null;
    var fiber = el[fiberKey];
    var hop = 0;
    while (fiber && hop < 20) {
      var p = fiber.memoizedProps;
      if (p && p.contentItem && p.contentItem.content_id) return p.contentItem;
      fiber = fiber.return;
      hop++;
    }
    return null;
  }

  // 商品推广页 URL 带商品ID，跳抖音时带上，抖音页「添加素材」据此关联选品
  function currentProductId() {
    try {
      var sp = new URLSearchParams(location.search);
      var v = sp.get('product_id') || sp.get('productId') || '';
      return /^\d{10,20}$/.test(v) ? v : '';
    } catch (e) {
      return '';
    }
  }

  function injectVideoLink(btn, vid) {
    try {
      var row = btn.parentElement;
      if (!row || row.querySelector('.dbxh-video-link')) return;
      var pid = currentProductId();
      var a = document.createElement('a');
      a.className = 'dbxh-video-link';
      a.href = 'https://www.douyin.com/video/' + vid + (pid ? '?product_id=' + pid : '');
      a.target = '_blank';
      a.rel = 'noreferrer';
      a.textContent = '抖音';
      a.title = '打开抖音视频';
      a.dataset.vid = vid;
      a.style.cssText =
        'display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 12px;' +
        'margin-left:8px;border-radius:6px;background:#161823;color:#fff;font:500 12px/1 ' +
        '-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;text-decoration:none;' +
        'cursor:pointer;vertical-align:middle;';
      row.appendChild(a);
    } catch (e) {}
  }

  function collectVideos() {
    try {
      if (location.pathname.indexOf('/merch-promoting') === -1) return;
      var all = document.querySelectorAll('div,span,button');
      var btns = [];
      for (var i = 0; i < all.length; i++) {
        var e = all[i];
        if (e.offsetParent && e.children.length === 0 && (e.textContent || '').trim() === '提取文案') btns.push(e);
      }
      if (!btns.length) return;

      var map = Object.create(null);
      var items = [];
      for (var b = 0; b < btns.length; b++) {
        var item = contentItemFromButton(btns[b]);
        if (!item) continue;
        var vid = String(item.content_id || '');
        if (!vid) continue;
        injectVideoLink(btns[b], vid);
        if (map[vid]) continue;
        map[vid] = 1;
        var mi = item.media_info || {};
        items.push({
          vid: vid,
          url: 'https://www.douyin.com/video/' + vid,
          title: item.content_title || '',
          cover: item.content_cover || '',
          author: item.author_name || '',
          publishTime: item.publish_time || 0,
          videoUrl: mi.video_url || '',
          duration: mi.duration || 0,
          playCount: item.play_count || 0,
          likeCount: item.like_count || 0,
          commentCount: item.comment_count || 0,
          shareCount: item.share_count || 0,
          clickRate: item.click_rate || 0,
          conversionRate: item.order_conversion_rate || 0,
          sales: item.format_sales || '',
          salesAmount: item.format_sales_amount || '',
          shareUrl: item.share_url || ''
        });
      }
      if (!items.length) return;

      var key = items.map(function (x) { return x.vid; }).join(',');
      if (key === lastVideoKey) return;
      lastVideoKey = key;
      window.postMessage({ __dbxh: true, type: 'VIDEOS', items: items }, '*');
    } catch (e) {}
  }

  setInterval(collectVideos, 3000);
  setTimeout(collectVideos, 4000);

  console.log(TAG, '页面桥接已就绪');
})();
