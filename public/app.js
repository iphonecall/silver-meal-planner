/* app.js — 银发助餐点规划师 前端（原生 JS，无构建）
   读 POST /api/audit 的 report（schema audit-report/v1）渲染 P2–P7。
   地图：若有 AMAP_JS_KEY → 高德 JS API 2.0（Map/Marker/Polygon/DistrictSearch）；否则用「坐标散点示意图」（SVG）。 */

const state = {
  report: null,
  demo: true,            // 是否演示模式
  weights: { covered_elderly: 0.50, reach_rate_15min: 0.30, equity: 0.15, overlap_penalty: 0.05 },
  candidatesPool: null,  // 候选点池（自动候选 + 自定义候选）
  selectedIds: null,     // 已勾选候选 id；null = 全选
  threshold: 15,
  street: '望京街道',
  map: null, mapLayers: [], useAmap: false,
  picking: false,        // 地图选点模式
  _datasetKey: '',       // 用于识别地点/模式/数据底座切换后重置候选池
  _pickHandler: null,
  // 阶段 1：数据底座
  datasets: [],          // 内置数据底座列表
  datasetId: '',         // '' | 内置 id | '__imported__'
  dataset: null,         // 当前数据底座对象（内置加载或导入）
  datasetRev: 0,         // 数据底座变更计数，用于重置候选点池
  // 阶段 2：步行精度与任务
  walkMode: 'fast',
  jobId: null,
  jobTimer: null,
  jobRunning: false,
  // 阶段 3/4：场地核实与成本测算
  onlyVerified: false,
  costAssumptions: null,      // 当前生效的 6 项成本假设
  costDefaults: null,         // 配置内的示例参数
  costRanges: null,
  costLabels: null,           // { assumptions, plan }
  costPolicy: null,
  costNoteCfg: '',
  costFormBuilt: false,
  costRunTimer: null,
  costSaveTimer: null,
  venueLedger: null,          // 当前街道场地台账
  _ledgerStreet: '',
  venueModal: null,           // { type:'candidate'|'existing', key, row }
  budgetCapex: null,          // 预算内选组合的改造投入预算（元）；null = 用配置默认值
  schemeIdx: 0,               // 「补在哪」当前展示第几套方案
  _runSeq: 0,
};

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const pct = (x) => (Number(x || 0) * 100).toFixed(1) + '%';
const num = (n) => Number(n || 0).toLocaleString('zh-CN');
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const distText = (p) => (p.dist_min == null
  ? '周边无现有助餐点'
  : `${p.dist_min} 分钟（${p.dist_source === 'real' ? '真实步行' : '直线近似'}）`);

/* ---------------- 初始化 ---------------- */
async function init() {
  // 元信息（demoOnly / 是否有 Key）
  try {
    const m = await (await fetch('/api/meta')).json();
    state.demo = m.demoOnly;
    document.getElementById('demoSelect').value = state.demo ? 'demo' : 'live';
    const cc = m.config?.cost || {};
    state.costDefaults = cc.defaults || null;
    state.costRanges = cc.ranges || null;
    state.costPolicy = cc.subsidy_policy || null;
    state.costNoteCfg = cc.note || '';
  } catch { /* ignore */ }

  await loadDatasets();
  await loadVenueLedger('望京街道');
  bindEvents();
  updateWalkModeUI();
  // 地点输入联想 + 自定义候选点地址联想
  attachTips($('#street'), $('#streetTips'), (t) => {
    $('#street').value = tipQuery(t);
    state.street = tipQuery(t);
    run();
  });
  attachTips($('#candAddr'), $('#candTips'), (t) => {
    $('#candAddr').value = tipQuery(t);
    $('#candAddr').focus();
  });
  await run({ initial: true });
  await loadLogs();

  // 如果高德 JS API 晚到（async 脚本），再初始化一次地图
  let tries = 0;
  const waitAmap = setInterval(() => {
    tries++;
    if (window.AMap && window.__AMAP_CFG__?.hasJs) { clearInterval(waitAmap); state.useAmap = true; renderMap(); }
    if (tries > 40) clearInterval(waitAmap);
  }, 250);
  // 窗口尺寸变化后让地图重新适配
  window.addEventListener('resize', () => { if (state.map) state.map.resize(); });
  window.addEventListener('beforeprint', () => {
    if (state.map) state.map.resize();
    // 打印时展开所有默认收起的明细区，打完恢复
    if (!window._printOpened) {
      window._printOpened = $$('.fold-section').filter((d) => !d.open);
      window._printOpened.forEach((d) => { d.open = true; });
    }
  });
  window.addEventListener('afterprint', () => {
    if (window._printOpened) {
      window._printOpened.forEach((d) => { d.open = false; });
      window._printOpened = null;
    }
  });
}

function bindEvents() {
  // 开始审计
  $('#btnAudit').addEventListener('click', () => {
    hideTips();
    state.street = $('#street').value.trim() || '望京街道';
    state.threshold = Number($('#threshold').value) || 15;
    run();
  });
  // 回车直接审计
  $('#street').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('#btnAudit').click(); }
  });
  // 自定义候选点：地址加入 / 地图点选
  $('#btnAddCand').addEventListener('click', () => addCandidateByAddress());
  $('#candAddr').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addCandidateByAddress(); }
  });
  $('#btnPickMap').addEventListener('click', () => toggleMapPick());
  // 顶栏导出菜单（简报 / 核查表 / 摘要 / JSON / 打印）
  const exportMenu = $('#exportMenu');
  const exportBtn = $('#btnExportMenu');
  exportBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    exportMenu.hidden = !exportMenu.hidden;
    exportBtn.setAttribute('aria-expanded', String(!exportMenu.hidden));
  });
  $('#menuSummary').addEventListener('click', async () => {
    exportMenu.hidden = true;
    if (!state.report) return;
    const btn = $('#menuSummary');
    const text = buildSummaryText(state.report);
    const ok = await copyText(text, btn);
    if (!ok) {
      showCopyFallback(text);
      const prev = btn.dataset.orig || btn.textContent;
      btn.dataset.orig = prev;
      btn.textContent = '已弹出，可手动复制';
      setTimeout(() => { btn.textContent = prev; }, 2000);
    }
  });
  $('#menuExportDoc').addEventListener('click', () => { exportMenu.hidden = true; downloadBriefDoc($('#menuExportDoc')); });
  $('#menuChecklist').addEventListener('click', () => { exportMenu.hidden = true; exportChecklist($('#menuChecklist')); });
  $('#menuJson').addEventListener('click', () => { exportMenu.hidden = true; downloadJson($('#menuJson')); });
  $('#menuPrint').addEventListener('click', () => { exportMenu.hidden = true; window.print(); });
  // 阶段 3/4：仅已核实候选参评 / 导出核查表 / 成本参数 / 场地弹窗
  $('#onlyVerified').addEventListener('change', (e) => {
    state.onlyVerified = e.target.checked;
    run();
  });
  $('#btnChecklist').addEventListener('click', () => exportChecklist($('#btnChecklist')));
  $('#btnGoVerify').addEventListener('click', () => openVenueTabs('candidate'));
  $('#btnCostReset').addEventListener('click', () => resetCostAssumptions());
  $('#btnToggleCostForm')?.addEventListener('click', () => {
    const wrap = $('#costFormWrap');
    const show = wrap.hidden;
    wrap.hidden = !show;
    const btn = $('#btnToggleCostForm');
    if (btn) btn.textContent = show ? '收起参数' : '调参数';
  });
  // 预算内选组合：改预算立即重算
  const applyBudget = () => {
    const raw = $('#budgetInput')?.value;
    const v = raw === '' || raw == null ? null : Number(raw);
    if (v !== null && (!Number.isFinite(v) || v < 0)) {
      $('#budgetNote').textContent = '预算需为非负数（元）';
      return;
    }
    state.budgetCapex = v;
    run();
  };
  $('#btnBudgetApply')?.addEventListener('click', applyBudget);
  $('#budgetInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); applyBudget(); }
  });
  // 换方案：在预算内前 3 套之间轮换
  $('#btnSwitchScheme')?.addEventListener('click', () => {
    const schemes = state.report?.cost?.optimizer?.schemes || [];
    if (schemes.length < 2) return;
    state.schemeIdx = (state.schemeIdx + 1) % schemes.length;
    renderScheme();
  });
  // 地图图层开关收进右上角按钮
  const layersPop = $('#mapLayersPop');
  const layersBtn = $('#btnMapLayers');
  layersBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    layersPop.hidden = !layersPop.hidden;
    layersBtn.setAttribute('aria-expanded', String(!layersPop.hidden));
  });
  document.addEventListener('click', (e) => {
    if (exportMenu && !e.target.closest('.menu-wrap')) exportMenu.hidden = true;
    if (layersPop && !e.target.closest('.map-layers-menu')) layersPop.hidden = true;
  });
  const costBox = $('#costAssumptions');
  if (costBox) {
    costBox.addEventListener('input', () => {
      readCostFormIntoState();
      queueCostRun();
    });
    costBox.addEventListener('change', () => {
      readCostFormIntoState();
      scheduleCostSave();
      queueCostRun(120);
    });
  }
  // 场地核查表 / 候选点 chips 的「核查」按钮（事件委托）
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-venue-edit]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    openVenueModal(btn.dataset.venueEdit, btn.dataset.venueKey);
  });
  const vm = $('#venueModal');
  if (vm) {
    $('#btnCloseVenue').addEventListener('click', closeVenueModal);
    $('#btnCloseVenueEdit')?.addEventListener('click', closeVenueEdit);
    $('#btnSaveVenue').addEventListener('click', saveVenueModal);
    vm.addEventListener('click', (e) => { if (e.target === vm) closeVenueModal(); });
    vm.querySelectorAll('.vtab').forEach((t) => t.addEventListener('click', () => switchVenueTab(t.dataset.vtab)));
  }
  $('#btnDownloadDoc')?.addEventListener('click', () => downloadBriefDoc($('#btnDownloadDoc')));
  $('#btnDownloadJson')?.addEventListener('click', () => downloadJson($('#btnDownloadJson')));
  // 复制兜底弹层
  const copyModal = $('#copyModal');
  $('#btnCloseCopy').addEventListener('click', () => { copyModal.hidden = true; });
  $('#btnSelectCopy').addEventListener('click', () => { const ta = $('#copyArea'); ta.focus(); ta.select(); });
  copyModal.addEventListener('click', (e) => { if (e.target === copyModal) copyModal.hidden = true; });
  // 点空白处收起联想
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.street-wrap')) hideTips();
  });
  // 阈值下拉
  $('#threshold').addEventListener('change', () => {
    state.threshold = Number($('#threshold').value);
    $('#thrText').textContent = state.threshold;
    run();
  });
  // 演示开关
  $('#demoSelect').addEventListener('change', (e) => {
    state.demo = e.target.value === 'demo';
    if (state.demo && state.walkMode === 'exact') state.walkMode = 'fast';
    updateWalkModeUI();
    run();
  });
  // 数据底座：下拉选择 / 导入 JSON / 下载模板 / 数据说明
  $('#datasetSelect').addEventListener('change', async (e) => {
    const id = e.target.value;
    if (id === '__imported__') return;
    if (!id) {
      state.datasetId = '';
      state.dataset = null;
      state.datasetRev++;
      showDatasetMsg('');
      syncStreetForDataset();
      await run();
      return;
    }
    try {
      const j = await (await fetch('/api/datasets/' + encodeURIComponent(id))).json();
      if (!j.ok) throw new Error(j.error || '加载数据底座失败');
      state.datasetId = id;
      state.dataset = j.dataset;
      state.datasetRev++;
      syncStreetForDataset();
      const meta = j.dataset.meta || {};
      showDatasetMsg(`已加载数据底座：${meta.label || id}（社区 ${j.dataset.communities?.length || 0} 个、现有助餐点 ${j.dataset.existing?.length || 0} 个；缺坐标或人口的社区会进入待补清单）。`);
      await run();
    } catch (err) {
      showDatasetMsg('加载数据底座失败：' + err.message, true);
    }
  });
  $('#btnImportData').addEventListener('click', () => $('#fileImport').click());
  $('#fileImport').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 1024 * 1024) { showDatasetMsg('文件超过 1 MB，请精简社区边界或分批导入。', true); return; }
    try {
      const text = await file.text();
      let data;
      try { data = JSON.parse(text); } catch { throw new Error('不是合法的 JSON 文件'); }
      if (data?.schema !== 'community-dataset/v1') throw new Error('schema 必须是 community-dataset/v1');
      state.dataset = data;
      state.datasetId = '__imported__';
      state.datasetRev++;
      const sel = $('#datasetSelect');
      let opt = sel.querySelector('option[value="__imported__"]');
      const label = `导入文件：${data.meta?.label || file.name}`.slice(0, 40);
      if (!opt) { opt = document.createElement('option'); opt.value = '__imported__'; sel.appendChild(opt); }
      opt.textContent = label;
      sel.value = '__imported__';
      syncStreetForDataset();
      showDatasetMsg(`已导入：${data.meta?.label || file.name}（社区 ${data.communities?.length || 0} 个、现有助餐点 ${data.existing?.length || 0} 个；服务端校验不通过时会在结果里提示）。`);
      await run();
    } catch (err) {
      showDatasetMsg('导入失败：' + err.message, true);
    }
  });
  $('#btnDataTemplate').addEventListener('click', () => downloadDatasetTemplate($('#btnDataTemplate')));
  $('#btnDataInfo')?.addEventListener('click', openDataModal);
  $('#btnDataInfo2')?.addEventListener('click', openDataModal);
  // 步行精度开关 / 中断精确步行任务
  $$('input[name="walkMode"]').forEach((el) => el.addEventListener('change', () => {
    if (!el.checked) return;
    state.walkMode = el.value;
    updateWalkModeUI();
    if (state.report || state.dataset) run();
  }));
  $('#btnAbortWalk')?.addEventListener('click', abortWalk);
  // 权重滑块
  ['covered_elderly', 'reach_rate_15min', 'equity', 'overlap_penalty'].forEach((k) => {
    const el = document.getElementById('w-' + k);
    el.addEventListener('input', () => {
      state.weights[k] = Number(el.value);
      document.getElementById('wv-' + k).textContent = Number(el.value).toFixed(2);
      clearTimeout(window._wt);
      window._wt = setTimeout(() => run(), 260); // 防抖，拖完再算
    });
  });
  // 预设：公平性 0.15 → 0.50
  $('#btnEquityPreset').addEventListener('click', () => {
    state.weights = { covered_elderly: 0.50, reach_rate_15min: 0.30, equity: 0.50, overlap_penalty: 0.05 };
    syncSliders();
    run();
  });
  $('#btnReset').addEventListener('click', () => {
    state.weights = { covered_elderly: 0.50, reach_rate_15min: 0.30, equity: 0.15, overlap_penalty: 0.05 };
    syncSliders();
    run();
  });
  // 图层开关
  ['lyExisting', 'lySampling', 'lyCandidates', 'lyHull'].forEach((id) => {
    document.getElementById(id).addEventListener('change', () => renderMap());
  });
  // 日志刷新
  $('#btnLogRefresh').addEventListener('click', loadLogs);
  // 复制
  $('#btnJson').addEventListener('click', () => copyJson());
  $('#btnGapCopy').addEventListener('click', () => copyGap());
  // 证据抽屉（调用日志 / 口径）
  const modal = $('#evidenceModal');
  $('#btnEvidence').addEventListener('click', () => { modal.hidden = false; loadLogs(); });
  $('#btnCloseModal').addEventListener('click', () => { modal.hidden = true; });
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.hidden = true; });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      modal.hidden = true;
      $('#copyModal').hidden = true;
      if ($('#exportMenu')) $('#exportMenu').hidden = true;
      if ($('#mapLayersPop')) $('#mapLayersPop').hidden = true;
      if ($('#venueModal') && !$('#venueModal').hidden) closeVenueModal();
    }
  });
  $$('.tab').forEach((t) => t.addEventListener('click', () => {
    $$('.tab').forEach((x) => x.classList.remove('on'));
    t.classList.add('on');
    $$('.tab-panel').forEach((p) => { p.hidden = p.id !== 'tab-' + t.dataset.tab; });
    if (t.dataset.tab === 'data') renderDataPanel();
  }));
}

function syncSliders() {
  const map = { covered_elderly: 'w-covered_elderly', reach_rate_15min: 'w-reach_rate_15min', equity: 'w-equity', overlap_penalty: 'w-overlap_penalty' };
  for (const [k, id] of Object.entries(map)) {
    document.getElementById(id).value = state.weights[k];
    document.getElementById('wv-' + k).textContent = Number(state.weights[k]).toFixed(2);
  }
}

/* ---------------- 数据底座（阶段 1） ---------------- */
async function loadDatasets() {
  try {
    const j = await (await fetch('/api/datasets')).json();
    const list = j.datasets || [];
    state.datasets = list;
    const sel = $('#datasetSelect');
    if (!sel) return;
    // 保留“不导入”选项与已导入文件选项，重建内置选项
    const keepImported = sel.querySelector('option[value="__imported__"]');
    sel.innerHTML = '<option value="">不导入（高德实时 POI 采样点）</option>';
    for (const d of list) {
      const opt = document.createElement('option');
      opt.value = d.id;
      opt.textContent = `数据底座：${d.label}（社区 ${d.counts.communities} / 助餐点 ${d.counts.existing}）`;
      sel.appendChild(opt);
    }
    if (keepImported) sel.appendChild(keepImported);
    if (state.datasetId && state.datasetId !== '__imported__') sel.value = state.datasetId;
  } catch { /* ignore */ }
}

function showDatasetMsg(text, err = false) {
  const el = $('#datasetMsg');
  if (!el) return;
  if (!text) { el.hidden = true; el.textContent = ''; el.className = 'cand-msg'; return; }
  el.hidden = false;
  el.textContent = text;
  el.className = 'cand-msg' + (err ? ' err' : '');
}

function syncStreetForDataset() {
  const input = $('#street');
  if (!input) return;
  if (state.dataset) {
    const dsStreet = state.dataset.meta?.street || '';
    if (dsStreet) { state.street = dsStreet; input.value = dsStreet; }
    input.readOnly = true;
    input.title = '使用数据底座时，审计对象固定为数据底座里的街道；切回“不导入”可改地点';
  } else {
    input.readOnly = false;
    input.title = '';
  }
  updateWalkModeUI();
  renderDataPanel();
}

function updateWalkModeUI() {
  const exactInput = document.querySelector('input[name="walkMode"][value="exact"]');
  const note = $('#walkModeNote');
  if (!exactInput) return;
  const isDemo = !!state.demo;
  exactInput.disabled = isDemo;
  exactInput.parentElement.classList.toggle('off', isDemo);
  if (note) {
    if (isDemo) {
      note.textContent = '当前是演示模式（未调用高德路网），只能用快速模式；切到实时模式可用精确模式。';
    } else if (state.walkMode === 'exact') {
      note.textContent = '对全部「采样点 × 现有/候选点」调用高德步行路径（并发 + 坐标缓存）；可中断，已取到的结果下次续算。速度约 3 对/秒。';
    } else if (state.dataset) {
      note.textContent = '数据底座下快速模式不调用步行路径，可达判定全部按直线距离×1.3 估算（报告会提示近似）；要真实步行结果请切「精确模式」。';
    } else {
      note.textContent = '实时最多抽样 10 对步行路径，其余直线距离×1.3 近似。';
    }
  }
  $$('input[name="walkMode"]').forEach((el) => { el.checked = el.value === state.walkMode; });
}

/* ---------------- 精确模式任务（阶段 2） ---------------- */
function cancelActiveJob() {
  state._runSeq = (state._runSeq || 0) + 1;
  if (state.jobTimer) { clearTimeout(state.jobTimer); state.jobTimer = null; }
  if (state.jobId) {
    const id = state.jobId;
    state.jobId = null;
    fetch('/api/audit/job/' + encodeURIComponent(id) + '/abort', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }).catch(() => {});
  }
  state.jobRunning = false;
}

function showWalkProgress() {
  const el = $('#walkProgress');
  if (el) el.hidden = false;
}

function hideWalkProgress() {
  const el = $('#walkProgress');
  if (el) el.hidden = true;
  const b = $('#btnAbortWalk');
  if (b) { b.hidden = false; b.disabled = false; b.textContent = '中断'; }
}

function updateWalkProgress(job) {
  const el = $('#walkProgress');
  if (!el || !job) return;
  el.hidden = false;
  const p = job.progress || {};
  const total = p.total || 0;
  const done = p.done || 0;
  let width = total ? Math.round((done / total) * 100) : (job.status === 'preparing' ? 6 : 96);
  if (job.status === 'done' || job.status === 'aborted') width = 100;
  const bar = $('#wpBar');
  if (bar) bar.style.width = Math.max(2, Math.min(100, width)) + '%';
  let text = job.message || '';
  const sec = ((job.elapsed_ms || 0) / 1000).toFixed(1);
  if (job.status === 'walking' && total > 0) {
    text = `精确步行计算中 ${done}/${total} 对 · 真实 ${p.real || 0}（缓存命中 ${p.cached || 0}，本次调用 ${p.called || 0}，失败 ${p.failed || 0}）· 已用 ${sec} 秒`;
  } else if (job.status === 'preparing') {
    text = `准备数据底座 / 实时取数… 已用 ${sec} 秒`;
  } else if (job.status === 'computing') {
    text = `${job.message || '计算并生成报告…'} 已用 ${sec} 秒`;
  }
  const wt = $('#wpText');
  if (wt) wt.textContent = text;
  const btn = $('#btnAbortWalk');
  const live = job.status === 'preparing' || job.status === 'walking';
  if (btn) {
    btn.hidden = !live;
    if (live) { btn.disabled = false; btn.textContent = '中断'; }
  }
  const note = $('#wpNote');
  if (note) {
    note.textContent = job.status === 'walking'
      ? '全部「采样点 × 现有/候选点」点对调用高德步行路径；中断、超时或额度受限后会停下，已取到的结果写入本地缓存，下次自动续算。'
      : (job.status === 'preparing' ? '首次实时取数需要先拉周边 POI，随后进入精确步行计算。' : '');
  }
}

function finishWalkProgress(job) {
  const el = $('#walkProgress');
  if (!el || !job) return;
  el.hidden = false;
  const p = job.progress || {};
  const rp = job.report;
  const realPairs = rp ? (rp.credibility?.walk_pairs_real ?? 0) : (p.real || 0);
  const total = p.total || rp?.walk?.planned_pairs || 0;
  const sec = ((job.elapsed_ms || 0) / 1000).toFixed(1);
  const bar = $('#wpBar');
  if (bar) bar.style.width = '100%';
  const wt = $('#wpText');
  const note = $('#wpNote');
  if (job.status === 'aborted') {
    if (wt) wt.textContent = `精确步行已中断：已取到真实步行 ${realPairs} 对并写入缓存，耗时 ${sec} 秒；剩余点对按直线近似，再次审计会从缓存续算。`;
    if (note) note.textContent = '报告已按当前已取到的结果生成；近似占比与停止原因见上方可信度提示。';
  } else {
    const cachedTxt = p.cached ? `（本次调用 ${p.called || 0} 对，缓存命中 ${p.cached} 对）` : '';
    if (wt) wt.textContent = `精确步行完成：真实步行 ${realPairs} 对${cachedTxt}，总耗时 ${sec} 秒。`;
    if (note) note.textContent = total ? `计划点对 ${total} 对；近似占比与警告见上方可信度提示。` : '';
  }
  const btn = $('#btnAbortWalk');
  if (btn) btn.hidden = true;
}

async function abortWalk() {
  if (!state.jobId) return;
  const btn = $('#btnAbortWalk');
  if (btn) { btn.disabled = true; btn.textContent = '中断中…'; }
  try {
    await fetch('/api/audit/job/' + encodeURIComponent(state.jobId) + '/abort', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    const note = $('#wpNote');
    if (note) note.textContent = '正在中断：不再发起新的步行请求，等当前在途请求结束后用已取到的结果生成报告…';
  } catch { /* 轮询会继续，超时/完成都会收尾 */ }
}

function runExactJob(body) {
  cancelActiveJob();
  const seq = state._runSeq;
  return new Promise((resolve, reject) => {
    (async () => {
      try {
        const sr = await fetch('/api/audit/job', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        const sj = await sr.json();
        if (!sj.ok) throw new Error(sj.error || '启动精确步行任务失败');
        if (seq !== state._runSeq) {
          fetch('/api/audit/job/' + encodeURIComponent(sj.job.id) + '/abort', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {});
          return resolve({ report: null, cancelled: true });
        }
        state.jobId = sj.job.id;
        state.jobRunning = true;
        showWalkProgress();
        updateWalkProgress(sj.job);
        const poll = async () => {
          if (seq !== state._runSeq || state.jobId !== sj.job.id) return resolve({ report: null, cancelled: true });
          try {
            const rr = await fetch('/api/audit/job/' + encodeURIComponent(sj.job.id));
            const jj = await rr.json();
            if (!jj.ok) throw new Error(jj.error || '查询精确步行任务失败');
            const job = jj.job;
            updateWalkProgress(job);
            if (job.status === 'done' || job.status === 'aborted') {
              state.jobId = null;
              state.jobRunning = false;
              finishWalkProgress(job);
              resolve({ report: job.report, job });
            } else if (job.status === 'error') {
              state.jobId = null;
              state.jobRunning = false;
              hideWalkProgress();
              reject(new Error(job.error || '精确步行任务失败'));
            } else {
              state.jobTimer = setTimeout(poll, 400);
            }
          } catch (err) {
            if (state.jobId === sj.job.id) state.jobId = null;
            state.jobRunning = false;
            reject(err);
          }
        };
        poll();
      } catch (err) {
        hideWalkProgress();
        reject(err);
      }
    })();
  });
}

/* ---------------- 调 /api/audit 或精确任务 ---------------- */
function applyReportState() {
  const rp = state.report;
  if (!rp) return;
  const all = rp.layers.candidates_all || rp.layers.candidates || rp.candidates;
  state.candidatesPool = all.map((c) => ({
    id: c.id, name: c.name, loc: c.loc, address: c.address || '', custom: !!c.custom, community: c.community || null,
    verify_status: c.verify_status || 'unverified', verified: !!c.verified, venue_ready: !!c.venue_ready,
    verify_label: c.verify_label || '未核实',
  }));
}

async function run({ initial = false } = {}) {
  const btn = $('#btnAudit');
  const willExact = state.walkMode === 'exact' && !state.demo;
  btn.disabled = true; btn.textContent = willExact ? '精确步行中…' : '审计中…';
  cancelActiveJob();
  try {
    // 地点 / 模式 / 数据底座变化时才重置候选池；改阈值、权重、勾选不动自定义候选点
    const datasetKey = `${state.street}|${state.demo ? 'demo' : 'live'}|${state.datasetId}|${state.datasetRev}`;
    if (datasetKey !== state._datasetKey) {
      state._datasetKey = datasetKey;
      state.candidatesPool = null;
      state.selectedIds = null;
      stopMapPick();
      showCandMsg('');
    }
    const pool = state.candidatesPool;
    const selectedList = pool
      ? pool.filter((c) => !state.selectedIds || state.selectedIds.includes(c.id))
      : null;
    const body = {
      street: state.street,
      threshold_min: state.threshold,
      weights: state.weights,
      candidates: selectedList && selectedList.length ? selectedList : undefined,
      candidate_pool: pool || undefined,
      demo: state.demo ? true : undefined,
      walk_mode: state.walkMode,
      dataset_id: state.datasetId && state.datasetId !== '__imported__' ? state.datasetId : undefined,
      dataset: state.datasetId === '__imported__' ? state.dataset : undefined,
      only_verified_candidates: state.onlyVerified ? true : undefined,
      cost_assumptions: state.costAssumptions ? { ...state.costAssumptions } : undefined,
      budget_capex: state.budgetCapex === null || state.budgetCapex === undefined || state.budgetCapex === ''
        ? undefined
        : state.budgetCapex,
    };
    if (willExact) {
      const { report } = await runExactJob(body);
      if (!report) return; // 已被更新的审计请求取代
      state.report = report;
      state.schemeIdx = 0;
      applyReportState();
      await syncLedgerStreet(report);
      renderDataPanel();
      renderAll();
      await loadLogs();
    } else {
      hideWalkProgress();
      const r = await (await fetch('/api/audit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
      if (!r.ok) throw new Error(r.error || 'audit failed');
      state.report = r.report;
      state.schemeIdx = 0;
      applyReportState();
      await syncLedgerStreet(r.report);
      renderDataPanel();
      renderAll();
      await loadLogs();
    }
    showDatasetMsg('');
  } catch (e) {
    $('#oneLiner').textContent = '审计失败：' + e.message;
    showDatasetMsg('审计失败：' + e.message, true);
  } finally {
    btn.disabled = false; btn.textContent = initial ? '开始审计' : '重新审计';
  }
}

/* ---------------- 输入联想 ---------------- */
let _tipsSeq = 0;
function hideTips() {
  $$('.tips').forEach((el) => { el.hidden = true; el.innerHTML = ''; });
}
function tipQuery(t) {
  const addr = (t.address || '').trim();
  if (addr && addr.includes(t.name)) return addr;
  return ((t.district || '') + (t.name || '')).trim();
}
function attachTips(inputEl, tipsEl, onPick) {
  let timer = null;
  let seq = 0;
  inputEl.addEventListener('input', () => {
    clearTimeout(timer);
    const kw = inputEl.value.trim();
    if (kw.length < 2) { tipsEl.hidden = true; tipsEl.innerHTML = ''; return; }
    timer = setTimeout(async () => {
      const my = ++seq;
      try {
        const j = await (await fetch('/api/tips?keywords=' + encodeURIComponent(kw))).json();
        if (my !== seq || document.activeElement !== inputEl) return;
        const tips = j.tips || [];
        if (!tips.length) {
          tipsEl.innerHTML = '<div class="tip-empty">没有联想结果；可直接输入完整名称后点“开始审计”，或试试“城市 + 街道名”</div>';
          tipsEl.hidden = false;
          return;
        }
        tipsEl.innerHTML = tips.map((t, i) => `<button type="button" class="tip-item" data-i="${i}"><b>${esc(t.name)}</b><small>${esc(t.address || t.district || '')}</small></button>`).join('');
        tipsEl.hidden = false;
        tipsEl.querySelectorAll('.tip-item').forEach((btn) => {
          btn.addEventListener('mousedown', (e) => e.preventDefault()); // 防止输入框失焦提前隐藏
          btn.addEventListener('click', () => {
            const t = tips[Number(btn.dataset.i)];
            tipsEl.hidden = true;
            tipsEl.innerHTML = '';
            if (t) onPick(t);
          });
        });
      } catch {
        tipsEl.hidden = true;
      }
    }, 350);
  });
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { tipsEl.hidden = true; tipsEl.innerHTML = ''; }
  });
}

/* ---------------- 自定义候选点 ---------------- */
function showCandMsg(text, err = false) {
  const el = $('#candMsg');
  if (!el) return;
  if (!text) { el.hidden = true; el.textContent = ''; el.className = 'cand-msg'; return; }
  el.hidden = false;
  el.textContent = text;
  el.className = 'cand-msg' + (err ? ' err' : '');
}
function shortCandidateName(full) {
  const s = String(full || '').trim();
  if (s.length <= 22) return s;
  return '…' + s.slice(-21);
}
function nextCandidateId(pool) {
  const taken = new Set(pool.map((c) => c.id));
  for (const ch of 'DEFGHIJKLMNOPQRSTUVWXYZ') {
    if (!taken.has(ch)) return ch;
  }
  for (let i = 1; i < 100; i++) {
    const id = 'X' + i;
    if (!taken.has(id)) return id;
  }
  return 'X' + Date.now().toString().slice(-6);
}
async function addCustomCandidate({ name, loc, address }) {
  const pool = state.candidatesPool
    ? [...state.candidatesPool]
    : [...(state.report?.layers?.candidates_all || state.report?.candidates || [])];
  if (pool.length >= 8) {
    showCandMsg('候选点最多 8 个，请先移除一个再加。', true);
    return;
  }
  if (!Array.isArray(loc) || loc.length < 2 || !loc.every(Number.isFinite)) {
    showCandMsg('这个地点没有可用坐标，请换个地址或在地图上选点。', true);
    return;
  }
  const id = nextCandidateId(pool);
  const cand = {
    id,
    name: shortCandidateName(name || address || `候选点 ${id}`),
    loc: [Number(loc[0]), Number(loc[1])],
    address: address || '',
    custom: true,
  };
  pool.push(cand);
  state.candidatesPool = pool;
  if (state.selectedIds) state.selectedIds = [...state.selectedIds, id];
  showCandMsg(`已加入自定义候选点 ${id}·${cand.name}（快速模式按直线近似；精确模式会把该点一并纳入全部点对取真实步行路径）。`);
  await run();
}
async function addCandidateByAddress() {
  const input = $('#candAddr');
  const address = input.value.trim();
  if (address.length < 2) { showCandMsg('请输入至少 2 个字的地址或地点名称。', true); return; }
  const btn = $('#btnAddCand');
  btn.disabled = true; btn.textContent = '查找中…';
  hideTips();
  try {
    const r = await (await fetch('/api/geocode', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address }),
    })).json();
    if (!r.ok) { showCandMsg(r.error || '没找到这个地址，请补全城市或区名。', true); return; }
    const p = r.points?.[0];
    if (!p) { showCandMsg('没找到这个地址，请补全城市或区名。', true); return; }
    input.value = '';
    await addCustomCandidate({ name: p.name, loc: p.loc, address: p.address });
  } catch (e) {
    showCandMsg('地址解析失败：' + e.message, true);
  } finally {
    btn.disabled = false; btn.textContent = '查找加入';
  }
}
function toggleMapPick() {
  const btn = $('#btnPickMap');
  if (!state.map || !state.useAmap) {
    showCandMsg('地图还没加载（缺少高德 JS API Key 或正在加载），请先用上方地址输入。', true);
    return;
  }
  if (state.picking) { stopMapPick(); showCandMsg(''); return; }
  state.picking = true;
  btn.classList.add('on');
  btn.textContent = '取消选点';
  document.querySelector('.map-shell')?.classList.add('picking');
  showCandMsg('请在地图上点一下想作为候选点的位置…');
  state._pickHandler = async (e) => {
    const lng = e.lnglat?.getLng?.() ?? e.lnglat?.lng;
    const lat = e.lnglat?.getLat?.() ?? e.lnglat?.lat;
    stopMapPick();
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;
    btn.disabled = true; btn.textContent = '解析位置…';
    try {
      const r = await (await fetch('/api/geocode', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ location: [lng, lat] }),
      })).json();
      if (!r.ok) { showCandMsg(r.error || '该位置解析失败，请靠近建筑再点一次。', true); return; }
      const p = r.points?.[0];
      if (p) await addCustomCandidate({ name: p.name, loc: p.loc, address: p.address });
    } catch (err) {
      showCandMsg('位置解析失败：' + err.message, true);
    } finally {
      btn.disabled = false; btn.textContent = '地图选点';
    }
  };
  state.map.on('click', state._pickHandler);
}
function stopMapPick() {
  if (state.map && state._pickHandler) state.map.off('click', state._pickHandler);
  state._pickHandler = null;
  state.picking = false;
  const btn = $('#btnPickMap');
  if (btn) { btn.classList.remove('on'); btn.textContent = '地图选点'; }
  document.querySelector('.map-shell')?.classList.remove('picking');
}
function removeCandidate(id) {
  if (!state.candidatesPool) return;
  const pool = state.candidatesPool.filter((c) => c.id !== id);
  if (!pool.length) { showCandMsg('至少保留 1 个候选点。', true); return; }
  state.candidatesPool = pool;
  if (state.selectedIds) {
    const remain = state.selectedIds.filter((x) => x !== id);
    state.selectedIds = remain.length ? remain : null;
  }
  showCandMsg('');
  run();
}

/* ---------------- 数据底座模板与来源面板 ---------------- */
function buildDatasetTemplate(ds) {
  const year = new Date().getFullYear();
  const tpl = ds && typeof ds === 'object'
    ? JSON.parse(JSON.stringify(ds))
    : {
        schema: 'community-dataset/v1',
        meta: {
          id: 'custom-street', label: '某街道 · 社区数据', kind: 'imported', street: '某街道', city: '', district: '',
          updated_at: new Date().toISOString().slice(0, 10), year,
          is_estimate: false, estimate_missing_population: false, population_total_65plus: null, population_total_source: '',
          proxy_equity_ratio: null, proxy_equity_note: '', note: '按社区填写真实数据；没有的数字留 null，不要编造。',
        },
        communities: [{ name: '示例社区', elderly: null, households: null, equity_ratio: null, boundary: null, loc: null, source: '', year, is_estimate: false, note: '', points: [], proxy_weight: null, proxy_weight_source: '' }],
        existing: [{ id: 'e1', name: '现有助餐点名称', address: '详细地址（用于地理编码）', loc: null, type: '养老驿站 / 社区食堂 / 助餐点', source: '', year, verified: false, note: '' }],
        candidates: [{ id: 'A', name: '候选点名称', address: '详细地址', community: '所在社区', loc: null, source: '', year, verified: false }],
        subsidy: [{ item: '就餐补贴', standard: '每人每天 X 元', scope: '', year, source: '', note: '' }],
      };
  if (ds) {
    // 导出可录入模板：保留社区名单、地址、坐标等已有字段；真实人口与边界待填写者补
    tpl.meta = { ...(tpl.meta || {}), estimate_missing_population: false };
    tpl.communities = (ds.communities || []).map((c) => ({
      name: c.name, elderly: c.elderly ?? null, households: c.households ?? null, equity_ratio: c.equity_ratio ?? null,
      boundary: c.boundary ?? null, loc: c.loc ?? null, source: c.source || '', year: c.year ?? year,
      is_estimate: c.is_estimate === true, note: c.note || '', points: c.points || [],
      proxy_weight: c.proxy_weight ?? null, proxy_weight_source: c.proxy_weight_source || '',
    }));
    tpl.existing = (ds.existing || []).map((e, i) => ({
      id: e.id || `e${i + 1}`, name: e.name, address: e.address || '', loc: e.loc ?? null, type: e.type || '',
      source: e.source || '', year: e.year ?? year, verified: e.verified === true, note: e.note || '',
    }));
    tpl.candidates = (ds.candidates || []).map((c, i) => ({
      id: c.id || ('ABC'[i] || `C${i + 1}`), name: c.name, address: c.address || '', community: c.community || null,
      loc: c.loc ?? null, source: c.source || '', year: c.year ?? year, verified: c.verified === true,
    }));
    const sub = ds.subsidy?.length ? ds.subsidy : (ds.meta?.subsidy || []);
    tpl.subsidy = sub.map((s) => ({ item: s.item || '', standard: s.standard || '', scope: s.scope || '', year: s.year ?? null, source: s.source || '', note: s.note || '' }));
  }
  tpl._usage = [
    '填写说明（导入后该字段会被忽略）：',
    '1) communities[].elderly 填社区 65 岁及以上老年人口真实值；households 填户数（按户均人口×老龄化率估算）；两者都没有就留 null 并在 note 写“待街道提供”。',
    '2) 每个字段都写 source（来源）和 year（年份）；真实值 is_estimate=false，估算值 is_estimate=true。',
    '3) loc 为 [经度, 纬度]；留 null 时实时模式会用高德按名称/地址解析，演示模式不联网解析并列入待补清单。',
    '4) 社区边界填 boundary：[[经度, 纬度], ...] 多边形外环点列（可选，仅展示，不参与覆盖率计算）。',
    '5) 没有社区级老年人口、但想按街道公开总量分摊估算：把 meta.estimate_missing_population 设为 true，并填 population_total_65plus、population_total_source；proxy_weight 填社区周边小区 POI 数量（留空按 1 计）。',
    '6) 现有助餐点营业状态、候选场地条件均需人工核实；verified=false 表示待核实。',
  ];
  return tpl;
}

function downloadDatasetTemplate(btn) {
  const tpl = buildDatasetTemplate(state.dataset);
  const street = String(tpl.meta?.street || '街道').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 30);
  downloadBlob(`社区数据录入模板_${street}.json`, JSON.stringify(tpl, null, 2), 'application/json;charset=utf-8');
  flashButton(btn, '已下载');
}

function openDataModal() {
  const modal = $('#evidenceModal');
  if (!modal) return;
  modal.hidden = false;
  $$('.tab').forEach((x) => x.classList.toggle('on', x.dataset.tab === 'data'));
  $$('.tab-panel').forEach((p) => { p.hidden = p.id !== 'tab-data'; });
  renderDataPanel();
}

function renderDataCard() {
  const card = $('#pData');
  if (!card) return;
  const rp = state.report;
  const info = rp?.dataset;
  const kind = rp?.meta?.dataset_kind || info?.kind || '';
  const q = info?.quality;
  const isDataset = !!q || kind === 'public-pilot' || kind === 'imported';
  if (!isDataset) { card.hidden = true; return; }
  card.hidden = false;
  const tag = $('#dataQualityTag');
  if (tag) tag.textContent = `${info.kind === 'public-pilot' ? '公开数据底稿' : '导入数据'}${info.updated_at ? ' · 更新 ' + info.updated_at : ''}`;
  const summary = $('#dataSummary');
  if (summary) {
    if (q) {
      summary.innerHTML = `社区 <b>${q.communities_total}</b> 个：参与计算 <b>${q.communities_computed}</b>（真实老年人口 ${q.community_elderly_real} 个 / 估算 ${q.community_elderly_estimated} 个）${q.communities_pending ? `，<b class="warn-text">待补 ${q.communities_pending} 个</b>` : ''}；现有助餐点已定位 ${q.existing_resolved}/${q.existing_total}；边界 ${q.boundary_count} 个；补贴标准 ${q.subsidy_count} 条。`;
    } else {
      summary.textContent = info?.note || '';
    }
  }
  const pend = $('#dataPending');
  if (pend) {
    if (q?.pending?.length) {
      pend.hidden = false;
      pend.innerHTML = '<b>待补社区（未参与覆盖率计算）：</b>'
        + q.pending.slice(0, 12).map((p) => `${esc(p.name)}（${esc(p.reason)}）`).join('、')
        + (q.pending.length > 12 ? ` 等 ${q.pending.length} 个` : '');
    } else {
      pend.hidden = true;
      pend.innerHTML = '';
    }
  }
}

function renderDataPanel() {
  const body = $('#dataPanelBody');
  if (!body) return;
  if (body.closest('.tab-panel')?.hidden) return; // 面板未打开时不重算
  const rp = state.report;
  const info = rp?.dataset && (rp.dataset.quality || rp.dataset.community_rows) ? rp.dataset : null;
  const ds = state.dataset;
  if (!ds && !info) {
    body.innerHTML = '<p class="small muted">当前未使用数据底座。在输入区下拉选择内置试点数据，或导入 JSON 文件后，这里会列出字段来源、待补清单与补贴标准。</p>';
    return;
  }
  const meta = ds?.meta || info?.meta || {};
  const label = ds?.meta?.label || info?.label || '数据底座';
  const q = info?.quality || null;
  const rows = info?.community_rows || (ds?.communities || []).map((c) => ({
    name: c.name,
    status: (c.elderly != null || c.households != null || c.points?.length) ? '待运行' : 'pending',
    elderly: c.elderly, source: c.source, year: c.year, note: c.note,
  }));
  const statusText = (st) => (st === 'computed-real' ? '<span class="tag-src">真实人口</span>'
    : st === 'computed-estimate' ? '<span class="tag-est">估算</span>'
      : st === 'pending' ? '<span class="tag-warn">待补</span>'
        : '<span class="tag-src">待运行</span>');
  const parts = [];
  parts.push(`<h3 style="font-size:15px;margin-top:0">${esc(label)}</h3>`);
  parts.push(`<p class="small muted">${esc(meta.note || info?.note || '')}${meta.updated_at || info?.updated_at ? ` · 更新于 ${esc(meta.updated_at || info.updated_at)}` : ''}</p>`);
  if (q) {
    parts.push(`<div class="note small" style="margin-bottom:8px"><b>质量摘要：</b>社区 ${q.communities_total} 个（参与计算 ${q.communities_computed}：真实老年人口 ${q.community_elderly_real} 个 / 估算 ${q.community_elderly_estimated} 个；待补 ${q.communities_pending} 个）；现有助餐点已定位 ${q.existing_resolved}/${q.existing_total}；候选点 ${q.candidates_total} 个${q.candidates_auto ? `（自动生成 ${q.candidates_auto} 个）` : ''}；边界 ${q.boundary_count} 个；补贴标准 ${q.subsidy_count} 条。</div>`);
  }
  const missing = meta.missing_fields || info?.missing_fields || [];
  if (missing.length) parts.push(`<p class="small"><b>尚未提供的字段（待补）：</b>${missing.map(esc).join('、')}</p>`);
  if (q?.pending?.length) parts.push(`<div class="note small" style="margin-bottom:8px"><b>待补社区（未参与覆盖率计算）：</b>${q.pending.map((p) => `${esc(p.name)}（${esc(p.reason)}）`).join('、')}</div>`);

  const commRows = rows.map((r) => `<tr>
    <td><b>${esc(r.name)}</b></td>
    <td class="num">${r.elderly != null ? num(r.elderly) + ' 人' : '—'}</td>
    <td class="small">${esc(r.source || '—')}${r.year ? ` · ${r.year}` : ''}${r.note ? `<br><span class="muted">${esc(r.note)}</span>` : ''}</td>
    <td>${statusText(r.status)}</td>
  </tr>`).join('');
  parts.push(`<h3 style="font-size:14px">社区名单（${rows.length}）</h3><div class="table-wrap"><table><thead><tr><th>社区</th><th class="num">65 岁及以上老年人口</th><th>来源 / 年份</th><th>状态</th></tr></thead><tbody>${commRows}</tbody></table></div>`);

  const exList = ds?.existing || [];
  const exRows = exList.map((e) => `<tr>
    <td><b>${esc(e.name)}</b><br><span class="small muted">${esc(e.address || (e.loc ? `坐标 ${e.loc.join(', ')}` : '缺坐标'))}</span></td>
    <td class="small">${esc(e.type || '—')}</td>
    <td class="small">${esc(e.source || '—')}${e.year ? ` · ${e.year}` : ''}${e.note ? `<br><span class="muted">${esc(e.note)}</span>` : ''}</td>
    <td>${e.verified ? '<span class="tag-src">已核实</span>' : '<span class="tag-est">营业状态待核实</span>'}</td>
  </tr>`).join('');
  parts.push(`<h3 style="font-size:14px;margin-top:12px">现有助餐点（${exList.length}）</h3><div class="table-wrap"><table><thead><tr><th>名称 / 地址</th><th>类型</th><th>来源 / 年份</th><th>核实状态</th></tr></thead><tbody>${exRows || '<tr><td colspan="4" class="muted">未提供现有助餐点</td></tr>'}</tbody></table></div>`);

  const cands = ds?.candidates || [];
  if (cands.length) {
    const candRows = cands.map((c) => `<tr>
      <td><b>${esc(c.id)} · ${esc(c.name)}</b>${c.community ? `<br><span class="small muted">${esc(c.community)}</span>` : ''}</td>
      <td class="small">${esc(c.source || '—')}</td>
      <td>${c.verified ? '<span class="tag-src">已核实</span>' : '<span class="tag-est">场地待核实</span>'}</td>
    </tr>`).join('');
    parts.push(`<h3 style="font-size:14px;margin-top:12px">候选点（${cands.length}）</h3><div class="table-wrap"><table><thead><tr><th>候选点</th><th>来源</th><th>核实状态</th></tr></thead><tbody>${candRows}</tbody></table></div>`);
  }

  const subsidy = info?.subsidy?.length ? info.subsidy : (ds?.subsidy?.length ? ds.subsidy : (ds?.meta?.subsidy || []));
  parts.push(`<h3 style="font-size:14px;margin-top:12px">补贴标准（${subsidy.length}）</h3>`
    + (subsidy.length
      ? `<div class="table-wrap"><table><thead><tr><th>项目</th><th>标准</th><th>对象 / 年份</th><th>来源</th></tr></thead><tbody>${subsidy.map((s) => `<tr><td><b>${esc(s.item || '')}</b>${s.note ? `<br><span class="small muted">${esc(s.note)}</span>` : ''}</td><td>${esc(s.standard || '')}</td><td class="small">${esc(s.scope || '—')}${s.year ? ` · ${s.year}` : ''}</td><td class="small">${esc(s.source || '—')}</td></tr>`).join('')}</tbody></table></div>`
      : '<p class="small muted">未提供补贴标准（仅作数据底座参考，不参与覆盖率计算）。</p>'));

  const refs = meta.population_reference || info?.population_reference || [];
  if (refs.length) {
    const refRows = refs.map((r) => `<tr>
      <td>${esc(r.indicator || '')}</td>
      <td class="num">${r.value != null ? esc(String(r.value)) + (r.unit ? ' ' + esc(r.unit) : '') : '—'}${r.share != null ? `（占 ${(Number(r.share) * 100).toFixed(1)}%）` : ''}</td>
      <td class="small">${esc(r.source || '')}${r.year ? ` · ${r.year}` : ''}${r.note ? `<br><span class="muted">${esc(r.note)}</span>` : ''}</td>
    </tr>`).join('');
    parts.push(`<h3 style="font-size:14px;margin-top:12px">街道人口公开参照（总量/口径参考，不是社区级数据）</h3><div class="table-wrap"><table><thead><tr><th>指标</th><th class="num">数值</th><th>来源 / 年份</th></tr></thead><tbody>${refRows}</tbody></table></div>`);
  }
  const srefs = meta.service_reference || info?.service_reference || [];
  if (srefs.length) {
    const sRows = srefs.map((r) => `<tr>
      <td>${esc(r.indicator || '')}</td>
      <td>${esc(String(r.value ?? ''))}</td>
      <td class="small">${esc(r.source || '')}${r.year ? ` · ${r.year}` : ''}</td>
    </tr>`).join('');
    parts.push(`<h3 style="font-size:14px;margin-top:12px">助餐服务公开参照</h3><div class="table-wrap"><table><thead><tr><th>指标</th><th>数值</th><th>来源 / 年份</th></tr></thead><tbody>${sRows}</tbody></table></div>`);
  }
  body.innerHTML = parts.join('');
}

/* ---------------- 渲染 ---------------- */
function renderAll() {
  const rp = state.report;
  const k = rp.overview.kpi;

  // 顶部模式
  const badge = $('#modeBadge');
  const isLive = rp.meta.mode === 'live';
  const dsKind = rp.meta.dataset_kind || 'live-poi';
  const isDataset = dsKind === 'public-pilot' || dsKind === 'imported';
  badge.className = 'badge ' + ((isLive || isDataset) ? 'live' : 'demo');
  const liveLabel = rp.meta.dataset_cached ? '实时 · 高德数据（复用缓存）' : '实时 · 高德 Web 服务 API';
  const badgeFull = isDataset
    ? `数据底座 · ${rp.meta.dataset_label || '导入数据'}${isLive ? '' : ' · 步行近似'}`
    : (isLive ? liveLabel : (rp.meta.mode === 'demo-fallback' ? '降级 · 演示数据' : '演示模式 · 预演数据'));
  const badgeShort = isDataset
    ? `数据底座 · ${dsKind === 'public-pilot' ? `${rp.meta.street || rp.meta.dataset_label}公开底稿` : (rp.meta.dataset_label || '导入数据')}${isLive ? '' : ' · 近似'}`
    : badgeFull;
  badge.innerHTML = `<i class="dot"></i><span class="badge-text">${esc(badgeShort)}</span>`;
  badge.title = badgeFull;
  $('#demoBar').className = 'demo-bar' + ((isLive || isDataset) ? '' : ' show');
  $('#demoSelect').value = state.demo ? 'demo' : 'live';
  $('#genAt').textContent = '生成于 ' + new Date(rp.meta.generated_at).toLocaleString('zh-CN');
  $('#thrText').textContent = rp.meta.threshold_min;
  $('#curStreet').textContent = rp.meta.street;
  $('#covFormula').textContent = `Σ_{s∈S_${rp.meta.threshold_min}} P_s / Σ_{s∈S} P_s`;
  $('#legendThr').textContent = `${rp.meta.threshold_min} 分钟近似覆盖`;
  const pm = $('#printMeta');
  if (pm) {
    const dataTxt = isDataset ? `数据底座：${rp.meta.dataset_label || '导入数据'}` : `${isLive ? '实时数据（高德 Web 服务 API）' : '演示数据（估算）'}`;
    pm.textContent = `审计对象：${rp.meta.street}（${rp.meta.formatted_address || rp.meta.street}） · 步行 ${rp.meta.threshold_min} 分钟 · ${dataTxt} · 步行${rp.meta.walk_mode === 'exact' ? '精确模式' : '快速模式'} · 生成于 ${new Date(rp.meta.generated_at).toLocaleString('zh-CN')} · ${rp.schema || 'audit-report/v1'}`;
  }

  // 数据可信度（结论旁）与输入区提示
  renderCredibility();
  renderStreetHint();
  renderDataCard();
  renderAdvice();
  renderCompare();

  // 结论与核心数字
  $('#oneLiner').textContent = rp.overview.one_liner;
  $('#kpiCov').innerHTML = pct(k.coverage);
  const gapUnit = k.gap_unit || '个社区';
  $('#kpiGapLabel').textContent = gapUnit === '个采样点' ? '缺口采样点' : '缺口社区';
  $('#kpiGap').innerHTML = k.gap_communities + ' <small>' + esc(gapUnit) + '</small>';
  $('#kpiDelta').innerHTML = '+' + num(k.top1_delta) + ' <small>位</small>';
  const top1 = rp.candidates[0];
  $('#kpiTopName').textContent = top1 ? `${top1.id} · ${top1.name}` : '—';
  $('#kpiTopName').title = top1 ? `首选补点：${top1.name}` : '';
  const walkModeTxt = rp.meta.walk_mode === 'exact' ? '步行精确模式（全部点对）' : '步行快速模式（抽样 ≤10 对）';
  const srcTxt = isDataset
    ? `数据底座 · ${rp.meta.dataset_label || ''}`
    : (isLive ? (rp.meta.dataset_cached ? '实时 · 复用高德取数缓存' : '实时 · 高德 API 调用') : '演示 · 预演数据（估算）');
  $('#kpiMode').textContent = `口径：${k.data_basis || '估算'} · ${srcTxt} · ${walkModeTxt} · 老年人数据为估算或公开口径，助餐点营业状态需人工核对。`;
  $('#summaryNote').textContent = `基于 ${rp.coverage.denominator_elderly.toLocaleString()} 位估算老人`;

  // P4
  $('#covNum').textContent = num(rp.coverage.numerator_elderly);
  $('#covDen').textContent = num(rp.coverage.denominator_elderly);
  $('#covVal').textContent = pct(rp.coverage.value);
  $('#covSrc').innerHTML = `${rp.coverage.source} <span class="tag-est">估算</span> <span class="tag-src">来源·${rp.coverage.year}</span>`;
  $('#covGapT').textContent = Math.round((rp.coverage.gap_threshold || 0.6) * 100) + '%';

  const gaps = rp.gap_list.filter((g) => !g.reachable);
  const gt = $('#gapTable tbody');
  if (!gaps.length) {
    gt.innerHTML = '<tr><td colspan="4" class="muted">本阈值下无缺口社区（所有社区覆盖率均 ≥ 阈值）。</td></tr>';
  } else {
    gt.innerHTML = gaps.map((g, i) => `<tr class="clickable" data-gap="${i}">
      <td><b>${esc(g.community)}</b>${g.matched === false ? ' <span class="tag-warn">未匹配到真实社区</span>' : ''}${g.point_count > 1 ? ` <span class="tag-src">${g.point_count} 个采样点</span>` : ''}</td>
      <td>${g.existing_canteen ? '有' : '无'}</td>
      <td>${esc(g.reason || '')}</td>
      <td>${g.priority ? `<span class="pri ${g.priority}">${g.priority}</span>` : '—'}</td>
    </tr>`).join('');
    $$('#gapTable tbody tr[data-gap]').forEach((tr) => {
      tr.addEventListener('click', () => {
        const g = gaps[Number(tr.dataset.gap)];
        const p = rp.layers.sampling_points.find((x) => x.community === g.community) || rp.layers.sampling_points.find((x) => !x.reachable);
        if (p) focusMap(p.location, `<b>${esc(g.community)}</b><br/>${esc(g.reason || '')}<br/>距最近助餐点：${esc(distText(p))}`);
      });
    });
  }

  // 候选点表
  const ct = $('#candTable tbody');
  const baseCov = rp.coverage.value;
  const costCell = (c) => {
    const p = c.cost?.per_meal;
    if (!p) return '—';
    const bits = [`每餐 ¥${fmtMoney(p.total_cost, 2)}`];
    if (p.break_even_subsidy != null) bits.push(`平衡补贴 ¥${fmtMoney(p.break_even_subsidy, 2)}`);
    const mn = c.cost?.per_elderly?.monthly_per_new;
    if (mn != null) bits.push(`新增月成本 ¥${num(mn)}`);
    return bits.join('<br/>');
  };
  ct.innerHTML = rp.candidates.map((c) => {
    const best = c.rank === 1;
    const ready = c.venue_ready;
    return `<tr class="clickable${best ? ' best' : ''}" data-cid="${esc(c.id)}">
      <td>${c.rank === 1 ? '<span class="star">★</span> ' : ''}${c.rank}</td>
      <td><b>${esc(c.id)} · ${esc(c.name)}</b>${c.custom ? ' <span class="tag-custom">自选</span>' : ''}${best ? ' <span class="tag-src">推荐</span>' : ''} <span class="tag-verify ${c.verify_status === 'unverified' ? 'off' : 'ok'}" title="${esc((c.readiness_reasons || []).join('；'))}">${esc(c.verify_label || '未核实')}${ready ? ' · 可参评' : ''}</span></td>
      <td class="num">${num(c.metrics.covered_elderly)}<span class="tag-est">估算</span></td>
      <td class="num">${pct(c.metrics.reach_rate)}</td>
      <td class="num">${pct(c.metrics.equity)}</td>
      <td class="num"><b>${c.metrics.score.toFixed(3)}</b></td>
      <td class="num">+${num(c.delta_vs_baseline.covered_elderly)}</td>
      <td class="num cost-effect">${costCell(c)}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="8" class="muted">当前筛选下没有可参与排序的候选点（需已核实且无障碍、消防通过；可关闭筛选或填写场地核查）。</td></tr>';
  $$('#candTable tbody tr[data-cid]').forEach((tr) => {
    tr.addEventListener('click', () => {
      const c = rp.candidates.find((x) => x.id === tr.dataset.cid);
      if (c?.loc) focusMap(c.loc, `<b>${c.id} · ${esc(c.name)}</b><br/>综合分 ${c.metrics.score.toFixed(3)}<br/>新增覆盖 +${num(c.delta_vs_baseline.covered_elderly)} 位老人（估算）`);
    });
  });

  // 基准对比
  const bt = $('#benchTable tbody');
  bt.innerHTML = rp.candidates.map((c) => {
    const after = Math.min(1, baseCov + (c.delta_vs_baseline.covered_elderly / (rp.coverage.denominator_elderly || 1)));
    return `<tr><td>${esc(c.id)} · ${esc(c.name)}</td><td class="num">${pct(baseCov)}</td><td class="num"><b>${pct(after)}</b></td><td class="num">+${c.delta_vs_baseline.reach_rate_pp.toFixed(1)} pp</td></tr>`;
  }).join('');

  // 为什么排第一
  const top = rp.candidates[0];
  if (top) {
    const ws = rp.weights_normalized || {};
    $('#whyBox').innerHTML = `<b>${esc(top.name)}</b> 排第 1（综合分 ${top.metrics.score.toFixed(3)}）：`
      + `覆盖估算老人 <b>${num(top.metrics.covered_elderly)}</b>（归一化 ${top.metrics.norm.covered_elderly}，权重 ${ws.covered_elderly?.toFixed(2)}）、`
      + `可达率 ${pct(top.metrics.reach_rate)}、公平性 ${pct(top.metrics.equity)}、重叠惩罚 ${pct(top.metrics.overlap)}；`
      + `加入后新增覆盖 <b>+${num(top.delta_vs_baseline.covered_elderly)}</b> 位老人（Δ 可复算）。`;
  } else $('#whyBox').textContent = '无候选点';

  // 联合补点方案（当前勾选的候选点一起补）
  renderJoint();

  // 归一化提示
  const sum = Object.values(state.weights).reduce((s, x) => s + x, 0);
  $('#normNote').textContent = `权重已归一化（当前总和 ${sum.toFixed(2)} → 1.00）`;
  $('#covVal').textContent = pct(rp.coverage.value);

  // 候选点 chips（可勾选）
  renderCandChips();

  // 折叠区标题（缺口数量）
  const gapFold = $('#gapFoldSummary');
  if (gapFold) gapFold.textContent = `缺口${gapUnit}明细（${gaps.length} ${gapUnit}）`;

  // 阶段 3/4：场地核实与成本测算卡片 + 首屏三卡
  renderVenue();
  renderCost();
  renderScheme();
  renderVerifyCard();

  // 地图
  renderMap();
}

function renderCredibility() {
  const rp = state.report;
  if (!rp || !$('#credCard')) return;
  const cr = rp.credibility || {};
  const timing = rp.meta.timing || {};
  $('#credExisting').textContent = `${cr.existing_count ?? rp.layers.existing.length} 个`;
  $('#credSamples').textContent = `${cr.sampling_count ?? rp.layers.sampling_points.length} 个`;
  const planned = cr.walk_pairs_planned || 0;
  const real = cr.walk_pairs_real ?? 0;
  $('#credWalk').textContent = planned ? `${real} / ${planned} 对` : `${real} 对`;
  $('#credWalk').title = planned
    ? `本次实时抽样计划 ${planned} 对步行路径，成功取到 ${real} 对`
    : '未抽样真实步行路径';
  const approx = cr.walk_approx_ratio ?? 1;
  $('#credApprox').textContent = pct(approx);
  $('#credApprox').title = cr.walk_lookups_total
    ? `${cr.walk_lookups_total} 次可达判定中 ${cr.walk_lookups_real || 0} 次用真实步行、${cr.walk_lookups_total - (cr.walk_lookups_real || 0)} 次用直线近似`
    : '全部为直线近似';
  const ms = Math.round(timing.total_ms ?? 0);
  const cacheTxt = rp.meta.dataset_cached && rp.meta.mode === 'live' && !['public-pilot', 'imported'].includes(rp.meta.dataset_kind) ? ' · 复用取数缓存' : '';
  const walkTxt = rp.meta.walk_mode === 'exact' ? ' · 精确步行' : '';
  $('#credTiming').textContent = `本次重算 ${ms} ms${cacheTxt}${walkTxt}`;

  const warns = cr.warnings || [];
  $('#credWarnings').innerHTML = warns
    .map((w) => `<li class="${w.level === 'info' ? 'info' : 'warn'}">${esc(w.text)}</li>`)
    .join('');
  const parts = [];
  if (Array.isArray(cr.notes)) parts.push(...cr.notes);
  if (cr.equity_note) parts.push(cr.equity_note);
  $('#credNote').textContent = parts.join(' ');
}

function renderJoint() {
  const rp = state.report;
  const box = $('#jointBox');
  if (!box) return;
  const j = rp.joint;
  if (!j || !j.count) { box.hidden = true; box.innerHTML = ''; return; }
  const ids = j.candidate_ids || rp.candidates.map((c) => c.id);
  const label = j.count === 1 ? `只补 ${ids[0]}` : `同时补这 ${j.count} 个（${ids.join(' + ')}）`;
  box.hidden = false;
  box.innerHTML = `<b>${esc(label)}</b>：覆盖率 <b>${pct(j.baseline_coverage)}</b> → <b>${pct(j.after_coverage)}</b>`
    + `（+${Number(j.delta_pp).toFixed(1)} 个百分点，新覆盖 <b>+${num(j.delta_elderly)}</b> 位估算老人）。`;
}

function adviceSourceLabel(by) {
  const b = String(by || 'template');
  if (b === 'llm') return '大模型组织语言 · 数字由代码计算';
  if (b === 'template(circuit-open)' || b === 'template(fallback)') return '规则模板生成（大模型暂不可用）';
  return '规则模板生成';
}

function renderAdvice() {
  const rp = state.report;
  const list = $('#adviceList');
  const risks = $('#riskList');
  if (!list || !risks) return;
  const adv = rp?.advice;
  if (!adv) {
    list.innerHTML = '';
    risks.innerHTML = '';
    $('#adviceBy').textContent = '—';
    $('#adviceNote').textContent = '';
    return;
  }
  $('#adviceBy').textContent = adviceSourceLabel(adv.by);
  $('#adviceBy').title = adv.note || '';
  list.innerHTML = (adv.suggestions || []).map((s, i) => `<div class="advice-item">
    <span class="advice-no">${i + 1}</span>
    <div><b>${esc(s.title || '建议')}</b><p>${esc(s.text || '')}</p></div>
  </div>`).join('');
  risks.innerHTML = (adv.risks || []).map((r) => `<div class="risk-item ${r.level === 'delivery' ? 'delivery' : 'data'}">
    <span class="risk-tag">${r.level === 'delivery' ? '落地风险' : '数据风险'}</span>${esc(r.text || '')}
  </div>`).join('');
  $('#adviceNote').textContent = adv.note || '';
}

function renderCompare() {
  const rp = state.report;
  const cmp = rp?.compare;
  const table = $('#compareTable');
  if (!table) return;
  if (!cmp || !cmp.rows?.length) {
    const card = table.closest('.card');
    if (card) card.hidden = true;
    return;
  }
  const card = table.closest('.card');
  if (card) card.hidden = false;
  const rows = cmp.rows;
  const cur = rp.meta.threshold_min;
  const shorten = (s, n = 12) => {
    const t = String(s || '');
    return t.length > n ? '…' + t.slice(-(n - 1)) : t;
  };
  const metrics = [
    { label: '现状覆盖率', get: (r) => `<b>${pct(r.coverage)}</b>` },
    { label: '缺口社区', get: (r) => `${r.gap_communities} 个` },
    { label: '首选候选点', get: (r) => (r.top1 ? `<span title="${esc(r.top1.name)}">${esc(r.top1.id)} · ${esc(shorten(r.top1.name))}</span>` : '—') },
    { label: '首选新增覆盖', get: (r) => (r.top1 ? `+${num(r.top1.delta_elderly)} 位` : '—') },
    { label: '全选补点后覆盖', get: (r) => (r.joint ? `<b>${pct(r.joint.after_coverage)}</b>（+${Number(r.joint.delta_pp).toFixed(1)} pp）` : '—') },
  ];
  table.querySelector('thead').innerHTML = `<tr><th>指标</th>${rows.map((r) => `<th class="num${r.threshold_min === cur ? ' cur' : ''}">步行 ${r.threshold_min} 分钟${r.threshold_min === cur ? '（当前）' : ''}</th>`).join('')}</tr>`;
  table.querySelector('tbody').innerHTML = metrics.map((m) => `<tr><td>${m.label}</td>${rows.map((r) => `<td class="num${r.threshold_min === cur ? ' cur' : ''}">${m.get(r)}</td>`).join('')}</tr>`).join('');

  const sorted = [...rows].sort((a, b) => b.threshold_min - a.threshold_min);
  const hi = sorted[0];
  const lo = sorted[sorted.length - 1];
  const notes = [];
  if (hi && lo && hi.threshold_min !== lo.threshold_min) {
    const lowDiff = (hi.coverage - lo.coverage) * 100;
    if (Math.abs(lowDiff) >= 0.05) {
      notes.push(lowDiff >= 0
        ? `${lo.threshold_min} 分钟比 ${hi.threshold_min} 分钟覆盖率低 ${lowDiff.toFixed(1)} 个百分点`
        : `${lo.threshold_min} 分钟比 ${hi.threshold_min} 分钟覆盖率高 ${Math.abs(lowDiff).toFixed(1)} 个百分点`);
    }
    notes.push(`缺口社区 ${hi.gap_communities} → ${lo.gap_communities} 个`);
    if (hi.top1?.id !== lo.top1?.id) notes.push(`首选从 ${hi.top1?.id || '—'} 变为 ${lo.top1?.id || '—'}`);
    else if (hi.top1) notes.push(`首选候选点不变（${hi.top1.id}）`);
  }
  $('#compareNote').textContent = notes.length ? notes.join('；') + '。' : '';
}

function renderStreetHint() {
  const el = $('#streetHint');
  if (!el) return;
  const hint = state.report?.credibility?.input_hint;
  if (!hint || !hint.text) {
    el.hidden = true;
    el.textContent = '';
    el.className = 'input-hint';
    return;
  }
  el.hidden = false;
  el.className = 'input-hint ' + (hint.level === 'error' ? 'error' : 'warn');
  el.textContent = hint.text;
}

function renderCandChips() {
  const rp = state.report;
  if (!rp) return;
  // 用候选池（含自定义候选）而不是「本轮已选」的 candidates —— 取消勾选后还能再勾回来
  const all = state.candidatesPool || rp.layers.candidates_all || rp.layers.candidates || rp.candidates;
  const checked = state.selectedIds ? new Set(state.selectedIds) : new Set(all.map((c) => c.id));
  const rankOf = (c) => rp.candidates.find((x) => x.id === c.id)?.rank ?? 999;
  const sorted = [...all].sort((a, b) => rankOf(a) - rankOf(b)); // 按综合分名次升序：第 1 名在最上面
  $('#candList').innerHTML = sorted.map((c) => {
    const scored = rp.candidates.find((x) => x.id === c.id);
    const on = checked.has(c.id);
    const best = scored?.rank === 1;
    const badge = best ? '<span class="star">★</span> ' : '';
    const rankTxt = scored ? `第 ${scored.rank} 名` : (on && state.onlyVerified && !c.venue_ready ? '未满足核实条件' : '未参评');
    const vLabel = scored?.verify_label || c.verify_label || '未核实';
    const vOff = (scored?.verify_status || c.verify_status || 'unverified') === 'unverified';
    return `<div class="chip${best ? ' best' : ''}">
      <label class="chip-main" title="${esc(c.name)}">
        <input type="checkbox" data-cid="${esc(c.id)}" ${on ? 'checked' : ''} />
        <b>${esc(c.id)}</b>
        <span class="chip-name">${esc(c.name)}</span>
        ${c.custom ? '<span class="tag-custom">自选</span>' : ''}
        <span class="tag-verify ${vOff ? 'off' : 'ok'}">${esc(vLabel)}</span>
        <span class="chip-rank">${badge}${rankTxt}</span>
      </label>
      <button type="button" class="chip-venue" data-venue-edit="candidate" data-venue-key="${esc(c.name)}" title="填写场地条件、成本参数并保存到台账">核查</button>
      ${c.custom ? `<button type="button" class="chip-remove" data-remove="${esc(c.id)}" title="移除这个自定义候选点">×</button>` : ''}
    </div>`;
  }).join('');
  $$('#candList input[type=checkbox]').forEach((el) => {
    el.addEventListener('change', () => {
      const ids = $$('#candList input[type=checkbox]').filter((x) => x.checked).map((x) => x.dataset.cid);
      if (!ids.length) { el.checked = true; return; } // 至少保留 1 个
      const allIds = (state.candidatesPool || all).map((c) => c.id);
      state.selectedIds = ids.length === allIds.length ? null : ids;
      run();
    });
  });
  $$('#candList .chip-remove').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      removeCandidate(btn.dataset.remove);
    });
  });
}

/* ---------------- 阶段 3/4：场地台账、核查弹窗、成本测算 ---------------- */
const ASSUMPTION_FIELDS = [
  { key: 'dining_rate', label: '就餐率假设', hint: '0–1，如 0.3 = 30%', step: 0.01 },
  { key: 'meals_per_person_per_day', label: '每人每天餐次', hint: '份/人·天', step: 0.5 },
  { key: 'days_per_month', label: '月运营天数', hint: '天/月', step: 1 },
  { key: 'delivery_share', label: '配送比例', hint: '0–1，占日需求餐数', step: 0.05 },
  { key: 'seat_turns_per_day', label: '餐位日翻台次数', hint: '次/天', step: 0.5 },
  { key: 'subsidy_per_meal', label: '补贴标准', hint: '元/餐（示例，待按当地政策核实）', step: 0.5 },
];
const PLAN_FIELDS = [
  { key: 'capex', label: '改造投入（元）' },
  { key: 'monthly_rent', label: '月租（元/月）' },
  { key: 'labor_monthly', label: '人工（元/月）' },
  { key: 'utilities_monthly', label: '水电（元/月）' },
  { key: 'food_cost_per_meal', label: '食材（元/餐）' },
  { key: 'delivery_cost_per_meal', label: '配送费（元/餐）' },
  { key: 'seats', label: '餐位数（个）' },
  { key: 'daily_capacity', label: '日供餐能力（份/天）' },
  { key: 'meal_price', label: '售价（元/餐）' },
];
let costRunTimer = null;
function queueCostRun(delay = 300) {
  clearTimeout(costRunTimer);
  costRunTimer = setTimeout(() => { run(); }, delay);
}
function scheduleCostSave() {
  clearTimeout(state.costSaveTimer);
  state.costSaveTimer = setTimeout(() => { saveCostAssumptions(); }, 350);
}

function pickAssumptionValues(src) {
  const out = {};
  for (const f of ASSUMPTION_FIELDS) {
    if (src && src[f.key] !== undefined && src[f.key] !== null) out[f.key] = src[f.key];
  }
  return out;
}
async function loadVenueLedger(street) {
  const st = String(street || '').trim() || '望京街道';
  try {
    const j = await (await fetch('/api/venue-ledger?street=' + encodeURIComponent(st))).json();
    if (!j.ok) throw new Error(j.error || '读取场地台账失败');
    state.venueLedger = j.ledger || { candidates: {}, existing: {}, cost_assumptions: {} };
    state._ledgerStreet = j.street || st;
    state.costAssumptions = pickAssumptionValues(j.cost_assumptions || state.costDefaults);
    if (j.cost_defaults) state.costDefaults = j.cost_defaults;
    if (j.cost_labels) state.costLabels = j.cost_labels;
    if (j.subsidy_policy) state.costPolicy = j.subsidy_policy;
    if (j.cost_note) state.costNoteCfg = j.cost_note;
    state.costFormBuilt = false;
    fillCostFormValues();
    const note = $('#costSavedNote');
    if (note) {
      note.textContent = j.ledger?.updated_at ? '台账最近保存：' + new Date(j.ledger.updated_at).toLocaleString('zh-CN') : '尚无台账记录，显示配置示例参数';
    }
  } catch (e) {
    state._ledgerStreet = st;
    if (!state.costAssumptions && state.costDefaults) state.costAssumptions = pickAssumptionValues(state.costDefaults);
  }
}
async function syncLedgerStreet(rp) {
  const street = rp?.venue?.street || rp?.meta?.street || state.street;
  if (street && street !== state._ledgerStreet) {
    await loadVenueLedger(street);
  } else if (!state.costAssumptions && state.costDefaults) {
    state.costAssumptions = pickAssumptionValues(state.costDefaults);
  }
}
function buildCostForm() {
  const box = $('#costAssumptions');
  if (!box) return;
  const vals = state.costAssumptions || state.costDefaults || {};
  const ranges = state.costRanges || {};
  box.innerHTML = ASSUMPTION_FIELDS.map((f) => {
    const rg = ranges[f.key] || [];
    const min = Number.isFinite(Number(rg[0])) ? Number(rg[0]) : 0;
    const max = Number.isFinite(Number(rg[1])) ? Number(rg[1]) : (f.key === 'dining_rate' || f.key === 'delivery_share' ? 1 : 100000);
    return `<label class="cost-field"><span>${esc(f.label)}</span>
      <input type="number" data-cost-key="${f.key}" value="${esc(vals[f.key] ?? '')}" min="${min}" max="${max}" step="${f.step}" />
      <small>${esc(f.hint)}</small></label>`;
  }).join('');
  state.costFormBuilt = true;
}
function fillCostFormValues() {
  const box = $('#costAssumptions');
  if (!box || !state.costFormBuilt) return;
  const vals = state.costAssumptions || state.costDefaults || {};
  for (const f of ASSUMPTION_FIELDS) {
    const el = box.querySelector(`[data-cost-key="${f.key}"]`);
    if (el && document.activeElement !== el) el.value = vals[f.key] ?? '';
  }
}
function readCostFormIntoState() {
  const box = $('#costAssumptions');
  if (!box) return;
  const next = { ...(state.costAssumptions || {}) };
  for (const f of ASSUMPTION_FIELDS) {
    const el = box.querySelector(`[data-cost-key="${f.key}"]`);
    if (!el) continue;
    const v = Number(el.value);
    if (el.value !== '' && Number.isFinite(v)) next[f.key] = v;
  }
  state.costAssumptions = next;
}
async function saveCostAssumptions() {
  const street = state._ledgerStreet || state.street;
  if (!street || !state.costAssumptions) return;
  const note = $('#costSavedNote');
  try {
    const r = await (await fetch('/api/venue-ledger/assumptions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ street, assumptions: state.costAssumptions }),
    })).json();
    if (!r.ok) throw new Error(r.error || '保存失败');
    if (state.venueLedger) state.venueLedger.cost_assumptions = r.cost_assumptions || {};
    if (note) note.textContent = '成本假设已保存到台账（' + new Date().toLocaleTimeString('zh-CN') + '）';
  } catch (e) {
    if (note) note.textContent = '成本假设保存失败：' + e.message;
  }
}
async function resetCostAssumptions() {
  if (!state.costDefaults) return;
  state.costAssumptions = pickAssumptionValues(state.costDefaults);
  state.costFormBuilt = false;
  renderCost();
  await saveCostAssumptions();
  await run();
}

function fmtMoney(v, digits = 0) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  return Number(v).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
function renderCost() {
  const rp = state.report;
  if (!rp) return;
  const card = $('#pCost');
  const cost = rp.cost;
  if (!card || !cost || !cost.by_candidate) { if (card) card.hidden = true; return; }
  card.hidden = false;
  if (!state.costFormBuilt) buildCostForm();
  else fillCostFormValues();

  const pol = cost.subsidy_policy || state.costPolicy;
  const polName = pol?.name || pol?.title || pol?.standard || pol?.source || '';
  $('#costPolicyNote').textContent = polName ? `补贴政策参照：${polName}（待按当地现行文件核实）` : '示例参数，待按当地政策核实';
  $('#costPolicyNote').title = [pol?.source, pol?.note].filter(Boolean).join(' · ');
  const a = cost.assumptions.values;
  $('#costNote').textContent = `${cost.note || state.costNoteCfg || ''} 当前：就餐率 ${(a.dining_rate * 100).toFixed(0)}%、每人每天 ${a.meals_per_person_per_day} 餐、月运营 ${a.days_per_month} 天、配送比例 ${(a.delivery_share * 100).toFixed(0)}%、补贴 ${a.subsidy_per_meal} 元/餐。改任一参数立即重算；候选点改造投入/月租/人工等在该点「核查」弹窗填写。`;

  const rows = cost.by_candidate || [];

  // 卡 2「花多少钱」：4 个数字（推荐组合投入/月成本 + 首推点每餐成本/平衡补贴）
  const rec = cost.optimizer?.recommended || null;
  const leadId = rec?.candidates?.[0]?.id || rows[0]?.id;
  const lead = rows.find((c) => c.id === leadId) || rows[0] || null;
  const costKpi = (k, v, sub) => `<div class="cost-kpi"><span class="k">${esc(k)}</span><b>${v}</b><span class="sub">${sub || ''}</span></div>`;
  const kpiBox = $('#costKpis');
  if (kpiBox) {
    kpiBox.innerHTML = [
      costKpi('推荐组合改造投入', rec ? `¥${fmtMoney(rec.capex_total)}` : '—', rec ? `${rec.count} 个点合计` : '预算内暂无可行的组合'),
      costKpi('推荐组合月总成本', rec ? `¥${fmtMoney(rec.monthly_total_cost)}` : '—', '租 + 人工 + 水电 + 食材 + 配送'),
      costKpi('首推点每餐成本', lead?.per_meal?.total_cost == null ? '—' : `¥${fmtMoney(lead.per_meal.total_cost, 2)}`, lead ? `${esc(lead.id)} · ${esc(lead.name)}` : '无候选点'),
      costKpi('首推点盈亏平衡补贴', lead?.per_meal?.break_even_subsidy == null ? '—' : `¥${fmtMoney(lead.per_meal.break_even_subsidy, 2)}/餐`, lead ? `现补贴 ¥${fmtMoney(lead.per_meal.current_subsidy, 2)}/餐` : '—'),
    ].join('');
  }
  $('#costTable tbody').innerHTML = rows.map((c) => {
    const d = c.demand, m = c.monthly, pm = c.per_meal, cap = c.capacity, pe = c.per_elderly;
    const gapTxt = pm.subsidy_gap == null ? '—' : (pm.subsidy_gap > 0 ? `缺 ¥${fmtMoney(pm.subsidy_gap, 2)}` : `结余 ¥${fmtMoney(Math.abs(pm.subsidy_gap), 2)}`);
    const capTxt = `供餐 ${d.daily_meals}/${cap.daily_capacity}${cap.fits_daily_capacity ? '' : `（缺 ${capSigned(cap.capacity_gap_daily)}）`}<br/>堂食 ${d.dine_in_daily_meals}/${cap.seat_capacity_daily}${cap.fits_seats ? '' : `（${capSigned(cap.seat_gap_daily)}）`}`;
    return `<tr>
      <td><b>${esc(c.id)} · ${esc(c.name)}</b> <span class="tag-src">第 ${c.rank} 名</span></td>
      <td class="num">${num(d.covered_elderly)}<span class="tag-est">估算</span></td>
      <td class="num">${num(d.daily_meals)}<br/><span class="small muted">月 ${num(d.monthly_meals)} 份</span></td>
      <td class="num">${fmtMoney(c.capex)}<br/><span class="small muted">新增 ${fmtMoney(pe.capex_per_new)}/人</span></td>
      <td class="num">${fmtMoney(m.total)}<br/><span class="small muted">固定 ${fmtMoney(m.fixed)} + 变动 ${fmtMoney(m.variable)}</span></td>
      <td class="num"><b>${pm.total_cost == null ? '—' : '¥' + fmtMoney(pm.total_cost, 2)}</b><br/><span class="small muted">变动 ¥${fmtMoney(pm.variable_cost, 2)}/餐</span></td>
      <td class="num">${pm.break_even_subsidy == null ? '—' : '¥' + fmtMoney(pm.break_even_subsidy, 2) + '/餐'}<br/><span class="small muted">现补贴 ¥${fmtMoney(pm.current_subsidy, 2)}/餐 · ${gapTxt}</span></td>
      <td class="num">${fmtMoney(m.subsidy_gap)}<br/><span class="small muted">不含补贴收支</span></td>
      <td class="num">${pe.monthly_per_new == null ? '—' : '¥' + fmtMoney(pe.monthly_per_new)}<br/><span class="small muted">已覆盖 ${fmtMoney(pe.monthly_per_covered)}/人</span></td>
      <td class="num">${capTxt}<br/>${cap.fits_capacity ? '<span class="tag-src">能力够用</span>' : '<span class="tag-warn">能力不足</span>'}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="10" class="muted">当前没有参与排序的候选点，无法测算成本。</td></tr>';
  $('#costTableNote').textContent = rows.length
    ? '月总成本 = 月租 + 人工 + 水电 + 食材 × 月需求餐数 + 配送费 × 月配送餐数；每餐成本 = 月总成本 ÷ 月需求餐数；盈亏平衡补贴 = max(0, (月总成本 − 售价 × 月需求餐数) ÷ 月需求餐数)；补贴缺口为负表示补贴后有结余、正表示每餐仍需补。'
    : '';

  $('#costDetail').innerHTML = rows.map((c) => {
    const m = c.monthly, d = c.demand, dl = c.delivery, p = c.plan || {};
    return `<details class="cost-detail-item">
      <summary><b>${esc(c.id)} · ${esc(c.name)}</b>：日需求 ${num(d.daily_meals)} 份（配送 ${num(dl.daily_meals)} 份）｜月总成本 ¥${fmtMoney(m.total)}｜改造投入 ¥${fmtMoney(c.capex)}</summary>
      <div class="cost-detail-body">
        <div>运营方案：改造投入 ¥${fmtMoney(p.capex)}，月租 ¥${fmtMoney(p.monthly_rent)}，人工 ¥${fmtMoney(p.labor_monthly)}，水电 ¥${fmtMoney(p.utilities_monthly)}，食材 ¥${p.food_cost_per_meal}/餐，配送费 ¥${p.delivery_cost_per_meal}/餐，餐位 ${p.seats} 个（日翻台 ${c.capacity.seat_turns_per_day} 次），日供餐能力 ${p.daily_capacity} 份，售价 ¥${p.meal_price}/餐。</div>
        <div>月成本：固定 ¥${fmtMoney(m.fixed)}（租 ${fmtMoney(m.rent)} + 人工 ${fmtMoney(m.labor)} + 水电 ${fmtMoney(m.utilities)}）；食材 ¥${fmtMoney(m.food)}；配送 ¥${fmtMoney(m.delivery)}（${num(dl.monthly_meals)} 份/月 × ¥${dl.cost_per_meal}）；自付收入 ¥${fmtMoney(m.selfpay_revenue)}；按现补贴标准补贴 ¥${fmtMoney(m.subsidy)}；月结余（正为盈余）¥${fmtMoney(m.net)}。</div>
        <div>需求与能力：覆盖老人 ${num(d.covered_elderly)} 位、新增覆盖 ${num(d.new_covered_elderly)} 位；供餐缺口 ${capSigned(c.capacity.capacity_gap_daily)} 份/天，餐位缺口 ${capSigned(c.capacity.seat_gap_daily)} 人次/天（堂食日需求 ${num(d.dine_in_daily_meals)}，餐位日接待 ${fmtMoney(c.capacity.seat_capacity_daily)}）。</div>
        ${(c.notes || []).length ? `<div class="small warn-text">${esc(c.notes.join(' '))}</div>` : ''}
      </div>
    </details>`;
  }).join('');

  const fl = Object.entries(cost.formulas || {}).map(([k, v]) => `<li><code>${esc(k)}</code>：${esc(v)}</li>`).join('');
  const al = Object.entries(cost.assumption_labels || {}).map(([k, v]) => `<li>${esc(v)}：当前 ${esc(a[k] ?? '—')}（来源：${esc(cost.assumptions.sources?.[k] || '—')}）</li>`).join('');
  $('#costFormulas').innerHTML = `<ul class="cost-formula-list">${fl}</ul><ul class="cost-formula-list">${al}</ul>`;
}
function capSigned(v) {
  const n = Number(v || 0);
  if (n > 0) return `缺 ${fmtMoney(n)}`;
  if (n < 0) return `余 ${fmtMoney(Math.abs(n))}`;
  return '0';
}

/* 卡 1「补在哪」：预算内推荐组合 + 换方案 + 预算输入 */
function renderScheme() {
  const rp = state.report;
  const op = rp?.cost?.optimizer;
  const main = $('#schemeMain');
  if (!main) return;
  if (!op) {
    main.innerHTML = '<p class="small muted">当前报告没有组合优化结果（旧版本报告）。</p>';
    const c0 = $('#schemeCount'); if (c0) c0.textContent = '';
    return;
  }
  const schemes = op.schemes || [];
  if (!schemes.length) state.schemeIdx = 0;
  const idx = schemes.length ? Math.max(0, Math.min(state.schemeIdx, schemes.length - 1)) : 0;
  const s = schemes[idx] || null;
  const allocById = new Map((rp.cost.allocation?.facilities || []).map((f) => [String(f.id), f]));

  const bin = $('#budgetInput');
  if (bin && document.activeElement !== bin) bin.value = op.budget_capex ?? '';
  const bNote = $('#budgetNote');
  if (bNote) bNote.textContent = op.budget_is_default
    ? `当前用配置默认预算 ${fmtMoney(op.budget_capex)} 元`
    : `当前预算 ${fmtMoney(op.budget_capex)} 元（页面输入）`;

  if (!s) {
    main.innerHTML = `<p class="small">预算 ${fmtMoney(op.budget_capex)} 元内没有可行组合；${op.candidate_count ? `共 ${op.candidate_count} 个候选点、${op.combos_total} 种组合，` : '当前没有可参评候选点，'}可提高预算或调低候选点改造投入。</p>`;
  } else {
    const names = s.ids.map((id, i) => `${esc(id)} · ${esc(s.names?.[i] || '')}`).join(' + ');
    const members = (s.candidates || []).map((c) => `${esc(c.id)} 分到 ${num(c.served_daily_meals)} 份/天（服务 ${num(c.served_elderly)} 人）`).join('；');
    const unit = [
      s.capex_per_new_served != null ? `每新增服务老人改造投入 ¥${fmtMoney(s.capex_per_new_served)}` : null,
      s.monthly_per_new_served != null ? `每新增服务老人月成本 ¥${fmtMoney(s.monthly_per_new_served)}` : null,
      s.capex_per_distance_covered != null ? `每按距离新增覆盖老人改造投入 ¥${fmtMoney(s.capex_per_distance_covered)}` : null,
    ].filter(Boolean).join('；');
    main.innerHTML = `<div class="scheme-title"><b>${names}</b>${idx === 0 && op.recommended ? ' <span class="tag-src">推荐</span>' : ''}</div>
      <div class="scheme-stats">
        <div><span>容量内新增服务</span><b>+${num(s.new_served_elderly)} 位</b></div>
        <div><span>按距离新增覆盖</span><b>+${num(s.new_covered_distance_elderly)} 位</b></div>
        <div><span>改造投入</span><b>¥${fmtMoney(s.capex_total)}</b></div>
        <div><span>月总成本</span><b>¥${fmtMoney(s.monthly_total_cost)}</b></div>
      </div>
      <p class="small muted" style="margin:6px 0 0">按容量分配后：${members || '—'}${unit ? `；${unit}` : ''}。</p>`;
  }
  const cnt = $('#schemeCount');
  if (cnt) cnt.textContent = schemes.length ? `第 ${idx + 1} / ${schemes.length} 套（只列预算内前 ${op.top_n} 套）` : '';
  const sw = $('#btnSwitchScheme');
  if (sw) {
    sw.disabled = schemes.length < 2;
    sw.textContent = schemes.length < 2 ? '换方案' : `换方案（${idx + 1}/${schemes.length}）`;
  }
  const wn = $('#whereNotes');
  if (wn) wn.innerHTML = (op.notes || []).slice(0, 3).map((n) => `<div>${esc(n)}</div>`).join('');
}

/* 卡 3「还缺什么核实」：核实摘要 + 去核查 / 导出核查表 */
function renderVerifyCard() {
  const rp = state.report;
  if (!rp) return;
  const vs = rp.venue?.summary || {};
  const el = $('#verifySummary');
  if (el) {
    el.innerHTML = `候选点场地已核实 <b>${vs.candidates_verified ?? 0}/${vs.candidates_total ?? 0}</b>、满足可参评条件 <b>${vs.candidates_venue_ready ?? 0}</b> 个；现有助餐点营业状态已核实 <b>${vs.existing_verified ?? 0}/${vs.existing_total ?? 0}</b> 个。场地条件默认未核实，以「核查」保存到场地台账的值为准。`;
  }
  const notes = $('#verifyNotes');
  if (notes) {
    const tips = [];
    if ((vs.existing_total || 0) > 0) tips.push(`现有助餐点 ${vs.existing_unverified ?? 0} 个营业状态待核实；餐位数未填时容量按不设上限估算，填入后更准。`);
    if ((vs.candidates_total || 0) > 0) tips.push(`候选点 ${vs.candidates_unverified ?? 0} 个场地面积、权属、租金、无障碍与消防待核实。`);
    if (rp.venue?.only_verified) tips.push(`已开启「仅已核实且无障碍/消防通过」筛选，排除 ${vs.excluded_by_filter ?? 0} 个候选点。`);
    notes.innerHTML = tips.map((t) => `<div>${esc(t)}</div>`).join('');
  }
  const sumEl = $('#venueSummary');
  if (sumEl) {
    sumEl.textContent = `场地台账${rp.venue?.ledger_updated_at ? '更新于 ' + new Date(rp.venue.ledger_updated_at).toLocaleString('zh-CN') : '尚无保存记录'}${vs.excluded_by_filter ? ` · 筛选排除 ${vs.excluded_by_filter}` : ''}`;
  }
}

function triTxt(x) { return x === true ? '满足' : (x === false ? '不满足' : '待核实'); }
function renderVenue() {
  const rp = state.report;
  if (!rp || !rp.venue) return;
  const v = rp.venue;
  const s = v.summary || {};
  const sumEl = $('#venueSummary');
  if (sumEl) {
    sumEl.textContent = `候选已核实 ${s.candidates_verified ?? 0}/${s.candidates_total ?? 0} · 可参评 ${s.candidates_venue_ready ?? 0} · 现有助餐点已核实 ${s.existing_verified ?? 0}/${s.existing_total ?? 0}${s.excluded_by_filter ? ` · 筛选排除 ${s.excluded_by_filter}` : ''}${v.ledger_updated_at ? ' · 台账更新于 ' + new Date(v.ledger_updated_at).toLocaleString('zh-CN') : ''}`;
  }
  const et = $('#existingVenueTable tbody');
  if (et) {
    et.innerHTML = (v.existing || []).map((e) => `<tr>
      <td><b>${esc(e.name)}</b>${e.type ? `<br/><span class="small muted">${esc(e.type)}</span>` : ''}</td>
      <td class="small">${esc(e.address || '—')}</td>
      <td>${esc(e.open_status_label || '待核实')}</td>
      <td class="num">${e.seats == null ? '—' : e.seats}</td>
      <td>${esc(e.operator || '—')}</td>
      <td><span class="tag-verify ${e.verified ? 'ok' : 'off'}">${esc(e.verify_status_label || '未核实')}</span></td>
      <td class="small">${esc(e.verified_at || '—')}</td>
      <td><button type="button" class="btn btn-ghost btn-sm" data-venue-edit="existing" data-venue-key="${esc(e.name)}">核查</button></td>
    </tr>`).join('') || '<tr><td colspan="8" class="muted">暂无现有助餐点</td></tr>';
  }
  const ct = $('#venueCandTable tbody');
  if (ct) {
    ct.innerHTML = (v.candidates || []).map((c) => `<tr>
      <td><b>${esc(c.id)} · ${esc(c.name)}</b>${c.scored ? ` <span class="tag-src">第 ${c.rank} 名</span>` : ' <span class="tag-src">未参评</span>'}</td>
      <td>${esc(c.venue_type || '—')}</td>
      <td class="num">${c.area_sqm == null ? '—' : num(c.area_sqm)}</td>
      <td>${esc(c.ownership || '—')}</td>
      <td>${esc(c.available_from || '—')}</td>
      <td><span class="tag-verify ${c.accessible === true ? 'ok' : (c.accessible === false ? 'bad' : 'off')}">${triTxt(c.accessible)}</span></td>
      <td><span class="tag-verify ${c.fire_safe === true ? 'ok' : (c.fire_safe === false ? 'bad' : 'off')}">${triTxt(c.fire_safe)}</span></td>
      <td><span class="tag-verify ${c.verified ? 'ok' : 'off'}">${esc(c.verify_status_label || '未核实')}</span>${c.verified_at ? `<br/><span class="small muted">${esc(c.verified_at)}</span>` : ''}</td>
      <td>${c.venue_ready ? '<span class="tag-src">可参评</span>' : `<span class="small muted" title="${esc((c.readiness_reasons || []).join('；'))}">不可参评</span>`}</td>
      <td><button type="button" class="btn btn-ghost btn-sm" data-venue-edit="candidate" data-venue-key="${esc(c.name)}">核查</button></td>
    </tr>`).join('') || '<tr><td colspan="10" class="muted">暂无候选点</td></tr>';
  }
}

function vfInput(label, key, val, attrs = '') {
  return `<label class="vf"><span>${esc(label)}</span><input data-vf="${esc(key)}" value="${esc(val ?? '')}" ${attrs} /></label>`;
}
function vfNum(label, key, val) {
  return vfInput(label, key, val, 'type="number" min="0" step="any"');
}
function vfSelect(label, key, val, opts) {
  return `<label class="vf"><span>${esc(label)}</span><select data-vf="${esc(key)}">${opts.map((o) => `<option value="${esc(o.v)}"${String(val ?? '') === String(o.v) ? ' selected' : ''}>${esc(o.t)}</option>`).join('')}</select></label>`;
}
function verifyOptions() {
  return [{ v: 'unverified', t: '未核实' }, { v: 'phone', t: '已电话核实' }, { v: 'site', t: '已实地核实' }];
}
function buildExistingVenueForm(src) {
  return `<div class="vf-grid">
    ${vfSelect('营业状态', 'open_status', src.open_status || 'unknown', [
      { v: 'unknown', t: '待核实' }, { v: 'open', t: '营业' }, { v: 'closed', t: '停业' }, { v: 'suspended', t: '暂停/装修' },
    ])}
    ${vfNum('餐位数（个）', 'seats', src.seats)}
    ${vfInput('运营方', 'operator', src.operator || '', 'type="text" placeholder="实际运营主体"')}
    ${vfSelect('核实状态', 'verify_status', src.verify_status || 'unverified', verifyOptions())}
    ${vfInput('核实时间', 'verified_at', src.verified_at || '', 'type="text" placeholder="如 2026-12-27（电话/实地核实日期）"')}
    ${vfInput('核实备注', 'verify_note', src.verify_note || '', 'type="text" placeholder="联系人、核实方式、异常情况"')}
  </div>`;
}
function buildCandidateVenueForm(src) {
  return `
    <div class="vf-section">场地条件</div>
    <div class="vf-grid">
      ${vfInput('场地类型', 'venue_type', src.venue_type || '', 'type="text" placeholder="如 社区配套用房 / 底商 / 养老驿站"')}
      ${vfNum('面积（㎡）', 'area_sqm', src.area_sqm)}
      ${vfInput('产权 / 出租方', 'ownership', src.ownership || '', 'type="text" placeholder="产权单位或出租方"')}
      ${vfInput('联系人 / 方式', 'contact', src.contact || '', 'type="text" placeholder="联系人与电话"')}
      ${vfInput('可用时间', 'available_from', src.available_from || '', 'type="text" placeholder="如 签约后 1 个月 / 2027-01 起"')}
      ${vfInput('运营主体', 'operator', src.operator || '', 'type="text" placeholder="拟定运营方"')}
      ${vfSelect('无障碍条件', 'accessible', src.accessible === true ? 'true' : (src.accessible === false ? 'false' : 'null'), [
        { v: 'null', t: '待核实' }, { v: 'true', t: '满足' }, { v: 'false', t: '不满足' },
      ])}
      ${vfSelect('消防条件', 'fire_safe', src.fire_safe === true ? 'true' : (src.fire_safe === false ? 'false' : 'null'), [
        { v: 'null', t: '待核实' }, { v: 'true', t: '满足' }, { v: 'false', t: '不满足' },
      ])}
      ${vfSelect('核实状态', 'verify_status', src.verify_status || 'unverified', verifyOptions())}
      ${vfInput('核实时间', 'verified_at', src.verified_at || '', 'type="text" placeholder="如 2026-12-27（电话/实地核实日期）"')}
      ${vfInput('核实备注', 'verify_note', src.verify_note || '', 'type="text" placeholder="联系人、核实方式、异常情况"')}
    </div>
    <div class="vf-section">成本参数（元/月、元/餐、份/天；留空按配置示例参数）</div>
    <div class="vf-grid">
      ${PLAN_FIELDS.map((f) => vfNum(f.label, f.key, src[f.key])).join('')}
    </div>
    <p class="small muted" style="margin:8px 0 0">条件：已电话/实地核实，且无障碍、消防都选「满足」，该候选点才会被认定为可参评；开启「仅已核实…参与排序」后未满足的点不参与排序。</p>`;
}
function venueRowOf(type, key) {
  const rp = state.report;
  if (type === 'existing') return (rp?.venue?.existing || []).find((e) => String(e.name) === String(key));
  return (rp?.venue?.candidates || []).find((c) => String(c.name) === String(key))
    || (rp?.candidates || []).find((c) => String(c.name) === String(key));
}
function switchVenueTab(tab) {
  const t = tab === 'existing' ? 'existing' : 'candidate';
  $$('#venueModal .vtab').forEach((b) => b.classList.toggle('on', b.dataset.vtab === t));
  const pc = $('#vpanel-candidate');
  const pe = $('#vpanel-existing');
  if (pc) pc.hidden = t !== 'candidate';
  if (pe) pe.hidden = t !== 'existing';
}
function openVenueTabs(tab) {
  if (!state.report) return;
  const m = $('#venueModal');
  if (!m) return;
  m.hidden = false;
  switchVenueTab(tab);
  const wrap = $('#venueEditWrap');
  if (wrap) wrap.hidden = true;
  state.venueModal = null;
}
function closeVenueEdit() {
  const wrap = $('#venueEditWrap');
  if (wrap) wrap.hidden = true;
  state.venueModal = null;
}
function openVenueModal(type, key) {
  if (!state.report) return;
  const row = venueRowOf(type, key);
  const bucket = type === 'existing' ? state.venueLedger?.existing : state.venueLedger?.candidates;
  const ledgerEntry = bucket && bucket[key];
  const src = ledgerEntry ? { ...(row || {}), ...ledgerEntry } : (row || {});
  state.venueModal = { type, key, row: src };
  $('#venueModal').hidden = false;
  switchVenueTab(type === 'existing' ? 'existing' : 'candidate');
  $('#venueModalTitle').textContent = type === 'existing'
    ? `现有助餐点核查 · ${key}`
    : `候选场地与成本参数 · ${row?.id ? row.id + ' · ' : ''}${key}`;
  $('#venueForm').innerHTML = type === 'existing' ? buildExistingVenueForm(src) : buildCandidateVenueForm(src);
  const msg = $('#venueFormMsg');
  msg.hidden = true; msg.textContent = ''; msg.className = 'cand-msg';
  const wrap = $('#venueEditWrap');
  if (wrap) {
    wrap.hidden = false;
    wrap.scrollIntoView({ block: 'nearest' });
  }
}
function closeVenueModal() {
  const m = $('#venueModal');
  if (m) m.hidden = true;
  const wrap = $('#venueEditWrap');
  if (wrap) wrap.hidden = true;
  state.venueModal = null;
}
function formNum(raw) {
  const s = String(raw ?? '').trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}
async function saveVenueModal() {
  const vm = state.venueModal;
  if (!vm) return;
  const form = $('#venueForm');
  const btn = $('#btnSaveVenue');
  const msg = $('#venueFormMsg');
  const showErr = (t) => { msg.hidden = false; msg.className = 'cand-msg error'; msg.textContent = t; };
  const val = (k) => form.querySelector(`[data-vf="${k}"]`)?.value ?? '';
  const patch = {};
  if (vm.type === 'existing') {
    patch.open_status = val('open_status') || 'unknown';
    patch.seats = formNum(val('seats'));
    patch.operator = val('operator').trim();
    patch.verify_status = val('verify_status') || 'unverified';
    patch.verified_at = val('verified_at').trim();
    patch.verify_note = val('verify_note').trim();
  } else {
    for (const k of ['venue_type', 'ownership', 'contact', 'available_from', 'operator', 'verified_at', 'verify_note']) patch[k] = val(k).trim();
    const tri = (k) => { const v = val(k); return v === 'true' ? true : (v === 'false' ? false : null); };
    patch.accessible = tri('accessible');
    patch.fire_safe = tri('fire_safe');
    patch.verify_status = val('verify_status') || 'unverified';
    patch.area_sqm = formNum(val('area_sqm'));
    for (const f of PLAN_FIELDS) patch[f.key] = formNum(val(f.key));
  }
  if (Object.values(patch).some((x) => typeof x === 'number' && Number.isNaN(x))) {
    showErr('数字字段请填写有效数字（留空表示按示例参数 / 未填写）。');
    return;
  }
  btn.disabled = true; btn.textContent = '保存中…';
  try {
    const street = state.report?.venue?.street || state._ledgerStreet || state.street;
    const url = vm.type === 'existing' ? '/api/venue-ledger/existing' : '/api/venue-ledger/candidate';
    const r = await (await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ street, name: vm.key, patch }),
    })).json();
    if (!r.ok) throw new Error(r.error || '保存失败');
    if (!state.venueLedger) state.venueLedger = { candidates: {}, existing: {}, cost_assumptions: {} };
    const bucketKey = vm.type === 'existing' ? 'existing' : 'candidates';
    state.venueLedger[bucketKey] = state.venueLedger[bucketKey] || {};
    state.venueLedger[bucketKey][vm.key] = r.entry;
    closeVenueModal();
    await run();
  } catch (e) {
    showErr('保存失败：' + e.message);
  } finally {
    btn.disabled = false; btn.textContent = '保存并重算';
  }
}

/* 现场核查表（可打印 / Word 打开）：现有助餐点待核实清单 + 候选点核查项 */
function buildChecklistHtml(rp) {
  const e = (v) => esc(v);
  const v = rp.venue || { existing: [], candidates: [], summary: {} };
  const gen = new Date(rp.meta.generated_at).toLocaleString('zh-CN');
  const box = '<span class="cb">□</span>';
  const existingRows = (v.existing || []).map((x, i) => `<tr>
    <td class="c">${i + 1}</td>
    <td>${e(x.name)}</td>
    <td>${e(x.address || '')}</td>
    <td>${e(x.open_status_label || '待核实')}</td>
    <td class="c">${box} 营业 ${box} 停业 ${box} 暂停/装修 ${box} 未找到</td>
    <td></td>
    <td></td>
    <td class="c">${box} 电话 ${box} 实地</td>
    <td></td>
    <td></td>
    <td></td>
  </tr>`).join('');
  const candRows = (v.candidates || []).map((c, i) => `<tr>
    <td class="c">${i + 1}</td>
    <td>${e(c.id)} · ${e(c.name)}<br/><span class="sub">${e(c.address || '')}</span></td>
    <td>${e(c.venue_type || '')}</td>
    <td></td>
    <td></td>
    <td></td>
    <td></td>
    <td class="c">${box} 满足 ${box} 不满足 ${box} 待核实</td>
    <td class="c">${box} 满足 ${box} 不满足 ${box} 待核实</td>
    <td>${e(c.verify_status_label || '未核实')}</td>
    <td class="c">${box} 电话 ${box} 实地</td>
    <td></td>
    <td></td>
    <td></td>
  </tr>`).join('');
  const blankExisting = Array.from({ length: 3 }).map((_, i) => `<tr><td class="c">${(v.existing || []).length + i + 1}</td><td></td><td></td><td>待核实</td><td>${box} 营业 ${box} 停业 ${box} 暂停/装修 ${box} 未找到</td><td></td><td></td><td>${box} 电话 ${box} 实地</td><td></td><td></td><td></td></tr>`).join('');
  const blankCand = Array.from({ length: 3 }).map((_, i) => `<tr><td class="c">${(v.candidates || []).length + i + 1}</td><td></td><td></td><td></td><td></td><td></td><td></td><td>${box} 满足 ${box} 不满足 ${box} 待核实</td><td>${box} 满足 ${box} 不满足 ${box} 待核实</td><td>未核实</td><td>${box} 电话 ${box} 实地</td><td></td><td></td><td></td></tr>`).join('');
  return `<!doctype html>
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head>
<meta charset="utf-8">
<title>现场核查表 · ${e(rp.meta.street)}</title>
<style>
  @page { size: A4 landscape; margin: 12mm 10mm; }
  body { font-family: "Microsoft YaHei", "PingFang SC", SimSun, sans-serif; font-size: 9.5pt; color: #1C2A24; line-height: 1.45; }
  h1 { font-size: 16pt; color: #0E3B2E; margin: 0 0 2pt; }
  h2 { font-size: 11pt; color: #0E3B2E; margin: 12pt 0 4pt; border-bottom: 1px solid #C99A3D; padding-bottom: 2pt; }
  .meta { font-size: 8.5pt; color: #4A5A52; margin-bottom: 6pt; }
  .note { font-size: 8.5pt; color: #4A5A52; background: #F7F4EC; border: 1px solid #DDD8C9; padding: 5pt 7pt; margin: 4pt 0 6pt; }
  table { border-collapse: collapse; width: 100%; margin: 3pt 0 6pt; }
  th, td { border: 1px solid #9A9484; padding: 4pt 4pt; vertical-align: top; word-break: break-all; }
  th { background: #F3F0E4; color: #4A5A52; font-size: 8pt; text-align: left; }
  td.c { text-align: center; white-space: nowrap; }
  .cb { font-family: SimSun, serif; font-size: 10pt; }
  .sub { font-size: 8pt; color: #6B7A72; }
  .foot { margin-top: 10pt; font-size: 8pt; color: #7C8A82; border-top: 1px solid #DDD8C9; padding-top: 4pt; }
</style>
</head>
<body>
<h1>助餐点场地现场核查表 · ${e(rp.meta.street)}</h1>
<div class="meta">审计对象：${e(rp.meta.street)}（${e(rp.meta.formatted_address || rp.meta.street)}） · 步行阈值 ${rp.meta.threshold_min} 分钟 · 打印时间：${e(new Date().toLocaleString('zh-CN'))}<br/>数据来源：${e(rp.dataset?.label || (rp.meta.mode === 'live' ? '高德实时 POI' : '演示数据'))} · 对应报告生成时间：${e(gen)}</div>
<div class="note">填写说明：自动抓取的 POI 与公开资料默认「未核实」，不能直接当作已核实场地。请逐点电话或实地确认，把结果填回页面「核查」并保存（刷新仍在）。候选点须「已电话/实地核实」且无障碍、消防均「满足」，才可作为可参评候选点。</div>

<h2>一、现有助餐点核查表（待核实 ${v.summary?.existing_unverified ?? 0} / 共 ${v.summary?.existing_total ?? 0} 个）</h2>
<table>
  <tr><th>序号</th><th>名称</th><th>地址</th><th>当前记录状态</th><th>现场实际营业状态</th><th>实际餐位数</th><th>实际运营方</th><th>核实方式</th><th>核实人</th><th>核实日期</th><th>备注</th></tr>
  ${existingRows || '<tr><td colspan="11">暂无现有助餐点</td></tr>'}
  ${blankExisting}
</table>

<h2>二、候选点场地核查表（候选点 ${v.summary?.candidates_total ?? 0} 个，可参评 ${v.summary?.candidates_venue_ready ?? 0} 个）</h2>
<table>
  <tr><th>序号</th><th>候选点</th><th>场地类型</th><th>面积（㎡）</th><th>月租（元/月）</th><th>产权 / 出租方</th><th>联系人 / 方式</th><th>无障碍</th><th>消防</th><th>当前核实状态</th><th>核实方式</th><th>可用时间</th><th>核实人 / 日期</th><th>备注</th></tr>
  ${candRows || '<tr><td colspan="14">暂无候选点</td></tr>'}
  ${blankCand}
</table>
<div class="foot">本表由「银发助餐点规划师」根据报告 ${e(rp.schema || 'audit-report/v1')} 生成；只记录真实核查结果，不预先判定场地合格与否。</div>
</body>
</html>`;
}
function exportChecklist(btn) {
  if (!state.report) return;
  const rp = state.report;
  downloadBlob(`${reportFileBase(rp)}_现场核查表.doc`, '\ufeff' + buildChecklistHtml(rp), 'application/msword;charset=utf-8');
  flashButton(btn, '已下载核查表');
}

/* ---------------- 地图 ---------------- */
function renderMap() {
  const rp = state.report;
  if (!rp) return;
  if (!window.AMap || !window.__AMAP_CFG__?.hasJs) {
    renderFallbackMap(rp);
    return;
  }
  // 高德脚本晚到：之前可能先展示了散点示意图，真实地图可用时切回来并重新量尺寸
  document.querySelector('.map-shell')?.classList.remove('no-js');
  $('#mapFallback')?.classList.remove('show');
  const center = rp.layers.existing[0]?.location || rp.layers.candidates[0]?.location || [116.47, 39.99];
  if (!state.map) {
    state.map = new AMap.Map('map', { zoom: 12, center, mapStyle: 'amap://styles/whitesmoke' });
  } else {
    state.map.resize();
  }
  state.map.remove(state.mapLayers);
  state.mapLayers = [];

  const showExisting = $('#lyExisting').checked, showSampling = $('#lySampling').checked;
  const showCand = $('#lyCandidates').checked, showHull = $('#lyHull').checked;

  // 现有助餐点（深绿菱形）
  if (showExisting) for (const e of rp.layers.existing) {
    const m = new AMap.Marker({ position: e.location, title: e.name, content: '<div style="width:14px;height:14px;background:#1B5E4A;border:2px solid #fff;transform:rotate(45deg);box-shadow:0 1px 4px rgba(0,0,0,.3)"></div>' });
    m.setLabel({ content: `<span style="font-size:11px;color:#0E3B2E;background:rgba(255,255,255,.85);padding:1px 5px;border-radius:4px">${e.name}</span>`, direction: 'top' });
    state.map.add(m); state.mapLayers.push(m);
  }
  // 采样点（可达=金；缺口=红）
  if (showSampling) for (const p of rp.layers.sampling_points) {
    const color = p.reachable ? '#C99A3D' : '#B0392B';
    const m = new AMap.CircleMarker({ center: p.location, radius: 4, fillColor: color, fillOpacity: .85, strokeColor: '#fff', strokeWeight: 1 });
    m.on('click', () => new AMap.InfoWindow({ content: `<b>${esc(p.name)}</b><br/>社区：${esc(p.community || '')}<br/>估算老人：${p.P || 0}（估算）<br/>距最近助餐点：${esc(distText(p))}` }).open(state.map, p.location));
    state.map.add(m); state.mapLayers.push(m);
  }
  // 候选点（砖橙）
  if (showCand) for (const c of rp.layers.candidates) {
    const m = new AMap.Marker({ position: c.location, content: '<div style="width:16px;height:16px;background:#D97706;border:2px solid #fff;border-radius:50%;box-shadow:0 1px 4px rgba(0,0,0,.3)"></div>' });
    m.setLabel({ content: `<span style="font-size:11px;color:#7A3E00;background:rgba(255,255,255,.9);padding:1px 5px;border-radius:4px">${c.id} ${c.name}</span>`, direction: 'bottom' });
    state.map.add(m); state.mapLayers.push(m);
  }
  // 覆盖包络（采样点可达的凸包近似）
  if (showHull) {
    const pts = rp.layers.sampling_points.filter((p) => p.reachable).map((p) => p.location);
    const hull = convexHull(pts);
    if (hull.length >= 3) {
      const poly = new AMap.Polygon({ path: hull, fillColor: '#1B5E4A', fillOpacity: .16, strokeColor: '#1B5E4A', strokeWeight: 1, strokeStyle: 'dashed' });
      state.map.add(poly); state.mapLayers.push(poly);
    }
  }
  // 视野对准全部点位：第二个参数 true = 即时跳转、不播平滑动画（切城市不会飞半天/卡在半路）
  if (state.mapLayers.length) state.map.setFitView(state.mapLayers, true, [40, 40, 40, 40]);
  // 街道/区县边界（DistrictSearch，随地点变化重查，失败不影响）
  try {
    const areaKey = rp.meta.street;
    if (state._districtKey !== areaKey && /街道|镇|乡|区|县/.test(areaKey)) {
      state._districtKey = areaKey;
      const ds = new AMap.DistrictSearch({ subdistrict: 0, extensions: 'all', level: 'street' });
      ds.search(areaKey, (status, result) => {
        if (state._districtKey !== areaKey) return; // 期间又切了地点，丢弃旧结果
        if (status === 'complete' && result.districtList?.[0]?.boundaries) {
          result.districtList[0].boundaries.forEach((b) => {
            const p = new AMap.Polygon({ path: b, fillOpacity: 0, strokeColor: '#C99A3D', strokeWeight: 2, strokeStyle: 'solid' });
            state.map.add(p); state.mapLayers.push(p);
          });
        }
      });
    }
  } catch { /* ignore */ }
}

/* 点击左栏表格行 → 地图定位并弹信息窗 */
function focusMap(location, html) {
  if (!state.map || !state.useAmap) return;
  state.map.setZoom(15, true);
  state.map.setCenter(location, true);
  new AMap.InfoWindow({ content: html, offset: new AMap.Pixel(0, -10) }).open(state.map, location);
}

/* 凸包（Andrew monotone chain）— 用于「覆盖包络」近似 */
function convexHull(points) {
  if (points.length < 3) return points;
  const pts = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of pts) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

/* 无 JS Key 时的「坐标散点示意图」（SVG），保证页面依然可看可点 */
function renderFallbackMap(rp) {
  const fb = $('#mapFallback');
  fb.classList.add('show');
  document.querySelector('.map-shell')?.classList.add('no-js');
  const all = [
    ...rp.layers.existing.map((e) => ({ ...e, kind: 'existing', color: '#1B5E4A' })),
    ...rp.layers.candidates.map((c) => ({ ...c, kind: 'cand', color: '#D97706' })),
    ...rp.layers.sampling_points.map((p) => ({ ...p, name: p.name, kind: 'samp', color: p.reachable ? '#C99A3D' : '#B0392B' })),
  ];
  if (!all.length) return;
  const lons = all.map((a) => a.location[0]), lats = all.map((a) => a.location[1]);
  const minLon = Math.min(...lons) - 0.002, maxLon = Math.max(...lons) + 0.002;
  const minLat = Math.min(...lats) - 0.002, maxLat = Math.max(...lats) + 0.002;
  const W = 760, H = 380, PAD = 18;
  const X = (lon) => PAD + ((lon - minLon) / (maxLon - minLon)) * (W - 2 * PAD);
  const Y = (lat) => H - PAD - ((lat - minLat) / (maxLat - minLat)) * (H - 2 * PAD);
  const showHull = $('#lyHull')?.checked;
  const hullPts = rp.layers.sampling_points.filter((p) => p.reachable).map((p) => `${X(p.location[0]).toFixed(1)},${Y(p.location[1]).toFixed(1)}`).join(' ');
  const svg = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block;background:#EEF1EA;border-radius:10px">
    ${showHull && hullPts ? `<polygon points="${hullPts}" fill="rgba(27,94,74,.14)" stroke="#1B5E4A" stroke-dasharray="4 4" />` : ''}
    ${all.map((a) => {
      const cx = X(a.location[0]), cy = Y(a.location[1]);
      if (a.kind === 'existing') return `<rect x="${cx - 6}" y="${cy - 6}" width="12" height="12" fill="${a.color}" stroke="#fff" transform="rotate(45 ${cx} ${cy})"><title>${a.name}</title></rect>`;
      if (a.kind === 'cand') return `<circle cx="${cx}" cy="${cy}" r="7" fill="${a.color}" stroke="#fff"><title>${a.id} ${a.name}</title></circle>`;
      return `<circle cx="${cx}" cy="${cy}" r="4" fill="${a.color}" stroke="#fff" opacity=".9"><title>${a.name}${a.reachable ? '（可达）' : '（缺口）'}</title></circle>`;
    }).join('')}
  </svg>`;
  document.getElementById('mapFallback').innerHTML = `<div class="note">未配置高德 JS API Key（<code>AMAP_JS_KEY</code>），地图改为「坐标散点示意图」；填入 Key 后自动加载真实地图。</div>${svg}`;
}

/* ---------------- 日志 ---------------- */
async function loadLogs() {
  try {
    const j = await (await fetch('/api/calls?limit=60')).json();
    const rows = j.calls || [];
    const tb = $('#logTable tbody');
    tb.innerHTML = rows.map((r) => `<tr>
      <td class="small">${new Date(r.ts).toLocaleString('zh-CN')}</td>
      <td><b>${r.tool}</b></td>
      <td class="code small">${(r.params_summary || r.params_hash || '').slice(0, 60)}</td>
      <td class="num">${r.returned ?? 0}</td>
      <td class="num">${r.elapsed_ms ?? 0}</td>
      <td class="num">${r.http_status ?? ''}</td>
      <td>${r.channel || ''}</td>
      <td>${r.cached ? '是' : '否'}</td>
      <td class="small">${r.note || ''}</td>
    </tr>`).join('') || '<tr><td colspan="9" class="muted">暂无调用记录</td></tr>';
    const s = j.summary || {};
    $('#logSummary').textContent = `共 ${s.total || 0} 条调用 · ` + (s.by_tool || []).map((b) => `${b.tool} ×${b.count}`).join(' · ');
  } catch { /* ignore */ }
}

/* ---------------- 复制 ---------------- */
async function writeClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 无权限 / 非安全上下文 → 退回 execCommand */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
async function copyText(text, btn) {
  const ok = await writeClipboard(text);
  if (ok && btn) {
    btn.dataset.orig = btn.dataset.orig || btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => { btn.textContent = btn.dataset.orig; }, 1600);
  }
  return ok;
}
function buildSummaryText(rp) {
  const cr = rp.credibility || {};
  const k = rp.overview.kpi;
  const dsKind = rp.meta.dataset_kind || 'live-poi';
  const isDs = dsKind === 'public-pilot' || dsKind === 'imported';
  const dataSrc = isDs
    ? `数据底座：${rp.meta.dataset_label || '导入数据'}`
    : (rp.meta.mode === 'live' ? '实时取数（高德 Web 服务 API）' : '演示数据（估算）');
  const lines = [];
  lines.push('【银发助餐点规划 · 上会摘要】');
  lines.push(`审计对象：${rp.meta.street}（${rp.meta.formatted_address || rp.meta.street}）｜步行阈值 ${rp.meta.threshold_min} 分钟｜步行${rp.meta.walk_mode === 'exact' ? '精确模式' : '快速模式'}｜${dataSrc}`);
  lines.push(`结论：${rp.overview.one_liner}`);
  lines.push(`关键数字：现状覆盖率 ${pct(rp.coverage.value)}（${num(rp.coverage.numerator_elderly)} / ${num(rp.coverage.denominator_elderly)} 位估算老人）；缺口${k.gap_unit === '个采样点' ? '采样点' : '社区'} ${k.gap_communities} 个；首选补点新增覆盖 +${num(k.top1_delta)} 位估算老人。`);
  const top = rp.candidates?.[0];
  if (top) {
    lines.push(`推荐候选点：第 1 名 ${top.id}·${top.name}（综合分 ${top.metrics.score.toFixed(3)}，可达率 ${pct(top.metrics.reach_rate)}，公平性 ${pct(top.metrics.equity)}，重叠 ${pct(top.metrics.overlap)}，新增覆盖 +${num(top.delta_vs_baseline.covered_elderly)} 位估算老人，场地${top.verify_label || '未核实'}）。`);
  }
  const vs = rp.venue?.summary;
  if (vs) {
    lines.push(`场地核实：候选点已核实 ${vs.candidates_verified ?? 0}/${vs.candidates_total ?? 0}、满足可参评条件 ${vs.candidates_venue_ready ?? 0} 个；现有助餐点营业状态已核实 ${vs.existing_verified ?? 0}/${vs.existing_total ?? 0} 个${rp.venue.only_verified ? '；本轮仅已核实且无障碍/消防通过的候选点参与排序' : ''}。`);
  }
  if (rp.cost?.by_candidate?.length) {
    const ca = rp.cost.assumptions.values;
    lines.push(`成本测算（示例参数估算）：就餐率 ${(ca.dining_rate * 100).toFixed(0)}%、每人每天 ${ca.meals_per_person_per_day} 餐、月运营 ${ca.days_per_month} 天、配送比例 ${(ca.delivery_share * 100).toFixed(0)}%、补贴标准 ${ca.subsidy_per_meal} 元/餐。`);
    for (const c of rp.cost.by_candidate) {
      const capTxt = c.capacity.fits_capacity ? '供餐与餐位够用' : `供餐缺口 ${capSigned(c.capacity.capacity_gap_daily)}（分配后日需求 ${c.demand.daily_meals} 份 vs 能力 ${c.capacity.daily_capacity} 份），餐位缺口 ${capSigned(c.capacity.seat_gap_daily)}`;
      lines.push(`${c.id}·${c.name}：日需求（容量分配后）${c.demand.daily_meals} 份（配送 ${c.delivery.daily_meals} 份；按距离理论 ${c.demand.theoretical_daily_meals} 份/天），改造投入 ${fmtMoney(c.capex)} 元，月总成本 ${fmtMoney(c.monthly.total)} 元（固定 ${fmtMoney(c.monthly.fixed)} + 变动 ${fmtMoney(c.monthly.variable)}），每餐成本 ${c.per_meal.total_cost ?? '—'} 元，盈亏平衡补贴 ${c.per_meal.break_even_subsidy ?? '—'} 元/餐，每新增覆盖老人月成本 ${c.per_elderly.monthly_per_new == null ? '不适用' : fmtMoney(c.per_elderly.monthly_per_new) + ' 元'}，${capTxt}。`);
    }
    if (rp.cost.subsidy_policy?.name || rp.cost.subsidy_policy?.source) lines.push(`补贴政策参照：${rp.cost.subsidy_policy.name || rp.cost.subsidy_policy.source}（示例参数，待按当地现行政策核实）。`);
  }
  const op = rp.cost?.optimizer;
  if (op) {
    if (op.recommended) {
      const s = op.recommended;
      const alts = (op.schemes || []).slice(1).map((x) => x.ids.join(' + '));
      lines.push(`推荐组合（预算 ${fmtMoney(op.budget_capex)} 元内${op.budget_is_default ? '，配置默认预算' : ''}）：${s.ids.join(' + ')}（改造投入合计 ${fmtMoney(s.capex_total)} 元，月总成本 ${fmtMoney(s.monthly_total_cost)} 元/月，容量内新增服务 +${num(s.new_served_elderly)} 位、按距离新增覆盖 +${num(s.new_covered_distance_elderly)} 位估算老人${alts.length ? `；前 ${op.top_n} 套备选：${alts.join('、')}` : ''}）。`);
    } else {
      lines.push(`推荐组合：预算 ${fmtMoney(op.budget_capex)} 元内没有可行组合（候选点 ${op.candidate_count} 个，组合 ${op.combos_total} 种）。`);
    }
    if (rp.cost?.allocation) {
      const al = rp.cost.allocation;
      lines.push(`按容量分配（${al.threshold_min} 分钟步行阈值）：全街道日需求 ${num(al.totals.demand_daily_meals)} 份，容量内服务 ${num(al.totals.served_daily_meals)} 份/天（服务 ${num(al.totals.served_elderly)} 位估算老人，按需求覆盖率 ${pct(al.totals.coverage_by_demand)}），未服务 ${num(al.totals.unmet_daily_meals)} 份/天。`);
    }
    if (op.notes?.length) lines.push(`组合提示：${op.notes.join(' ')}`);
  }
  const j = rp.joint;
  if (j && j.count) {
    const scheme = j.count === 1 ? `只补 ${j.candidate_ids[0]}` : `同时补 ${j.candidate_ids.join(' + ')} 这 ${j.count} 个`;
    lines.push(`补点方案（${scheme}）：覆盖率 ${pct(j.baseline_coverage)} → ${pct(j.after_coverage)}（+${Number(j.delta_pp).toFixed(1)} 个百分点，新覆盖 +${num(j.delta_elderly)} 位估算老人）。`);
  }
  const cmp = rp.compare;
  if (cmp?.rows?.length) {
    lines.push('阈值对比：' + cmp.rows.map((r) => `${r.threshold_min} 分钟覆盖率 ${pct(r.coverage)}、缺口 ${r.gap_communities} 个、首选 ${r.top1 ? `${r.top1.id}·${r.top1.name}（+${num(r.top1.delta_elderly)} 位）` : '—'}`).join('；') + '。');
  }
  const adv = rp.advice;
  if (adv) {
    lines.push(`上会建议（${adviceSourceLabel(adv.by)}）：`);
    (adv.suggestions || []).forEach((s, i) => lines.push(`${i + 1}. ${s.title}：${s.text}`));
    (adv.risks || []).forEach((r, i) => lines.push(`${i + 1}. ${r.level === 'delivery' ? '落地风险' : '数据风险'}：${r.text}`));
  }
  if (rp.candidates?.length) {
    lines.push('候选点排序：');
    for (const c of rp.candidates) {
      lines.push(`${c.rank}. ${c.id}·${c.name}${c.custom ? '（自选）' : ''}｜综合分 ${c.metrics.score.toFixed(3)}｜新增覆盖 +${num(c.delta_vs_baseline.covered_elderly)}｜可达率 ${pct(c.metrics.reach_rate)}｜公平性 ${pct(c.metrics.equity)}｜重叠 ${pct(c.metrics.overlap)}｜场地 ${c.verify_label || '未核实'}${c.venue_ready ? '（可参评）' : ''}`);
    }
  }
  const gaps = (rp.gap_list || []).filter((g) => !g.reachable);
  if (gaps.length) lines.push('缺口社区：' + gaps.map((g) => `${g.community}${g.matched === false ? '（未匹配到真实社区）' : ''}（${g.reason || '缺口'}，优先级 ${g.priority || '—'}）`).join('；'));
  if (rp.dataset?.quality) {
    const q = rp.dataset.quality;
    lines.push(`数据底座：${rp.dataset.label}；社区 ${q.communities_total} 个（参与计算 ${q.communities_computed}，估算老年人口 ${q.community_elderly_estimated} 个 / 真实 ${q.community_elderly_real} 个，待补 ${q.communities_pending} 个）；现有助餐点已定位 ${q.existing_resolved}/${q.existing_total}；补贴标准 ${q.subsidy_count} 条。`);
  }
  lines.push(`数据说明：现有助餐点 ${cr.existing_count ?? rp.layers.existing.length} 个；采样点 ${cr.sampling_count ?? rp.layers.sampling_points.length} 个；真实步行 ${cr.walk_pairs_real ?? 0}/${cr.walk_pairs_planned ?? 0} 对；步行近似占比 ${pct(cr.walk_approx_ratio ?? 1)}；老人数估算占比 ${pct(cr.population_estimate_ratio ?? 1)}。`);
  if (cr.equity_note) lines.push(`口径提示：${cr.equity_note}`);
  const warnTexts = (cr.warnings || []).map((w) => w.text);
  if (warnTexts.length) lines.push('注意事项：' + warnTexts.join(' '));
  lines.push(`生成时间：${new Date(rp.meta.generated_at).toLocaleString('zh-CN')}；所有老人数为估算，政策引用以官方最新发布为准。`);
  return lines.join('\n');
}
function flashButton(btn, text, ms = 1600) {
  if (!btn) return;
  if (!btn.dataset.orig) btn.dataset.orig = btn.textContent;
  btn.textContent = text;
  clearTimeout(btn._flashT);
  btn._flashT = setTimeout(() => { btn.textContent = btn.dataset.orig; }, ms);
}
function reportFileBase(rp) {
  const street = String(rp?.meta?.street || '未命名').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 30) || '未命名';
  const d = new Date(rp?.meta?.generated_at || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `助餐点覆盖审计_${street}_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function downloadBlob(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
function downloadBriefDoc(btn) {
  if (!state.report) return;
  const rp = state.report;
  downloadBlob(`${reportFileBase(rp)}.doc`, '\ufeff' + buildBriefHtml(rp), 'application/msword;charset=utf-8');
  flashButton(btn, '已下载');
}
function downloadJson(btn) {
  if (!state.report) return;
  const rp = state.report;
  downloadBlob(`${reportFileBase(rp)}.json`, JSON.stringify(rp, null, 2), 'application/json;charset=utf-8');
  flashButton(btn, '已下载');
  const note = $('#copyNote');
  if (note) note.textContent = '已下载报告 JSON（audit-report/v1）';
}

/** 生成 Word / WPS 可直接打开的「上会简报」（.doc，HTML 兼容格式），字段与 audit-report/v1 一一对应 */
function buildBriefHtml(rp) {
  const cr = rp.credibility || {};
  const k = rp.overview.kpi;
  const adv = rp.advice || { suggestions: [], risks: [] };
  const cmpRows = rp.compare?.rows || [];
  const gaps = (rp.gap_list || []).filter((g) => !g.reachable);
  const curT = rp.meta.threshold_min;
  const isLive = rp.meta.mode === 'live';
  const dsKind = rp.meta.dataset_kind || 'live-poi';
  const isDsKind = dsKind === 'public-pilot' || dsKind === 'imported';
  const modeTxt = isDsKind
    ? `数据底座：${rp.meta.dataset_label || '导入数据'}`
    : (isLive ? '实时数据（高德 Web 服务 API）' : (rp.meta.mode === 'demo-fallback' ? '演示数据（实时取数失败后降级）' : '演示数据（估算）'));
  const walkTxt = rp.meta.walk_mode === 'exact' ? '精确步行模式' : '快速步行模式';
  const q = rp.dataset?.quality || null;
  const generated = new Date(rp.meta.generated_at).toLocaleString('zh-CN');
  const e = (v) => esc(v);

  const gapRows = gaps.length
    ? gaps.map((g) => `<tr><td>${e(g.community)}${g.matched === false ? '（未匹配到真实社区）' : ''}</td><td>${g.existing_canteen ? '有' : '无'}</td><td>${e(g.reason || '')}</td><td>${e(g.priority || '—')}</td></tr>`).join('')
    : '<tr><td colspan="4">本阈值下无缺口社区。</td></tr>';
  const candRows = (rp.candidates || []).map((c) => `<tr>
    <td>${c.rank}</td>
    <td>${e(c.id)} · ${e(c.name)}${c.custom ? '（自选）' : ''}</td>
    <td>${num(c.metrics.covered_elderly)}</td>
    <td>${pct(c.metrics.reach_rate)}</td>
    <td>${pct(c.metrics.equity)}</td>
    <td>${pct(c.metrics.overlap)}</td>
    <td>${c.metrics.score.toFixed(3)}</td>
    <td>+${num(c.delta_vs_baseline.covered_elderly)}</td>
    <td>${e(c.verify_label || '未核实')}${c.venue_ready ? '（可参评）' : ''}</td>
    <td>${c.cost?.per_meal?.total_cost == null ? '—' : c.cost.per_meal.total_cost + ' 元'}</td>
    <td>${c.cost?.per_meal?.break_even_subsidy == null ? '—' : c.cost.per_meal.break_even_subsidy + ' 元'}</td>
  </tr>`).join('');
  const cmpHead = cmpRows.map((r) => `<th>步行 ${r.threshold_min} 分钟${r.threshold_min === curT ? '（当前）' : ''}</th>`).join('');
  const cmpCols = (fn) => cmpRows.map((r) => `<td>${fn(r)}</td>`).join('');
  const cmpTable = cmpRows.length ? `<table class="data">
    <tr><th>指标</th>${cmpHead}</tr>
    <tr><td>现状覆盖率</td>${cmpCols((r) => pct(r.coverage))}</tr>
    <tr><td>缺口社区</td>${cmpCols((r) => r.gap_communities + ' 个')}</tr>
    <tr><td>首选候选点</td>${cmpCols((r) => (r.top1 ? `${e(r.top1.id)} · ${e(r.top1.name)}` : '—'))}</tr>
    <tr><td>首选新增覆盖</td>${cmpCols((r) => (r.top1 ? '+' + num(r.top1.delta_elderly) + ' 位' : '—'))}</tr>
    <tr><td>全选补点后覆盖率</td>${cmpCols((r) => (r.joint ? `${pct(r.joint.after_coverage)}（+${Number(r.joint.delta_pp).toFixed(1)} pp）` : '—'))}</tr>
  </table>` : '<p>当前报告未包含阈值对比。</p>';
  const advHtml = (adv.suggestions || []).map((s) => `<li><b>${e(s.title || '建议')}</b>：${e(s.text || '')}</li>`).join('');
  const riskHtml = (adv.risks || []).map((r) => `<li><b>${r.level === 'delivery' ? '落地风险' : '数据风险'}</b>：${e(r.text || '')}</li>`).join('');
  const jointTxt = rp.joint && rp.joint.count
    ? (rp.joint.count > 1
      ? `同时补 ${rp.joint.candidate_ids.join(' + ')} 这 ${rp.joint.count} 个候选点，覆盖率 ${pct(rp.joint.baseline_coverage)} → ${pct(rp.joint.after_coverage)}（+${Number(rp.joint.delta_pp).toFixed(1)} 个百分点，新覆盖 +${num(rp.joint.delta_elderly)} 位估算老人）。`
      : `只补 ${rp.joint.candidate_ids[0]}，覆盖率 ${pct(rp.joint.baseline_coverage)} → ${pct(rp.joint.after_coverage)}（+${Number(rp.joint.delta_pp).toFixed(1)} 个百分点，新覆盖 +${num(rp.joint.delta_elderly)} 位估算老人）。`)
    : '当前没有可用的联合补点方案。';
  const warnHtml = (cr.warnings || []).map((w) => `<li>${e(w.text)}</li>`).join('');
  const noteHtml = [...(cr.notes || []), cr.equity_note].filter(Boolean).map((x) => `<li>${e(x)}</li>`).join('');
  const limitationsHtml = (rp.limitations || []).map((x) => `<li>${e(x)}</li>`).join('');

  // 阶段 4：成本测算（估算）
  const cost = rp.cost;
  const costRowsHtml = (cost?.by_candidate || []).map((c) => `<tr>
    <td>${e(c.id)} · ${e(c.name)}（第 ${c.rank} 名）</td>
    <td>${num(c.demand.covered_elderly)} / +${num(c.demand.new_covered_elderly)}</td>
    <td>${num(c.demand.daily_meals)} 份/天<br/>${num(c.demand.monthly_meals)} 份/月<br/><span class="sub">按距离理论 ${num(c.demand.theoretical_daily_meals)} 份/天</span></td>
    <td>${fmtMoney(c.capex)}</td>
    <td>${fmtMoney(c.monthly.fixed)}<br/><span class="sub">租 ${fmtMoney(c.monthly.rent)} + 人工 ${fmtMoney(c.monthly.labor)} + 水电 ${fmtMoney(c.monthly.utilities)}</span></td>
    <td>${fmtMoney(c.monthly.variable)}<br/><span class="sub">食材 ${fmtMoney(c.monthly.food)} + 配送 ${fmtMoney(c.monthly.delivery)}</span></td>
    <td>${fmtMoney(c.monthly.total)}</td>
    <td>${c.per_meal.total_cost == null ? '—' : c.per_meal.total_cost + ' 元'}</td>
    <td>${c.per_meal.break_even_subsidy == null ? '—' : c.per_meal.break_even_subsidy + ' 元/餐'}<br/><span class="sub">现补贴 ${c.per_meal.current_subsidy} 元/餐</span></td>
    <td>${c.per_elderly.monthly_per_new == null ? '不适用' : fmtMoney(c.per_elderly.monthly_per_new) + ' 元/月'}</td>
    <td>${c.capacity.fits_capacity ? '够用' : `供餐缺口 ${capSigned(c.capacity.capacity_gap_daily)}<br/>餐位缺口 ${capSigned(c.capacity.seat_gap_daily)}`}</td>
  </tr>`).join('');
  const costA = cost?.assumptions?.values || {};
  const costPol = cost?.subsidy_policy || {};
  const costSection = cost && cost.by_candidate?.length ? `<h2>七、成本测算（估算）</h2>
<p class="src">全部为估算：就餐率 ${(costA.dining_rate * 100).toFixed(0)}%、每人每天 ${costA.meals_per_person_per_day} 餐、月运营 ${costA.days_per_month} 天、配送比例 ${(costA.delivery_share * 100).toFixed(0)}%、餐位日翻台 ${costA.seat_turns_per_day} 次、补贴标准 ${costA.subsidy_per_meal} 元/餐；改造投入、月租、人工、水电、食材、配送费与售价为示例默认值或台账录入值，不代表真实报价。${(costPol.name || costPol.source) ? `补贴政策参照：${e(costPol.name || costPol.source)}（${e(costPol.source && costPol.name ? costPol.source : (costPol.note ? '待按当地现行文件核实' : '待核实原文'))}）。` : ''}</p>
<table class="data">
  <tr><th>候选点</th><th>覆盖 / 新增老人</th><th>需求餐数（容量分配后）</th><th>改造投入（元）</th><th>月固定成本（元）</th><th>月变动成本（元）</th><th>月总成本（元）</th><th>每餐成本</th><th>盈亏平衡补贴</th><th>每新增老人月成本</th><th>供餐 / 餐位</th></tr>
  ${costRowsHtml}
</table>
<p class="src">公式：按容量分配后的日需求 = 该候选点在步行阈值内按「步行时间从近到远、装满顺延、都装不下记为未服务」分到的餐数（另列按距离理论需求 = round(覆盖老人数 × 就餐率 × 每人每天餐次) 供对照）；月需求 = 日需求 × 月运营天数；月固定成本 = 月租 + 人工 + 水电；月变动成本 = 食材单价 × 月需求餐数 + 配送单价 × 月配送餐数；月总成本 = 固定 + 变动；每餐成本 = 月总成本 ÷ 月需求餐数；盈亏平衡补贴 = max(0, (月总成本 − 售价 × 月需求餐数) ÷ 月需求餐数)；每新增老人月成本 = 月总成本 ÷ 新增覆盖老人数（新增为 0 时不适用）；供餐缺口 = 分配后日需求 − 日供餐能力；餐位缺口 = 堂食日需求 − 餐位数 × 日翻台次数。</p>
${(cost.by_candidate || []).some((c) => (c.notes || []).length) ? `<p class="src">测算提示：${e((cost.by_candidate || []).flatMap((c) => (c.notes || []).map((n) => `${c.id}：${n}`)).join('；'))}</p>` : ''}` : '<h2>七、成本测算（估算）</h2><p>当前报告未包含可测算的候选点成本。</p>';

  // 阶段 5：预算内推荐组合与按容量分配
  const op = cost?.optimizer || null;
  const alloc = cost?.allocation || null;
  const allocFacHtml = alloc
    ? `<table class="data">
  <tr><th>助餐点</th><th>类型</th><th>日供餐能力（份/天）</th><th>容量来源</th><th>可达日需求（份/天）</th><th>实际分到（份/天）</th><th>服务老人（估算）</th><th>利用率</th></tr>
  ${(alloc.facilities || []).map((f) => `<tr><td>${f.kind === 'candidate' ? `${e(f.id)} · ` : ''}${e(f.name)}</td><td>${f.kind === 'existing' ? '现有' : '候选'}</td><td>${f.capacity_daily == null ? '不设上限' : num(f.capacity_daily)}</td><td>${e(f.capacity_source || '')}</td><td>${num(f.reachable_daily_meals)}</td><td>${num(f.served_daily_meals)}</td><td>${num(f.served_elderly)}</td><td>${f.utilization == null ? '—' : (f.utilization * 100).toFixed(0) + '%'}</td></tr>`).join('')}
</table>
<p class="src">按容量分配合计：全街道日需求 ${num(alloc.totals.demand_daily_meals)} 份，容量内服务 ${num(alloc.totals.served_daily_meals)} 份/天（月 ${num(alloc.totals.served_monthly_meals)} 份），服务 ${num(alloc.totals.served_elderly)} 位估算老人（按需求覆盖率 ${pct(alloc.totals.coverage_by_demand)}），未服务 ${num(alloc.totals.unmet_daily_meals)} 份/天。</p>`
    : '';
  const opSchemesHtml = op && (op.schemes || []).length
    ? `<table class="data">
  <tr><th>方案</th><th>容量内新增服务老人</th><th>按距离新增覆盖</th><th>改造投入合计（元）</th><th>月总成本（元）</th><th>各点分到需求</th></tr>
  ${(op.schemes || []).map((s, i) => `<tr><td>${i === 0 ? '推荐：' : '备选 ' + i + '：'}${e(s.ids.join(' + '))}</td><td>+${num(s.new_served_elderly)} 位</td><td>+${num(s.new_covered_distance_elderly)} 位</td><td>${fmtMoney(s.capex_total)}</td><td>${fmtMoney(s.monthly_total_cost)}</td><td>${e((s.candidates || []).map((c) => `${c.id} ${num(c.served_daily_meals)} 份/天`).join('；'))}</td></tr>`).join('')}
</table>`
    : '<p>预算内没有可行组合。</p>';
  const planSection = op ? `<h2>六、预算内推荐组合与按容量分配</h2>
<p class="src">改造投入预算 ${fmtMoney(op.budget_capex)} 元（${op.budget_is_default ? '配置默认值，可在页面调整' : '页面输入'}）；候选点 ${op.candidate_count} 个，枚举 1–${op.max_points} 点组合共 ${op.combos_total} 种，预算内可行 ${op.feasible_count} 种。排序依次比较容量内新增服务老人、按距离新增覆盖老人、月总成本、改造投入；月成本只含月租 + 人工 + 水电 + 食材 + 配送，未扣售价与补贴收入。</p>
<p class="src">${e((op.notes || []).join(' '))}</p>
${opSchemesHtml}
${allocFacHtml}` : '<h2>六、预算内推荐组合与按容量分配</h2><p>当前报告未包含容量分配与组合优化结果。</p>';

  // 阶段 3：场地核实状态
  const venue = rp.venue;
  const vs = venue?.summary || {};
  const venueExistingHtml = (venue?.existing || []).map((x) => `<tr><td>${e(x.name)}</td><td>${e(x.open_status_label || '待核实')}</td><td>${x.seats ?? '—'}</td><td>${e(x.operator || '—')}</td><td>${e(x.verify_status_label || '未核实')}</td><td>${e(x.verified_at || '—')}</td></tr>`).join('');
  const venueCandHtml = (venue?.candidates || []).map((c) => `<tr><td>${e(c.id)} · ${e(c.name)}</td><td>${e(c.venue_type || '—')}</td><td>${c.area_sqm ?? '—'}</td><td>${e(c.ownership || '—')}</td><td>${e(c.available_from || '—')}</td><td>${triTxt(c.accessible)}</td><td>${triTxt(c.fire_safe)}</td><td>${e(c.verify_status_label || '未核实')}</td><td>${c.venue_ready ? '可参评' : '不可参评'}</td></tr>`).join('');
  const venueSection = venue ? `<h2>八、场地核实状态</h2>
<p class="src">候选点已核实 ${vs.candidates_verified ?? 0}/${vs.candidates_total ?? 0} 个，其中满足「已核实且无障碍/消防通过」${vs.candidates_venue_ready ?? 0} 个；现有助餐点营业状态已核实 ${vs.existing_verified ?? 0}/${vs.existing_total ?? 0} 个。${venue.only_verified ? `本轮已开启筛选，${vs.excluded_by_filter ?? 0} 个未满足条件的候选点未参与排序。` : ''}场地条件默认未核实，以页面「核查」保存到场地台账的值为准。</p>
<table class="data">
  <tr><th>现有助餐点</th><th>营业状态</th><th>餐位数</th><th>运营方</th><th>核实状态</th><th>核实时间</th></tr>
  ${venueExistingHtml || '<tr><td colspan="6">暂无现有助餐点</td></tr>'}
</table>
<table class="data">
  <tr><th>候选点</th><th>场地类型</th><th>面积（㎡）</th><th>产权 / 出租方</th><th>可用时间</th><th>无障碍</th><th>消防</th><th>核实状态</th><th>可参评</th></tr>
  ${venueCandHtml || '<tr><td colspan="9">暂无候选点</td></tr>'}
</table>` : '<h2>八、场地核实状态</h2><p>当前报告未包含场地核实信息。</p>';

  return `<!doctype html>
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head>
<meta charset="utf-8">
<title>助餐点覆盖审计 · ${e(rp.meta.street)}</title>
<!--[if gte mso 9]><xml><w:WordDocument><w:View>Print</w:View><w:Zoom>100</w:Zoom></w:WordDocument></xml><![endif]-->
<style>
  @page { size: A4; margin: 18mm 16mm; }
  body { font-family: "Microsoft YaHei", "PingFang SC", SimSun, sans-serif; font-size: 10.5pt; line-height: 1.55; color: #1C2A24; }
  h1 { font-size: 17pt; color: #0E3B2E; margin: 0 0 4pt; }
  h2 { font-size: 12.5pt; color: #0E3B2E; margin: 12pt 0 4pt; border-bottom: 1px solid #C99A3D; padding-bottom: 2pt; }
  .meta { font-size: 9pt; color: #4A5A52; margin-bottom: 8pt; }
  .lead { font-size: 11pt; color: #0E3B2E; background: #F7F4EC; border: 1px solid #DDD8C9; padding: 7pt 9pt; margin: 6pt 0; }
  table { border-collapse: collapse; width: 100%; margin: 4pt 0 8pt; }
  th, td { border: 1px solid #CFC9B8; padding: 4pt 5pt; text-align: left; vertical-align: top; }
  th { background: #F3F0E4; color: #4A5A52; font-size: 9pt; }
  .kpi th, .kpi td { text-align: center; }
  .kpi td { font-size: 13pt; color: #0E3B2E; font-weight: bold; }
  .data td, .data th { font-size: 9.5pt; }
  .src { font-size: 9pt; color: #7C8A82; margin: 2pt 0 4pt; }
  ol, ul { margin: 4pt 0 8pt 16pt; padding: 0; }
  li { margin-bottom: 3pt; }
  .risk li { color: #7A2A20; }
  .foot { margin-top: 12pt; padding-top: 4pt; border-top: 1px solid #DDD8C9; font-size: 8.5pt; color: #7C8A82; }
  .tag { font-size: 8.5pt; color: #6B4E12; background: #F1E3C0; padding: 0 3pt; }
</style>
</head>
<body>
<h1>助餐点覆盖审计 · 上会简报</h1>
<div class="meta">
审计对象：${e(rp.meta.street)}（${e(rp.meta.formatted_address || rp.meta.street)}） · 步行阈值 ${rp.meta.threshold_min} 分钟 · ${e(modeTxt)} · ${e(walkTxt)}<br>
生成时间：${e(generated)} · 报告规范：${e(rp.schema || 'audit-report/v1')}
</div>
<div class="lead">${e(rp.overview.one_liner)}</div>

<h2>一、核心数字</h2>
<table class="kpi">
  <tr><th>现状覆盖率</th><th>缺口社区</th><th>首选补点新增覆盖</th><th>估算老人总数</th></tr>
  <tr>
    <td>${pct(k.coverage)}</td>
    <td>${k.gap_communities} 个</td>
    <td>+${num(k.top1_delta)} 位</td>
    <td>${num(rp.coverage.denominator_elderly)} 位</td>
  </tr>
</table>
<p class="src">口径：${e(k.data_basis || '估算')}；覆盖率 = 步行 ${rp.meta.threshold_min} 分钟可达的估算老人 ÷ 全街道估算老人（${num(rp.coverage.numerator_elderly)} / ${num(rp.coverage.denominator_elderly)}）；缺口阈值 ${Math.round((rp.coverage.gap_threshold || 0.6) * 100)}%。所有老人数均为估算值，不是普查数据。</p>

<h2>二、上会建议与风险</h2>
<p class="src">生成方式：${e(adviceSourceLabel(adv.by))}${adv.note ? '；' + e(adv.note) : ''}</p>
<ol>${advHtml || '<li>暂无建议</li>'}</ol>
<ul class="risk">${riskHtml || '<li>暂无风险提示</li>'}</ul>

<h2>三、15 分钟 vs 10 分钟对比</h2>
${cmpTable}

<h2>四、缺口社区</h2>
<table class="data">
  <tr><th>社区 / 采样点</th><th>现有助餐点</th><th>缺口原因</th><th>优先级</th></tr>
  ${gapRows}
</table>

<h2>五、候选点排序</h2>
<table class="data">
  <tr><th>排名</th><th>候选点</th><th>覆盖老人（估算）</th><th>可达率</th><th>公平性</th><th>重叠</th><th>综合分</th><th>新增覆盖（估算）</th><th>场地核实</th><th>每餐成本</th><th>盈亏平衡补贴</th></tr>
  ${candRows || '<tr><td colspan="11">暂无候选点</td></tr>'}
</table>

${planSection}

${costSection}

${venueSection}

<h2>九、联合补点方案</h2>
<p>${e(jointTxt)}</p>

<h2>十、数据可信度与局限</h2>
<ul>
  <li>现有助餐点 ${cr.existing_count ?? rp.layers.existing.length} 个；采样点 ${cr.sampling_count ?? rp.layers.sampling_points.length} 个；真实步行路径 ${cr.walk_pairs_real ?? 0}/${cr.walk_pairs_planned ?? 0} 对；步行近似占比 ${pct(cr.walk_approx_ratio ?? 1)}；老人数估算占比 ${pct(cr.population_estimate_ratio ?? 1)}；步行模式 ${walkTxt}。</li>
  ${q ? `<li>数据底座：${e(rp.dataset.label)}；社区 ${q.communities_total} 个（参与计算 ${q.communities_computed}，估算老年人口 ${q.community_elderly_estimated} 个 / 真实 ${q.community_elderly_real} 个，待补 ${q.communities_pending} 个）；现有助餐点已定位 ${q.existing_resolved}/${q.existing_total} 个；补贴标准 ${q.subsidy_count} 条。</li>` : ''}
  ${noteHtml}
  ${warnHtml}
</ul>
<p class="src">局限：</p>
<ul>${limitationsHtml}</ul>
<div class="foot">
  ${e(rp.disclaimer || '所有老人数为估算；政策类引用以官方最新发布为准（待核实原文）')}<br>
  本文件由「银发助餐点规划师」根据报告 ${e(rp.schema || 'audit-report/v1')} 生成；数字、排序、对比由确定性代码计算，大模型仅在上会建议中组织语言且不得新增数字。
</div>
</body>
</html>`;
}

function showCopyFallback(text) {
  const m = $('#copyModal');
  const ta = $('#copyArea');
  if (!m || !ta) return;
  ta.value = text;
  m.hidden = false;
  setTimeout(() => { ta.focus(); ta.select(); }, 30);
}
async function copyJson() {
  const text = JSON.stringify(state.report, null, 2);
  const ok = await writeClipboard(text);
  if (ok) $('#copyNote').textContent = '已复制报告 JSON';
  else { showCopyFallback(text); $('#copyNote').textContent = '已弹出文本框，请按 Ctrl+C 手动复制'; }
}
async function copyGap() {
  const gaps = state.report.gap_list.filter((g) => !g.reachable);
  const T = state.report.meta.threshold_min;
  const lines = [`| 社区 / 采样点 | 现有助餐点 | ${T}分钟可达 | 缺口原因 | 优先级 |`, '|---|---|---|---|---|',
    ...gaps.map((g) => `| ${g.community}${g.matched === false ? '（未匹配到真实社区）' : ''} | ${g.existing_canteen ? '有' : '无'} | ${g.reachable ? '是' : '否'} | ${g.reason || ''} | ${g.priority || '—'} |`)];
  const text = lines.join('\n');
  const ok = await writeClipboard(text);
  if (ok) $('#copyNote').textContent = '已复制缺口清单表格';
  else { showCopyFallback(text); $('#copyNote').textContent = '已弹出文本框，请按 Ctrl+C 手动复制'; }
}

document.addEventListener('DOMContentLoaded', init);