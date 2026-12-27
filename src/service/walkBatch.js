/**
 * walkBatch.js — 精确模式步行路径批处理（阶段 2）
 *
 * 职责：
 *   - 枚举「全部采样点 × (现有助餐点 + 候选点)」点对；
 *   - 并发受限的 worker 池调用高德步行路径，支持中断（abort）、总超时、单对超时、额度/频率错误提前停止；
 *   - 结果写入按坐标缓存（data/walk-cache.json），重复运行/中断后再次运行直接命中缓存；
 *   - 任何未取到的点对不写入矩阵，由 computeAudit 退回直线距离×1.3 近似，并在报告里标出近似占比与停止原因。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { invoke } from '../tools/amap.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const WALK_CACHE_FILE = join(__dirname, '..', '..', 'data', 'walk-cache.json');
const CACHE_SCHEMA = 'walk-cache/v1';
export const QUOTA_STOP_RE = /10003|10004|10021|10041|10044|DAILY_QUERY|OVER_LIMIT|ACCESS_TOO_FREQUENT/i;

let defaultCache = null;

export function walkCacheKey(from, to) {
  const fmt = (p) => `${Number(p[0]).toFixed(5)},${Number(p[1]).toFixed(5)}`;
  return `${fmt(from)}|${fmt(to)}`;
}

export function loadWalkCache(file = WALK_CACHE_FILE) {
  if (file === WALK_CACHE_FILE && defaultCache) return defaultCache;
  const map = new Map();
  try {
    if (existsSync(file)) {
      const j = JSON.parse(readFileSync(file, 'utf8'));
      for (const [k, v] of Object.entries(j?.entries || {})) {
        const min = Number(v?.min);
        if (k && Number.isFinite(min) && min > 0) map.set(k, { min, ts: Number(v.ts) || 0 });
      }
    }
  } catch { /* 损坏的缓存文件按空缓存处理 */ }
  if (file === WALK_CACHE_FILE) defaultCache = map;
  return map;
}

export function saveWalkCache(cache, file = WALK_CACHE_FILE) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const entries = {};
    for (const [k, v] of cache.entries()) entries[k] = { min: v.min, ts: v.ts };
    writeFileSync(file, JSON.stringify({ schema: CACHE_SCHEMA, saved_at: new Date().toISOString(), entries }), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 仅测试用：清空模块级缓存引用 */
export function resetWalkCacheForTests() {
  defaultCache = null;
}

/**
 * 枚举全部点对
 * @returns {Array<{spId:string, fid:string, from:number[], to:number[], key:string}>}
 */
export function buildAllWalkPairs({ samplePoints = [], existing = [], candidates = [] } = {}) {
  const facilities = [];
  const seenFid = new Set();
  for (const f of [...existing, ...candidates]) {
    if (!f || !Array.isArray(f.loc) || f.loc.length < 2) continue;
    const id = f.id ?? f.name;
    if (!id || seenFid.has(id)) continue;
    seenFid.add(id);
    facilities.push({ id, loc: f.loc });
  }
  const pairs = [];
  for (const sp of samplePoints) {
    if (!sp || !Array.isArray(sp.loc) || sp.loc.length < 2) continue;
    const spId = sp.id ?? sp.name;
    if (spId === undefined || spId === null) continue;
    for (const f of facilities) {
      pairs.push({ spId, fid: f.id, from: sp.loc, to: f.loc, key: walkCacheKey(sp.loc, f.loc) });
    }
  }
  return pairs;
}

function withTimeout(promiseLike, ms) {
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), ms); });
  return Promise.race([Promise.resolve().then(() => promiseLike), timeout]).finally(() => clearTimeout(timer));
}

async function defaultWalk(item) {
  const r = await invoke('direction_walking', {
    origin: `${item.from[0]},${item.from[1]}`,
    destination: `${item.to[0]},${item.to[1]}`,
  });
  const paths = r.data?.route?.paths || r.data?.data?.route?.paths || [];
  const dur = Number(paths[0]?.duration || 0) / 60;
  if (!Number.isFinite(dur) || dur <= 0) throw new Error('NO_ROUTE');
  return dur;
}

/**
 * 并发受限地跑步行路径批处理
 * @param {object} opts
 * @param {Array} opts.pairs buildAllWalkPairs 的输出
 * @param {number} [opts.concurrency=3]
 * @param {number} [opts.timeoutMs=240000] 整批总超时
 * @param {number} [opts.perPairTimeoutMs=8000] 单对超时
 * @param {Function} [opts.invokeFn] 单对调用函数，返回分钟数（测试可注入）
 * @param {Function} [opts.shouldStop] 返回 true 时停止调度新点对（中断）
 * @param {Function} [opts.onProgress] 进度回调
 * @param {Map} [opts.cache] 坐标缓存（默认读 data/walk-cache.json）
 * @param {boolean} [opts.persist=true] 是否写回缓存文件
 * @returns {{matrix:object, progress:object, stopReason:string|null, cacheHits:number, called:number, failed:number, elapsed_ms:number}}
 */
export async function runWalkBatch({
  pairs = [],
  concurrency = 3,
  timeoutMs = 240000,
  perPairTimeoutMs = 8000,
  invokeFn = defaultWalk,
  shouldStop = () => false,
  onProgress = () => {},
  cache = null,
  persist = true,
} = {}) {
  const t0 = Date.now();
  const store = cache || loadWalkCache();
  const matrix = {};
  const byKey = new Map();
  for (const p of pairs) {
    if (!p?.key) continue;
    if (!byKey.has(p.key)) byKey.set(p.key, []);
    byKey.get(p.key).push(p);
  }
  const unique = [];
  for (const [key, list] of byKey.entries()) unique.push({ ...list[0], key, _list: list });

  const assign = (key, minutes) => {
    const rounded = +Number(minutes).toFixed(3);
    for (const p of byKey.get(key) || []) {
      matrix[p.spId] = matrix[p.spId] || {};
      matrix[p.spId][p.fid] = rounded;
    }
  };

  const misses = [];
  let cacheHits = 0;
  for (const item of unique) {
    const hit = store.get(item.key);
    if (hit && Number.isFinite(Number(hit.min)) && Number(hit.min) > 0) {
      assign(item.key, hit.min);
      cacheHits++;
    } else {
      misses.push(item);
    }
  }

  let called = 0;
  let failed = 0;
  let stopped = null;
  let next = 0;
  let consecutiveTimeouts = 0;
  let sinceFlush = 0;
  const total = unique.length;

  const snapshot = () => {
    const done = cacheHits + called + failed;
    return { total, done, real: cacheHits + called, cached: cacheHits, called, failed, remaining: Math.max(0, total - done) };
  };
  const emit = () => { try { onProgress(snapshot()); } catch { /* 回调异常不影响批处理 */ } };
  const flush = () => {
    if (persist) saveWalkCache(store);
  };
  const checkStop = () => {
    if (stopped) return stopped;
    if (shouldStop()) { stopped = 'aborted'; return stopped; }
    if (Date.now() - t0 > timeoutMs) { stopped = 'timeout'; return stopped; }
    return null;
  };

  emit();

  const workers = Math.max(1, Math.min(Number(concurrency) || 1, misses.length || 1));
  const worker = async () => {
    while (true) {
      if (checkStop()) break;
      const idx = next++;
      if (idx >= misses.length) break;
      const item = misses[idx];
      try {
        const minutes = await withTimeout(invokeFn(item), perPairTimeoutMs);
        if (Number.isFinite(minutes) && minutes > 0) {
          assign(item.key, minutes);
          store.set(item.key, { min: +Number(minutes).toFixed(3), ts: Date.now() });
          called++;
          consecutiveTimeouts = 0;
          if (++sinceFlush >= 5) { flush(); sinceFlush = 0; }
        } else {
          failed++;
        }
      } catch (e) {
        failed++;
        const msg = String(e?.message || e || '');
        if (QUOTA_STOP_RE.test(msg)) stopped = 'quota';
        else if (/timeout/i.test(msg)) {
          consecutiveTimeouts++;
          if (consecutiveTimeouts >= 3) stopped = 'timeout';
        }
      }
      emit();
    }
  };

  if (misses.length) await Promise.all(Array.from({ length: workers }, () => worker()));
  flush();
  const progress = snapshot();
  return {
    matrix,
    progress,
    stopReason: stopped,
    cacheHits,
    called,
    failed,
    elapsed_ms: Date.now() - t0,
  };
}
