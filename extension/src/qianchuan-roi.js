/**
 * 千川创建页工具：ROI 工具条、计划名填充，以及创建页的日预算缓存与素材标题一键填充。
 * 运行世界：隔离世界（content script）。
 * 职责：
 *  1) 在「控成本(净成交ROI)」区域插入倍数下拉 + 退货率 + 确认，按
 *     保本 ROI = 1 / (佣金率 × (1-10%) × (1-退货率)) × 倍数 写入目标 ROI；
 *  2) 提供「填入计划名」按钮，生成 日期(佣12.5%--保本3.33)。
 *  3) 创建页：投放日预算记忆上次值（无缓存默认 300，输入框为空时自动填入）；
 *     标题模块注入「一键填充标题」，按页面已添加的标题行数逐行填充商品话题。
 * 佣金率优先取抖包商品池（background: GET_PRODUCT_COMMISSION），取不到再人工补录；
 * 标题话题优先取商品池 topics（background: GET_PRODUCT_TOPICS）。
 * 逻辑移植自 dousing 扩展 qianchuan-creation.js，仅保留上述功能，不包含一键创建流程。
 */
(() => {
  'use strict';
  if (window.__DBXH_QC_ROI_LOADED__) return;
  window.__DBXH_QC_ROI_LOADED__ = true;

  const LOG = '[抖包选品·千川ROI]';
  const CREATE_PATH = '/uni-creation/product';
  const UNI_PROM_PATH = '/creation/uni-prom-product';
  const PLATFORM_FEE = 0.1;
  const MULTIPLIERS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1, 1.2];

  const K_MULTIPLIER = 'dbxh.qc.roiMultiplier';
  const K_RETURN_RATE = 'dbxh.qc.returnRate';
  const K_MANUAL_RATES = 'dbxh.qc.commissionRates';
  const K_LAST_BUDGET = 'dbxh.qc.lastBudget';

  const DEFAULT_BUDGET = 300;

  const ROI_INPUT_SEL = '.roi2-roi-input .oc-input-group-wrap input';
  const TOOLBAR_ID = 'dbxh-qc-roi-container';
  const PLAN_BTN_ID = 'dbxh-qc-plan-name-btn';
  const BUDGET_INPUT_SEL = '.budget-field input.ovui-input';
  const TITLE_CONTAINER_SEL = '.procedure-creative-titles-container';
  const TITLE_TOOLS_ID = 'dbxh-qc-title-tools';

  const state = {
    multiplier: 1,
    returnRate: 15, // 百分比，如 15 表示 15%
    manualRates: {}, // { 商品ID: 百分比 }
    lastCalculatedROI: null,
    prevRoi2: null,
    autoFillAt: 0,
    autoFillBusy: false,
    autoFillTask: null,
    confirmTask: null,
    confirmBtn: null,
    toolbarHost: null,
    planHost: null,
    budget: DEFAULT_BUDGET,
    titleHost: null,
    titleTask: null
  };

  const rateCache = new Map(); // 本次页面会话的商品佣金率缓存（百分比）

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isCreatePage() {
    return location.pathname === CREATE_PATH;
  }

  function isUniPromPage() {
    return location.pathname.replace(/\/+$/, '') === UNI_PROM_PATH;
  }

  // 创建页路径可能因新建/切换投放方式变化（/uni-creation/product、/creation/uni-prom-product 等），
  // 预算和标题工具改为按页面结构识别，避免路由变化导致不注入
  function isCreationFormPage() {
    const path = location.pathname;
    if (path.indexOf('/creation/') !== -1 || path.indexOf('/uni-creation/') !== -1) return true;
    return !!document.querySelector(TITLE_CONTAINER_SEL) || !!document.querySelector('.budget-field');
  }

  function getFirstProductId() {
    const firstItem = document.querySelector(
      '.create-product-add-group-list-content .create-product-add-group-list-item'
    );
    if (!firstItem) return null;
    const idSpan = firstItem.querySelector('.prod-id .oc-typography-value-int');
    const text = (idSpan && (idSpan.innerText || idSpan.textContent)) || '';
    const m = String(text).match(/ID\s*[:：]\s*(\d+)/);
    return m ? m[1] : null;
  }

  function getFirstProductName() {
    const firstItem = document.querySelector(
      '.create-product-add-group-list-content .create-product-add-group-list-item'
    );
    if (!firstItem) return '';
    const nameSpan = firstItem.querySelector(
      '.product-content-container .header .oc-typography-value-int'
    );
    return nameSpan ? String(nameSpan.textContent || '').trim() : '';
  }

  function readRoiInput() {
    return document.querySelector(ROI_INPUT_SEL) ||
      document.querySelector('.roi2-roi-input input');
  }

  function writeROIValue(value) {
    const input = readRoiInput();
    if (!input) return;
    input.value = Number(value).toFixed(2);
    input.dispatchEvent(new Event('input', { bubbles: false }));
  }

  // ---------- 存储 ----------

  async function loadSettings() {
    try {
      const data = await chrome.storage.local.get([
        K_MULTIPLIER, K_RETURN_RATE, K_MANUAL_RATES, K_LAST_BUDGET
      ]);
      const m = Number(data[K_MULTIPLIER]);
      if (MULTIPLIERS.includes(m)) state.multiplier = m;
      const r = Number(data[K_RETURN_RATE]);
      if (!Number.isNaN(r) && r >= 0 && r < 100) state.returnRate = r;
      const rates = data[K_MANUAL_RATES];
      if (rates && typeof rates === 'object') state.manualRates = rates;
      const budget = Number(data[K_LAST_BUDGET]);
      if (Number.isFinite(budget) && budget > 0) state.budget = budget;
    } catch (e) {
      console.warn(LOG, '读取设置失败', e);
    }
  }

  function saveSetting(key, value) {
    try {
      chrome.storage.local.set({ [key]: value });
    } catch (e) {
      /* 扩展被重载后 context 失效，忽略 */
    }
  }

  async function saveManualRate(productId, pct) {
    state.manualRates[productId] = pct;
    saveSetting(K_MANUAL_RATES, state.manualRates);
  }

  // ---------- 佣金率 / ROI 计算 ----------

  function sendRuntimeMessage(msg) {
    return new Promise((resolve) => {
      try {
        if (!chrome.runtime || !chrome.runtime.id) return resolve(null);
        chrome.runtime.sendMessage(msg, (resp) => {
          void chrome.runtime.lastError;
          resolve(resp || null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function fetchCommissionFromBackend(productId) {
    const resp = await sendRuntimeMessage({
      type: 'GET_PRODUCT_COMMISSION',
      payload: { productId }
    });
    if (!resp || !resp.ok || !resp.data || !(resp.data.commissionRate > 0)) return null;
    // 后端返回 0-1，这里统一成百分比
    return Math.round(Number(resp.data.commissionRate) * 10000) / 100;
  }

  async function resolveCommissionRate(productId) {
    if (rateCache.has(productId)) return rateCache.get(productId);
    const remote = await fetchCommissionFromBackend(productId);
    if (remote) {
      rateCache.set(productId, remote);
      return remote;
    }
    const manual = Number(state.manualRates[productId]);
    if (manual > 0) {
      rateCache.set(productId, manual);
      return manual;
    }
    const input = await promptCommissionRate(productId);
    if (!(input > 0)) return null;
    rateCache.set(productId, input);
    await saveManualRate(productId, input);
    return input;
  }

  // 保本 ROI（不含倍数）：1 / (佣金率 × (1-技术费10%) × (1-退货率))
  function calculateBaseROI(ratePct, returnRatePct) {
    const rate = ratePct > 1 ? ratePct / 100 : ratePct;
    const ret = Number(returnRatePct) / 100;
    if (!(rate > 0) || !(ret >= 0 && ret < 1)) return null;
    return 1 / (rate * (1 - PLATFORM_FEE) * (1 - ret));
  }

  function formatRatePct(ratePct) {
    return String(Number(Number(ratePct).toFixed(2)));
  }

  // ---------- 佣金率补录弹窗（Shadow DOM，避免污染页面样式） ----------

  function promptCommissionRate(productId) {
    return new Promise((resolve) => {
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;inset:0;z-index:2147483000;';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `
        <style>
          :host { all: initial; }
          .mask { position: fixed; inset: 0; background: rgba(0,0,0,.45); display: flex;
                  align-items: center; justify-content: center; font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
          .dialog { width: 360px; box-sizing: border-box; background: #fff; border-radius: 8px;
                    padding: 24px; box-shadow: 0 8px 30px rgba(0,0,0,.18); color: #333; }
          .title { font-size: 15px; font-weight: 500; margin-bottom: 16px; }
          .pid { font-size: 13px; color: #666; margin-bottom: 12px; }
          .pid b { color: #333; font-weight: 500; }
          input { width: 100%; box-sizing: border-box; padding: 8px 12px; font-size: 14px;
                  border: 1px solid #d9d9d9; border-radius: 4px; outline: none; }
          input:focus { border-color: #1677ff; }
          .err { min-height: 18px; margin-top: 4px; font-size: 12px; color: #ff4d4f; }
          .actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
          button { padding: 6px 20px; font-size: 14px; border-radius: 4px; cursor: pointer; }
          .cancel { border: 1px solid #d9d9d9; background: #fff; color: #666; }
          .ok { border: none; background: #1677ff; color: #fff; }
        </style>
        <div class="mask">
          <div class="dialog">
            <div class="title">未取到佣金率，请手动输入</div>
            <div class="pid">商品ID：<b></b></div>
            <input type="text" placeholder="佣金率（如 12.5，单位 %）" />
            <div class="err"></div>
            <div class="actions">
              <button class="cancel" type="button">取消</button>
              <button class="ok" type="button">确认</button>
            </div>
          </div>
        </div>`;
      root.querySelector('.pid b').textContent = productId || '-';
      document.body.appendChild(host);

      const input = root.querySelector('input');
      const err = root.querySelector('.err');
      const close = (value) => {
        try { host.remove(); } catch (e) { /* ignore */ }
        resolve(value);
      };
      root.querySelector('.cancel').addEventListener('click', () => close(null));
      root.querySelector('.ok').addEventListener('click', () => {
        const pct = parseFloat(String(input.value || '').trim());
        if (!(pct > 0 && pct <= 100)) {
          err.textContent = '请输入 0~100 之间的佣金率';
          return;
        }
        close(Math.round(pct * 100) / 100);
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') root.querySelector('.ok').click();
      });
      input.focus();
    });
  }

  // ---------- ROI 工具条 ----------

  function createShadowHost(id, hostStyle, css) {
    const host = document.createElement('div');
    host.id = id;
    Object.assign(host.style, hostStyle);
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = css;
    root.appendChild(style);
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    root.appendChild(wrap);
    host.__wrap = wrap;
    return host;
  }

  function renderToolbar() {
    const roiContainer = document.getElementById('pricing-bid-roi2-goal');
    if (!roiContainer) return;
    if (state.toolbarHost && roiContainer.contains(state.toolbarHost)) return;

    const host = createShadowHost(TOOLBAR_ID, {
      display: 'inline-flex',
      alignItems: 'center',
      marginTop: '8px',
      flexWrap: 'wrap'
    }, `
      :host { all: initial; }
      .wrap { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #333;
              font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
      select, input, button { font-size: 12px; border-radius: 4px; padding: 4px 8px; box-sizing: border-box; }
      select, input { border: 1px solid #d9d9d9; background: #fff; color: #333; }
      select { cursor: pointer; }
      input { width: 72px; }
      button { border: 1px solid #1677ff; background: #1677ff; color: #fff; cursor: pointer; }
      button:hover { background: #4096ff; }
      button:disabled { opacity: .6; cursor: not-allowed; }
      .tip { color: #8a919f; font-size: 11px; }
    `);

    const wrap = host.__wrap;

    const label1 = document.createElement('span');
    label1.textContent = 'ROI倍数';
    const select = document.createElement('select');
    MULTIPLIERS.forEach((m) => {
      const opt = document.createElement('option');
      opt.value = String(m);
      opt.textContent = m + '倍';
      select.appendChild(opt);
    });
    select.value = String(state.multiplier);
    select.addEventListener('change', () => {
      state.multiplier = Number(select.value);
      saveSetting(K_MULTIPLIER, state.multiplier);
    });

    const label2 = document.createElement('span');
    label2.textContent = '退货率%';
    const rateInput = document.createElement('input');
    rateInput.type = 'number';
    rateInput.min = '0';
    rateInput.max = '99';
    rateInput.step = '0.1';
    rateInput.value = String(state.returnRate);
    rateInput.addEventListener('change', () => {
      const v = parseFloat(rateInput.value);
      if (!Number.isNaN(v) && v >= 0 && v < 100) {
        state.returnRate = v;
        saveSetting(K_RETURN_RATE, v);
      } else {
        rateInput.value = String(state.returnRate);
      }
    });

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.textContent = '确认';
    confirmBtn.addEventListener('click', () => {
      state.confirmTask = handleConfirmClick(confirmBtn);
    });
    state.confirmBtn = confirmBtn;

    const tip = document.createElement('span');
    tip.className = 'tip';
    tip.textContent = '净成交ROI弹框出现时自动填入目标并确认';

    wrap.appendChild(label1);
    wrap.appendChild(select);
    wrap.appendChild(label2);
    wrap.appendChild(rateInput);
    wrap.appendChild(confirmBtn);
    wrap.appendChild(tip);

    const analysis = roiContainer.querySelector('.uni-roi-analysis');
    if (analysis) {
      roiContainer.insertBefore(host, analysis);
    } else {
      roiContainer.appendChild(host);
    }
    state.toolbarHost = host;
  }

  async function handleConfirmClick(btn) {
    const productId = getFirstProductId();
    if (!productId) {
      alert('请先添加商品');
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const rate = await resolveCommissionRate(productId);
      if (!rate) return;
      const baseROI = calculateBaseROI(rate, state.returnRate);
      if (baseROI === null) {
        alert('佣金率无效');
        return;
      }
      const finalROI = baseROI * state.multiplier;
      state.lastCalculatedROI = Number(finalROI.toFixed(2));
      writeROIValue(state.lastCalculatedROI);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ---------- 切到「控成本」时自动确认一次 ----------

  function isROI2Selected() {
    const list = Array.from(document.querySelectorAll(
      "div[data-e2e='oc_emptyKey_uni-creation/product_o_radio_group'] > .ovui-radio-item"
    ));
    const checkedIdx = list.findIndex((item) => item.classList.contains('ovui-radio-item--checked'));
    // 部分账号只有一个「控成本投放」选项，选中项在索引 0
    if (list.length === 1) {
      const txt = String(list[0].textContent || '').replace(/\s+/g, '');
      return checkedIdx === 0 && txt.indexOf('控成本') !== -1;
    }
    return checkedIdx === 1;
  }

  function fillRoiDefaultOnCostSwitch() {
    const roi2 = isROI2Selected();
    if (state.prevRoi2 === null) {
      state.prevRoi2 = roi2;
      return;
    }
    const transIn = roi2 && !state.prevRoi2;
    state.prevRoi2 = roi2;
    if (transIn) triggerAutoFill();
  }

  function triggerAutoFill() {
    if (state.autoFillTask) return state.autoFillTask;
    const task = computeRoiAndFill();
    state.autoFillTask = task;
    const clear = () => {
      if (state.autoFillTask === task) state.autoFillTask = null;
    };
    task.then(clear, clear);
    return task;
  }

  async function computeRoiAndFill() {
    // 切入控成本的瞬间只自动点一次「确认」，4 秒内不重复触发
    if (state.autoFillBusy || (state.autoFillAt && Date.now() - state.autoFillAt < 4000)) return;
    if (!isROI2Selected()) return;
    state.autoFillBusy = true;
    try {
      const productId = getFirstProductId();
      if (!productId) {
        console.warn(LOG, '未找到第一个商品，跳过自动确认');
        return;
      }
      // 页面切入控成本后会异步写入一个默认 ROI；等输入框值连续两次一致再点确认，
      // 避免我们写入后被页面默认值覆盖；最多等 4 秒。
      const deadline = Date.now() + 4000;
      let prevVal = null;
      while (Date.now() < deadline) {
        if (!isROI2Selected()) return;
        const input = readRoiInput();
        if (input) {
          const v = String(input.value || '').trim();
          if (v !== '' && v !== '0') {
            if (prevVal === v) break;
            prevVal = v;
          } else {
            prevVal = '';
          }
        }
        await sleep(200);
      }
      const inputNow = readRoiInput();
      const baselineVal = inputNow ? String(inputNow.value || '').trim() : '';
      state.autoFillAt = Date.now();
      if (!state.confirmBtn) return;
      state.confirmBtn.click();
      if (state.confirmTask) {
        try { await state.confirmTask; } catch (e) { /* ignore */ }
      }
      watchRoiOverwrite(baselineVal);
    } finally {
      state.autoFillBusy = false;
    }
  }

  // 页面默认值晚到覆盖目标 ROI 时补写一次（仅当当前值≈点击前的默认值）
  let roiWatchTimer = 0;
  function watchRoiOverwrite(baselineVal) {
    if (roiWatchTimer) return;
    const started = Date.now();
    const step = () => {
      roiWatchTimer = 0;
      if (Date.now() - started > 2500) return;
      try {
        const input = readRoiInput();
        const target = state.lastCalculatedROI;
        if (input && target != null && !Number.isNaN(target) && document.activeElement !== input) {
          const cur = parseFloat(String(input.value || '').trim());
          const base = parseFloat(String(baselineVal || '').trim());
          if (!Number.isNaN(cur) && !Number.isNaN(base) &&
            Math.abs(cur - target) >= 0.005 && Math.abs(cur - base) < 0.005) {
            console.log(LOG, '页面默认值覆盖了目标ROI(' + cur + '→' + target + ')，补写一次');
            writeROIValue(target);
          }
        }
      } catch (e) {
        /* ignore */
      }
      roiWatchTimer = setTimeout(step, 300);
    };
    roiWatchTimer = setTimeout(step, 700);
  }

  // 直接监听投放方式 radio，比轮询更快触发；无需等待下一轮 tick
  function bindRadioClick() {
    if (window.__DBXH_QC_ROI_RADIO_BOUND__) return;
    window.__DBXH_QC_ROI_RADIO_BOUND__ = true;
    document.addEventListener('click', (e) => {
      const item = e.target && e.target.closest
        ? e.target.closest('.ovui-radio-item, [data-e2e*="uni-creation/product_o_radio_group"] .ovui-radio-item')
        : null;
      if (!item) return;
      const txt = String(item.textContent || '').replace(/[^\u4e00-\u9fa5]/g, '');
      if (txt.indexOf('控成本') >= 0) {
        // 日预算输入框只有切到「控成本投放」后才渲染，切过去后多补几次
        [300, 800, 1500, 2500].forEach((delay) => setTimeout(autoFillBudget, delay));
        if (!isUniPromPage()) setTimeout(() => triggerAutoFill(), 350);
      } else if (txt.indexOf('放量') >= 0) {
        state.prevRoi2 = false;
      }
    }, true);
  }

  // ---------- 填入计划名 ----------

  function renderPlanNameBtn() {
    const baseInfo = document.getElementById('baseInfo');
    if (!baseInfo) return;
    const inputWrap = baseInfo.querySelector('.oc-input-group-wrap');
    if (!inputWrap) return;
    if (state.planHost && inputWrap.contains(state.planHost)) return;

    const host = createShadowHost(PLAN_BTN_ID, {
      display: 'inline-block',
      marginLeft: '8px',
      verticalAlign: 'middle'
    }, `
      :host { all: initial; }
      .wrap { display: inline-block; }
      button { padding: 6px 16px; font-size: 14px; font-weight: 500; border: none; border-radius: 4px;
               background: #1677ff; color: #fff; cursor: pointer;
               font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
      button:hover { background: #4096ff; }
      button:disabled { opacity: .6; cursor: not-allowed; }
    `);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '填入计划名';
    btn.addEventListener('click', () => fillPlanName(btn));
    host.__wrap.appendChild(btn);

    inputWrap.appendChild(host);
    state.planHost = host;
  }

  async function fillPlanName(btn) {
    const productId = getFirstProductId();
    if (!productId) {
      alert('请先添加商品');
      return;
    }
    btn.disabled = true;
    const oldText = btn.textContent;
    btn.textContent = '生成中…';
    try {
      const rate = await resolveCommissionRate(productId);
      if (!rate) return;
      const baseROI = calculateBaseROI(rate, state.returnRate);
      if (baseROI === null) {
        alert('佣金率无效');
        return;
      }
      const now = new Date();
      const dateStr = now.getFullYear() + '-' +
        String(now.getMonth() + 1).padStart(2, '0') + '-' +
        String(now.getDate()).padStart(2, '0') + '_' +
        String(now.getHours()).padStart(2, '0') + ':' +
        String(now.getMinutes()).padStart(2, '0') + ':' +
        String(now.getSeconds()).padStart(2, '0');
      const planName = `${dateStr}(佣${formatRatePct(rate)}%--保本${baseROI.toFixed(2)})`;

      const baseInfo = document.getElementById('baseInfo');
      const input = baseInfo && baseInfo.querySelector('.oc-input-group-wrap input');
      if (input) {
        input.value = planName;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        console.log(LOG, '计划名已生成：' + planName);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  // ---------- 日预算（全域推广页）----------

  // 页面可能同时渲染多份布局（隐藏+显示），优先取可见的那个输入框
  function readBudgetInput() {
    const list = Array.from(document.querySelectorAll(BUDGET_INPUT_SEL));
    return list.find((el) => el.getClientRects().length > 0) || list[0] || null;
  }

  // React 受控输入必须走原生 value setter + 冒泡 input 事件，直接赋值会被组件重置
  function setNativeInputValue(input, value) {
    const proto = Object.getPrototypeOf(input);
    const desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(input, String(value));
    else input.value = String(value);
  }

  function writeBudgetValue(input, value) {
    if (!input) return;
    setNativeInputValue(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // 输入框为空时自动填入缓存值（无缓存默认 300），只在空值时填，不覆盖用户输入
  function autoFillBudget() {
    const input = readBudgetInput();
    if (!input) return;
    if (String(input.value || '').trim()) return;
    const val = Number(state.budget) > 0 ? Number(state.budget) : DEFAULT_BUDGET;
    writeBudgetValue(input, val);
    console.log(LOG, '投放日预算已自动填入 ' + val);
    // 刚切到控成本时组件可能异步重置，稍后再校验补写一次
    setTimeout(() => {
      const again = readBudgetInput();
      if (again && !String(again.value || '').trim()) writeBudgetValue(again, val);
    }, 400);
  }

  // 记住用户手动修改的日预算，下次进页面自动带入
  function bindBudgetObserver() {
    if (window.__DBXH_QC_BUDGET_BOUND__) return;
    window.__DBXH_QC_BUDGET_BOUND__ = true;
    const handler = (e) => {
      const t = e.target;
      if (!t || !t.closest || !t.closest('.budget-field')) return;
      if (!e.isTrusted) return; // 忽略脚本/页面写入
      const v = parseFloat(String(t.value || '').trim());
      if (v > 0) {
        state.budget = v;
        saveSetting(K_LAST_BUDGET, v);
      }
    };
    document.addEventListener('input', handler, true);
    document.addEventListener('change', handler, true);
    // 点「发布计划」时再兜底存一次，覆盖通过步进器/组件修改（非 isTrusted input）的情况
    document.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('button') : null;
      if (!btn) return;
      if (!String(btn.textContent || '').includes('发布')) return;
      const input = readBudgetInput();
      const v = parseFloat(String((input && input.value) || '').trim());
      if (v > 0) {
        state.budget = v;
        saveSetting(K_LAST_BUDGET, v);
      }
    }, true);
  }

  // ---------- 标题一键填充 ----------

  // 以待填入的标题行为准（用户在页面上点「添加标题」加了几行就填几行）
  function readTitleInputs() {
    const box = document.querySelector(TITLE_CONTAINER_SEL);
    if (!box) return [];
    return Array.from(box.querySelectorAll('input, textarea')).filter((el) => {
      if (el.disabled) return false;
      if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) return false;
      return true;
    });
  }

  function normalizeTopic(t) {
    return String(t == null ? '' : t).replace(/^[#＃\s]+/, '').trim();
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = a[i];
      a[i] = a[j];
      a[j] = tmp;
    }
    return a;
  }

  // 与后端补素材标题一致：用 4 个话题拼「#话题1 #话题2 …」，同批次去重
  function buildTitles(topics, count) {
    const pool = Array.from(new Set((topics || []).map(normalizeTopic).filter(Boolean)));
    if (!pool.length) return [];
    const titles = [];
    const used = new Set();
    let guard = 0;
    while (titles.length < count && guard < count * 30) {
      guard += 1;
      const picked = shuffle(pool).slice(0, Math.min(pool.length, 4));
      let title = picked.map((t) => '#' + t).join(' ');
      if (title.length > 55 && picked.length > 3) {
        title = picked.slice(0, 3).map((t) => '#' + t).join(' ');
      }
      if (title.length < 5 || used.has(title)) continue;
      used.add(title);
      titles.push(title);
    }
    if (!titles.length) return [];
    // 话题组合不足时循环复用，保证标题行数与配置一致
    const out = titles.slice();
    let i = 0;
    while (out.length < count) {
      out.push(titles[i % titles.length]);
      i += 1;
    }
    return out;
  }

  function writeTitleInput(input, title) {
    if (!input) return;
    input.focus();
    input.value = title;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.blur();
  }

  function setTitleStatus(el, text) {
    if (el) el.textContent = text || '';
  }

  async function fillTitles(btn, statusEl) {
    const productId = getFirstProductId();
    if (!productId) {
      alert('请先添加投放商品');
      return;
    }
    // 标题数量 = 页面上已添加的标题行数
    const inputs = readTitleInputs();
    if (!inputs.length) {
      alert('请先点上方「添加标题」添加标题行，再一键填充');
      return;
    }
    const count = inputs.length;
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '生成中…';
    setTitleStatus(statusEl, '获取商品话题…');
    try {
      const resp = await sendRuntimeMessage({
        type: 'GET_PRODUCT_TOPICS',
        payload: { productId, productName: getFirstProductName() }
      });
      if (!resp || !resp.ok) {
        setTitleStatus(statusEl, '获取话题失败');
        alert('获取商品话题失败：' + ((resp && resp.error) || '请检查插件登录状态'));
        return;
      }
      const topics = (resp.data && resp.data.topics) || [];
      if (!topics.length) {
        setTitleStatus(statusEl, '商品话题为空');
        alert('未获取到商品话题，无法生成标题');
        return;
      }
      const titles = buildTitles(topics, count);
      if (!titles.length) {
        setTitleStatus(statusEl, '商品话题不足');
        alert('商品话题不足，无法生成标题');
        return;
      }
      const n = Math.min(count, titles.length);
      setTitleStatus(statusEl, '填充 ' + n + ' 个标题…');
      for (let i = 0; i < n; i += 1) {
        writeTitleInput(inputs[i], titles[i]);
        await sleep(120);
      }
      setTitleStatus(statusEl, '已填入 ' + n + ' 个标题');
      const doneText = '已填入 ' + n + ' 个标题';
      setTimeout(() => {
        if (statusEl && statusEl.textContent === doneText) setTitleStatus(statusEl, '');
      }, 3000);
      console.log(LOG, '已填入标题：', titles.slice(0, n));
    } catch (e) {
      console.warn(LOG, '生成标题失败', e);
      setTitleStatus(statusEl, '生成失败');
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  function renderTitleTools() {
    const box = document.querySelector(TITLE_CONTAINER_SEL);
    if (!box) return;
    const header = box.querySelector('.header');
    if (!header) return;
    if (state.titleHost && header.contains(state.titleHost)) return;

    const host = createShadowHost(TITLE_TOOLS_ID, {
      display: 'inline-flex',
      alignItems: 'center',
      marginLeft: '12px',
      verticalAlign: 'middle'
    }, `
      :host { all: initial; }
      .wrap { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #333;
              font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
      button { padding: 5px 12px; font-size: 12px; border: none; border-radius: 4px;
               background: #1677ff; color: #fff; cursor: pointer; }
      button:hover { background: #4096ff; }
      button:disabled { opacity: .6; cursor: not-allowed; }
      .status { color: #8a919f; font-size: 11px; }
    `);

    const wrap = host.__wrap;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '一键填充标题';

    const status = document.createElement('span');
    status.className = 'status';

    btn.addEventListener('click', () => {
      if (state.titleTask) return;
      const task = fillTitles(btn, status);
      state.titleTask = task;
      const clear = () => {
        if (state.titleTask === task) state.titleTask = null;
      };
      task.then(clear, clear);
    });

    wrap.appendChild(btn);
    wrap.appendChild(status);

    header.appendChild(host);
    state.titleHost = host;
    console.log(LOG, '标题工具已注入');
  }

  // ---------- 启动 ----------

  function tick() {
    // 预算和标题工具按页面结构识别，不依赖具体路由
    if (isCreationFormPage()) {
      autoFillBudget();
      renderTitleTools();
    }
    if (!isCreatePage()) return;
    renderToolbar();
    renderPlanNameBtn();
    fillRoiDefaultOnCostSwitch();
  }

  (async () => {
    await loadSettings();
    bindRadioClick();
    bindBudgetObserver();
    tick();
    setInterval(tick, 800);
    console.log(LOG, '已加载', location.pathname, '创建页=' + isCreationFormPage());
  })();
})();
