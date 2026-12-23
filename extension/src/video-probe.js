/* 抖包选品 · 素材合规预检（内容脚本共享）
 *
 * 在「添加素材」前按补素材同一口径拦截不合规素材，避免入库后 relay 阶段
 * 才被 qc_skip 过滤、计划显示「素材已用尽」。
 *
 * 规则与后端 scripts/tos_fetch_runner.py / app/relay_enqueue.py 对齐：
 *   · 分辨率：竖版 9:16 / 横版 16:9（比例容差 1%），短边 ≥720、长边 ≤2560
 *   · 时长：4.2s ~ 299.5s（兼容毫秒/秒两种口径）
 *   · 大小：≤450MB
 *   · 码率：≥700kbps（大小与时长都已知时才判断）
 *
 * 读取方式：
 *   1) 优先探测 hd_url（后端解析得到的原画直链，分辨率与 relay 实际下载一致）；
 *   2) 没有 hd_url 再退回列表里的 videoUrl（罗盘给的是 1080p 转码流，可能与原画不一致）；
 *   3) 拿不到直链 / 直链失效一律按「未知」放行，不误伤；
 *   4) 不调用后端解析接口：那是第三方付费接口且有限流，预检不能占用补素材额度。
 */
(function () {
  'use strict';
  if (window.__dbxhProbe) return;

  var MIN_SHORT = 720;             // 短边下限：540x960 / 576x1024 这类低清千川不收
  var MAX_LONG = 2560;             // 长边上限：实测 1440x2560 可收，1536x2730 起千川判尺寸错误
  var RATIO = 9 / 16;              // 短边 / 长边
  var RATIO_TOL = RATIO * 0.01;    // 比例容差 1%：与后端 QC_MIN_RATIO_TOL 保持一致
  var MIN_SECONDS = 4.2;           // 与后端 QC_MIN_VIDEO_SECONDS 一致
  var MAX_SECONDS = 299.5;         // 与后端 QC_MAX_VIDEO_SECONDS 一致
  var MAX_BYTES = 450 * 1024 * 1024; // 与后端 QC_MAX_VIDEO_MB=450 一致
  var MIN_KBPS = 700;              // 与后端 QC_MIN_VIDEO_KBPS 一致
  var TIMEOUT = 6000;
  var cache = {};     // vid/url -> {state,w,h,reason,short,src,u}

  function classify(w, h) {
    w = Number(w) || 0;
    h = Number(h) || 0;
    if (!w || !h) return { state: 'unknown', w: 0, h: 0, reason: '' };
    var short = Math.min(w, h), long = Math.max(w, h);
    if (short < MIN_SHORT || long > MAX_LONG) {
      return {
        state: 'bad', w: w, h: h,
        reason: '分辨率为 ' + w + 'x' + h + '，千川要求 9:16/16:9（短边 ≥720、长边 ≤2560）'
      };
    }
    if (Math.abs(short / long - RATIO) > RATIO_TOL) {
      return {
        state: 'bad', w: w, h: h,
        reason: '分辨率为 ' + w + 'x' + h + '，千川只收 9:16 / 16:9 比例'
      };
    }
    return { state: 'ok', w: w, h: h, reason: '' };
  }

  /* 采集链路 duration 有毫秒/秒两种口径，统一成秒；负数保留（图文/不可用标记） */
  function durationSeconds(raw) {
    var d = Number(raw) || 0;
    if (d > 1000) d = d / 1000;
    return d;
  }

  function sizeBytesOf(video) {
    var v = video || {};
    return Number(v.sizeBytes || v.size_bytes || v.size || 0) || 0;
  }

  /* 元数据校验（不需要加载视频）：时长 / 大小 / 码率 */
  function classifyMeta(video) {
    var v = video || {};
    var d = durationSeconds(v.duration != null ? v.duration : v.video_duration);
    var size = sizeBytesOf(v);
    if (d < 0) {
      return { state: 'bad', w: 0, h: 0, short: '不可用',
               reason: '作品不可用（图文/已删除）' };
    }
    if (d && (d < MIN_SECONDS || d > MAX_SECONDS)) {
      return { state: 'bad', w: 0, h: 0, short: '时长不合规',
               reason: '时长不合规 ' + d.toFixed(1) + 's（需' +
                 MIN_SECONDS + '-' + MAX_SECONDS + 's）' };
    }
    if (size && size > MAX_BYTES) {
      return { state: 'bad', w: 0, h: 0, short: '超450MB',
               reason: '超过大小限制 ' + Math.round(size / 1048576) +
                 'MB > ' + Math.round(MAX_BYTES / 1048576) + 'MB' };
    }
    if (size && d) {
      var kbps = size * 8 / d / 1000;
      if (kbps < MIN_KBPS) {
        return { state: 'bad', w: 0, h: 0, short: '码率过低',
                 reason: '码率过低 ' + Math.round(kbps) + 'kbps < ' + MIN_KBPS + 'kbps' };
      }
    }
    return null;
  }

  function fromVideoElement(el) {
    if (!el) return null;
    var w = Number(el.videoWidth || 0), h = Number(el.videoHeight || 0);
    return w && h ? { width: w, height: h } : null;
  }

  /* 播放页可能有多个 video（推荐流/隐藏预览），取面积最大且已有元数据的主播放器 */
  function pageVideo() {
    var list = document.querySelectorAll('video');
    var best = null, bestArea = 0;
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (!el.videoWidth || !el.videoHeight) continue;
      var r = el.getBoundingClientRect();
      var area = Math.max(1, r.width | 0) * Math.max(1, r.height | 0);
      if (area > bestArea) { best = el; bestArea = area; }
    }
    return best;
  }

  function probeUrl(url, timeoutMs) {
    return new Promise(function (resolve) {
      if (!url) { resolve(null); return; }
      var v = document.createElement('video');
      var done = false;
      var timer = setTimeout(function () { finish(null); }, timeoutMs || TIMEOUT);
      function finish(r) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { v.removeAttribute('src'); v.load(); } catch (e) { /* ignore */ }
        try { if (v.parentNode) v.parentNode.removeChild(v); } catch (e) { /* ignore */ }
        resolve(r);
      }
      v.preload = 'metadata';
      v.muted = true;
      v.setAttribute('playsinline', '');
      v.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
      v.addEventListener('loadedmetadata', function () {
        var d = fromVideoElement(v);
        finish(d ? { width: d.width, height: d.height } : null);
      });
      v.addEventListener('error', function () { finish(null); });
      v.src = url;
      try { document.documentElement.appendChild(v); } catch (e) { finish(null); }
    });
  }

  function hdUrlOf(video) {
    var v = video || {};
    return String(v.hd_url || v.hdUrl || '');
  }

  /* 探测候选地址：hd_url（原画，与 relay 实际下载一致）优先，其次转码直链 */
  function urlList(video) {
    var v = video || {};
    var out = [], seen = {};
    var cands = [hdUrlOf(v), v.videoUrl || v.video_url || v.playUrl];
    for (var i = 0; i < cands.length; i++) {
      var u = String(cands[i] || '');
      if (!u || seen[u]) continue;
      seen[u] = 1;
      out.push(u);
    }
    return out;
  }

  /* 顺序探测多个地址：第一个成功读出宽高的为准，总耗时不超过 timeoutMs */
  function probeFirst(urls, timeoutMs) {
    var deadline = Date.now() + (timeoutMs || TIMEOUT);
    var idx = 0;
    function next() {
      if (idx >= urls.length) return Promise.resolve(null);
      var left = deadline - Date.now();
      if (left <= 300) return Promise.resolve(null);
      var url = urls[idx++];
      return probeUrl(url, left).then(function (d) {
        if (d) return { dims: d, url: url };
        return next();
      });
    }
    return next();
  }

  /* 查一条视频：{state: ok|bad|unknown, w, h, reason, short?, src?} */
  function checkVideo(video, timeoutMs) {
    var vid = String((video && video.vid) || '');
    var urls = urlList(video);
    var hd = hdUrlOf(video);
    var key = vid ? 'v:' + vid : 'u:' + urls.join('|');
    var old = key !== 'u:' ? cache[key] : null;
    if (old) {
      // 原画 / 元数据的结论是权威结论，直接复用
      if (old.src === 'hd' || old.src === 'meta') return Promise.resolve(old);
      // 没有原画直链时，转码直链的结论可直接复用
      if (!hd) return Promise.resolve(old);
    }

    var metaBad = classifyMeta(video);
    if (metaBad) {
      metaBad.src = 'meta';
      metaBad.u = '';
      if (key !== 'u:') cache[key] = metaBad;
      return Promise.resolve(metaBad);
    }

    if (!urls.length) {
      return Promise.resolve(old || { state: 'unknown', w: 0, h: 0, reason: '' });
    }

    return probeFirst(urls, timeoutMs)
      .then(function (got) {
        if (!got || !got.dims) {
          return old || { state: 'unknown', w: 0, h: 0, reason: '' };
        }
        var r = classify(got.dims.width, got.dims.height);
        r.src = (got.url && got.url === hd) ? 'hd' : 'url';
        r.u = got.url;
        if (key !== 'u:' && r.state !== 'unknown') {
          cache[key] = r;
        }
        return r;
      })
      .catch(function () {
        return old || { state: 'unknown', w: 0, h: 0, reason: '' };
      });
  }

  /* 批量查：不合规的进 skipped，其余（合规/未知/超时未测）放行 */
  function checkList(videos, opts) {
    opts = opts || {};
    var concurrency = Math.max(1, Number(opts.concurrency) || 4);
    var deadline = Date.now() + Math.max(1500, Number(opts.deadlineMs) || 9000);
    var list = (videos || []).slice();
    var valid = [], skipped = [], settled = {}, idx = 0;
    return new Promise(function (resolve) {
      if (!list.length) { resolve({ valid: valid, skipped: skipped }); return; }
      var closed = false;
      var guard = setTimeout(function () { close(); }, deadline);
      function close() {
        if (closed) return;
        closed = true;
        clearTimeout(guard);
        // 未测完的按未知放行
        for (var i = 0; i < list.length; i++) {
          if (list[i] && !settled[i]) { settled[i] = 1; valid.push(list[i]); }
        }
        resolve({ valid: valid, skipped: skipped });
      }
      function launch() {
        if (closed) return;
        if (idx >= list.length) return;
        var i = idx++;
        var v = list[i];
        if (!v) { settled[i] = 1; launch(); return; }
        checkVideo(v, Math.min(TIMEOUT, Math.max(1500, deadline - Date.now()))).then(function (r) {
          if (closed || settled[i]) return;
          settled[i] = 1;
          if (r && r.state === 'bad') {
            skipped.push({ video: v, w: r.w, h: r.h, reason: r.reason,
                           short: r.short || '', src: r.src || '' });
          } else valid.push(v);
          launch();
        });
      }
      for (var i = 0; i < concurrency; i++) launch();
    });
  }

  function label(r) {
    if (!r || r.state !== 'bad') return '';
    if (r.short) return r.short;
    if (r.w && r.h) return '不合规 ' + r.w + 'x' + r.h;
    return '不合规';
  }

  /* 同步读缓存（已探测过的 bad 结果），用于 DOM 重渲染后立即恢复禁用态 */
  function cached(video) {
    var vid = String((video && video.vid) || '');
    return vid ? (cache['v:' + vid] || null) : null;
  }

  /* 写入/覆盖缓存：原画/元数据结论优先，播放器（转码流）实测不能覆盖 */
  function remember(vid, r) {
    vid = String(vid || '');
    if (!vid || !r || (r.state !== 'ok' && r.state !== 'bad')) return;
    var old = cache['v:' + vid];
    if (old && (old.src === 'hd' || old.src === 'meta') && !r.src) return;
    cache['v:' + vid] = r;
  }

  /* 撤销某条视频的缓存判定（行数据变化/视频重新加载时使用） */
  function forget(vid) {
    vid = String(vid || '');
    if (vid) delete cache['v:' + vid];
  }

  window.__dbxhProbe = {
    classify: classify,
    classifyMeta: classifyMeta,
    fromVideoElement: fromVideoElement,
    pageVideo: pageVideo,
    probeUrl: probeUrl,
    checkVideo: checkVideo,
    checkList: checkList,
    cached: cached,
    remember: remember,
    forget: forget,
    label: label
  };
})();
