/**
 * server.js — Express 入口：静态托管 public/ + API（/healthz · /api/audit · /api/calls · /api/meta）
 * 启动：npm start  → http://localhost:3000
 */
import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { runAudit, startAuditJob, getAuditJob, abortAuditJob } from './service/auditService.js';
import { listDatasets, loadDatasetById, normalizeDataset } from './service/communityDataset.js';
import { readCalls, callsCsv, callsSummary } from './tools/logger.js';
import { hasWebKey, hasMcp, isDemoOnly, invoke, parseLoc } from './tools/amap.js';
import { loadConfig } from './calc/scoring.js';
import { getStreetLedger, upsertCandidate, upsertExisting, saveCostAssumptions } from './service/ledger.js';
import { resolveAssumptions, configCostDefaults, ASSUMPTION_LABEL_MAP, PLAN_LABEL_MAP } from './calc/cost.js';

// 极简 .env 读取（不依赖 dotenv）
import { readFileSync } from 'node:fs';
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const ENV_FILE = join(ROOT, '.env');
if (existsSync(ENV_FILE)) {
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 3000);

// ---------- 静态 ----------
app.use(express.static(join(ROOT, 'public')));
// JS API 安全密钥：官方建议服务端代理（/jsapi-config.js 只吐 securityJsCode，不吐 Web Key）
app.get('/jsapi-config.js', (req, res) => {
  res.type('application/javascript').send(
    `window.__AMAP_CFG__ = ${JSON.stringify({
      jsKey: process.env.AMAP_JS_KEY || '',
      securityCode: process.env.AMAP_SECURITY_CODE || '',
      hasJs: !!process.env.AMAP_JS_KEY,
    })};`
  );
});

// ---------- API ----------
app.get('/healthz', (req, res) => {
  res.json({ ok: true, ts: new Date().toISOString(), mode: isDemoOnly() ? 'demo' : 'live-capable', hasWebKey: hasWebKey(), hasMcp: hasMcp() });
});

app.get('/api/meta', (req, res) => {
  const cfg = loadConfig();
  res.json({
    ok: true,
    demoOnly: isDemoOnly(),
    hasWebKey: hasWebKey(),
    hasJs: !!process.env.AMAP_JS_KEY,
    hasMcp: hasMcp(),
    hasLlm: !!process.env.LLM_API_KEY,
    config: cfg,
  });
});

function validateAuditBody(body) {
  const { street, walk_mode, dataset_id, dataset, only_verified_candidates, cost_assumptions, budget_capex } = body || {};
  if (street !== undefined && (typeof street !== 'string' || street.length > 80)) return 'street 参数非法（≤80 字符）';
  if (walk_mode !== undefined && walk_mode !== 'fast' && walk_mode !== 'exact') return 'walk_mode 只能是 fast 或 exact';
  if (dataset_id !== undefined && dataset_id !== null && (typeof dataset_id !== 'string' || dataset_id.length > 40)) return 'dataset_id 参数非法';
  if (dataset !== undefined && dataset !== null && (typeof dataset !== 'object' || Array.isArray(dataset))) return 'dataset 必须是 JSON 对象（community-dataset/v1）';
  if (only_verified_candidates !== undefined && typeof only_verified_candidates !== 'boolean' && only_verified_candidates !== '1' && only_verified_candidates !== '0') return 'only_verified_candidates 只能是布尔值';
  if (cost_assumptions !== undefined && cost_assumptions !== null && (typeof cost_assumptions !== 'object' || Array.isArray(cost_assumptions))) return 'cost_assumptions 必须是对象';
  if (budget_capex !== undefined && budget_capex !== null && budget_capex !== '' && (!Number.isFinite(Number(budget_capex)) || Number(budget_capex) < 0)) return 'budget_capex 必须是非负数（元）';
  return null;
}

// ---------- 数据底座列表 / 详情（阶段 1） ----------
app.get('/api/datasets', (req, res) => {
  try {
    res.json({ ok: true, datasets: listDatasets() });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.get('/api/datasets/:id', (req, res) => {
  try {
    const dataset = loadDatasetById(req.params.id);
    const norm = normalizeDataset(dataset, { fallbackId: req.params.id });
    if (!norm.ok) return res.status(400).json({ ok: false, error: '数据底座校验失败：' + norm.errors.slice(0, 4).join('；') });
    res.json({ ok: true, dataset: norm.dataset });
  } catch (e) {
    const msg = String(e.message || e);
    res.status(msg.includes('非法') ? 400 : 404).json({ ok: false, error: msg });
  }
});

// ---------- 场地与成本台账（阶段 3/4）：页面填写后刷新仍在，保存在 data/venue-ledger.json ----------
function ledgerStreetOf(req) {
  const raw = req.query?.street ?? req.body?.street ?? '';
  return String(raw || '').trim().slice(0, 80);
}

app.get('/api/venue-ledger', (req, res) => {
  try {
    const street = ledgerStreetOf(req) || '望京街道';
    const cfg = loadConfig();
    const ledger = getStreetLedger(street, cfg);
    const resolved = resolveAssumptions(cfg, { ledger: ledger.cost_assumptions });
    res.json({
      ok: true,
      street,
      ledger,
      cost_assumptions: resolved.values,
      cost_assumptions_sources: resolved.sources,
      cost_defaults: configCostDefaults(cfg),
      cost_labels: { assumptions: ASSUMPTION_LABEL_MAP, plan: PLAN_LABEL_MAP },
      subsidy_policy: cfg.cost?.subsidy_policy || null,
      cost_note: cfg.cost?.note || '',
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.post('/api/venue-ledger/candidate', (req, res) => {
  try {
    const { name, patch } = req.body || {};
    const street = ledgerStreetOf(req);
    if (!street) return res.status(400).json({ ok: false, error: 'street 不能为空' });
    if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ ok: false, error: 'name 不能为空' });
    if (patch !== undefined && (patch === null || typeof patch !== 'object' || Array.isArray(patch))) return res.status(400).json({ ok: false, error: 'patch 必须是对象' });
    const cfg = loadConfig();
    const entry = upsertCandidate(street, name, patch || {}, cfg);
    res.json({ ok: true, street, name: name.trim(), entry });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});

app.post('/api/venue-ledger/existing', (req, res) => {
  try {
    const { name, patch } = req.body || {};
    const street = ledgerStreetOf(req);
    if (!street) return res.status(400).json({ ok: false, error: 'street 不能为空' });
    if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ ok: false, error: 'name 不能为空' });
    if (patch !== undefined && (patch === null || typeof patch !== 'object' || Array.isArray(patch))) return res.status(400).json({ ok: false, error: 'patch 必须是对象' });
    const entry = upsertExisting(street, name, patch || {});
    res.json({ ok: true, street, name: name.trim(), entry });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});

app.post('/api/venue-ledger/assumptions', (req, res) => {
  try {
    const street = ledgerStreetOf(req);
    if (!street) return res.status(400).json({ ok: false, error: 'street 不能为空' });
    const data = req.body?.assumptions ?? req.body?.patch ?? null;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return res.status(400).json({ ok: false, error: 'assumptions 必须是对象' });
    const cfg = loadConfig();
    const saved = saveCostAssumptions(street, data, cfg);
    const resolved = resolveAssumptions(cfg, { ledger: saved });
    res.json({ ok: true, street, cost_assumptions: saved, resolved: resolved.values, sources: resolved.sources });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});

app.post('/api/audit', async (req, res) => {
  try {
    const bad = validateAuditBody(req.body);
    if (bad) return res.status(400).json({ ok: false, error: bad });
    const { street, threshold_min, weights, candidates, candidate_pool, demo, walk_mode, dataset, dataset_id, only_verified_candidates, cost_assumptions, budget_capex } = req.body || {};
    const report = await runAudit({ street: street || undefined, threshold_min, weights, candidates, candidate_pool, demo, walk_mode, dataset, dataset_id, only_verified_candidates, cost_assumptions, budget_capex });
    res.json({ ok: true, report });
  } catch (e) {
    const msg = String(e.message || e);
    res.status(/校验失败|dataset_id 非法|未找到数据底座/.test(msg) ? 400 : 500).json({ ok: false, error: msg });
  }
});

// ---------- 精确模式步行任务：启动 / 轮询进度 / 中断（阶段 2） ----------
app.post('/api/audit/job', (req, res) => {
  const bad = validateAuditBody(req.body);
  if (bad) return res.status(400).json({ ok: false, error: bad });
  try {
    const job = startAuditJob(req.body || {});
    res.json({ ok: true, job });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});

app.get('/api/audit/job/:id', (req, res) => {
  const job = getAuditJob(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: '任务不存在或已过期' });
  res.json({ ok: true, job });
});

app.post('/api/audit/job/:id/abort', (req, res) => {
  const job = abortAuditJob(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: '任务不存在或已过期' });
  res.json({ ok: true, job });
});

// ---------- 输入联想（高德输入提示优先，接口不可用时退回关键词搜索） ----------
const tipsCache = new Map();
const TIPS_TTL_MS = 5 * 60 * 1000;
let inputtipsFailAt = 0;
const INPUTTIPS_COOLDOWN_MS = 10 * 60 * 1000;
function normalizeTipo(t) {
  const loc = parseLoc(t.location);
  if (!loc || !loc.every(Number.isFinite) || (loc[0] === 0 && loc[1] === 0)) return null;
  const addr = Array.isArray(t.address) ? t.address.join('') : String(t.address || '');
  const name = Array.isArray(t.name) ? t.name.join('') : String(t.name || '').trim();
  if (!name) return null;
  const region = `${t.pname || ''}${t.cityname && t.cityname !== t.pname ? t.cityname : ''}${t.adname || ''}`;
  const hasRegion = addr && ((t.adname && addr.includes(t.adname)) || (t.cityname && addr.includes(t.cityname)));
  const fullAddr = addr && hasRegion ? addr : `${region}${addr || ''}`;
  return {
    id: String(t.id || ''),
    name,
    address: fullAddr || region,
    district: String(t.district || t.adname || ''),
    adcode: String(t.adcode || ''),
    location: loc,
  };
}
app.get('/api/tips', async (req, res) => {
  const keywords = String(req.query.keywords || '').trim();
  const city = String(req.query.city || '').trim().slice(0, 20);
  const location = String(req.query.location || '').trim().slice(0, 40);
  if (keywords.length < 2 || keywords.length > 50) return res.json({ ok: true, tips: [], cached: false });
  if (isDemoOnly()) return res.json({ ok: true, tips: [], cached: false });
  const key = `${keywords}|${city}`;
  const hit = tipsCache.get(key);
  if (hit && Date.now() - hit.ts < TIPS_TTL_MS) return res.json({ ok: true, tips: hit.tips, cached: true, source: hit.source });
  let tips = [];
  let source = 'inputtips';
  if (Date.now() - inputtipsFailAt > INPUTTIPS_COOLDOWN_MS) {
    try {
      const r = await invoke('inputtips', { keywords, city, location });
      const raw = r.data?.tips || r.data?.data?.tips || [];
      for (const t of raw) {
        const tip = normalizeTipo(t);
        if (tip) tips.push(tip);
        if (tips.length >= 8) break;
      }
    } catch {
      inputtipsFailAt = Date.now(); // 接口不可用，10 分钟内直接走关键词搜索兜底
    }
  }
  if (!tips.length) {
    source = 'place_text';
    try {
      const r = await invoke('place_text', { keywords, city, citylimit: city ? 'true' : 'false', offset: 10 });
      const pois = r.data?.pois || r.data?.data?.pois || [];
      const seen = new Set();
      for (const p of pois) {
        const tip = normalizeTipo(p);
        if (!tip || seen.has(tip.name)) continue;
        seen.add(tip.name);
        tips.push(tip);
        if (tips.length >= 8) break;
      }
      if (tips.length) source = 'place_text';
    } catch (e) {
      if (!tips.length) {
        return res.json({ ok: false, tips: [], cached: false, error: '输入联想暂不可用：' + String(e.message || e) });
      }
    }
  }
  if (tipsCache.size > 120) tipsCache.clear();
  tipsCache.set(key, { ts: Date.now(), tips, source });
  res.json({ ok: true, tips, cached: false, source });
});

// ---------- 自定义候选点解析：地址 → 坐标；地图点选坐标 → 地址 ----------
/** 最长公共子串长度（判断乱输的地址是否和被模糊匹配到的结果沾边） */
function longestCommonSubstring(a, b) {
  if (!a || !b) return 0;
  let best = 0;
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      }
    }
    prev = cur;
  }
  return best;
}
app.post('/api/geocode', async (req, res) => {
  const { address, location } = req.body || {};
  try {
    if (address !== undefined) {
      if (typeof address !== 'string' || address.trim().length < 2 || address.length > 80) {
        return res.status(400).json({ ok: false, error: '请输入 2–80 个字的地址或地点名称' });
      }
      const raw = address.trim();
      const r = await invoke('geocode', { address: raw });
      const geos = r.data?.geocodes || r.data?.data?.geocodes || [];
      const points = geos.slice(0, 5).map((g) => {
        const formatted = String(g.formatted_address || '').trim();
        return {
          name: (formatted || raw).slice(0, 60),
          address: formatted,
          loc: parseLoc(g.location),
          level: String(g.level || ''),
          city: String(g.city || ''),
          district: String(g.district || ''),
        };
      }).filter((p) => p.loc.every(Number.isFinite) && longestCommonSubstring(raw, p.address || p.name) >= 2).slice(0, 3);
      if (!points.length) {
        return res.status(404).json({ ok: false, error: '没找到这个地址，请补全城市或区名，例如“北京市朝阳区望京西园三区”' });
      }
      return res.json({ ok: true, points });
    }
    if (location !== undefined) {
      let loc;
      if (Array.isArray(location) && location.length >= 2) loc = [Number(location[0]), Number(location[1])];
      else if (typeof location === 'string') loc = parseLoc(location);
      if (!loc || !loc.every(Number.isFinite) || Math.abs(loc[0]) > 180 || Math.abs(loc[1]) > 90 || (loc[0] === 0 && loc[1] === 0)) {
        return res.status(400).json({ ok: false, error: '坐标格式不正确' });
      }
      const locStr = `${loc[0].toFixed(6)},${loc[1].toFixed(6)}`;
      const r = await invoke('regeo', { location: locStr });
      const rg = r.data?.regeocode || r.data?.data?.regeocode;
      const formatted = typeof rg?.formatted_address === 'string' ? rg.formatted_address.trim() : '';
      if (!rg || !formatted) {
        return res.status(404).json({ ok: false, error: '这个位置解析不到地址（可能在道路或水面上），请靠近建筑再点一次' });
      }
      return res.json({ ok: true, points: [{ name: formatted.slice(0, 60), address: formatted, loc, level: '地图选点' }] });
    }
    return res.status(400).json({ ok: false, error: '需要 address 或 location 参数' });
  } catch (e) {
    const msg = String(e.message || e);
    if (/30001|ENGINE_RESPONSE_DATA_ERROR|NO_RESULT|INVALID_PARAMS/i.test(msg)) {
      return res.status(404).json({ ok: false, error: '没找到这个地点，请补全城市或区名后再试' });
    }
    return res.status(502).json({ ok: false, error: '高德接口调用失败：' + msg });
  }
});

app.get('/api/calls', (req, res) => {
  if (req.query.format === 'csv') {
    res.type('text/csv; charset=utf-8');
    return res.send('\uFEFF' + callsCsv(Number(req.query.limit) || 500));
  }
  res.json({ ok: true, summary: callsSummary(), calls: readCalls(Number(req.query.limit) || 100) });
});

// 只有当本文件被 `node src/server.js` 直接运行时才 listen（serverless 环境由平台接管）
const isMain = process.argv[1] && (process.argv[1].endsWith('server.js') || process.argv[1].endsWith('server.mjs'));
if (isMain) {
  app.listen(PORT, () => {
    console.log(`银发助餐点规划师 → http://localhost:${PORT}  (mode: ${isDemoOnly() ? 'demo' : 'live-capable'})`);
  });
}

// 导出 app（供 serverless 平台如 Vercel 复用；本地 npm start 用不到）
export default app;