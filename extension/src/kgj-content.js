/* 抖包选品 · 考古加适配
 * 1) 从百应「考古家」跳过来（productList?keyword=<商品链接>）：自动点开对应商品
 * 2) 进入商品详情后：自动切到「关联视频」，抓每条视频的 vid 并入库
 * 考古加的商品行/表格只认真实鼠标事件，点击统一走后台 CDP_CLICK_AT。
 */
(function () {
  'use strict';
  if (window.__dbxhKgjLoaded) return;
  window.__dbxhKgjLoaded = true;

  var TAG = '[抖包选品·考古加]';
  var PID_KEY = 'dbxh_kgj_pid';
  var CLICK_KEY = 'dbxh_kgj_clicked';
  var GOTO_KEY = 'dbxh_kgj_goto';
  var VIDS_KEY = 'dbxh_kgj_pushed_vids';

  function qs(name) {
    try {
      var m = location.href.match(new RegExp('[?&]' + name + '=([^&]+)'));
      return m ? decodeURIComponent(m[1] || '') : '';
    } catch (e) {
      return '';
    }
  }
  function ssGet(k) { try { return sessionStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function ssSet(k, v) { try { sessionStorage.setItem(k, v); } catch (e) { /* ignore */ } }

  // 商品详情会在新标签打开，sessionStorage 不跨标签，所以商品ID用 localStorage + 时间戳
  function setPid(pid) {
    try { localStorage.setItem(PID_KEY, JSON.stringify({ pid: String(pid), ts: Date.now() })); } catch (e) { /* ignore */ }
  }
  function getPid() {
    try {
      var raw = localStorage.getItem(PID_KEY);
      if (!raw) return '';
      var o = JSON.parse(raw);
      if (!o || !o.pid) return '';
      if (Date.now() - Number(o.ts || 0) > 30 * 60 * 1000) return '';
      return String(o.pid);
    } catch (e) {
      return '';
    }
  }

  function pidFromLink(link) {
    var m = String(link || '').match(/[?&]id=(\d{10,20})/) || String(link || '').match(/(\d{15,20})/);
    return m ? m[1] : '';
  }

  function realClick(x, y) {
    try {
      chrome.runtime.sendMessage({ type: 'CDP_CLICK_AT', payload: { x: x, y: y } }, function (res) {
        var err = chrome.runtime.lastError;
        if (err || !res || !res.ok) console.warn(TAG, '真实点击失败', (err && err.message) || (res && res.error));
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  function clickElement(el, padX) {
    if (!el) return false;
    var r = el.getBoundingClientRect();
    if (!r || !r.width) return false;
    if (r.top < 0 || r.top > innerHeight) {
      try { el.scrollIntoView({ block: 'center' }); } catch (e) { /* ignore */ }
      r = el.getBoundingClientRect();
    }
    var x = Math.round(r.left + (padX == null ? Math.min(40, r.width / 2) : padX));
    var y = Math.round(r.top + r.height / 2);
    if (!x || !y) return false;
    return realClick(x, y);
  }

  /* ---------- 1. 商品列表：自动点开商品 ---------- */
  function autoOpenProduct() {
    if (location.pathname.indexOf('/darenSquare/productList') === -1) return;
    var kw = qs('keyword');
    if (!/haohuo\.jinritemai\.com|product_id=\d{10,}/i.test(kw)) return;
    var pid = pidFromLink(kw);
    if (pid) setPid(pid);
    if (ssGet(CLICK_KEY) === location.href) return;

    // 正常路径：主世界读到 product_id 后直接跳转；这里只做 15 秒兜底点击
    setTimeout(function () {
      if (location.pathname.indexOf('/productDetails/') !== -1) return;
      if (ssGet(GOTO_KEY)) return;
      var row = document.querySelector('tr.el-table__row');
      if (!row) return;
      var title = row.querySelector('.item-product .title') || row.querySelector('.title') || row.querySelector('.item-product') || row;
      if (clickElement(title)) {
        ssSet(CLICK_KEY, location.href);
        console.log(TAG, '兜底点击商品', pid || '');
      }
    }, 15000);
  }

  /* ---------- 2. 商品详情：切「关联视频」+ 抓 vid ---------- */
  function parseRows() {
    var rows = document.querySelectorAll('tr.el-table__row');
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var img = row.querySelector('img[src*="/video/"]');
      var src = img ? img.getAttribute('src') || '' : '';
      var m = src.match(/\/video\/(\d{15,20})\./);
      if (!m) continue;
      var vid = m[1];

      var tds = [];
      var all = row.querySelectorAll('td');
      for (var j = 0; j < all.length; j++) {
        var tx = (all[j].innerText || '').replace(/\s+/g, ' ').trim();
        if (tx) tds.push(tx);
      }

      var author = '';
      var publish = '';
      var metrics = [];
      for (var k = 0; k < tds.length; k++) {
        var s = tds[k];
        if (!author && s.indexOf('粉丝数') !== -1) author = s.split('粉丝数')[0].trim();
        else if (!publish && /^\d{2}\/\d{2} \d{2}:\d{2}$/.test(s)) publish = s;
        else if (/^[\d.,]+(万|亿)?([-~][\d.,]+(万|亿)?)?$/.test(s) || /^\d+(\.\d+)?%$/.test(s)) metrics.push(s);
      }

      var title = tds.length ? tds[0] : '';
      title = title.replace(/在\d{4}年\d{1,2}月\d{1,2}日创作的短视频\s*/, '').replace(/\s*(时尚|美妆|母婴|家居|美食|带货)\s*$/, '').trim();
      var titleEl = row.querySelector('.title-style');
      if (titleEl && (titleEl.innerText || '').trim()) title = (titleEl.innerText || '').trim();

      out.push({
        vid: vid,
        title: title.slice(0, 120),
        cover: src.split('?')[0],
        author: author,
        publishText: publish,
        metrics: metrics.slice(0, 4),
        raw: (row.innerText || '').replace(/\s+/g, ' ').slice(0, 200)
      });
    }
    return out;
  }

  // 只保留有销量的（考古加销量显示为 0 即无销量）
  function hasSales(x) {
    var n = Number(x && x.salesNum);
    if (!isNaN(n) && n > 0) return true;
    var s = String((x && x.sales) || '').trim();
    if (!s || s === '0' || s === '-' || s === '--') return false;
    // 兜底：非"0"的区间文本视为有销量
    return true;
  }

  function pushVideos(list) {
    var pid = getPid();
    if (!pid || !list.length) return;
    var seen = {};
    try {
      var arr = JSON.parse(ssGet(VIDS_KEY) || '[]');
      if (Array.isArray(arr)) arr.forEach(function (v) { seen[v] = 1; });
    } catch (e) { /* ignore */ }
    var fresh = list.filter(function (x) {
      return x.vid && /^\d{15,20}$/.test(String(x.vid)) && !seen[x.vid] && hasSales(x);
    });
    if (!fresh.length) {
      console.log(TAG, '本轮没有新增的有销量视频');
      return;
    }

    var payload = fresh.map(function (x) {
      return {
        vid: x.vid,
        title: x.title,
        cover: x.cover,
        author: x.author,
        videoUrl: '',
        sales: x.sales || '',
        salesAmount: x.gmv || '',
        shareUrl: 'https://www.douyin.com/video/' + x.vid
      };
    });

    // 分页可能上百条，按 50 条一批入库
    var CHUNK = 50;
    var idx = 0;
    var pushed = [];

    function nextChunk() {
      if (idx >= payload.length) {
        var all = Object.keys(seen).concat(pushed);
        ssSet(VIDS_KEY, JSON.stringify(all));
        console.log(TAG, '有销量视频已入库', pid, pushed.length, '条（累计 ' + all.length + '）');
        return;
      }
      var chunk = payload.slice(idx, idx + CHUNK);
      idx += CHUNK;
      try {
        chrome.runtime.sendMessage({ type: 'PUSH_COMPASS_VIDEOS', payload: { productId: pid, videos: chunk } }, function (res) {
          var err = chrome.runtime.lastError;
          if (err || !res || !res.ok) {
            console.warn(TAG, '视频入库失败', (err && err.message) || (res && res.error));
            return;
          }
          for (var i = 0; i < chunk.length; i++) pushed.push(chunk[i].vid);
          nextChunk();
        });
      } catch (e) { /* ignore */ }
    }
    nextChunk();
  }

  function autoVideoTab() {
    if (location.pathname.indexOf('/productDetails/') === -1) return;
    if (location.pathname.indexOf('/linkVideo') !== -1) return;
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      if (tries > 20) { clearInterval(timer); return; }
      var tab = null;
      var els = document.querySelectorAll('div,span,a,li');
      for (var i = 0; i < els.length; i++) {
        if ((els[i].innerText || '').trim() === '关联视频' && els[i].offsetParent) { tab = els[i]; break; }
      }
      if (!tab) return;
      clearInterval(timer);
      try { tab.click(); } catch (e) { /* ignore */ }
      setTimeout(function () {
        if (location.pathname.indexOf('/linkVideo') === -1) clickElement(tab);
      }, 800);
    }, 500);
  }

  // 表格是虚拟滚动：先滚内部滚动容器，再逐行 scrollIntoView 兜底；最多滚 3 轮
  function collectByScrolling(done) {
    var seen = {};
    var all = [];
    var round = 0;

    function take() {
      var got = parseRows();
      for (var k = 0; k < got.length; k++) {
        var v = got[k];
        if (v && v.vid && !seen[v.vid]) { seen[v.vid] = 1; all.push(v); }
      }
    }

    function findScroller() {
      var row = document.querySelector('tr.el-table__row');
      var el = row ? row.parentElement : null;
      var i = 0;
      while (el && i++ < 14) {
        if (el.scrollHeight > el.clientHeight + 10) return el;
        el = el.parentElement;
      }
      return null;
    }

    function scrollContainer(cb) {
      var box = findScroller();
      if (!box) { cb(); return; }
      box.scrollTop = 0;
      var steps = 0;
      function tick() {
        take();
        steps++;
        var max = box.scrollHeight;
        if (box.scrollTop + box.clientHeight >= max - 4 || steps > 30) {
          box.scrollTop = 0;
          cb();
          return;
        }
        box.scrollTop = box.scrollTop + Math.max(200, Math.round(box.clientHeight * 0.8));
        setTimeout(tick, 220);
      }
      setTimeout(tick, 150);
    }

    function oneRound(cb) {
      var rows = [].slice.call(document.querySelectorAll('tr.el-table__row'));
      if (!rows.length) { cb(); return; }
      var i = 0;
      function step() {
        if (i >= rows.length) { cb(); return; }
        var row = rows[i++];
        try { row.scrollIntoView({ block: 'center' }); } catch (e) { /* ignore */ }
        setTimeout(function () {
          take();
          step();
        }, 180);
      }
      step();
    }

    function loop() {
      var before = all.length;
      scrollContainer(function () {
        oneRound(function () {
          round++;
          if (all.length > before && round < 3) { loop(); return; }
          try {
            var r0 = document.querySelector('tr.el-table__row');
            if (r0) r0.scrollIntoView({ block: 'center' });
          } catch (e) { /* ignore */ }
          done(all);
        });
      });
    }
    loop();
  }

  function autoGrabVideos() {
    if (location.pathname.indexOf('/linkVideo') === -1) return;
    // 有分页时由 MAIN world 负责翻页抓全量，这里只做无分页的兜底
    if (document.querySelector('.el-pagination')) return;
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      var n = document.querySelectorAll('tr.el-table__row').length;
      if (!n) {
        if (tries > 40) clearInterval(timer);
        return;
      }
      clearInterval(timer);
      collectByScrolling(function (list) {
        if (!list.length) return;
        console.log(TAG, '抓到视频', list.length, '条：', list.slice(0, 6).map(function (x) { return x.vid; }).join(', '));
        pushVideos(list);
      });
    }, 700);
  }

  function run() {
    autoOpenProduct();
    autoVideoTab();
    autoGrabVideos();
  }

  // 主世界（kgj-inject.js）回传的商品 ID / 视频列表
  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || !d.__dbxh) return;

    if (d.kind === 'kgj_product') {
      if (location.pathname.indexOf('/darenSquare/productList') === -1) return;
      if (!/haohuo\.jinritemai\.com|product_id=\d{10,}/i.test(qs('keyword'))) return;
      if (ssGet(GOTO_KEY) === d.product_id) return;
      ssSet(GOTO_KEY, d.product_id);
      console.log(TAG, '直接进入商品详情', d.product_id, d.title);
      location.href = 'https://www.kaogujia.com/productDetails/linkVideo/' + encodeURIComponent(d.product_id);
      return;
    }

    if (d.kind === 'kgj_videos' && Array.isArray(d.list)) {
      var pid = getPid();
      if (!pid) return;
      console.log(TAG, '收到主世界视频', d.list.length, '条');
      pushVideos(d.list.map(function (x) {
        x.shareUrl = x.shareUrl || ('https://www.douyin.com/video/' + x.vid);
        return x;
      }));
      return;
    }

    if (d.kind === 'kgj_crawl_done') {
      console.log(TAG, '翻页完成，共 ' + d.pages + ' 页 ' + d.total + ' 条 vid');
    }
  });

  run();
  var lastHref = location.href;
  setInterval(function () {
    if (location.href !== lastHref) {
      lastHref = location.href;
      run();
    }
  }, 1000);
})();
