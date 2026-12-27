/**
 * scoring.js — 纯函数：覆盖率 / 可达率 / 公平性 / 重叠惩罚 / 综合分 / Δ / 缺口
 * 口径与 11-ai-build-spec.md §4.3 完全一致，任何一处改动都要同步测试。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const CONFIG_PATH = join(__dirname, '..', '..', 'config', 'audit.config.json');

export function loadConfig() {
  return JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
}

/** Haversine 直线距离（米） */
export function haversine(a, b) {
  const R = 6371000;
  const [lon1, lat1] = a, [lon2, lat2] = b;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** 采样点估算老人数 P_s = 户数 × 户均人口(2.4) × 老龄化率(0.25) —— 估算，不是普查 */
export function estimateElderly(households, cfg) {
  const perHousehold = cfg?.population?.avg_household_size ?? 2.4;
  const agingRate = cfg?.population?.aging_rate ?? 0.25;
  return Math.round(households * perHousehold * agingRate);
}

/** 权重归一化 w' = w / Σw */
export function normalizeWeights(w) {
  const keys = ['covered_elderly', 'reach_rate_15min', 'equity', 'overlap_penalty'];
  const sum = keys.reduce((s, k) => s + (Number(w[k]) || 0), 0) || 1;
  return Object.fromEntries(keys.map((k) => [k, (Number(w[k]) || 0) / sum]));
}

/** min-max 归一化（候选点之间）；全等时返回 0.5 避免除零 */
export function minMax(arr) {
  const min = Math.min(...arr), max = Math.max(...arr);
  if (max === min) return arr.map(() => 0.5);
  return arr.map((v) => (v - min) / (max - min));
}

/**
 * 可达判定：
 * - 若传入 walkMatrix（真实/近似的步行分钟矩阵，s×f），直接取分钟 ≤ threshold；
 * - 否则用直线距离 / 速度 × 绕行系数 近似（标「近似」）。
 */
export function walkMinutes(from, to, cfg) {
  const speed = cfg?.scope?.walk_speed_m_per_min ?? 72;
  return (haversine(from, to) * 1.3) / speed;
}

/** 采样点在 walkMatrix 里的键：支持采样点对象（带 id）或直接传 id/name */
function sampleKey(s) {
  return typeof s === 'string' ? s : (s.id ?? s.name);
}

/**
 * 单个采样点 s 到单个设施 f 的步行分钟数：
 * - walkMatrix 里有这对 (s.id, f.id) → 用真实步行时间，source='real'
 * - 否则退回 直线距离 × 1.3 / 速度，source='approx'
 */
export function facilityWalkMinutes(s, f, cfg, walkMatrix) {
  const hit = walkMatrix?.[sampleKey(s)]?.[f.id];
  if (typeof hit === 'number' && Number.isFinite(hit) && hit > 0) {
    return { minutes: hit, source: 'real' };
  }
  return { minutes: walkMinutes(s.loc, f.loc, cfg), source: 'approx' };
}

/** 计算某设施集合（现有助餐点）到达每个采样点 s 的最短步行分钟，并返回来源 */
export function minWalkInfo(s, facilities, cfg, walkMatrix, stats) {
  let best = Infinity;
  let bestSource = facilities.length ? 'approx' : 'none';
  for (const f of facilities) {
    const r = facilityWalkMinutes(s, f, cfg, walkMatrix);
    if (stats) {
      stats.existing_lookups++;
      if (r.source === 'real') stats.existing_real_lookups++;
    }
    if (r.minutes < best) { best = r.minutes; bestSource = r.source; }
  }
  if (stats) {
    stats.samples_total++;
    if (bestSource === 'real') stats.samples_with_real++;
  }
  return { minutes: best, source: bestSource };
}

/** 兼容旧调用：只返回分钟数 */
export function minWalkToSet(s, facilities, cfg, walkMatrix, stats) {
  return minWalkInfo(s, facilities, cfg, walkMatrix, stats).minutes;
}

/**
 * 单阈值结果摘要 —— 用于 15 分钟 vs 10 分钟并排对比（同一份数据与权重，只改阈值重算）
 */
export function summarizeForThreshold(r, T) {
  const top = r.candidates?.[0];
  const gaps = r.gap_list.filter((g) => !g.reachable);
  return {
    threshold_min: T,
    coverage: r.coverage,
    covered_elderly: r.covered_now,
    total_elderly: r.total_elderly,
    gap_communities: gaps.length,
    gap_names: gaps.map((g) => g.community),
    top1: top ? { id: top.id, name: top.name, score: top.metrics.score, delta_elderly: top.delta_vs_baseline.covered_elderly } : null,
    joint: r.joint ? {
      count: r.joint.count,
      candidate_ids: r.joint.candidate_ids,
      baseline_coverage: r.joint.baseline_coverage,
      after_coverage: r.joint.after_coverage,
      delta_pp: r.joint.delta_pp,
      delta_elderly: r.joint.delta_elderly,
    } : null,
    ranking: r.candidates.map((c) => c.id),
  };
}

/**
 * 主计算函数。
 * @param {object} args { communities: [{name, points:[{name,loc,households,is_estimate}], equity_ratio}],
 *                        existing: [{id,name,loc}], candidates: [{id,name,loc}],
 *                        weights, threshold_min, gap_threshold_ratio, cfg, walkMatrix }
 * @returns report 里 candidate / coverage / gap_list 等字段
 */
export function computeAudit({
  communities,
  existing,
  candidates,
  weights: rawWeights,
  threshold_min: T,
  gap_threshold_ratio: GAP,
  cfg,
  walkMatrix,
}) {
  const w = normalizeWeights(rawWeights || cfg.weights);

  // ---- 展平采样点（每个小区/采样点一条）----
  const samples = [];
  for (const c of communities) {
    for (const p of c.points || []) {
      const hasElderly = typeof p.elderly === 'number' && Number.isFinite(p.elderly);
      samples.push({
        id: p.id ?? p.name,
        community: c.name,
        name: p.name,
        loc: p.loc,
        P: hasElderly ? p.elderly : estimateElderly(p.households || 0, cfg),
        equity_ratio: p.equity_ratio ?? c.equity_ratio ?? 0.15,
        is_estimate: p.is_estimate !== false,
        matched: c.matched !== false,
        source: p.source || c.source || '',
        year: p.year ?? c.year ?? null,
      });
    }
  }
  const totalElderly = samples.reduce((s, x) => s + x.P, 0);

  // 步行判定来源统计：真实高德步行路径 vs 直线近似
  const walkStats = { samples_total: 0, samples_with_real: 0, existing_lookups: 0, existing_real_lookups: 0, candidate_lookups: 0, candidate_real_lookups: 0 };

  // ---- 现状：每个采样点是否在阈值内可达任一现有助餐点 ----
  for (const s of samples) {
    const mi = minWalkInfo(s, existing, cfg, walkMatrix, walkStats);
    s.dist_min = mi.minutes;
    s.dist_source = mi.source;
    s.reachable_now = s.dist_min <= T;
  }
  const coveredNow = samples.filter((s) => s.reachable_now).reduce((s, x) => s + x.P, 0);
  const coverage_now = totalElderly ? coveredNow / totalElderly : 0;

  // ---- 逐社区覆盖与缺口 ----
  const gap_list = communities.map((c) => {
    const ps = samples.filter((s) => s.community === c.name);
    const tot = ps.reduce((s, x) => s + x.P, 0);
    const cov = ps.filter((s) => s.reachable_now).reduce((s, x) => s + x.P, 0);
    const ratio = tot ? cov / tot : 0;
    const is_gap = ratio < GAP;
    let priority = null;
    if (is_gap) {
      const highEquity = (c.equity_ratio ?? 0) >= 0.2;
      priority = ratio === 0 && highEquity ? 'P0' : highEquity ? 'P0' : ratio < 0.3 ? 'P1' : 'P2';
    }
    return {
      community: c.name,
      coverage: +ratio.toFixed(4),
      existing_canteen: ps.some((s) => s.reachable_now),
      reachable: ratio >= GAP,
      reason: is_gap
        ? ratio === 0
          ? '社区内采样点均超过步行阈值，无现有助餐点覆盖'
          : `覆盖率 ${(ratio * 100).toFixed(0)}% 低于阈值 ${(GAP * 100).toFixed(0)}%`
        : null,
      priority,
      // 以下为阶段 1 新增：来源与是否匹配到真实社区（未导入社区数据时 live 采样点逐点成行，matched=false）
      matched: c.matched !== false,
      data_source: ps[0]?.source || c.source || '',
      point_count: ps.length,
      population_is_estimate: ps.length ? ps.every((x) => x.is_estimate) : true,
      elderly: Math.round(tot),
    };
  });

  // ---- 候选点评分 ----
  const candReachMasks = [];
  const candMetrics = candidates.map((cd) => {
    // 候选点同样优先用真实步行矩阵（若该对在抽样里），否则直线近似
    const dist = samples.map((s) => {
      const r = facilityWalkMinutes(s, cd, cfg, walkMatrix);
      walkStats.candidate_lookups++;
      if (r.source === 'real') walkStats.candidate_real_lookups++;
      return r.minutes;
    });
    const reach = dist.map((d) => d <= T);
    const reachMask = reach;
    candReachMasks.push(reachMask);
    const Ecover = samples.reduce((s, x, i) => s + (reachMask[i] ? x.P : 0), 0);
    // 公平性：该候选点 15 分钟圈内「特殊困难老年人估算数」占「全街道特殊困难老年人」的比例
    //   （回答：最需要的人，有多少被这个候选点覆盖 → 越高的候选点越该优先）
    const eqAll = samples.reduce((s, x) => s + x.P * x.equity_ratio, 0) || 1;
    const eqNum = samples.reduce((s, x, i) => s + (reachMask[i] ? x.P * x.equity_ratio : 0), 0);
    const equity = eqNum / eqAll;
    // 可达率：可达采样点老人 ÷ 全街道老人
    const reach_rate = totalElderly ? Ecover / totalElderly : 0;
    // 重叠惩罚：候选点可达的人里，有多少「已经被现有助餐点覆盖」
    const overlap = Ecover ? samples.reduce((s, x, i) => s + (reachMask[i] && x.reachable_now ? x.P : 0), 0) / Ecover : 0;
    // Δ：加入候选点后新覆盖的人（可达且此前不可达）
    const delta = samples.reduce((s, x, i) => s + (reachMask[i] && !x.reachable_now ? x.P : 0), 0);
    return { ...cd, Ecover, reach_rate, equity, overlap, delta };
  });

  // min-max 归一化（候选点之间）；全等时 minMax 返回 0.5
  const normE = minMax(candMetrics.map((c) => c.Ecover));
  const normR = minMax(candMetrics.map((c) => c.reach_rate));
  const normEq = minMax(candMetrics.map((c) => c.equity));
  const normOv = minMax(candMetrics.map((c) => c.overlap));

  const scored = candMetrics.map((c, i) => {
    // 「越需要越该优先」的三项 + 重叠惩罚（四者都先 min-max 到 0..1，再按归一化权重加权）
    const parts = {
      covered_elderly: +(w.covered_elderly * normE[i]).toFixed(4),
      reach_rate_15min: +(w.reach_rate_15min * normR[i]).toFixed(4),
      equity: +(w.equity * normEq[i]).toFixed(4),
      overlap_penalty: +(w.overlap_penalty * normOv[i]).toFixed(4),
    };
    const raw = parts.covered_elderly + parts.reach_rate_15min + parts.equity - parts.overlap_penalty;
    const score = +raw.toFixed(4);
    return {
      id: c.id,
      name: c.name,
      loc: c.loc,
      community: c.community ?? null,
      custom: !!c.custom,
      address: c.address || '',
      metrics: {
        covered_elderly: Math.round(c.Ecover),
        reach_rate: +c.reach_rate.toFixed(4),
        equity: +c.equity.toFixed(4),
        overlap: +c.overlap.toFixed(4),
        score,
        parts,
        norm: { covered_elderly: +normE[i].toFixed(4), reach_rate: +normR[i].toFixed(4), equity: +normEq[i].toFixed(4), overlap: +normOv[i].toFixed(4) },
      },
      delta_vs_baseline: { covered_elderly: Math.round(c.delta), reach_rate_pp: +((c.delta / (totalElderly || 1)) * 100).toFixed(2) },
      rank: 0, // 稍后填
      data_missing: false,
    };
  });

  // 排序（score 降序；同分按 delta 降序）
  scored.sort((a, b) => b.metrics.score - a.metrics.score || b.delta_vs_baseline.covered_elderly - a.delta_vs_baseline.covered_elderly);
  scored.forEach((c, i) => (c.rank = i + 1));

  // 联合补点：当前候选点同时加入后的覆盖率（并集可达，避免重复计算重叠）
  const jointReach = samples.map((s, i) => s.reachable_now || candReachMasks.some((mask) => mask[i]));
  const jointCovered = samples.reduce((sum, s, i) => sum + (jointReach[i] ? s.P : 0), 0);
  const jointCoverage = totalElderly ? jointCovered / totalElderly : 0;
  const joint = scored.length
    ? {
        count: scored.length,
        candidate_ids: scored.map((c) => c.id),
        baseline_coverage: +coverage_now.toFixed(4),
        after_coverage: +jointCoverage.toFixed(4),
        covered_elderly: Math.round(jointCovered),
        delta_elderly: Math.round(jointCovered - coveredNow),
        delta_pp: +((jointCoverage - coverage_now) * 100).toFixed(2),
      }
    : null;

  // 若全部 Δ 相同（例如候选点都覆盖不了任何新老人）→ 排名并列提示
  const matrixPairs = walkMatrix
    ? Object.values(walkMatrix).reduce((n, row) => n + Object.keys(row || {}).length, 0)
    : 0;
  const lookupsTotal = walkStats.existing_lookups + walkStats.candidate_lookups;
  const lookupsReal = walkStats.existing_real_lookups + walkStats.candidate_real_lookups;
  const approxRatio = lookupsTotal ? +((lookupsTotal - lookupsReal) / lookupsTotal).toFixed(3) : 1;
  const samplingNote = !matrixPairs
    ? '全部为直线距离×1.3近似（非真实路网）；结论为估算'
    : approxRatio === 0
      ? '全部可达判定使用真实步行路径（精确模式）'
      : approxRatio < 0.1
        ? `绝大多数可达判定使用真实步行路径（近似占比 ${(approxRatio * 100).toFixed(1)}%，≤10%）`
        : '真实步行只覆盖部分点对，其余用直线×1.3近似；结论为估算';
  return {
    weights_normalized: w,
    samples,
    total_elderly: totalElderly,
    covered_now: Math.round(coveredNow),
    coverage: +coverage_now.toFixed(4),
    gap_list,
    candidates: scored,
    joint,
    sampling: {
      pairs_max: cfg?.scope?.walk_sampling_pairs_max ?? 10,
      pairs_used: matrixPairs,
      lookups_total: lookupsTotal,
      lookups_real: lookupsReal,
      approx_ratio: approxRatio,
      samples_total: samples.length,
      samples_with_real: walkStats.samples_with_real,
      note: samplingNote,
    },
  };
}