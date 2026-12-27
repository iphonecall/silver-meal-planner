/**
 * resolve-pilot.mjs — 把公开数据底稿里的地址/社区名解析成高德坐标，并查询社区周边居民小区数量（人口分摊权重）
 * 用法：node scripts/resolve-pilot.mjs
 * 说明：坐标与小区 POI 数量都是高德地图查询结果（2026-12-27），会写回 data/pilot-wangjing.json 并标明来源；
 *       仅用于公开数据底稿初建，可重复运行（已解析的会先清空再重查）。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { invoke, parseLoc, hasWebKey } from '../src/tools/amap.js';
import { haversine } from '../src/calc/scoring.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const ENV_FILE = join(ROOT, '.env');
if (existsSync(ENV_FILE)) {
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
if (!hasWebKey()) {
  console.error('缺少 AMAP_WEB_KEY，无法解析坐标');
  process.exit(1);
}

const FILE = join(ROOT, 'data', 'pilot-wangjing.json');
const d = JSON.parse(readFileSync(FILE, 'utf8'));
const CENTER = d.meta.center;
const DATE = '2026-12-27';

const near = (loc, maxM = 3500) =>
  Array.isArray(loc) && loc.every(Number.isFinite) && haversine(loc, CENTER) <= maxM;

async function placeText(keywords, city = '北京市') {
  const r = await invoke('place_text', { keywords, city, citylimit: 'true', offset: 10 });
  return r.data?.pois || r.data?.data?.pois || [];
}
async function geocode(address, city = '北京市') {
  const r = await invoke('geocode', { address, city });
  const g = (r.data?.geocodes || r.data?.data?.geocodes || [])[0];
  if (!g) return null;
  const loc = parseLoc(g.location);
  return loc.every(Number.isFinite) && loc[0] !== 0 ? { loc, formatted: g.formatted_address || address } : null;
}
function pickPoi(pois, name) {
  const core = String(name || '').replace(/社区$/, '').replace(/驿站餐桌$|助餐点$|餐桌$|居委会$/, '');
  const candidates = pois
    .map((p) => ({ p, loc: parseLoc(p.location) }))
    .filter((x) => near(x.loc));
  if (core) {
    const named = candidates.find((x) => `${x.p.name || ''}${x.p.address || ''}`.includes(core));
    if (named) return named;
  }
  return candidates[0] || null;
}

let unresolved = 0;

// 1) 社区：名称 → 坐标；周边 600m 居民小区 POI 数量 → proxy_weight
for (const c of d.communities) {
  delete c.loc; delete c.loc_source; delete c.proxy_weight; delete c.proxy_weight_source;
  let hit = pickPoi(await placeText(c.name), c.name);
  if (!hit) hit = pickPoi(await placeText(`${c.name}居委会`), c.name);
  if (!hit) {
    const g = await geocode(`${d.meta.city}${d.meta.district}${c.name}`);
    if (g && near(g.loc)) hit = { p: { name: g.formatted }, loc: g.loc };
  }
  if (!hit) { unresolved++; console.log('!! 社区未定位:', c.name); continue; }
  c.loc = hit.loc.map((n) => +n.toFixed(6));
  c.loc_source = `高德地图 POI 定位：${hit.p.name || c.name}（place_text/geocode，${DATE}）`;
  try {
    const r = await invoke('place_around', { keywords: '居民小区', location: `${c.loc[0]},${c.loc[1]}`, radius: 600, offset: 1 });
    const dd = r.data?.data || r.data || {};
    const cnt = Number(dd.count ?? dd.pois?.length ?? 0) || 0;
    c.proxy_weight = cnt;
    c.proxy_weight_source = `高德周边搜索：社区定位点 600m 内“居民小区”POI 数量（${DATE}）`;
  } catch (e) {
    c.proxy_weight = 0;
    c.proxy_weight_source = '高德周边搜索失败，按 0 记（分摊时按 1 计）';
    console.log('!! 小区数量查询失败:', c.name, e.message);
  }
  console.log('社区', c.name, c.loc, '小区POI', c.proxy_weight);
}

// 2) 现有助餐点：地址 → 坐标
for (const e of d.existing) {
  delete e.loc; delete e.loc_source;
  let loc = null, src = '';
  try {
    const g = await geocode(e.address);
    if (g && near(g.loc, 4000)) { loc = g.loc; src = `高德地理编码：${g.formatted}（geocode，${DATE}）`; }
  } catch { /* try next */ }
  if (!loc) {
    const hit = pickPoi(await placeText(e.address), e.name);
    if (hit) { loc = hit.loc; src = `高德地图 POI 定位：${hit.p.name}（place_text，${DATE}）`; }
  }
  if (!loc) {
    const hit = pickPoi(await placeText(e.name), e.name);
    if (hit) { loc = hit.loc; src = `高德地图 POI 按名称定位：${hit.p.name}（place_text，${DATE}，待核对）`; }
  }
  if (!loc) { unresolved++; console.log('!! 助餐点未定位:', e.id, e.name, e.address); continue; }
  e.loc = loc.map((n) => +n.toFixed(6));
  e.loc_source = src;
  console.log('助餐点', e.id, e.name, e.loc);
}

// 3) 候选点：居委会名称 → 坐标（找不到则用所在社区定位点）
const commLoc = new Map(d.communities.map((c) => [c.name, c.loc]));
for (const cand of d.candidates) {
  delete cand.loc; delete cand.loc_source;
  let loc = null, src = '';
  const hit = pickPoi(await placeText(cand.name), cand.name);
  if (hit) { loc = hit.loc; src = `高德地图 POI 定位：${hit.p.name}（place_text，${DATE}）`; }
  if (!loc) {
    const g = await geocode(cand.address);
    if (g && near(g.loc)) { loc = g.loc; src = `高德地理编码：${g.formatted}（geocode，${DATE}）`; }
  }
  if (!loc && commLoc.get(cand.community)) {
    loc = commLoc.get(cand.community);
    src = `社区定位点（${cand.community}，${DATE}，居委会精确坐标待核对）`;
  }
  if (!loc) { unresolved++; console.log('!! 候选点未定位:', cand.id, cand.name); continue; }
  cand.loc = loc.map((n) => +n.toFixed(6));
  cand.loc_source = src;
  console.log('候选点', cand.id, cand.name, cand.loc);
}

d.meta.resolved_at = DATE;
d.meta.resolved_note = '社区、现有助餐点、候选点的坐标由高德地图 POI 搜索/地理编码解析并标明来源；社区周边居民小区 POI 数量仅作人口分摊权重（估算），不代表真实户数。';
writeFileSync(FILE, JSON.stringify(d, null, 2) + '\n', 'utf8');
console.log(`\n写回 ${FILE}；未定位 ${unresolved} 项；社区 ${d.communities.length} 个（已定位 ${d.communities.filter((c) => c.loc).length} 个），现有助餐点 ${d.existing.length} 个（已定位 ${d.existing.filter((e) => e.loc).length} 个），候选点 ${d.candidates.length} 个（已定位 ${d.candidates.filter((c) => c.loc).length} 个）`);
