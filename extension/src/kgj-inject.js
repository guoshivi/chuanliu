/* 抖包选品 · 考古加 MAIN world 注入
 * 作用：考古加是 Vue3 页面，关联视频的完整数据在 el-table 组件的 props.data 里：
 *   - 真实 vid：优先从 cover（https://pic.kaogujia.com/video/<vid>.jpeg）取
 *   - 少数视频封面走抖音 CDN，vid 在 url 字段（https://www.douyin.com/share/video/<vid>）
 *   - aweme_id 是混淆 token，不能用
 * __vueParentComponent 是页面 JS 的 expando，隔离世界读不到，所以在这里读、postMessage 出去。
 * 并负责翻页：逐页读取 → 点下一页 → 直到最后一页。
 */
(function () {
  'use strict';
  if (window.__dbxhKgjMainLoaded) return;
  window.__dbxhKgjMainLoaded = true;

  var TAG = '[抖包选品·考古加·MAIN]';
  var crawling = false;
  var crawlDone = false;
  var lastPageSig = '';

  function findData() {
    var tables = document.querySelectorAll('.el-table, table');
    for (var i = 0; i < tables.length; i++) {
      var comp = tables[i].__vueParentComponent;
      var hop = 0;
      while (comp && hop++ < 10) {
        var lists = [];
        try { if (comp.props) lists.push(comp.props); } catch (e) { /* ignore */ }
        try { if (comp.ctx) lists.push(comp.ctx); } catch (e) { /* ignore */ }
        for (var j = 0; j < lists.length; j++) {
          var obj = lists[j];
          for (var k in obj) {
            try {
              var v = obj[k];
              if (Array.isArray(v) && v.length && v[0] && typeof v[0] === 'object' && v[0].aweme_id) return v;
            } catch (e) { /* ignore */ }
          }
        }
        comp = comp.parent;
      }
    }
    return null;
  }

  function vidOf(it) {
    var cover = String(it.cover || '');
    var m = cover.match(/\/video\/(\d{15,20})\./);
    if (!m) m = String(it.url || '').match(/\/video\/(\d{15,20})/);
    return m ? m[1] : '';
  }

  // 销量字段是区间字符串（"500-1000" / "0-250" / "0"），取上界转数字；"0" 表示没销量
  function parseSalesNum(v) {
    var s = String(v == null ? '' : v).trim();
    if (!s || s === '-' || s === '--') return 0;
    var parts = s.split('-');
    var last = parts[parts.length - 1] || s;
    last = last.replace(/,/g, '').replace(/[^\d.万亿]/g, '');
    var num = parseFloat(last);
    if (isNaN(num)) return 0;
    if (/亿/.test(last)) num *= 100000000;
    else if (/万/.test(last)) num *= 10000;
    return num;
  }

  function buildList(data) {
    var list = [];
    for (var i = 0; i < data.length; i++) {
      var it = data[i] || {};
      var vid = vidOf(it);
      if (!vid) continue;
      var salesText = it.sales != null ? String(it.sales) : '';
      list.push({
        vid: vid,
        title: it.title || '',
        cover: String(it.cover || '').split('?')[0],
        author: it.nick_name || '',
        publishTime: Number(it.pub_time || 0) || 0,
        playCount: Number(it.play_count || 0) || 0,
        likeCount: Number(it.like_count || 0) || 0,
        commentCount: Number(it.comment_count || 0) || 0,
        shareCount: Number(it.share_count || 0) || 0,
        sales: salesText,
        salesNum: parseSalesNum(salesText),
        gmv: it.gmv != null ? String(it.gmv) : ''
      });
    }
    return list;
  }

  function post(list) {
    if (!list.length) return;
    window.postMessage({ __dbxh: true, kind: 'kgj_videos', list: list }, '*');
  }

  function pageSig(vids) {
    return vids.join(',');
  }

  function waitChange(oldSig, timeoutMs) {
    return new Promise(function (resolve) {
      var started = Date.now();
      var timer = setInterval(function () {
        var d = findData();
        var vids = d ? d.map(vidOf).filter(Boolean) : [];
        if (vids.length && pageSig(vids) !== oldSig) { clearInterval(timer); resolve(true); return; }
        if (Date.now() - started > timeoutMs) { clearInterval(timer); resolve(false); }
      }, 300);
    });
  }

  function pagerInfo() {
    var pager = document.querySelector('.el-pagination');
    if (!pager) return null;
    var next = pager.querySelector('.btn-next');
    var txt = (pager.innerText || '').replace(/\s+/g, ' ');
    var nums = txt.match(/\d+/g) || [];
    // 形如：每页10条 1 2 3 4 32 前往
    var totalPages = 0;
    for (var i = 0; i < nums.length; i++) {
      var n = Number(nums[i]);
      if (n > totalPages && n < 100000) totalPages = n;
    }
    return {
      hasNext: !!(next && !next.disabled),
      next: next,
      totalPages: totalPages,
      text: txt.slice(0, 60)
    };
  }

  function crawlAll() {
    if (crawling) return;
    if (crawlDone) return;
    if (location.pathname.indexOf('/linkVideo') === -1) return;
    crawling = true;

    var seen = {};
    var page = 0;
    var maxPages = 80;

    // 先回到第 1 页，保证每页都从 1 开始
    function gotoFirst(cb) {
      var pager = document.querySelector('.el-pagination');
      if (!pager) { cb(); return; }
      var first = pager.querySelector('.el-pager li.number');
      var active = pager.querySelector('.el-pager .is-active');
      if (!first || (active && active.innerText.trim() === '1')) { cb(); return; }
      var prev = pager.querySelector('.btn-prev');
      if (prev && !prev.disabled) {
        var guard = 0;
        (function back() {
          guard++;
          var p = document.querySelector('.el-pagination .btn-prev');
          if (!p || p.disabled || guard > 100) { cb(); return; }
          var a = document.querySelector('.el-pagination .el-pager .is-active');
          if (a && a.innerText.trim() === '1') { cb(); return; }
          p.click();
          setTimeout(back, 400);
        })();
        return;
      }
      try { first.click(); } catch (e) { /* ignore */ }
      setTimeout(cb, 800);
    }

    function step() {
      var data = findData();
      if (!data || !data.length) { finish(); return; }
      var list = buildList(data);

      // 按列表顺序取：遇到无销量的就停，后面的页也不再翻
      var keep = [];
      var hitZero = false;
      var zeroAt = -1;
      for (var i = 0; i < list.length; i++) {
        var n = Number(list[i].salesNum) || 0;
        var txt = String(list[i].sales || '').trim();
        if (n <= 0 || !txt || txt === '0' || txt === '-' || txt === '--') {
          hitZero = true;
          zeroAt = i;
          break;
        }
        keep.push(list[i]);
      }

      var fresh = keep.filter(function (x) { return !seen[x.vid]; });
      for (var j = 0; j < keep.length; j++) seen[keep[j].vid] = 1;

      page++;
      var info = pagerInfo();
      var total = Object.keys(seen).length;
      console.log(TAG, '第 ' + page + ' 页：' + list.length + ' 条，有销量 ' + keep.length + '，新增 ' + fresh.length +
        '，累计 ' + total + (hitZero ? '（第 ' + (zeroAt + 1) + ' 条无销量，停止）' : '') +
        (info ? '（共 ' + info.totalPages + ' 页）' : ''));

      if (fresh.length) post(fresh);

      if (hitZero) { finish(); return; }

      var oldSig = pageSig(list.map(function (x) { return x.vid; }));
      if (!info || !info.hasNext || page >= maxPages) { finish(); return; }

      nextPage(info, oldSig);
    }

    function nextPage(info, oldSig) {
      var now = pagerInfo();
      if (!now || !now.hasNext) { finish(); return; }
      try {
        now.next.click();
      } catch (e) {
        console.log(TAG, '点击下一页失败', e && e.message);
        finish();
        return;
      }
      waitChange(oldSig, 7000).then(function (changed) {
        if (!changed) {
          console.log(TAG, '翻页后数据没变化，结束');
          finish();
          return;
        }
        step();
      });
    }

    function finish() {
      var total = Object.keys(seen).length;
      console.log(TAG, '翻页结束：共 ' + page + ' 页，抓到 ' + total + ' 条 vid');
      window.postMessage({ __dbxh: true, kind: 'kgj_crawl_done', total: total, pages: page }, '*');
      crawling = false;
      crawlDone = true;
    }

    gotoFirst(step);
  }

  // 列表页：把第一行的 product_id（考古加的短 ID，如 GGpRnGKgxBagE）交给隔离世界直接跳转
  function postProductId() {
    if (location.pathname.indexOf('/darenSquare/productList') === -1) return;
    var tables = document.querySelectorAll('.el-table');
    for (var i = 0; i < tables.length; i++) {
      var comp = tables[i].__vueParentComponent;
      var hop = 0;
      while (comp && hop++ < 10) {
        var srcs = [];
        try { if (comp.props) srcs.push(comp.props); } catch (e) { /* ignore */ }
        try { if (comp.ctx) srcs.push(comp.ctx); } catch (e) { /* ignore */ }
        for (var j = 0; j < srcs.length; j++) {
          for (var k in srcs[j]) {
            try {
              var v = srcs[j][k];
              if (Array.isArray(v) && v.length && v[0] && v[0].product_id && v[0].title) {
                window.postMessage({
                  __dbxh: true,
                  kind: 'kgj_product',
                  product_id: String(v[0].product_id),
                  title: String(v[0].title || '').slice(0, 60)
                }, '*');
                return;
              }
            } catch (e) { /* ignore */ }
          }
        }
        comp = comp.parent;
      }
    }
  }

  // 单页扫描（没有分页时也走一次）
  function scanOnce() {
    if (location.pathname.indexOf('/productDetails/') === -1) return;
    var data = findData();
    if (!data || !data.length) return;
    var list = buildList(data);
    if (!list.length) return;
    var sig = pageSig(list.map(function (x) { return x.vid; }));
    if (sig === lastPageSig) return;
    lastPageSig = sig;
    post(list);
  }

  // 主循环：在关联视频页自动翻页抓全量
  function tick() {
    if (location.pathname.indexOf('/darenSquare/productList') !== -1) postProductId();
    if (location.pathname.indexOf('/linkVideo') !== -1) {
      if (!crawling && findData() && pagerInfo()) crawlAll();
      else if (!crawling && findData()) scanOnce();
    }
  }

  setInterval(tick, 1200);
  setTimeout(tick, 2500);
})();
