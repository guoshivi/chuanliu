/* 抖包选品辅助 · 内容脚本（运行在隔离世界）
 * 职责：接收页面桥接脚本采集到的商品、卡片快捷推送按钮、右下角悬浮面板、登录与批量推送。
 */
(function () {
  'use strict';
  if (window.__DBXH_CONTENT_LOADED__) return;
  window.__DBXH_CONTENT_LOADED__ = true;

  const PRIMARY = '#FF3D6E';
  const MAX_ITEMS = 1000;

  const state = {
    settings: { baseUrl: 'http://127.0.0.1:8765/api/v1', source: 'doubao-extension', accountName: '' },
    auth: null,
    items: [],
    index: new Map(),
    selected: new Set(),
    panelOpen: true,
    busy: false,
    notice: null,
    loginForm: { username: '', password: '' },
    loginBusy: false,
    groupId: null,
    groups: [],
    groupsLoaded: false,
    groupsLoading: false,
    bridgeAlive: false
  };

  // 采集 → 公共商品池（自动、批量、去抖）
  const pool = { queue: new Map(), timer: null, pushing: false, done: 0, failed: 0, error: '' };

  // 当前详情页商品（面板顶部展示）
  state.currentDetail = null;
  state.currentHref = location.href;
  state.myMaterials = [];
  state.pickMaterials = [];

  async function loadMaterials() {
    if (!(state.auth && state.auth.loggedIn)) return;
    const pid = state.currentDetail && state.currentDetail.productId;
    if (!pid) {
      state.pickMaterials = [];
      renderPanel();
      return;
    }
    try {
      const data = await bg('GET_PICK_MATERIALS', { productId: pid });
      state.pickMaterials = data.items || [];
      renderPanel();
    } catch (err) {
      console.warn('[抖包选品] 拉取本商品素材失败', err.message);
    }
  }

  // 我的选品 / 黑名单标记（用于卡片描边）
  const marks = { picked: new Set(), banned: new Set(), loadedAt: 0, loading: false };

  async function loadMarks(force) {
    if (marks.loading) return;
    if (!(state.auth && state.auth.loggedIn)) return;
    if (!force && Date.now() - marks.loadedAt < 120000) return;
    marks.loading = true;
    try {
      const data = await bg('GET_MARKS');
      // GET_MARKS 现在只返回黑名单，已选品是「按当前页商品ID回查」得到的，
      // 这里不能整体替换 picked，否则轮询/刷新一次就把已选标记清空了
      for (const id of (data && data.picked) || []) marks.picked.add(String(id));
      marks.banned = new Set(((data && data.banned) || []).map(String));
      // 每次拉标记都允许可见商品重新回查：别的页面/标签页刚选过的商品也能尽快显示
      pickedChecked.clear();
      marks.loadedAt = Date.now();
      pickLog('拉取黑名单完成: 黑名单', marks.banned.size, '条 | 已清空回查缓存，下一轮重新回查可见商品');
    } catch (err) {
      console.warn('[抖包选品] 拉取我的选品/黑名单失败', err);
      pickLog('拉取黑名单失败（不回查缓存不会被清空，已选标记可能停在旧状态）:', err && err.message);
    } finally {
      marks.loading = false;
      scheduleSync();
      try {
        mountTitleMarks();
      } catch {
        /* ignore */
      }
      renderPanel();
      ensurePickedChecked(visiblePickIds());
    }
  }

  /* 按当前页商品ID回查「已选过」（每批最多 200，查过的不重复查） */
  const pickedChecked = new Set();
  let pickedChecking = false;

  /* 当前页面可见的商品ID（详情页 + 已采集列表），用于按需回查「已选过」 */
  function visiblePickIds() {
    const ids = [];
    if (state.currentDetail && state.currentDetail.productId) ids.push(state.currentDetail.productId);
    for (const e of state.items) {
      if (e && e.item && e.item.productId) ids.push(e.item.productId);
    }
    return ids;
  }

  function ensurePickedChecked(ids) {
    if (pickedChecking) {
      pickLogStats('picked-checking', '上一次回查还没返回，本轮新商品暂缓回查');
      return;
    }
    const need = [];
    for (const raw of ids || []) {
      const s = String(raw || '');
      if (!s || pickedChecked.has(s) || need.length >= 200) continue;
      need.push(s);
    }
    if (!need.length) return;
    pickedChecking = true;
    need.forEach((s) => pickedChecked.add(s));
    pickLog('发起回查:', need.length, '个商品', need.slice(0, 5));
    bg('CHECK_PICKED', { productIds: need })
      .then((data) => {
        const pickedList = (data && data.picked) || [];
        let changed = false;
        for (const id of pickedList) {
          const s = String(id);
          if (!marks.picked.has(s)) { marks.picked.add(s); changed = true; }
        }
        pickLog('回查结果:', need.length, '个 → 后端判定已选', pickedList.length, '个', pickedList.slice(0, 5));
        if (changed) {
          try { scheduleSync(); } catch (e) { /* ignore */ }
          try { mountTitleMarks(); } catch (e) { /* ignore */ }
        }
      })
      .catch((err) => {
        need.forEach((s) => pickedChecked.delete(s));
        pickLog('回查失败（已放回重试队列）:', err && err.message);
      })
      .then(() => { pickedChecking = false; });
  }

  /* ---------------- 选品分组 ---------------- */

  function groupStorageKey() {
    const uid = (state.auth && state.auth.user && state.auth.user.id) || 'anon';
    return 'dbxh.groupId.' + uid;
  }

  // 恢复上次选择；分组已被删除时回落到「未分组」
  function restoreGroupId() {
    let saved = '';
    try { saved = localStorage.getItem(groupStorageKey()) || ''; } catch { /* ignore */ }
    const hit = saved && (state.groups || []).some((g) => String(g.id) === String(saved));
    state.groupId = hit ? Number(saved) : null;
  }

  async function loadGroups(force) {
    if (!(state.auth && state.auth.loggedIn)) {
      state.groups = [];
      state.groupsLoaded = false;
      state.groupId = null;
      renderPanel();
      return;
    }
    if (state.groupsLoading) return;
    if (!force && state.groupsLoaded) return;
    state.groupsLoading = true;
    try {
      const data = await bg('GET_GROUPS');
      state.groups = (data && data.items) || [];
      state.groupsLoaded = true;
      restoreGroupId();
    } catch (err) {
      console.warn('[抖包选品] 拉取选品分组失败', err.message);
      state.groups = [];
      state.groupsLoaded = false;
    } finally {
      state.groupsLoading = false;
      renderPanel();
    }
  }

  function setGroupId(value) {
    const id = Number(value);
    state.groupId = Number.isFinite(id) && id > 0 ? id : null;
    try {
      if (state.groupId) localStorage.setItem(groupStorageKey(), String(state.groupId));
      else localStorage.removeItem(groupStorageKey());
    } catch { /* ignore */ }
    pageAcKey = ''; // 让页面动作行立即重绘
    renderPanel();
    renderPageActions();
  }

  function groupOptionsHtml(withCount) {
    const cur = state.groupId ? String(state.groupId) : '';
    const opt = (v, label) =>
      `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(label)}</option>`;
    return (
      opt('', '未分组') +
      (state.groups || [])
        .map((g) => opt(String(g.id), withCount ? `${g.name}（${g.count || 0}）` : g.name))
        .join('')
    );
  }

  /* ---------------- 基础工具 ---------------- */

  const $ = (sel, root) => (root || document).querySelector(sel);

  /* ======================= 临时调试（确认完可删除） =======================
   * 目的：确认「商品推广」页(/merch-promoting)采集到的商品有没有「商品分类」字段。
   * 生效范围：仅 /merch-promoting 页面，或 URL 带 dbxh_debug=1。
   */
  function debugOn() {
    try {
      return /\/merch-promoting/.test(location.pathname) || /[?&]dbxh_debug=1/.test(location.search);
    } catch {
      return false;
    }
  }

  const dbgLoggedPids = new Set();
  const dbgDomSeen = new Set();

  function debugScanDom() {
    if (!debugOn()) return;
    try {
      const out = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode())) {
        const t = (n.nodeValue || '').trim();
        if (!t || t.length > 60) continue;
        if (t.indexOf('类目') === -1 && t.indexOf('分类') === -1) continue;
        const el = n.parentElement;
        const sig = t + '|' + (el ? String(el.className || '') : '');
        if (dbgDomSeen.has(sig)) continue;
        dbgDomSeen.add(sig);
        out.push({ text: t, cls: el ? String(el.className || '').slice(0, 100) : '' });
        if (out.length >= 8) break;
      }
      if (out.length) console.log('[抖包选品·调试] 页面「类目」文案:', out);
    } catch {
      /* ignore */
    }
  }
  /* ===================== 临时调试结束 ===================== */

  /* ---------------- 「已选过」链路调试日志 ----------------
   * 开启方式（二选一）：
   *   1) 页面 URL 带 ?dbxh_debug=1 或 &dbxh_debug=1
   *   2) 控制台执行 localStorage.setItem('dbxh.pickDebug', '1') 后刷新
   * 关闭：console 执行 localStorage.removeItem('dbxh.pickDebug')
   * 日志前缀：[抖包选品·已选过]
   */
  const pickDbg = { map: new Map() };

  function pickDebugOn() {
    try {
      return (
        /[?&]dbxh_debug=1/.test(location.search) ||
        localStorage.getItem('dbxh.pickDebug') === '1'
      );
    } catch {
      return false;
    }
  }

  function pickLog(...args) {
    if (!pickDebugOn()) return;
    console.log('[抖包选品·已选过]', ...args);
  }

  // 轮询类日志：同一来源内容没变化时最多 5 秒打一次，避免刷屏
  function pickLogStats(sig, ...args) {
    if (!pickDebugOn()) return;
    const now = Date.now();
    let st = pickDbg.map.get(sig);
    if (!st) {
      if (pickDbg.map.size > 50) pickDbg.map.clear();
      st = { at: 0, body: '' };
      pickDbg.map.set(sig, st);
    }
    const body = args
      .map((a) => (a && typeof a === 'object' ? JSON.stringify(a) : String(a)))
      .join(' ');
    if (body === st.body && now - st.at < 5000) return;
    st.body = body;
    st.at = now;
    console.log('[抖包选品·已选过]', ...args);
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function pick(sources, keys) {
    for (const src of sources) {
      if (!src || typeof src !== 'object') continue;
      for (const k of keys) {
        const v = src[k];
        if (v !== undefined && v !== null && v !== '') return v;
      }
    }
    return undefined;
  }

  function toNum(v) {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    const m = String(v).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : null;
  }

  function fmtNumber(n) {
    if (n === null || n === undefined) return null;
    return String(Math.round(n * 100) / 100);
  }

  function fmtPercent(v) {
    if (v === undefined || v === null || v === '') return null;
    const raw = String(v);
    let n = toNum(v);
    if (n === null) return raw;
    if (!raw.includes('%') && n > 0 && n <= 1) n = n * 100;
    return `${Math.round(n * 100) / 100}%`;
  }

  function fmtCount(v) {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v === 'string' && /[万亿]/.test(v)) return v;
    const n = toNum(v);
    if (n === null) return String(v);
    if (n >= 1e8) return `${(n / 1e8).toFixed(1).replace(/\.0$/, '')}亿`;
    if (n >= 1e4) return `${(n / 1e4).toFixed(1).replace(/\.0$/, '')}万`;
    return String(n);
  }

  function normalizeUrl(u) {
    if (!u) return '';
    let s = String(u).trim();
    if (s.startsWith('//')) s = 'https:' + s;
    s = s.replace(/^http:/i, 'https:');
    return s.split('?')[0].split('#')[0];
  }

  function imageOf(v) {
    if (!v) return null;
    if (Array.isArray(v)) return imageOf(v[0]);
    if (typeof v === 'object') {
      return imageOf(v.url || v.url_list || v.uri || v.src);
    }
    return String(v);
  }

  function flatten(raw) {
    const list = [raw];
    const add = (o) => {
      if (o && typeof o === 'object' && !Array.isArray(o)) list.push(o);
    };
    add(raw.base_product_info);
    add(raw.promotion_info);
    add(raw.product_info);
    add(raw.promotion);
    add(raw.product);
    if (raw.base_model && typeof raw.base_model === 'object') {
      add(raw.base_model.product_info);
      add(raw.base_model.promotion_info);
      add(raw.base_model.marketing_info);
      add(raw.base_model.shop_info);
    }
    if (raw.baseModel && typeof raw.baseModel === 'object') add(raw.baseModel.product_info);
    return list;
  }

  // 价格/佣金金额在百应接口里是「分」，转成元
  function fenToYuan(v) {
    const n = typeof v === 'number' ? v : toNum(v);
    return n == null ? null : n / 100;
  }

  function normalize(raw) {
    if (!raw || typeof raw !== 'object') return null;

    // 百应选品库 material_list 结构：base_model.{product_info,promotion_info,marketing_info,shop_info}
    const base = raw.base_model || raw.baseModel || {};
    const pinfo = base.product_info || raw.product_info || {};
    const promo = base.promotion_info || raw.promotion_info || {};
    const cosInfo = promo.cos_info || {};
    const pdesc = (base.marketing_info || {}).price_desc || {};
    const shopInfo = base.shop_info || {};
    const src = flatten(raw);

    const productId = raw.product_id ?? pinfo.product_id ?? pick(src, ['product_id', 'productId']);
    if (productId === undefined || productId === null || productId === '') return null;

    const title =
      pinfo.name || pick(src, ['title', 'product_name', 'productName', 'name']);
    if (!title) return null;

    const detailUrl =
      pinfo.detail_url || pick(src, ['detail_url', 'detailUrl', 'jump_url', 'link']) || '';

    // 到手价：pdesc.price.origin 是分；旧结构 price 是元
    let price = null;
    if (pdesc.price && typeof pdesc.price.origin === 'number') {
      price = fenToYuan(pdesc.price.origin);
    } else {
      price = toNum(pick(src, ['price']));
    }

    // 佣金
    const cos = cosInfo.cos || {};
    const cosRatio = cos.cos_ratio && typeof cos.cos_ratio.origin === 'number'
      ? cos.cos_ratio.origin
      : pick(src, ['cos_ratio', 'cosRatio']);
    const cosFee = cos.cos_fee && typeof cos.cos_fee.origin === 'number'
      ? fenToYuan(cos.cos_fee.origin)
      : toNum(pick(src, ['cos_fee', 'cosFee']));

    // 投放期佣金（ad_cos）
    const adCos = cosInfo.ad_cos || {};
    const adRatio = adCos.cos_ratio && typeof adCos.cos_ratio.origin === 'number'
      ? adCos.cos_ratio.origin
      : null;
    const adFee = adCos.cos_fee && typeof adCos.cos_fee.origin === 'number'
      ? fenToYuan(adCos.cos_fee.origin)
      : null;

    const monthSaleRaw =
      (pinfo.month_sale && pinfo.month_sale.origin) ?? pick(src, ['month_sales', 'monthSale', 'sales']);
    const goodRaw =
      (pinfo.good_ratio && pinfo.good_ratio.origin) ?? pick(src, ['good_ratio', 'goodRatio']);
    const cooperRaw =
      (promo.cooper_author_num && promo.cooper_author_num.origin) ??
      pick(src, ['cooper_author_num', 'cooperAuthorNum', 'cooper30d_cnt', 'cooperate_author_num']);

    const catInfo = (pinfo.category || {}).first_category || {};
    const category =
      catInfo.category_name ||
      pick(src, ['first_category_name', 'firstCategoryName', 'category_name', 'category']) ||
      null;

    let saleAxis = null;
    const axis = pinfo.sale_axis || pick(src, ['sale_axis', 'saleAxis']);
    if (Array.isArray(axis)) {
      const series = axis
        .map((p) => (p && typeof p === 'object' ? p.y : p))
        .filter((v) => typeof v === 'number');
      saleAxis = JSON.stringify(series.length ? series : axis);
    } else if (axis && typeof axis === 'object') {
      try {
        saleAxis = JSON.stringify(axis);
      } catch {
        saleAxis = null;
      }
    }

    // 第二批字段：划线价、二/三级类目、店铺、白底图、标签、榜单、状态
    const cat2 = (pinfo.category || {}).second_category || {};
    const cat3 = (pinfo.category || {}).third_category || {};
    const tagInfo = base.tag_info || {};
    const extInfo = base.extend_info || {};
    const dreport = extInfo.data_report || {};
    const ssModel = (raw.custom_model || {}).selection_square_model || {};
    const reasonExtra = ((ssModel.recommend_reason || {}).recommend_reason || {}).extra || {};
    const statusInfo = pinfo.product_status || {};

    return {
      productId: String(productId),
      promotionId: raw.promotion_id ?? pick(src, ['promotion_id', 'promotionId']) ?? null,
      productName: String(title),
      detailUrl: String(detailUrl),
      mainImageUrl: normalizeUrl(
        imageOf(pinfo.main_img) || pick(src, ['cover', 'main_image', 'mainImageUrl', 'image_url'])
      ),
      price: fmtNumber(price),
      priceText: pdesc.price_text || pick(src, ['price_text']) || null,
      monthSale: fmtCount(monthSaleRaw),
      goodRatio: fmtPercent(goodRaw),
      cooperAuthorNum: fmtCount(cooperRaw),
      cosRatio: fmtPercent(cosRatio),
      cosFee: fmtNumber(cosFee),
      cosRatioText: cosInfo.cos_ratio_text || null,
      cosType: cosInfo.cos_type ?? null,
      adCosRatio: fmtPercent(adRatio),
      adCosFee: fmtNumber(adFee),
      adCosEffectiveTime: cosInfo.ad_cos_effective_time ?? null,
      shop: shopInfo.shop_name || pick(src, ['shop_name', 'shop']) || null,
      saleAxis,
      firstCategoryName: category,
      // 第二批
      regularPrice:
        pdesc.regular_price && typeof pdesc.regular_price.origin === 'number'
          ? fmtNumber(fenToYuan(pdesc.regular_price.origin))
          : null,
      category2: cat2.category_name || null,
      category3: cat3.category_name || null,
      shopId: shopInfo.shop_id != null ? String(shopInfo.shop_id) : null,
      shopScore:
        shopInfo.shop_score_info && shopInfo.shop_score_info.shop_score
          ? shopInfo.shop_score_info.shop_score.score
          : null,
      whiteImage: normalizeUrl(imageOf(pinfo.white_img)) || null,
      tags: (tagInfo.second_tags || [])
        .map((t) => (t && t.text && t.text.text) || null)
        .filter(Boolean),
      tagCodes: tagInfo.tag_codes || [],
      rankName: dreport.recommend_reason_text || null,
      rankType: reasonExtra.cur_rank_type || null,
      rankNo: (() => {
        if (typeof reasonExtra.cur_rank === 'number') return reasonExtra.cur_rank;
        const m = String(dreport.recommend_reason_text || '').match(/第\s*(\d+)\s*名/);
        return m ? Number(m[1]) : null;
      })(),
      inCart: !!extInfo.is_in_cart,
      productStatus: statusInfo.status ?? null,
      checkStatus: statusInfo.check_status ?? null
    };
  }

  /* ---------------- 商品详情（pack_detail） ---------------- */

  const detailCache = new Map();
  let detailTimer = null;

  function fen(v) {
    return typeof v === 'number' ? Math.round(v) / 100 : null;
  }

  /* 从 pack_detail 里递归"扒"类目字段（照千川看门狗文档）
   * 不依赖固定路径：只要键名命中 cate/cat/industry/品类，就把值收进来 */
  const CATE_KEY_RE = /cate|cat|industry|品类|fenlei/i;
  const CATE_SKIP_RE = /video|image|img|icon|url|link|title|desc|tag|count|num/i;
  const CATE_PID_RE = /^(product_?id|pid|item_?id|goods_?id|product_id_str)$/i;

  function collectCates(pack, pid) {
    const cates = {};
    function addScalar(key, val) {
      if (!CATE_KEY_RE.test(key) || CATE_SKIP_RE.test(key)) return;
      const sv = String(val == null ? '' : val).trim();
      if (!sv || sv === '0' || sv === 'null' || sv === 'undefined') return;
      if (cates[key] === undefined) cates[key] = sv;   // 同名键先到先得
    }
    function addObject(key, objOrArr) {
      if (!CATE_KEY_RE.test(key) || CATE_SKIP_RE.test(key)) return;
      const arr = Array.isArray(objOrArr) ? objOrArr.slice(0, 10) : [objOrArr];
      for (const o of arr) {
        if (!o || typeof o !== 'object') continue;
        for (const k of Object.keys(o)) {
          const v = o[k];
          if (typeof v === 'string' || typeof v === 'number') addScalar(key + '_' + k, v);
        }
      }
    }
    function walk(obj, depth) {
      if (!obj || typeof obj !== 'object' || depth > 6) return;
      for (const k of Object.keys(obj)) {
        const v = obj[k];
        if (typeof v === 'string' || typeof v === 'number') addScalar(k, v);
        else if (v && typeof v === 'object') { addObject(k, v); walk(v, depth + 1); }
      }
    }
    function fromProduct(p, depth) {
      if (!p || typeof p !== 'object' || depth > 8) return false;
      for (const k of Object.keys(p)) {
        const v = p[k];
        if (CATE_PID_RE.test(k) && String(v) === String(pid)) { walk(p, 0); return true; }
        if (v && typeof v === 'object' && fromProduct(v, pid, depth + 1)) return true;
      }
      return false;
    }
    try { fromProduct(pack, pid); } catch { /* ignore */ }
    return cates;
  }

  function normalizeDetail(d) {
    if (!d || !d.product_id) return null;
    const m = d.model || {};
    const p = m.product || {};
    const pb = p.product_base || {};
    const pl = (p.product_price || {}).price_label || {};
    const cl = (p.product_cos || {}).cos_label || {};
    const cos = cl.cos || {};
    const ps = p.product_sales || {};
    const pc = p.product_comment || {};
    const pm = p.product_match || {};
    const shop = m.shop || {};
    const sb = shop.shop_base || {};
    const sc = ((shop.shop_exper_scores || {}).shop_exper_score_label) || {};
    const promo = (m.promotion_data || {}).calculate_data || {};
    const content = (m.content_data || {}).calculate_data || {};
    const scoreOf = (o) => (o && o.score != null && Number.isFinite(Number(o.score)) ? Number(o.score) : null);

    let goodRatio = null;
    if (pc.good_ratio != null && Number.isFinite(Number(pc.good_ratio))) {
      const g = Number(pc.good_ratio);
      goodRatio = (g <= 1 ? Math.round(g * 10000) / 100 : Math.round(g * 100) / 100) + '%';
    }

    // 佣金率：pack_detail 里可能是 { origin: 15 } 对象，也可能直接是数字/百分比字符串；
    // 只取数值，拿不到就返回 null（不能把「佣金」这类标签文案当佣金率传上去）
    const cosRatioNum = toNum(
      cos.cos_ratio && typeof cos.cos_ratio.origin === 'number'
        ? cos.cos_ratio.origin
        : cos.cos_ratio
    );

    // 递归扒类目（照千川文档，不依赖固定路径）
    const cates = collectCates(d.model, d.product_id);
    const pickCate = (pats) => {
      for (const pat of pats) {
        for (const k of Object.keys(cates)) {
          if (pat.test(k)) return cates[k];
        }
      }
      return null;
    };
    const cateL1 = pickCate([/^first_cate.*name/i, /^category_?name/i, /^first_category.*name/i, /^cate_?name/i]);
    const cateL2 = pickCate([/^second_cate.*name/i, /^category2_?name/i, /^second_category.*name/i]);
    const cateL3 = pickCate([/^third_cate.*name/i, /^category3_?name/i, /^third_category.*name/i]);

    return {
      productId: String(d.product_id),
      category: cateL1,
      category2: cateL2,
      category3: cateL3,
      cates: Object.keys(cates).length ? cates : undefined,
      productName: pb.title || null,
      detailUrl: pb.detail_url || null,
      images: Array.isArray(pb.images) ? pb.images.slice(0, 20) : null,
      bigImages: Array.isArray(pb.big_imgs) ? pb.big_imgs.slice(0, 60) : null,
      whiteImage: pb.white_background || null,
      videoUrl: (pb.media || {}).video_url || null,
      price: fen(pl.price) != null ? String(fen(pl.price)) : null,
      regularPrice: fen(pl.old_price) != null ? String(fen(pl.old_price)) : null,
      cosRatio: fmtPercent(cosRatioNum),
      cosRatioText: cl.cos_ratio_text || null,
      cosType: typeof cl.cos_type === 'number' ? cl.cos_type : null,
      cosFee: fen(cos.cos_fee) != null ? String(fen(cos.cos_fee)) : null,
      soldCount: Number.isFinite(Number(ps.total_sales)) ? Number(ps.total_sales) : null,
      goodRatio,
      cooperAuthorNum: Number.isFinite(Number(pm.author_num)) ? Number(pm.author_num) : null,
      shop: sb.shop_name || null,
      shopId: shop.shop_id != null ? String(shop.shop_id) : null,
      shopScores: {
        experScore: scoreOf(sc.exper_score),
        goodsScore: scoreOf(sc.goods_score),
        logisticsScore: scoreOf(sc.logistics_score),
        serviceScore: scoreOf(sc.service_score)
      },
      sales30dAmount: fen(promo.sales_amount),
      pv30d: Number.isFinite(Number(promo.pv)) ? Number(promo.pv) : null,
      matchNum: Number.isFinite(Number(promo.match_num)) ? Number(promo.match_num) : null,
      orderConversionRate: typeof promo.order_conversion_rate === 'number' ? promo.order_conversion_rate : null,
      channelData: content && Object.keys(content).length
        ? {
            live: {
              sales: content.live_sales,
              amount: fen(content.live_sales_amount),
              contentNum: content.live_count,
              conversionRate: content.live_order_conversion_rate,
              pv: content.live_pv
            },
            video: {
              sales: content.video_sales,
              amount: fen(content.video_sales_amount),
              contentNum: content.video_count,
              conversionRate: content.video_order_conversion_rate,
              pv: content.video_pv
            },
            imageText: {
              sales: content.image_text_sales,
              amount: fen(content.image_text_sales_amount),
              contentNum: content.image_text_count,
              conversionRate: content.image_text_order_conversion_rate,
              pv: content.image_text_pv
            },
            bindShop: {
              sales: content.bind_shop_sales,
              amount: fen(content.bind_shop_sales_amount),
              conversionRate: content.bind_shop_order_conversion_rate,
              pv: content.bind_shop_pv
            }
          }
        : null,
      privileges:
        p.product_privilege &&
        p.product_privilege.privilege_info_label &&
        Array.isArray(p.product_privilege.privilege_info_label.privilege_info_detail)
          ? p.product_privilege.privilege_info_label.privilege_info_detail.map((x) => ({
              id: x.tag_id,
              title: x.title,
              content: x.content
            }))
          : null,
      sampleRules:
        p.product_kol_info && p.product_kol_info.kol_info && Array.isArray(p.product_kol_info.kol_info.sample_rule_list)
          ? p.product_kol_info.kol_info.sample_rule_list.map((x) => ({ text: x.decision_text, support: x.support }))
          : null,
      riskTips:
        p.product_risk_tip && Array.isArray(p.product_risk_tip.risk_tip)
          ? p.product_risk_tip.risk_tip.map((x) => ({ text: x.tip_content, type: x.risk_type }))
          : null,
      recReason:
        p.product_rec_reason && p.product_rec_reason.recommend_info
          ? p.product_rec_reason.recommend_info.text || null
          : null,
      series: Array.isArray((m.promotion_data || {}).calculate_data_list)
        ? m.promotion_data.calculate_data_list.map((x) => ({
            date: x.calculate_time,
            sales: x.sales,
            pv: x.pv,
            amount: fen(x.sales_amount)
          }))
        : null,
      channelStat: pickChannelStat(m),
      raw: { product: p, shop: shop }
    };
  }

  /* 销售渠道 / 达人带货方式：pack_detail.promotion_data.stat_data.promotion_stat_data_list */
  function pickChannelStat(m) {
    try {
      const stat = ((m || {}).promotion_data || {}).stat_data || {};
      const list = stat.promotion_stat_data_list;
      if (!Array.isArray(list) || !list.length) return null;

      const pick = (title) => {
        const it = list.find((x) => x && String(x.title || '').indexOf(title) !== -1);
        return (it && it.stat_data) || null;
      };
      const toMap = (obj) => {
        const out = {};
        const arr = (obj && obj.stat_list) || [];
        for (const x of arr) {
          if (!x) continue;
          const v = Number(x.value);
          if (Number.isFinite(v)) out[String(x.key)] = v;
        }
        return out;
      };

      const ch = pick('销售渠道');
      const way = pick('达人带货方式');
      const amt = toMap(ch && ch.sales_amount);
      const qty = toMap(ch && ch.sales);
      const wayAmt = toMap((way && way.sales_amount) || (way && way.sales));
      const wayQty = toMap(way && way.sales);

      const out = {
        talentSalesRatio: amt['达人带货'] != null ? amt['达人带货'] : null,
        selfSalesRatio: amt['商家自卖'] != null ? amt['商家自卖'] : null,
        talentQtyRatio: qty['达人带货'] != null ? qty['达人带货'] : null,
        selfQtyRatio: qty['商家自卖'] != null ? qty['商家自卖'] : null,
        liveSalesRatio: wayAmt['直播'] != null ? wayAmt['直播'] : null,
        videoSalesRatio: wayAmt['视频'] != null ? wayAmt['视频'] : null,
        imageTextSalesRatio: wayAmt['图文'] != null ? wayAmt['图文'] : null,
        showcaseSalesRatio: wayAmt['橱窗'] != null ? wayAmt['橱窗'] : null,
        liveQtyRatio: wayQty['直播'] != null ? wayQty['直播'] : null,
        videoQtyRatio: wayQty['视频'] != null ? wayQty['视频'] : null
      };
      const has = Object.keys(out).some((k) => out[k] != null);
      return has ? out : null;
    } catch (e) {
      return null;
    }
  }

  function mergeDetail(item) {
    const old = detailCache.get(item.productId) || { productId: item.productId };
    for (const k of Object.keys(item)) {
      const v = item[k];
      if (v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
      if (k === 'shopScores' && v && Object.values(v).every((x) => x == null)) continue;
      old[k] = v;
    }
    detailCache.set(item.productId, old);
  }

  async function flushDetails() {
    if (!(state.auth && state.auth.loggedIn)) return; // 未登录先留着
    if (!detailCache.size) return;
    const items = [...detailCache.values()].map((it) => {
      // 兜底商品名：后端「没有名字不入库」，详情包偶尔缺 title 会整条被跳过
      if (!it.productName) {
        const e = state.index.get(it.productId);
        const t = (e && e.item && e.item.productName) ||
          (state.currentDetail && state.currentDetail.productId === it.productId && state.currentDetail.productName) ||
          '';
        if (t) it.productName = t;
      }
      return it;
    });
    detailCache.clear();

    // 违规达人过滤：命中的达人视频不入库（违规词暂不过滤）
    try {
      const names = [];
      const seen = new Set();
      for (const it of items) {
        for (const v of it.videos || []) {
          const a = String((v && v.author) || '').trim();
          if (a && !bannedAuthor[a] && !seen.has(a)) {
            seen.add(a);
            names.push(a);
          }
        }
      }
      const hitSet = new Set();
      for (let i = 0; i < names.length; i += 50) {
        const data = await bg('CHECK_INFLUENCER_BANNED', { names: names.slice(i, i + 50) });
        for (const n of (data && data.banned) || []) {
          hitSet.add(String(n));
          bannedAuthor[n] = 1;
        }
      }
      if (hitSet.size) {
        let dropped = 0;
        for (const it of items) {
          if (!Array.isArray(it.videos)) continue;
          const before = it.videos.length;
          it.videos = it.videos.filter((v) => !hitSet.has(String((v && v.author) || '').trim()));
          dropped += before - it.videos.length;
        }
        if (dropped) console.log('[抖包选品] 采集过滤：跳过违规达人视频', dropped, '条');
      }
    } catch (err) {
      console.warn('[抖包选品] 违规达人校验失败，本次不过滤', err.message);
    }

    const keys = items.length ? Object.keys(items[0]) : [];
    try {
      const data = await bg('PUSH_POOL_DETAIL', { items });
      console.log('[抖包选品] 详情入池', data, '字段数', keys.length,
        '含渠道数据', items.some((x) => x && x.channelData));
    } catch (err) {
      console.warn('[抖包选品] 详情入池失败', err.message);
      // 失败重试一次（网络抖动/后端重启）
      setTimeout(async () => {
        try {
          const d2 = await bg('PUSH_POOL_DETAIL', { items });
          console.log('[抖包选品] 详情入池重试成功', d2);
        } catch (e2) {
          console.warn('[抖包选品] 详情入池重试仍失败', e2.message);
          for (const it of items) if (!detailCache.has(it.productId)) detailCache.set(it.productId, it);
        }
      }, 4000);
    }
  }

  function queueDetail(d) {
    const item = normalizeDetail(d);
    if (!item) return;
    if (debugOn()) {
      console.log(
        '[抖包选品·调试] 详情 pack_detail', item.productId,
        '| 一级=', item.category || '(空)',
        '二级=', item.category2 || '(空)',
        '三级=', item.category3 || '(空)',
        '| 原始类目键:', item.cates || '(无)'
      );
    }
    mergeDetail(item);

    // 面板顶部的详情卡片单独维护，避免被 flushDetails 清空缓存后覆盖成半截数据
    if (!state.currentDetail || state.currentDetail.productId !== item.productId) {
      state.currentDetail = { productId: item.productId };
    }
    for (const k of Object.keys(item)) {
      const v = item[k];
      if (v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
      if (k === 'shopScores' && v && Object.values(v).every((x) => x == null)) continue;
      state.currentDetail[k] = v;
    }

    const entry = state.index.get(item.productId);
    if (entry) {
      if (item.price) entry.item.price = item.price;
      if (item.regularPrice) entry.item.regularPrice = item.regularPrice;
      if (item.cosRatio) entry.item.cosRatio = item.cosRatio;
      if (item.cosRatioText) entry.item.cosRatioText = item.cosRatioText;
      if (item.shop) entry.item.shop = item.shop;
      if (item.soldCount) entry.item.monthSale = fmtCount(item.soldCount);
    }
    renderPanel();
    loadMaterials();
    mountPageActions();
    mountTitleMarks();

    clearTimeout(detailTimer);
    detailTimer = setTimeout(flushDetails, 900);
  }

  /* ---------------- 带货视频：接收主世界（bridge）解析出的 vid ---------------- */

  /* ---------------- 百应「带货内容」卡片：多选 / 添加素材 / 高危打标 ---------------- */
  state.cardVideos = {}; // vid -> video（bridge 提供，含 author/title/publishTime）
  const cardSel = new Set(); // 已勾选视频（默认全选）
  const cardSkip = new Set(); // `${商品ID}|${vid}`：用户手动取消 / 已补过，不再默认勾选
  let cardPid = ''; // 当前选择所属商品，切换商品时整体重置
  const skipKey = (pid, vid) => (pid || '') + '|' + vid;
  const curCardPid = () => (state.currentDetail && state.currentDetail.productId) || cardPid;
  const bannedAuthor = {};
  const authorChecking = {};
  let cardRefreshScheduled = false;
  let cardBatchBusy = false; // 批量补素材进行中，避免重复提交

  function cardOfVid(vid) {
    try {
      const a = document.querySelector('a.dbxh-video-link[data-vid="' + vid + '"]');
      if (!a) return null;
      let el = a;
      for (let i = 0; i < 9 && el; i++) {
        if (String(el.className || '').indexOf('contentCard') > -1) return el;
        el = el.parentElement;
      }
    } catch (e) {
      /* ignore */
    }
    return null;
  }

  function scheduleCardRefresh() {
    if (cardRefreshScheduled) return;
    cardRefreshScheduled = true;
    setTimeout(() => {
      cardRefreshScheduled = false;
      applyCardControls();
    }, 400);
  }

  // 换商品（或离开详情页）时清空勾选，避免把上一个商品的视频补到当前商品
  function syncCardScope(pid) {
    if (pid === cardPid) return;
    cardPid = pid;
    cardSel.clear();
    document.querySelectorAll('.dbxh-card-check').forEach((h) => {
      const cb = h.shadowRoot && h.shadowRoot.querySelector('input');
      if (cb) cb.checked = false;
    });
  }

  // 勾选/取消某条视频的选择框（卡片未渲染时只改状态）
  function setCardChecked(vid, checked) {
    if (!vid) return;
    const key = skipKey(curCardPid(), vid);
    if (checked) {
      cardSel.add(vid);
      cardSkip.delete(key);
    } else {
      cardSel.delete(vid);
      cardSkip.add(key);
    }
    const chk = document.querySelector('.dbxh-card-check[data-vid="' + vid + '"]');
    const cb = chk && chk.shadowRoot && chk.shadowRoot.querySelector('input');
    if (cb && cb.checked !== checked) cb.checked = checked;
  }

  function checkCardAuthors(names) {
    names.forEach((n) => (authorChecking[n] = 1));
    bg('CHECK_INFLUENCER_BANNED', { names }).then((data) => {
      names.forEach((n) => delete authorChecking[n]);
      const hit = (data && data.banned) || [];
      if (!hit.length) return;
      hit.forEach((n) => (bannedAuthor[n] = 1));
      decorateBannedAuthors();
    }).catch(() => names.forEach((n) => delete authorChecking[n]));
  }

  function decorateBannedAuthors() {
    const names = Object.keys(bannedAuthor);
    if (!names.length) return;
    try {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
      let node;
      while ((node = walker.nextNode())) {
        const t = (node.textContent || '').trim();
        if (!t || !bannedAuthor[t]) continue;
        const el = node.parentElement;
        if (!el || el.querySelector('.dbxh-banned-host')) continue;
        const next = el.nextElementSibling;
        if (next && next.classList && next.classList.contains('dbxh-banned-host')) continue;
        const host = document.createElement('span');
        host.className = 'dbxh-banned-host';
        host.style.cssText = 'display:inline-block;vertical-align:middle;margin-left:4px;line-height:0;';
        const sr = host.attachShadow({ mode: 'open' });
        sr.innerHTML =
          '<style>:host{all:initial}.tag{display:inline-block;font:600 11px/18px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;' +
          'color:#fff;background:#f53f3f;border-radius:9px;padding:0 7px;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.15)}</style>' +
          '<span class="tag">高危达人</span>';
        try {
          el.insertAdjacentElement('afterend', host);
        } catch (e) {
          /* ignore */
        }
      }
    } catch (e) {
      /* ignore */
    }
  }

  function applyCardControls() {
    const videos = Object.values(state.cardVideos || {});
    if (!videos.length) return;
    const curPid = (state.currentDetail && state.currentDetail.productId) || '';
    syncCardScope(curPid);
    const needAuthors = [];
    videos.forEach((v, vIdx) => {
      if (!v || !v.vid) return;
      const card = cardOfVid(v.vid);
      if (!card) return;

      // 默认全选：当前商品下未被手动取消、也没补过的视频自动勾上
      if (!cardSkip.has(skipKey(curPid, v.vid)) && (!v._pid || v._pid === curPid)) cardSel.add(v.vid);

      // ① 选择框（卡片最前）
      if (!card.querySelector('.dbxh-card-check')) {
        const host = document.createElement('span');
        host.className = 'dbxh-card-check';
        host.setAttribute('data-vid', v.vid);
        host.style.cssText = 'position:absolute;top:8px;left:8px;z-index:5;line-height:0;';
        const sr = host.attachShadow({ mode: 'open' });
        sr.innerHTML =
          '<style>:host{all:initial}label{display:flex;align-items:center;justify-content:center;width:20px;height:20px;' +
          'background:#fff;border-radius:4px;box-shadow:0 1px 4px rgba(0,0,0,.2);cursor:pointer}' +
          'input{width:14px;height:14px;accent-color:#FF3D6E;cursor:pointer;margin:0}</style>' +
          '<label><input type="checkbox" /></label>';
        const cb = sr.querySelector('input');
        cb.checked = cardSel.has(v.vid);
        cb.addEventListener('change', () => {
          setCardChecked(v.vid, cb.checked);
          renderPanel();
          ensureCardBatchButton();
        });
        try {
          const cs = getComputedStyle(card);
          if (cs.position === 'static') card.style.position = 'relative';
          card.appendChild(host);
        } catch (e) {
          /* ignore */
        }
      }

      // ② 添加素材按钮（按钮行末尾，紧跟抖音）
      if (!card.querySelector('.dbxh-card-add')) {
        const link = card.querySelector('a.dbxh-video-link');
        const row = link ? link.parentElement : null;
        if (row) {
          const host = document.createElement('span');
          host.className = 'dbxh-card-add';
          host.setAttribute('data-vid', v.vid);
          host.style.cssText = 'display:inline-block;vertical-align:middle;margin-left:6px;line-height:0;';
          const sr = host.attachShadow({ mode: 'open' });
          sr.innerHTML =
            '<style>:host{all:initial}' +
            'button{font:600 12px/26px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1966FF;' +
            'background:#f2f6ff;border:1px solid #bcd2ff;border-radius:6px;padding:0 10px;cursor:pointer;white-space:nowrap}' +
            'button:hover{background:#e6efff}button:disabled{cursor:default;opacity:.7}' +
            'button.done{color:#00a870;background:#e8fff3;border-color:#a8e6c9;opacity:1}' +
            'button.fail{color:#f53f3f;background:#ffeceb;border-color:#ffc9c6;opacity:1}</style>' +
            '<button>＋ 添加素材</button>';
          const btn = sr.querySelector('button');
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (btn.classList.contains('done')) return;
            btn.textContent = '检查尺寸…';
            btn.disabled = true;
            window.__dbxhProbe.checkVideo(v).then((r) => {
              if (r && r.state === 'bad') {
                btn.textContent = window.__dbxhProbe.label(r);
                btn.title = r.reason;
                btn.classList.add('fail');
                return; // 不合规：保持禁用，不进素材库
              }
              btn.textContent = '添加中…';
              bg('ADD_VIDEO_MATERIAL', { productId: state.currentDetail.productId, video: v })
                .then(() => {
                  btn.textContent = '✓ 已添加';
                  btn.classList.add('done');
                  // 已补过 → 取消勾选并记入跳过，避免批量补素材重复提交
                  setCardChecked(v.vid, false);
                  ensureCardBatchButton();
                })
                .catch((err) => {
                  const msg = (err && err.message) || '';
                  if (/不合规|已被千川拒收|作品不可用/.test(msg)) {
                    btn.textContent = '不合规';
                    btn.title = msg;
                    btn.classList.add('fail');
                    btn.disabled = true;
                    return;
                  }
                  btn.textContent = '失败';
                  btn.classList.add('fail');
                  btn.disabled = false;
                  console.warn('[抖包选品] 添加素材失败', msg);
                });
            });
          });
          try {
            row.appendChild(host);
          } catch (e) {
            /* ignore */
          }
        }
      }

      // ③ 下载素材（服务端解析原画直链 → 浏览器下载）
      if (!card.querySelector('.dbxh-card-dl')) {
        const link2 = card.querySelector('a.dbxh-video-link');
        const row2 = link2 ? link2.parentElement : null;
        if (row2) {
          const dhost = document.createElement('span');
          dhost.className = 'dbxh-card-dl';
          dhost.setAttribute('data-vid', v.vid);
          dhost.style.cssText = 'display:inline-block;vertical-align:middle;margin-left:6px;line-height:0;';
          const dsr = dhost.attachShadow({ mode: 'open' });
          dsr.innerHTML =
            '<style>:host{all:initial}' +
            'button{font:600 12px/26px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#7a5af8;' +
            'background:#f5f3ff;border:1px solid #d4c8ff;border-radius:6px;padding:0 10px;cursor:pointer;white-space:nowrap}' +
            'button:hover{background:#ede9ff}button:disabled{cursor:default;opacity:.7}' +
            'button.done{color:#00a870;background:#e8fff3;border-color:#a8e6c9;opacity:1}' +
            'button.fail{color:#f53f3f;background:#ffeceb;border-color:#ffc9c6;opacity:1}</style>' +
            '<button>↓ 下载</button>';
          const dbtn = dsr.querySelector('button');
          dbtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (dbtn.classList.contains('done') || dbtn.disabled) return;
            dbtn.textContent = '解析中…';
            dbtn.disabled = true;
            const share = 'https://www.douyin.com/video/' + v.vid;
            bg('PARSE_VIDEO', { url: share })
              .then((data) => {
                if (!data || !data.url) throw new Error('未拿到下载地址');
                return bg('DOWNLOAD_URL', {
                  url: data.url,
                  vid: v.vid,
                  productId: (state.currentDetail && state.currentDetail.productId) || '',
                  seq: vIdx + 1,
                  filename: data.title || v.title || v.vid
                });
              })
              .then(() => {
                dbtn.textContent = '✓ 已下载';
                dbtn.classList.add('done');
              })
              .catch((err) => {
                const reason = (err && err.message) || '下载失败';
                dbtn.textContent = '下载失败';
                dbtn.title = String(reason).slice(0, 120);
                dbtn.classList.add('fail');
                dbtn.disabled = false;
                console.warn('[抖包选品] 下载素材失败', reason);
              });
          });
          try {
            row2.appendChild(dhost);
          } catch (e) {
            /* ignore */
          }
        }
      }

      // ④ 高危判定
      if (v.author && !bannedAuthor[v.author] && !authorChecking[v.author]) needAuthors.push(v.author);
    });
    if (needAuthors.length) checkCardAuthors(Array.from(new Set(needAuthors)));
    decorateBannedAuthors();
    ensureCardBatchButton();
  }

  // 页面异步渲染 → 定时补装（有视频数据时才跑）
  setInterval(() => {
    if (Object.keys(state.cardVideos || {}).length) {
      applyCardControls();
      ensureCardBatchButton();
    }
  }, 2000);

  function onVideos(items) {
    if (!Array.isArray(items) || !items.length) return;
    const d = state.currentDetail;
    const pid = d && d.productId;
    if (!pid) return;
    if (!d.videos) d.videos = [];
    const known = new Set(d.videos.map((x) => x.vid));
    let changed = false;
    for (const v of items) {
      if (!v || !v.vid) continue;
      v._pid = pid; // 标记所属商品：换商品后不参与默认全选
      state.cardVideos[v.vid] = v; // 带货内容卡片用
      if (known.has(v.vid)) continue;
      d.videos.push(v);
      known.add(v.vid);
      changed = true;
    }
    scheduleCardRefresh();
    if (!changed) return;
    const entry = detailCache.get(pid);
    if (entry) entry.videos = d.videos;
    else detailCache.set(pid, { productId: pid, videos: d.videos });
    clearTimeout(detailTimer);
    detailTimer = setTimeout(flushDetails, 900);
  }

  /* ---------------- 公共商品池：自动入池 ---------------- */

  function queuePool(entry) {
    if (entry.pooled) return;
    if (pool.queue.has(entry.item.productId)) return;
    pool.queue.set(entry.item.productId, entry);
    clearTimeout(pool.timer);
    pool.timer = setTimeout(flushPool, 2200);
  }

  async function flushPool() {
    if (pool.pushing) {
      clearTimeout(pool.timer);
      pool.timer = setTimeout(flushPool, 2500);
      return;
    }
    if (!(state.auth && state.auth.loggedIn)) return; // 未登录先攒着，登录后自动补推
    if (!pool.queue.size) return;

    const entries = [...pool.queue.values()].slice(0, 20);
    for (const e of entries) pool.queue.delete(e.item.productId);

    pool.pushing = true;
    renderPanel();
    try {
      const data = await bg('PUSH_POOL', { items: entries.map((e) => e.item) });
      pool.done += (data.inserted || 0) + (data.updated || 0);
      pool.error = '';
      entries.forEach((e) => {
        e.pooled = true;
      });
    } catch (err) {
      pool.failed += entries.length;
      pool.error = err.message;
    } finally {
      pool.pushing = false;
      renderPanel();
      if (pool.queue.size) {
        clearTimeout(pool.timer);
        pool.timer = setTimeout(flushPool, 2500);
      }
    }
  }

  /* ---------------- 与后台通信 ---------------- */

  function bgOnce(type, payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type, payload }, (res) => {
          if (chrome.runtime.lastError) {
            resolve({ __err: chrome.runtime.lastError.message || '插件后台异常' });
            return;
          }
          resolve(res);
        });
      } catch (e) {
        resolve({ __err: String((e && e.message) || e) });
      }
    });
  }

  async function bg(type, payload) {
    let res = await bgOnce(type, payload);
    // 后台冷启动/端口抖动时会拿到空响应，重试一次
    if (!res || (res && res.__err && /Could not establish connection|message port closed/i.test(res.__err))) {
      await new Promise((r) => setTimeout(r, 500));
      res = await bgOnce(type, payload);
    }
    if (!res) throw new Error('插件后台未启动：请到 chrome://extensions 看该扩展的「Service Worker」是否显示「正在运行」；若扩展是从网络盘/云盘加载的，请换到本地磁盘');
    if (res.__err) throw new Error(res.__err);
    if (!res.ok) throw new Error(res.error || '操作失败');
    return res.data;
  }

  /* ---------------- UI 容器 ---------------- */

  let shadow = null;
  let panelEl = null;
  let btnLayer = null;

  /* ---- 面板拖动：按住标题栏拖动，位置存本地 ---- */
  const PANEL_POS_KEY = 'dbxh.panelPos';
  const PANEL_OPEN_KEY = 'dbxh.panelOpen';
  let suppressClickUntil = 0;
  let posRestored = false;

  function readPanelOpen() {
    try {
      const v = localStorage.getItem(PANEL_OPEN_KEY);
      if (v === '0') return false;
      if (v === '1') return true;
    } catch (e) {
      /* ignore */
    }
    return true;
  }

  function savePanelOpen(open) {
    try {
      localStorage.setItem(PANEL_OPEN_KEY, open ? '1' : '0');
    } catch (e) {
      /* ignore */
    }
  }

  // 展开后别把面板挤出可视区（折叠时是左上角定位的小图标，展开后尺寸变大）
  function keepPanelInView() {
    if (!panelEl || !panelEl.style.left) return;
    const r = panelEl.getBoundingClientRect();
    const maxLeft = Math.max(0, window.innerWidth - r.width - 8);
    const maxTop = Math.max(0, window.innerHeight - r.height - 8);
    if (r.left > maxLeft || r.top > maxTop) {
      const left = Math.min(r.left, maxLeft);
      const top = Math.min(r.top, maxTop);
      panelEl.style.left = Math.round(left) + 'px';
      panelEl.style.top = Math.round(top) + 'px';
      try {
        localStorage.setItem(PANEL_POS_KEY, JSON.stringify({ left: Math.round(left), top: Math.round(top) }));
      } catch (e) {
        /* ignore */
      }
    }
  }

  function setPanelOpen(open) {
    const wasOpen = state.panelOpen;
    state.panelOpen = !!open;
    savePanelOpen(state.panelOpen);
    if (!state.panelOpen && wasOpen && panelEl) {
      // 收起时把小图标贴到右侧，只保留当前纵向位置，避免停在页面中间
      try {
        const r = panelEl.getBoundingClientRect();
        const top = Math.min(Math.max(0, r.top), Math.max(0, window.innerHeight - 54));
        localStorage.setItem(PANEL_POS_KEY, JSON.stringify({ left: collapsedLeft(), top: Math.round(top) }));
      } catch (e) {
        /* ignore */
      }
    }
    renderPanel();
    if (state.panelOpen) requestAnimationFrame(keepPanelInView);
  }

  function collapsedLeft() {
    return Math.max(0, window.innerWidth - 62);
  }

  // 折叠状态下始终贴右边，纵向沿用缓存位置
  function applyCollapsedPos() {
    if (!panelEl || state.panelOpen) return;
    const saved = readPanelPos();
    const top = saved ? saved.top : panelEl.getBoundingClientRect().top;
    const maxTop = Math.max(0, window.innerHeight - 54);
    panelEl.style.left = collapsedLeft() + 'px';
    panelEl.style.top = Math.round(Math.min(Math.max(0, top), maxTop)) + 'px';
    panelEl.style.right = 'auto';
    panelEl.style.bottom = 'auto';
  }

  function readPanelPos() {
    try {
      const p = JSON.parse(localStorage.getItem(PANEL_POS_KEY) || 'null');
      if (p && typeof p.left === 'number' && typeof p.top === 'number') return p;
    } catch (e) {
      /* ignore */
    }
    return null;
  }

  function applyPanelPos(el) {
    if (!el) return;
    const p = readPanelPos();
    if (!p) return;
    const maxL = Math.max(0, window.innerWidth - 120);
    const maxT = Math.max(0, window.innerHeight - 48);
    el.style.left = Math.min(Math.max(0, p.left), maxL) + 'px';
    el.style.top = Math.min(Math.max(0, p.top), maxT) + 'px';
    el.style.right = 'auto';
    el.style.bottom = 'auto';
    posRestored = true;
  }

  function makePanelDraggable(el) {
    el.addEventListener(
      'mousedown',
      (e) => {
        if (e.button !== 0) return;
        const t = e.target;
        const header = t && t.closest ? t.closest('header') : null;
        if (!header) return;
        if (t.closest('button,a,input,label,select,.group-pick')) return; // 标题栏里的控件不触发拖动

        const rect = el.getBoundingClientRect();
        const offX = e.clientX - rect.left;
        const offY = e.clientY - rect.top;
        let moved = false;

        el.style.left = rect.left + 'px';
        el.style.top = rect.top + 'px';
        el.style.right = 'auto';
        el.style.bottom = 'auto';
        el.classList.add('dragging');

        const onMove = (ev) => {
          if (Math.abs(ev.clientX - e.clientX) + Math.abs(ev.clientY - e.clientY) > 3) moved = true;
          const w = el.offsetWidth || 420;
          let x = ev.clientX - offX;
          let y = ev.clientY - offY;
          if (!state.panelOpen) x = collapsedLeft(); // 折叠时只允许上下拖动，横向固定贴右
          x = Math.min(Math.max(0, x), Math.max(0, window.innerWidth - Math.min(w, 200)));
          y = Math.min(Math.max(0, y), Math.max(0, window.innerHeight - 40));
          el.style.left = Math.round(x) + 'px';
          el.style.top = Math.round(y) + 'px';
        };

        const onUp = () => {
          document.removeEventListener('mousemove', onMove, true);
          document.removeEventListener('mouseup', onUp, true);
          el.classList.remove('dragging');
          if (moved) {
            suppressClickUntil = Date.now() + 350; // 拖动结束别触发「收起」
            try {
              const r2 = el.getBoundingClientRect();
              localStorage.setItem(
                PANEL_POS_KEY,
                JSON.stringify({ left: Math.round(r2.left), top: Math.round(r2.top) })
              );
            } catch (e2) {
              /* ignore */
            }
          }
        };

        document.addEventListener('mousemove', onMove, true);
        document.addEventListener('mouseup', onUp, true);
        e.preventDefault();
      },
      true
    );

    // 窗口变小后把面板拉回可视区
    window.addEventListener('resize', () => {
      if (panelEl && !state.panelOpen) {
        applyCollapsedPos();
        return;
      }
      const r3 = el.getBoundingClientRect();
      if (r3.left > window.innerWidth - 80 || r3.top > window.innerHeight - 40) applyPanelPos(el);
    });
  }

  function ensureUI() {
    if (shadow) return;
    const host = document.createElement('div');
    host.id = 'dbxh-root';
    host.style.cssText =
      'all:initial;position:absolute;top:0;left:0;width:0;height:0;overflow:visible;z-index:2147483001;';
    (document.body || document.documentElement).appendChild(host);
    shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      * { box-sizing: border-box; }
      .panel {
        position: fixed; right: 16px; bottom: 16px;
        width: 44vw; min-width: 420px; max-width: 700px;
        z-index: 2147483002;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
        font-size: 13px; color: #1f2329; background: #fff; border-radius: 12px;
        box-shadow: 0 8px 32px rgba(0,0,0,.18), 0 0 0 1px rgba(0,0,0,.05);
        overflow: hidden; display: flex; flex-direction: column; max-height: 84vh;
      }
      .panel.collapsed {
        width: auto; min-width: 0; max-width: none; max-height: none;
        border-radius: 50%; overflow: visible;
        box-shadow: 0 6px 20px rgba(0,0,0,.22), 0 0 0 1px rgba(0,0,0,.06);
      }
      .panel.collapsed .body { display: none; }
      .panel.collapsed header {
        width: 46px; height: 46px; padding: 0; border-radius: 50%;
        justify-content: center; gap: 0;
      }
      .panel.collapsed header .ttl,
      .panel.collapsed header .group-pick,
      .panel.collapsed header .chev { display: none; }
      .panel.collapsed header .logo { width: 24px; height: 24px; font-size: 13px; }
      .panel.collapsed header .cnt {
        position: absolute; top: -4px; right: -4px; min-width: 18px; padding: 0 5px;
        background: #1f2329; color: #fff; border: 1.5px solid #fff;
        line-height: 16px; text-align: center; font-weight: 600;
      }
      .panel.dragging, .panel.dragging header { cursor: grabbing; }
      .panel.dragging { opacity: .96; }
      header {
        position: relative;
        display: flex; align-items: center; gap: 8px; padding: 10px 14px;
        background: linear-gradient(135deg,#FF7A3D,#FF2D5E); color: #fff; cursor: move;
        user-select: none; flex: none;
      }
      header .logo { width: 20px; height: 20px; border-radius: 5px; background: rgba(255,255,255,.25);
        display:flex; align-items:center; justify-content:center; font-size: 12px; }
      header .ttl { font-weight: 600; font-size: 13px; flex: 1; }
      header .cnt { background: rgba(255,255,255,.25); border-radius: 9px; padding: 1px 7px; font-size: 11px; }
      header .chev { font-size: 12px; opacity: .85; }
      .body { padding: 10px 14px 12px; display: flex; flex-direction: column; gap: 8px; overflow: hidden; }
      .row { display: flex; align-items: center; gap: 8px; }
      .muted { color: #8a919f; font-size: 12px; }
      .grow { flex: 1; }
      /* 标题栏右侧的分组选择 */
      header .group-pick {
        flex: none; display: inline-flex; align-items: center; gap: 4px;
        height: 24px; padding: 0 6px 0 8px; border-radius: 12px;
        background: rgba(255,255,255,.18); border: 1px solid rgba(255,255,255,.35);
      }
      header .group-pick .gp-label { font-size: 11px; opacity: .9; white-space: nowrap; }
      header .group-pick select {
        -webkit-appearance: none; appearance: none; border: 0; outline: none;
        background: transparent; color: #fff; cursor: pointer;
        font-family: inherit; font-size: 11px; font-weight: 600; line-height: 22px;
        max-width: 118px; padding: 0 14px 0 0;
        background-image: url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='8' height='5' viewBox='0 0 8 5'%3E%3Cpath fill='%23ffffff' d='M0 0h8L4 5z'/%3E%3C/svg%3E");
        background-repeat: no-repeat; background-position: right 1px center; background-size: 7px 4px;
      }
      header .group-pick select:disabled { opacity: .55; cursor: default; }
      header .group-pick select option { color: #1f2329; background: #fff; font-weight: 400; }
      .pill { font-size: 11px; padding: 2px 8px; border-radius: 10px; background: #f2f3f5; color: #4e5969; }
      .pill.ok { background: #e8fff3; color: #00a870; }
      .pill.bad { background: #ffeceb; color: #f53f3f; }
      button {
        font-family: inherit; font-size: 12px; border: 1px solid #e5e6eb; background: #fff; color: #1f2329;
        border-radius: 6px; padding: 4px 10px; cursor: pointer; line-height: 18px;
      }
      button:hover { border-color: #c9cdd4; background: #f7f8fa; }
      button:disabled { opacity: .5; cursor: not-allowed; }
      button.primary { background: ${PRIMARY}; border-color: ${PRIMARY}; color: #fff; font-weight: 600; }
      button.primary:hover { filter: brightness(1.05); background: ${PRIMARY}; }
      button.link { border: none; background: none; color: ${PRIMARY}; padding: 0 2px; }
      .list { overflow: auto; max-height: 58vh; border: 1px solid #f0f1f3; border-radius: 8px; }
      .item { display: flex; gap: 10px; padding: 10px 12px; border-bottom: 1px solid #f5f6f7; align-items: flex-start; }
      .item:hover { background: #fafbfc; }
      .item:last-child { border-bottom: none; }
      .item input[type="checkbox"] {
        flex: none; width: 16px; height: 16px; margin: 3px 0 0; padding: 0;
        accent-color: ${PRIMARY}; cursor: pointer;
      }
      .item img { width: 48px; height: 48px; border-radius: 6px; object-fit: cover; background: #f2f3f5; flex: none; }
      .item .meta { flex: 1; min-width: 0; }
      .item .name { font-size: 13px; line-height: 18px; overflow: hidden; text-overflow: ellipsis;
        display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; word-break: break-all; }
      .item .sub { font-size: 11px; color: #8a919f; margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .item .sub .price { color: #f53f3f; font-weight: 600; font-size: 12px; }
      .item .sub .origin { color: #a9aeb8; text-decoration: line-through; margin-left: 4px; font-size: 11px; }
      .item .chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
      .item .chip {
        font-size: 10px; padding: 0 5px; border-radius: 3px; line-height: 16px;
        background: #fff1f0; color: #f53f3f; border: 1px solid #ffd8d3; white-space: nowrap;
      }
      .item .chip.rank { background: #fff7e8; color: #d46b08; border-color: #ffe3b3; }
      .detail {
        display: flex; gap: 10px; padding: 10px; border: 1px solid #eef0f2;
        border-radius: 8px; background: #fafbfc;
      }
      .detail img { width: 64px; height: 64px; border-radius: 6px; object-fit: cover; background: #f2f3f5; flex: none; }
      .detail .meta { flex: 1; min-width: 0; }
      .detail .name {
        font-size: 13px; font-weight: 600; line-height: 18px; overflow: hidden;
        display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
      }
      .detail .sub { font-size: 11px; color: #8a919f; margin-top: 4px; line-height: 16px; }
      .detail .sub .price { color: #f53f3f; font-weight: 600; font-size: 12px; }
      .detail .sub .origin { color: #a9aeb8; text-decoration: line-through; margin-left: 4px; }
      .detail .hint { font-size: 11px; color: #a9aeb8; margin-top: 5px; }
      .materials { border: 1px solid #eef0f2; border-radius: 8px; padding: 8px 10px; }
      .materials .mhead {
        display: flex; justify-content: space-between; align-items: center;
        font-size: 12px; font-weight: 600; margin-bottom: 7px;
      }
      .materials .mgrid {
        display: grid; grid-template-columns: repeat(6, 1fr); gap: 6px;
        max-height: 200px; overflow-y: auto;
      }
      .materials .mcell {
        position: relative; display: block; aspect-ratio: 1 / 1; border-radius: 6px;
        overflow: hidden; background: #f2f3f5;
      }
      .materials .mcell img { width: 100%; height: 100%; object-fit: cover; display: block; }
      .materials .mcell.video {
        background: #1f2329; color: #fff; display: flex; align-items: center;
        justify-content: center; font-size: 18px; text-decoration: none;
      }
      .materials .mempty { font-size: 12px; color: #8a919f; line-height: 18px; padding: 10px 2px; }
      .qrow { display: flex; gap: 6px; flex-wrap: wrap; }
      .qbtn {
        font-family: inherit; font-size: 12px; line-height: 18px; padding: 4px 11px;
        border-radius: 14px; border: 1px solid #e5e6eb; background: #fff; color: #1f2329;
        text-decoration: none; cursor: pointer; white-space: nowrap;
      }
      .qbtn:hover { border-color: #ff3d6e; color: #ff3d6e; }
      .qbtn.primary { background: #ff3d6e; border-color: #ff3d6e; color: #fff; font-weight: 600; }
      .qbtn.primary:hover { background: #ff2d5e; color: #fff; }
      .item .ops { flex: none; display: flex; flex-direction: column; align-items: flex-end; gap: 4px; }
      .item .ops .danger { color: #8a919f; font-size: 11px; padding: 0; }
      .item .ops .danger:hover { color: #f53f3f; }
      .item .tag { flex: none; font-size: 10px; padding: 1px 5px; border-radius: 4px; background: #f2f3f5; color: #86909c; margin-top: 2px; }
      .item .tag.ok { background: #e8fff3; color: #00a870; }
      .item .tag.fail { background: #ffeceb; color: #f53f3f; }
      .empty { padding: 22px 10px; text-align: center; color: #8a919f; font-size: 12px; }
      .notice { font-size: 11px; padding: 6px 8px; border-radius: 6px; line-height: 16px; }
      .notice.ok { background: #e8fff3; color: #00875a; }
      .notice.err { background: #ffeceb; color: #d93025; }
      .notice.info { background: #f2f6ff; color: #2851a3; }
      .login input {
        width: 100%; border: 1px solid #e5e6eb; border-radius: 6px; padding: 6px 8px; font-size: 12px;
        font-family: inherit; outline: none; background: #fff; color: #1f2329;
      }
      .login input:focus { border-color: ${PRIMARY}; }
      .login { display: flex; flex-direction: column; gap: 6px; padding: 8px; background: #fafbfc; border-radius: 8px; }
      .mini {
        position: absolute; z-index: 2147483000; width: 64px; padding: 3px 0; font-size: 11px;
        border-radius: 12px; background: ${PRIMARY}; color: #fff; border: none;
        box-shadow: 0 2px 8px rgba(255,61,110,.4); cursor: pointer; opacity: .92;
        font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      }
      .mini:hover { opacity: 1; }
      .mini.done { background: #00b578; box-shadow: 0 2px 8px rgba(0,181,120,.35); }
      .card-mark {
        position: absolute; display: none; box-sizing: border-box; pointer-events: none;
        border-radius: 10px; z-index: 2147482998;
      }
      .card-mark.picked { border: 2px solid #00b578; box-shadow: 0 0 0 1px rgba(0,181,120,.18); }
      .card-mark.banned { border: 2px solid #f53f3f; box-shadow: 0 0 0 1px rgba(245,63,63,.18); }
    `;
    shadow.appendChild(style);

    // 卡片按钮层（跟随文档坐标）
    btnLayer = document.createElement('div');
    btnLayer.style.cssText =
      'position:absolute;top:0;left:0;width:0;height:0;overflow:visible;pointer-events:none;';
    shadow.appendChild(btnLayer);

    panelEl = document.createElement('div');
    panelEl.className = 'panel';
    panelEl.addEventListener('click', onPanelClick);
    panelEl.addEventListener('input', onPanelInput);
    panelEl.addEventListener('change', onPanelChange);
    shadow.appendChild(panelEl);

    makePanelDraggable(panelEl);
    applyPanelPos(panelEl);
  }

  /* ---------------- 面板渲染 ---------------- */

  function authText() {
    const a = state.auth;
    if (a && a.loggedIn && a.user) return `${a.user.nickname || a.user.username}${a.user.role === 'admin' ? '（管理员）' : ''}`;
    return '';
  }

  function renderDetailBlock() {
    const d = state.currentDetail;
    if (!d) return '';
    if (!/\/merch-promoting/.test(location.pathname)) return '';
    const img = (d.images && d.images[0]) || d.whiteImage || '';
    const priceHtml = d.price
      ? `<span class="price">¥${esc(d.price)}</span>${
          d.regularPrice ? `<span class="origin">¥${esc(d.regularPrice)}</span>` : ''
        }`
      : '';
    const meta = [
      d.cosRatio ? `佣金 ${d.cosRatio}${d.cosRatioText ? `（${d.cosRatioText}）` : ''}` : '',
      d.soldCount != null ? `已售 ${fmtCount(d.soldCount)}` : '',
      d.shop ? `${d.shop}${d.shopScores && d.shopScores.experScore ? ` · 体验分${d.shopScores.experScore}` : ''}` : '',
      d.sales30dAmount != null ? `30天销售额 ¥${Math.round(d.sales30dAmount).toLocaleString()}` : '',
      d.orderConversionRate != null ? `转化率 ${(d.orderConversionRate * 100).toFixed(2)}%` : ''
    ]
      .filter(Boolean)
      .map(esc)
      .join(' · ');

    return `<div class="detail">
      <img src="${esc(img)}" alt="" data-fallback="${esc(d.whiteImage || '')}" />
      <div class="meta">
        <div class="name">${esc(d.productName || '')}</div>
        <div class="sub">${priceHtml}${priceHtml && meta ? '<span class="dot"> · </span>' : ''}${meta}</div>
        <div class="hint">当前商品详情 · 数据已同步商品池</div>
      </div>
    </div>`;
  }

  const SEARCH_SITES = [
    {
      label: '抖音',
      color: '#161823',
      // 带上商品ID，抖音页「添加素材」才能关联到当前商品
      url: (q) => {
        const pid = realProductId();
        return `https://www.douyin.com/search/${encodeURIComponent(q)}?type=video` +
          (pid ? `&product_id=${encodeURIComponent(pid)}` : '');
      }
    },
    { label: '罗盘', color: '#1966FF', url: (q) => compassRankSearchUrl(q) },
    { label: '考古家', color: '#7B4DFF', url: (q) => `https://www.kaogujia.com/search?keyword=${encodeURIComponent(q)}` },
    { label: '小红书', color: '#FF2442', url: (q) => `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(q)}` },
    { label: '快手', color: '#FF7A00', url: (q) => `https://www.kuaishou.com/search/video?searchKey=${encodeURIComponent(q)}` }
  ];

  // 考古加「找商品」直达：把商品链接（haohuo 详情页）作为 keyword 传过去
  // 实测：productList 页面收到的 keyword 就是整条链接，能精确命中该商品
  function kgjProductUrl(detailUrl, productId) {
    const d = state.currentDetail || {};
    const pid = String(productId || (d && d.productId) || '').trim();
    let link = String(detailUrl || (d && d.detailUrl) || '').trim();
    if (!/^https?:\/\//i.test(link)) link = productDetailUrl(pid);
    if (!link) return 'https://www.kaogujia.com/darenSquare/productList';
    return 'https://www.kaogujia.com/darenSquare/productList?keyword=' + encodeURIComponent(link);
  }

  // 罗盘「短视频榜」搜索直达：跳商品榜 + 自动切「短视频榜」+ 自动搜标题 + 弹店铺视频面板
  function compassRankSearchUrl(title, productId) {
    const kw = String(title || '').trim();
    const pid = String(productId || '').trim();
    // 店铺名直接从百应当前商品数据拿（不走后端接口）
    const shop = String(
      (state.currentDetail && state.currentDetail.shop) ||
      (() => { try { const e = state.index.get(pid); return e && e.item && e.item.shop; } catch { return ''; } })() ||
      ''
    ).trim();
    return (
      'https://compass.jinritemai.com/shop/chance/merchandise-product-rank?rank_type=3' +
      '&dbxh_tab=' + encodeURIComponent('短视频榜') +
      (kw ? '&dbxh_kw=' + encodeURIComponent(kw) : '') +
      (pid ? '&dbxh_pid=' + encodeURIComponent(pid) : '') +
      (shop ? '&dbxh_shop=' + encodeURIComponent(shop) : '')
    );
  }

  // 商品详情兜底链接（规格 §1.3）：页面没给 detail_url 时自己拼
  function productDetailUrl(productId) {
    const pid = String(productId || '').trim();
    if (!pid) return '';
    return (
      'https://haohuo.jinritemai.com/ecommerce/trade/detail/index.html' +
      '?id=' + encodeURIComponent(pid) +
      '&origin_type=pc_buyin_selection_decision'
    );
  }

  // 取当前商品的真实 ID（纯数字 10~20 位，排除 dom_ 兜底假 ID）
  // 优先级：详情接口 productId → 详情链接里的 id → 当前页面 URL 的 product_id
  function realProductId() {
    const isReal = (v) => {
      if (v === null || v === undefined) return false;
      // 数字类型：19 位 ID 超出 JS 安全整数，已精度失真 → 拒收（宁缺勿错，避免跳罗盘查错商品）
      if (typeof v === 'number') {
        if (!Number.isSafeInteger(v)) return false;
        return /^\d{10,20}$/.test(String(v));
      }
      return /^\d{10,20}$/.test(String(v).trim());
    };
    const candidates = [];
    if (state.currentDetail && state.currentDetail.productId) {
      candidates.push(state.currentDetail.productId);
    }
    if (state.currentDetail && state.currentDetail.detailUrl) {
      try {
        const u = new URL(state.currentDetail.detailUrl, location.href);
        candidates.push(u.searchParams.get('product_id'), u.searchParams.get('id'));
      } catch {
        /* ignore */
      }
    }
    try {
      const sp = new URLSearchParams(location.search);
      candidates.push(sp.get('product_id'), sp.get('productId'));
    } catch {
      /* ignore */
    }
    for (const c of candidates) {
      if (isReal(c)) return String(c).trim();
    }
    return '';
  }

  // 罗盘商品详情直达（规格 §1.4）：date_value = 起始,结束（秒级，顺序不能反；裸逗号不编码）
  function compassProductUrl(productId, days) {
    const pid = String(productId || '').trim();
    if (!pid) return '';
    const d = days || 7;
    const now = Date.now() / 1000;
    const start = Math.floor(now - d * 86400);
    const end = Math.floor(now - 86400);
    return (
      'https://compass.jinritemai.com/shop/chance/rank-product/detail' +
      '?product_id=' + encodeURIComponent(pid) +
      '&date_type=21' +
      '&date_value=' + start + ',' + end +
      '&from_page=%2Fshop%2Fchance%2Fproduct-rank' +
      '&dbxh_tab=' + encodeURIComponent('视频分析')
    );
  }

  function renderQuickActions() {
    const d = state.currentDetail;
    if (!d) return '';
    const entry = state.index.get(d.productId);
    const added = entry && entry.added && entry.status === 'ok';
    const q = (d.productName || '').slice(0, 30);
    const links = SEARCH_SITES.map(
      (s) =>
        `<a class="qbtn" href="${esc(s.url(q))}" target="_blank" rel="noreferrer" title="用商品标题搜索：${esc(
          q
        )}">${s.label}</a>`
    ).join('');
    return `<div class="qrow">
      <button class="qbtn primary" data-action="add-current" ${added ? 'disabled' : ''}>${
        added ? '已选品' : '选品'
      }</button>
      ${links}
    </div>`;
  }

  /* ---------------- 页面内快捷按钮（插在详情页「加选品车」那排上方） ---------------- */

  let pageAcHost = null;
  let pageAcShadow = null;
  let pageAcKey = '';

  function findPageActionRow() {
    const labels = ['加选品车', '加橱窗', '申请样品', '联系商家'];
    let first = null;
    try {
      const r = document.evaluate(
        '//*[contains(normalize-space(text()), "加选品车")]',
        document,
        null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
        null
      );
      if (r.snapshotLength) first = r.snapshotItem(0);
    } catch {
      /* ignore */
    }
    if (!first) return null;
    let cur = first;
    for (let i = 0; i < 9 && cur && cur !== document.body; i++) {
      const txt = cur.textContent || '';
      const hit = labels.filter((l) => txt.indexOf(l) !== -1).length;
      if (hit >= 2) {
        const btnCount = cur.querySelectorAll('button, a, [role="button"]').length;
        if (btnCount >= 2) return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function ensurePageActions() {
    if (pageAcHost) return;
    pageAcHost = document.createElement('div');
    pageAcHost.id = 'dbxh-page-actions';
    pageAcHost.style.cssText = 'all:initial;display:block;width:100%;flex:0 0 100%;';
    pageAcShadow = pageAcHost.attachShadow({ mode: 'open' });
    pageAcShadow.innerHTML = `<style>
      :host{all:initial}
      .row{display:flex;justify-content:flex-end;align-items:center;gap:8px;flex-wrap:wrap;
        font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;
        margin:0 0 14px;padding:0 4px}
      .qbtn{font:600 13px/20px inherit;padding:6px 14px;border-radius:16px;border:1px solid transparent;
        background:#fff;color:#fff;text-decoration:none;cursor:pointer;white-space:nowrap;
        box-shadow:0 1px 3px rgba(0,0,0,.12)}
      .qbtn:hover{filter:brightness(1.08)}
      .qbtn:disabled{opacity:.55;cursor:default;filter:none}
      .gsel{display:inline-flex;align-items:center;gap:4px;font:500 12px/20px -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;
        color:#5c6270;background:#fff;border:1px solid #e5e6eb;border-radius:14px;padding:4px 8px 4px 10px;
        box-shadow:0 1px 3px rgba(0,0,0,.08);transition:border-color .15s,box-shadow .15s}
      .gsel>span{opacity:.75}
      .gsel:hover{border-color:#c9cdd4}
      .gsel:focus-within{border-color:#FF3D6E;box-shadow:0 0 0 2px rgba(255,61,110,.12)}
      .gsel select{-webkit-appearance:none;appearance:none;font:600 12px/20px inherit;color:#1f2329;
        background:transparent;border:0;outline:none;cursor:pointer;max-width:160px;padding:0 14px 0 0;
        background-image:url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='8' height='5' viewBox='0 0 8 5'%3E%3Cpath fill='%238a919f' d='M0 0h8L4 5z'/%3E%3C/svg%3E");
        background-repeat:no-repeat;background-position:right center;background-size:7px 4px}
      .gsel select:disabled{cursor:default;opacity:.6}
    </style><div class="row"></div>`;
  }

  function renderPageActions() {
    if (!pageAcShadow) return;
    const d = state.currentDetail;
    if (!d) return;
    const entry = state.index.get(d.productId);
    // 已选状态以 marks 为准，刷新后即使本地 items 为空也能从回查结果恢复
    const added = marks.picked.has(d.productId) || !!(entry && entry.added && entry.status === 'ok');
    const q = (d.productName || '').slice(0, 30);
    const pid = realProductId();
    const loggedIn = !!(state.auth && state.auth.loggedIn);
    const key =
      d.productId + '|' + pid + '|' + added + '|' + q + '|' + (state.groupId || 0) + '|' +
      (loggedIn ? 1 : 0) + '|' + state.groups.length + '|' + (state.groupsLoading ? 1 : 0);
    if (key === pageAcKey) return;
    pageAcKey = key;

    const row = pageAcShadow.querySelector('.row');
    row.innerHTML =
      (loggedIn
        ? `<span class="gsel" title="新选品会归入该分组"><span>分组</span>
        <select data-page-group ${state.groupsLoading ? 'disabled' : ''}>${groupOptionsHtml(false)}</select>
      </span>`
        : '') +
      `<button class="qbtn" style="background:#FF3D6E;border-color:#FF3D6E;color:#fff" ${added ? 'disabled' : ''}>${
        added ? '已选品' : '选品'
      }</button>` +
      SEARCH_SITES.map((s) => {
        // 罗盘：一律走「商品榜 + 商品标题自动搜索 + 店铺视频面板」（不消耗竞品详情额度）
        // 考古家：带商品链接直接进「找商品」
        let href;
        if (s.label === '罗盘') href = compassRankSearchUrl(q || pid, pid);
        else if (s.label === '考古家') href = kgjProductUrl(d && d.detailUrl, pid);
        else href = s.url(q);
        const main =
          `<a class="qbtn"${s.label === '罗盘' ? ' data-compass="1"' : ''} href="${esc(href)}" target="_blank" rel="noreferrer" title="${esc(q)}"
             style="background:${s.color};border-color:${s.color};color:#fff">${s.label}</a>`;
        // 罗盘旁边追加「罗盘详情」：直达罗盘该商品的详情页（近 7 天）
        if (s.label === '罗盘') {
          const detailHref = compassProductUrl(pid, 7);
          if (!detailHref) return main;
          return main +
            `<a class="qbtn" href="${esc(detailHref)}" target="_blank" rel="noreferrer" title="打开罗盘商品详情（近 7 天）"
              style="background:#EAF1FF;border-color:#B9CDFF;color:#1966FF">罗盘详情</a>`;
        }
        return main;
      }).join('');

    const btn = row.querySelector('button');
    if (btn) {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!added) addCurrentDetail();
      });
    }
    const gsel = row.querySelector('select[data-page-group]');
    if (gsel) gsel.addEventListener('change', () => setGroupId(gsel.value));
  }

  function actionInsertPoint(row) {
    let container = row;
    let parent = container.parentElement;
    let guard = 0;
    // 如果外层是横向 flex（整排按钮），继续往上，保证我们这排独占一行
    while (parent && parent !== document.body && guard < 4) {
      const cs = getComputedStyle(parent);
      if ((cs.display || '').indexOf('flex') !== -1 && (cs.flexDirection || 'row').indexOf('row') === 0) {
        container = parent;
        parent = parent.parentElement;
        guard++;
      } else break;
    }
    return { parent, before: container };
  }

  function mountPageActions() {
    if (!/\/merch-promoting/.test(location.pathname)) return;
    if (!state.currentDetail) return;
    const row = findPageActionRow();
    if (!row || !row.parentElement) return;
    ensurePageActions();
    const point = actionInsertPoint(row);
    if (!point.parent) return;
    if (pageAcHost.parentElement !== point.parent || pageAcHost.nextElementSibling !== point.before) {
      point.parent.insertBefore(pageAcHost, point.before);
    }
    renderPageActions();
  }

  function unmountPageActions() {
    if (pageAcHost && pageAcHost.parentElement) pageAcHost.remove();
    pageAcHost = null;
    pageAcShadow = null;
    pageAcKey = '';
  }

  /* ---------------- 详情页标题后面的状态标签（已选过 / 高危品） ---------------- */

  let titleMarkHost = null;
  let titleMarkShadow = null;
  let titleMarkKey = '';

  function findTitleElement(title) {
    if (!title) return null;
    const needle = title.slice(0, 12);
    try {
      const r = document.evaluate(
        `//*[contains(normalize-space(text()), ${JSON.stringify(needle)})]`,
        document,
        null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
        null
      );
      for (let i = 0; i < Math.min(r.snapshotLength, 8); i++) {
        const el = r.snapshotItem(i);
        const t = (el.textContent || '').trim();
        if (t && t.length <= title.length + 30 && el.children.length <= 3) return el;
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  function mountTitleMarks() {
    const onDetail = /\/merch-promoting/.test(location.pathname);
    if (!onDetail || !state.currentDetail) {
      if (titleMarkHost && titleMarkHost.parentElement) titleMarkHost.remove();
      titleMarkKey = '';
      return;
    }
    const d = state.currentDetail;
    const pid = d.productId;
    // 详情页刷新后本地 marks 是空的，按当前商品ID回查一次「已选过」
    ensurePickedChecked([pid]);
    const picked = marks.picked.has(pid);
    const banned = marks.banned.has(pid);
    if (!picked && !banned) {
      if (titleMarkHost && titleMarkHost.parentElement) titleMarkHost.remove();
      titleMarkKey = '';
      return;
    }
    const el = findTitleElement(d.productName);
    if (!el || !el.parentElement) return;

    if (!titleMarkHost) {
      titleMarkHost = document.createElement('span');
      titleMarkHost.id = 'dbxh-title-marks';
      titleMarkHost.style.cssText =
        'all:initial;display:inline-flex;vertical-align:middle;margin-left:8px;line-height:0;';
      titleMarkShadow = titleMarkHost.attachShadow({ mode: 'open' });
      titleMarkShadow.innerHTML = `<style>
        :host{all:initial}
        .wrap{display:inline-flex;gap:6px;vertical-align:middle}
        .tag{font:600 12px/20px -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;
          color:#fff;border-radius:10px;padding:0 8px;white-space:nowrap}
        .tag.picked{background:#00b578}
        .tag.banned{background:#f53f3f}
      </style><span class="wrap"></span>`;
    }

    if (titleMarkHost.previousSibling !== el) {
      el.parentElement.insertBefore(titleMarkHost, el.nextSibling);
    }

    const key = pid + '|' + picked + '|' + banned;
    if (key === titleMarkKey) return;
    titleMarkKey = key;
    titleMarkShadow.querySelector('.wrap').innerHTML =
      (picked ? '<span class="tag picked">已选过</span>' : '') +
      (banned ? '<span class="tag banned">高危品</span>' : '');
  }

  /* ---------------- 带货视频：从 React fiber 取 vid ---------------- */

  const videoCache = { key: '', items: [] };

  function contentItemFromButton(btn) {
    let el = btn;
    let fiberKey = null;
    for (let i = 0; i < 12 && el; i++) {
      const k = Object.keys(el).find(
        (x) => x.startsWith('__reactFiber$') || x.startsWith('__reactInternalInstance$')
      );
      if (k) {
        fiberKey = k;
        break;
      }
      el = el.parentElement;
    }
    if (!fiberKey || !el) return null;
    let fiber = el[fiberKey];
    let hop = 0;
    while (fiber && hop < 20) {
      const p = fiber.memoizedProps;
      if (p && p.contentItem && p.contentItem.content_id) return p.contentItem;
      fiber = fiber.return;
      hop++;
    }
    return null;
  }

  function injectVideoLink(btn, vid, productId) {
    const row = btn.parentElement;
    if (!row || row.querySelector('.dbxh-video-link')) return;
    const pid = String(productId || '').trim();
    const a = document.createElement('a');
    a.className = 'dbxh-video-link';
    a.href = 'https://www.douyin.com/video/' + vid + (/^\d{10,20}$/.test(pid) ? '?product_id=' + pid : '');
    a.target = '_blank';
    a.rel = 'noreferrer';
    a.textContent = '抖音';
    a.title = '打开抖音视频';
    a.dataset.vid = vid;
    a.style.cssText =
      'display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 12px;' +
      'margin-left:8px;border-radius:6px;background:#161823;color:#fff;font:500 12px/1 ' +
      '-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;text-decoration:none;' +
      'cursor:pointer;vertical-align:middle;';
    row.appendChild(a);
  }

  function collectContentVideos() {
    if (!/\/merch-promoting/.test(location.pathname)) return [];
    const d = state.currentDetail;
    const pid = d && d.productId;
    if (!pid) return [];

    const btns = [...document.querySelectorAll('div,span,button')].filter(
      (e) => e.textContent.trim() === '提取文案' && e.offsetParent
    );
    const map = new Map();
    for (const btn of btns) {
      const item = contentItemFromButton(btn);
      if (!item) continue;
      const vid = String(item.content_id || '');
      if (!vid) continue;
      if (!map.has(vid)) {
        const mi = item.media_info || {};
        map.set(vid, {
          vid,
          url: 'https://www.douyin.com/video/' + vid,
          title: item.content_title || '',
          cover: item.content_cover || '',
          author: item.author_name || '',
          publishTime: item.publish_time || 0,
          videoUrl: mi.video_url || '',
          duration: mi.duration || 0,
          playCount: item.play_count || 0,
          likeCount: item.like_count || 0,
          commentCount: item.comment_count || 0,
          shareCount: item.share_count || 0,
          clickRate: item.click_rate || 0,
          conversionRate: item.order_conversion_rate || 0,
          sales: item.format_sales || '',
          salesAmount: item.format_sales_amount || '',
          shareUrl: item.share_url || ''
        });
      }
      injectVideoLink(btn, vid, pid);
    }

    const items = [...map.values()];
    if (!items.length) return [];
    const key = pid + '|' + items.map((x) => x.vid).join(',');
    if (key !== videoCache.key) {
      videoCache.key = key;
      videoCache.items = items;
      if (state.currentDetail) state.currentDetail.videos = items;
      const entry = detailCache.get(pid);
      if (entry) entry.videos = items;
      else detailCache.set(pid, { productId: pid, videos: items });
      clearTimeout(detailTimer);
      detailTimer = setTimeout(flushDetails, 900);
    }
    return items;
  }

  function renderMaterials() {
    if (!state.currentDetail) return '';
    const list = state.pickMaterials || [];
    const base = (state.settings.baseUrl || '').replace(/\/api\/v\d+$/i, '');
    const abs = (u) => {
      if (!u) return '';
      if (/^https?:|^data:/i.test(u)) return u;
      return base + (u.charAt(0) === '/' ? u : '/' + u);
    };

    const cells = list
      .slice(0, 40)
      .map((m) => {
        const url = abs(m.filepath || m.url || '');
        const type = String(m.filetype || m.type || '');
        const isImg = type === 'image';
        return `<a class="mcell ${isImg ? '' : 'video'}" href="${esc(url)}" target="_blank" rel="noreferrer" title="${esc(
          m.filename || m.name || ''
        )}">${
          isImg ? `<img src="${esc(url)}" loading="lazy" alt="" />` : `<span>${type === 'audio' ? '♪' : '▶'}</span>`
        }</a>`;
      })
      .join('');

    return `<div class="materials">
      <div class="mhead">
        <span>素材库（本商品）</span>
        <span class="muted">${list.length} 个
          <button class="link" data-action="refresh-materials">刷新</button>
        </span>
      </div>
      ${
        list.length
          ? `<div class="mgrid">${cells}</div>`
          : `<div class="mempty">这个商品还没有关联素材。<br/>去抖包网站「我的选品 → 素材库」为它挑选素材后，点「刷新」。</div>`
      }
    </div>`;
  }

  // 面板里的「已选视频 → 一键添加素材」
  function renderCardBatch() {
    return ''; // 按钮已移到页面 tab 栏右侧（ensureCardBatchButton），面板不再重复
  }

  // 给任意 Promise 加超时，防止后台/探针不返回时按钮永远卡在「补素材中…」
  function withTimeout(p, ms, msg) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(msg || '操作超时')), ms);
      Promise.resolve(p).then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); }
      );
    });
  }

  async function addSelectedCardVideos() {
    if (cardBatchBusy) return;
    const pid = state.currentDetail && state.currentDetail.productId;
    const videos = Array.from(cardSel)
      .map((vid) => state.cardVideos[vid])
      .filter((v) => v && (!v._pid || !pid || v._pid === pid));
    if (!pid || !videos.length) return;
    cardBatchBusy = true;
    const setNotice = (text, type) => {
      state.notice = { type: type || 'ok', text };
      renderPanel();
    };
    console.log('[抖包选品] 批量补素材 开始', pid, videos.length, '条');
    ensureCardBatchButton();
    try {
      // ① 尺寸预检：探针缺失或超时都放行，由后台按链接入库（不能卡死）
      setNotice(`开始批量补素材：正在检查 ${videos.length} 条视频尺寸…`);
      let ck;
      try {
        const probe = window.__dbxhProbe;
        if (!probe || typeof probe.checkList !== 'function') {
          ck = { valid: videos.slice(), skipped: [] };
        } else {
          ck = await withTimeout(
            probe.checkList(videos, { concurrency: 4, deadlineMs: 9000 }),
            15000, '视频尺寸检查超时'
          );
        }
      } catch (e) {
        console.warn('[抖包选品] 批量补素材 尺寸检查异常，跳过预检继续提交', e);
        ck = { valid: videos.slice(), skipped: [] };
      }
      if (!ck.valid.length) {
        setNotice('所选视频尺寸均不符合千川要求，已禁用补素材', 'err');
        return;
      }
      // ② 分片提交（每批 5 条）：避免单次请求过大导致服务端/后台超时
      const CHUNK = 5;
      const valid = ck.valid;
      let okCount = 0;
      let rejectedTotal = 0;
      const failMsgs = [];
      const uncheckAll = () => {
        document.querySelectorAll('.dbxh-card-check').forEach((h) => {
          if (!cardSel.has(h.getAttribute('data-vid'))) {
            const cb = h.shadowRoot && h.shadowRoot.querySelector('input');
            if (cb) cb.checked = false;
          }
        });
      };
      for (let i = 0; i < valid.length; i += CHUNK) {
        const chunk = valid.slice(i, i + CHUNK);
        const from = i + 1;
        const to = i + chunk.length;
        setNotice(`正在补素材 ${from}-${to}/${valid.length}…`);
        console.log('[抖包选品] 批量补素材 提交分片', from, '-', to, '/', valid.length);
        try {
          const data = await withTimeout(
            bg('ADD_VIDEOS_MATERIAL', { productId: pid, videos: chunk }),
            90000, '补素材请求超时（90s）'
          );
          if (data && data.count != null) okCount += data.count;
          else okCount += chunk.length;
          rejectedTotal += (data && data.rejected) || 0;
        } catch (err) {
          const emsg = (err && err.message) || '';
          if (/不合规|已被千川拒收|作品不可用/.test(emsg)) rejectedTotal += chunk.length;
          console.warn('[抖包选品] 批量补素材 分片失败', from, to, err);
          failMsgs.push(emsg || '请求失败');
        }
        // 该分片提交过的视频不再默认回勾，避免重复补素材
        chunk.forEach((v) => {
          cardSkip.add(skipKey(pid, v.vid));
          cardSel.delete(v.vid);
        });
        uncheckAll();
        ensureCardBatchButton();
      }
      if (okCount) {
        const skipped = ck.skipped.length + rejectedTotal;
        setNotice(
          `已补 ${okCount} 条视频素材` +
          (skipped ? `，跳过 ${skipped} 条不合规` : '') +
          (failMsgs.length && !rejectedTotal ? `，${failMsgs.length} 批失败：${failMsgs[0]}` : '')
        );
      } else {
        setNotice('补素材失败：' + (failMsgs[0] || '未知错误'), 'err');
      }
    } catch (err) {
      console.warn('[抖包选品] 批量补素材 异常', err);
      setNotice('补素材失败：' + ((err && err.message) || err), 'err');
    } finally {
      cardBatchBusy = false;
      ensureCardBatchButton();
      renderPanel();
    }
  }

  // 找「视频/直播/图文/橱窗」tab 栏容器（文本去空白后恰为这四个词，长度很短）
  function findCardTabBar() {
    var best = null;
    try {
      var all = document.querySelectorAll('div,span,ul');
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        var r = el.getBoundingClientRect();
        if (r.height <= 0 || r.height > 70 || r.width < 100) continue;
        var txt = (el.textContent || '').replace(/\s+/g, '');
        if (
          txt.indexOf('视频') === 0 &&
          txt.indexOf('直播') > -1 &&
          txt.indexOf('图文') > -1 &&
          txt.indexOf('橱窗') > -1 &&
          txt.length < 24
        ) {
          if (!best || r.width < best.getBoundingClientRect().width) best = el;
        }
      }
    } catch (e) {
      /* ignore */
    }
    return best;
  }

  // tab 栏右侧的「已选 N 条 + 批量补素材」
  function ensureCardBatchButton() {
    const n = cardSel.size;
    let host = document.getElementById('dbxh-card-batch');
    if (host) {
      // 位置不对（不在 tab 栏里）→ 移除重建
      const bar0 = findCardTabBar();
      if (!bar0 || host.parentElement !== bar0) {
        try {
          host.remove();
        } catch (e) {
          /* ignore */
        }
        host = null;
      }
    }
    if (!n) {
      if (host) host.remove();
      return;
    }
    if (!host) {
      const bar = findCardTabBar();
      if (!bar) return;
      host = document.createElement('span');
      host.id = 'dbxh-card-batch';
      host.style.cssText = 'display:inline-flex;align-items:center;gap:10px;margin-left:18px;vertical-align:middle;';
      const sr = host.attachShadow({ mode: 'open' });
      sr.innerHTML =
        '<style>:host{all:initial}' +
        '.cnt{font:500 12px/26px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#86909c}' +
        'button{font:600 12px/26px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#fff;' +
        'background:#FF3D6E;border:0;border-radius:13px;padding:0 14px;cursor:pointer;white-space:nowrap;' +
        'box-shadow:0 2px 8px rgba(255,61,110,.3)}' +
        'button:hover{filter:brightness(1.06)}button:disabled{opacity:.65;cursor:default}</style>' +
        '<span class="cnt"></span><button>批量补素材</button>';
      try {
        bar.appendChild(host);
      } catch (e) {
        return;
      }
      sr.querySelector('button').addEventListener('click', addSelectedCardVideos);
    }
    if (host.shadowRoot) {
      const btn = host.shadowRoot.querySelector('button');
      host.shadowRoot.querySelector('.cnt').textContent = '已选 ' + n + ' 条';
      btn.textContent = cardBatchBusy ? '补素材中…' : '批量补素材（' + n + '）';
      btn.disabled = cardBatchBusy;
    }
  }

  function renderHeaderGroup() {
    const hint = state.groups.length
      ? '选品分组：新选品自动归入该分组'
      : state.groupsLoading
      ? '选品分组加载中…'
      : '暂无分组，可到网站「选品分组」创建';
    return `<span class="group-pick" title="${esc(hint)}">
      <span class="gp-label">分组</span>
      <select data-group-select ${state.groupsLoading ? 'disabled' : ''}>${groupOptionsHtml(false)}</select>
    </span>`;
  }

  function renderPanel() {
    if (!panelEl) return;
    panelEl.classList.toggle('collapsed', !state.panelOpen);
    const total = state.items.length;
    const addedItems = state.items.filter((e) => e.added);
    const addedCount = addedItems.length;
    const loggedIn = !!(state.auth && state.auth.loggedIn);
    const isDetail = /\/merch-promoting/.test(location.pathname) && !!state.currentDetail;

    const noticeHtml = state.notice
      ? `<div class="notice ${state.notice.type}">${esc(state.notice.text)}</div>`
      : '';

    const listHtml = addedCount
      ? addedItems
          .slice()
          .reverse()
          .map((entry) => {
            const it = entry.item;
            const tag =
              entry.status === 'ok'
                ? '<span class="tag ok">已加入</span>'
                : entry.status === 'fail'
                ? '<span class="tag fail">失败</span>'
                : '<span class="tag">提交中</span>';
            const priceHtml = it.price
              ? `<span class="price">¥${esc(it.price)}</span>${
                  it.regularPrice ? `<span class="origin">¥${esc(it.regularPrice)}</span>` : ''
                }`
              : '';
            const metaBits = [
              it.cosRatio ? `佣金 ${it.cosRatio}${it.cosRatioText ? `（${it.cosRatioText}）` : ''}` : '',
              it.monthSale ? `月销 ${it.monthSale}` : '',
              it.shop ? `${it.shop}${it.shopScore ? ` · 店铺分${it.shopScore}` : ''}` : ''
            ].filter(Boolean);
            const chips = [
              ...(it.tags || []).slice(0, 4).map((t) => `<span class="chip">${esc(t)}</span>`),
              it.rankNo
                ? `<span class="chip rank">${esc(it.rankType || '榜单')}第${it.rankNo}名</span>`
                : it.rankName
                ? `<span class="chip rank">${esc(it.rankName)}</span>`
                : ''
            ].join('');
            return `<div class="item">
              <img src="${esc(it.mainImageUrl || '')}" alt="" loading="lazy" />
              <div class="meta">
                <div class="name" title="${esc(it.productName)}">${esc(it.productName)}</div>
                <div class="sub">${priceHtml}${priceHtml && metaBits.length ? '<span class="dot"> · </span>' : ''}${esc(
                  metaBits.join(' · ')
                )}</div>
                ${chips ? `<div class="chips">${chips}</div>` : ''}
              </div>
              <div class="ops">
                ${tag}
                <button class="link danger" data-action="remove" data-pid="${esc(it.productId)}" title="从我的选品移除">移除</button>
              </div>
            </div>`;
          })
          .join('')
      : `<div class="empty">还没有选品。<br/>在右侧商品卡片上点「选品」，商品才会出现在这里，并同步到抖包「我的选品」。</div>`;

    const authHtml = loggedIn
      ? `<div class="row">
           <span class="pill ok">已登录</span>
           <span class="muted grow" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(authText())}</span>
           <button class="link" data-action="logout">退出</button>
         </div>`
      : `<div class="login">
           <div class="row"><span class="muted">登录抖包后即可推送选品</span></div>
           <input type="text" data-field="username" placeholder="抖包账号" value="${esc(state.loginForm.username)}" />
           <input type="password" data-field="password" placeholder="密码" value="${esc(state.loginForm.password)}" />
           <div class="row">
             <button class="primary grow" data-action="login" ${state.loginBusy ? 'disabled' : ''}>${state.loginBusy ? '登录中…' : '登录抖包'}</button>
           </div>
         </div>`;

    panelEl.innerHTML = `
      <header data-action="toggle" title="${state.panelOpen ? '按住标题栏可拖动' : '点击展开抖包选品辅助'}">
        <span class="logo">抖</span>
        <span class="ttl">抖包选品辅助</span>
        ${loggedIn ? renderHeaderGroup() : ''}
        <span class="cnt">${addedCount}</span>
        <span class="chev">${state.panelOpen ? '收起 ▾' : '展开 ▴'}</span>
      </header>
      <div class="body">
        ${authHtml}
        ${noticeHtml}
        ${renderDetailBlock()}
        ${pool.error ? `<div class="notice err">自动入池失败：${esc(pool.error)}</div>` : ''}
        ${
          isDetail
            ? renderMaterials() + renderCardBatch()
            : `<div class="row">
          <span class="muted grow">已采集 <b style="color:#1f2329">${total}</b> · 已入池 <b style="color:#00a870">${pool.done}</b> · 已选 <b style="color:#ff3d6e">${addedCount}</b>${
            pool.queue.size ? ` · 待入池 ${pool.queue.size}` : ''
          }${pool.pushing ? ' · 入池中…' : ''}</span>
          <button data-action="scan">扫描页面</button>
        </div>
        <div class="list">${listHtml}</div>
        <div class="row">
          <span class="muted grow">点商品卡片右上角「选品」加入，这里只显示你选过的商品</span>
          <button data-action="clear">清空</button>
        </div>`
        }
      </div>
    `;

    // 详情图加载失败时回退到白底图，再失败就隐藏
    const dimg = panelEl.querySelector('.detail img');
    if (dimg) {
      dimg.addEventListener('error', () => {
        const fb = dimg.getAttribute('data-fallback');
        if (fb && dimg.src !== fb) dimg.src = fb;
        else dimg.style.display = 'none';
      });
    }

    if (!state.panelOpen) applyCollapsedPos();
  }

  function setNotice(type, text, autoClear) {
    state.notice = text ? { type, text } : null;
    renderPanel();
    if (autoClear) {
      const snapshot = state.notice;
      setTimeout(() => {
        if (state.notice === snapshot) {
          state.notice = null;
          renderPanel();
        }
      }, autoClear);
    }
  }

  function onPanelInput(e) {
    const field = e.target && e.target.dataset && e.target.dataset.field;
    if (field) state.loginForm[field] = e.target.value;
  }

  function onPanelChange(e) {
    const t = e.target;
    if (t && t.dataset && t.dataset.groupSelect !== undefined) setGroupId(t.value);
  }

  function onPanelClick(e) {
    if (Date.now() < suppressClickUntil) return; // 刚拖完，忽略这次点击
    // 标题栏里的分组下拉：只切换分组，不触发面板收起/拖动
    if (e.target.closest && e.target.closest('.group-pick')) return;
    const target = e.target.closest ? e.target.closest('[data-action]') : null;
    if (!target) return;
    const action = target.dataset.action;
    if (action === 'toggle') {
      if (e.target.type === 'checkbox') return;
      setPanelOpen(!state.panelOpen);
      return;
    }
    if (action === 'logout') {
      bg('LOGOUT').then(() => {
        state.auth = null;
        state.groups = [];
        state.groupsLoaded = false;
        state.groupId = null;
        pageAcKey = '';
        setNotice('info', '已退出抖包账号', 2500);
      }).catch((err) => setNotice('err', err.message, 4000));
      return;
    }
    if (action === 'login') return doLogin();
    if (action === 'select-all') {
      state.items.forEach((x) => state.selected.add(x.item.productId));
      renderPanel();
      return;
    }
    if (action === 'select-none') {
      state.selected.clear();
      renderPanel();
      return;
    }
    if (action === 'clear') {
      state.items = [];
      state.index.clear();
      state.selected.clear();
      state.panelOpen = true;
      savePanelOpen(true);
      [...btnLayer.querySelectorAll('.mini')].forEach((b) => b.remove());
      renderPanel();
      void bg('SET_BADGE', { count: 0 });
      return;
    }
    if (action === 'scan') return scanDom();
    if (action === 'push') return pushSelected();
    if (action === 'add-current') return addCurrentDetail();
    if (action === 'remove') {
      const pid = target.dataset.pid;
      if (pid) removePickByPid(pid);
      return;
    }
    if (action === 'refresh-materials') {
      loadMaterials();
      return;
    }
    if (action === 'clear-card-sel') {
      // 全部取消勾选：记入跳过，避免下一轮默认全选又勾回来
      const pid = curCardPid();
      Object.keys(state.cardVideos || {}).forEach((vid) => cardSkip.add(skipKey(pid, vid)));
      cardSel.clear();
      document.querySelectorAll('.dbxh-card-check').forEach((h) => {
        const cb = h.shadowRoot && h.shadowRoot.querySelector('input');
        if (cb) cb.checked = false;
      });
      renderPanel();
      ensureCardBatchButton();
      return;
    }
    if (action === 'add-selected-videos') {
      addSelectedCardVideos();
      return;
    }
  }

  // 复选框单独处理（label 内的 input）
  function bindCheckboxEvents() {
    panelEl.addEventListener('change', (e) => {
      const pid = e.target && e.target.dataset && e.target.dataset.pid;
      if (!pid) return;
      if (e.target.checked) state.selected.add(pid);
      else state.selected.delete(pid);
      // 只更新按钮文案，不整块重绘，避免列表滚动位置跳动
      const btn = panelEl.querySelector('[data-action="push"]');
      if (btn) {
        btn.textContent = state.busy ? '提交中…' : `加入我的选品（${state.selected.size}）`;
        btn.disabled = !(state.auth && state.auth.loggedIn) || state.busy || state.selected.size === 0;
      }
    });
  }

  /* ---------------- 卡片按钮 ---------------- */

  function keyOfUrl(u) {
    let n = normalizeUrl(u).toLowerCase();
    // 去掉 CDN 的 ~tplv-xxx 裁剪后缀，便于不同尺寸的同一张图匹配
    const t = n.lastIndexOf('~');
    if (t > n.lastIndexOf('/')) n = n.slice(0, t);
    return n;
  }

  function bestImageIn(card) {
    if (!card) return null;
    let best = null;
    let area = 0;
    for (const im of card.querySelectorAll('img')) {
      const r = im.getBoundingClientRect();
      const a = r.width * r.height;
      if (a > area && r.width > 60 && r.height > 60) {
        area = a;
        best = im;
      }
    }
    return best;
  }

  function createButtonHost(entry) {
    const host = document.createElement('span');
    // 横跨图片宽度：选品按钮靠左、状态标签紧随其后
    host.style.cssText =
      'all:initial;position:absolute;top:6px;left:6px;right:6px;z-index:2147483000;' +
      'display:flex;align-items:center;justify-content:flex-start;gap:4px;pointer-events:none;line-height:0;';
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = `<style>
      :host{all:initial}
      .span{display:block}
      .tags{display:flex;align-items:center;gap:4px;line-height:1}
      .tag{display:none;font:600 11px/18px -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;
        color:#fff;border-radius:9px;padding:0 7px;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.18)}
      .tag.picked{background:#00b578}
      .tag.banned{background:#f53f3f}
      button{pointer-events:auto;font:600 12px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;
        color:#fff;background:#FF3D6E;border:0;border-radius:12px;padding:3px 10px;cursor:pointer;
        box-shadow:0 2px 8px rgba(255,61,110,.4);opacity:.95}
      button:hover{opacity:1}
    </style>
    <button>选品</button>
    <span class="tags">
      <span class="tag picked">已选过</span>
      <span class="tag banned">高危品</span>
    </span>`;
    const btn = sr.querySelector('button');
    btn.title = entry.item.productName || '';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      pushOne(entry);
    });
    entry.btnHost = host;
    entry.btnEl = btn;
    entry.tagPicked = sr.querySelector('.tag.picked');
    entry.tagBanned = sr.querySelector('.tag.banned');
    return host;
  }

  function findByText(text) {
    if (!text) return null;
    const needle = text.slice(0, Math.min(16, text.length));
    try {
      const res = document.evaluate(
        `//*[contains(text(), ${JSON.stringify(needle)})]`,
        document,
        null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
        null
      );
      for (let i = 0; i < Math.min(res.snapshotLength, 4); i++) {
        const el = res.snapshotItem(i);
        if (el && el !== document.body && el !== document.documentElement) return el;
      }
    } catch {
      /* 忽略非法 XPath */
    }
    return null;
  }

  function climbToCard(el) {
    let best = null;
    let cur = el;
    for (let i = 0; i < 18 && cur && cur !== document.body; i++) {
      const r = cur.getBoundingClientRect();
      if (r.width >= 180 && r.width <= 900 && r.height >= 130) {
        const hasBig = [...cur.querySelectorAll('img')].some((im) => {
          const q = im.getBoundingClientRect();
          return q.width > 80 && q.height > 80;
        });
        if (hasBig) {
          // 继续往上，直到宽度明显变宽（说明到了整行/网格容器），取最后一张同宽的卡片
          if (best && r.width > best.getBoundingClientRect().width * 1.2) break;
          best = cur;
        }
      }
      cur = cur.parentElement;
    }
    return best;
  }

  function buildImageIndex() {
    const exact = new Map();
    const byBase = new Map();
    const imgs = document.images;
    for (let i = 0; i < imgs.length; i++) {
      const src = keyOfUrl(imgs[i].currentSrc || imgs[i].src);
      if (!src) continue;
      if (!exact.has(src)) exact.set(src, imgs[i]);
      const base = src.split('/').pop();
      if (base && base.length > 8 && !byBase.has(base)) byBase.set(base, imgs[i]);
    }
    return { exact, byBase };
  }

  /* ---------------- 选品库「列表模式」行标记（已选过 / 高危品） ---------------- */
  /* 带货渠道标签（达人带货 / 商家自卖）：来自后端已采集的 pack_detail 数据 */
  const channelTags = {};     // pid -> { tag, talentRatio, selfRatio }
  let channelFetching = false;

  function ensureChannelTags() {
    if (channelFetching) return;
    const pids = [];
    for (const it of state.items) {
      const pid = it && it.item && it.item.productId;
      if (pid && !channelTags[pid] && pids.length < 200) pids.push(pid);
    }
    if (!pids.length) return;
    channelFetching = true;
    bg('GET_CHANNEL_TAGS', { productIds: pids })
      .then((data) => {
        for (const x of (data && data.items) || []) {
          if (x && x.productId) channelTags[x.productId] = x;
        }
      })
      .catch(() => {})
      .then(() => { channelFetching = false; });
  }

  function markListRows() {
    ensureChannelTags();
    if (state.items.length) {
      ensurePickedChecked(state.items.map((it) => it && it.item && it.item.productId));
    }
    if (!state.items.length) {
      pickLogStats('empty-items', '商品池为空，无法标记（bridge 没有采集到本页商品）');
      return;
    }
    if (!(state.auth && state.auth.loggedIn)) {
      pickLogStats('not-logged-in', '未登录抖包账号，跳过列表标记');
      return;
    }
    const dbg = pickDebugOn()
      ? { rows: 0, cands: 0, matched: 0, picked: 0, noName: 0, narrow: 0, size: 0, multi: 0, samples: [], unmatched: new Set() }
      : null;
    try {
      const all = document.querySelectorAll('tr, div');
      for (let i = 0; i < all.length; i++) {
        const row = all[i];
        const txt = row.textContent || '';
        if (txt.indexOf('加选品车') === -1) continue;
        if (dbg) dbg.rows++;
        // 只处理「一行一个加选品车」的行容器，避免嵌套重复
        if ((txt.match(/加选品车/g) || []).length !== 1) { if (dbg) dbg.multi++; continue; }
        const r = row.getBoundingClientRect();
        if (dbg && dbg.samples.length < 6) dbg.samples.push(Math.round(r.width) + 'x' + Math.round(r.height));
        // 百应选品库的行容器在不同窗口宽度/缩放下远小于 900，按「足够大且不是整页容器」来判断
        if (r.width < 200) { if (dbg) dbg.narrow++; continue; }
        if (r.height < 40 || r.height > 500) { if (dbg) dbg.size++; continue; }
        if (dbg) dbg.cands++;

        // 优先用行内展示的「ID xxxx」精确匹配；没有 ID 文案时再用商品名前 16 字兜底
        const idm = txt.match(/ID\s*[:：]?\s*(\d{10,25})/i);
        let hit = idm ? state.index.get(idm[1]) : null;
        if (!hit) {
          hit = state.items.find((it) => {
            const n = (it.item.productName || '').slice(0, 16);
            return n && txt.indexOf(n) > -1;
          });
        }
        if (!hit) {
          if (dbg && dbg.unmatched.size < 3) {
            dbg.unmatched.add(txt.replace(/\s+/g, ' ').slice(0, 60));
          }
          continue;
        }
        const pid = hit.item.productId;
        const picked = marks.picked.has(pid);
        const banned = marks.banned.has(pid);
        if (dbg) { dbg.matched++; if (picked) dbg.picked++; }

        // 状态标签：只在商品名后加标签（不要绿框/红框）
        const chInfo = channelTags[pid];
        const chTag = (chInfo && chInfo.tag) || '';
        const exist = row.querySelector('.dbxh-list-mark');
        if (!picked && !banned && !chTag) {
          if (exist) exist.remove();
          if (row.style.boxShadow) row.style.boxShadow = '';
          continue;
        }
        if (row.style.boxShadow) row.style.boxShadow = '';
        // 已存在但状态变了（比如刚选品 / 已选结果回查完成）要重建，不能直接跳过
        const markKey = [
          picked ? 1 : 0, banned ? 1 : 0, chTag,
          (chInfo && chInfo.talentRatio) ?? '', (chInfo && chInfo.selfRatio) ?? ''
        ].join('|');
        if (exist && exist.getAttribute('data-key') === markKey) continue;
        if (exist) exist.remove();

        // 找商品名文本元素
        const needle = (hit.item.productName || '').slice(0, 16);
        let nameEl = null;
        let idEl = null;
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT, null);
        let n;
        while ((n = walker.nextNode())) {
          const t = (n.textContent || '').trim();
          if (needle && t.length >= needle.length && t.indexOf(needle) === 0) {
            nameEl = n.parentElement;
            break;
          }
          if (!idEl && idm && t.indexOf('ID') > -1 && t.indexOf(idm[1]) > -1) {
            idEl = n.parentElement;
          }
        }
        // 标题文案与接口不一致时，退化到「ID xxx」文本后面插入
        if (!nameEl) nameEl = idEl;
        if (!nameEl) {
          if (dbg) dbg.noName++;
          continue;
        }

        const host = document.createElement('span');
        host.className = 'dbxh-list-mark';
        host.setAttribute('data-pid', pid);
        host.setAttribute('data-key', markKey);
        host.style.cssText = 'display:inline-flex;gap:4px;margin-left:8px;vertical-align:middle;line-height:0;';
        const sr = host.attachShadow({ mode: 'open' });
        const ratio = chTag === '达人带货'
          ? chInfo.talentRatio
          : (chTag === '商家自卖' ? chInfo.selfRatio : null);
        const ratioText = typeof ratio === 'number' ? ' ' + ratio.toFixed(0) + '%' : '';
        sr.innerHTML =
          '<style>:host{all:initial}' +
          '.t{display:inline-block;font:600 11px/18px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;' +
          'border-radius:9px;padding:0 7px;white-space:nowrap}' +
          '.p{color:#00875a;background:#e8fff3;border:1px solid #a8e6c9}' +
          '.b{color:#fff;background:#f53f3f}' +
          '.d{color:#1966FF;background:#eef4ff;border:1px solid #bcd2ff}' +
          '.s{color:#b26a00;background:#fff7e6;border:1px solid #ffd591}</style>' +
          (picked ? '<span class="t p">已选过</span>' : '') +
          (banned ? '<span class="t b">高危品</span>' : '') +
          (chTag === '达人带货'
            ? '<span class="t d">达人带货' + ratioText + '</span>'
            : chTag === '商家自卖'
            ? '<span class="t s">商家自卖' + ratioText + '</span>'
            : '');
        try {
          nameEl.insertAdjacentElement('afterend', host);
        } catch (e) {
          /* ignore */
        }
      }
      if (dbg) {
        pickLogStats(
          'list-marks',
          '列表标记: 商品池', state.items.length,
          '| 含按钮行', dbg.rows,
          '| 通过尺寸/唯一性筛选', dbg.cands,
          '| 名称命中', dbg.matched,
          '| 已选过', dbg.picked,
          '| 找不到标题节点', dbg.noName,
          '| 跳过(宽<200:', dbg.narrow, '尺寸越界:', dbg.size, '多按钮:', dbg.multi, ')',
          '| 行尺寸样本:', dbg.samples,
          dbg.unmatched.size ? '| 未命名匹配示例:' : '',
          dbg.unmatched.size ? Array.from(dbg.unmatched) : ''
        );
      }
    } catch (e) {
      /* ignore */
    }
  }

  /* 列表行带货渠道标签：不依赖具体 DOM 结构，按「ID 1234…」文本定位 */
  function injectChannelTagsByRowText() {
    if (!(state.auth && state.auth.loggedIn)) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    const pids = [];
    let node;
    let count = 0;
    let scans = 0;
    while ((node = walker.nextNode()) && count < 120) {
      scans++;
      const t = (node.textContent || '').trim();
      if (!t || t.length > 40) continue;
      const m = t.match(/(?:^|\s)ID\s*[:：]?\s*(\d{10,25})$/i) || t.match(/ID\s*[:：]?\s*(\d{10,25})/i);
      if (!m) continue;
      count++;
      const pid = m[1];
      const el = node.parentElement;
      if (!el) continue;
      const nxt = el.nextElementSibling;
      if (nxt && nxt.classList && nxt.classList.contains('dbxh-ch-tag')) continue;
      const info = channelTags[pid];
      if (!info) { if (pids.length < 60) pids.push(pid); continue; }
      const tag = info.tag;
      if (!tag) continue;
      const ratio = tag === '达人带货' ? info.talentRatio : info.selfRatio;
      const txt = tag + (typeof ratio === 'number' ? ' ' + ratio.toFixed(0) + '%' : '');
      const host = document.createElement('span');
      host.className = 'dbxh-ch-tag';
      host.setAttribute('data-pid', pid);
      host.style.cssText = 'display:inline-block;margin-left:6px;vertical-align:middle;line-height:0;';
      const sr = host.attachShadow({ mode: 'open' });
      sr.innerHTML =
        '<style>:host{all:initial}' +
        '.t{display:inline-block;font:600 11px/16px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;' +
        'border-radius:8px;padding:0 6px;white-space:nowrap}' +
        (tag === '达人带货'
          ? '.t{color:#1966FF;background:#eef4ff;border:1px solid #bcd2ff}'
          : '.t{color:#b26a00;background:#fff7e6;border:1px solid #ffd591}') +
        '</style><span class="t">' + txt + '</span>';
      try {
        if (/^(TD|TH)$/i.test(el.tagName || '')) el.appendChild(host);
        else el.insertAdjacentElement('afterend', host);
      } catch (e) { /* ignore */ }
    }
    if (pids.length) {
      ensurePickedChecked(pids);
      bg('GET_CHANNEL_TAGS', { productIds: pids })
        .then((data) => {
          for (const x of (data && data.items) || []) {
            if (x && x.productId) channelTags[x.productId] = x;
          }
        })
        .catch(() => {});
    }
  }
  /* 带货方式列：显示占比最大的方式（视频/直播/图文/橱窗） */
  function channelWayText(info) {
    const arr = [
      ['视频', info.videoRatio],
      ['直播', info.liveRatio],
      ['图文', info.imageTextRatio],
      ['橱窗', info.showcaseRatio]
    ].filter((x) => typeof x[1] === 'number');
    if (!arr.length) return '';
    arr.sort((a, b) => b[1] - a[1]);
    return arr[0][0] + ' ' + arr[0][1].toFixed(0) + '%';
  }

  function fillChannelWayCells() {
    if (!(state.auth && state.auth.loggedIn)) return;
    const headers = [...document.querySelectorAll('th,[role="columnheader"],.aurora-table-cell')]
      .filter((e) => (e.innerText || '').trim() === '带货方式');
    for (const th of headers) {
      const headerRow = th.parentElement;
      if (!headerRow) continue;
      const idx = [...headerRow.children].indexOf(th);
      if (idx < 0) continue;
      const table = th.closest('table');
      if (!table) continue;
      const rows = table.querySelectorAll('tbody tr');
      for (const row of rows) {
        const cells = row.children;
        if (cells.length <= idx) continue;
        const cell = cells[idx];
        if (!cell) continue;
        if ((cell.innerText || '').trim()) continue;   // 页面自己给了值就不动
        const pidm = (row.innerText || '').match(/ID\s*[:：]?\s*(\d{10,25})/i);
        if (!pidm) continue;
        const info = channelTags[pidm[1]];
        if (!info) continue;
        const txt = channelWayText(info);
        if (!txt) continue;
        cell.textContent = txt;
        cell.style.color = '#1966FF';
        cell.style.fontWeight = '600';
      }
    }
  }
  setInterval(fillChannelWayCells, 3000);

  setInterval(injectChannelTagsByRowText, 3000);

  // 列表模式标记：2 秒一轮（列表翻页/筛选都会重渲染）
  setInterval(markListRows, 2000);

  function locateCard(entry, index) {
    const target = keyOfUrl(entry.item.mainImageUrl);
    if (target) {
      let img = index.exact.get(target);
      if (!img) {
        const base = target.split('/').pop();
        if (base && base.length > 8) img = index.byBase.get(base);
      }
      if (img) {
        const card = climbToCard(img);
        if (card) return { card, img };
      }
    }
    if (state.items.length <= 60) {
      const el = findByText(entry.item.productName);
      if (el) {
        const card = climbToCard(el);
        if (card) return { card, img: null };
      }
    }
    return null;
  }

  function createBorderHost() {
    const host = document.createElement('span');
    host.style.cssText =
      'all:initial;position:absolute;inset:-2px;box-sizing:border-box;border-radius:10px;' +
      'border:2px solid transparent;pointer-events:none;display:none;z-index:2147482999;';
    return host;
  }

  function imageWrapper(img) {
    const w = img.getBoundingClientRect().width;
    let cur = img.parentElement;
    for (let i = 0; i < 4 && cur; i++) {
      const r = cur.getBoundingClientRect();
      if (r.width > 0 && (!w || r.width <= w * 1.3)) return cur;
      cur = cur.parentElement;
    }
    return img.parentElement || img;
  }

  function mountMarks(entry, located) {
    const card = located.card;
    const img = located.img || bestImageIn(card);
    const wrapper = img ? imageWrapper(img) : card;

    if (!entry.btnHost) createButtonHost(entry);
    if (wrapper) {
      if (getComputedStyle(wrapper).position === 'static') wrapper.style.position = 'relative';
      if (entry.btnHost.parentElement !== wrapper) wrapper.appendChild(entry.btnHost);
    }

    if (!entry.borderEl) entry.borderEl = createBorderHost();
    if (card && entry.borderEl.parentElement !== card) {
      if (getComputedStyle(card).position === 'static') card.style.position = 'relative';
      card.appendChild(entry.borderEl);
    }
  }

  function updateMarkClass(entry) {
    const pid = entry.item.productId;
    const banned = marks.banned.has(pid);
    const picked = marks.picked.has(pid);

    // 按钮前面的标签：已选过 / 高危品
    if (entry.tagPicked) entry.tagPicked.style.display = picked ? 'inline-block' : 'none';
    if (entry.tagBanned) entry.tagBanned.style.display = banned ? 'inline-block' : 'none';

    const b = entry.borderEl;
    if (!b) return;
    if (banned) {
      b.style.display = 'block';
      b.style.borderColor = '#f53f3f';
      b.style.boxShadow = '0 0 0 1px rgba(245,63,63,.18)';
    } else if (picked) {
      b.style.display = 'block';
      b.style.borderColor = '#00b578';
      b.style.boxShadow = '0 0 0 1px rgba(0,181,120,.18)';
    } else {
      b.style.display = 'none';
    }
  }

  let syncScheduled = false;
  function scheduleSync() {
    if (syncScheduled) return;
    syncScheduled = true;
    setTimeout(() => {
      syncScheduled = false;
      if (!state.items.length) return;
      // 详情页不画卡片描边和「选品」角标（详情页有自己的按钮排）
      if (/\/merch-promoting/.test(location.pathname)) {
        for (const entry of state.items) {
          if (entry.btnHost && entry.btnHost.parentElement) entry.btnHost.remove();
          if (entry.borderEl && entry.borderEl.parentElement) entry.borderEl.remove();
        }
        return;
      }
      const index = buildImageIndex();
      for (const entry of state.items) {
        // 已挂载且节点还在：只刷新描边颜色，不重算坐标（否则滚动会跳）
        if (entry.btnHost && entry.btnHost.isConnected && entry.borderEl && entry.borderEl.isConnected) {
          updateMarkClass(entry);
          continue;
        }
        const located = locateCard(entry, index);
        if (!located) continue;
        entry.cardEl = located.card;
        entry.imgEl = located.img;
        mountMarks(entry, located);
        updateMarkClass(entry);
      }
    }, 120);
  }

  let observer = null;
  let observerTimer = null;
  function startSyncLoop() {
    window.addEventListener('scroll', scheduleSync, { passive: true, capture: true });
    window.addEventListener('resize', scheduleSync, { passive: true });
    if (observer) observer.disconnect();
    observer = new MutationObserver(() => {
      clearTimeout(observerTimer);
      observerTimer = setTimeout(scheduleSync, 180);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    setInterval(scheduleSync, 1500);
    // 详情页把快捷按钮挂到页面里（React 重渲染后自动补挂）
    setInterval(() => {
      try {
        mountPageActions();
        mountTitleMarks();
      } catch {
        /* ignore */
      }
    }, 1500);
    // SPA 路由变化：离开详情页就清掉顶部详情卡片
    setInterval(() => {
      if (location.href !== state.currentHref) {
        state.currentHref = location.href;
        if (!/\/merch-promoting/.test(location.pathname)) {
          state.currentDetail = null;
          unmountPageActions();
          mountTitleMarks();
        }
        renderPanel();
      }
    }, 1000);
    // 临时调试：看看页面上有没有「类目」文案
    if (debugOn()) {
      setTimeout(debugScanDom, 4000);
      setInterval(debugScanDom, 5000);
    }
    // 定时刷新「我的选品 / 黑名单」标记
    setInterval(() => loadMarks(), 120000);
  }

  /* ---------------- 采集 ---------------- */

  function addItems(rawList, url) {
    let added = 0;
    let dropped = 0;
    let dup = 0;
    let capped = false;
    for (const raw of rawList) {
      const item = normalize(raw);
      if (!item) { dropped++; continue; }
      if (debugOn() && !dbgLoggedPids.has(item.productId)) {
        dbgLoggedPids.add(item.productId);
        let cats = {};
        try { cats = collectCates(raw, item.productId); } catch { cats = {}; }
        const catBrief = {};
        Object.keys(cats).slice(0, 15).forEach((k) => { catBrief[k] = cats[k]; });
        console.log(
          '[抖包选品·调试] 列表商品', item.productId, item.productName,
          '| 一级=', item.firstCategoryName || '(空)',
          '二级=', item.category2 || '(空)',
          '三级=', item.category3 || '(空)',
          '| 原始类目键:', catBrief
        );
      }
      if (state.index.has(item.productId)) {
        // 已存在则用新数据补全空字段
        const old = state.index.get(item.productId);
        for (const k of Object.keys(item)) {
          if (old.item[k] == null || old.item[k] === '') old.item[k] = item[k];
        }
        dup++;
        continue;
      }
      if (state.items.length >= MAX_ITEMS) { capped = true; break; }
      const entry = { item, status: 'idle', added: false, cardEl: null, imgEl: null, btnEl: null, borderEl: null };
      state.items.push(entry);
      state.index.set(item.productId, entry);
      queuePool(entry);
      added++;
    }
    if (added > 0) {
      renderPanel();
      scheduleSync();
      void bg('SET_BADGE', { count: state.items.length });
    }
    if (added > 0 || capped || dropped > 0) {
      pickLogStats(
        'add-batch',
        '采集批次: 原始', rawList.length,
        '| 解析失败', dropped,
        '| 已存在', dup,
        '| 新增', added,
        '| 商品池', state.items.length,
        capped ? '| 商品池已满 ' + MAX_ITEMS + '，新商品不再入池（会导致后续列表无法标记）' : ''
      );
    }
  }

  /* ---------------- 动作 ---------------- */

  async function doLogin() {
    const { username, password } = state.loginForm;
    if (!username || !password) {
      setNotice('err', '请输入抖包账号和密码', 3000);
      return;
    }
    state.loginBusy = true;
    renderPanel();
    try {
      const auth = await bg('LOGIN', { username, password });
      state.auth = auth;
      state.loginForm.password = '';
      flushPool();
      flushDetails();
      loadMarks(true);
      loadGroups(true);
      setNotice('ok', `登录成功：${(auth.user && (auth.user.nickname || auth.user.username)) || username}`, 3000);
    } catch (err) {
      setNotice('err', err.message, 5000);
    } finally {
      state.loginBusy = false;
      renderPanel();
    }
  }

  async function pushSelected() {
    const items = state.items.filter((e) => e.added && e.status !== 'ok').map((e) => e.item);
    if (!items.length) {
      setNotice('info', '没有待提交的选品', 2500);
      return;
    }
    await doPush(items);
  }

  async function pushOne(entry) {
    if (entry.added && entry.status === 'ok') {
      setNotice('info', '该商品已在抖包「我的选品」中', 2500);
      return;
    }
    entry.added = true; // 用户点了「选品」，先出现在列表里
    entry.status = 'idle';
    renderPanel();
    await doPush([entry.item]);
  }

  async function removePickByPid(pid) {
    const entry = state.index.get(pid);
    try {
      await bg('REMOVE_PICK', { productId: pid });
      if (entry) {
        state.items = state.items.filter((e) => e !== entry);
        state.index.delete(pid);
        state.selected.delete(pid);
        if (entry.btnHost && entry.btnHost.parentElement) entry.btnHost.remove();
        if (entry.borderEl && entry.borderEl.parentElement) entry.borderEl.remove();
      }
      marks.picked.delete(pid);
      renderPanel();
      setNotice('ok', '已从「我的选品」移除（商品池保留）', 3000);
    } catch (err) {
      setNotice('err', `移除失败：${err.message}`, 4000);
    }
  }

  async function addCurrentDetail() {
    const d = state.currentDetail;
    if (!d) return;
    let entry = state.index.get(d.productId);
    if (!entry) {
      const item = {
        productId: d.productId,
        productName: d.productName || '商品',
        mainImageUrl: (d.images && d.images[0]) || d.whiteImage || '',
        price: d.price || null,
        regularPrice: d.regularPrice || null,
        cosRatio: d.cosRatio || null,
        cosRatioText: d.cosRatioText || null,
        monthSale: d.soldCount != null ? fmtCount(d.soldCount) : null,
        shop: d.shop || null,
        shopScore: d.shopScores ? d.shopScores.experScore : null,
        goodRatio: d.goodRatio || null,
        detailUrl: d.detailUrl || productDetailUrl(d.productId),
        firstCategoryName: null,
        saleAxis: null,
        tags: null
      };
      entry = { item, status: 'idle', added: false, cardEl: null, imgEl: null, btnEl: null, borderEl: null };
      state.items.push(entry);
      state.index.set(item.productId, entry);
      queuePool(entry);
    }
    await pushOne(entry);
  }

  async function doPush(items) {
    state.busy = true;
    renderPanel();
    const ids = new Set(items.map((x) => x.productId));
    try {
      const data = await bg('PUSH', { items, groupId: state.groupId });
      for (const pid of ids) {
        const entry = state.index.get(pid);
        if (!entry) continue;
        entry.status = 'ok';
        entry.added = true;
        marks.picked.add(pid);
        updateMarkClass(entry);
      }
      const inserted = data.inserted ?? 0;
      const skipped = data.skipped ?? 0;
      const failed = data.failed ?? 0;
      // 新加入的商品已归入当前分组，顺手更新下拉里的计数
      if (state.groupId && inserted) {
        const g = state.groups.find((x) => x.id === state.groupId);
        if (g) g.count = (Number(g.count) || 0) + inserted;
      }
      const parts = [`新增 ${inserted}`];
      if (data.updated) parts.push(`更新 ${data.updated}`);
      if (skipped) parts.push(`跳过 ${skipped}（已存在）`);
      if (failed) parts.push(`失败 ${failed}`);
      pickLog('选品提交成功，本地写入已选标记:', Array.from(ids), '| 接口结果:', parts.join('，'));
      setNotice('ok', `已加入我的选品：${parts.join('，')}`, 6000);
    } catch (err) {
      for (const pid of ids) {
        const entry = state.index.get(pid);
        if (entry && entry.status !== 'ok') {
          entry.status = 'fail';
          entry.added = true;
        }
      }
      setNotice('err', `加入我的选品失败：${err.message}`, 8000);
    } finally {
      state.busy = false;
      renderPanel();
    }
  }

  /* ---------------- DOM 兜底扫描 ---------------- */

  function scanDom() {
    const found = [];
    const seenTitles = new Set(state.items.map((e) => e.item.productName));
    const imgs = document.images;
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      const card = climbToCard(img);
      if (!card) continue;
      const text = (card.innerText || card.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 400) continue;
      if (!/(佣金|赚|月销|已售|销量)/.test(text)) continue;
      if (!/[¥￥]\s*\d/.test(text)) continue;

      const priceMatch = text.match(/[¥￥]\s*([\d,]+(?:\.\d+)?)/);
      const ratioMatch = text.match(/(?:佣金率?|佣金)\s*[:：]?\s*([\d.]+)\s*%/);
      const saleMatch = text.match(/(?:月销|已售|销量)\s*[:：]?\s*([\d.]+[万亿]?)/);
      const titleNode = card.querySelector('[class*="title"], [class*="name"]');
      let title = titleNode ? titleNode.innerText || titleNode.textContent || '' : '';
      title = String(title).replace(/\s+/g, ' ').trim();
      if (!title) title = (img.alt || '').trim();
      if (!title) continue;
      if (seenTitles.has(title)) continue;
      seenTitles.add(title);

      const link = card.querySelector('a[href]');
      let pid = '';
      if (link) {
        try {
          const u = new URL(link.href, location.href);
          pid = u.searchParams.get('product_id') || u.searchParams.get('productId') || '';
        } catch {
          /* ignore */
        }
      }
      if (!pid) pid = 'dom_' + hash(title);

      found.push({
        productId: pid,
        productName: title.slice(0, 120),
        detailUrl: location.href,
        mainImageUrl: img.currentSrc || img.src,
        price: priceMatch ? priceMatch[1].replace(/,/g, '') : null,
        cosRatio: ratioMatch ? ratioMatch[1] : null,
        monthSale: saleMatch ? saleMatch[1] : null
      });
    }
    if (!found.length) {
      setNotice('info', '未从当前页面识别到商品卡片，请滚动列表加载后再试', 4000);
      return;
    }
    addItems(found, 'dom-scan');
    setNotice('ok', `扫描到 ${found.length} 个商品`, 3000);
  }

  function hash(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  /* ---------------- 消息与初始化 ---------------- */

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || !ev.data.__dbxh) return;
    const data = ev.data;
    if (data.type === 'PRODUCTS') {
      state.bridgeAlive = true;
      addItems(data.items || [], data.url);
    } else if (data.type === 'DETAIL') {
      state.bridgeAlive = true;
      queueDetail(data.data);
    } else if (data.type === 'VIDEOS') {
      state.bridgeAlive = true;
      onVideos(data.items || []);
    } else if (data.type === 'BRIDGE_OK') {
      state.bridgeAlive = true;
    }
  });

  // 右键/快捷键触发面板由 popup 消息控制
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'PING') {
      sendResponse({ ok: true, alive: true });
      return;
    }
    if (msg.type === 'TOGGLE_PANEL') {
      setPanelOpen(!state.panelOpen);
      sendResponse({ ok: true });
    } else if (msg.type === 'GET_CAPTURE_COUNT') {
      sendResponse({ ok: true, count: state.items.length });
    } else if (msg.type === 'SCAN_DOM') {
      scanDom();
      sendResponse({ ok: true });
    } else if (msg.type === 'GET_ITEMS') {
      sendResponse({
        ok: true,
        items: state.items.slice(0, 40).map((e) => ({
          id: e.item.productId,
          title: e.item.productName,
          picked: marks.picked.has(e.item.productId),
          banned: marks.banned.has(e.item.productId)
        }))
      });
    } else if (msg.type === 'REFRESH_MARKS') {
      loadMarks(true);
      sendResponse({ ok: true });
    } else if (msg.type === 'PICKED_CHANGED' || msg.type === 'PICK_REMOVED') {
      // 其它标签页选品/移除后由后台广播过来，当前页立即同步标记
      let changed = false;
      for (const raw of msg.productIds || []) {
        const id = String(raw || '');
        if (!id) continue;
        if (msg.type === 'PICK_REMOVED') {
          if (marks.picked.delete(id)) changed = true;
        } else {
          pickedChecked.add(id);
          if (!marks.picked.has(id)) { marks.picked.add(id); changed = true; }
        }
      }
      if (changed) {
        try { scheduleSync(); } catch (e) { /* ignore */ }
      }
      pickLog('收到其它标签页同步:', msg.type, msg.productIds || []);
      try { mountTitleMarks(); } catch (e) { /* ignore */ }
      renderPanel();
      sendResponse({ ok: true });
    }
  });

  async function init() {
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', init, { once: true });
      return;
    }
    ensureUI();
    state.panelOpen = readPanelOpen();
    renderPanel();
    startSyncLoop();

    try {
      const st = await bg('GET_STATE');
      if (st) {
        state.settings = st.settings || state.settings;
        state.auth = st.auth || null;
        renderPanel();
        if (state.auth && state.auth.loggedIn) {
          flushPool();
          flushDetails();
          loadMarks(true);
          loadGroups(true);
        }
      }
    } catch (err) {
      setNotice('err', err.message, 5000);
    }

    // 探测桥接
    window.postMessage({ __dbxh: true, type: 'PING_BRIDGE' }, '*');
  }

  init();
})();

  /* ---------- 插件升级提醒（非强制：顶部黄条；强制：全屏遮罩锁死） ---------- */
  (function checkUpdateNotice() {
    try {
      // 只在顶层页面显示（iframe 内不重复提示）
      if (window.top !== window) return;
      setTimeout(function () {
        chrome.runtime.sendMessage({ type: 'CHECK_UPDATE' }, function (res) {
          try {
            if (chrome.runtime.lastError || !res || !res.ok || !res.data) return;
            var d = res.data;
            if (!d.hasUpdate && !d.force) return;
            var ignored = '';
            try { ignored = localStorage.getItem('dbxh.skipVer') || ''; } catch (e) {}
            if (!d.force && ignored === d.latest) return;
            if (document.getElementById('dbxh-update-host')) return;

            var host = document.createElement('div');
            host.id = 'dbxh-update-host';
            host.style.cssText =
              'all:initial;position:fixed;left:0;top:0;width:100%;height:0;z-index:2147483647;';
            var sr = host.attachShadow({ mode: 'open' });
            var btn = d.url ? d.url : 'http://127.0.0.1:8765/dashboard';
            var notes = (d.notes || '').replace(/</g, '&lt;').slice(0, 90);

            if (d.force) {
              // 强制升级：全屏遮罩，挡掉所有操作
              host.style.height = '100%';
              sr.innerHTML =
                '<style>:host{all:initial}' +
                '.mask{position:fixed;inset:0;background:rgba(15,18,28,.72);display:flex;align-items:center;justify-content:center;' +
                'font:14px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;z-index:2147483647}' +
                '.box{width:420px;max-width:92vw;background:#fff;border-radius:14px;padding:26px 24px;text-align:center;' +
                'box-shadow:0 16px 48px rgba(0,0,0,.28)}' +
                '.t{font-size:17px;font-weight:700;color:#1f2329;margin-bottom:10px}' +
                '.v{color:#f53f3f;font-weight:700}' +
                '.n{color:#5c6270;font-size:13px;margin-bottom:18px;word-break:break-all}' +
                'a.go{display:inline-block;background:#FF3D6E;color:#fff;text-decoration:none;padding:10px 26px;' +
                'border-radius:999px;font-weight:600}' +
                '.tip{margin-top:12px;font-size:12px;color:#9096a3}</style>' +
                '<div class="mask"><div class="box">' +
                '<div class="t">插件需要升级后使用</div>' +
                '<div class="n">当前版本 <span class="v">v' + d.current + '</span>，最新版本 <span class="v">v' + d.latest + '</span><br>' +
                (notes ? notes + '<br>' : '') +
                '旧版本功能已停用，请下载安装最新版。</div>' +
                '<a class="go" href="' + btn + '" target="_blank" rel="noreferrer">立即下载 v' + d.latest + '</a>' +
                '<div class="tip">安装后在扩展管理页点「刷新」</div>' +
                '</div></div>';
            } else {
              sr.innerHTML =
                '<style>:host{all:initial}' +
                '.bar{position:fixed;left:0;right:0;top:0;z-index:2147483647;display:flex;align-items:center;gap:10px;' +
                'background:#fff7e6;border-bottom:1px solid #ffd591;padding:8px 14px;' +
                'font:13px/1.4 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#874d00}' +
                '.bar b{color:#d46b08}.sp{flex:1}' +
                'a.go{color:#fff;background:#fa8c16;text-decoration:none;padding:4px 12px;border-radius:999px;font-weight:600}' +
                '.x{cursor:pointer;color:#ad8b65;font-size:16px;line-height:1;padding:0 2px}</style>' +
                '<div class="bar"><span>发现新版本 <b>v' + d.latest + '</b>（当前 v' + d.current + '）' +
                (notes ? ' · ' + notes : '') + '</span>' +
                '<span class="sp"></span>' +
                '<a class="go" href="' + btn + '" target="_blank" rel="noreferrer">立即下载</a>' +
                '<span class="x" title="本版本不再提示">✕</span></div>';
              // 顶部条会盖住页面，给 body 让位
              try { document.documentElement.style.paddingTop = '34px'; } catch (e) {}
              var closeEl = sr.querySelector('.x');
              if (closeEl) closeEl.addEventListener('click', function () {
                try { localStorage.setItem('dbxh.skipVer', d.latest); } catch (e) {}
                try { document.documentElement.style.paddingTop = ''; } catch (e) {}
                host.remove();
              });
            }
            document.documentElement.appendChild(host);
            console.log('[抖包选品] 插件版本提示:', d.current, '→', d.latest, d.force ? '(强制)' : '');
          } catch (e) { /* ignore */ }
        });
      }, 1800);
    } catch (e) { /* ignore */ }
  })();
