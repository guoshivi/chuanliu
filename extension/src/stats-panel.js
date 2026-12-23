/* 抖包选品辅助 · 今日操作统计悬浮面板
 * 数据来自后台 chrome.storage.local['dbxh.stats']（全局 · 按天 · 同视频去重），
 * 在所有支持页面注入，任一页面操作后其他页面自动刷新。
 */
(function () {
  'use strict';
  if (window.top !== window) return;

  var STATS_KEY = 'dbxh.stats';
  var POS_KEY = 'dbxh.stats.pos';
  var HIDE_KEY = 'dbxh.stats.hidden';
  var REFRESH_MS = 5000;

  try {
    if (sessionStorage.getItem(HIDE_KEY) === '1') return;
  } catch (e) { /* ignore */ }

  var host = null;
  var root = null;
  var panel = null;
  var collapsed = false;
  var timer = null;
  var pos = { top: 24, left: 24 };

  function send(type, payload) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage({ type: type, payload: payload || {} }, function (res) {
          if (chrome.runtime.lastError) { resolve(null); return; }
          resolve(res && res.ok ? res.data : null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  var CSS = ''
    + ':host{all:initial}'
    + '.panel{width:264px;background:#fff;border:1px solid #e6eaf2;border-radius:10px;'
    + 'box-shadow:0 8px 28px rgba(17,24,39,.16);overflow:hidden;'
    + 'font:12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2329}'
    + '.hd{display:flex;align-items:center;gap:6px;padding:7px 10px;cursor:move;user-select:none;'
    + 'background:linear-gradient(135deg,#1966FF,#4d8cff);color:#fff}'
    + '.hd .t{font-weight:600;font-size:12px;flex:1;white-space:nowrap}'
    + '.hd .sub{font-size:10px;opacity:.85;margin-right:2px}'
    + '.hd button{all:unset;width:18px;height:18px;line-height:18px;text-align:center;border-radius:4px;'
    + 'cursor:pointer;font-size:13px;color:#fff;background:rgba(255,255,255,.18)}'
    + '.hd button:hover{background:rgba(255,255,255,.32)}'
    + '.bd{padding:8px 10px 10px}'
    + '.totals{display:flex;gap:6px;margin-bottom:8px}'
    + '.t-box{flex:1;background:#f5f8ff;border-radius:6px;padding:5px 6px;text-align:center}'
    + '.t-box .lab{font-size:10px;color:#6b7280}'
    + '.t-box .val{font-size:15px;font-weight:700;color:#1966FF;line-height:1.3}'
    + '.t-box.dl{background:#f5f3ff}.t-box.dl .val{color:#7a5af8}'
    + '.t-box.pr{background:#f3faf6}.t-box.pr .val{color:#00a870}'
    + '.list{max-height:216px;overflow-y:auto}'
    + '.list::-webkit-scrollbar{width:5px}'
    + '.list::-webkit-scrollbar-thumb{background:#d7dbe3;border-radius:3px}'
    + '.row{display:flex;align-items:center;gap:6px;padding:5px 2px;border-bottom:1px dashed #eef1f6}'
    + '.row:last-child{border-bottom:none}'
    + '.nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#374151;font-size:11px}'
    + '.bg{display:flex;gap:4px;flex-shrink:0}'
    + '.b{font-size:10px;padding:1px 5px;border-radius:9px;background:#eef4ff;color:#1966FF;font-weight:600}'
    + '.b.d{background:#f3efff;color:#7a5af8}'
    + '.b.z{background:#f2f4f7;color:#b3b9c4;font-weight:400}'
    + '.more{text-align:center;color:#9aa2af;font-size:10px;padding:4px 0 0}'
    + '.empty{text-align:center;color:#9aa2af;font-size:11px;padding:14px 0}'
    + '.ft{display:flex;justify-content:space-between;color:#b3b9c4;font-size:10px;padding-top:6px}'
    + '.panel.min .bd{display:none}';

  function esc(s) {
    return String(s || '').replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function applySheet(sr, css) {
    try {
      var sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      sr.adoptedStyleSheets = [sheet];
      return true;
    } catch (e) {
      return false;
    }
  }

  function build() {
    host = document.createElement('div');
    host.id = 'dbxh-stats-host';
    host.style.cssText = 'position:fixed;z-index:2147483000;top:' + pos.top + 'px;left:' + pos.left + 'px;';
    root = host.attachShadow({ mode: 'open' });
    var html = '<div class="panel">'
      + '  <div class="hd">'
      + '    <span class="t">抖包统计</span>'
      + '    <span class="sub">今日</span>'
      + '    <button class="min" title="折叠">—</button>'
      + '    <button class="close" title="关闭">×</button>'
      + '  </div>'
      + '  <div class="bd">'
      + '    <div class="totals">'
      + '      <div class="t-box"><div class="lab">添加素材</div><div class="val" data-m>0</div></div>'
      + '      <div class="t-box dl"><div class="lab">下载</div><div class="val" data-d>0</div></div>'
      + '      <div class="t-box pr"><div class="lab">商品</div><div class="val" data-p>0</div></div>'
      + '    </div>'
      + '    <div class="list" data-list><div class="empty">加载中…</div></div>'
      + '    <div class="ft"><span>全局 · 按天</span><span>自动刷新</span></div>'
      + '  </div>'
      + '</div>';
    // adoptedStyleSheets 不受页面 CSP 限制；失败再退回 <style>
    if (applySheet(root, CSS)) root.innerHTML = html;
    else root.innerHTML = '<style>' + CSS + '</style>' + html;
    document.documentElement.appendChild(host);
    panel = root.querySelector('.panel');
    console.log('[抖包] 统计面板已加载');

    root.querySelector('.close').addEventListener('click', function (e) {
      e.stopPropagation();
      hide();
    });
    root.querySelector('.min').addEventListener('click', function (e) {
      e.stopPropagation();
      collapsed = !collapsed;
      panel.classList.toggle('min', collapsed);
      root.querySelector('.min').textContent = collapsed ? '＋' : '—';
    });

    bindDrag();
    refresh();
    if (timer) clearInterval(timer);
    timer = setInterval(refresh, REFRESH_MS);
  }

  function bindDrag() {
    var hd = root.querySelector('.hd');
    var dragging = false;
    var sx = 0;
    var sy = 0;
    var sl = 0;
    var st = 0;

    hd.addEventListener('mousedown', function (e) {
      if (e.target && e.target.tagName === 'BUTTON') return;
      dragging = true;
      sx = e.clientX;
      sy = e.clientY;
      var r = host.getBoundingClientRect();
      sl = r.left;
      st = r.top;
      e.preventDefault();
    });

    document.addEventListener('mousemove', function (e) {
      if (!dragging) return;
      var left = Math.max(0, Math.min(window.innerWidth - 60, sl + e.clientX - sx));
      var top = Math.max(0, Math.min(window.innerHeight - 40, st + e.clientY - sy));
      host.style.left = left + 'px';
      host.style.top = top + 'px';
      pos = { left: left, top: top };
    });

    document.addEventListener('mouseup', function () {
      if (!dragging) return;
      dragging = false;
      try { chrome.storage.local.set({ [POS_KEY]: pos }); } catch (e) { /* ignore */ }
    });
  }

  function hide() {
    try { sessionStorage.setItem(HIDE_KEY, '1'); } catch (e) { /* ignore */ }
    if (timer) { clearInterval(timer); timer = null; }
    if (host && host.parentElement) host.remove();
    host = null;
    root = null;
  }

  function refresh() {
    if (!root) return;
    send('GET_STATS').then(function (data) {
      if (!root) return;
      if (!data) {
        var list = root.querySelector('[data-list]');
        if (list) list.innerHTML = '<div class="empty">后台未连接，稍后重试</div>';
        return;
      }
      render(data);
    });
  }

  function render(data) {
    var totals = data.totals || {};
    root.querySelector('[data-m]').textContent = Number(totals.materials) || 0;
    root.querySelector('[data-d]').textContent = Number(totals.downloads) || 0;
    root.querySelector('[data-p]').textContent = Number(totals.products) || 0;

    var list = root.querySelector('[data-list]');
    var items = Array.isArray(data.products) ? data.products : [];
    if (!items.length) {
      list.innerHTML = '<div class="empty">今日暂无操作记录</div>';
      return;
    }
    var LIMIT = 8;
    var html = '';
    items.slice(0, LIMIT).forEach(function (it) {
      var name = it.name || it.productId || '未知商品';
      var m = Number(it.materials) || 0;
      var d = Number(it.downloads) || 0;
      html += '<div class="row" title="' + esc(it.name || '') + (it.name ? ' · ' : '') + esc(it.productId) + '">'
        + '<div class="nm">' + esc(name) + '</div>'
        + '<div class="bg">'
        + '<span class="b' + (m ? '' : ' z') + '">素材 ' + m + '</span>'
        + '<span class="b d' + (d ? '' : ' z') + '">下载 ' + d + '</span>'
        + '</div></div>';
    });
    if (items.length > LIMIT) {
      html += '<div class="more">还有 ' + (items.length - LIMIT) + ' 个商品</div>';
    }
    list.innerHTML = html;
  }

  function init() {
    try {
      chrome.storage.local.get(POS_KEY, function (store) {
        var saved = store && store[POS_KEY];
        if (saved && typeof saved.left === 'number' && typeof saved.top === 'number') {
          pos = {
            left: Math.min(Math.max(0, saved.left), Math.max(0, window.innerWidth - 280)),
            top: Math.min(Math.max(0, saved.top), Math.max(0, window.innerHeight - 60))
          };
        }
        build();
      });
    } catch (e) {
      build();
    }

    try {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area === 'local' && changes[STATS_KEY]) refresh();
      });
    } catch (e) { /* ignore */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
