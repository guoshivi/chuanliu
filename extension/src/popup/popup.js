const baseEl = document.getElementById('base');
const stEl = document.getElementById('st');
const send = (type, payload) => new Promise(r => chrome.runtime.sendMessage({ type, payload }, r));

send('GET_SETTINGS').then(r => { if (r && r.ok) baseEl.value = r.data.baseUrl; });

document.getElementById('save').onclick = async () => {
  await send('SAVE_SETTINGS', { baseUrl: baseEl.value.trim() });
  const h = await send('HEALTH');
  stEl.textContent = h && h.ok ? `已连接: ${h.data.app} v${h.data.version}` : `连接失败: ${h && h.error}`;
};
document.getElementById('dash').onclick = () => {
  const origin = (baseEl.value.trim() || 'http://127.0.0.1:8765/api/v1').replace(/\/api(\/v\d+)?$/i, '');
  chrome.tabs.create({ url: origin + '/dashboard' });
};
document.getElementById('ck').onclick = async () => {
  const r = await send('EXPORT_COMPASS_COOKIES');
  stEl.textContent = r && r.ok ? `已导出 ${r.data.count} 条 Cookie` : `导出失败: ${r && r.error}`;
};
