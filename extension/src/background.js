﻿/* 抖包选品辅助 · 后台 Service Worker
 * 职责：抖包账号登录态、Token 自动续期、调用抖包接口、消息路由。
 */

const DEFAULTS = {
  baseUrl: 'http://127.0.0.1:8765/api/v1',
  source: 'doubao-extension',
  accountName: '',
  ruleId: null,
  debug: false,
  autoUpdate: false,
  /* 罗盘商品详情页自动采集：默认关闭；开启后最多采多少页 */
  compassAutoCollect: false,
  compassAutoPages: 10
};

const K_SETTINGS = 'dbxh.settings';
const K_AUTH = 'dbxh.auth';
const K_UPDATE = 'dbxh.update';
const K_STATS = 'dbxh.stats';
const K_DL_SEQ = 'dbxh.dlseq'; // 视频下载序号：{ [productId]: 已下载条数 }
const ALARM_UPDATE = 'dbxh_update_check';

/* ---------------- 存储 ---------------- */

async function readSettings() {
  const store = await chrome.storage.local.get(K_SETTINGS);
  const saved = store[K_SETTINGS] || {};
  const merged = { ...DEFAULTS, ...saved };
  if (!merged.baseUrl) merged.baseUrl = DEFAULTS.baseUrl;
  return merged;
}

async function writeSettings(patch) {
  const next = { ...(await readSettings()), ...patch };
  if (!next.baseUrl) next.baseUrl = DEFAULTS.baseUrl;
  await chrome.storage.local.set({ [K_SETTINGS]: next });
  return next;
}

/* ---------------- 操作统计（全局 · 按天 · 同视频去重） ----------------
 * 结构：{ day: '2026-12-01', updatedAt, products: { [pid]: { name, materials, downloads, mSeen, dSeen } } }
 * 只有后台写；写操作串行排队，避免多标签页并发读改写丢计数。
 */
let statsChain = Promise.resolve();

function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

async function readStats() {
  const store = await chrome.storage.local.get(K_STATS);
  const saved = store[K_STATS];
  const today = todayStr();
  if (!saved || saved.day !== today) return { day: today, products: {} };
  if (!saved.products) saved.products = {};
  return saved;
}

/* kind: 'materials' | 'downloads'；vids 为空时按一次调用计 1 次 */
async function recordStats(kind, productId, vids, productName) {
  const pid = String(productId || '').trim();
  const list = (Array.isArray(vids) ? vids : [vids])
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  if (!pid && !list.length) return;
  const run = statsChain.then(async () => {
    const stats = await readStats();
    const key = pid || '_unknown';
    const row = stats.products[key] || (stats.products[key] = {
      name: '', materials: 0, downloads: 0, mSeen: {}, dSeen: {}, lastAt: Date.now()
    });
    if (productName && !row.name) row.name = String(productName).slice(0, 60);
    const seen = kind === 'materials' ? (row.mSeen || (row.mSeen = {})) : (row.dSeen || (row.dSeen = {}));
    let inc = 0;
    if (!list.length) {
      inc = 1;
    } else {
      list.forEach((vid) => {
        if (seen[vid]) return;
        seen[vid] = 1;
        inc++;
      });
    }
    if (!inc) return;
    if (kind === 'materials') row.materials = (row.materials || 0) + inc;
    else row.downloads = (row.downloads || 0) + inc;
    row.lastAt = Date.now();
    stats.updatedAt = Date.now();
    await chrome.storage.local.set({ [K_STATS]: stats });
  });
  statsChain = run.then(() => {}, () => {});
  return run;
}

async function getStatsSummary() {
  const stats = await readStats();
  let materials = 0;
  let downloads = 0;
  const products = [];
  Object.keys(stats.products).forEach((pid) => {
    const r = stats.products[pid] || {};
    const m = Number(r.materials) || 0;
    const d = Number(r.downloads) || 0;
    materials += m;
    downloads += d;
    products.push({ productId: pid, name: r.name || '', materials: m, downloads: d, lastAt: Number(r.lastAt) || 0 });
  });
  // 最近操作的排在最上面
  products.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  return { day: stats.day, products, totals: { materials, downloads, products: products.length } };
}


async function readAuth() {
  const store = await chrome.storage.local.get(K_AUTH);
  return store[K_AUTH] || null;
}

async function writeAuth(auth) {
  if (auth) await chrome.storage.local.set({ [K_AUTH]: auth });
  else await chrome.storage.local.remove(K_AUTH);
  return auth;
}

/* 下载序号：按商品累计递增，刷新页面/重复下载也不会重名 */
let dlSeqChain = Promise.resolve();

async function nextDownloadSeq(pid) {
  const key = String(pid || '').trim() || '__no_pid__';
  const run = async () => {
    const store = await chrome.storage.local.get(K_DL_SEQ);
    const map = store[K_DL_SEQ] && typeof store[K_DL_SEQ] === 'object' ? store[K_DL_SEQ] : {};
    const next = (Number(map[key]) || 0) + 1;
    map[key] = next;
    await chrome.storage.local.set({ [K_DL_SEQ]: map });
    return next;
  };
  const p = dlSeqChain.then(run, run);
  dlSeqChain = p.catch(() => {});
  return p;
}

/* 目录名/文件名安全化：去掉 Windows 不允许的字符 */
function sanitizePathSegment(value, fallback) {
  const v = String(value == null ? '' : value)
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .trim();
  return v && v !== '.' && v !== '..' ? v : fallback;
}

/* 账号名：优先设置里的 accountName，其次登录账号昵称 */
async function getDownloadAccountLabel() {
  const settings = await readSettings();
  const fromSettings = sanitizePathSegment(settings.accountName, '');
  if (fromSettings) return fromSettings;
  const auth = await readAuth();
  const user = auth && auth.user;
  return sanitizePathSegment(user && (user.nickname || user.username), 'default');
}

function normalizeBase(url) {
  return String(url || DEFAULTS.baseUrl).trim().replace(/\/+$/, '');
}

/* ---------------- HTTP ---------------- */

async function httpOnce(baseUrl, path, { method = 'GET', token, body, timeout = 20000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(normalizeBase(baseUrl) + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      credentials: 'omit',
      cache: 'no-store'
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const raw = json && (json.detail || json.msg);
      const message =
        typeof raw === 'string' ? raw : raw ? JSON.stringify(raw) : `HTTP ${res.status}`;
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function http(baseUrl, path, opts = {}) {
  const timeout = opts.timeout || 20000;
  try {
    return await httpOnce(baseUrl, path, opts);
  } catch (e) {
    const aborted = (e && (e.name === 'AbortError' || /aborted/i.test(e.message || '')));
    if (!aborted) throw e;
    // 网络抖动/后台刚唤醒时容易超时，放大超时重试一次
    try {
      return await httpOnce(baseUrl, path, { ...opts, timeout: Math.round(timeout * 1.5) });
    } catch (e2) {
      const aborted2 = (e2 && (e2.name === 'AbortError' || /aborted/i.test(e2.message || '')));
      if (aborted2) {
        const err = new Error(`请求超时：${Math.round(timeout / 1000)}s 内没连上 ${normalizeBase(baseUrl)}（检查网络/代理）`);
        err.status = 0;
        throw err;
      }
      throw e2;
    }
  }
}

/* ---------------- 登录态 ---------------- */

function sessionFromLogin(data) {
  const ttl = Number(data.expires_in || 7200);
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    user: data.user || null,
    expiresAt: Date.now() + ttl * 1000
  };
}

async function doLogin(username, password) {
  const settings = await readSettings();
  if (!username || !password) throw new Error('请输入抖包账号和密码');
  const json = await http(settings.baseUrl, '/auth/login', {
    method: 'POST',
    body: { username, password }
  });
  if (!json || json.code !== 0 || !json.data) {
    throw new Error((json && json.msg) || '登录失败');
  }
  const auth = sessionFromLogin(json.data);
  await writeAuth(auth);
  return publicAuth(auth);
}

function publicAuth(auth) {
  if (!auth) return null;
  return {
    user: auth.user,
    expiresAt: auth.expiresAt,
    loggedIn: !!auth.accessToken
  };
}

async function doLogout() {
  const auth = await readAuth();
  const settings = await readSettings();
  if (auth && auth.accessToken) {
    try {
      await http(settings.baseUrl, '/auth/logout', {
        method: 'POST',
        token: auth.accessToken,
        body: auth.refreshToken ? { refresh_token: auth.refreshToken } : {},
        timeout: 8000
      });
    } catch {
      /* 忽略登出接口异常 */
    }
  }
  await writeAuth(null);
  return null;
}

let refreshInFlight = null;

async function refreshSession() {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const auth = await readAuth();
    const settings = await readSettings();
    if (!auth || !auth.refreshToken) throw new Error('登录已失效，请重新登录');
    const json = await http(settings.baseUrl, '/auth/refresh', {
      method: 'POST',
      body: { refresh_token: auth.refreshToken }
    });
    if (!json || json.code !== 0 || !json.data) {
      await writeAuth(null);
      throw new Error((json && json.msg) || '登录已失效，请重新登录');
    }
    const next = sessionFromLogin(json.data);
    await writeAuth(next);
    return next;
  })();
  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}

async function apiCall(path, { method = 'GET', body, timeout } = {}) {
  const settings = await readSettings();
  let auth = await readAuth();
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(settings.baseUrl || '');
  if ((!auth || !auth.accessToken) && isLocal) {
    auth = {
      accessToken: 'local-rust-token',
      refreshToken: 'local-rust-refresh',
      user: { id: 1, username: 'local-rust', nickname: '本地 Rust 后端' },
      expiresAt: Date.now() + 86400 * 1000
    };
    await writeAuth(auth);
  }
  if (!auth || !auth.accessToken) throw new Error('未登录抖包，请先在插件里登录');

  // 临期主动续期
  if (auth.expiresAt && auth.expiresAt - Date.now() < 60 * 1000) {
    try {
      auth = await refreshSession();
    } catch {
      /* 续期失败则继续用旧 token 尝试 */
    }
  }

  try {
    return await http(settings.baseUrl, path, {
      method,
      token: auth.accessToken,
      body,
      timeout
    });
  } catch (err) {
    if (err.status !== 401) throw err;
    auth = await refreshSession();
    return http(settings.baseUrl, path, {
      method,
      token: auth.accessToken,
      body,
      timeout
    });
  }
}

/* ---------------- 业务 ---------------- */

/* 拉取「我的选品」和「黑名单」的商品 ID，用于页面卡片描边 */

async function fetchMarks() {
  const banned = new Set();

  // 已选品标记改成「按当前页商品ID回查」，这里只拉黑名单
  for (let p = 1; p <= 10; p++) {
    const json = await apiCall(`/blacklist/products?page=${p}&page_size=100&enabled=true`, { timeout: 20000 });
    const items = (json && json.data && json.data.items) || [];
    for (const it of items) {
      if (it.product_id) banned.add(String(it.product_id));
    }
    if (items.length < 100) break;
  }

  return { picked: [], banned: [...banned], at: Date.now() };
}

/* 按商品ID批量查是否已选（每次最多 200 个） */
async function checkPicked(productIds) {
  const ids = (Array.isArray(productIds) ? productIds : [])
    .map((x) => String(x || '').trim())
    .filter(Boolean)
    .slice(0, 200);
  if (!ids.length) return { picked: [] };
  const json = await apiCall('/products/mine/check?productIds=' + encodeURIComponent(ids.join(',')), {
    timeout: 15000
  });
  if (!json || json.code !== 0) throw new Error((json && json.msg) || '查询失败');
  const items = (json.data && json.data.items) || [];
  return { picked: items.map(String) };
}

/* 选品分组列表（插件内切换分组用） */
async function getGroups() {
  const json = await apiCall('/products/groups', { timeout: 15000 });
  if (!json || json.code !== 0) throw new Error((json && json.msg) || '读取选品分组失败');
  return json.data || { items: [] };
}

function buildPayload(items, settings, groupId) {
  const pickedAt = new Date().toISOString();
  return {
    source: settings.source || 'doubao-extension',
    account_name: settings.accountName || '',
    rule_id: settings.ruleId ?? null,
    group_id: groupId ? Number(groupId) : null,
    picked_at: pickedAt,
    items: items.map((it) => ({
      productId: String(it.productId || ''),
      promotionId: it.promotionId ? String(it.promotionId) : null,
      productName: it.productName || null,
      detailUrl: it.detailUrl || null,
      mainImageUrl: it.mainImageUrl || null,
      monthSale: it.monthSale != null ? String(it.monthSale) : null,
      goodRatio: it.goodRatio != null ? String(it.goodRatio) : null,
      cooperAuthorNum: it.cooperAuthorNum != null ? String(it.cooperAuthorNum) : null,
      price: it.price != null ? String(it.price) : null,
      cosFee: it.cosFee != null ? String(it.cosFee) : null,
      cosRatio: it.cosRatio != null ? String(it.cosRatio) : null,
      saleAxis: it.saleAxis != null ? String(it.saleAxis) : null,
      firstCategoryName: it.firstCategoryName || null
    }))
  };
}

/* 选品变化广播到其它已打开的百应页面：别的标签页不用刷新也能立刻显示「已选过」 */

function broadcastPickChange(productIds, removed) {
  const ids = (productIds || []).map((x) => String(x || '')).filter(Boolean);
  if (!ids.length) return;
  try {
    chrome.tabs.query({ url: 'https://buyin.jinritemai.com/*' }, (tabs) => {
      for (const t of tabs || []) {
        if (!t.id) continue;
        try {
          chrome.tabs.sendMessage(
            t.id,
            { type: removed ? 'PICK_REMOVED' : 'PICKED_CHANGED', productIds: ids },
            () => void chrome.runtime.lastError
          );
        } catch (e) {
          /* 该标签页没有内容脚本，忽略 */
        }
      }
    });
  } catch (e) {
    /* ignore */
  }
}

async function pushItems(items, groupId) {
  if (!Array.isArray(items) || !items.length) throw new Error('没有选中任何商品');
  const settings = await readSettings();
  const payload = buildPayload(items, settings, groupId);
  const json = await apiCall('/products/mine/batch', { method: 'POST', body: payload, timeout: 45000 });
  if (!json || json.code !== 0) throw new Error((json && json.msg) || '推送失败');
  broadcastPickChange(items.map((it) => it && it.productId), false);
  return { ...(json.data || {}), message: json.msg || 'ok' };
}

/* 采集数据 → 公共商品池（按 product_id upsert） */

function buildPoolPayload(items, settings) {
  return {
    source: settings.source || 'doubao-extension',
    account_name: settings.accountName || '',
    picked_at: new Date().toISOString(),
    items: items.map((it) => ({
      productId: String(it.productId || ''),
      promotionId: it.promotionId ? String(it.promotionId) : null,
      productName: it.productName || null,
      mainImageUrl: it.mainImageUrl || null,
      detailUrl: it.detailUrl || null,
      price: it.price != null ? String(it.price) : null,
      priceText: it.priceText || null,
      monthSale: it.monthSale != null ? String(it.monthSale) : null,
      cosRatio: it.cosRatio != null ? String(it.cosRatio) : null,
      cosRatioText: it.cosRatioText || null,
      cosType: typeof it.cosType === 'number' ? it.cosType : null,
      cosFee: it.cosFee != null ? String(it.cosFee) : null,
      adCosRatio: it.adCosRatio != null ? String(it.adCosRatio) : null,
      adCosFee: it.adCosFee != null ? String(it.adCosFee) : null,
      adCosEffectiveTime: typeof it.adCosEffectiveTime === 'number' ? it.adCosEffectiveTime : null,
      goodRatio: it.goodRatio != null ? String(it.goodRatio) : null,
      cooperAuthorNum: it.cooperAuthorNum != null ? String(it.cooperAuthorNum) : null,
      firstCategoryName: it.firstCategoryName || null,
      shop: it.shop || null,
      saleAxis: it.saleAxis != null ? String(it.saleAxis) : null,
      // 第二批字段
      regularPrice: it.regularPrice != null ? String(it.regularPrice) : null,
      category2: it.category2 || null,
      category3: it.category3 || null,
      shopId: it.shopId || null,
      shopScore: typeof it.shopScore === 'number' ? it.shopScore : null,
      whiteImage: it.whiteImage || null,
      tags: Array.isArray(it.tags) && it.tags.length ? it.tags : null,
      tagCodes: Array.isArray(it.tagCodes) && it.tagCodes.length ? it.tagCodes : null,
      rankName: it.rankName || null,
      rankType: it.rankType || null,
      rankNo: typeof it.rankNo === 'number' ? it.rankNo : null,
      inCart: !!it.inCart,
      productStatus: typeof it.productStatus === 'number' ? it.productStatus : null,
      checkStatus: typeof it.checkStatus === 'number' ? it.checkStatus : null
    }))
  };
}

async function pushPool(items) {
  if (!Array.isArray(items) || !items.length) throw new Error('没有可入池的商品');
  const settings = await readSettings();
  const payload = buildPoolPayload(items, settings);
  const json = await apiCall('/products/pool/batch', { method: 'POST', body: payload, timeout: 45000 });
  if (!json || json.code !== 0) throw new Error((json && json.msg) || '入池失败');
  return { ...(json.data || {}), message: json.msg || 'ok' };
}

async function pushPoolDetail(items) {
  if (!Array.isArray(items) || !items.length) throw new Error('没有可更新的详情');
  const settings = await readSettings();
  const json = await apiCall('/products/pool/detail/batch', {
    method: 'POST',
    // 百应详情采集属于自动采集：后端入库前按违规达人昵称过滤
    body: { source: settings.source || 'doubao-extension', autoCollected: true, items },
    timeout: 60000
  });
  if (!json || json.code !== 0) throw new Error((json && json.msg) || '详情入池失败');
  return { ...(json.data || {}), message: json.msg || 'ok' };
}

/* 罗盘短视频入库：复用详情批量接口——后端只更新非空字段，
 * 只发 {productId, videos} 不会冲掉商品已有数据；videos 按 (product_id, vid) upsert。 */
async function pushCompassVideos(p) {
  const pid = String((p && p.productId) || '').trim();
  const videos = Array.isArray(p && p.videos) ? p.videos : [];
  if (!/^\d{10,20}$/.test(pid)) throw new Error('罗盘页面缺少有效商品ID');
  if (!videos.length) throw new Error('没有可入库的视频');
  const settings = await readSettings();

  // 详情页抓到的商品基础信息（名称/主图），一并入库，避免商品池只有占位名
  const prod = (p && p.product) || null;
  const item = { productId: pid, videos };
  if (prod && prod.name) item.productName = String(prod.name).slice(0, 255);
  if (prod && prod.image) {
    item.images = [prod.image];
    item.bigImages = [prod.image];
    item.whiteImage = prod.image;
  }

  const json = await apiCall('/products/pool/detail/batch', {
    method: 'POST',
    // 罗盘短视频入库属于自动采集：后端入库前按违规达人昵称过滤
    body: { source: settings.source || 'doubao-extension', autoCollected: true, items: [item] },
    timeout: 30000
  });

  // 采集完成 → 关掉本插件自己开的采集标签（只认 dbxh_auto=1，用户手动打开的详情页不关）
  try {
    chrome.tabs.query({ url: '*://compass.jinritemai.com/shop/chance/rank-product/detail*' }, (tabs) => {
      (tabs || []).forEach((t) => {
        if (!t || !t.id || !t.url) return;
        if (t.url.indexOf('product_id=' + pid) === -1) return;
        if (t.url.indexOf('dbxh_auto=1') === -1) return; // 手动打开的页面保留
        try { chrome.tabs.remove(t.id); } catch (e) { /* ignore */ }
      });
    });
  } catch (e) { /* ignore */ }
  if (!json || json.code !== 0) throw new Error((json && json.msg) || '罗盘视频入库失败');
  return { productId: pid, videos: videos.length };
}

function isComplianceError(msg) {
  return /不合规|已被千川拒收|作品不可用/.test(String(msg || ''));
}

/* 添加素材前合规预检（与后端补素材过滤同一口径）：返回 [{vid, ok, reason}] */
async function checkMaterialsCompliance(pid, videos) {
  const items = (videos || []).map((v) => ({
    productId: String(pid || ''),
    vid: String((v && v.vid) || '').trim(),
    duration: Number((v && v.duration) || 0) || 0,
    sizeBytes: Number((v && (v.sizeBytes || v.size_bytes || v.size)) || 0) || 0
  })).filter((x) => x.vid);
  if (!items.length) return [];
  try {
    const json = await apiCall('/editor/materials/check', {
      method: 'POST',
      body: { items },
      timeout: 20000
    });
    return (json && json.data && json.data.items) || [];
  } catch (err) {
    console.warn('[抖包选品] 素材合规预检接口异常，跳过预检', (err && err.message) || err);
    return [];
  }
}

/* 「添加素材」：①视频分享链接写入 product_videos.share_url（按 product_id+vid upsert）
 * ②默认把商品加入「我的选品」（后端按 user+商品去重，重复返回 skipped） */
async function addVideoMaterial(p) {
  const pid = String((p && p.productId) || '').trim();
  const v = (p && p.video) || {};
  const vid = String(v.vid || '').trim();
  if (!/^\d{10,20}$/.test(pid)) throw new Error('缺少有效商品ID');
  // 只接受 15~25 位抖音作品ID；罗盘 11 位商品视频ID 拼出的链接不可播放
  if (!/^\d{15,25}$/.test(vid)) throw new Error('视频ID无效（需 15~25 位抖音作品ID）');
  const shareUrl = 'https://www.douyin.com/video/' + vid;
  const duration = Number(v.duration || 0) || 0;
  const sizeBytes = Number(v.sizeBytes || v.size_bytes || v.size || 0) || 0;
  const hdUrl = String(v.hdUrl || v.hd_url || '');
  const settings = await readSettings();

  // 0) 合规预检：与补素材过滤同口径，不合规直接拦截，不再入库
  const checks = await checkMaterialsCompliance(pid, [{ vid, duration, sizeBytes }]);
  const bad = checks.find((x) => x && x.vid === vid && x.ok === false);
  if (bad) throw new Error('素材不合规：' + (bad.reason || '不满足千川要求'));

  // 1) 分享链接入库
  const j1 = await apiCall('/products/pool/detail/batch', {
    method: 'POST',
    body: {
      source: settings.source || 'doubao-extension',
      items: [
        {
          productId: pid,
          videos: [
            {
              vid,
              title: v.title || '',
              cover: v.cover || '',
              author: v.author || '',
              publishTime: v.publishTime || 0,
              videoUrl: v.videoUrl || '',
              hdUrl,
              duration,
              sizeBytes,
              shareUrl
            }
          ]
        }
      ]
    },
    timeout: 30000
  });
  if (!j1 || j1.code !== 0) throw new Error((j1 && j1.msg) || '视频分享链接入库失败');

  // 2) 商品加入我的选品
  const j2 = await apiCall('/products/mine/batch', {
    method: 'POST',
    body: {
      source: settings.source || 'doubao-extension',
      items: [
        {
          productId: pid,
          productName: (p && p.productName) || '',
          mainImageUrl: (p && p.cover) || '',
          detailUrl: ''
        }
      ]
    },
    timeout: 30000
  });
  if (!j2 || j2.code !== 0) throw new Error((j2 && j2.msg) || '加入我的选品失败');

  // 3) 写入「我的素材库」（必须在加入选品之后，后端才能建立「商品↔素材」关联）
  try {
    await apiCall('/editor/materials/link', {
      method: 'POST',
      body: { url: shareUrl, vid, title: v.title || '', cover: v.cover || '', productId: pid },
      timeout: 20000
    });
  } catch (err) {
    // 合规拦截必须回传给页面按钮，不能吞掉后仍显示「已添加」
    if (isComplianceError(err && err.message)) throw err;
    console.warn('[抖包选品] 素材库写入失败（不影响视频入库）', err.message);
  }

  try {
    await recordStats('materials', pid, [vid], (p && p.productName) || '');
  } catch (err) {
    console.warn('[抖包选品] 统计写入失败', err.message);
  }

  return {
    shareUrl,
    inserted: (j2.data && j2.data.inserted) || 0,
    skipped: (j2.data && j2.data.skipped) || 0
  };
}

/* 「一键添加素材」（批量）：多条视频分享链接一次 upsert + 商品加入我的选品 */
async function addVideosMaterialBatch(p) {
  const pid = String((p && p.productId) || '').trim();
  const list = Array.isArray(p && p.videos) ? p.videos : [];
  if (!/^\d{10,20}$/.test(pid)) throw new Error('缺少有效商品ID');
  const allVideos = [];
  for (const v of list) {
    const vid = String((v && v.vid) || '').trim();
    // 只接受 15~25 位抖音作品ID；罗盘短ID 直接跳过
    if (!/^\d{15,25}$/.test(vid)) continue;
    allVideos.push({
      vid,
      title: v.title || '',
      cover: v.cover || '',
      author: v.author || '',
      publishTime: v.publishTime || 0,
      videoUrl: v.videoUrl || '',
      hdUrl: String(v.hdUrl || v.hd_url || ''),
      duration: Number(v.duration || 0) || 0,
      sizeBytes: Number(v.sizeBytes || v.size_bytes || v.size || 0) || 0,
      shareUrl: 'https://www.douyin.com/video/' + vid
    });
    if (allVideos.length >= 60) break; // 后端单商品上限 60 条
  }
  if (!allVideos.length) throw new Error('没有可添加的视频');

  // 0) 合规预检：不合规的直接跳过，不写入素材库
  const checks = await checkMaterialsCompliance(pid, allVideos);
  const badMap = {};
  for (const c of checks) {
    if (c && c.ok === false) badMap[String(c.vid || '')] = c.reason || '不满足千川要求';
  }
  const rejected = [];
  const videos = allVideos.filter((v) => {
    if (badMap[v.vid]) {
      rejected.push({ vid: v.vid, reason: badMap[v.vid] });
      return false;
    }
    return true;
  });
  if (!videos.length) {
    throw new Error('所选素材均不合规：' + (rejected[0] ? rejected[0].reason : '不满足千川要求'));
  }
  const settings = await readSettings();
  console.log('[抖包选品] 批量补素材 后台开始', pid, videos.length, '条',
    rejected.length ? '（预检跳过 ' + rejected.length + ' 条不合规）' : '');

  // 1) 分享链接批量入库（按 product_id+vid upsert）
  const j1 = await apiCall('/products/pool/detail/batch', {
    method: 'POST',
    body: { source: settings.source || 'doubao-extension', items: [{ productId: pid, videos }] },
    timeout: 45000
  });
  if (!j1 || j1.code !== 0) throw new Error((j1 && j1.msg) || '视频分享链接入库失败');

  // 2) 商品加入我的选品
  const j2 = await apiCall('/products/mine/batch', {
    method: 'POST',
    body: {
      source: settings.source || 'doubao-extension',
      items: [{ productId: pid, productName: (p && p.productName) || '', mainImageUrl: (p && p.cover) || '', detailUrl: '' }]
    },
    timeout: 30000
  });
  if (!j2 || j2.code !== 0) throw new Error((j2 && j2.msg) || '加入我的选品失败');

  // 3) 逐条写入「我的素材库」（在加入选品之后，后端才能建立「商品↔素材」关联）
  const accepted = [];
  await Promise.all(
    videos.map((v) =>
      apiCall('/editor/materials/link', {
        method: 'POST',
        body: { url: v.shareUrl, vid: v.vid, title: v.title, cover: v.cover, productId: pid },
        timeout: 20000
      }).then(() => {
        accepted.push(v);
      }).catch((err) => {
        const msg = (err && err.message) || '';
        if (isComplianceError(msg)) {
          rejected.push({ vid: v.vid, reason: msg });
          return;
        }
        console.warn('[抖包选品] 素材入库失败', v.vid, msg || err);
        accepted.push(v);
      })
    )
  );
  console.log('[抖包选品] 批量补素材 后台完成', pid, accepted.length, '条',
    rejected.length ? '（拦截 ' + rejected.length + ' 条不合规）' : '');

  try {
    await recordStats('materials', pid, accepted.map((v) => v.vid), (p && p.productName) || '');
  } catch (err) {
    console.warn('[抖包选品] 统计写入失败', err.message);
  }

  return {
    count: accepted.length,
    rejected: rejected.length,
    rejectedItems: rejected,
    inserted: (j2.data && j2.data.inserted) || 0,
    skipped: (j2.data && j2.data.skipped) || 0
  };
}

/* 违规达人名单查询：拉全量启用昵称后做「包含」匹配（作者名里出现名单昵称即命中），1 分钟缓存 */
let bannedNamesCache = { exact: new Set(), contains: [], at: 0 };
const BANNED_TTL = 60 * 1000; // 名单缓存 1 分钟（后台改名单后最多 1 分钟生效）

async function getBannedInfluencerNames(force) {
  if (!force && bannedNamesCache.at && Date.now() - bannedNamesCache.at < BANNED_TTL) {
    return bannedNamesCache;
  }
  const json = await apiCall('/blacklist/influencers/names?split=1', { timeout: 20000 });
  const data = (json && json.data) || {};
  let contains = [];
  if (Array.isArray(data.exact) || Array.isArray(data.contains)) {
    // 基础库是「违规词快照」（含「直播/0元购」这类通用片段），只能按包含匹配，
    // 精确匹配几乎永远标不出人；用户私有真实达人也按包含匹配，覆盖「xx（小号）」变体
    contains = (data.exact || []).concat(data.contains || [])
      .map((n) => String(n || '').trim()).filter((n) => n.length >= 2);
  } else {
    // 兼容旧后端：拿不到分组时全部按包含匹配
    contains = (data.names || []).map((n) => String(n || '').trim()).filter((n) => n.length >= 2);
  }
  bannedNamesCache = { exact: new Set(), contains, at: Date.now() };
  return bannedNamesCache;
}

async function checkInfluencerBanned(names) {
  const list = (Array.isArray(names) ? names : [])
    .map((n) => String(n || '').trim())
    .filter((n) => n && n.length <= 64)
    .slice(0, 50);
  if (!list.length) return { banned: [] };
  const black = await getBannedInfluencerNames(false);
  if (!black.exact.size && !black.contains.length) return { banned: [] };
  const banned = list.filter((n) => black.exact.has(n) || black.contains.some((b) => n.indexOf(b) !== -1));
  return { banned };
}

/* 违规词库：拉启用中的词（基础库 + 用户私有），5 分钟缓存 */
const bannedWordsCache = { words: [], at: 0 };
async function getBannedWords(force) {
  if (!force && bannedWordsCache.words.length && Date.now() - bannedWordsCache.at < 5 * 60 * 1000) {
    return { words: bannedWordsCache.words };
  }
  const words = [];
  for (let page = 1; page <= 10; page++) {
    const json = await apiCall(`/blacklist/words?enabled=true&page=${page}&page_size=100`, { timeout: 20000 });
    const data = (json && json.data) || {};
    const items = data.items || [];
    for (const it of items) {
      const w = String((it && it.word) || '').trim();
      if (w && words.indexOf(w) === -1) words.push(w);
    }
    if (!items.length || words.length >= Number(data.total || 0)) break;
  }
  bannedWordsCache.words = words;
  bannedWordsCache.at = Date.now();
  return { words };
}

/* 从「我的选品」移除：先按抖音商品ID找到记录，再删除 */

async function findPickId(productId) {
  const pid = String(productId);
  for (let p = 1; p <= 10; p++) {
    const json = await apiCall(`/products/mine?page=${p}&page_size=100`, { timeout: 20000 });
    const items = (json && json.data && json.data.items) || [];
    // 兼容两种来源：插件直推（ext_product_id） / 从商品池添加（product.product_id）
    const hit = items.find(
      (it) =>
        String(it.ext_product_id || '') === pid ||
        (it.product && String(it.product.product_id || '') === pid)
    );
    if (hit) return hit.id;
    if (items.length < 100) break;
  }
  return null;
}

async function removePick(productId) {
  const pid = String(productId || '');
  if (!pid) throw new Error('缺少商品ID');
  const mid = await findPickId(pid);
  if (!mid) throw new Error('该商品不在「我的选品」中');
  const json = await apiCall(`/products/mine/${mid}`, { method: 'DELETE' });
  if (!json || json.code !== 0) throw new Error((json && json.msg) || '移除失败');
  broadcastPickChange([pid], true);
  return { removed: 1, id: mid };
}

async function checkHealth() {
  const settings = await readSettings();
  let base = normalizeBase(settings.baseUrl);
  const origin = base.replace(/\/api(\/v\d+)?$/i, '');
  const json = await http(origin, '/health', { timeout: 10000 });
  return {
    ok: !!(json && json.code === 0),
    app: json && json.app,
    time: json && json.time,
    origin
  };
}

async function getState() {
  const [settings, auth] = await Promise.all([readSettings(), readAuth()]);
  return { settings, auth: publicAuth(auth) };
}

/* ---------------- 消息路由 ---------------- */

/* ---------------- 自动更新 ---------------- */

function cmpVer(a, b) {
  const pa = String(a || '0').split('.').map((x) => Number(x) || 0);
  const pb = String(b || '0').split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

async function fetchLatestRelease() {
  const settings = await readSettings();
  const base = settings.baseUrl || 'http://127.0.0.1:8765/api/v1';
  const res = await fetch(base + '/products/extension/latest', { cache: 'no-store' });
  const json = await res.json();
  return (json && json.data) || null;
}

async function readUpdateState() {
  const s = await chrome.storage.local.get(K_UPDATE);
  return s[K_UPDATE] || null;
}

/* 检查更新：只记录新版本状态，不自动下载（避免反复弹保存框）；下载由用户手动触发 */
async function autoUpdateCheck(trigger) {
  const cur = chrome.runtime.getManifest().version;
  let data = null;
  try {
    data = await fetchLatestRelease();
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), trigger };
  }
  if (!data || !data.version) return { ok: true, upToDate: true, current: cur, trigger };

  if (cmpVer(data.version, cur) <= 0) {
    await chrome.storage.local.remove(K_UPDATE);
    return { ok: true, upToDate: true, current: cur, latest: data.version, trigger };
  }

  const prev = await readUpdateState();
  const same = !!(prev && prev.version === data.version);
  const state = {
    version: data.version,
    url: data.url || '',
    notes: data.notes || '',
    minVersion: data.minVersion || '',
    force: !!(data.force || (data.minVersion && cmpVer(cur, data.minVersion) < 0)),
    current: cur,
    trigger,
    at: Date.now(),
    downloadId: same ? (prev.downloadId || 0) : 0,
    downloaded: same ? !!prev.downloaded : false
  };
  if (same && prev.downloadError) state.downloadError = prev.downloadError;
  await chrome.storage.local.set({ [K_UPDATE]: state });
  console.log('[更新检查] 发现新版本', state.version,
    state.downloaded ? '（已下载）' : '（等待用户手动下载）');
  return Object.assign({ ok: true, hasUpdate: true }, state);
}

/* 手动下载：只有用户点按钮才触发，避免后台定时器反复唤起保存框 */
async function downloadUpdate() {
  let state = await readUpdateState();
  if (!state || !state.url || !state.version) {
    const chk = await autoUpdateCheck('manual-download');
    if (!chk || !chk.hasUpdate) return chk;
    state = await readUpdateState();
  }
  if (!state || !state.url) throw new Error('没有可用的下载地址');
  const id = await chrome.downloads.download({
    url: state.url,
    filename: 'doubao-extension-' + state.version + '.zip',
    conflictAction: 'overwrite',
    saveAs: false
  });
  state.downloadId = id || 0;
  state.downloaded = false;
  state.downloadError = '';
  state.at = Date.now();
  await chrome.storage.local.set({ [K_UPDATE]: state });
  return state;
}

function ensureUpdateAlarm() {
  try {
    chrome.alarms.create(ALARM_UPDATE, { delayInMinutes: 1, periodInMinutes: 360 });
  } catch (e) { /* ignore */ }
}

const handlers = {
  'CDP_HOVER_VIDEOS': async (payload, sender) => {
    let tabId = (sender && sender.tab && sender.tab.id) || null;
    if (!tabId) {
      try { const tabs = await chrome.tabs.query({ active: true, currentWindow: true }); tabId = tabs && tabs[0] && tabs[0].id; } catch (e) {}
    }
    if (!tabId) throw new Error('no tab');
    return await cdpHoverVideoColumn(tabId);
  },
  'qc_compass_search': async (payload, sender) => {
    let tabId = (sender && sender.tab && sender.tab.id) || null;
    if (!tabId) {
      try { const tabs = await chrome.tabs.query({ active: true, currentWindow: true }); tabId = tabs && tabs[0] && tabs[0].id; } catch (e) {}
    }
    if (!tabId) throw new Error('no tab');
    console.log('[qc_compass_search] tabId=' + tabId + ' text=' + String((payload && payload.text) || '').slice(0, 18));
    return await cdpCompassSearch(tabId, (payload && payload.text) || '');
  },
  'CDP_SEARCH': async (payload, sender) => {
    let tabId = (sender && sender.tab && sender.tab.id) || (payload && payload.tabId) || null;
    if (!tabId) {
      // 兜底：取当前窗口的活跃标签
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        tabId = tabs && tabs[0] && tabs[0].id;
      } catch (e) { /* ignore */ }
    }
    if (!tabId) throw new Error('无 tabId (sender=' + JSON.stringify(sender && sender.tab) + ')');
    console.log('[CDP_SEARCH] tabId=' + tabId + ' text=' + String((payload && payload.text) || '').slice(0, 20));
    return await cdpCompassSearch(tabId, (payload && payload.text) || '');
  },
  GET_STATE: () => getState(),
  GET_EXT_CATEGORY: async (p) => {
    const s = await readSettings();
    const r = await fetch(normalizeBase(s.baseUrl) + '/products/ext-category/' + encodeURIComponent(String((p && p.pid) || '')), { cache: 'no-store' });
    const j = await r.json();
    return (j && j.data) || null;
  },
  LOGIN: (p) => doLogin(p && p.username, p && p.password),
  LOGOUT: () => doLogout(),
  SAVE_SETTINGS: (p) => writeSettings(p || {}),
  PUSH: (p) => pushItems(p && p.items, p && p.groupId),
  GET_GROUPS: () => getGroups(),
  /* 千川创建页：按抖音商品ID取商品池佣金率（0-1），供 ROI 工具条与计划名生成使用 */
  GET_PRODUCT_COMMISSION: async (p) => {
    const pid = String((p && p.productId) || '').trim();
    if (!pid) throw new Error('缺少商品ID');
    const json = await apiCall(
      '/products?keyword=' + encodeURIComponent(pid) + '&page=1&page_size=1',
      { timeout: 15000 }
    );
    if (!json || json.code !== 0) throw new Error((json && json.msg) || '查询商品佣金率失败');
    const items = (json.data && json.data.items) || [];
    const hit = items.find((it) => String(it.product_id || '') === pid) || items[0] || null;
    const rate = hit ? Number(hit.commission_rate) : NaN;
    const valid = Number.isFinite(rate) && rate > 0 && rate <= 1;
    return {
      found: !!valid,
      commissionRate: valid ? rate : 0,
      productName: (hit && hit.name) || ''
    };
  },
  /* 千川创建页：按抖音商品ID取标题话题（商品池已有直接用，缺失则后端 AI 生成并回写） */
  GET_PRODUCT_TOPICS: async (p) => {
    const pid = String((p && p.productId) || '').trim();
    if (!pid) throw new Error('缺少商品ID');
    const qs = new URLSearchParams({ productId: pid });
    if (p.productName) qs.set('productName', String(p.productName));
    if (p.category) qs.set('category', String(p.category));
    // AI 生成话题可能较慢，给足超时，页面侧有 loading
    const json = await apiCall('/products/topics?' + qs.toString(), { timeout: 120000 });
    if (!json || json.code !== 0) throw new Error((json && json.msg) || '获取商品话题失败');
    return { topics: (json.data && json.data.topics) || [] };
  },
  PUSH_POOL: (p) => pushPool(p && p.items),
  PUSH_POOL_DETAIL: (p) => pushPoolDetail(p && p.items),
  PUSH_COMPASS_VIDEOS: (p) => pushCompassVideos(p),
  /* 探测视频直链文件大小（扩展上下文发 HEAD，不受页面 CORS 限制） */
  HEAD_SIZE: async (p) => {
    const url = String((p && p.url) || '').trim();
    if (!url) throw new Error('缺少地址');
    const res = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    const len = Number(res.headers.get('content-length') || 0);
    return { status: res.status, sizeBytes: len };
  },
  /* 检查插件更新（后端公开接口，无需登录） */
  CHECK_UPDATE: async () => {
    const cur = chrome.runtime.getManifest().version;
    const cmpVer = (a, b) => {
      const pa = String(a || '0').split('.').map(Number);
      const pb = String(b || '0').split('.').map(Number);
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i] || 0;
        const y = pb[i] || 0;
        if (x > y) return 1;
        if (x < y) return -1;
      }
      return 0;
    };
    try {
      const settings = await readSettings();
      const res = await fetch((settings.baseUrl || 'http://127.0.0.1:8765/api/v1') +
        '/products/extension/latest', { cache: 'no-store' });
      const json = await res.json();
      const data = (json && json.data) || null;
      if (!data || !data.version) return { hasUpdate: false, current: cur };
      const hasUpdate = cmpVer(data.version, cur) > 0;
      const force = !!(data.minVersion && cmpVer(cur, data.minVersion) < 0);
      return {
        hasUpdate: hasUpdate,
        force: force,
        current: cur,
        latest: data.version,
        url: data.url || '',
        notes: data.notes || ''
      };
    } catch (e) {
      return { hasUpdate: false, current: cur, error: String(e && e.message || e) };
    }
  },
  /* 主动检查一次（只读，不下载） */
  RUN_UPDATE_CHECK: (p) => autoUpdateCheck((p && p.trigger) || 'manual'),
  /* 已下载的更新状态（popup 展示用） */
  UPDATE_STATE: () => readUpdateState(),
  /* 手动下载（仅用户点击触发） */
  DOWNLOAD_UPDATE: () => downloadUpdate(),
  /* 忽略这次更新提示 */
  DISMISS_UPDATE: async () => {
    await chrome.storage.local.remove(K_UPDATE);
    return { ok: true };
  },
  /* 开关自动更新 */
  SET_AUTOUPDATE: async (p) => {
    const on = !(p && p.enabled === false);
    const settings = await readSettings();
    await writeSettings(Object.assign({}, settings, { autoUpdate: on }));
    return { autoUpdate: on };
  },
  /* 后台开标签页采集商品视频（比 iframe 稳定：真实页面渲染） */
  OPEN_COLLECT_TAB: async (p) => {
    const pid = String((p && p.productId) || '').trim();
    if (!/^\d{10,20}$/.test(pid)) throw new Error('缺少有效商品ID');
    const url =
      'https://compass.jinritemai.com/shop/chance/rank-product/detail?product_id=' +
      encodeURIComponent(pid) + '&dbxh_auto=1';
    const tab = await new Promise((resolve, reject) => {
      chrome.tabs.create({ url, active: false }, (t) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(t);
      });
    });
    return { tabId: tab && tab.id };
  },
  /* 采集完成后自动关闭后台标签 */
  CLOSE_COLLECT_TAB: (p) => {
    const tid = Number((p && p.tabId) || 0);
    if (!tid) return { closed: false };
    try { chrome.tabs.remove(tid); } catch (e) { /* ignore */ }
    return { closed: true };
  },
  /* 按 vid 实时解析可播放直链（第三方解析，~1s） */
  RESOLVE_PLAY_URL: async (p) => {
    const vid = String((p && p.vid) || '').trim();
    if (!vid) throw new Error('缺少 vid');
    const json = await apiCall('/products/video-play-url', {
      method: 'POST',
      body: { vid },
      timeout: 90000
    });
    if (!json || json.code !== 0) throw new Error((json && json.msg) || '解析失败');
    return json.data || {};
  },
  /* 批量解析视频高清版（第三方解析，标记高清 + 记录高清直链 + 补时长） */
  PROBE_HD: async (p) => {
    const pid = String((p && p.productId) || '').trim();
    if (!pid) throw new Error('缺少商品ID');
    const limit = Math.max(1, Math.min(Number((p && p.limit) || 15), 60));
    const json = await apiCall('/products/probe-hd', {
      method: 'POST',
      body: { productId: pid, limit },
      timeout: 120000
    });
    if (!json || json.code !== 0) throw new Error((json && json.msg) || '高清解析失败');
    return json.data || {};
  },
  /* 服务端探测视频直链大小并回填（不受浏览器 CORS 限制） */
  PROBE_SIZES: async (p) => {
    const pid = String((p && p.productId) || '').trim();
    if (!pid) throw new Error('缺少商品ID');
    const json = await apiCall('/products/probe-sizes', {
      method: 'POST',
      body: { productId: pid },
      timeout: 90000
    });
    if (!json || json.code !== 0) throw new Error((json && json.msg) || '探测失败');
    return json.data || {};
  },
  /* 按商品ID查已采集的带货视频（弹窗用） */
  GET_PRODUCT_VIDEOS: async (p) => {
    const pid = String((p && p.productId) || '').trim();
    if (!pid) throw new Error('缺少商品ID');
    const limit = Math.max(1, Math.min(Number((p && p.limit) || 60), 500));
    const json = await apiCall('/products/videos-by-ext?productId=' + encodeURIComponent(pid) + '&limit=' + limit, {
      timeout: 20000
    });
    if (!json || json.code !== 0) throw new Error((json && json.msg) || '查询失败');
    return json.data || { total: 0, items: [] };
  },
  /* 今日操作统计（全局，面板用） */
  GET_STATS: () => getStatsSummary(),
  CHECK_INFLUENCER_BANNED: (p) => checkInfluencerBanned(p && p.names),
  /* 批量查商品带货渠道标签（达人带货 / 商家自卖） */
  GET_CHANNEL_TAGS: async (p) => {
    const ids = (Array.isArray(p && p.productIds) ? p.productIds : [])
      .map((x) => String(x || '').trim())
      .filter(Boolean)
      .slice(0, 200);
    if (!ids.length) return { items: [] };
    const json = await apiCall('/products/channel-tags?productIds=' + encodeURIComponent(ids.join(',')), {
      timeout: 15000
    });
    if (!json || json.code !== 0) throw new Error((json && json.msg) || '查询失败');
    return (json.data && json.data.items) ? json.data : { items: [] };
  },
  GET_BANNED_WORDS: (p) => getBannedWords(p && p.force),
  /* 抖音视频页「添加素材」：把视频链接存进素材库（链接素材） */
  ADD_VIDEO_LINK: async (p) => {
    const url = String((p && p.url) || '').trim();
    if (!url) throw new Error('缺少视频链接');
    const json = await apiCall('/editor/materials/link', {
      method: 'POST',
      body: {
        url,
        title: (p && p.title) || '',
        vid: (p && p.vid) || '',
        cover: (p && p.cover) || '',
        productId: (p && p.productId) || ''
      },
      timeout: 20000
    });
    if (!json || json.code !== 0) throw new Error((json && json.msg) || '保存失败');
    const pid = String((p && p.productId) || '').trim();
    await recordStats('materials', pid, (p && p.vid) ? [p.vid] : [], pid ? '' : '抖音链接素材');
    return { ...(json.data || {}), dup: /已在/.test(json.msg || ''), message: json.msg || 'ok' };
  },
  /* 解析抖音视频原画直链（走服务端第三方解析） */
  PARSE_VIDEO: async (p) => {
    const url = String((p && p.url) || '').trim();
    if (!url) throw new Error('缺少视频链接');
    const json = await apiCall('/products/parse-video', {
      method: 'POST',
      body: { url },
      timeout: 90000
    });
    if (!json || json.code !== 0) throw new Error((json && json.msg) || '解析失败');
    return json.data || {};
  },
  /* 用浏览器下载器下载（支持跨域直链） */
  /* 导出罗盘（含百应）的 jinritemai cookie 到本地 JSON 文件，便于备份/换机导入 */
  EXPORT_COMPASS_COOKIES: async () => {
    const list = await new Promise((resolve, reject) => {
      chrome.cookies.getAll({ domain: 'jinritemai.com' }, (c) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(c || []);
      });
    });
    if (!list.length) throw new Error('没有读到 jinritemai 的 cookie（可能未登录）');
    const payload = {
      exportedAt: new Date().toISOString(),
      domain: 'jinritemai.com',
      note: '抖包选品辅助 导出：罗盘/百应登录态。请妥善保管，内含登录凭证。',
      cookies: list.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        sameSite: c.sameSite,
        expirationDate: c.expirationDate || null
      }))
    };
    const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(payload, null, 2))));
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const downloadId = await new Promise((resolve, reject) => {
      chrome.downloads.download(
        { url: 'data:application/json;base64,' + b64, filename: '抖包备份/罗盘cookie-' + stamp + '.json', saveAs: false },
        (id) => {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
          else resolve(id);
        }
      );
    });
    console.log('[抖包选品] 已导出罗盘 cookie', list.length, '条');
    return { count: list.length, downloadId };
  },
  DOWNLOAD_URL: async (p) => {
    const url = String((p && p.url) || '').trim();
    if (!url) throw new Error('缺少下载地址');
    const vid = String((p && p.vid) || '').trim();
    // 统一命名：账号名/商品ID/video_N.mp4；N 按商品累计递增
    const pid = sanitizePathSegment(p && p.productId, '');
    const account = await getDownloadAccountLabel();
    const seq = await nextDownloadSeq(pid || '__no_pid__');
    const filename = `${account}/${pid || 'default'}/video_${seq}.mp4`;
    const result = await new Promise((resolve, reject) => {
      chrome.downloads.download(
        { url, filename, saveAs: false },
        (id) => {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
          else resolve({ downloadId: id });
        }
      );
    });
    try {
      await recordStats('downloads', pid, vid ? [vid] : [], (p && p.productName) || (pid ? '' : '抖音链接素材'));
    } catch (err) {
      console.warn('[抖包选品] 下载统计写入失败', err.message);
    }
    return result;
  },
  ADD_VIDEO_MATERIAL: (p) => addVideoMaterial(p),
  ADD_VIDEOS_MATERIAL: (p) => addVideosMaterialBatch(p),
  REMOVE_PICK: (p) => removePick(p && p.productId),
  GET_MARKS: () => fetchMarks(),
  CHECK_PICKED: (p) => checkPicked(p && p.productIds),
  GET_MATERIALS: async () => {
    const json = await apiCall('/editor/materials?page=1&page_size=50', { timeout: 20000 });
    return {
      items: (json && json.data && json.data.items) || [],
      total: (json && json.data && json.data.total) || 0
    };
  },
  /* 按抖音商品ID查该商品已关联的素材（插件面板素材区用） */
  GET_PICK_MATERIALS: async (p) => {
    const pid = String((p && p.productId) || '').trim();
    if (!pid) return { items: [], total: 0, my_product_id: null };
    const json = await apiCall(
      '/products/materials-by-ext?productId=' + encodeURIComponent(pid),
      { timeout: 20000 }
    );
    return (json && json.data) || { items: [], total: 0, my_product_id: null };
  },
  HEALTH: () => checkHealth(),
  /* 用调试协议在指定坐标派发真实鼠标点击（页面只认真实事件时用） */
  CDP_CLICK_AT: async (p, sender) => {
    const tabId = sender && sender.tab && sender.tab.id;
    if (!tabId) throw new Error('没有标签页');
    const x = Math.round(Number(p && p.x) || 0);
    const y = Math.round(Number(p && p.y) || 0);
    if (!x || !y) throw new Error('坐标无效');
    const cdp = (method, params) => new Promise((resolve, reject) =>
      chrome.debugger.sendCommand({ tabId }, method, params || {}, (r) =>
        chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(r)));
    let attached = false;
    try {
      await new Promise((res, rej) => chrome.debugger.attach({ tabId }, '1.3', () =>
        chrome.runtime.lastError ? rej(new Error(chrome.runtime.lastError.message)) : res()));
      attached = true;
    } catch (e) {
      // 已经 attach 上了就继续用
      if (!/already attached/i.test(String(e && e.message))) throw e;
    }
    try {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
      await new Promise((r) => setTimeout(r, 120));
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await new Promise((r) => setTimeout(r, 60));
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
      return { clicked: true, x, y };
    } finally {
      if (attached) {
        try { await new Promise((r) => chrome.debugger.detach({ tabId }, () => r())); } catch (e) { /* ignore */ }
      }
    }
  },
  SET_BADGE: async (p) => {
    const n = Number(p && p.count) || 0;
    await chrome.action.setBadgeBackgroundColor({ color: '#FF3D6E' });
    await chrome.action.setBadgeText({ text: n > 0 ? (n > 99 ? '99+' : String(n)) : '' });
    return true;
  }
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;
  const fn = handlers[msg.type];
  if (!fn) {
    return false;   // 不拦截：交给后续 listener（照千川，避免把 CDP 搜索等消息挡掉）
  }
  Promise.resolve()
    .then(() => fn(msg.payload, sender))
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
  return true;
});

/* 下载完成/中断后修正状态，弹窗才能准确显示「已下载」 */
chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta || !delta.id) return;
  const state = await readUpdateState();
  if (!state || !state.downloadId || state.downloadId !== delta.id) return;
  if (delta.state && delta.state.current === 'complete') {
    state.downloaded = true;
    state.downloadError = '';
    await chrome.storage.local.set({ [K_UPDATE]: state });
  } else if (delta.state && delta.state.current === 'interrupted') {
    state.downloaded = false;
    state.downloadError = '下载被取消或失败';
    await chrome.storage.local.set({ [K_UPDATE]: state });
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  const settings = await readSettings();
  await writeSettings(settings);
  ensureUpdateAlarm();
  setTimeout(() => { autoUpdateCheck('installed').catch(() => {}); }, 12000);
});

chrome.runtime.onStartup.addListener(() => {
  ensureUpdateAlarm();
  setTimeout(() => { autoUpdateCheck('startup').catch(() => {}); }, 15000);
});

chrome.alarms.onAlarm.addListener((a) => {
  if (a && a.name === ALARM_UPDATE) autoUpdateCheck('alarm').catch(() => {});
});

// Service Worker 每次唤醒都补建一次（create 同名会覆盖，幂等）
ensureUpdateAlarm();
setTimeout(() => { autoUpdateCheck('boot').catch(() => {}); }, 20000);

/* ---------- 罗盘 CDP 搜索（照千川 background.js：真实键盘输入，绕过合成事件拦截） ---------- */
async function cdpCompassSearch(tabId, text) {
  const cdp = (method, params) => new Promise((resolve, reject) =>
    chrome.debugger.sendCommand({ tabId }, method, params || {}, r =>
      chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(r)));
  await new Promise((res, rej) => chrome.debugger.attach({ tabId }, '1.3', () =>
    chrome.runtime.lastError ? rej(new Error(chrome.runtime.lastError.message)) : res()));
  try {
    // 1) 聚焦罗盘搜索框
    await cdp('Runtime.evaluate', {
      expression: '(() => { const i = [...document.querySelectorAll("input")].find(x => x.offsetParent !== null && /商品|名称|搜索/.test(x.placeholder || "")); i && i.focus(); return !!i; })()'
    }).catch(() => {});
    // 2) 全选 + 删除
    for (const type of ['keyDown', 'keyUp']) {
      await cdp('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
    }
    for (const type of ['keyDown', 'keyUp']) {
      await cdp('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    }
    // 3) 插入文本（真实键盘，React 合成事件正常触发）
    if (text) await cdp('Input.insertText', { text: String(text) });
    await new Promise(r => setTimeout(r, 500));
    // 4) 回车
    for (const type of ['keyDown', 'keyUp']) {
      await cdp('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    }
    return true;
  } finally {
    await new Promise(r => chrome.debugger.detach({ tabId }, () => r()));
  }
}

/* ---------- 照千川 background.js:1246-1330：罗盘 CDP 真实键盘搜索 ---------- */
/* ---------- CDP 真实鼠标悬停（触发罗盘「带货短视频」浮层）----------
 * 合成 MouseEvent 被 React 拒绝，必须用 chrome.debugger 的 Input.dispatchMouseEvent。
 */
async function cdpHoverVideoColumn(tabId) {
  const cdp = (method, params) => new Promise((resolve, reject) =>
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (r) =>
      chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(r)));
  // 先算坐标（页面上下文里算）
  const expr = `(() => {
    const rows = [...document.querySelectorAll('tr')].filter(t => (t.innerText||'').trim().length > 40);
    if (!rows.length) return null;
    const tds = [...rows[rows.length-1].querySelectorAll('td')];
    const target = tds.find(td => td.querySelectorAll('img').length >= 3);
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
  })()`;
  let needAttach = false;
  try { await cdp('Runtime.evaluate', { expression: '1' }); } catch (e) { needAttach = true; }
  if (needAttach) {
    await new Promise((res, rej) => chrome.debugger.attach({ tabId }, '1.3', () =>
      chrome.runtime.lastError ? rej(new Error(chrome.runtime.lastError.message)) : res()));
  }
  try {
    const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true });
    const pos = r && r.result && r.result.value;
    if (!pos || !pos.x) { console.log('[CDP-HOVER] 没找到视频列'); return false; }
    // 分步移动，模拟自然轨迹
    for (const f of [0.3, 0.6, 0.85, 1]) {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(pos.x*f + 100*(1-f)), y: Math.round(pos.y*f + 100*(1-f)), button: 'none', clickCount: 0 });
      await new Promise((r2) => setTimeout(r2, 180));
    }
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y, button: 'none', clickCount: 0 });
    console.log('[CDP-HOVER] 已悬停带货短视频列 ' + pos.x + ',' + pos.y);
    return true;
  } finally {
    if (needAttach) { try { await new Promise((r3) => chrome.debugger.detach({ tabId }, () => r3())); } catch (e) {} }
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'qc_compass_search') return false;
  const tabId = sender.tab && sender.tab.id;
  if (!tabId) {
    sendResponse({ ok: false, message: 'no tab' });
    return true;
  }
  const cdp = (method, params) => new Promise((resolve, reject) =>
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (r) =>
      chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(r)));

  (async () => {
    try {
      await new Promise((res, rej) => chrome.debugger.attach({ tabId }, '1.3', () =>
        chrome.runtime.lastError ? rej(new Error(chrome.runtime.lastError.message)) : res()));
      await cdp('Runtime.evaluate', {
        expression: '(() => { const i = [...document.querySelectorAll("input")].find(x => x.offsetParent !== null && /商品|名称|搜索/.test(x.placeholder || "")); i && i.focus(); return !!i; })()'
      }).catch(() => {});
      if (msg.text !== undefined) {
        await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
        await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
        if (msg.text) {
          await cdp('Input.insertText', { text: String(msg.text) });
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      if (msg.enter) {
        for (const type of ['keyDown', 'keyUp']) {
          await cdp('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        }
      }
      sendResponse({ ok: true });
    } catch (e) {
      sendResponse({ ok: false, message: String((e && e.message) || e).slice(0, 120) });
    } finally {
      try { await new Promise((r) => chrome.debugger.detach({ tabId }, () => r())); } catch (e) {}
    }
  })();

  return true;   // 必须同步返回 true，async 监听器会让消息通道失效
});

const cdpNetTabs = new Set();
async function cdpStartNetworkWatch(tabId) {
  if (cdpNetTabs.has(tabId)) return;
  const cdp = (method, params) => new Promise((resolve, reject) =>
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (r) =>
      chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(r)));
  await new Promise((res, rej) => chrome.debugger.attach({ tabId }, '1.3', () =>
    chrome.runtime.lastError ? rej(new Error(chrome.runtime.lastError.message)) : res()));
  await cdp('Network.enable', { maxTotalBufferSize: 20000000, maxResourceBufferSize: 5000000 });
  cdpNetTabs.add(tabId);
  console.log('[CDP-NET] 已开始监听 tab ' + tabId);
}

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  if (method !== 'Network.responseReceived') return;
  const url = params.response && params.response.url || '';
  if (!/video_list|product_rank|video_bring_good|ecom_video_analyse|channel_video_list|flow_more/i.test(url)) return;
  const tabId = source.tabId;
  try {
    const body = await new Promise((resolve) => {
      chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', { requestId: params.requestId }, (r) => {
        resolve(chrome.runtime.lastError ? '' : ((r && r.body) || ''));
      });
    });
    if (!body || body.charAt(0) !== '{') return;
    const json = JSON.parse(body);

    /* ---- 分支一：竞品详情「视频分析」的 flow_more（返回数组，字段在 video_base_info） ---- */
    if (/flow_more/i.test(url)) {
      const rows = Array.isArray(json.data) ? json.data : (Array.isArray(json) ? json : []);
      if (!rows.length) return;
      let hidden = 0;
      const vids = [];
      const refRows = [];
      const seen = {};
      for (const row of rows) {
        // 新版层级：row.base_info.video_base_info（id 在内层，标题/达人在外层 row）
        const vb = (row && row.base_info && (row.base_info.video_base_info || row.base_info.video_info)) ||
          (row && (row.video_base_info || row.video_info)) || row || {};
        // 优先取 aweme 系列作品ID；只认 15~25 位纯数字（罗盘可能回传 11 位商品视频ID）
        const vid = String(vb.aweme_item_id || vb.aweme_id || vb.video_id || '').trim();
        const ai = vb.author_info || (row && row.author_info) || {};
        const meta = {
          title: String(vb.video_title || vb.title || (row && (row.video_title || row.title || row.desc)) || ''),
          cover: String(vb.video_image || (row && row.video_image) || ''),
          author: String(ai.author_nick_name || ai.nick_name || (row && row.author_name) || ''),
          publishTime: Number(vb.publish_time || (row && row.publish_time) || 0) || 0
        };
        if (!/^\d{15,25}$/.test(vid)) {
          hidden++;
          // 隐藏 video_id 的行只给加密 ref：转发给内容脚本，按封面/标题对到具体行
          const ref = String(vb.video_ref || (row && row.base_info && row.base_info.video_ref) ||
            (row && row.video_ref) || '').trim();
          if (ref && !refRows.some((x) => x.ref === ref)) refRows.push(Object.assign({ ref }, meta));
          continue;
        }
        if (seen[vid]) continue;
        seen[vid] = 1;
        vids.push({
          vid,
          title: meta.title,
          cover: meta.cover,
          author: meta.author,
          videoUrl: String(vb.video_play_url || vb.video_url || ''),
          duration: (Number(vb.video_duration) || 0) * 1000,
          shareUrl: 'https://www.douyin.com/video/' + vid,
          publishTime: meta.publishTime,
          sizeBytes: 0
        });
      }
      if (!vids.length && !refRows.length) {
        if (hidden) console.log('[CDP-NET] flow_more: ' + hidden + ' 条视频平台未给 video_id（对方关闭竞对详情）');
        return;
      }
      const tab = await new Promise((r) => chrome.tabs.get(tabId, (t) => r(t || null)));
      const m2 = String((tab && tab.url) || '').match(/[?&]product_id=(\d{10,25})/);
      const pid = m2 ? m2[1] : '';
      if (!pid) return;
      console.log('[CDP-NET] flow_more 抓到 ' + vids.length + ' 条视频、' + refRows.length + ' 条密文 ref（隐藏 ' + hidden + '）pid=' + pid.slice(-6));
      if (vids.length) {
        chrome.tabs.sendMessage(tabId, { type: 'RANK_VIDEOS_FROM_CDP', productId: pid, videos: vids }).catch(() => {});
      }
      if (refRows.length) {
        chrome.tabs.sendMessage(tabId, { type: 'RANK_ROW_REFS_FROM_CDP', productId: pid, rows: refRows }).catch(() => {});
      }
      return;
    }

    /* ---- 分支二：榜单页（data_result 里带 product_info + video_list） ---- */
    const data = (json.data && json.data.data_result) || [];
    if (!Array.isArray(data) || !data.length) return;
    let total = 0;
    const out = [];
    for (const item of data) {
      const pid = String((item.product_info || {}).id || '').trim();
      const vList = Array.isArray(item.video_list) ? item.video_list : [];
      if (!pid || !vList.length) continue;
      const vids = [];
      const seen = {};
      for (const v of vList) {
        // 榜单 video_list 的 video_id 常是 11 位商品视频ID → 只认 15~25 位作品ID
        const vid = String(v.aweme_item_id || v.aweme_id || v.video_id || '').trim();
        if (!/^\d{15,25}$/.test(vid) || seen[vid]) continue;
        seen[vid] = 1;
        vids.push({
          vid, title: String(v.video_name || ''), cover: String(v.video_img || ''),
          author: String(v.author_name || ''), videoUrl: String(v.video_play_url || ''),
          duration: 0, shareUrl: 'https://www.douyin.com/video/' + vid,
          publishTime: Number(v.publish_ts || 0) || 0, sizeBytes: 0
        });
      }
      if (vids.length) { out.push({ pid, vids }); total += vids.length; }
    }
    if (!total) return;
    console.log('[CDP-NET] 抓到 ' + total + ' 条视频，' + out.length + ' 个商品');
    // 转发给该 tab 的 content script
    for (const o of out) {
      chrome.tabs.sendMessage(tabId, { type: 'RANK_VIDEOS_FROM_CDP', productId: o.pid, videos: o.vids }).catch(() => {});
    }
  } catch (e) { /* ignore */ }
});

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'complete' && tab.url && tab.url.indexOf('compass.jinritemai.com') > -1) {
    cdpStartNetworkWatch(tabId).catch(() => {});
  }
});
// 关键：扩展启动时主动扫描已打开的罗盘页（onUpdated 不会为已完成的页面触发）
function cdpAttachAllCompassTabs() {
  chrome.tabs.query({ url: '*://compass.jinritemai.com/*' }, (tabs) => {
    (tabs || []).forEach((t) => {
      cdpStartNetworkWatch(t.id).then(() => {
        console.log('[CDP-NET] 已 attach 罗盘页 tab ' + t.id);
      }).catch((e) => {
        console.log('[CDP-NET] attach 失败 tab ' + t.id + ': ' + (e && e.message));
      });
    });
  });
}

