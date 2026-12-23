/* 抖包选品辅助 · 弹窗 */

const $ = (id) => document.getElementById(id);

function bg(type, payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, payload }, (res) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!res) return reject(new Error('后台无响应'));
      if (!res.ok) return reject(new Error(res.error || '操作失败'));
      resolve(res.data);
    });
  });
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function isBuyin(url) {
  return !!url && /^https:\/\/buyin\.jinritemai\.com\//.test(url);
}

// 内容脚本是否已注入到该标签页（比读 tab.url 更可靠）
function canTalk(tabId) {
  return new Promise((resolve) => {
    if (!tabId) return resolve(false);
    chrome.tabs.sendMessage(tabId, { type: 'PING' }, () => {
      const err = chrome.runtime.lastError;
      resolve(!err);
    });
  });
}

async function renderUpdate() {
  const card = $('updateCard');
  if (!card) return;
  let st = null;
  try {
    st = await bg('UPDATE_STATE');
  } catch (e) {
    card.hidden = true;
    return;
  }
  if (!st || !st.version) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  $('updateText').textContent = 'v' + st.version + '（当前 v' + st.current + '）';
  $('updateText').className = 'v ok';
  const hint = $('updateHint');
  if (st.downloaded) {
    hint.textContent = '已下载到「下载」文件夹：解压覆盖插件目录，再到 chrome://extensions 点「重新加载」';
    hint.className = 'hint ok';
    $('btnUpdate').textContent = '重新下载';
  } else {
    hint.textContent = '点下面按钮下载，然后解压覆盖插件目录并重新加载';
    hint.className = 'hint';
    $('btnUpdate').textContent = '下载新版本';
  }
}

/* 罗盘详情页自动采集：开关 + 页数（默认关闭，10 页） */
function normCompassPages(v) {
  let n = Math.round(Number(v) || 0);
  if (!n) n = 10;
  if (n < 1) n = 1;
  if (n > 60) n = 60;
  return n;
}

function renderCompassSettings(settings) {
  const on = !!settings.compassAutoCollect;
  $('optCompassAuto').checked = on;
  $('optCompassAutoTxt').textContent = on ? '开启' : '关闭';
  $('optCompassPages').value = normCompassPages(settings.compassAutoPages);
  $('optCompassPages').disabled = !on;
}

async function saveCompassSettings() {
  const on = $('optCompassAuto').checked;
  const pages = normCompassPages($('optCompassPages').value);
  $('optCompassPages').value = pages;
  $('optCompassPages').disabled = !on;
  $('optCompassAutoTxt').textContent = on ? '开启' : '关闭';
  const hint = $('compassHint');
  try {
    await bg('SAVE_SETTINGS', { compassAutoCollect: on, compassAutoPages: pages });
    hint.className = 'hint ok';
    hint.textContent = on
      ? `已开启：每次最多采 ${pages} 页，刷新罗盘页面后生效`
      : '已关闭：手动点「视频分析」仍可采当前页';
  } catch (err) {
    hint.className = 'hint bad';
    hint.textContent = '保存失败：' + err.message;
  }
}

async function render() {
  $('version').textContent = 'v' + chrome.runtime.getManifest().version;
  renderUpdate();
  // 打开弹窗时顺手查一次（避免只靠定时器）
  bg('RUN_UPDATE_CHECK', { trigger: 'popup' }).then(renderUpdate).catch(() => {});

  let state = null;
  try {
    state = await bg('GET_STATE');
  } catch (err) {
    const sc = $('serverCard');
    if (sc) {
      sc.hidden = false;
      sc.innerHTML = `<div class="line"><span class="k">错误</span><span class="v bad">${err.message}</span></div>`;
    }
    return;
  }

  renderCompassSettings((state.settings) || {});

  const baseUrl = (state.settings && state.settings.baseUrl) || '-';
  if ($('baseUrlInput')) $('baseUrlInput').value = baseUrl; $('baseUrl').textContent = baseUrl;

  const auth = state.auth;
  const loggedIn = !!(auth && auth.loggedIn);
  const user = auth && auth.user;
  $('authState').textContent = loggedIn ? user.nickname || user.username : '未登录';
  $('authState').className = 'v ' + (loggedIn ? 'ok' : 'bad');

  $('loginCard').hidden = loggedIn;
  $('btnLogout').hidden = !loggedIn;

  const tab = await activeTab();
  const urlOk = isBuyin(tab && tab.url);
  const alive = await canTalk(tab && tab.id);
  if (alive && (urlOk || !tab.url)) {
    $('pageState').textContent = '巨量百应 · 已就绪';
    $('pageState').className = 'v ok';
  } else if (urlOk) {
    $('pageState').textContent = '请刷新页面后使用';
    $('pageState').className = 'v bad';
  } else {
    $('pageState').textContent = '非百应页面';
    $('pageState').className = 'v bad';
  }
  $('btnPanel').disabled = !alive;
  $('btnScan').disabled = !alive;
}

async function withTab(fn) {
  const tab = await activeTab();
  if (!tab || !tab.id) {
    alert('没有可操作的标签页');
    return;
  }
  try {
    await fn(tab);
  } catch (err) {
    console.warn(err);
    alert('操作失败：' + err.message + '\n如果页面刚刷新过或插件刚更新，请刷新百应页面后再试。');
  }
}

function sendTab(tab, type) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tab.id, { type }, (res) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(res);
    });
  });
}

$('btnPanel').addEventListener('click', () =>
  withTab(async (tab) => {
    await sendTab(tab, 'TOGGLE_PANEL');
    window.close();
  })
);

$('btnScan').addEventListener('click', () =>
  withTab(async (tab) => {
    await sendTab(tab, 'SCAN_DOM');
    window.close();
  })
);

$('btnExportCookie').addEventListener('click', async () => {
  const hint = $('cookieHint');
  hint.className = 'hint';
  hint.textContent = '导出中…';
  $('btnExportCookie').disabled = true;
  try {
    const data = await bg('EXPORT_COMPASS_COOKIES');
    hint.textContent = `已导出 ${data.count} 条 cookie → 下载/抖包备份/罗盘cookie-*.json`;
  } catch (err) {
    hint.textContent = '导出失败：' + err.message;
  } finally {
    $('btnExportCookie').disabled = false;
  }
});

$('btnLogin').addEventListener('click', async () => {
  const username = $('username').value.trim();
  const password = $('password').value;
  const hint = $('loginHint');
  hint.className = 'hint';
  hint.textContent = '登录中…';
  $('btnLogin').disabled = true;
  try {
    await bg('LOGIN', { username, password });
    hint.textContent = '登录成功';
    hint.className = 'hint ok';
    await render();
  } catch (err) {
    hint.textContent = err.message;
    hint.className = 'hint bad';
  } finally {
    $('btnLogin').disabled = false;
  }
});

$('btnLogout').addEventListener('click', async () => {
  try {
    await bg('LOGOUT');
    await render();
  } catch (err) {
    alert(err.message);
  }
});

$('btnUpdate').addEventListener('click', async () => {
  const hint = $('updateHint');
  if (hint) { hint.className = 'hint'; hint.textContent = '下载中…'; }
  try {
    const r = await bg('DOWNLOAD_UPDATE');
    await renderUpdate();
    if (hint && r && r.downloaded) {
      hint.className = 'hint ok';
      hint.textContent = '已下载 v' + r.version + '：解压覆盖插件目录后，到 chrome://extensions 点「重新加载」';
    }
  } catch (err) {
    if (hint) { hint.className = 'hint bad'; hint.textContent = '下载失败：' + err.message; }
  }
});

$('password').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('btnLogin').click();
});

$('optCompassAuto').addEventListener('change', saveCompassSettings);
$('optCompassPages').addEventListener('change', saveCompassSettings);

render();

if ($('btnSaveServer')) {
  $('btnSaveServer').addEventListener('click', async () => {
    const v = ($('baseUrlInput').value || '').trim();
    if (!v) return;
    await bg('SAVE_SETTINGS', { baseUrl: v });
    await render();
  });
}
if ($('btnOpenDash')) {
  $('btnOpenDash').addEventListener('click', async () => {
    const st = await bg('GET_STATE');
    const origin = ((st.settings && st.settings.baseUrl) || 'http://127.0.0.1:8765/api/v1').replace(/\/api(\/v\d+)?$/i, '');
    chrome.tabs.create({ url: origin + '/dashboard' });
  });
}
