/**
 * planOptimizer.js — 阶段 5（算法优化 2）：预算内挑最优补点组合（纯函数，可复算）
 *
 * 候选点最多 12 个，1–3 个点的组合一共 298 种，全部枚举：
 *   - 先看预算：组合内各候选点的改造投入之和 ≤ 预算（budget_capex）；
 *   - 再算效果：把全部需求分到「现有助餐点 + 组合里的候选点」，用 allocation.js 的按容量分配；
 *     新增服务老人 = 加入组合后容量内服务老人 − 不加候选点时容量内服务老人；
 *   - 同时给出「按距离新增覆盖老人」（不考虑容量，只在距离阈值内算）；
 *   - 排序：新增服务老人多 → 按距离新增覆盖多 → 月总成本低 → 改造投入低 → id 字典序（结果可复现）。
 *   - 输出前 topN 套与推荐套；预算内一套都没有时如实说明。
 */
import { allocateDemand, existingFacilities, candidateFacility } from './allocation.js';
import { facilityWalkMinutes } from './scoring.js';

const round2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;

function generateCombinations(n, maxK) {
  const out = [];
  const pick = [];
  const walk = (start, left) => {
    if (left === 0) { out.push([...pick]); return; }
    for (let i = start; i <= n - left; i++) {
      pick.push(i);
      walk(i + 1, left - 1);
      pick.pop();
    }
  };
  for (let k = 1; k <= Math.min(maxK, n); k++) walk(0, k);
  return out;
}

function candidateMonthlyCost(plan, servedDaily, assumptions) {
  const days = Math.max(1, Number(assumptions.days_per_month) || 30);
  const share = Math.max(0, Number(assumptions.delivery_share) || 0);
  const served = Math.max(0, Number(servedDaily) || 0);
  const monthlyMeals = round2(served * days);
  const deliveryDaily = round2(served * share);
  const deliveryMonthly = round2(deliveryDaily * days);
  const fixed = round2(Number(plan.monthly_rent) + Number(plan.labor_monthly) + Number(plan.utilities_monthly));
  const food = round2(Number(plan.food_cost_per_meal) * monthlyMeals);
  const delivery = round2(Number(plan.delivery_cost_per_meal) * deliveryMonthly);
  return {
    served_daily_meals: round2(served),
    served_monthly_meals: monthlyMeals,
    fixed,
    food,
    delivery,
    monthly_total: round2(fixed + food + delivery),
  };
}

/**
 * @param {object} args
 *   samples: computeAudit 的 samples（带 P、loc、reachable_now）
 *   existing: 数据底座/演示的现有助餐点（带 loc、seats）
 *   candidates: [{ id, name, loc, plan }]，plan 为 resolvePlan 的结果
 *   thresholdMin, cfg, walkMatrix, assumptions（成本假设生效值）, budgetCapex, maxPoints, topN
 */
export function optimizePlan({
  samples = [],
  existing = [],
  candidates = [],
  thresholdMin = 15,
  cfg,
  walkMatrix,
  assumptions,
  budgetCapex,
  maxPoints,
  topN,
}) {
  const T = Number(thresholdMin) || 15;
  const days = Math.max(1, Number(assumptions?.days_per_month) || 30);
  const din = Math.max(0, Number(assumptions?.dining_rate) || 0);
  const mpd = Math.max(0, Number(assumptions?.meals_per_person_per_day) || 0);
  const share = Math.max(0, Number(assumptions?.delivery_share) || 0);
  const optCfg = cfg?.cost?.optimizer || {};
  const kMax = Math.max(1, Math.min(3, Number(maxPoints ?? optCfg.max_points) || 3));
  const nTop = Math.max(1, Number(topN ?? optCfg.top_n) || 3);
  const defaultBudget = Number(optCfg.default_budget_capex) || 200000;
  const hasBudget = budgetCapex !== null && budgetCapex !== undefined && budgetCapex !== ''
    && Number.isFinite(Number(budgetCapex)) && Number(budgetCapex) >= 0;
  const budget = hasBudget ? Number(budgetCapex) : defaultBudget;

  const existingFacs = existingFacilities(existing, Number(assumptions?.seat_turns_per_day) || 3);
  const allocArgs = {
    samples, thresholdMin: T, cfg, walkMatrix,
    diningRate: din, mealsPerPersonPerDay: mpd, daysPerMonth: days,
  };

  const baseline = allocateDemand({ ...allocArgs, facilities: existingFacs });
  const baselineServedElderly = baseline.totals.served_elderly;
  const totalElderly = baseline.totals.elderly || 0;

  // 距离可达：每个候选点能覆盖哪些采样点；现状哪些采样点已被现有助餐点覆盖
  const existingReach = samples.map((s) => {
    if (s.reachable_now === true) return true;
    if (s.reachable_now === false) return false;
    return existingFacs.some((f) => facilityWalkMinutes(s, f, cfg, walkMatrix).minutes <= T);
  });
  const candMeta = candidates.map((c) => {
    const facility = candidateFacility(c, c.plan);
    const reachMask = samples.map((s) => facilityWalkMinutes(s, c, cfg, walkMatrix).minutes <= T);
    return { c, facility, reachMask };
  });

  const combos = generateCombinations(candMeta.length, kMax);
  const feasible = [];
  let feasibleCount = 0;
  const assumptionsSnapshot = {
    dining_rate: din,
    meals_per_person_per_day: mpd,
    days_per_month: days,
    delivery_share: share,
    seat_turns_per_day: Math.max(1, Number(assumptions?.seat_turns_per_day) || 3),
  };

  for (const idxs of combos) {
    const members = idxs.map((i) => candMeta[i]);
    const capexTotal = round2(members.reduce((s, m) => s + (Number(m.c.plan.capex) || 0), 0));
    if (capexTotal > budget + 1e-6) continue;
    feasibleCount++;

    const alloc = allocateDemand({
      ...allocArgs,
      facilities: [...existingFacs, ...members.map((m) => m.facility)],
    });

    // 按距离新增覆盖（不看容量）：现有未覆盖 & 组合里任一点可达的采样点老人数
    let distanceNewElderly = 0;
    for (let i = 0; i < samples.length; i++) {
      if (existingReach[i]) continue;
      if (members.some((m) => m.reachMask[i])) distanceNewElderly += Number(samples[i].P) || 0;
    }
    distanceNewElderly = round2(distanceNewElderly);

    const memberRows = members.map((m) => {
      const af = alloc.facilities.find((f) => f.id === m.c.id) || null;
      const servedDaily = af ? af.served_daily_meals : 0;
      const cost = candidateMonthlyCost(m.c.plan, servedDaily, assumptionsSnapshot);
      return {
        id: m.c.id,
        name: m.c.name,
        capex: round2(Number(m.c.plan.capex) || 0),
        served_elderly: af ? af.served_elderly : 0,
        ...cost,
      };
    });
    const monthlyFixed = round2(memberRows.reduce((s, r) => s + r.fixed, 0));
    const monthlyVariable = round2(memberRows.reduce((s, r) => s + r.food + r.delivery, 0));
    const monthlyTotal = round2(memberRows.reduce((s, r) => s + r.monthly_total, 0));
    const servedDelta = round2(Math.max(0, alloc.totals.served_elderly - baselineServedElderly));
    const servedCoverage = totalElderly > 0 ? Math.round((alloc.totals.served_elderly / totalElderly) * 10000) / 10000 : 0;

    feasible.push({
      ids: memberRows.map((r) => r.id),
      names: memberRows.map((r) => r.name),
      count: memberRows.length,
      capex_total: capexTotal,
      monthly_fixed: monthlyFixed,
      monthly_variable: monthlyVariable,
      monthly_total_cost: monthlyTotal,
      served_elderly: alloc.totals.served_elderly,
      served_daily_meals: alloc.totals.served_daily_meals,
      unmet_daily_meals: alloc.totals.unmet_daily_meals,
      served_coverage: servedCoverage,
      new_served_elderly: servedDelta,
      new_covered_distance_elderly: distanceNewElderly,
      capex_per_new_served: servedDelta > 0.5 ? round2(capexTotal / servedDelta) : null,
      monthly_per_new_served: servedDelta > 0.5 ? round2(monthlyTotal / servedDelta) : null,
      capex_per_distance_covered: distanceNewElderly > 0.5 ? round2(capexTotal / distanceNewElderly) : null,
      candidates: memberRows,
      _idxKey: idxs.join(','),
    });
  }

  feasible.sort((a, b) => (b.new_served_elderly - a.new_served_elderly)
    || (b.new_covered_distance_elderly - a.new_covered_distance_elderly)
    || (a.monthly_total_cost - b.monthly_total_cost)
    || (a.capex_total - b.capex_total)
    || a.ids.join('+').localeCompare(b.ids.join('+')));

  const schemes = feasible.slice(0, nTop);
  const recommended = schemes[0] || null;
  const notes = [...baseline.notes];
  if (!candidates.length) {
    notes.push('当前没有可参评的候选点，无法给出补点组合。');
  } else if (!recommended) {
    notes.push(`预算 ${budget} 元内没有可行组合（最低改造投入 ${round2(Math.min(...candidates.map((c) => Number(c.plan.capex) || 0)))} 元），请提高预算或调低候选点改造投入。`);
  } else if (recommended.new_served_elderly <= 0.5) {
    notes.push('现有助餐点（容量未知按不设上限）已能服务所有可达老人，候选点不会增加容量内服务人数；以下按距离新增覆盖与成本排序，若现有助餐点填了实际餐位数后再看可服务人数变化。');
  }
  if (budget === 0 && candidates.length && !recommended) {
    notes.push('当前预算为 0 元，若候选点改造投入为 0 仍可出现在组合里。');
  }

  return {
    budget_capex: budget,
    budget_is_default: !hasBudget,
    max_points: kMax,
    top_n: nTop,
    candidate_count: candMeta.length,
    combos_total: combos.length,
    combos_evaluated: feasibleCount,
    feasible_count: feasibleCount,
    assumptions: assumptionsSnapshot,
    baseline: {
      served_elderly: baseline.totals.served_elderly,
      served_daily_meals: baseline.totals.served_daily_meals,
      unmet_daily_meals: baseline.totals.unmet_daily_meals,
      served_coverage: totalElderly > 0 ? Math.round((baseline.totals.served_elderly / totalElderly) * 10000) / 10000 : 0,
      coverage_by_distance: totalElderly > 0 ? Math.round((samples.filter((s, i) => existingReach[i]).reduce((sum, s) => sum + (Number(s.P) || 0), 0) / totalElderly) * 10000) / 10000 : 0,
      existing_capacity_unknown: existingFacs.filter((f) => f.capacity_unknown).length,
    },
    schemes: schemes.map(({ _idxKey, ...rest }) => rest),
    recommended: recommended ? (({ _idxKey, ...rest }) => rest)(recommended) : null,
    notes,
  };
}
