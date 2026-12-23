// Local Rust Edition Service Worker — connects to `cli-anything-doubao serve` (default http://127.0.0.1:8765/api/v1)
const DEFAULTS = { baseUrl: 'http://127.0.0.1:8765/api/v1', accountName: 'default' };
const K_SETTINGS = 'dbxh_rs.settings';

async function getSettings() {
  const s = await chrome.storage.local.get(K_SETTINGS);
  return { ...DEFAULTS, ...(s[K_SETTINGS] || {}) };
}

async function apiCall(path, { method = 'GET', body } = {}) {
  const { baseUrl } = await getSettings();
  const res = await fetch(baseUrl.replace(/\/+$/, '') + path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const json = await res.json();
  if (!res.ok || json.code !== 0) throw new Error(json.msg || `HTTP ${res.status}`);
  return json.data;
}

const handlers = {
  GET_SETTINGS: () => getSettings(),
  SAVE_SETTINGS: async (p) => {
    const next = { ...(await getSettings()), ...(p || {}) };
    await chrome.storage.local.set({ [K_SETTINGS]: next });
    return next;
  },
  HEALTH: async () => {
    const { baseUrl } = await getSettings();
    const origin = baseUrl.replace(/\/api(\/v\d+)?$/i, '');
    const res = await fetch(origin + '/health');
    return await res.json();
  },
  PUSH_POOL: (p) => apiCall('/products/pool/batch', { method: 'POST', body: p }),
  PUSH_MINE: (p) => apiCall('/products/mine/batch', { method: 'POST', body: p }),
  CHECK_MATERIALS: (p) => apiCall('/editor/materials/check', { method: 'POST', body: p }),
  ADD_MATERIAL_LINK: (p) => apiCall('/editor/materials/link', { method: 'POST', body: p }),
  CHECK_INFLUENCERS: (p) => apiCall('/blacklist/influencers/check', { method: 'POST', body: p }),
  SCAN_WORDS: (p) => apiCall('/blacklist/words/scan', { method: 'POST', body: p }),
  CALC_ROI: (p) => apiCall('/roi/calc', { method: 'POST', body: p }),
  GET_PRODUCT_COMMISSION: async (p) => {
    const pid = String((p && p.productId) || '').trim();
    const data = await apiCall('/products?keyword=' + encodeURIComponent(pid) + '&page=1&page_size=1');
    const hit = (data.items || []).find(x => String(x.product_id) === pid) || (data.items || [])[0];
    return { found: !!(hit && hit.commission_rate > 0), commissionRate: hit ? hit.commission_rate : 0, productName: hit ? hit.name : '' };
  },
  GET_PRODUCT_TOPICS: (p) => apiCall('/products/topics?productId=' + encodeURIComponent(p.productId || '') + '&productName=' + encodeURIComponent(p.productName || '')),
  EXPORT_COMPASS_COOKIES: async () => {
    const list = await chrome.cookies.getAll({ domain: 'jinritemai.com' });
    const b64 = btoa(unescape(encodeURIComponent(JSON.stringify({ exportedAt: new Date().toISOString(), cookies: list }, null, 2))));
    const id = await chrome.downloads.download({ url: 'data:application/json;base64,' + b64, filename: 'doubao-rust-backup/compass-cookies.json', saveAs: false });
    return { count: list.length, downloadId: id };
  }
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type || !handlers[msg.type]) return false;
  Promise.resolve().then(() => handlers[msg.type](msg.payload))
    .then(data => sendResponse({ ok: true, data }))
    .catch(err => sendResponse({ ok: false, error: err.message || String(err) }));
  return true;
});
