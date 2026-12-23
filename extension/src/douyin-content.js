/* 抖包选品辅助 · 抖音视频页脚本（运行在隔离世界）
 * 职责：在抖音网页版视频播放页注入「添加素材」按钮，一键把当前视频链接
 * 存入抖包「我的素材库」（链接素材，不占磁盘、不关联商品）。
 */
(function () {
  'use strict';
  if (window.__DBXH_DOUYIN_LOADED__) return;
  window.__DBXH_DOUYIN_LOADED__ = true;

  var TAG = '[抖包选品·抖音]';
  var DEBUG = true; // 排查期打开；稳定后可改 false 关闭调试日志
  var lastVid = '';
  var lastInjectedVid = '';
  var lastDiagAt = 0;
  var _throttle = {};
  // 从商品推广页跳过来时 URL 带 product_id，记在标签页上：
  // 抖音 SPA 打开视频弹层会把参数改掉，只有进页面时能读到
  var tabPid = '';

  function readPid() {
    try {
      var sp = new URLSearchParams(location.search);
      var v = sp.get('product_id') || sp.get('productId') || '';
      return /^\d{10,20}$/.test(v) ? v : '';
    } catch (e) {
      return '';
    }
  }
  tabPid = readPid();

  function log() {
    if (!DEBUG) return;
    try {
      console.log.apply(console, [TAG].concat([].slice.call(arguments)));
    } catch (e) {}
  }

  function warn() {
    try {
      console.warn.apply(console, [TAG].concat([].slice.call(arguments)));
    } catch (e) {}
  }

  // 节流日志：同一 key 在 ms 内只打一次，避免 1.5s 定时器刷屏
  function logT(key, ms) {
    var now = Date.now();
    if (_throttle[key] && now - _throttle[key] < ms) return;
    _throttle[key] = now;
    log.apply(null, [].slice.call(arguments, 2));
  }

  function fmtRect(r) {
    return Math.round(r.width) + 'x' + Math.round(r.height) + '@' + Math.round(r.left) + ',' + Math.round(r.top);
  }

  function shortCls(el) {
    var c = (el && el.className ? String(el.className) : '').trim();
    return c ? c.split(/\s+/).slice(0, 2).join('.') : '(no-class)';
  }

  function getVid() {
    var m = location.pathname.match(/\/video\/(\d{10,25})/);
    if (m) return m[1];
    // 推荐流/精选页常见形式：?modal_id=xxx（弹层播放），同样视为视频页
    try {
      var sp = new URLSearchParams(location.search);
      var mid = sp.get('modal_id') || sp.get('vid') || '';
      if (/^\d{10,25}$/.test(mid)) return mid;
    } catch (e) {
      /* ignore */
    }
    return '';
  }

  // 视频封面：播放器 poster 优先，其次页面 og:image
  function getCover() {
    try {
      var v = document.querySelector('video[poster]');
      if (v && /^https?:\/\//.test(v.poster)) return v.poster;
      var og = document.querySelector('meta[property="og:image"]');
      if (og && og.content) return og.content;
    } catch (e) { /* ignore */ }
    return '';
  }

  function getTitle() {
    try {
      var h1 = document.querySelector('h1');
      if (h1 && h1.textContent.trim().length > 2) return h1.textContent.trim().slice(0, 120);
      var el = document.querySelector('[data-e2e="video-desc"]');
      if (el && el.textContent.trim()) return el.textContent.trim().slice(0, 120);
      var t = document.title || '';
      return t.replace(/\s*[-–]\s*抖音\s*$/, '').trim().slice(0, 120);
    } catch (e) {
      return '';
    }
  }

  // 找播放器底部控制栏（含「发送」按钮的那一行，评论区里的分享按钮不算）
  // verbose=true 时打印候选与祖先链，便于定位抖音改版后的 DOM 变化
  function findControlBar(verbose) {
    try {
      var all = document.querySelectorAll('div,span,button');
      var hit = 0;
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        if (el.children.length !== 0) continue;
        if ((el.textContent || '').trim() !== '发送') continue;
        hit++;
        var r = el.getBoundingClientRect();
        if (verbose) log('候选「发送」', '节点=' + el.tagName + '.' + shortCls(el), 'rect=' + fmtRect(r));
        if (r.width <= 0 || r.height <= 0) {
          if (verbose) log('  ↳ 跳过：不可见');
          continue;
        }
        // 取最内层的整行容器（弹幕输入 + 发送 + 图标那一行）
        var cur = el.parentElement;
        var best = null;
        var chain = [];
        for (var k = 0; k < 6 && cur; k++) {
          var cr = cur.getBoundingClientRect();
          var ok = cr.width > 500 && cr.height < 120;
          chain.push('↑' + (k + 1) + ':' + cur.tagName + '.' + shortCls(cur) + '(' + Math.round(cr.width) + 'x' + Math.round(cr.height) + (ok ? ' ✓' : '') + ')');
          if (ok) {
            best = cur;
            break; // 第一个满足的就是最内层
          }
          cur = cur.parentElement;
        }
        if (verbose) {
          log('  ↳ 祖先链', chain.join(' > '));
          log('  ↳ 结论', best ? '采用 ' + best.tagName + '.' + shortCls(best) : '无满足条件(width>500 且 height<120)的祖先');
        }
        if (best) return best;
      }
      if (verbose) log('findControlBar 未命中', '「发送」叶子候选数=' + hit);
    } catch (e) {
      warn('findControlBar 异常', e);
    }
    return null;
  }

  function countSendButtons() {
    try {
      var els = document.querySelectorAll('div,span,button,a');
      var n = 0;
      for (var i = 0; i < els.length; i++) {
        if (els[i].children.length === 0 && (els[i].textContent || '').trim() === '发送') n++;
      }
      return n;
    } catch (e) {
      return -1;
    }
  }

  // 找不到控制栏时兜底打印一次页面线索（最多 8 秒一次，避免刷屏）
  function dumpDiagnostics() {
    var now = Date.now();
    if (now - lastDiagAt < 8000) return;
    lastDiagAt = now;
    log('===== 诊断开始 =====');
    log('url=' + location.href);
    log('pathname=' + location.pathname, 'vid=' + (getVid() || '(空)'), 'title=' + (getTitle() || '(空)'));
    log('「发送」叶子节点数=' + countSendButtons(), '已有按钮=' + !!document.getElementById('dbxh-douyin-add'));
    var bar = findControlBar(true);
    log('findControlBar 结果=' + (bar ? bar.tagName + '.' + shortCls(bar) + ' ' + fmtRect(bar.getBoundingClientRect()) : 'null'));
    var hints = [];
    ['video', '[data-e2e="video-desc"]', '[data-e2e="comment-list"]', '[data-e2e="comment-input"]'].forEach(function (sel) {
      var el = document.querySelector(sel);
      if (el) hints.push(sel + ' → ' + el.tagName + '.' + shortCls(el) + ' ' + fmtRect(el.getBoundingClientRect()));
    });
    log('元素线索：' + (hints.length ? hints.join(' | ') : '(无)'));
    log('===== 诊断结束 =====');
  }

  function removeOld() {
    var old = document.getElementById('dbxh-douyin-add');
    if (old && old.parentElement) old.parentElement.removeChild(old);
  }

  function injectButton() {
    var pidNow = readPid();
    if (pidNow) tabPid = pidNow;
    var vid = getVid();
    if (!vid) {
      // SPA 切视频/开关弹层时 URL 会短暂没有 vid：不主动删按钮（按钮在播放器控制栏里，
      // 播放器销毁时会随之移除），否则会闪一下消失
      lastVid = '';
      lastInjectedVid = '';
      // 非视频详情页（如搜索结果页 /search/...?type=video）按设计不注入，只留一条节流提示
      logT('novid', 15000, '当前不是视频详情页，跳过注入', 'path=' + location.pathname + location.search);
      return;
    }
    logT('heartbeat:' + vid, 15000, '心跳', 'vid=' + vid, '按钮=' + (document.getElementById('dbxh-douyin-add') ? '存在' : '无'));
    var existing = document.getElementById('dbxh-douyin-add');
    if (existing) {
      // 同一视频且按钮还可见：保持不动（抖音重渲染时不要来回挪，避免闪烁）
      if (existing.getAttribute('data-vid') === vid && existing.isConnected) {
        var er = existing.getBoundingClientRect();
        if (er.width > 0 && er.height > 0) return;
      }
      // 控制栏正在重渲染、暂时找不到「发送」：保留旧按钮等下一轮，不能先删后建
      var barNow = findControlBar();
      if (!barNow) {
        logT('bar-missing:' + vid, 5000, '控制栏暂时找不到，保留旧按钮', 'vid=' + vid);
        return;
      }
      logT('rebuild:' + vid, 3000, '按钮位置失效，准备重建', 'vid=' + vid,
        '旧父节点=' + (existing.parentElement ? existing.parentElement.tagName + '.' + shortCls(existing.parentElement) : 'none'),
        '当前控制栏=' + (barNow.tagName + '.' + shortCls(barNow)));
      removeOld();
    }
    var bar = findControlBar();
    if (!bar) {
      logT('nobar', 5000, '未找到播放器控制栏，暂不注入', 'path=' + location.pathname, '「发送」叶子数=' + countSendButtons());
      dumpDiagnostics();
      return;
    }
    if (lastVid !== vid) log('进入视频页', 'vid=' + vid, 'title=' + getTitle());

    var host = document.createElement('div');
    host.id = 'dbxh-douyin-add';
    host.setAttribute('data-vid', vid);
    host.style.cssText =
      'display:inline-flex;align-items:center;margin-left:12px;vertical-align:middle;line-height:0;align-self:center;';
    var sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML =
      '<style>:host{all:initial}' +
      'button{font:600 12px/24px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#fff;' +
      'background:#FF3D6E;border:0;border-radius:6px;padding:0 10px;cursor:pointer;white-space:nowrap;' +
      'box-shadow:0 1px 4px rgba(0,0,0,.2);margin-right:6px}' +
      'button:hover{filter:brightness(1.08)}button:disabled{cursor:default;opacity:.75}' +
      'button.done{background:#00a870}button.fail{background:#f53f3f}' +
      'button.dl{background:#7a5af8}</style>' +
      '<button>＋ 添加素材</button><button class="dl">↓ 下载</button>';
    var btn = sr.querySelector('button');
    // 页面上就能拿到播放器真实宽高：不合规直接标红禁用，不让它进素材库
    function markByPlayer() {
      var pv = window.__dbxhProbe ? window.__dbxhProbe.pageVideo() : null;
      var d = pv ? window.__dbxhProbe.fromVideoElement(pv) : null;
      var r = d ? window.__dbxhProbe.classify(d.width, d.height) : null;
      if (!r || r.state !== 'bad') return false;
      btn.textContent = window.__dbxhProbe.label(r);
      btn.classList.add('fail');
      btn.disabled = true;
      btn.title = r.reason;
      log('尺寸不合规，已禁用添加', r.reason);
      return true;
    }
    if (!markByPlayer()) {
      var pv0 = window.__dbxhProbe ? window.__dbxhProbe.pageVideo() : null;
      if (!pv0) pv0 = document.querySelector('video');
      if (pv0 && pv0.readyState < 1) {
        pv0.addEventListener('loadedmetadata', markByPlayer, { once: true });
      }
    }
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (btn.classList.contains('done')) return;
      if (markByPlayer()) return;
      log('点击「添加素材」', 'vid=' + vid, 'title=' + getTitle());
      btn.textContent = '添加中…';
      btn.disabled = true;
      chrome.runtime.sendMessage(
        {
          type: 'ADD_VIDEO_LINK',
          payload: {
            url: 'https://www.douyin.com/video/' + vid,
            vid: vid,
            title: getTitle(),
            cover: getCover(),
            productId: tabPid
          }
        },
        function (res) {
          btn.disabled = false;
          if (chrome.runtime.lastError || !res) {
            btn.textContent = '失败，重试';
            btn.classList.add('fail');
            warn('「添加素材」消息失败', chrome.runtime.lastError && chrome.runtime.lastError.message);
            return;
          }
          log('「添加素材」返回', JSON.stringify(res));
          if (res.ok) {
            btn.textContent = res.data && res.data.dup ? '✓ 已在素材库' : '✓ 已添加';
            btn.classList.add('done');
            log('素材已保存', vid);
          } else if (/不合规|已被千川拒收|作品不可用/.test(String(res.error || ''))) {
            btn.textContent = '不合规';
            btn.title = String(res.error || '');
            btn.classList.add('fail');
            btn.disabled = true;
            warn('素材被合规拦截', res.error);
          } else {
            btn.textContent = '失败，重试';
            btn.classList.add('fail');
            warn('保存失败', res.error);
          }
        }
      );
    });
    try {
      bar.appendChild(host);
      if (lastInjectedVid !== vid) {
        log('✅ 已注入按钮', 'vid=' + vid, '控制栏=' + bar.tagName + '.' + shortCls(bar), '栏尺寸=' + fmtRect(bar.getBoundingClientRect()));
        lastInjectedVid = vid;
      } else {
        logT('reinject:' + vid, 5000, '按钮被页面重渲染移除，已重新注入', 'vid=' + vid);
      }
    } catch (e) {
      warn('注入按钮失败', e);
    }

    // ↓ 下载：服务端解析原画直链 → 浏览器下载
    var dlBtn = sr.querySelector('button.dl');
    if (dlBtn) {
      dlBtn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (dlBtn.classList.contains('done') || dlBtn.disabled) return;
        log('点击「下载」，开始解析', 'vid=' + vid);
        dlBtn.textContent = '解析中…';
        dlBtn.disabled = true;
        chrome.runtime.sendMessage(
          { type: 'PARSE_VIDEO', payload: { url: 'https://www.douyin.com/video/' + vid } },
          function (res) {
            if (chrome.runtime.lastError || !res || !res.ok) {
              dlBtn.textContent = '解析失败';
              dlBtn.title = String(chrome.runtime.lastError
                ? chrome.runtime.lastError.message
                : ((res && res.error) || '解析失败')).slice(0, 120);
              dlBtn.classList.add('fail');
              dlBtn.disabled = false;
              warn('解析失败',
                chrome.runtime.lastError ? chrome.runtime.lastError.message : (res && res.error));
              return;
            }
            var data = res.data || {};
            log('解析成功', 'url=' + (data.url ? String(data.url).slice(0, 80) + '…' : '(空)'), 'title=' + (data.title || '(空)'));
            chrome.runtime.sendMessage(
              {
                type: 'DOWNLOAD_URL',
                payload: {
                  url: data.url,
                  vid: vid,
                  productId: tabPid,
                  seq: 1,
                  filename: data.title || getTitle() || vid
                }
              },
              function (res2) {
                if (chrome.runtime.lastError || !res2 || !res2.ok) {
                  dlBtn.textContent = '下载失败';
                  dlBtn.title = String(chrome.runtime.lastError
                    ? chrome.runtime.lastError.message
                    : ((res2 && res2.error) || '下载失败')).slice(0, 120);
                  dlBtn.classList.add('fail');
                  dlBtn.disabled = false;
                  warn('下载失败',
                    chrome.runtime.lastError ? chrome.runtime.lastError.message : (res2 && res2.error));
                  return;
                }
                dlBtn.textContent = '✓ 已下载';
                dlBtn.classList.add('done');
                log('视频已下载', vid);
              }
            );
          }
        );
      });
    }
    lastVid = vid;
  }

  // 抖音是 SPA：路由变化 + 异步渲染，定时补装
  setInterval(injectButton, 1500);
  // 抖音 React 重渲染会把整个控制栏换掉，光靠 1.5s 轮询会有明显空窗；
  // 监听 DOM 变化，按钮被移除后尽快补装（节流）
  var _moAt = 0;
  try {
    new MutationObserver(function () {
      if (document.getElementById('dbxh-douyin-add')) return;
      var now = Date.now();
      if (now - _moAt < 600) return;
      _moAt = now;
      injectButton();
    }).observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) { /* ignore */ }
  window.addEventListener('popstate', injectButton);
  var _push = history.pushState;
  history.pushState = function () {
    var r = _push.apply(history, arguments);
    setTimeout(injectButton, 300);
    return r;
  };
  injectButton();
  log('抖音视频页脚本已就绪', 'url=' + location.href, 'vid=' + (getVid() || '(空)'), 'DEBUG=' + DEBUG);
})();
