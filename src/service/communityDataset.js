/**
 * communityDataset.js — 社区级数据底座（阶段 1）
 *
 * 支持的数据文件 schema：community-dataset/v1
 *   meta        街道/城市/口径说明/公开参照数字/补贴标准
 *   communities 社区名单（边界、老年人口、户数、采样点、来源、年份、是否估算）
 *   existing    现有助餐点（地址或坐标、来源、年份、是否核实）
 *   candidates  候选场地
 *   subsidy     补贴标准（仅作数据底座展示，不参与覆盖计算）
 *
 * 红线：
 *   - 字段来源与年份原样保留，报告里逐项标注；
 *   - 缺坐标时只在实时模式调用高德解析并标明来源；演示模式不联网，缺坐标的实体进入待补清单；
 *   - 缺社区级老年人口时，只有在数据文件显式声明 estimate_missing_population + 街道公开总量时才按
 *     周边居民小区 POI 数量占比分摊，并标 is_estimate=true；否则进入待补清单，不编造。
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { invoke, parseLoc } from '../tools/amap.js';
import { estimateElderly } from '../calc/scoring.js';
import { sanitizeCandidateEntry, sanitizeExistingEntry } from './venue.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = join(__dirname, '..', '..', 'data');
const SCHEMA = 'community-dataset/v1';
const CAND_ID_RE = /^[A-Za-z0-9_-]{1,12}$/;
const MAX_COMMUNITIES = 300;
const MAX_FACILITIES = 200;
const MAX_POINTS_PER_COMMUNITY = 30;

function str(v, max = 200) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}
function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
function yearOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1990 && n <= 2100 ? Math.round(n) : null;
}
export function normalizeLoc(v) {
  let loc = null;
  if (Array.isArray(v) && v.length >= 2) loc = [Number(v[0]), Number(v[1])];
  else if (typeof v === 'string' && v.includes(',')) loc = parseLoc(v);
  if (!loc || !loc.every(Number.isFinite)) return null;
  if (Math.abs(loc[0]) > 180 || Math.abs(loc[1]) > 90 || (loc[0] === 0 && loc[1] === 0)) return null;
  return [+loc[0].toFixed(6), +loc[1].toFixed(6)];
}
function normalizeBoundary(v) {
  if (!Array.isArray(v)) return null;
  // 支持 [[lng,lat],...] 或 [[[lng,lat],...]]，统一展平为外环点列
  const ring = Array.isArray(v[0]) && Array.isArray(v[0][0]) ? v[0] : v;
  if (!Array.isArray(ring) || ring.length < 3) return null;
  const pts = [];
  for (const p of ring) {
    const loc = normalizeLoc(p);
    if (!loc) return null;
    pts.push(loc);
    if (pts.length >= 2000) break;
  }
  return pts;
}
function normalizeRefList(v, max = 30) {
  if (!Array.isArray(v)) return [];
  return v.slice(0, max).map((x) => ({
    year: yearOrNull(x?.year),
    scope: str(x?.scope, 40),
    indicator: str(x?.indicator, 80),
    value: x?.value,
    unit: str(x?.unit, 20),
    share: Number.isFinite(Number(x?.share)) ? Number(x.share) : null,
    source: str(x?.source, 200),
    url: str(x?.url, 400),
    is_estimate: x?.is_estimate === true,
    note: str(x?.note, 240),
  }));
}

/** 校验并规范化导入/内置数据集；只做结构清洗，不联网 */
export function normalizeDataset(raw, { fallbackId = 'imported' } = {}) {
  const errors = [];
  const warnings = [];
  let src = raw;
  if (typeof src === 'string') {
    try { src = JSON.parse(src); } catch { return { ok: false, errors: ['JSON 解析失败：文件不是合法 JSON'], warnings, dataset: null }; }
  }
  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    return { ok: false, errors: ['数据文件必须是 JSON 对象'], warnings, dataset: null };
  }
  if (src.schema !== SCHEMA) errors.push(`schema 必须是 ${SCHEMA}`);
  const m = src.meta && typeof src.meta === 'object' ? src.meta : {};
  const meta = {
    id: str(m.id, 40) || fallbackId,
    label: str(m.label, 80) || str(m.street, 40) || '导入数据集',
    kind: str(m.kind, 30) || 'imported',
    street: str(m.street, 40),
    city: str(m.city, 40),
    district: str(m.district, 40),
    center: normalizeLoc(m.center),
    center_source: str(m.center_source, 200),
    updated_at: str(m.updated_at, 40),
    year: yearOrNull(m.year),
    is_estimate: m.is_estimate === true,
    estimate_missing_population: m.estimate_missing_population === true,
    population_total_65plus: numOrNull(m.population_total_65plus),
    population_total_source: str(m.population_total_source, 240),
    proxy_equity_ratio: numOrNull(m.proxy_equity_ratio),
    proxy_equity_note: str(m.proxy_equity_note, 240),
    note: str(m.note, 400),
    missing_fields: Array.isArray(m.missing_fields) ? m.missing_fields.slice(0, 20).map((x) => str(x, 120)).filter(Boolean) : [],
    population_reference: normalizeRefList(m.population_reference),
    service_reference: normalizeRefList(m.service_reference),
  };
  if (!meta.street) errors.push('meta.street（街道名）不能为空');

  const communitiesRaw = Array.isArray(src.communities) ? src.communities.slice(0, MAX_COMMUNITIES + 1) : [];
  if (!Array.isArray(src.communities) || !communitiesRaw.length) errors.push('communities 必须是非空数组');
  if (communitiesRaw.length > MAX_COMMUNITIES) errors.push(`communities 最多 ${MAX_COMMUNITIES} 个`);
  const communities = [];
  const seenNames = new Set();
  communitiesRaw.slice(0, MAX_COMMUNITIES).forEach((c, i) => {
    if (!c || typeof c !== 'object') return;
    const name = str(c.name, 60);
    if (!name) { errors.push(`第 ${i + 1} 个社区缺少 name`); return; }
    if (seenNames.has(name)) { warnings.push(`社区重名「${name}」，已跳过重复项`); return; }
    seenNames.add(name);
    const points = Array.isArray(c.points) ? c.points.slice(0, MAX_POINTS_PER_COMMUNITY).map((p, k) => {
      if (!p || typeof p !== 'object') return null;
      const loc = normalizeLoc(p.loc ?? p.location);
      if (!loc) return null;
      return {
        id: str(p.id, 40) || null,
        name: str(p.name, 60) || `${name}采样点${k + 1}`,
        loc,
        elderly: numOrNull(p.elderly),
        households: numOrNull(p.households),
        equity_ratio: numOrNull(p.equity_ratio),
        is_estimate: typeof p.is_estimate === 'boolean' ? p.is_estimate : null,
        source: str(p.source, 160) || str(c.source, 160),
        year: yearOrNull(p.year) ?? yearOrNull(c.year),
      };
    }).filter(Boolean) : [];
    communities.push({
      name,
      elderly: numOrNull(c.elderly),
      households: numOrNull(c.households),
      equity_ratio: numOrNull(c.equity_ratio),
      boundary: normalizeBoundary(c.boundary),
      loc: normalizeLoc(c.loc ?? c.location),
      loc_source: str(c.loc_source, 160),
      proxy_weight: numOrNull(c.proxy_weight),
      proxy_weight_source: str(c.proxy_weight_source, 160),
      source: str(c.source, 160),
      year: yearOrNull(c.year),
      is_estimate: typeof c.is_estimate === 'boolean' ? c.is_estimate : null,
      note: str(c.note, 240),
      points,
    });
  });

  const normFacility = (f, idx, kind) => {
    if (!f || typeof f !== 'object') return null;
    const name = str(f.name, 80) || str(f.address, 80);
    if (!name) return null;
    let id = '';
    if (kind === 'candidate') {
      const tryId = str(f.id, 12);
      id = CAND_ID_RE.test(tryId) ? tryId : 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[idx] || `C${idx + 1}`;
    } else {
      id = str(f.id, 24) || `e${idx + 1}`;
    }
    const venueFields = kind === 'candidate' ? sanitizeCandidateEntry(f) : sanitizeExistingEntry(f);
    const verifyStatus = venueFields.verify_status || 'unverified';
    return {
      id,
      name,
      address: str(f.address, 120),
      loc: normalizeLoc(f.loc ?? f.location),
      loc_source: str(f.loc_source, 160),
      type: str(f.type, 40),
      community: kind === 'candidate' ? (str(f.community, 60) || null) : undefined,
      serves: Array.isArray(f.serves) ? f.serves.slice(0, 30).map((x) => str(x, 40)).filter(Boolean) : undefined,
      custom: kind === 'candidate' ? !!f.custom : undefined,
      source: str(f.source, 160),
      year: yearOrNull(f.year),
      verified: f.verified === true || verifyStatus !== 'unverified',
      note: str(f.note, 240),
      ...venueFields,
    };
  };

  const existingRaw = Array.isArray(src.existing) ? src.existing.slice(0, MAX_FACILITIES) : [];
  const existing = existingRaw.map((f, i) => normFacility(f, i, 'existing')).filter(Boolean);
  const candidatesRaw = Array.isArray(src.candidates) ? src.candidates.slice(0, 60) : [];
  const candidates = [];
  const candIds = new Set();
  candidatesRaw.forEach((f, i) => {
    const n = normFacility(f, i, 'candidate');
    if (!n) return;
    if (candIds.has(n.id)) return;
    candIds.add(n.id);
    candidates.push(n);
  });

  const subsidySrc = Array.isArray(src.subsidy) ? src.subsidy : (Array.isArray(m.subsidy) ? m.subsidy : []);
  const subsidy = subsidySrc.slice(0, 50).map((s) => ({
    item: str(s?.item, 80),
    standard: str(s?.standard, 240),
    scope: str(s?.scope, 80),
    year: yearOrNull(s?.year),
    source: str(s?.source, 200),
    url: str(s?.url, 400),
    is_estimate: s?.is_estimate === true,
    note: str(s?.note, 240),
  })).filter((s) => s.item || s.standard);

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    dataset: {
      schema: SCHEMA,
      meta,
      communities,
      existing,
      candidates,
      subsidy,
    },
  };
}

/** 列出 data/ 下的内置数据底座（schema=community-dataset/v1） */
export function listDatasets() {
  const out = [];
  if (!existsSync(DATA_DIR)) return out;
  for (const file of readdirSync(DATA_DIR)) {
    if (!file.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(readFileSync(join(DATA_DIR, file), 'utf8'));
      if (raw?.schema !== SCHEMA) continue;
      const norm = normalizeDataset(raw, { fallbackId: file.replace(/\.json$/, '') });
      if (!norm.ok) continue;
      const d = norm.dataset;
      const computedHint = d.communities.filter((c) => c.elderly !== null || c.households !== null || c.points.length).length;
      out.push({
        id: d.meta.id || file.replace(/\.json$/, ''),
        label: d.meta.label,
        street: d.meta.street,
        city: d.meta.city,
        district: d.meta.district,
        updated_at: d.meta.updated_at,
        kind: d.meta.kind,
        counts: {
          communities: d.communities.length,
          communities_with_population: computedHint,
          existing: d.existing.length,
          candidates: d.candidates.length,
          subsidy: d.subsidy.length,
          boundaries: d.communities.filter((c) => c.boundary).length,
        },
      });
    } catch { /* 忽略损坏文件 */ }
  }
  return out;
}

/** 按 id 读取内置数据集（只允许 data/ 下 schema 匹配的 JSON） */
export function loadDatasetById(id) {
  if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(String(id || ''))) throw new Error('dataset_id 非法');
  const file = join(DATA_DIR, `${id}.json`);
  if (!existsSync(file)) throw new Error(`未找到数据底座：${id}`);
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  if (raw?.schema !== SCHEMA) throw new Error(`数据文件 ${id}.json 的 schema 不是 ${SCHEMA}`);
  return raw;
}

/** 按最大余数法分配整数总量，保证分项合计 = total */
export function allocateByWeights(total, weights) {
  const ws = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 1));
  const sum = ws.reduce((a, b) => a + b, 0) || 1;
  const exact = ws.map((w) => (total * w) / sum);
  const base = exact.map((x) => Math.floor(x));
  let remain = total - base.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => ({ i, frac: x - base[i] })).sort((a, b) => b.frac - a.frac);
  for (let k = 0; k < order.length && remain > 0; k++, remain--) base[order[k].i]++;
  return base;
}

/* ---------- 缺坐标时的在线解析（实时模式，按 query 缓存） ---------- */
const resolveCache = new Map();
async function resolveByPlace(name, city) {
  const key = `place|${city}|${name}`;
  if (resolveCache.has(key)) return resolveCache.get(key);
  let loc = null, note = '';
  try {
    const r = await invoke('place_text', { keywords: name, city: city || '', citylimit: city ? 'true' : 'false', offset: 5 });
    const pois = r.data?.pois || r.data?.data?.pois || [];
    for (const p of pois) {
      const l = normalizeLoc(p.location);
      if (l) { loc = l; note = `高德 POI 定位：${p.name || name}（place_text）`; break; }
    }
  } catch { /* ignore */ }
  const res = loc ? { loc, loc_source: note } : null;
  resolveCache.set(key, res);
  return res;
}
async function resolveByGeocode(address, city) {
  const key = `geo|${city}|${address}`;
  if (resolveCache.has(key)) return resolveCache.get(key);
  let res = null;
  try {
    const r = await invoke('geocode', { address, city: city || '' });
    const g = (r.data?.geocodes || r.data?.data?.geocodes || [])[0];
    const l = g ? normalizeLoc(g.location) : null;
    if (l) res = { loc: l, loc_source: `高德地理编码：${g.formatted_address || address}（geocode）` };
  } catch { /* ignore */ }
  resolveCache.set(key, res);
  return res;
}
async function resolveFacility(f, { city, district, demoMode }) {
  if (f.loc) return;
  if (demoMode) return;
  let hit = null;
  if (f.address) {
    const full = f.address.startsWith(city) ? f.address : `${city || ''}${district || ''}${f.address}`;
    hit = await resolveByPlace(full, city) || await resolveByGeocode(full, city);
  }
  if (!hit) hit = await resolveByPlace(f.name, city);
  if (hit) { f.loc = hit.loc; f.loc_source = hit.loc_source; }
}

/**
 * 把规范化后的数据底座整理成 computeAudit 可用的数据集。
 * - 实时模式（!demoMode）解析缺失坐标；演示模式不联网，缺坐标进入待补清单；
 * - 社区人口优先级：points（带 elderly/households） > 单点坐标 + elderly > 单点坐标 + households
 *   > 显式允许的总量分摊（estimate_missing_population） > 待补；
 * - 没有候选点时，从参与计算的社区中心点自动生成最多 3 个，并明确标注为自动生成。
 */
export async function prepareDataset(dataset, { cfg, demoMode = false, street } = {}) {
  const meta = dataset.meta;
  const city = meta.city || cfg?.scope?.city || '';
  const district = meta.district || cfg?.scope?.district || '';
  const pending = [];
  const communityRows = [];
  const computed = [];

  // 1) 解析缺失坐标
  const existingResolved = [];
  const unresolvedExisting = [];
  for (const e of dataset.existing) {
    if (!e.loc) await resolveFacility(e, { city, district, demoMode });
    if (e.loc) existingResolved.push(e);
    else unresolvedExisting.push({ name: e.name, reason: demoMode ? '缺坐标（演示模式不联网解析）' : '地址解析失败，缺坐标' });
  }
  const communityLoc = new Map(dataset.communities.filter((c) => c.loc).map((c) => [c.name, c.loc]));
  for (const c of dataset.communities) {
    if (!c.loc && !c.points.length && !demoMode) {
      const hit = await resolveByPlace(c.name, city);
      if (hit) { c.loc = hit.loc; c.loc_source = hit.loc_source; communityLoc.set(c.name, c.loc); if (!c.points.length) c._autoLoc = true; }
    }
  }
  const candidatesResolved = [];
  for (const cd of dataset.candidates) {
    if (!cd.loc && !demoMode) await resolveFacility(cd, { city, district, demoMode });
    if (!cd.loc && cd.community && communityLoc.has(cd.community)) {
      cd.loc = communityLoc.get(cd.community);
      cd.loc_source = `使用所在社区「${cd.community}」定位点（待核对）`;
    }
    if (cd.loc) candidatesResolved.push(cd);
  }

  // 2) 社区人口估算：只有缺少人口、有坐标、且数据文件显式声明总量分摊时才做
  const total65 = Number(meta.population_total_65plus) > 0 ? Number(meta.population_total_65plus) : null;
  const allowAlloc = meta.estimate_missing_population === true && total65 != null;
  const allocTargets = [];
  for (const c of dataset.communities) {
    const hasPoints = c.points.length > 0;
    const hasOwnPop = c.elderly !== null || c.households !== null;
    if (!hasPoints && c.loc && !hasOwnPop && allowAlloc) allocTargets.push(c);
  }
  let allocated = new Map();
  if (allocTargets.length) {
    const weights = allocTargets.map((c) => (c.proxy_weight !== null && c.proxy_weight > 0 ? c.proxy_weight : 1));
    const values = allocateByWeights(total65, weights);
    allocated = new Map(allocTargets.map((c, i) => [c.name, values[i]]));
  }

  // 3) 组装社区与采样点
  const defaultEquity = Number.isFinite(Number(meta.proxy_equity_ratio)) ? Number(meta.proxy_equity_ratio) : null;
  for (const c of dataset.communities) {
    const pointsOut = [];
    const pushPoint = (p, idx) => {
      let P = null;
      let isEst = p.is_estimate === true;
      let src = p.source || c.source || '';
      let yr = p.year ?? c.year;
      if (p.elderly !== null && p.elderly !== undefined) {
        P = p.elderly;
      } else if (p.households !== null && p.households !== undefined) {
        P = estimateElderly(p.households, cfg);
        isEst = true;
      }
      if (P === null) return false;
      pointsOut.push({
        id: p.id || `c${communityRows.length + 1}p${idx + 1}`,
        name: p.name || c.name,
        loc: p.loc,
        elderly: P,
        equity_ratio: p.equity_ratio ?? c.equity_ratio ?? defaultEquity,
        is_estimate: isEst,
        source: src,
        year: yr,
      });
      return true;
    };

    if (c.points.length) {
      let okCount = 0;
      c.points.forEach((p, idx) => { if (pushPoint(p, idx)) okCount++; });
      if (okCount) {
        computed.push({ name: c.name, points: pointsOut, equity_ratio: c.equity_ratio ?? defaultEquity, matched: true, source: c.source });
        const anyEst = pointsOut.some((p) => p.is_estimate);
        communityRows.push({ name: c.name, status: anyEst ? 'computed-estimate' : 'computed-real', elderly: pointsOut.reduce((n, p) => n + p.elderly, 0), point_count: pointsOut.length, source: c.source, year: c.year, note: c.note });
      } else {
        pending.push({ name: c.name, reason: '采样点缺少坐标或老年人口/户数' });
        communityRows.push({ name: c.name, status: 'pending', elderly: null, point_count: 0, source: c.source, year: c.year, note: c.note });
      }
      continue;
    }

    if (!c.loc) {
      const reason = c._autoLoc ? '未能解析社区坐标' : '缺社区坐标（loc 或 points）';
      pending.push({ name: c.name, reason });
      communityRows.push({ name: c.name, status: 'pending', elderly: null, point_count: 0, source: c.source, year: c.year, note: c.note });
      continue;
    }

    // 单点：显式 elderly / households
    if (c.elderly !== null || c.households !== null) {
      const ok = pushPoint({
        id: `c${computed.length + 1}`,
        name: `${c.name}中心点`,
        loc: c.loc,
        elderly: c.elderly,
        households: c.households,
        equity_ratio: c.equity_ratio,
        is_estimate: c.is_estimate === true,
        source: c.source,
        year: c.year,
      }, 0);
      if (ok) {
        const p = pointsOut[0];
        computed.push({ name: c.name, points: pointsOut, equity_ratio: c.equity_ratio ?? defaultEquity, matched: true, source: c.source });
        communityRows.push({ name: c.name, status: p.is_estimate ? 'computed-estimate' : 'computed-real', elderly: p.elderly, point_count: 1, source: c.source, year: c.year, note: c.note });
      } else {
        pending.push({ name: c.name, reason: '老年人口/户数无效' });
        communityRows.push({ name: c.name, status: 'pending', elderly: null, point_count: 0, source: c.source, year: c.year, note: c.note });
      }
      continue;
    }

    // 单点：由街道公开总量按小区 POI 数量占比分摊（估算）
    if (allocated.has(c.name)) {
      const est = allocated.get(c.name);
      const srcText = `由街道公开 65 岁及以上老年人口 ${total65} 人（${meta.population_total_source || '数据底座 meta.population_total_source'}）按社区周边居民小区 POI 数量占比分摊（估算，非普查）`;
      pointsOut.push({
        id: `c${computed.length + 1}`,
        name: `${c.name}中心点`,
        loc: c.loc,
        elderly: est,
        equity_ratio: defaultEquity,
        is_estimate: true,
        source: srcText,
        year: meta.year ?? c.year,
      });
      computed.push({ name: c.name, points: pointsOut, equity_ratio: defaultEquity, matched: true, source: srcText });
      communityRows.push({ name: c.name, status: 'computed-estimate', elderly: est, point_count: 1, source: srcText, year: meta.year ?? c.year, note: c.note || '按社区周边居民小区 POI 数量分摊街道公开总量（估算）' });
      continue;
    }

    pending.push({ name: c.name, reason: '缺老年人口数字（elderly / households），需街道提供' });
    communityRows.push({ name: c.name, status: 'pending', elderly: null, point_count: 0, source: c.source, year: c.year, note: c.note });
  }

  // 4) 候选点：没有可用候选点时从参与计算的社区中心点自动生成（明确标自动生成）
  let candidatesOut = candidatesResolved.map((c) => {
    const vf = sanitizeCandidateEntry(c);
    return {
      id: c.id, name: c.name, loc: c.loc, community: c.community || null, custom: !!c.custom,
      address: c.address || '', source: c.source || '', year: c.year ?? null,
      verified: !!c.verified || vf.verify_status !== 'unverified', auto: false,
      ...vf,
    };
  });
  let autoCandidates = 0;
  if (!candidatesOut.length) {
    for (let i = 0; i < Math.min(3, computed.length); i++) {
      const c = computed[i];
      const pt = c.points[0];
      candidatesOut.push({
        id: 'ABC'[i], name: `${c.name}中心点（自动生成）`, loc: pt.loc, community: c.name, custom: false,
        address: '', source: '未提供候选点，由参与计算的社区中心点自动生成（场地条件待核实）', year: meta.year ?? null, verified: false, auto: true,
        ...sanitizeCandidateEntry({}),
      });
      autoCandidates++;
    }
  }

  // 5) 质量统计
  const computedPoints = computed.flatMap((c) => c.points);
  const estCount = computedPoints.filter((p) => p.is_estimate).length;
  const totalElderly = computedPoints.reduce((n, p) => n + p.elderly, 0);
  const quality = {
    communities_total: dataset.communities.length,
    communities_computed: computed.length,
    communities_pending: pending.length,
    community_elderly_real: computedPoints.filter((p) => !p.is_estimate).length,
    community_elderly_estimated: estCount,
    population_estimate_ratio: computedPoints.length ? +(estCount / computedPoints.length).toFixed(3) : 1,
    population_total: totalElderly,
    existing_total: dataset.existing.length,
    existing_resolved: existingResolved.length,
    existing_unresolved: unresolvedExisting.length,
    candidates_total: candidatesResolved.length,
    candidates_auto: autoCandidates,
    boundary_count: dataset.communities.filter((c) => c.boundary).length,
    subsidy_count: dataset.subsidy.length,
    pending,
    unresolved_existing: unresolvedExisting,
  };

  const label = meta.label || meta.street || street || '导入数据集';
  const ds = {
    meta: {
      street: meta.street || street || '未命名街道',
      city: city || cfg?.scope?.city || '',
      district: district || '',
      center: meta.center || null,
      radius: cfg?.scope?.search_radius_m ?? 1500,
      mode: demoMode ? 'demo' : 'live',
      source: label,
      is_estimate: true,
      year: meta.year || (meta.population_reference?.[0]?.year ?? new Date().getFullYear()),
      dataset_id: meta.id || null,
      dataset_label: label,
      dataset_kind: meta.kind || 'imported',
      dataset_cached: true,
      notes: [],
      formatted: `${city || ''}${district || ''}${meta.street || street || ''}`,
      geocode_level: '街道',
    },
    existing: existingResolved.map((e) => {
      const vf = sanitizeExistingEntry(e);
      return {
        id: e.id, name: e.name, loc: e.loc, address: e.address || '', type: e.type || '',
        source: e.source || '', year: e.year ?? null,
        verified: !!e.verified || vf.verify_status !== 'unverified', source_note: e.loc_source || '',
        ...vf,
      };
    }),
    candidates: candidatesOut,
    communities: computed,
    walkMatrix: {},
    is_estimate: true,
    dataset: {
      id: meta.id || null,
      label,
      kind: meta.kind || 'imported',
      street: meta.street || street || '',
      city: city || '',
      district: district || '',
      updated_at: meta.updated_at || '',
      year: meta.year ?? null,
      note: meta.note || '',
      center_source: meta.center_source || '',
      missing_fields: meta.missing_fields || [],
      population_reference: meta.population_reference || [],
      service_reference: meta.service_reference || [],
      subsidy: dataset.subsidy || [],
      quality,
      community_rows: communityRows,
      meta,
    },
  };
  // 是否所有社区都按同一个公平性占比（例如试点数据用街道统一代理值）：用于可信度说明
  const ratios = computed.flatMap((c) => c.points.map((p) => p.equity_ratio)).filter((x) => Number.isFinite(x));
  ds.meta.equity_uniform = ratios.length > 0 && ratios.every((x) => Math.abs(x - ratios[0]) < 1e-6);
  ds.meta.equity_uniform_value = ds.meta.equity_uniform ? ratios[0] : null;
  ds.meta.proxy_equity_note = meta.proxy_equity_note || '';
  return { ds, quality, pending, communityRows };
}
