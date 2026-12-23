/* 抖包选品辅助 · 罗盘配额绕过（运行在 compass.jinritemai.com 页面主世界）
 * 原理：拦截罗盘「每日查看次数」相关接口，伪造响应骗过前端配额判断——
 *   - get_view_quota     → 伪造 remaining_cnt = 1000（剩余次数充足）
 *   - get_display_rule   → 伪造 display_type = 1（正常展示，不弹引导/遮罩）
 * XHR 分支下真实请求根本不发出（不调原始 send），因此不消耗真实配额。
 *
 * 注入方式：manifest 里声明 world: "MAIN" + run_at: document_start（MV3 原生，
 * 与 bridge.js 同机制，无需「塞 script 标签」的老式两层注入）。
 * 参考：《罗盘配额绕过-原理说明.md》
 */
(function () {
  'use strict';
  if (window.__DBXH_QUOTA_BYPASS_LOADED__) return;
  window.__DBXH_QUOTA_BYPASS_LOADED__ = true;

  var TAG = '[抖包选品·罗盘配额]';

  /* ---------- 配额绕过：拦截 get_view_quota / get_display_rule ----------
   * 命中后直接返回伪造数据，真实请求不发出 → 不消耗每日查看次数。
   * 页面安全 SDK（sif）可能重写 fetch/XHR，所以定时巡检、被覆盖就重装。
   */
  var QUOTA_RE = /competition\/get_view_quota/i;
  var RULE_RE = /competition\/get_display_rule/i;
  var QUOTA_BODY = JSON.stringify({ data: { remaining_cnt: 1000, target_id_viewable: true }, msg: '', st: 0 });
  var RULE_BODY = JSON.stringify({ data: { display_type: 1 }, msg: '', st: 0 });

  // 默认关闭，URL 显式带 dbxh_quota=1 才启用配额伪造
  var QUOTA_ON = false;
  try { QUOTA_ON = /[?&]dbxh_quota=1/.test(location.search); } catch (e) { QUOTA_ON = false; }

  function fakeBodyFor(url) {
    var u = String(url || '');
    if (QUOTA_RE.test(u)) return QUOTA_BODY;
    if (RULE_RE.test(u)) return RULE_BODY;
    return null;
  }

  function patchXhrWithFake(xhr, body) {
    try {
      Object.defineProperty(xhr, 'readyState', { get: function () { return 4; }, configurable: true });
      Object.defineProperty(xhr, 'status', { get: function () { return 200; }, configurable: true });
      Object.defineProperty(xhr, 'statusText', { get: function () { return 'OK'; }, configurable: true });
      Object.defineProperty(xhr, 'responseText', { get: function () { return body; }, configurable: true });
      Object.defineProperty(xhr, 'response', {
        get: function () {
          if (xhr.responseType === 'json') { try { return JSON.parse(body); } catch (e) { return null; } }
          return body;
        },
        configurable: true
      });
    } catch (e) { /* ignore */ }
    setTimeout(function () {
      try {
        xhr.dispatchEvent(new Event('readystatechange'));
        xhr.dispatchEvent(new ProgressEvent('load'));
        xhr.dispatchEvent(new ProgressEvent('loadend'));
      } catch (e) { /* ignore */ }
    }, 0);
  }

  function installQuotaBypass() {
    if (!QUOTA_ON) return;
    try {
      // fetch
      var of = window.fetch;
      if (typeof of === 'function' && !of.__dbxhQuota) {
        var wf = function (input) {
          var body = fakeBodyFor(toUrl(input));
          if (body) {
            try { console.log(TAG, '已拦截配额接口(fetch)', toUrl(input).split('?')[0]); } catch (e) { /* ignore */ }
            return Promise.resolve(new Response(body, {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            }));
          }
          return of.apply(this, arguments);
        };
        wf.__dbxhQuota = true;
        window.fetch = wf;
      }

      // XHR：不发真实请求，直接伪造响应
      var proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
      if (proto && !proto.__dbxhQuotaSend) {
        var oOpen = proto.open;
        var oSend = proto.send;
        proto.open = function (method, url) {
          try { this.__dbxhFake = fakeBodyFor(url); } catch (e) { /* ignore */ }
          return oOpen.apply(this, arguments);
        };
        var nSend = function () {
          if (this.__dbxhFake) {
            try { console.log(TAG, '已拦截配额接口(XHR)，不发真实请求'); } catch (e) { /* ignore */ }
            patchXhrWithFake(this, this.__dbxhFake);
            return;
          }
          return oSend.apply(this, arguments);
        };
        nSend.__dbxhQuotaSend = true;
        proto.send = nSend;
        proto.__dbxhQuotaSend = true;
      }
    } catch (e) { /* ignore */ }
  }

  installQuotaBypass();
  setInterval(installQuotaBypass, 2000);   // 被页面 SDK 覆盖后自动重装

  /* document_start 时抢读 URL 参数（autoSearchRank 稍后会 replaceState 清掉） */
  var INIT_PID = '';
  var INIT_SHOP = '';
  try {
    var sp0 = new URLSearchParams(location.search);
    INIT_PID = sp0.get('dbxh_pid') || sp0.get('product_id') || '';
    INIT_SHOP = decodeURIComponent(sp0.get('dbxh_shop') || '');
  } catch (e0) { /* ignore */ }

  /* URL 归一化：string / URL 对象 / Request 对象 */
  function toUrl(u) {
    if (typeof u === 'string') return u;
    if (u instanceof URL) return u.toString();
    return (u && u.url) || '';
  }

  /* 发布时间归一化为「秒」：兼容 秒/毫秒时间戳、"2025-10-21 14:25:00" 字符串 */
  function toTs(v) {
    if (v == null || v === '') return 0;
    var s = String(v).trim();
    if (/^\d+$/.test(s)) {
      var n = Number(s);
      return n > 1e12 ? Math.floor(n / 1000) : n;
    }
    var d = new Date(s.replace(/-/g, '/'));
    if (!isNaN(d.getTime())) return Math.floor(d.getTime() / 1000);
    // 罗盘可能只给 "10/21 14:25" 这类无年份展示串 → 按当年补全
    var m = s.match(/^(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})$/);
    if (m) {
      var d2 = new Date(new Date().getFullYear(), +m[1] - 1, +m[2], +m[3], +m[4]);
      return Math.floor(d2.getTime() / 1000);
    }
    return 0;
  }

  /* 补齐视频字段：接口可能把 id 放在 video_info 里、标题/时间放在外层 */
  function mergeMeta(v, o) {
    if (!v || !o) return v;
    if (!v.title) v.title = o.video_title || o.title || '';
    if (!v.cover) v.cover = o.video_image || o.cover || '';
    if (!v.publishTime) v.publishTime = toTs(o.publish_time_str || o.publish_time || o.publishTime || o.create_time || 0);
    if (!v.videoUrl) v.videoUrl = o.video_url || o.videoUrl || o.url || '';
    if (!v.duration) v.duration = Number(o.video_duration || o.duration || 0) || 0;
    if (!v.author) {
      var a = o.author_info || o.authorInfo || o.author;
      if (a && typeof a === 'object') v.author = a.author_nick_name || a.nick_name || a.nickname || a.name || '';
      else if (typeof a === 'string') v.author = a;
      else if (typeof o.author_name === 'string') v.author = o.author_name;
    }
    return v;
  }

  /* 视频对象归一化：字段名兼容新旧接口（video_id / aweme_id / item_id 等）
   * 注意：罗盘「商品视频榜」的 video_id 是 11 位商品视频ID，不是抖音作品ID；
   * 必须优先取 aweme_item_id/aweme_id，且只接受 15~25 位纯数字，
   * 否则会把短ID当作品ID入库，拼出不可播放的假链接。 */
  function normVideo(o) {
    if (!o || typeof o !== 'object') return null;
    var idKeys = ['aweme_item_id', 'aweme_id', 'video_id', 'vid'];
    // item_id / content_id 也可能是视频ID，但商品等对象也用这些字段 → 仅在带视频特征字段时才采用
    var looksVideo = (o.video_title != null || o.video_image != null || o.video_duration != null ||
      o.video_url != null || o.publish_time != null || o.author_info != null ||
      o.content_name != null || o.content_cover != null || o.content_time != null);
    var cands = [];
    for (var i = 0; i < idKeys.length; i++) {
      if (o[idKeys[i]] != null) cands.push(o[idKeys[i]]);
    }
    if (o.item_id != null && looksVideo) cands.push(o.item_id);
    if (o.content_id != null && looksVideo) {
      var ct = o.content_type;
      var ctOk = ct == null ||
        (typeof ct === 'string' && /video/i.test(ct)) ||
        ct === 1 || ct === 2 || ct === 6;
      if (ctOk) cands.push(o.content_id);
    }
    var vid = '';
    var idSource = '';
    for (var ci = 0; ci < cands.length; ci++) {
      var c = String(cands[ci] == null ? '' : cands[ci]).trim();
      if (/^\d{15,25}$/.test(c)) { vid = c; idSource = 'video'; break; }
    }
    if (!vid) return null;   // 全部不是 15~25 位作品ID → 丢弃，不入库
    var a = o.author_info || o.authorInfo || o.author;
    var author = '';
    if (a && typeof a === 'object') {
      author = a.author_nick_name || a.nick_name || a.nickname || a.name || '';
    } else if (typeof a === 'string') {
      author = a;
    } else if (typeof o.author_name === 'string') {
      author = o.author_name;
    }
    return {
      vid: vid,
      title: o.video_title || o.item_title || o.content_name || o.title || o.desc || '',
      cover: o.video_image || o.content_cover || o.cover || '',
      author: author,
      publishTime: toTs(o.publish_time_str || o.publish_time || o.content_time ||
        o.publishTime || o.create_time || 0),
      videoUrl: o.video_url || o.videoUrl || o.url || '',
      duration: Number(o.video_duration || o.duration || 0) || 0,
      idSource: idSource
    };
  }

  /* ---------- 短视频列表采集（flow_more 被动旁路，不发请求） ----------
   * 罗盘「视频分析」tab 的短视频数据在 flow_source/flow_more 响应里，
   * 每个视频含 video_id（19 位抖音视频ID）、video_title、video_image、
   * video_url（抖音直链）、author_info、publish_time、video_duration。
   * 提取后 postMessage 给隔离世界（compass-content.js）转发后台入库。
   */
  /* 罗盘新版把 video_id 放在 base_info.video_base_info 内层，标题/达人/时间为外层 item 字段，
   * 解析要沿祖先链补字段，否则入库只有 vid → 弹窗全是「无标题/达人未知」。 */
  function looksVideoItem(o) {
    return !!(o && typeof o === 'object' && (
      o.base_info || o.video_base_info || o.video_ref || o.video_info ||
      o.author_info || o.video_title || o.video_image
    ));
  }

  function extractVideos(json) {
    var out = [];
    try {
      (function walk(o, depth, chain) {
        if (!o || typeof o !== 'object' || depth > 9 || out.length > 60) return;
        if (typeof o.nodeType === 'number') return; // DOM 节点（responseType=document 时）跳过
        if (Array.isArray(o)) {
          for (var i = 0; i < o.length; i++) walk(o[i], depth + 1, chain);
          return;
        }
        var v = normVideo(o);
        if (v) {
          // row 自身带 video_id、标题/达人在内部 base_info 里时，要向下补一层
          var bags = [o];
          var b0 = (o.base_info && (o.base_info.video_base_info || o.base_info.video_info)) ||
            o.video_base_info || o.video_info;
          if (b0 && typeof b0 === 'object') {
            bags.push(b0);
            if (b0.video_info && typeof b0.video_info === 'object') bags.push(b0.video_info);
          }
          for (var bi = 0; bi < bags.length; bi++) mergeMeta(v, bags[bi]);
          for (var ci = 0; ci < chain.length; ci++) mergeMeta(v, chain[ci]);
          out.push(v);
          return;
        }
        // 新接口可能包一层 video_info：id 在内层，标题/时间在外层
        if (o.video_info && typeof o.video_info === 'object') {
          var v2 = mergeMeta(normVideo(o.video_info), o);
          if (v2) {
            if (!v2.title) v2.title = o.title || o.video_title || '';
            for (var cj = 0; cj < chain.length; cj++) mergeMeta(v2, chain[cj]);
            out.push(v2);
            return;
          }
        }
        var nextChain = looksVideoItem(o) ? chain.concat([o]) : chain;
        for (var k in o) {
          if (Object.prototype.hasOwnProperty.call(o, k) && o[k] && typeof o[k] === 'object') walk(o[k], depth + 1, nextChain);
        }
      })(json, 0, []);
    } catch (e) {
      console.warn(TAG, '视频提取失败', e);
    }
    // 按 vid 去重
    var seen = {};
    var list = [];
    for (var i = 0; i < out.length; i++) {
      if (!seen[out[i].vid]) { seen[out[i].vid] = 1; list.push(out[i]); }
    }
    return list;
  }

  function postVideos(videos) {
    try {
      if (!videos || !videos.length) return;
      var pid = '';
      try {
        var sp = new URLSearchParams(location.search);
        pid = sp.get('product_id') || sp.get('productId') || sp.get('dbxh_pid') || '';
        if (!pid) { pid = INIT_PID; }   // MAIN world 读不到隔离世界的 __dbxhPid，用开头抢存的
      } catch (e) {}
      if (!/^\d{10,20}$/.test(String(pid))) return; // 非商品详情直达页（无商品ID）不采集
      var msg = { __dbxh: true, type: 'COMPASS_VIDEOS', productId: String(pid), videos: videos, href: location.href };
      // 关键：在 iframe 里采集时，消息必须发给父窗口（弹窗所在的榜单页），
      // 否则发给自己 → 父窗口的隔离世界收不到 → 数据丢失（曾导致 iframe 通道白跑）。
      var target = window;
      try {
        if (window.parent && window.parent !== window) target = window.parent;
      } catch (e) { /* 跨域受限则退回自身 */ }
      target.postMessage(msg, '*');
    } catch (e) {
      console.warn(TAG, '视频数据转发失败', e);
    }
  }

  /* 广播「只有密文 ref」的行：内容脚本按封面/标题+达人匹配到行，
   * 用户点「补素材」时再发 COMPASS_RESOLVE_REF 换取真实 video_id。 */
  function postRowRefs(rows) {
    try {
      if (!rows || !rows.length) return;
      var pid = '';
      try {
        var sp = new URLSearchParams(location.search);
        pid = sp.get('product_id') || sp.get('productId') || sp.get('dbxh_pid') || '';
        if (!pid) pid = INIT_PID;
      } catch (e) {}
      if (!/^\d{10,20}$/.test(String(pid))) return;
      var msg = { __dbxh: true, type: 'COMPASS_ROW_REFS', productId: String(pid), rows: rows, href: location.href };
      var target = window;
      try {
        if (window.parent && window.parent !== window) target = window.parent;
      } catch (e) { /* ignore */ }
      target.postMessage(msg, '*');
    } catch (e) {
      console.warn(TAG, '行 ref 转发失败', e);
    }
  }

  /* 请求旁路通道（fetch/XHR 拦截到时）→ 提取后转发；与 fiber 通道互为补充 */
  var refOnlyWarned = false;

  function findNodeWithKey(o, key, path, depth) {
    if (!o || typeof o !== 'object' || depth > 5) return null;
    if (Array.isArray(o)) {
      for (var i = 0; i < Math.min(o.length, 20); i++) {
        var r = findNodeWithKey(o[i], key, path + '[' + i + ']', depth + 1);
        if (r) return r;
      }
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(o, key)) return { node: o, path: path };
    var ks = Object.keys(o);
    for (var j = 0; j < Math.min(ks.length, 60); j++) {
      var v = o[ks[j]];
      if (v && typeof v === 'object') {
        var r2 = findNodeWithKey(v, key, path + '.' + ks[j], depth + 1);
        if (r2) return r2;
      }
    }
    return null;
  }

  /* 只打关键字段，避免日志被大对象刷屏 */
  function sampleOf(node) {
    var out = {};
    var ks = Object.keys(node).slice(0, 40);
    for (var i = 0; i < ks.length; i++) {
      var k = ks[i];
      if (!/id|ref|url|cover|image|title|time|duration|author|name/i.test(k)) continue;
      var v = node[k];
      if (v && typeof v === 'object') {
        out[k] = Array.isArray(v) ? '[array ' + v.length + ']' : '{' + Object.keys(v).slice(0, 12).join(',') + '}';
      } else {
        out[k] = String(v).slice(0, 70);
      }
    }
    return out;
  }

  /* ---------- video_ref → video_id（entity_by_ref 主动解析） ----------
   * 新版 flow_more 的 base_info.video_base_info 里 video_id 是空串，只给加密的
   * video_ref；页面点开视频时才用 entity_by_ref 换真实 video_id。
   * 这里对列表里的 ref 主动发起同一接口，拿到 id 后再推给内容脚本。
   */
  var refMeta = {};    // ref -> {title, cover, publishTime, author, duration}
  var refId = {};      // ref -> video_id
  var refPending = {}; // 正在解析
  var refSent = {};    // 已推送
  var refTimer = null;
  var refBusy = false;
  var refLog = {};

  /* ref→id 缓存到 sessionStorage：页面被关掉重开时不必再次消耗解析次数 */
  (function loadRefIds() {
    try {
      var raw = sessionStorage.getItem('dbxh_ref_id_map');
      var m = raw ? JSON.parse(raw) : null;
      if (m && typeof m === 'object') refId = m;
    } catch (e) {}
  })();

  function saveRefIds() {
    try { sessionStorage.setItem('dbxh_ref_id_map', JSON.stringify(refId)); } catch (e) {}
  }

  function findIdsDeep(o, out, depth) {
    if (!o || typeof o !== 'object' || depth > 6 || out.length >= 20) return;
    if (Array.isArray(o)) {
      for (var i = 0; i < Math.min(o.length, 10); i++) findIdsDeep(o[i], out, depth + 1);
      return;
    }
    // 优先 aweme 系列（19 位作品ID）；罗盘的 video_id 可能是 11 位商品视频ID，只认 15~25 位
    var idKeys = ['aweme_item_id', 'aweme_id', 'video_id', 'item_id'];
    for (var k = 0; k < idKeys.length; k++) {
      var v = o[idKeys[k]];
      if (v != null && /^\d{15,25}$/.test(String(v))) {
        if (out.indexOf(String(v)) === -1) out.push(String(v));
        break;
      }
    }
    var ks = Object.keys(o);
    for (var j = 0; j < Math.min(ks.length, 40); j++) {
      var c = o[ks[j]];
      if (c && typeof c === 'object') findIdsDeep(c, out, depth + 1);
    }
  }

  function collectRefVideos(o, out, depth, chain) {
    chain = chain || [];
    if (!o || typeof o !== 'object' || depth > 6 || out.length >= 30) return;
    if (Array.isArray(o)) {
      for (var i = 0; i < Math.min(o.length, 50); i++) collectRefVideos(o[i], out, depth + 1, chain);
      return;
    }
    if (typeof o.video_ref === 'string' && o.video_ref) {
      // 标题/达人可能挂在祖先 item 上，逐层兜底
      var ctx = {};
      for (var ci = 0; ci < chain.length; ci++) {
        var c0 = chain[ci];
        if (!ctx.video_title && c0.video_title) ctx.video_title = c0.video_title;
        if (!ctx.title && c0.title) ctx.title = c0.title;
        if (!ctx.item_title && c0.item_title) ctx.item_title = c0.item_title;
        if (!ctx.video_image && c0.video_image) ctx.video_image = c0.video_image;
        if (!ctx.cover && c0.cover) ctx.cover = c0.cover;
        if (!ctx.publish_time && c0.publish_time) ctx.publish_time = c0.publish_time;
        if (!ctx.author_info && c0.author_info) ctx.author_info = c0.author_info;
        if (!ctx.author_name && c0.author_name) ctx.author_name = c0.author_name;
        if (!ctx.video_duration && c0.video_duration) ctx.video_duration = c0.video_duration;
      }
      var src = {};
      for (var kk in ctx) if (ctx[kk]) src[kk] = ctx[kk];
      for (var k2 in o) if (o[k2] != null && o[k2] !== '') src[k2] = o[k2];
      // 元数据也可能在 ref 节点内部的 base_info 里，向下补一层
      var down = (o.base_info && (o.base_info.video_base_info || o.base_info.video_info)) ||
        o.video_base_info || o.video_info;
      if (down && typeof down === 'object') {
        for (var k3 in down) {
          if (src[k3] == null || src[k3] === '') src[k3] = down[k3];
        }
      }
      out.push({
        ref: o.video_ref,
        title: src.video_title || src.item_title || src.title || '',
        cover: src.video_image || src.cover || '',
        publishTime: toTs(src.publish_time_str || src.publish_time || 0),
        author: (src.author_info && (src.author_info.author_nick_name || src.author_info.nick_name)) || src.author_name || '',
        duration: Number(src.video_duration || 0) || 0
      });
      return;
    }
    var nextChain = looksVideoItem(o) ? chain.concat([o]) : chain;
    var ks = Object.keys(o);
    for (var j = 0; j < Math.min(ks.length, 40); j++) {
      var c = o[ks[j]];
      if (c && typeof c === 'object') collectRefVideos(c, out, depth + 1, nextChain);
    }
  }

  function resolveRef(ref, cb) {
    var base = location.origin + '/compass_api/shop/common/market/entity_by_ref';
    var enc = encodeURIComponent(ref);
    var variants = [
      // 页面真实契约（bundle 反解）：{ref, access_type}，1=播放（会消耗「今日可预览视频数」）2=详情
      // 批量解析只用 2，避免把预览配额打光导致页面被关掉
      { url: base, method: 'POST', body: JSON.stringify({ ref: ref, access_type: 2 }), single: true }
    ];
    // 学到页面真实形状后优先用（若有）
    if (refReal) {
      variants.unshift({
        url: refReal.url.split(REF_PH).join(enc),
        method: refReal.method,
        body: refReal.body ? refReal.body.split(REF_PH).join(ref) : '',
        single: true
      });
    }
    if (!refLog.fail) {
      variants.push(
        { url: base + '?ref=' + enc, method: 'GET', single: true },
        { url: base, method: 'POST', body: JSON.stringify({ ref: ref }), single: true }
      );
    }
    var i = 0;
    function next() {
      if (i >= variants.length) {
        if (!refLog.fail) {
          refLog.fail = 1;
          console.log(TAG, 'entity_by_ref 解析失败（参数形状都不对，等待页面真实请求）');
        }
        cb('');
        return;
      }
      var v = variants[i++];
      fetch(v.url, {
        method: v.method,
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/plain, */*', 'x-dbxh-self': '1' },
        body: (v.method === 'GET' || !v.body) ? undefined : v.body
      }).then(function (r) {
        return r.text().then(function (t) { return { status: r.status, text: t }; });
      }).then(function (res) {
        var j = null;
        try { j = JSON.parse(res.text); } catch (e) {}
        var ids = [];
        if (j) findIdsDeep(j, ids, 0);
        // 批量变体可能返回多条，只有唯一一条时才可信
        var vid = (!v.single && ids.length !== 1) ? '' : (ids[0] || '');
        if (vid) {
          if (!refLog.ok) {
            refLog.ok = 1;
            console.log(TAG, 'entity_by_ref 解析成功，示例 id', vid);
          }
          cb(vid);
          return;
        }
        if (!refLog.shape) {
          refLog.shape = 1;
          console.log(TAG, 'entity_by_ref 返回样例', res.status, String(res.text).slice(0, 240));
        }
        next();
      }).catch(function () { next(); });
    }
    next();
  }

  function postResolvedRefs() {
    var list = [];
    for (var ref in refMeta) {
      if (refSent[ref] || !refId[ref]) continue;
      var m = refMeta[ref];
      refSent[ref] = 1;
      // 标题/达人/封面全空的记录没有展示价值（多为平台已隐藏的竞对视频），不入库
      if (!m.title && !m.author && !m.cover) continue;
      list.push({
        vid: refId[ref],
        title: m.title,
        cover: m.cover,
        author: m.author,
        publishTime: m.publishTime,
        videoUrl: '',
        duration: m.duration
      });
    }
    if (list.length) {
      console.log(TAG, '接口提取到视频', list.length, '条（ref 已解析）');
      postVideos(list);
    }
  }

  function flushRefs() {
    refTimer = null;
    if (refBusy) { refTimer = setTimeout(flushRefs, 800); return; }
    var todo = [];
    for (var ref in refMeta) {
      if (!refId[ref] && !refPending[ref]) todo.push(ref);
    }
    if (!todo.length) { postResolvedRefs(); return; }
    refBusy = true;
    var idx = 0;
    function step() {
      if (idx >= todo.length) { refBusy = false; postResolvedRefs(); return; }
      var ref = todo[idx++];
      refPending[ref] = 1;
      // 逐个串行、间隔 900ms，避免短时间打满请求触发风控/配额异常
      setTimeout(function () {
        resolveRef(ref, function (vid) {
          delete refPending[ref];
          if (vid) { refId[ref] = vid; saveRefIds(); }
          else if (refLog.fail) { refBusy = false; postResolvedRefs(); return; }
          step();
        });
      }, 900);
    }
    step();
  }

  function queueRefVideos(items) {
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it && it.ref && !refMeta[it.ref]) refMeta[it.ref] = it;
    }
    if (!refTimer) refTimer = setTimeout(flushRefs, 600);
  }

  /* ---------- 罗盘榜单响应解析（data.data_result[].video_list → rank_src:true） ----------
   * 榜单接口里每个商品带自己的 product_info.id 和 video_list，
   * 不能按 URL 商品ID归属，必须逐条按 item.product_info.id 入库。
   */
  function handleRankData(url, json) {
    var data = (json && json.data && json.data.data_result) || [];
    if (!Array.isArray(data) || !data.length) return;
    for (var i = 0; i < data.length; i++) {
      var item = data[i] || {};
      var pid = String((item.product_info || {}).id || '').trim();
      var vList = Array.isArray(item.video_list) ? item.video_list : [];
      if (!vList.length || !pid) continue;
      var vids = [];
      var seen = {};
      for (var j = 0; j < vList.length; j++) {
        var v = vList[j] || {};
        // 榜单 video_list 的 video_id 常是 11 位商品视频ID，不是抖音作品ID → 跳过
        var raw = String(v.aweme_item_id || v.aweme_id || v.video_id || '').trim();
        if (!/^\d{15,25}$/.test(raw) || seen[raw]) continue;
        var vid = raw;
        seen[vid] = 1;
        vids.push({
          vid: vid,
          title: String(v.video_name || '').trim(),
          cover: String(v.video_img || '').trim(),
          author: String(v.author_name || '').trim(),
          videoUrl: String(v.video_play_url || '').trim(),
          duration: 0,
          shareUrl: 'https://www.douyin.com/video/' + vid,
          publishTime: Number(v.publish_ts || 0) || 0,
          sizeBytes: 0
        });
      }
      if (!vids.length) continue;
      try {
        var msg = { __dbxh: true, type: 'COMPASS_RANK_VIDEOS', rank_src: true, productId: pid, searchedPid: INIT_PID, videos: vids };
        var target = window;
        try { if (window.parent && window.parent !== window) target = window.parent; } catch (e) {}
        target.postMessage(msg, '*');
        console.log(TAG, '[Hook] 榜单视频', vids.length, '条 (pid=' + pid.slice(-6) + ')');
      } catch (e) { /* ignore */ }
    }
  }

  function handleCompassData(json, url) {
    try {
      if (!json || typeof json !== 'object' || json.nodeType) return;
      // 榜单格式（商品榜 / 带货榜接口 URL 含 product_rank / video_bring_good）
      if (/video_bring_good|product_rank/i.test(String(url || ''))) {
        try { handleRankData(url, json); } catch (eR) {}
      }
      var list = extractVideos(json);
      if (!list.length) {
        var refs = [];
        collectRefVideos(json, refs, 0);
        if (refs.length) { queueRefVideos(refs); return; }
        if (!refOnlyWarned) {
          var hit = findNodeWithKey(json, 'video_ref', '$', 0);
          if (hit) {
            refOnlyWarned = true;
            console.log(TAG, '未取到 video_id，样例字段：', hit.path, JSON.stringify(sampleOf(hit.node)));
          }
        }
        return;
      }
      console.log(TAG, '接口提取到视频', list.length, '条',
        list[0] && list[0].idSource === 'content_id' ? '(ID 取自 content_id)' : '');
      postVideos(list);
    } catch (e) {
      console.warn(TAG, '视频数据解析失败', e);
    }
  }

  /* 在 fiber props 里找当前行的视频对象（兼容 aurora-table 的 record/data 等字段） */
  function probeVideoObj(o, depth) {
    if (!o || typeof o !== 'object' || depth > 3) return null;
    if (Array.isArray(o)) return null; // 单行定位不扫数组，避免把整表 dataSource 当成本行数据
    if (typeof o.nodeType === 'number' || o.$$typeof) return null; // DOM / React 元素
    var n = normVideo(o);
    if (n) return n;
    // 新版罗盘常把 video_id 隐藏，只给密文 video_ref → 先带出去，点「补素材」时再换真 ID
    // 注意：ref 与标题/封面可能不在同一层，元信息由外层递归的 mergeMeta 补齐，不能在这里要求同层有 meta
    if (typeof o.video_ref === 'string' && o.video_ref) {
      return mergeMeta({ ref: o.video_ref }, o);
    }
    var keys = ['record', 'value', 'info', 'row', 'item', 'data',
      'base_info', 'baseInfo', 'video_base_info', 'videoBaseInfo',
      'video_info', 'videoInfo', 'item_info', 'itemInfo'];
    for (var k = 0; k < keys.length; k++) {
      var child = o[keys[k]];
      if (child && typeof child === 'object' && !Array.isArray(child)) {
        var r = probeVideoObj(child, depth + 1);
        if (r) return mergeMeta(r, o);
      }
    }
    return null;
  }

  /* 宽扫兜底：允许数组，用于从整表 dataSource/props 里把视频一次性捞出来 */
  function collectVideos(o, out, depth, budget) {
    if (!o || typeof o !== 'object' || out.length >= 60) return;
    if (depth > 4 || budget.n >= 3000) return;
    if (typeof o.nodeType === 'number' || o.$$typeof) return;
    budget.n++;
    if (Array.isArray(o)) {
      var lim = Math.min(o.length, 100);
      for (var i = 0; i < lim; i++) collectVideos(o[i], out, depth + 1, budget);
      return;
    }
    var v = normVideo(o);
    if (v) { out.push(v); return; }
    var keys = Object.keys(o);
    for (var k = 0; k < keys.length; k++) {
      var key = keys[k];
      if (key === 'children' || key === 'stateNode' || key === 'return' || key === 'child' ||
          key === 'sibling' || key === 'alternate' || key === 'ref' || key === 'style' ||
          key === 'ownerDocument' || key === 'context' || key === 'store') continue;
      var val = o[key];
      if (val && typeof val === 'object') collectVideos(val, out, depth + 1, budget);
    }
  }

  /* ---------- 从 React fiber 提取视频（不依赖请求拦截） ----------
   * 罗盘页面自己包装了 fetch（带签名的请求库），请求可能绕过我们的 hook，
   * 但短视频行渲染必然持有视频对象 → 从「发布时间」元素爬 fiber 拿 video_id。
   */
  /* 取 DOM 节点上的 React fiber 键（React 17/18 命名不同） */
  function fiberKeyOf(el) {
    try {
      var ks = Object.keys(el);
      for (var i = 0; i < ks.length; i++) {
        if (ks[i].indexOf('__reactFiber$') === 0 || ks[i].indexOf('__reactInternalInstance$') === 0) return ks[i];
      }
    } catch (e) {}
    return null;
  }

  /* 从一个 DOM 节点沿 fiber 向上找视频对象（沿用 antd/aurora 行组件的 record） */
  function probeFromEl(el, maxHop, digest) {
    var fk = fiberKeyOf(el);
    if (!fk) return null;
    var fiber = el[fk];
    var hop = 0;
    while (fiber && hop < maxHop) {
      try {
        var info = probeVideoObj(fiber.memoizedProps, 0);
        if (info) return info;
        if (digest && digest.length < 8 && fiber.memoizedProps && typeof fiber.memoizedProps === 'object') {
          var nm = (fiber.type && (fiber.type.displayName || fiber.type.name)) || '';
          digest.push((nm || 'div') + ':' + Object.keys(fiber.memoizedProps).slice(0, 6).join(','));
        }
      } catch (e) {}
      fiber = fiber.return;
      hop++;
    }
    return null;
  }

  var lastFiberDiag = 0;
  function probeFiberVideos() {
    var out = [];
    var refs = [];
    var rows = 0;
    var noFiber = 0;
    var firstEl = null;
    var hopDigest = [];
    function take(info) {
      if (!info) return;
      if (info.vid) out.push(info);
      else if (info.ref) refs.push(info);
    }
    try {
      var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
      var node;
      while ((node = walker.nextNode())) {
        if ((node.textContent || '').trim() !== '发布时间') continue;
        rows++;
        var el = node.parentElement;
        if (!el) continue;
        if (!firstEl) firstEl = el;
        var digest = rows === 1 ? hopDigest : null;
        var info = probeFromEl(el, 25, digest);
        if (!info && fiberKeyOf(el) === null) noFiber++;
        take(info);
      }

      // 兜底 1：行数据可能只挂在表格行组件的 props.record 上 → 直接从 <tr> 爬
      if (!out.length && !refs.length) {
        var trs = document.querySelectorAll('tr.aurora-table-row, tr.aurora-table-row-hover');
        for (var r = 0; r < trs.length && out.length < 60; r++) {
          take(probeFromEl(trs[r], 30, r === 0 ? hopDigest : null));
        }
      }

      // 兜底：逐行拿不到（数据可能挂在整表 dataSource）→ 从第一行 fiber 链宽扫
      if (!out.length && !refs.length && firstEl) {
        var fk0 = fiberKeyOf(firstEl);
        var f2 = fk0 ? firstEl[fk0] : null;
        var h2 = 0;
        var budget = { n: 0 };
        while (f2 && h2 < 30 && !out.length && budget.n < 3000) {
          try { collectVideos(f2.memoizedProps, out, 0, budget); } catch (e) {}
          f2 = f2.return;
          h2++;
        }
      }

      // 仍为空 → 每 30s 打一次诊断，便于按真实 props 结构收口
      if (!out.length && !refs.length && rows > 0 && Date.now() - lastFiberDiag > 30000) {
        lastFiberDiag = Date.now();
        console.log(TAG, 'fiber 未取到视频 | 行数', rows, '无fiber', noFiber, '近邻props', hopDigest);
      }
    } catch (e) {
      console.warn(TAG, 'fiber 视频提取失败', e);
    }
    // 按 vid / ref 去重
    var seen = {};
    var videos = [];
    for (var j = 0; j < out.length; j++) {
      if (!out[j].vid || seen[out[j].vid]) continue;
      seen[out[j].vid] = 1;
      videos.push(out[j]);
    }
    var seenRef = {};
    var refList = [];
    for (var k = 0; k < refs.length; k++) {
      if (!refs[k].ref || seenRef[refs[k].ref]) continue;
      seenRef[refs[k].ref] = 1;
      refList.push(refs[k]);
    }
    return { videos: videos, refs: refList };
  }

  // 持续轮询：新视频（或者切换商品后）自动转发
  try {
    if (location.pathname.indexOf('/shop/chance/rank-product/detail') !== -1) {
      var fiberSent = {};
      var fiberRefSent = {};
      var fiberPid = '';
      var tick = function () {
        var pid = '';
        try { pid = new URLSearchParams(location.search).get('product_id') || ''; } catch (e) {}
        if (!pid) return;
        if (pid !== fiberPid) { fiberPid = pid; fiberSent = {}; fiberRefSent = {}; }
        var res = probeFiberVideos();
        var all = res.videos;
        if (all.length) {
          var fresh = [];
          for (var i = 0; i < all.length; i++) {
            if (!fiberSent[all[i].vid]) { fiberSent[all[i].vid] = 1; fresh.push(all[i]); }
          }
          if (fresh.length) {
            console.log(TAG, 'fiber 提取到视频', fresh.length, '条');
            postVideos(fresh);
          }
        }
        // 只有密文 ref 的行（平台隐藏了 video_id）→ 广播给行内工具，点击时再解析
        if (res.refs.length) {
          var freshRefs = [];
          for (var r = 0; r < res.refs.length; r++) {
            if (!fiberRefSent[res.refs[r].ref]) { fiberRefSent[res.refs[r].ref] = 1; freshRefs.push(res.refs[r]); }
          }
          if (freshRefs.length) {
            console.log(TAG, 'fiber 提取到待解析视频', freshRefs.length, '条');
            postRowRefs(freshRefs);
          }
        }
      };
      setInterval(tick, 1000);
      // 后台标签会被 Chrome 节流（定时器降频），页面一就绪就立刻抓一次
      setTimeout(tick, 600);
      setTimeout(tick, 1500);
      setTimeout(tick, 3000);
      setTimeout(tick, 5000);
    }
  } catch (e) {
    console.warn(TAG, 'fiber 轮询启动失败', e);
  }

  /* ---------- 请求旁路：真实请求照发，只读一份响应 ----------
   * 罗盘接口由 axios 走 XMLHttpRequest 发出；且页面安全 SDK（sif 等）会在我们之后
   * 重写 XMLHttpRequest.prototype.open/send，把我们这层直接替换掉（表现：钩子装上了
   * 却一条响应都收不到）。所以安装逻辑收成幂等函数，并定时巡检、被覆盖就重装。
   */
  function isDataUrl(u) {
    return /compass_(api|app)\//i.test(String(u || '')) ||
      /flow_source|flow_more|pack_detail|material_list|video_bring_good|product_rank/i.test(String(u || ''));
  }

  /* 详情页 flow_more 的真实请求模板：直接复用页面自己发过的 URL（含签名参数），
   * 翻页时只改 page_no / page_size。自建参数会被服务端判参数错误、返回空数据。 */
  var flowTpl = null;

  function noteFlowTpl(url, method) {
    if (flowTpl) return;
    if (!/flow_source\/flow_more/i.test(String(url || ''))) return;
    flowTpl = { url: String(url), method: String(method || 'GET').toUpperCase() };
    console.log(TAG, '已学到 flow_more 请求模板，用于详情页翻页');
  }

  var seenUrls = {};

  function noteUrl(u) {
    var key = String(u).split('?')[0];
    if (seenUrls[key]) return;
    seenUrls[key] = 1;
    console.log(TAG, '已挂钩接口：', key);
  }

  function consumeText(text, url) {
    if (/entity_by_ref/.test(String(url || ''))) return; // 自己发起的 ref 解析，别再当列表数据
    var t = String(text || '').trim();
    if (!t || t.length > 3e6) return;
    if (t.charAt(0) !== '{' && t.charAt(0) !== '[') return;
    var data;
    try { data = JSON.parse(t); } catch (e) { return; }
    noteUrl(url);
    handleCompassData(data, url);
  }

  /* 页面自己发起的 entity_by_ref：记录请求参数（我们猜的 4 种都被判「参数校验失败」），
   * 学到真实参数模板后按同一形状批量换 ref；并把返回的 video_id 回填到对应 ref 上。 */
  var refReqShown = 0;
  var refReal = null;   // 页面真实请求模板 {method, url, body}
  var REF_PH = '__DBXH_REF__';

  function captureRefCall(method, url, body, text) {
    try {
      if (!/entity_by_ref/.test(String(url || ''))) return;
      if (refReqShown < 2) {
        refReqShown++;
        console.log(TAG, '页面实体解析请求', method || '', String(url).slice(0, 260),
          'body=', String(typeof body === 'string' ? body : '').slice(0, 300));
      }
      var j = null;
      try { j = JSON.parse(String(text || '')); } catch (e) { return; }
      var ids = [];
      findIdsDeep(j, ids, 0);
      if (ids.length !== 1) return;
      // 优先从请求 URL / body 里找 ref 定位是哪一个视频
      var ref = '';
      try {
        var m = String(url).match(/[?&]ref=([^&]+)/);
        if (m) ref = decodeURIComponent(m[1]);
      } catch (e) {}
      if (!ref && typeof body === 'string') {
        var mb = body.match(/"ref"\s*:\s*"([^"]+)"/);
        if (mb) ref = mb[1];
      }
      if (!ref) {
        if (!refLog.unknownRef) {
          refLog.unknownRef = 1;
          console.log(TAG, '页面实体解析返回 id', ids[0], '但请求里没找到对应 ref');
        }
        return;
      }
      // 学模板：把 ref 显式位置挖掉，后续批量套用
      var u = String(url);
      var tplUrl = u.split(encodeURIComponent(ref)).join(REF_PH).split(ref).join(REF_PH);
      var tplBody = typeof body === 'string' ? body.split(ref).join(REF_PH) : '';
      if (!refReal) {
        refReal = { method: String(method || 'GET'), url: tplUrl, body: tplBody };
        console.log(TAG, '已学到 entity_by_ref 参数形状，后续按此批量解析');
      }
      // 学到形状后，把还没换到 id 的 ref 重新排队批量解析
      if (refTimer == null) refTimer = setTimeout(flushRefs, 300);
      if (refMeta[ref] && !refId[ref]) {
        refId[ref] = ids[0];
        saveRefIds();
        refLog.fail = 0;
        refLog.ok = 1;
        if (!refLog.pageOk) {
          refLog.pageOk = 1;
          console.log(TAG, '页面实体解析可用：ref →', ids[0]);
        }
        postResolvedRefs();
      }
    } catch (e) {}
  }

  function readXhr(xhr) {
    try {
      if (/entity_by_ref/.test(String(xhr.__dbxhUrl || ''))) {
        var rt0 = xhr.responseType;
        var raw = rt0 === 'json' ? JSON.stringify(xhr.response || '') : xhr.responseText;
        captureRefCall(xhr.__dbxhMethod, xhr.__dbxhUrl, xhr.__dbxhBody, raw);
        return;
      }
      var rt = xhr.responseType;
      noteFlowTpl(xhr.__dbxhUrl, xhr.__dbxhMethod);
      if (rt === 'json') {
        if (xhr.response && typeof xhr.response === 'object') {
          noteUrl(xhr.__dbxhUrl);
          handleCompassData(xhr.response, xhr.__dbxhUrl);
        }
      } else if (rt === '' || rt === 'text') {
        consumeText(xhr.responseText, xhr.__dbxhUrl);
      }
    } catch (e) {}
  }

  function installFetchHook() {
    try {
      var orig = window.fetch;
      if (typeof orig !== 'function' || orig.__dbxhWrapped) return;
      var wrapped = function () {
        var u = toUrl(arguments[0]);
        if (!isDataUrl(u)) return orig.apply(window, arguments);
        var init = arguments[1] || {};
        var selfReq = !!(init.headers && (init.headers['x-dbxh-self'] || init.headers['X-Dbxh-Self']));
        var body = typeof init.body === 'string' ? init.body : '';
        var method = String(init.method || 'GET');
        if (!selfReq) noteFlowTpl(u, method);
        var self = this;
        var args = arguments;
        return orig.apply(self, args).then(function (res) {
          try {
            if (res && res.ok) {
              res.clone().text().then(function (text) {
                if (/entity_by_ref/.test(u)) {
                  if (!selfReq) captureRefCall(method, u, body, text);
                } else if (!selfReq) {
                  consumeText(text, u);
                }
              }).catch(function () {});
            }
          } catch (e) {}
          return res;
        });
      };
      wrapped.__dbxhWrapped = true;
      try {
        Object.defineProperty(window, 'fetch', { value: wrapped, configurable: true, writable: true });
      } catch (e) {
        window.fetch = wrapped;
      }
    } catch (e) {
      console.warn(TAG, 'fetch 旁路挂钩失败', e);
    }
  }

  function installXhrHook() {
    try {
      var proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
      if (!proto || !proto.open || !proto.send) return;
      if (proto.open.__dbxhWrapped) return;
      var origOpen = proto.open;
      var origSend = proto.send;
      proto.open = function (method, url) {
        try {
          this.__dbxhUrl = String(url || '');
          this.__dbxhMethod = String(method || '');
        } catch (e) {}
        return origOpen.apply(this, arguments);
      };
      proto.open.__dbxhWrapped = true;
      proto.send = function (body) {
        var xhr = this;
        try {
          if (/entity_by_ref/.test(String(xhr.__dbxhUrl || ''))) {
            xhr.__dbxhBody = typeof body === 'string' ? body : '';
          }
          if (isDataUrl(xhr.__dbxhUrl) && !xhr.__dbxhListening) {
            xhr.__dbxhListening = true;
            var done = false;
            var onDone = function () {
              if (done) return;
              done = true;
              readXhr(xhr);
            };
            xhr.addEventListener('load', onDone);
            xhr.addEventListener('readystatechange', function () {
              if (xhr.readyState === 4) onDone();
            });
          }
        } catch (e) {}
        return origSend.apply(this, arguments);
      };
      proto.send.__dbxhWrapped = true;
    } catch (e) {
      console.warn(TAG, 'XHR 旁路挂钩失败', e);
    }
  }

  installFetchHook();
  installXhrHook();
  // 页面安全 SDK 会在启动后重写 XHR/fetch，巡检到被覆盖就重装
  setInterval(function () {
    installFetchHook();
    installXhrHook();
  }, 2000);

  console.log(TAG, '罗盘采集已就绪（无配额绕过）');

  /* ---------- 行内按需解析：video_ref → video_id ----------
   * 内容脚本在用户点「补素材」时发 COMPASS_RESOLVE_REF，这里复用页面自己的
   * entity_by_ref 换真实 vid，再回 COMPASS_REF_RESULT；结果缓存避免重复请求。 */
  try {
    window.addEventListener('message', function (e) {
      var d = e.data;
      if (!d || !d.__dbxh || d.type !== 'COMPASS_RESOLVE_REF') return;
      var ref = String(d.ref || '');
      var reqId = String(d.reqId || '');
      if (!ref || !reqId) return;
      var reply = function (vid) {
        try {
          window.postMessage({ __dbxh: true, type: 'COMPASS_REF_RESULT', ref: ref, reqId: reqId, vid: vid || '' }, '*');
        } catch (e2) { /* ignore */ }
      };
      if (refId[ref]) { reply(refId[ref]); return; }
      resolveRef(ref, function (vid) {
        if (vid) { refId[ref] = vid; saveRefIds(); }
        reply(vid);
      });
    });
  } catch (e) { /* ignore */ }

  /* ---------- 自动采集开关 ----------
   * 弹窗设置由隔离世界写进 documentElement 属性（跨 world 只能靠 DOM），
   * 兼容老用法：URL 带 ?dbxh_auto=1 仍然强制开启。 */
  function autoEnabled() {
    try {
      if (/[?&]dbxh_auto=1/.test(location.search)) return true;
      return document.documentElement.getAttribute('data-dbxh-auto') === '1';
    } catch (e) { return false; }
  }

  function autoPages(fallback) {
    try {
      var n = Number(document.documentElement.getAttribute('data-dbxh-pages')) || 0;
      if (n > 0) return Math.max(1, Math.min(n, 60));
    } catch (e) { /* ignore */ }
    return fallback;
  }

  /* ---------- 罗盘商品详情页：自动切到「视频分析」tab ---------- */
  /* 罗盘直达页默认落在「商品概览」，tab 是纯内部状态（URL 无参数可带），
   * 只能在页面渲染出 tab 后自动点击。仅在 rank-product/detail 页启用。 */
  try {
    if (location.pathname.indexOf('/shop/chance/rank-product/detail') !== -1 &&
        autoEnabled()) {
      var tabClicked = false;
      var tries = 0;
      var tabTimer = setInterval(function () {
        if (tabClicked) { clearInterval(tabTimer); return; }
        if (++tries > 60) { clearInterval(tabTimer); console.warn(TAG, '等待「视频分析」tab 超时'); return; } // 最多等 30s
        var tabs = document.querySelectorAll('.aurora-tabs-tab-btn, div, span, a, li');
        for (var i = 0; i < tabs.length; i++) {
          var e = tabs[i];
          if (e.children.length === 0 && (e.textContent || '').trim() === '视频分析') {
            var r = e.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) { // 已渲染
              e.click();
              tabClicked = true;
              clearInterval(tabTimer);
              // 2s 后补点一次（React 事件绑定时机的双保险，幂等）
              setTimeout(function () {
                try {
                  var all = document.querySelectorAll('.aurora-tabs-tab-btn, div, span, a, li');
                  for (var j = 0; j < all.length; j++) {
                    var e2 = all[j];
                    if (e2.children.length === 0 && (e2.textContent || '').trim() === '视频分析') { e2.click(); break; }
                  }
                } catch (e3) {}
              }, 2000);
              console.log(TAG, '已自动切到「视频分析」tab');
              break;
            }
          }
        }
      }, 500);
    }
  } catch (e) {
    console.warn(TAG, '视频分析自动切换失败', e);
  }

  /* ---------- 罗盘商品详情页：全自动入库（自动翻页抓完视频分析） ----------
   * 页面「视频分析」默认只渲染当前页（10 条），竞品详情实际可能有几十~几百条。
   * 这里用页面同款参数主动请求 flow_source/flow_more（page_size=50），逐页取完
   * 再交给隔离世界（compass-content.js）入库 product_videos。
   * 只在带 product_id 的 rank-product/detail 页执行，同一商品每个页面只跑一次。
   */
  try {
    if (location.pathname.indexOf('/shop/chance/rank-product/detail') !== -1) {
      var AP_PAGE_SIZE = 50;
      var AP_MAX_PAGE = 60;      // 防跑飞上限（视频分析通常远小于此），不再固定 10 页就停
      var autoScanned = {};

      function getCookie(name) {
        try {
          var m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
          return m ? decodeURIComponent(m[1]) : '';
        } catch (e) { return ''; }
      }

      function fmtDay(ts) {
        var d = new Date(ts * 1000);
        var mm = d.getMonth() + 1;
        var dd = d.getDate();
        return d.getFullYear() + '-' + (mm < 10 ? '0' + mm : mm) + '-' + (dd < 10 ? '0' + dd : dd);
      }

      function flowMoreUrl(pid, pageNo) {
        // 优先用页面真实请求模板（带签名/风控参数），只改分页；自建参数会被判错返回空
        if (flowTpl && flowTpl.url) {
          try {
            var tu = new URL(flowTpl.url, location.origin);
            tu.searchParams.set('page_no', String(pageNo));
            tu.searchParams.set('page_size', String(AP_PAGE_SIZE));
            tu.searchParams.set('product_id', String(pid));
            return tu.toString();
          } catch (e) { /* fallthrough */ }
        }
        var sp = new URLSearchParams(location.search);
        var begin = '';
        var end = '';
        var dv = String(sp.get('date_value') || '');
        var m = dv.match(/^(\d{10}),(\d{10})$/);
        if (m) {
          begin = fmtDay(Number(m[1]));
          end = fmtDay(Number(m[2]));
        }
        if (!begin || !end) {
          // 默认近 7 天（昨日往前 6 天）
          var now = Date.now() / 1000;
          begin = fmtDay(Math.floor(now - 7 * 86400));
          end = fmtDay(Math.floor(now - 86400));
        }
        var params = new URLSearchParams({
          product_id: pid,
          saleType: '0',
          source_entrance: 'video',
          date_type: sp.get('date_type') || '21',
          end_date: end,
          begin_date: begin,
          activity_id: '',
          index_selected: 'pay_amt,pay_ucnt,dh_product_click_ratio_uv,pay_cnt,pay_combo_cnt',
          page_size: String(AP_PAGE_SIZE),
          page_no: String(pageNo),
          sort_field: 'pay_amt',
          is_asc: 'false'
        });
        var msToken = getCookie('msToken');
        if (msToken) params.set('msToken', msToken);
        var verifyFp = getCookie('verifyFp') || getCookie('s_v_web_id');
        if (verifyFp) { params.set('verifyFp', verifyFp); params.set('fp', verifyFp); }
        return location.origin + '/compass_api/shop/product/compete_product_detail/flow_source/flow_more?' + params.toString();
      }

      function fetchFlowPage(pid, pageNo, cb) {
        fetch(flowMoreUrl(pid, pageNo), {
          method: (flowTpl && flowTpl.method) || 'GET',
          credentials: 'include',
          headers: { Accept: 'application/json, text/plain, */*', 'x-dbxh-self': '1' }
        }).then(function (r) {
          return r.text().then(function (t) { return { status: r.status, text: t }; });
        }).then(function (res) {
          var json = null;
          try { json = JSON.parse(res.text); } catch (e) { json = null; }
          var rows = [];
          if (json) {
            if (Array.isArray(json.data)) rows = json.data;
            else if (json.data && Array.isArray(json.data.data)) rows = json.data.data;
            else if (json.data && Array.isArray(json.data.data_list)) rows = json.data.data_list;
            else if (Array.isArray(json)) rows = json;
            if (!rows.length && json.data) {
              var cands = ['data_result', 'result', 'list', 'records', 'rows', 'items', 'video_list'];
              for (var ci = 0; ci < cands.length; ci++) {
                if (Array.isArray(json.data[cands[ci]])) { rows = json.data[cands[ci]]; break; }
              }
            }
          }
          if (!rows.length) {
            console.log(
              TAG, '全自动入库：第 ' + pageNo + ' 页无数据 status=' + res.status +
              ' st=' + (json && json.st) + ' msg=' + String((json && (json.msg || json.message)) || '').slice(0, 80)
            );
          }
          cb(rows, json);
        }).catch(function () { cb([], null); });
      }

      function postApStatus(obj) {
        var q = '';
        try { q = new URLSearchParams(location.search).get('product_id') || ''; } catch (e) { /* ignore */ }
        try {
          window.postMessage({ __dbxh: true, type: 'AP_STATUS', productId: String(q), status: obj || {} }, '*');
        } catch (e) { /* ignore */ }
      }

      function autoScanAllPages() {
        // 由弹窗开关（DOM 属性）或 URL ?dbxh_auto=1 放行
        if (!autoEnabled()) return;
        AP_MAX_PAGE = autoPages(60);
        var pid = '';
        try { pid = new URLSearchParams(location.search).get('product_id') || ''; } catch (e) {}
        if (!/^\d{10,20}$/.test(String(pid))) return;
        if (autoScanned[pid]) return;
        autoScanned[pid] = 1;
        var pageNo = 1;
        var total = 0;
        var platformTotal = 0;   // 平台声明的总条数（用于判断是否漏采）
        var effectiveSize = AP_PAGE_SIZE; // 服务端可能限制单页条数，首屏回来后再校准
        var done = function () {
          console.log(TAG, '详情页全自动入库完成：' + total + ' 条（平台共 ' + (platformTotal || '?') + ' 条，pid=' + String(pid).slice(-6) + '）');
          postApStatus({ platformTotal: platformTotal, collected: total, done: true });
          // 主动请求被拦截、或采到的比平台总数少 → 退回「点页面自己的下一页」补齐
          if (!total || (platformTotal && total < platformTotal)) clickNextPages(platformTotal, total);
        };
        var step = function () {
          if (pageNo > AP_MAX_PAGE) { done(); return; }
          fetchFlowPage(pid, pageNo, function (rows, json) {
            if (!rows || !rows.length) { done(); return; }
            if (pageNo === 1) {
              effectiveSize = rows.length;
              var d0 = (json && json.data) || {};
              platformTotal = Number(
                (d0 && (d0.total || d0.total_count || d0.total_num)) || (json && json.total) || 0
              ) || 0;
              if (platformTotal) console.log(TAG, '视频分析平台总数：' + platformTotal + ' 条');
            }
            var list = extractVideos(rows);
            if (list.length) {
              total += list.length;
              console.log(TAG, '全自动入库：第 ' + pageNo + ' 页抓到 ' + list.length + ' 条（累计 ' + total + '）');
              postVideos(list);
            }
            postApStatus({ platformTotal: platformTotal, collected: total, page: pageNo, done: false });
            if (rows.length < effectiveSize) { done(); return; }
            if (platformTotal && total >= platformTotal) { done(); return; }
            pageNo++;
            setTimeout(step, 600);
          });
        };
        step();
      }

      /* 兜底：自动点「下一页」，页面自己请求（签名有效），旁路钩子照常采集入库 */
      function findNextPageBtn() {
        var sels = [
          '.auxo-pagination-next', '.semi-page-next', '.ant-pagination-next',
          'li[title="下一页"]', 'button[title="下一页"]', '[aria-label="下一页"]'
        ];
        for (var i = 0; i < sels.length; i++) {
          var el = document.querySelector(sels[i]);
          if (el) return el;
        }
        var all = document.querySelectorAll('li,button,a');
        for (var j = 0; j < all.length; j++) {
          if ((all[j].textContent || '').trim() === '下一页') return all[j];
        }
        return null;
      }

      function clickNextPages(platformTotal, collected) {
        var pages = 0;    // 已翻页数
        var idle = 0;     // 连续「下一页不可点」次数（加载中/到末页）
        var next = function () {
          if (pages >= AP_MAX_PAGE - 1) { postApStatus({ platformTotal: platformTotal, collected: collected, phase: 'click', done: true }); return; }
          var btn = findNextPageBtn();
          if (!btn) { postApStatus({ platformTotal: platformTotal, collected: collected, phase: 'click', done: true }); return; }
          var disabled = /disabled/i.test(String(btn.className || '')) ||
            btn.getAttribute('aria-disabled') === 'true' || btn.disabled;
          if (disabled) {
            // 翻页请求进行中按钮会短暂置灰，等多几轮再判定到末页
            if (idle++ < 6) { setTimeout(next, 2000); return; }
            console.log(TAG, '自动翻页结束：已到最后一页（第 ' + (pages + 1) + ' 页）');
            postApStatus({ platformTotal: platformTotal, collected: collected, phase: 'click', page: pages + 1, done: true });
            return;
          }
          idle = 0;
          if (!pages) console.log(TAG, '主动翻页不可用，改为自动点「下一页」逐页采集');
          try { btn.click(); } catch (e) { return; }
          pages++;
          console.log(TAG, '自动翻页：第 ' + (pages + 1) + ' 页');
          postApStatus({ platformTotal: platformTotal, collected: collected, phase: 'click', page: pages + 1, done: false });
          setTimeout(next, 3000);
        };
        setTimeout(next, 1500);
      }

      // 等页面自身首屏请求完成并学到 flow_more 模板后再接管翻页（最多再等 30s）
      var apTries = 0;
      function waitTplThenScan() {
        if (flowTpl || apTries >= 20) { autoScanAllPages(); return; }
        apTries++;
        setTimeout(waitTplThenScan, 1500);
      }
      setTimeout(waitTplThenScan, 6000);
    }
  } catch (e) {
    console.warn(TAG, '详情页全自动入库启动失败', e);
  }
})();
