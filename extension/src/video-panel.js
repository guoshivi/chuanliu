/* 抖包选品 · 通用「带货视频」面板
 * 与罗盘面板同款样式；支持无限下拉（每次追加一批）、时长过滤、高清播放、批量加素材。
 * 用法：
 *   window.__dbxhVideoPanel.open({ pid, title, items, pageSize, maxDurationMs })
 */
(function () {
  'use strict';
  if (window.__dbxhVideoPanel) return;

  var host = null;
  var sr = null;
  var state = {
    pid: '',
    title: '',
    items: [],
    shown: 0,
    pageSize: 40,
    selected: {},
    showUnknown: true,
    maxDurationMs: 150000
  };

  function bg(type, payload) {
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

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtDur(ms) {
    var n = Number(ms) || 0;
    if (n <= 0) return '';
    var t = Math.round(n / 1000);
    return Math.floor(t / 60) + ':' + ('0' + (t % 60)).slice(-2);
  }

  function fmtTime(sec) {
    var ts = Number(sec) || 0;
    if (!ts) return '';
    var d = new Date(ts * 1000);
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' +
      ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  function filtered() {
    return state.items.filter(function (v) {
      var d = Number(v.duration) || 0;
      if (d < 0) return false;
      if (d > state.maxDurationMs) return false;
      if (String(v.sales_text || '').trim() === '0') return false;
      // 时长未知（待解析）默认不展示，解析出时长后再出现
      if (!d && !state.showUnknown) return false;
      return true;
    });
  }

  function stats() {
    var s = { total: state.items.length, resolved: 0, unknown: 0, over: 0, invalid: 0, failed: 0, noSales: 0 };
    for (var i = 0; i < state.items.length; i++) {
      var it = state.items[i];
      var d = Number(it.duration) || 0;
      if (String(it.sales_text || '').trim() === '0') { s.noSales++; continue; }
      if (d === -1) s.invalid++;
      else if (d === -2) s.failed++;
      else if (!d) s.unknown++;
      else if (d > state.maxDurationMs) s.over++;
      else s.resolved++;
    }
    return s;
  }

  function renderStatus() {
    if (!sr) return;
    var bar = sr.querySelector('.st');
    if (!bar) return;
    var s = stats();
    bar.innerHTML =
      '<span class="ok">可展示 ' + s.resolved + ' 条</span>' +
      (s.unknown ? '<span class="pend">待解析 ' + s.unknown + '</span>' : '') +
      (s.over ? '<span class="over">超时长 ' + s.over + '</span>' : '') +
      (s.invalid ? '<span class="bad">非视频 ' + s.invalid + '</span>' : '') +
      (s.failed ? '<span class="bad">解析失败 ' + s.failed + '</span>' : '') +
      (s.noSales ? '<span class="bad">无销量 ' + s.noSales + '</span>' : '') +
      (s.unknown
        ? '<a class="tg" data-tg="1">' + (state.showUnknown ? '隐藏待解析' : '显示待解析') + '</a>'
        : '');
    var tg = bar.querySelector('[data-tg]');
    if (tg) {
      tg.addEventListener('click', function () {
        state.showUnknown = !state.showUnknown;
        var body = sr.querySelector('.b');
        if (body) body.innerHTML = '';
        state.shown = 0;
        appendBatch();
        renderStatus();
      });
    }
  }

  function cardHtml(v, i) {
    var dur = fmtDur(v.duration);
    var cover = v.cover || '';
    var hd = !!(v.hd_url || v.hd);
    return '<label class="card">' +
      '<input type="checkbox" data-i="' + i + '"' + (state.selected[v.vid] ? ' checked' : '') + '>' +
      '<div class="cov" data-play="' + i + '">' +
      (cover ? '<img src="' + esc(cover) + '" loading="lazy" decoding="async">' : '<span>▶</span>') +
      '<i class="play">▶</i>' +
      (dur ? '<i class="dur">' + dur + '</i>' : '<i class="dur unk">待解析</i>') +
      '</div>' +
      '<div class="info">' +
      (hd ? '<div class="tags"><span class="hd">高清</span></div>' : '') +
      '<div class="tt" title="' + esc(v.title) + '">' + esc(v.title || '（无标题）') + '</div>' +
      (v.author ? '<div class="au"><span class="dot"></span>' + esc(v.author) + '</div>'
        : '<div class="au muted">达人未知</div>') +
      (v.publishTime ? '<div class="pt">发布时间：' + fmtTime(v.publishTime) + '</div>' : '') +
      '</div></label>';
  }

  function appendBatch() {
    var list = filtered();
    var body = sr && sr.querySelector('.b');
    if (!body) return;
    var end = body.querySelector('.end');
    if (end) end.remove();

    if (state.shown >= list.length) {
      var d = document.createElement('div');
      d.className = 'end';
      d.textContent = '— 已到底，共 ' + list.length + ' 条 —';
      body.appendChild(d);
      return;
    }
    var next = list.slice(state.shown, state.shown + state.pageSize);
    var html = next.map(function (v, k) { return cardHtml(v, state.shown + k); }).join('');
    var tmp = document.createElement('div');
    tmp.innerHTML = html;
    while (tmp.firstChild) body.appendChild(tmp.firstChild);
    state.shown += next.length;
    bindCards();

    if (state.shown >= list.length) {
      var d2 = document.createElement('div');
      d2.className = 'end';
      d2.textContent = '— 已到底，共 ' + list.length + ' 条 —';
      body.appendChild(d2);
    }
  }

  function bindScroll() {
    var body = sr && sr.querySelector('.b');
    if (!body || body.__scrollBound) return;
    body.__scrollBound = true;
    body.addEventListener('scroll', function () {
      if (body.scrollTop + body.clientHeight >= body.scrollHeight - 160) appendBatch();
    });
  }

  function bindCards() {
    if (!sr) return;
    sr.querySelectorAll('.cov[data-play]').forEach(function (el) {
      if (el.__bound) return;
      el.__bound = true;
      el.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        var i = Number(el.getAttribute('data-play'));
        var v = filtered()[i];
        if (v) play(v);
      });
    });
    sr.querySelectorAll('input[data-i]').forEach(function (el) {
      if (el.__bound) return;
      el.__bound = true;
      el.addEventListener('change', function () {
        var i = Number(el.getAttribute('data-i'));
        var v = filtered()[i];
        if (!v) return;
        state.selected[v.vid] = el.checked;
        updateCount();
      });
    });
  }

  function selectedList() {
    var list = filtered();
    var out = [];
    for (var i = 0; i < list.length; i++) if (state.selected[list[i].vid]) out.push(list[i]);
    return out;
  }

  function updateCount() {
    var btn = sr && sr.querySelector('#add');
    if (btn) btn.textContent = '添加选中素材（' + selectedList().length + '）';
  }

  function play(v) {
    var ov = document.createElement('div');
    ov.className = 'pl';
    ov.innerHTML = '<div class="box"><i class="x">✕</i><div class="noplay">解析中…</div></div>';
    sr.appendChild(ov);
    var close = function () { ov.remove(); };
    ov.querySelector('.x').addEventListener('click', close);
    ov.addEventListener('click', function (e) { if (e.target === ov) close(); });

    var show = function (url) {
      var box = ov.querySelector('.box');
      box.innerHTML = '<i class="x">✕</i>' +
        '<video src="' + esc(url) + '" controls autoplay playsinline></video>' +
        '<div class="tip"><span>' + esc(v.title || '') + '</span>' +
        '<a href="https://www.douyin.com/video/' + esc(v.vid) + '" target="_blank" rel="noreferrer">打开抖音</a></div>';
      box.querySelector('.x').addEventListener('click', close);
      var video = box.querySelector('video');
      video.addEventListener('playing', function () {
        var t = box.querySelector('.tap');
        if (t) t.remove();
      });
      setTimeout(function () {
        if (video.paused && !box.querySelector('.tap')) {
          var tap = document.createElement('div');
          tap.className = 'tap';
          tap.textContent = '▶';
          tap.addEventListener('click', function () { video.play(); tap.remove(); });
          box.appendChild(tap);
        }
      }, 1600);
    };

    var cached = v.hd_url || '';
    if (cached) { show(cached); return; }
    bg('RESOLVE_PLAY_URL', { vid: v.vid }).then(function (d) {
      if (d && d.url) {
        v.hd_url = d.url;
        if (d.durationMs) v.duration = d.durationMs;
        show(d.url);
      } else {
        ov.querySelector('.box').innerHTML = '<i class="x">✕</i><div class="noplay">解析失败</div>';
        ov.querySelector('.x').addEventListener('click', close);
      }
    }).catch(function (e) {
      ov.querySelector('.box').innerHTML = '<i class="x">✕</i><div class="noplay">解析失败：' + esc(e.message) + '</div>';
      ov.querySelector('.x').addEventListener('click', close);
    });
  }

  var CSS = ':host{all:initial}' +
    '.st{display:flex;align-items:center;gap:8px;padding:6px 12px;border-bottom:1px solid #f0f0f0;background:#fff;font-size:11.5px;color:#8a919f;flex-wrap:wrap}' +
    '.st .ok{color:#0f9d58}.st .pend{color:#7B4DFF}.st .over{color:#f2994a}.st .bad{color:#eb5757}' +
    '.st .tg{margin-left:auto;color:#4e5969;text-decoration:underline;cursor:pointer;font-size:11.5px}' +
    '.p{background:#fff;border-radius:12px;box-shadow:0 10px 40px rgba(0,0,0,.22);display:flex;flex-direction:column;overflow:hidden;border:1px solid #e8e8e8}' +
    '.h{display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-bottom:1px solid #f0f0f0;background:#fafbff}' +
    '.h b{font-size:14px;color:#1f2329}.h span{font-size:12px;color:#8a919f;margin-left:8px}' +
    '.x{cursor:pointer;color:#8a919f;font-size:18px;line-height:1;padding:0 4px}.x:hover{color:#333}' +
    '.b{overflow:auto;padding:10px 12px;display:flex;flex-direction:column;gap:9px}' +
    '.card{display:flex;gap:10px;border:1px solid #eee;border-radius:10px;cursor:pointer;position:relative;background:#fff;padding:8px}' +
    '.card:hover{border-color:#d8e3ff;background:#fafbff}' +
    '.card input{position:absolute;left:6px;top:6px;z-index:3;width:16px;height:16px;cursor:pointer}' +
    '.cov{position:relative;width:76px;min-width:76px;aspect-ratio:9/16;background:#eef1f5;border-radius:7px;overflow:hidden;display:flex;align-items:center;justify-content:center;color:#b8c0cc;font-size:20px;cursor:pointer}' +
    '.cov img{width:100%;height:100%;object-fit:cover;display:block}' +
    '.cov .play{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:26px;height:26px;line-height:26px;text-align:center;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;font-style:normal;font-size:11px;padding-left:2px}' +
    '.cov .dur{position:absolute;right:4px;bottom:4px;background:rgba(0,0,0,.62);color:#fff;font-style:normal;font-size:10px;padding:0 4px;border-radius:6px}' +
    '.cov .dur.unk{background:rgba(123,77,255,.85)}' +
    '.info{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center;gap:5px}' +
    '.tags{display:flex;gap:4px;align-self:flex-start;margin-bottom:2px}' +
    '.hd{display:inline-block;font-size:10px;font-weight:700;color:#fff;background:linear-gradient(135deg,#ff8a3d,#ff4d4f);border-radius:4px;padding:0 5px;line-height:15px}' +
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
    '.end{padding:10px 0 4px;text-align:center;color:#b0b6bf;font-size:11px}' +
    '.pl{position:fixed;inset:0;background:rgba(0,0,0,.72);display:flex;align-items:center;justify-content:center;z-index:9}' +
    '.pl .box{width:min(460px,88vw);background:#000;border-radius:12px;overflow:hidden;position:relative;box-shadow:0 16px 50px rgba(0,0,0,.5)}' +
    '.pl video{width:100%;max-height:70vh;display:block;background:#000}' +
    '.pl .x{position:absolute;right:6px;top:6px;width:26px;height:26px;line-height:26px;text-align:center;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;cursor:pointer;font-style:normal;z-index:2}' +
    '.pl .tip{display:flex;align-items:center;gap:8px;padding:9px 11px;background:#111;color:#e6e6e6;font-size:12px}' +
    '.pl .tip span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '.pl .tip a{color:#ff7fa2;text-decoration:none;white-space:nowrap}' +
    '.pl .noplay{padding:18px 12px;color:#c9c9c9;font-size:12.5px;text-align:center;line-height:1.6}' +
    '.pl .tap{position:absolute;left:50%;top:45%;transform:translate(-50%,-50%);width:58px;height:58px;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;font-size:22px;display:flex;align-items:center;justify-content:center;cursor:pointer;z-index:3;padding-left:4px}';

  function open(opts) {
    state.pid = String(opts.pid || '');
    state.title = opts.title || '';
    state.items = opts.items || [];
    state.pageSize = opts.pageSize || 40;
    state.maxDurationMs = opts.maxDurationMs || 150000;
    state.onProbed = opts.onProbed || null;
    state.selected = {};
    state.shown = 0;

    if (host) host.remove();
    host = document.createElement('div');
    host.id = 'dbxh-video-panel';
    host.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483600;width:430px;max-height:72vh;display:flex;flex-direction:column;';
    sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = '<style>' + CSS + '</style>' +
      '<div class="p">' +
      '<div class="h"><div><b>带货视频</b><span>' + esc(state.title) + '</span></div><div class="x">✕</div></div>' +
      '<div class="st"></div>' +
      '<div class="b"></div>' +
      '<div class="f"><label><input type="checkbox" id="all">全选</label>' +
      '<button id="onlyhd" class="ghost">只选高清</button>' +
      '<button id="probe" class="ghost">解析本页时长</button>' +
      '<span class="sp"></span>' +
      '<button id="add">添加选中素材（0）</button></div>' +
      '</div>';
    document.documentElement.appendChild(host);

    sr.querySelector('.x').addEventListener('click', function () { host.remove(); host = null; sr = null; });

    bindScroll();
    appendBatch();
    renderStatus();

    sr.querySelector('#all').addEventListener('change', function (e) {
      var on = e.target.checked;
      filtered().forEach(function (v) { state.selected[v.vid] = on; });
      sr.querySelectorAll('input[data-i]').forEach(function (el) { el.checked = on; });
      updateCount();
    });
    sr.querySelector('#onlyhd').addEventListener('click', function () {
      state.selected = {};
      filtered().forEach(function (v, i) { state.selected[v.vid] = !!(v.hd_url || v.hd); });
      sr.querySelectorAll('input[data-i]').forEach(function (el) {
        var i = Number(el.getAttribute('data-i'));
        var v = filtered()[i];
        el.checked = !!(v && (v.hd_url || v.hd));
      });
      updateCount();
    });
    // 按需解析：只跑一轮（最多 60 条），不做全量自动解析
    sr.querySelector('#probe').addEventListener('click', function () {
      var btn = sr.querySelector('#probe');
      if (btn.disabled) return;
      btn.disabled = true;
      btn.textContent = '解析中…';
      bg('PROBE_HD', { productId: state.pid, limit: 60 }).then(function (d) {
        var rem = Number(d && d.remaining) || 0;
        btn.textContent = rem ? '已解析，剩 ' + rem : '全部已解析';
        if (typeof state.onProbed === 'function') state.onProbed();
        setTimeout(function () { btn.disabled = false; btn.textContent = '解析本页时长'; }, 2500);
      }).catch(function (e) {
        btn.textContent = '失败：' + e.message.slice(0, 10);
        setTimeout(function () { btn.disabled = false; btn.textContent = '解析本页时长'; }, 2500);
      });
    });

    sr.querySelector('#add').addEventListener('click', function () {
      var list = selectedList();
      var btn = sr.querySelector('#add');
      if (!list.length) { btn.textContent = '请先勾选'; setTimeout(updateCount, 900); return; }
      btn.disabled = true;
      btn.textContent = '检查尺寸…';
      window.__dbxhProbe.checkList(list, { concurrency: 4, deadlineMs: 9000 }).then(function (ck) {
        if (!ck.valid.length) {
          btn.textContent = '所选素材均不合规';
          setTimeout(function () { btn.disabled = false; updateCount(); }, 2500);
          return;
        }
        btn.textContent = '添加中…';
        bg('ADD_VIDEOS_MATERIAL', { productId: state.pid, videos: ck.valid }).then(function (d) {
          var n = (d && d.count != null) ? d.count : ck.valid.length;
          var skipped = ck.skipped.length + ((d && d.rejected) || 0);
          btn.textContent = '✓ 已添加 ' + n + ' 条' +
            (skipped ? '，跳过 ' + skipped + ' 条不合规' : '');
          setTimeout(function () { btn.disabled = false; updateCount(); }, 2500);
        }).catch(function (e) {
          var msg = (e && e.message) || '';
          btn.textContent = /不合规|已被千川拒收|作品不可用/.test(msg)
            ? '所选素材均不合规' : ('失败：' + msg.slice(0, 12));
          setTimeout(function () { btn.disabled = false; updateCount(); }, 2500);
        });
      });
    });
    return host;
  }

  window.__dbxhVideoPanel = {
    open: open,
    /* 原地刷新数据（保留滚动位置与已勾选） */
    update: function (items, title) {
      if (!host || !sr) return false;
      var body = sr.querySelector('.b');
      var top = body ? body.scrollTop : 0;
      var keep = state.shown;
      state.items = items || [];
      if (title) {
        state.title = title;
        var st = sr.querySelector('.h span');
        if (st) st.textContent = title;
      }
      if (body) body.innerHTML = '';
      state.shown = 0;
      var target = Math.max(keep, state.pageSize);
      while (state.shown < target && state.shown < filtered().length) {
        var before = state.shown;
        appendBatch();
        if (state.shown === before) break;
      }
      if (!filtered().length) {
        if (body) body.innerHTML = '<div class="end">暂无可展示的短视频</div>';
      }
      if (body) body.scrollTop = top;
      renderStatus();
      return true;
    },
    close: function () { if (host) host.remove(); host = null; sr = null; }
  };
})();
