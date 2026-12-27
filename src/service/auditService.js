/**
 * auditService.js — 编排层：取数（demo / 实时 / 数据底座）→ 计算 → 组装 report（schema audit-report/v1）
 *
 * 三种数据来源：
 *   1) 演示模式：data/demo-wangjing.json（10 个社区，估算演示值）
 *   2) 实时模式：高德地理编码 + 周边搜索现有助餐点 + 周边代理采样点；未导入社区数据时
 *      每个采样点单独成一条缺口行（matched=false，前端标「未匹配到真实社区」）
 *   3) 数据底座（内置试点 / 导入 JSON）：社区名单、老年人口、现有助餐点、候选点逐项带来源；
 *      缺口按社区计算，缺坐标/人口的社区进入待补清单
 *
 * 步行两种模式：
 *   - 快速（fast）：实时最多抽样 ≤10 对（现有/候选各半），其余直线近似；
 *   - 精确（exact）：全部「采样点 × 现有/候选」点对调用高德步行路径，并发受限 + 坐标缓存 + 可中断续用；
 *     超时/额度受限/中断/超过上限时停下，剩余点对仍按直线近似并在报告里写明原因与近似占比。
 */
import { loadConfig, computeAudit, haversine, summarizeForThreshold } from '../calc/scoring.js';
import { resolveAssumptions, resolvePlan, computeCandidateCost, costFormulas, ASSUMPTION_LABEL_MAP, PLAN_LABEL_MAP, configCostDefaults } from '../calc/cost.js';
import { allocateDemand, existingFacilities, candidateFacility } from '../calc/allocation.js';
import { optimizePlan } from '../calc/planOptimizer.js';
import { invoke, isDemoOnly, parseLoc } from '../tools/amap.js';
import { logCall, callsSummary } from '../tools/logger.js';
import { loadDemoData } from '../demo-data.js';
import { makeOneLiner } from '../llm/conclusion.js';
import { makeAdvice } from '../llm/advice.js';
import { loadDatasetById, normalizeDataset, prepareDataset } from './communityDataset.js';
import { buildAllWalkPairs, runWalkBatch } from './walkBatch.js';
import { getStreetLedger, ledgerKey } from './ledger.js';
import {
  sanitizeCandidateEntry, mergeCandidateVenue, mergeExistingVenue, venueCandidateRow, venueExistingRow,
  verifyLabel, candidateReadiness,
} from './venue.js';

const KEYWORDS_EXISTING = ['老年助餐点', '社区食堂', '幸福食堂'];
const KEYWORDS_PROXY = ['社区居委会', '社区卫生服务站', '居民小区'];

const LIVE_CACHE_TTL_MS = 10 * 60 * 1000;
const liveCache = new Map();     // key: street|radius → { ts, ds }
const liveInflight = new Map();  // key → Promise<ds>（并发去重）

function s(x) { return typeof x === 'string' ? x : ''; }
function poiLoc(p) { return parseLoc(s(p.location)); }

/** 把高德 POI 当采样点的「户数」用 —— 没有真实户数时按小区数量均摊（估算，标 label） */
function fallbackHouseholds(i, n) {
  const base = 500;
  return base + ((i * 37) % 7) * 40;
}

/**
 * 实时模式的公平性代理占比（没有分人群特殊困难老人数据时用，必须标估算）：
 *   - 类型基准：住宅小区 0.22 > 居委会 0.16 > 卫生服务站 0.12
 *   - 再按距街道中心距离加 0～0.06（越偏远越高）
 */
function proxyEquityRatio(p, center, radius) {
  const kw = p.kw || '';
  const base = kw === '居民小区' ? 0.22 : kw === '社区居委会' ? 0.16 : 0.12;
  const d = Math.min(1, haversine(p.loc, center) / Math.max(radius, 1));
  return +(base + 0.06 * d).toFixed(4);
}

/**
 * 挑步行抽样对（≤maxPairs 对，快速模式）：
 *   - 一半预算给「每个采样点最近的现有助餐点」（决定现状可达）
 *   - 一半预算给「每个采样点最近的候选点」（决定补点后覆盖）
 */
function pickWalkPairs(samplePoints, existing, candidates, maxPairs) {
  const nearest = (sp, list) => {
    let best = null, bd = Infinity;
    for (const f of list) {
      const d = haversine(sp.loc, f.loc);
      if (d < bd) { bd = d; best = f; }
    }
    return best;
  };
  const pairs = [];
  const seen = new Set();
  const add = (sp, f) => {
    if (!sp || !f || pairs.length >= maxPairs) return;
    const key = `${sp.id}|${f.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    pairs.push([sp, f]);
  };
  const budgetExisting = existing.length
    ? (candidates.length ? Math.ceil(maxPairs / 2) : maxPairs)
    : 0;
  for (const sp of samplePoints) {
    if (pairs.length >= budgetExisting) break;
    add(sp, nearest(sp, existing));
  }
  for (const sp of samplePoints) {
    if (pairs.length >= maxPairs) break;
    add(sp, nearest(sp, candidates));
  }
  return pairs;
}

async function fetchLive({ street, radius }) {
  const cfg = loadConfig();
  const notes = [];
  // ① 中心点：直接对用户输入的任意地点做全国地理编码，不锁定城市/区县
  let geo;
  try {
    geo = await invoke('geocode', { address: street });
  } catch (e) {
    const msg = String(e.message || e);
    if (/30001|ENGINE_RESPONSE_DATA_ERROR|NO_RESULT|INVALID_PARAMS/i.test(msg)) {
      throw new Error('未找到该地点，请尝试「城市+街道/小区名」');
    }
    throw e;
  }
  const gc = (geo.data?.geocodes || geo.data?.data?.geocodes || [])[0];
  if (!gc) throw new Error('未找到该地点，请尝试「城市+街道/小区名」');
  const center = parseLoc(gc.location);
  const city = s(gc.city) || s(gc.province) || cfg.scope.city;
  const adcode = s(gc.adcode);
  const formatted = s(gc.formatted_address) || street;
  const geoLevel = s(gc.level);
  notes.push({ step: 'geocode', ok: true, level: geoLevel, city, adcode });

  // ② 现有助餐点（周边搜索 × 3 关键词）
  const existing = [];
  const seen = new Set();
  for (const kw of KEYWORDS_EXISTING) {
    const r = await invoke('place_around', { keywords: kw, location: `${center[0]},${center[1]}`, radius, offset: 25 });
    const pois = r.data?.pois || r.data?.data?.pois || [];
    for (const p of pois) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      existing.push({ id: p.id, name: p.name, loc: poiLoc(p), address: s(p.address), type: s(p.type), keyword: kw });
    }
  }

  // ③ 代理采样点（居委会 / 卫生服务站 / 居民小区）
  const rawPoints = [];
  const rawSeen = new Set();
  for (const kw of KEYWORDS_PROXY) {
    const r = await invoke('place_around', { keywords: kw, location: `${center[0]},${center[1]}`, radius, offset: 25 });
    const pois = r.data?.pois || r.data?.data?.pois || [];
    for (const p of pois) {
      if (rawSeen.has(p.id)) continue;
      rawSeen.add(p.id);
      rawPoints.push({ id: p.id, name: p.name, loc: poiLoc(p), address: s(p.address), type: s(p.type), kw });
    }
  }
  // ④ 候选点：从目标地点周边的「社区居委会 / 社区服务中心」真实 POI 中挑 3 个，按距中心远近排序
  let candPool = rawPoints.filter((p) => /居委会|社区服务中心|党群服务中心/.test(p.name + p.type));
  if (candPool.length < 3) candPool = rawPoints.filter((p) => p.kw !== '居民小区');
  if (candPool.length < 3) candPool = rawPoints;
  const distToCenter = (p) => Math.hypot(p.loc[0] - center[0], p.loc[1] - center[1]);
  const candidates = [...candPool].sort((a, b) => distToCenter(a) - distToCenter(b)).slice(0, 3)
    .map((p, i) => ({ id: 'ABC'[i], name: p.name, loc: p.loc, address: p.address }));
  if (!candidates.length) throw new Error('周边未查到可用候选点（社区居委会 / 社区服务中心）');

  // 采样点用前 20 个，步行抽样只对这些点取
  const samplePoints = rawPoints.slice(0, 20);

  // ⑤ 步行路径抽样（快速模式 ≤10 对：现有点 + 候选点各占一半，覆盖不同采样点）
  const maxPairs = cfg.scope.walk_sampling_pairs_max ?? 10;
  const pairs = pickWalkPairs(samplePoints, existing, candidates, maxPairs);
  const walkMatrix = {};
  let walkPairsReal = 0;
  for (const [sp, f] of pairs) {
    try {
      const r = await invoke('direction_walking', { origin: `${sp.loc[0]},${sp.loc[1]}`, destination: `${f.loc[0]},${f.loc[1]}` });
      const paths = r.data?.route?.paths || r.data?.data?.route?.paths || [];
      const dur = Number(paths[0]?.duration || 0) / 60;
      if (Number.isFinite(dur) && dur > 0) {
        walkMatrix[sp.id] = walkMatrix[sp.id] || {};
        walkMatrix[sp.id][f.id] = dur;
        walkPairsReal++;
      }
    } catch { /* 单对失败不阻塞 */ }
  }
  notes.push({ step: 'walk', pairs: pairs.length, ok: walkPairsReal > 0, real: walkPairsReal });

  // ⑥ 天气（可选，按目标城市的 adcode 查，失败不影响）
  let weather = null;
  try {
    const w = await invoke('weather', { city: adcode || '110105' });
    const live = (w.data?.lives || w.data?.data?.lives || [])[0];
    if (live) weather = { weather: live.weather, temperature: live.temperature, windpower: live.windpower, reporttime: live.reporttime };
  } catch { /* ignore */ }

  // 组装采样点（带 id 与公平性代理占比；id 必须与 walkMatrix 的键一致）
  const points = samplePoints.map((p, i) => ({
    id: p.id,
    name: p.name,
    loc: p.loc,
    households: fallbackHouseholds(i, samplePoints.length),
    equity_ratio: proxyEquityRatio(p, center, radius),
    is_estimate: true,
    source: '代理指标：小区数量（估算，非普查）',
  }));
  // 阶段 1：未导入社区数据时，每个采样点单独成一条社区记录（matched=false），缺口表逐点列出
  // 不再合并成「街道（采样点）」一条；同名 POI 加序号保证社区名唯一
  const usedNames = new Map();
  const communities = points.map((p) => {
    const n = (usedNames.get(p.name) || 0) + 1;
    usedNames.set(p.name, n);
    const cname = n === 1 ? p.name : `${p.name}（${n}）`;
    return {
      name: cname,
      matched: false,
      equity_ratio: p.equity_ratio,
      is_estimate: true,
      source: p.source,
      points: [p],
    };
  });

  return {
    meta: {
      street, city, adcode, formatted, center, radius, mode: 'live',
      source: '高德 Web 服务 API / MCP',
      geocode_level: geoLevel,
      walk: { planned: pairs.length, real: walkPairsReal, matrix_keys: Object.keys(walkMatrix).length },
      notes, weather,
    },
    existing, candidates, communities, walkMatrix, is_estimate: true,
  };
}

/** 按地点缓存实时取数结果（10 分钟）；并发请求合并为一次 */
async function getLiveDataset({ street, radius }) {
  const key = `${String(street).trim()}|${radius}`;
  const hit = liveCache.get(key);
  if (hit && Date.now() - hit.ts < LIVE_CACHE_TTL_MS) {
    return { ds: { ...hit.ds, meta: { ...hit.ds.meta, cache_age_ms: Date.now() - hit.ts } }, cached: true };
  }
  if (liveInflight.has(key)) {
    const ds2 = await liveInflight.get(key);
    const hit2 = liveCache.get(key);
    return { ds: { ...ds2, meta: { ...ds2.meta, cache_age_ms: hit2 ? Date.now() - hit2.ts : 0 } }, cached: true };
  }
  const p = fetchLive({ street, radius });
  liveInflight.set(key, p);
  try {
    const ds = await p;
    liveCache.set(key, { ts: Date.now(), ds });
    return { ds, cached: false };
  } finally {
    liveInflight.delete(key);
  }
}

function demoDataset(street) {
  const d = loadDemoData();
  // demo 只内置望京街道；其它街道名 → 用同一 demo 数据 + 提示「仅演示」
  return { ...d, meta: { ...d.meta, street: street || d.meta.street } };
}

const CAND_ID_RE = /^[A-Za-z0-9_-]{1,12}$/;
/** 规范化前端传来的候选点（支持自定义候选点），非法则丢弃 */
function normalizeCandidate(c, fallbackList = []) {
  if (!c || typeof c !== 'object') return null;
  const id = typeof c.id === 'string' ? c.id.trim().slice(0, 12) : '';
  if (!CAND_ID_RE.test(id)) return null;
  let loc = null;
  if (Array.isArray(c.loc) && c.loc.length >= 2) loc = [Number(c.loc[0]), Number(c.loc[1])];
  else if (typeof c.loc === 'string') loc = parseLoc(c.loc);
  else if (typeof c.location === 'string') loc = parseLoc(c.location);
  else if (Array.isArray(c.location) && c.location.length >= 2) loc = [Number(c.location[0]), Number(c.location[1])];
  if (!loc || !loc.every(Number.isFinite) || (loc[0] === 0 && loc[1] === 0)) {
    const hit = fallbackList.find((x) => x.id === id);
    loc = hit?.loc || null;
  }
  if (!loc) return null;
  const name = String(c.name || '').trim().slice(0, 60) || id;
  return {
    id,
    name,
    loc,
    community: c.community ? String(c.community).slice(0, 40) : null,
    custom: !!c.custom,
    address: c.address ? String(c.address).slice(0, 80) : '',
    ...sanitizeCandidateEntry(c),
  };
}

// 只有定位到省/市/区县这类过粗粒度时才提醒；街道/乡镇本身就是目标粒度，不提醒
const BROAD_LEVEL_LABEL = { 国家: '国家级', 省: '省级', 市: '市级', 区县: '区县级' };

function samplePointsOf(ds) {
  const out = [];
  for (const c of ds.communities || []) {
    for (const p of c.points || []) out.push({ id: p.id ?? p.name, name: p.name, loc: p.loc, community: c.name });
  }
  return out;
}

function mergeWalkMatrices(base, add) {
  const merged = {};
  for (const [sid, row] of Object.entries(base || {})) merged[sid] = { ...row };
  for (const [sid, row] of Object.entries(add || {})) merged[sid] = { ...(merged[sid] || {}), ...row };
  return merged;
}

function fastWalkInfo(ds) {
  const planned = ds.meta.walk?.planned ?? 0;
  const real = Object.values(ds.walkMatrix || {}).reduce((n, row) => n + Object.keys(row || {}).length, 0);
  return {
    mode: 'fast', requested: 'fast',
    planned_pairs: planned, real_pairs: real, target_pairs: planned,
    approx_pairs: 0, stop_reason: null, elapsed_ms: 0,
  };
}

/**
 * 精确模式：对全部「采样点 × (现有 + 候选)」点对跑步行路径（并发 + 缓存 + 可中断）
 * 结果合并进 ctx.ds.walkMatrix，并写回实时取数缓存（10 分钟 TTL 内改阈值/权重可直接复用真实矩阵）
 */
async function runExactForContext(ctx, { shouldStop = () => false, onProgress = () => {}, persist = true, cache = null } = {}) {
  const cfg = ctx.cfg;
  const cap = Number(cfg.scope.walk_exact_max_pairs) || 480;
  const concurrency = Number(cfg.scope.walk_exact_concurrency) || 3;
  const timeoutMs = Number(cfg.scope.walk_exact_timeout_ms) || 240000;
  const perPairTimeoutMs = Number(cfg.scope.walk_exact_pair_timeout_ms) || 8000;
  const samplePoints = samplePointsOf(ctx.ds);
  const allPairs = buildAllWalkPairs({ samplePoints, existing: ctx.ds.existing, candidates: ctx.candidatesAll || ctx.candidates });
  const capped = allPairs.length > cap;
  const pairs = capped ? allPairs.slice(0, cap) : allPairs;
  const batch = await runWalkBatch({
    pairs, concurrency, timeoutMs, perPairTimeoutMs, shouldStop, onProgress, cache, persist,
  });
  let stopReason = batch.stopReason;
  if (!stopReason && capped) stopReason = 'max-pairs';
  const merged = mergeWalkMatrices(ctx.ds.walkMatrix, batch.matrix);
  const realPairs = Object.values(merged).reduce((n, row) => n + Object.keys(row || {}).length, 0);
  const walkMeta = { planned: allPairs.length, real: realPairs, matrix_keys: Object.keys(merged).length, mode: 'exact', capped: capped ? cap : null };
  ctx.ds = { ...ctx.ds, walkMatrix: merged, meta: { ...ctx.ds.meta, walk: walkMeta } };
  if (ctx.liveKey && ctx.mode === 'live' && !ctx.imported) {
    const hit = liveCache.get(ctx.liveKey);
    if (hit) hit.ds = { ...hit.ds, walkMatrix: merged, meta: { ...hit.ds.meta, walk: walkMeta } };
  }
  const skipped = allPairs.length - pairs.length;
  return {
    mode: 'exact', requested: 'exact',
    planned_pairs: allPairs.length,
    target_pairs: pairs.length,
    real_pairs: realPairs,
    cached_pairs: batch.cacheHits,
    called_pairs: batch.called,
    failed_pairs: batch.failed,
    approx_pairs: batch.progress.remaining + skipped,
    stop_reason: stopReason,
    capped,
    max_pairs: cap,
    elapsed_ms: batch.elapsed_ms,
    concurrency,
    timeout_ms: timeoutMs,
    progress: batch.progress,
  };
}

/** 准备计算上下文：选数据源（数据底座 / 演示 / 实时）、规范化候选点 */
async function prepareContext(params = {}) {
  const {
    street = '望京街道', threshold_min, weights,
    candidates: candOverride, candidate_pool: candPoolOverride,
    demo, walk_mode, dataset, dataset_id,
    only_verified_candidates, cost_assumptions, budget_capex,
  } = params;
  const tStart = Date.now();
  const cfg = loadConfig();
  const T = Number(threshold_min) || cfg.scope.walk_threshold_min;
  const W = weights || cfg.weights;
  const demoMode = demo === true || demo === '1' || isDemoOnly();
  const radius = cfg.scope.search_radius_m;
  const walkMode = walk_mode === 'exact' ? 'exact' : 'fast';

  let ds;
  let mode = 'demo';
  let imported = false;
  let datasetCached = false;
  let datasetAgeMs = 0;
  let fallbackReason = null;
  let liveKey = null;
  let datasetMs = 0;
  const tData = Date.now();

  const rawDataset = dataset_id
    ? loadDatasetById(dataset_id)
    : (dataset && typeof dataset === 'object' ? dataset : null);

  if (rawDataset) {
    // ---- 数据底座（内置试点 / 用户导入）----
    const norm = normalizeDataset(rawDataset, { fallbackId: dataset_id || 'imported' });
    if (!norm.ok) throw new Error('数据底座校验失败：' + norm.errors.slice(0, 4).join('；'));
    const prepared = await prepareDataset(norm.dataset, { cfg, demoMode, street });
    ds = prepared.ds;
    imported = true;
    mode = demoMode ? 'demo' : 'live';
    datasetCached = true;
    datasetAgeMs = 0;
    datasetMs = Date.now() - tData;
    const q = ds.dataset.quality;
    logCall({
      tool: 'dataset', params: { street: ds.meta.street, mode, dataset: ds.meta.dataset_id || 'imported' },
      returned: ds.existing.length + ds.communities.reduce((n, c) => n + (c.points?.length || 0), 0),
      elapsed_ms: datasetMs, http_status: 200, channel: 'dataset', cached: true,
      note: `数据底座：${ds.meta.dataset_label}（社区 ${q.communities_computed}/${q.communities_total} 参与计算，现有助餐点 ${q.existing_resolved}/${q.existing_total} 已定位）`,
    });
  } else if (demoMode) {
    ds = demoDataset(street);
    datasetCached = true;
    datasetMs = Date.now() - tData;
    logCall({ tool: 'dataset', params: { street, mode: 'demo' }, returned: ds.existing.length + ds.communities.length, elapsed_ms: datasetMs, http_status: 200, channel: 'demo', cached: true, note: '演示数据集（估算）' });
  } else {
    try {
      const got = await getLiveDataset({ street, radius });
      ds = got.ds;
      mode = 'live';
      datasetCached = got.cached;
      datasetAgeMs = got.ds.meta.cache_age_ms || 0;
      datasetMs = Date.now() - tData;
      liveKey = `${String(street).trim()}|${radius}`;
      logCall({
        tool: 'dataset',
        params: { street, mode: 'live' },
        returned: ds.existing.length + ds.communities.reduce((n, c) => n + (c.points?.length || 0), 0),
        elapsed_ms: datasetMs,
        http_status: 200,
        channel: datasetCached ? 'cache' : 'webapi',
        cached: datasetCached,
        note: datasetCached
          ? `实时数据缓存命中（${Math.round(datasetAgeMs / 1000)} 秒前取数，未重新调用高德）`
          : '实时取数完成（地理编码 + 周边搜索 + 步行抽样）',
      });
    } catch (e) {
      // 实时失败 → 降级演示（页面会标注原因）
      fallbackReason = String(e.message || e);
      logCall({ tool: 'dataset', params: { street, mode: 'fallback' }, returned: 0, elapsed_ms: Date.now() - tData, http_status: 0, channel: 'cache', cached: true, note: '实时失败→降级演示: ' + fallbackReason });
      ds = demoDataset(street);
      ds = { ...ds, meta: { ...ds.meta, fallback_reason: fallbackReason } };
      mode = 'demo-fallback';
      datasetCached = true;
      datasetMs = Date.now() - tData;
    }
  }

  // 阶段 3/4：读取本街道场地与成本台账，合并到现有助餐点与候选点（未保存过的项按未核实/待核实处理）
  const ledgerStreet = String(ds.meta?.street || street || '').trim().slice(0, 80);
  const streetLedger = getStreetLedger(ledgerStreet, cfg);
  const applyExistingVenue = (e) => mergeExistingVenue(e, streetLedger.existing[ledgerKey(e.name)]);
  const applyCandidateVenue = (c) => {
    const merged = mergeCandidateVenue(c, streetLedger.candidates[ledgerKey(c.name)], cfg);
    return {
      ...merged,
      verified: merged.verify_status !== 'unverified',
      verify_label: verifyLabel(merged.verify_status),
      ...candidateReadiness(merged),
    };
  };
  ds = {
    ...ds,
    existing: (ds.existing || []).map(applyExistingVenue),
    candidates: (ds.candidates || []).map(applyCandidateVenue),
  };

  // 候选点池：自动候选 + 用户自定义候选；已选候选参与本轮评分
  // id 必须稳定，才能命中 walkMatrix 的候选点键（A/B/C）；自定义点 id 为 D/E/...
  const baseCandidates = (ds.candidates || []).map((c) => normalizeCandidate(c)).filter(Boolean).map(applyCandidateVenue);
  let pool = baseCandidates;
  if (Array.isArray(candPoolOverride) && candPoolOverride.length) {
    const normalizedPool = candPoolOverride.slice(0, 12).map((c) => normalizeCandidate(c, ds.candidates || [])).filter(Boolean).map(applyCandidateVenue);
    if (normalizedPool.length) pool = normalizedPool;
  }
  let candidates = pool;
  if (Array.isArray(candOverride) && candOverride.length) {
    const normalized = candOverride.slice(0, 12).map((c) => normalizeCandidate(c, pool.length ? pool : (ds.candidates || []))).filter(Boolean).map(applyCandidateVenue);
    if (normalized.length) candidates = normalized;
  }
  if (!candidates.length) candidates = baseCandidates;
  if (!pool.length) pool = candidates;

  const candidatesAll = candidates;
  const onlyVerified = only_verified_candidates === true || only_verified_candidates === '1';
  const candidatesScored = onlyVerified ? candidatesAll.filter((c) => c.venue_ready) : candidatesAll;

  return {
    cfg, T, W, ds, mode, imported, datasetCached, datasetAgeMs, fallbackReason, liveKey,
    candidates: candidatesScored, candidatesAll, pool, onlyVerified, walkMode, street, radius, tStart, datasetMs,
    ledgerStreet, ledgerAssumptions: streetLedger.cost_assumptions, ledgerUpdatedAt: streetLedger.updated_at || '',
    reqCostAssumptions: cost_assumptions && typeof cost_assumptions === 'object' && !Array.isArray(cost_assumptions) ? cost_assumptions : null,
    budgetCapex: budget_capex === null || budget_capex === undefined || budget_capex === ''
      ? null
      : (Number.isFinite(Number(budget_capex)) && Number(budget_capex) >= 0 ? Number(budget_capex) : null),
  };
}

function stopReasonText(reason) {
  if (reason === 'aborted') return '用户中断';
  if (reason === 'timeout') return '超时';
  if (reason === 'quota') return '高德接口额度/频率受限';
  if (reason === 'max-pairs') return '超过精确模式点对上限';
  return reason || '';
}

/** 生成可信度说明（纯数据，前端直接渲染） */
function buildCredibility({ mode, street, ds, r, candidates, cfg, datasetCached, fallbackReason, datasetAgeMs, walkInfo, imported, venueSummary = null, onlyVerified = false }) {
  const radius = ds.meta.radius || ds.meta.search_radius_m || cfg.scope.search_radius_m;
  const geoLevel = ds.meta.geocode_level || '';
  const realWalkPairs = ds.walkMatrix
    ? Object.values(ds.walkMatrix).reduce((n, row) => n + Object.keys(row || {}).length, 0)
    : 0;
  const plannedPairs = walkInfo?.planned_pairs ?? ds.meta.walk?.planned ?? 0;
  const sampling = r.sampling || {};
  const approxRatio = sampling.approx_ratio ?? 1;
  const q = ds.dataset?.quality || null;

  const warnings = [];
  if (mode === 'demo-fallback') {
    warnings.push({ level: 'warn', text: `实时取数失败（${fallbackReason || '未知错误'}），当前显示的是望京街道演示数据，不代表「${street}」的实际情况。` });
  } else if (!imported && mode === 'demo' && street && street !== '望京街道') {
    warnings.push({ level: 'warn', text: `演示数据只内置了望京街道；输入「${street}」仍显示望京预演数据，不代表该地点。请切换到实时模式。` });
  }
  if (mode === 'live' && !imported && BROAD_LEVEL_LABEL[geoLevel]) {
    warnings.push({
      level: 'warn',
      text: `输入「${street}」定位到${BROAD_LEVEL_LABEL[geoLevel]}中心（${ds.meta.formatted || street}），只检索中心 ${radius} 米范围，结果仅代表中心附近，不能当成全区/全市覆盖。建议改输具体街道、社区或小区名。`,
    });
  }
  if (imported && q) {
    if (q.communities_computed === 0) {
      warnings.push({ level: 'warn', text: `数据底座中没有社区同时具备坐标和老年人口，覆盖率无法计算（显示的 0 仅表示无有效样本）；还有 ${q.communities_pending} 个社区处于待补状态。` });
    } else if (q.communities_pending > 0) {
      warnings.push({ level: 'warn', text: `数据底座有 ${q.communities_pending} 个社区缺少坐标或老年人口，未参与覆盖率计算（见「数据底座」待补清单）。` });
    }
    if (q.existing_total === 0) {
      warnings.push({ level: 'warn', text: '数据底座没有现有助餐点，覆盖率按 0 计算；请补充现有助餐点名单与坐标。' });
    } else if (q.existing_resolved === 0) {
      warnings.push({ level: 'warn', text: `数据底座里的 ${q.existing_total} 个现有助餐点均未能定位到坐标，覆盖率按 0 计算；请补充 loc 或地址。` });
    } else if (q.existing_unresolved > 0) {
      warnings.push({ level: 'info', text: `现有助餐点有 ${q.existing_unresolved} 个未能定位，未参与计算。` });
    }
  } else if (mode === 'live' && ds.existing.length === 0) {
    warnings.push({ level: 'warn', text: `周边 ${radius} 米未检索到现有助餐点（关键词：${KEYWORDS_EXISTING.join(' / ')}），覆盖率按 0 计算；可能是关键词未命中或该范围确实没有，建议人工核对。` });
  }
  if (r.samples.length < 8) {
    warnings.push({ level: 'warn', text: `采样点仅 ${r.samples.length} 个，样本偏少，单个点的增减就会明显改变覆盖率，结论只能作方向参考。` });
  }
  if (candidates.length < 2 && candidates.length > 0) {
    warnings.push({ level: 'info', text: `候选点只有 ${candidates.length} 个，排序没有区分意义。` });
  }
  // 阶段 3：场地核查状态与筛选（未核实的数据不伪装成已核实）
  if (venueSummary) {
    if (onlyVerified) {
      const excluded = venueSummary.excluded_by_filter || 0;
      if (venueSummary.scored_candidates === 0) {
        warnings.push({ level: 'warn', text: `已开启「仅已核实且无障碍/消防通过」筛选：${venueSummary.selected_total} 个候选点中没有满足条件的（需已电话/实地核实，且无障碍、消防均确认通过），无法排序；请先在场地台账填写核查结果或关闭该筛选。` });
      } else if (excluded > 0) {
        warnings.push({ level: 'info', text: `已开启「仅已核实且无障碍/消防通过」筛选：${venueSummary.selected_total} 个候选点中 ${venueSummary.scored_candidates} 个满足并参与排序，${excluded} 个未满足已排除（见场地台账）。` });
      }
    }
    if (venueSummary.candidates_total > 0 && venueSummary.candidates_unverified > 0) {
      warnings.push({ level: 'info', text: `候选场地有 ${venueSummary.candidates_unverified}/${venueSummary.candidates_total} 个处于未核实状态（默认不满足无障碍/消防条件），权属、面积、租金、无障碍与消防需电话或实地核查；可在页面「核查」填写并保存到场地台账。` });
    }
    if (venueSummary.existing_total > 0 && venueSummary.existing_unverified > 0) {
      warnings.push({ level: 'info', text: `现有助餐点有 ${venueSummary.existing_unverified}/${venueSummary.existing_total} 个营业状态待核实，可导出「现场核查表」逐点电话或实地确认。` });
    }
  }
  if ((sampling.samples_with_real || 0) === 0) {
    warnings.push({
      level: 'warn',
      text: mode === 'live'
        ? '本轮没有真实步行路径参与达标判定，可达性全部按直线距离×1.3 估算。'
        : '演示模式全部用直线距离×1.3 估算，不是真实路网步行时间。',
    });
  } else if (approxRatio > 0.5) {
    warnings.push({
      level: 'info',
      text: `真实步行路径取到 ${realWalkPairs} 对（计划 ${plannedPairs} 对）；本次 ${sampling.lookups_total} 次可达判定里 ${sampling.lookups_real} 次用真实步行、${sampling.lookups_total - sampling.lookups_real} 次用直线近似（近似占比 ${(approxRatio * 100).toFixed(0)}%）。`,
    });
  }

  // 精确模式：停止原因、近似占比提醒（≤10% 为达标线）
  if (walkInfo?.mode === 'exact') {
    const remain = walkInfo.approx_pairs ?? 0;
    if (walkInfo.stop_reason === 'aborted') {
      warnings.push({ level: 'warn', text: `精确步行计算被中断：已取到 ${realWalkPairs} 对真实路径并写入缓存，剩余 ${remain} 对按直线距离×1.3 近似；再次点「开始审计」会从缓存续算。` });
    } else if (walkInfo.stop_reason === 'timeout') {
      warnings.push({ level: 'warn', text: `精确步行计算超时停止（上限 ${Math.round((walkInfo.timeout_ms || 0) / 1000)} 秒）：已取到 ${realWalkPairs} 对真实路径并写入缓存，剩余 ${remain} 对按近似；再次运行可从缓存续算。` });
    } else if (walkInfo.stop_reason === 'quota') {
      warnings.push({ level: 'warn', text: `高德步行路径接口额度或频率受限，已提前停止：已取到 ${realWalkPairs} 对真实路径并写入缓存，剩余 ${remain} 对按近似；恢复后再次运行可从缓存续算。` });
    } else if (walkInfo.stop_reason === 'max-pairs') {
      warnings.push({ level: 'warn', text: `点对总数超过精确模式上限 ${walkInfo.max_pairs} 对，本次只对前 ${walkInfo.target_pairs} 对取真实步行，其余 ${remain} 对按近似；可减少候选点或提高 config 里的 walk_exact_max_pairs。` });
    }
    if (approxRatio > 0.1) {
      warnings.push({ level: 'warn', text: `精确模式目标近似占比 ≤10%，本次实际为 ${(approxRatio * 100).toFixed(1)}%${walkInfo.stop_reason ? `（原因：${stopReasonText(walkInfo.stop_reason)}）` : '（存在未取到的点对）'}；结论仍按近似值计算，建议复跑补齐。` });
    } else if (approxRatio > 0) {
      warnings.push({ level: 'info', text: `精确模式完成：真实步行点对 ${realWalkPairs}/${plannedPairs}，可达判定近似占比 ${(approxRatio * 100).toFixed(1)}%（≤10%）。` });
    } else {
      warnings.push({ level: 'info', text: `精确模式完成：全部 ${realWalkPairs} 对可达判定使用真实步行路径（近似占比 0%）。` });
    }
  } else if (walkInfo?.requested === 'exact' && mode !== 'live') {
    warnings.push({ level: 'info', text: '当前不是实时模式（演示模式未调用高德步行路径），精确模式不可用，仍按直线距离近似。' });
  }

  // 公平性口径
  let equityNote;
  if (imported) {
    if (ds.meta.equity_uniform) {
      equityNote = `${ds.meta.proxy_equity_note || `公平性占比为统一代理值 ${ds.meta.equity_uniform_value}（非社区级数据）`}；各社区使用同一占比，公平性项不区分社区，建议街道补充社区级特殊困难老人数据。`;
    } else if (q && q.community_elderly_real > 0) {
      equityNote = '公平性占比来自导入数据中的社区级 equity_ratio；未填写的社区按默认 0.15 处理。';
    } else {
      equityNote = '数据底座未提供社区级分人群数据，公平性占比按默认 0.15 处理；建议补充。';
    }
  } else if (mode === 'live') {
    equityNote = '公平性为代理占比：实时模式拿不到分人群特殊困难老人数据，按采样点类型（住宅小区 0.22 / 居委会 0.16 / 卫生服务站 0.12）加距中心 0–0.06 构造 0.12–0.28 的估算占比，不能当普查数据使用。';
  } else {
    equityNote = '演示模式的公平性占比为内置预设值（估算演示），仅用于展示重算效果。';
  }

  // 自定义候选点与步行矩阵
  const custom = candidates.filter((c) => c.custom);
  const notes = [];
  if (imported && ds.dataset) {
    notes.push(`数据底座「${ds.dataset.label}」：社区 ${q.communities_total} 个（参与计算 ${q.communities_computed} 个：估算老年人口 ${q.community_elderly_estimated} 个 / 真实 ${q.community_elderly_real} 个，待补 ${q.communities_pending} 个）；现有助餐点 ${q.existing_resolved}/${q.existing_total} 个已定位；候选点 ${candidates.length} 个${q.candidates_auto ? `（其中 ${q.candidates_auto} 个为自动生成）` : ''}。`);
    if (q.pending?.length) {
      const names = q.pending.slice(0, 6).map((p) => `${p.name}（${p.reason}）`).join('、');
      notes.push(`待补数据社区（${q.pending.length} 个）：${names}${q.pending.length > 6 ? ' 等' : ''}。`);
    }
    if (ds.dataset.missing_fields?.length) notes.push(`尚未提供的字段：${ds.dataset.missing_fields.join('、')}。`);
    if (datasetCached) notes.push('数据底座为内置/导入数据，改阈值、权重、候选点只在本地重算，不重新拉取 POI（精确模式步行结果按坐标缓存复用）。');
  } else {
    notes.push(`测绘范围：以「${ds.meta.formatted || street}」为中心、半径 ${radius} 米。`);
    if (datasetCached && mode === 'live') {
      notes.push(`复用 ${Math.round((datasetAgeMs || 0) / 1000)} 秒前的实时取数缓存；改阈值 / 权重 / 候选点只在本地重算，未重新拉取周边 POI 与步行路径。`);
    }
  }
  const estimated = r.samples.filter((x) => x.is_estimate).length;
  notes.push(`老人数为估算：${r.samples.length} 个采样点中 ${estimated} 个为估算值（估算占比 ${r.samples.length ? Math.round((estimated / r.samples.length) * 100) : 100}%），不是普查数据。`);
  if (custom.length && mode === 'live') {
    const realFacilityIds = new Set();
    for (const row of Object.values(ds.walkMatrix || {})) for (const fid of Object.keys(row || {})) realFacilityIds.add(fid);
    const customApprox = custom.filter((c) => !realFacilityIds.has(c.id));
    if (!customApprox.length) {
      notes.push(`自定义候选点 ${custom.map((c) => c.id).join('、')} 已参与真实步行路径（${walkInfo?.mode === 'exact' ? '精确模式' : '本轮矩阵'}）。`);
    } else if (customApprox.length === custom.length) {
      notes.push(`自定义候选点 ${custom.map((c) => c.id).join('、')} 只单独解析地址坐标，未取到真实步行路径，其可达判定按直线距离×1.3 近似；建议人工核对（可切「精确模式」按全部点对取真实步行）。`);
    } else {
      notes.push(`自定义候选点 ${customApprox.map((c) => c.id).join('、')} 未取到真实步行路径，可达判定按直线距离×1.3 近似；建议人工核对。`);
    }
  }
  const center = ds.meta.center;
  if (center && custom.length) {
    const far = custom.filter((c) => haversine(c.loc, center) > radius * 1.5);
    if (far.length) {
      warnings.push({ level: 'info', text: `自定义候选点 ${far.map((c) => c.id).join('、')} 距审计中心超过 ${Math.round(radius * 1.5)} 米，可能超出本次周边检索范围。` });
    }
  }

  // 输入区旁的明确提示（错误 / 粒度提醒）
  let inputHint = null;
  if (mode === 'demo-fallback') {
    if (/未找到该地点/.test(fallbackReason || '')) {
      inputHint = { level: 'error', text: `没找到「${street}」：${fallbackReason}。请试试“城市 + 街道/小区名”，或点输入框从联想结果里选；当前暂用演示数据。` };
    } else {
      inputHint = { level: 'error', text: `实时取数失败（${fallbackReason || '未知错误'}），请检查网络或稍后重试；当前暂用演示数据。` };
    }
  } else if (mode === 'live' && !imported && BROAD_LEVEL_LABEL[geoLevel]) {
    inputHint = { level: 'warn', text: `「${street}」是${BROAD_LEVEL_LABEL[geoLevel]}中心，结果只代表中心 ${radius} 米范围；建议输入具体街道、小区或地标名。` };
  } else if (!imported && mode === 'demo' && street && street !== '望京街道') {
    inputHint = { level: 'warn', text: `当前是演示数据（仅望京街道）；切到“实时”才会按「${street}」取数。` };
  }

  const anyUnmatched = r.gap_list.some((g) => g.matched === false);
  return {
    mode,
    is_live: mode === 'live',
    walk_mode: walkInfo?.mode || 'fast',
    walk_stop_reason: walkInfo?.stop_reason || null,
    walk_approx_pairs: walkInfo?.approx_pairs ?? null,
    dataset_id: ds.dataset?.id || null,
    dataset_label: ds.dataset?.label || null,
    dataset_kind: ds.dataset?.kind || (mode === 'live' ? 'live-poi' : (mode === 'demo-fallback' ? 'demo-fallback' : 'demo')),
    unmatched_points: anyUnmatched,
    existing_count: ds.existing.length,
    sampling_count: r.samples.length,
    candidate_count: candidates.length,
    // 阶段 3/4：场地核实与候选筛选摘要（前端与上会建议可直接读取）
    venue_only_verified: !!onlyVerified,
    candidates_verified: venueSummary?.candidates_verified ?? null,
    candidates_venue_ready: venueSummary?.candidates_venue_ready ?? null,
    existing_verified: venueSummary?.existing_verified ?? null,
    walk_pairs_real: realWalkPairs,
    walk_pairs_planned: plannedPairs,
    walk_lookups_total: sampling.lookups_total || 0,
    walk_lookups_real: sampling.lookups_real || 0,
    walk_samples_with_real: sampling.samples_with_real || 0,
    walk_approx_ratio: approxRatio,
    population_estimate_ratio: r.samples.length ? +(estimated / r.samples.length).toFixed(2) : 1,
    equity_proxy: mode === 'live' && !imported,
    search_radius_m: radius,
    geocode_level: geoLevel,
    dataset_cached: !!datasetCached,
    warnings,
    notes,
    equity_note: equityNote,
    input_hint: inputHint,
  };
}

/** 由上下文生成报告（纯计算 + 模板/LLM 组织语言） */
async function buildReportFromContext(ctx, walkInfo) {
  const {
    cfg, T, W, ds, mode, imported, datasetCached, datasetAgeMs, fallbackReason,
    candidates, candidatesAll: ctxCandidatesAll, pool, onlyVerified, street: inputStreet, tStart, datasetMs,
    ledgerStreet, ledgerAssumptions, reqCostAssumptions, ledgerUpdatedAt, budgetCapex,
  } = ctx;
  const candidatesAll = Array.isArray(ctxCandidatesAll) ? ctxCandidatesAll : candidates;
  const tCompute = Date.now();

  // ---- 纯计算：阈值 / 权重 / 候选点变化都在这里完成，不碰网络 ----
  const r = computeAudit({
    communities: ds.communities,
    existing: ds.existing,
    candidates,
    weights: W,
    threshold_min: T,
    gap_threshold_ratio: cfg.scope.gap_threshold_ratio,
    cfg,
    walkMatrix: ds.walkMatrix,
  });

  // ---- 阶段 3：场地台账摘录（现有助餐点待核实清单 + 候选点场地状态）----
  const venueExistingRows = ds.existing.map(venueExistingRow);
  const venueCandidateRows = candidatesAll.map((c) => {
    const sc = r.candidates.find((x) => x.id === c.id);
    return { ...venueCandidateRow(c), scored: !!sc, rank: sc ? sc.rank : null };
  });
  const venueSummary = {
    existing_total: venueExistingRows.length,
    existing_verified: venueExistingRows.filter((e) => e.verified).length,
    existing_unverified: venueExistingRows.filter((e) => !e.verified).length,
    candidates_total: venueCandidateRows.length,
    candidates_verified: venueCandidateRows.filter((c) => c.verified).length,
    candidates_unverified: venueCandidateRows.filter((c) => !c.verified).length,
    candidates_venue_ready: venueCandidateRows.filter((c) => c.venue_ready).length,
    selected_total: venueCandidateRows.length,
    scored_candidates: r.candidates.length,
    excluded_by_filter: onlyVerified ? venueCandidateRows.filter((c) => !c.venue_ready).length : 0,
  };

  // ---- 阶段 4：成本测算（覆盖老人数来自本轮评分结果；参数默认示例，可被台账/请求覆盖）----
  const costAssumptionsResolved = resolveAssumptions(cfg, { ledger: ledgerAssumptions, request: reqCostAssumptions });
  const costAssumptions = costAssumptionsResolved.values;

  // ---- 阶段 5：算法优化 ①按容量分配需求 ②预算内枚举 1–3 点组合挑最优 ----
  const candidateSource = (id) => candidates.find((c) => c.id === id) || null;
  const scoredCandidates = r.candidates.map((rc) => {
    const src = candidateSource(rc.id);
    const plan = resolvePlan(cfg, src || {}).plan;
    return { rc, src: src || { id: rc.id, name: rc.name, loc: rc.loc }, plan };
  });
  const allocationFacilities = [
    ...existingFacilities(ds.existing, costAssumptions.seat_turns_per_day),
    ...scoredCandidates.map(({ src, plan }) => candidateFacility(src, plan)),
  ];
  const allocation = allocateDemand({
    samples: r.samples,
    facilities: allocationFacilities,
    thresholdMin: T,
    cfg,
    walkMatrix: ds.walkMatrix,
    diningRate: costAssumptions.dining_rate,
    mealsPerPersonPerDay: costAssumptions.meals_per_person_per_day,
    daysPerMonth: costAssumptions.days_per_month,
  });
  const servedDailyByCandidate = new Map();
  for (const f of allocation.facilities) {
    if (f.kind === 'candidate') servedDailyByCandidate.set(String(f.id), f.served_daily_meals);
  }
  const optimizer = optimizePlan({
    samples: r.samples,
    existing: ds.existing,
    candidates: scoredCandidates.map(({ src, plan }) => ({ id: src.id, name: src.name, loc: src.loc, plan })),
    thresholdMin: T,
    cfg,
    walkMatrix: ds.walkMatrix,
    assumptions: costAssumptions,
    budgetCapex,
  });

  const costById = new Map();
  for (const rc of r.candidates) {
    const src = candidateSource(rc.id) || {};
    const servedDailyMeals = servedDailyByCandidate.has(String(rc.id)) ? servedDailyByCandidate.get(String(rc.id)) : 0;
    costById.set(rc.id, computeCandidateCost({
      planInput: src,
      assumptions: costAssumptions,
      coveredElderly: rc.metrics?.covered_elderly ?? 0,
      newCoveredElderly: rc.delta_vs_baseline?.covered_elderly ?? 0,
      cfg,
      servedDailyMeals,
    }));
  }
  const candidatesReport = r.candidates.map((rc) => {
    const src = candidates.find((c) => c.id === rc.id) || {};
    const readiness = candidateReadiness(src);
    return {
      ...rc,
      verify_status: src.verify_status || 'unverified',
      verify_label: verifyLabel(src.verify_status),
      verified: (src.verify_status || 'unverified') !== 'unverified',
      venue_ready: readiness.venue_ready,
      readiness_reasons: readiness.readiness_reasons,
      venue: venueCandidateRow(src),
      cost: costById.get(rc.id) || null,
    };
  });
  const costReport = {
    assumptions: { values: costAssumptions, sources: costAssumptionsResolved.sources },
    assumption_labels: ASSUMPTION_LABEL_MAP,
    plan_labels: PLAN_LABEL_MAP,
    cfg_defaults: configCostDefaults(cfg),
    subsidy_policy: cfg.cost?.subsidy_policy || null,
    note: cfg.cost?.note || '',
    formulas: costFormulas(),
    by_candidate: r.candidates.map((rc) => ({
      id: rc.id,
      name: rc.name,
      rank: rc.rank,
      score: rc.metrics.score,
      ...(costById.get(rc.id) || {}),
    })),
    allocation,
    optimizer,
  };
  const venueReport = {
    street: ledgerStreet || ds.meta.street || '',
    only_verified: !!onlyVerified,
    existing: venueExistingRows,
    candidates: venueCandidateRows.map((row) => ({ ...row, cost: costById.get(row.id) || null })),
    summary: venueSummary,
    ledger_updated_at: ledgerUpdatedAt || '',
  };
  const hasCostOverride = Object.values(costAssumptionsResolved.sources).some((s) => s !== 'config_default');

  // ① 一句话结论：首次实时取数才尝试 LLM；数据底座 / 缓存重算直接用模板
  const freshLive = mode === 'live' && !datasetCached && !imported;
  const one = await makeOneLiner({
    street: ds.meta.street,
    coverage: r.coverage,
    gapList: r.gap_list,
    candidates: r.candidates,
    totalElderly: r.total_elderly,
    threshold_min: T,
    allow_llm: freshLive,
  });
  // 演示数据不对应所输地点时，一句话结论本身也标注，避免只看标题被误导
  if (mode === 'demo-fallback' || (!imported && mode === 'demo' && inputStreet && inputStreet !== '望京街道')) {
    one.text = '（演示数据，不代表所输地点）' + one.text;
  }

  const credibility = buildCredibility({ mode, street: inputStreet, ds, r, candidates, cfg, datasetCached, fallbackReason, datasetAgeMs, walkInfo, imported, venueSummary, onlyVerified });

  // ② 15 分钟 vs 10 分钟并排对比：同一份数据与权重，只改阈值纯计算，不重新取数
  const thresholds = [...new Set([...(cfg.scope.walk_threshold_options || [15, 10]), T])]
    .map(Number)
    .filter((t) => Number.isFinite(t) && t > 0)
    .sort((a, b) => b - a);
  const compare = {
    thresholds,
    rows: thresholds.map((t) => (t === T
      ? summarizeForThreshold(r, t)
      : summarizeForThreshold(computeAudit({
          communities: ds.communities,
          existing: ds.existing,
          candidates,
          weights: W,
          threshold_min: t,
          gap_threshold_ratio: cfg.scope.gap_threshold_ratio,
          cfg,
          walkMatrix: ds.walkMatrix,
        }), t))),
  };

  // ③ 上会建议与风险提示：数字全部来自上面算好的结果；大模型只组织语言
  const gapItems = r.gap_list.filter((g) => !g.reachable);
  const advice = await makeAdvice({
    facts: {
      street: ds.meta.street,
      mode,
      threshold_min: T,
      coverage: r.coverage,
      covered_elderly: r.covered_now,
      total_elderly: r.total_elderly,
      gap_communities: gapItems.length,
      gap_names: gapItems.map((g) => g.community),
      candidates: candidatesReport.map((c) => ({
        id: c.id,
        name: c.name,
        rank: c.rank,
        score: c.metrics.score,
        delta_elderly: c.delta_vs_baseline.covered_elderly,
        reach_rate: c.metrics.reach_rate,
        equity: c.metrics.equity,
        verify_label: c.verify_label,
        venue_ready: c.venue_ready,
        cost_per_meal: c.cost?.per_meal?.total_cost ?? null,
        break_even_subsidy: c.cost?.per_meal?.break_even_subsidy ?? null,
        monthly_total_cost: c.cost?.monthly?.total ?? null,
      })),
      venue: venueSummary,
      cost: {
        assumptions: costAssumptions,
        subsidy_per_meal: costAssumptions.subsidy_per_meal,
      },
      plan: {
        recommended: optimizer.recommended ? {
          ids: optimizer.recommended.ids,
          names: optimizer.recommended.names,
          count: optimizer.recommended.count,
          capex_total: optimizer.recommended.capex_total,
          monthly_total_cost: optimizer.recommended.monthly_total_cost,
          new_served_elderly: optimizer.recommended.new_served_elderly,
          new_covered_distance_elderly: optimizer.recommended.new_covered_distance_elderly,
        } : null,
        budget_capex: optimizer.budget_capex,
        budget_is_default: optimizer.budget_is_default,
        max_points: optimizer.max_points,
        candidate_count: optimizer.candidate_count,
        combos_total: optimizer.combos_total,
        feasible_count: optimizer.feasible_count,
        baseline: optimizer.baseline,
      },
      joint: r.joint,
      compare: compare.rows,
      credibility,
    },
    allow_llm: freshLive,
  });
  const computeMs = Date.now() - tCompute;

  const q = ds.dataset?.quality || null;
  const approxPctText = (r.sampling.approx_ratio * 100).toFixed(1) + '%';
  const datasetInfo = ds.dataset
    ? ds.dataset
    : {
        id: null,
        label: mode === 'live' ? '高德实时 POI 采样点（未导入社区数据）' : '演示数据集（望京预演）',
        kind: mode === 'live' ? 'live-poi' : (mode === 'demo-fallback' ? 'demo-fallback' : 'demo'),
        quality: null,
        street: ds.meta.street,
        updated_at: '',
        note: mode === 'live'
          ? '未导入社区数据：采样点按高德周边 POI 逐点成行，标「未匹配到真实社区」；可在输入区选择「望京街道公开数据底稿」或导入 JSON。'
          : '演示数据集只有 10 个社区，老人数/户数/占比均为估算演示值。',
        missing_fields: [],
        subsidy: [],
        population_reference: [],
        service_reference: [],
        community_rows: null,
      };

  // ④ 报告（schema audit-report/v1）
  const limitations = [];
  if (imported && q) {
    limitations.push(`数据底座：${ds.dataset.label}；社区 ${q.communities_total} 个（参与计算 ${q.communities_computed} 个，其中估算老年人口 ${q.community_elderly_estimated} 个 / 真实 ${q.community_elderly_real} 个，待补 ${q.communities_pending} 个）；现有助餐点已定位 ${q.existing_resolved}/${q.existing_total} 个；逐项来源见 dataset 字段。`);
    if (q.community_elderly_estimated > 0) limitations.push('部分或全部社区老年人口为估算（按公开总量分摊或代理指标），不是普查数据；页面与报告均带「估算」标签。');
  } else {
    limitations.push(`老人数为估算（${mode === 'live' ? '代理指标' : '演示值'}），不是普查数据；页面带「估算」标签。`);
  }
  if (mode === 'live') {
    if (walkInfo?.mode === 'exact' && walkInfo.stop_reason) {
      limitations.push(`步行可达：精确模式提前停止（${stopReasonText(walkInfo.stop_reason)}），真实步行路径 ${credibility.walk_pairs_real}/${credibility.walk_pairs_planned} 对，其余用直线×1.3 近似；未考虑坡道/无障碍。`);
    } else if (walkInfo?.mode === 'exact') {
      limitations.push(`步行可达：精确模式调用高德步行路径，真实 ${credibility.walk_pairs_real}/${credibility.walk_pairs_planned} 对，可达判定近似占比 ${approxPctText}；未考虑坡道/无障碍。`);
    } else {
      limitations.push(`步行可达：真实步行路径 ${credibility.walk_pairs_real} 对，其余用直线距离×1.3 近似；未考虑坡道/无障碍。`);
    }
  } else {
    limitations.push('步行可达为直线距离×1.3 近似（演示模式或未切到实时模式，未调用高德路网），未考虑坡道/无障碍。');
  }
  if (imported) limitations.push(`公平性口径：${credibility.equity_note}`);
  else limitations.push(mode === 'live'
    ? '公平性为代理占比（采样点类型 + 距中心距离构造，估算），不是分人群统计数据。'
    : '公平性占比为演示预设值（估算演示）。');
  limitations.push(`现有助餐点 ${venueSummary.existing_verified}/${venueSummary.existing_total} 个已核实营业状态（${imported ? '公开资料/导入文件，' : ''}其余待电话或实地确认）；未接入真实运营数据。`);
  if (imported && (ds.dataset?.kind === 'public-pilot' || ds.dataset?.kind === 'imported')) {
    limitations.push('候选点仅为公开社区居委会或导入点位，场地权属、面积、租金、无障碍与消防条件默认未核实。');
  }
  limitations.push(`候选场地 ${venueSummary.candidates_verified}/${venueSummary.candidates_total} 个已核实、${venueSummary.candidates_venue_ready}/${venueSummary.candidates_total} 个满足「已核实且无障碍/消防通过」；场地字段默认未核实，以页面「核查」保存到场地台账的值为准${onlyVerified ? `；本轮已开启筛选，${venueSummary.excluded_by_filter} 个未满足条件的候选点未参与排序` : ''}。`);
  limitations.push(`成本测算为估算：就餐率 ${(costAssumptions.dining_rate * 100).toFixed(0)}%、每人每天 ${costAssumptions.meals_per_person_per_day} 餐、月运营 ${costAssumptions.days_per_month} 天、配送比例 ${(costAssumptions.delivery_share * 100).toFixed(0)}%、补贴标准 ${costAssumptions.subsidy_per_meal} 元/餐等参数${hasCostOverride ? '含页面/台账调整值' : '为配置内的示例参数'}；改造投入、月租、人工、水电、食材、配送费与售价为示例默认值或台账录入值，不代表真实报价；补贴标准与政策引用以官方最新发布为准（待核实原文）。`);
  limitations.push(`按容量分配需求：在 ${T} 分钟步行阈值内，每个采样点按「步行时间从近到远、装满顺延、可达点都装不下记为未服务」分到现有助餐点与候选点，成本按实际分到的餐数算，与「按距离覆盖」口径不同；候选点容量取「日供餐能力」，现有助餐点填了餐位数按「餐位数 × 日翻台 ${costAssumptions.seat_turns_per_day} 次」、未填按容量未知（不设上限）。`);
  limitations.push(`预算内选组合：改造投入预算 ${optimizer.budget_capex} 元${optimizer.budget_is_default ? '（配置默认值，可在页面调整）' : '（页面输入）'}；枚举 ${optimizer.candidate_count} 个候选点的 1–${optimizer.max_points} 点组合共 ${optimizer.combos_total} 种，预算内可行 ${optimizer.feasible_count} 种；排序依次比较容量内新增服务老人、按距离新增覆盖老人、月总成本、改造投入；月成本只含月租 + 人工 + 水电 + 食材 + 配送，未扣售价与补贴收入，也未计运营年限与折旧。`);
  const planNotes = [...new Set([...(allocation.notes || []), ...(optimizer.notes || [])])];
  if (planNotes.length) limitations.push(...planNotes);
  limitations.push(`上会建议（${advice.by}）只组织语言，数字均来自本报告计算结果；大模型不可用时自动退回规则模板。`);

  const report = {
    schema: 'audit-report/v1',
    meta: {
      street: ds.meta.street,
      city: ds.meta.city || cfg.scope.city,
      formatted_address: ds.meta.formatted || ds.meta.street,
      adcode: ds.meta.adcode || '',
      center: ds.meta.center || null,
      geocode_level: ds.meta.geocode_level || '',
      generated_at: new Date().toISOString(),
      threshold_min: T,
      mode,
      channel: mode === 'live' ? (imported ? 'dataset' : (ds.meta.channel || 'webapi')) : 'demo',
      cached: datasetCached,
      dataset_cached: datasetCached,
      dataset_id: ds.dataset?.id || null,
      dataset_label: ds.dataset?.label || null,
      dataset_kind: datasetInfo.kind,
      walk_mode: walkInfo?.mode || 'fast',
      fallback_reason: fallbackReason,
      equity_proxy: mode === 'live' && !imported,
      timing: { total_ms: 0, dataset_ms: datasetMs, compute_ms: computeMs },
      is_estimate: true,
    },
    overview: {
      one_liner: one.text,
      one_liner_by: one.by,
      kpi: {
        coverage: r.coverage,
        gap_communities: r.gap_list.filter((g) => !g.reachable).length,
        top1_delta: r.candidates[0]?.delta_vs_baseline?.covered_elderly ?? 0,
        data_basis: imported
          ? `${ds.dataset.label}（社区级数据底座）`
          : (mode === 'live' ? '高德 POI + 代理指标（估算）' : '演示数据·估算（非普查）'),
        total_elderly: r.total_elderly,
        covered_now: r.covered_now,
        gap_unit: r.gap_list.some((g) => g.matched === false) ? '个采样点' : '个社区',
        communities_computed: q?.communities_computed ?? null,
        communities_pending: q?.communities_pending ?? null,
      },
    },
    coverage: {
      formula: `Σ_{s∈S_${T}} P_s / Σ_{s∈S} P_s`,
      value: r.coverage,
      numerator_elderly: r.covered_now,
      denominator_elderly: r.total_elderly,
      source: imported ? ds.dataset.label : (mode === 'live' ? '高德 POI + 代理指标（估算）' : '演示数据·估算'),
      is_estimate: r.samples.length ? r.samples.some((x) => x.is_estimate) : true,
      year: ds.meta.year || (imported ? 2025 : 2020),
      gap_threshold: cfg.scope.gap_threshold_ratio,
    },
    gap_list: r.gap_list,
    candidates: candidatesReport,
    joint: r.joint,
    compare,
    advice,
    venue: venueReport,
    cost: costReport,
    weights_normalized: r.weights_normalized,
    sampling: {
      ...r.sampling,
      pairs_planned: walkInfo?.planned_pairs ?? ds.meta.walk?.planned ?? 0,
      pairs_real: credibility.walk_pairs_real,
      walk_mode: walkInfo?.mode || 'fast',
    },
    walk: walkInfo ? {
      mode: walkInfo.mode,
      requested: walkInfo.requested || walkInfo.mode,
      planned_pairs: walkInfo.planned_pairs,
      real_pairs: credibility.walk_pairs_real,
      approx_pairs: walkInfo.approx_pairs ?? null,
      stop_reason: walkInfo.stop_reason || null,
      max_pairs: walkInfo.max_pairs ?? null,
      concurrency: walkInfo.concurrency ?? null,
      elapsed_ms: walkInfo.elapsed_ms ?? 0,
    } : null,
    dataset: datasetInfo,
    credibility,
    layers: {
      existing: ds.existing.map((e) => ({
        id: e.id, name: e.name, location: e.loc, address: e.address || '',
        verify_status: e.verify_status || 'unverified', verified: !!e.verified, open_status: e.open_status || 'unknown',
      })),
      sampling_points: r.samples.map((s2) => ({
        id: s2.id,
        name: s2.name,
        community: s2.community,
        matched: s2.matched !== false,
        location: s2.loc,
        reachable: s2.reachable_now,
        dist_min: Number.isFinite(s2.dist_min) ? +s2.dist_min.toFixed(1) : null,
        dist_source: s2.dist_source || 'approx',
        P: s2.P,
        is_estimate: s2.is_estimate,
      })),
      isochrone_note: '以采样点可达性包络近似（不是 r=800m 的圆）',
      candidates: candidatesReport.map((c) => ({
        id: c.id, name: c.name, loc: c.loc, location: c.loc, community: c.community || null, custom: !!c.custom, address: c.address || '',
        verify_status: c.verify_status, verified: c.verified, venue_ready: c.venue_ready, rank: c.rank,
      })),
      candidates_all: pool.map((c) => ({
        id: c.id, name: c.name, loc: c.loc, location: c.loc, community: c.community || null, custom: !!c.custom, address: c.address || '',
        verify_status: c.verify_status || 'unverified', verified: (c.verify_status || 'unverified') !== 'unverified',
        venue_ready: !!c.venue_ready, verify_label: verifyLabel(c.verify_status),
      })),
    },
    calls: callsSummary(),
    weather: ds.meta?.weather || null,
    limitations,
    disclaimer: '所有老人数为估算或公开口径分摊；成本测算为示例参数估算；政策与补贴标准以官方最新发布为准（待核实原文）',
  };
  report.meta.timing.total_ms = Date.now() - tStart;
  return report;
}

/** 同步审计（/api/audit）：walk_mode=exact 时同步跑完精确步行批处理（无进度推送，前端进度用 /api/audit/job） */
export async function runAudit(params = {}) {
  const ctx = await prepareContext(params);
  let walkInfo = fastWalkInfo(ctx.ds);
  walkInfo.requested = ctx.walkMode;
  if (ctx.walkMode === 'exact' && ctx.mode === 'live') {
    walkInfo = await runExactForContext(ctx, { persist: true });
  }
  return buildReportFromContext(ctx, walkInfo);
}

/* ---------------- 精确模式任务（进度 / 中断 / 结果轮询） ---------------- */
const auditJobs = new Map();
let jobSeq = 0;
const JOB_KEEP_MS = 30 * 60 * 1000;

function pruneJobs() {
  const now = Date.now();
  for (const [id, j] of auditJobs.entries()) {
    if (j.finished_at && now - j.finished_at > JOB_KEEP_MS) auditJobs.delete(id);
  }
}

function publicJob(j) {
  return {
    id: j.id,
    status: j.status,            // preparing | walking | computing | done | aborted | error
    abort: j.abort,
    progress: j.progress,
    elapsed_ms: j.finished_at ? j.elapsed_ms : Date.now() - j.started_at,
    message: j.message,
    report: j.report,
    error: j.error,
  };
}

export function startAuditJob(params = {}) {
  pruneJobs();
  const job = {
    id: `job_${Date.now().toString(36)}_${++jobSeq}`,
    status: 'preparing',
    abort: false,
    started_at: Date.now(),
    elapsed_ms: 0,
    finished_at: null,
    progress: { total: 0, done: 0, real: 0, cached: 0, called: 0, failed: 0, remaining: 0 },
    message: '准备数据底座 / 实时取数…',
    report: null,
    error: null,
  };
  auditJobs.set(job.id, job);
  (async () => {
    try {
      const ctx = await prepareContext(params);
      const canExact = ctx.walkMode === 'exact' && ctx.mode === 'live';
      let walkInfo;
      if (canExact) {
        job.status = 'walking';
        job.message = '精确步行计算中…';
        walkInfo = await runExactForContext(ctx, {
          shouldStop: () => job.abort,
          onProgress: (p) => {
            job.progress = { ...p };
            job.message = `精确步行计算中 ${p.done}/${p.total}（真实 ${p.real}，缓存命中 ${p.cached}，失败 ${p.failed}）`;
          },
        });
        job.message = job.abort || walkInfo.stop_reason === 'aborted'
          ? '已中断，正在用已取到的步行结果生成报告…'
          : '生成报告与上会建议…';
      } else {
        walkInfo = fastWalkInfo(ctx.ds);
        walkInfo.requested = ctx.walkMode;
        job.message = '计算并生成报告…';
      }
      job.status = 'computing';
      const report = await buildReportFromContext(ctx, walkInfo);
      job.report = report;
      const aborted = job.abort || walkInfo.stop_reason === 'aborted';
      job.status = aborted ? 'aborted' : 'done';
      job.message = aborted ? '已中断：报告按已取到的真实步行路径生成，其余按直线近似。' : '完成';
    } catch (e) {
      job.status = 'error';
      job.error = String(e.message || e);
      job.message = '失败：' + job.error;
    } finally {
      job.elapsed_ms = Date.now() - job.started_at;
      job.finished_at = Date.now();
    }
  })();
  return publicJob(job);
}

export function getAuditJob(id) {
  const job = auditJobs.get(String(id || ''));
  return job ? publicJob(job) : null;
}

export function abortAuditJob(id) {
  const job = auditJobs.get(String(id || ''));
  if (!job) return null;
  if (!job.finished_at) job.abort = true;
  return publicJob(job);
}
