/* 抖包选品 · 考古加视频面板
 * 复用罗盘同款「带货视频」面板（window.__dbxhVideoPanel）：
 *   - 分页浏览：每次 40 条，滚动到底自动加载更多
 *   - 时长 > 2:30 与非视频（后端 -1）不展示
 *   - 时长未知的自动走高清解析补齐（顺带拿高清直链）
 *   - 点封面用高清直链播放
 */
(function () {
  'use strict';
  if (window.__dbxhKgjPanel) return;
  window.__dbxhKgjPanel = true;

  var TAG = '[抖包选品·考古加面板]';
  var PID_KEY = 'dbxh_kgj_pid';
  var MAX_MS = 150000;
  var state = { items: [], probing: false, openedFor: '', loading: false };

  function getPid() {
    try {
      var raw = localStorage.getItem(PID_KEY);
      if (!raw) return '';
      var o = JSON.parse(raw);
      if (!o || !o.pid) return '';
      if (Date.now() - Number(o.ts || 0) > 2 * 60 * 60 * 1000) return '';
      return String(o.pid);
    } catch (e) {
      return '';
    }
  }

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

  function panelReady() {
    return !!(window.__dbxhVideoPanel && window.__dbxhVideoPanel.open);
  }

  function load(openIfNeeded) {
    var pid = getPid();
    if (!pid) return Promise.resolve([]);
    if (state.loading) return Promise.resolve(state.items);
    state.loading = true;
    return bg('GET_PRODUCT_VIDEOS', { productId: pid, limit: 500 }).then(function (d) {
      state.items = (d && d.items) || [];
      state.loading = false;

      if (!panelReady()) return state.items;
      if (state.openedFor !== pid || openIfNeeded) {
        state.openedFor = pid;
        window.__dbxhVideoPanel.open({
          pid: pid,
          title: '考古加 · ' + state.items.length + ' 条',
          items: state.items,
          pageSize: 40,
          maxDurationMs: MAX_MS,
          onProbed: function () { load(false); }
        });
      } else {
        window.__dbxhVideoPanel.update(state.items, '考古加 · ' + state.items.length + ' 条');
      }
      return state.items;
    }).catch(function (e) {
      state.loading = false;
      console.warn(TAG, '拉取视频失败', e.message);
      return state.items;
    });
  }

  function tick() {
    if (location.pathname.indexOf('/productDetails/') === -1) return;
    var pid = getPid();
    if (!pid) return;
    load(true);
  }

  setInterval(tick, 8000);
  setTimeout(tick, 4000);
})();
