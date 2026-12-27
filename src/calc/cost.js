/**
 * cost.js — 阶段 4：成本 / 餐位 / 配送 / 补贴测算（纯函数，可复算）
 *
 * 全部参数默认值来自 config/audit.config.json 的 cost.defaults（示例参数，不是真实报价），
 * 页面可逐项修改并保存到场地台账；本模块不做任何网络或文件读写。
 *
 * 公式口径（写进报告 cost.formulas）：
 *   日需求餐数 = round(覆盖老人数 × 就餐率 × 每人每天餐次)
 *   月需求餐数 = 日需求餐数 × 月运营天数
 *   一次性投入 = 改造投入
 *   月固定成本 = 月租 + 人工 + 水电
 *   月变动成本 = 食材单价 × 月需求餐数 + 配送单价 × 月配送餐数
 *   月运营成本 = 月固定成本 + 月变动成本
 *   每餐成本 = 月运营成本 ÷ 月需求餐数
 *   盈亏平衡补贴（元/餐）= max(0, (月运营成本 − 售价 × 月需求餐数) ÷ 月需求餐数)
 *   每新增覆盖老人月成本 = 月运营成本 ÷ 新增覆盖老人数（新增为 0 时不适用）
 *   供餐能力缺口 = 日需求餐数 − 日供餐能力（正数为缺口，负数为余量）
 *   餐位缺口 = 堂食日需求餐数 − 餐位数 × 餐位日翻台次数（正数为缺口）
 */
export const PLAN_KEYS = [
  'capex', 'monthly_rent', 'labor_monthly', 'utilities_monthly',
  'food_cost_per_meal', 'delivery_cost_per_meal', 'seats', 'daily_capacity', 'meal_price',
];
export const ASSUMPTION_KEYS = [
  'dining_rate', 'meals_per_person_per_day', 'days_per_month', 'delivery_share', 'seat_turns_per_day', 'subsidy_per_meal',
];
const PLAN_LABELS = {
  capex: '改造投入（元）',
  monthly_rent: '月租（元/月）',
  labor_monthly: '人工（元/月）',
  utilities_monthly: '水电（元/月）',
  food_cost_per_meal: '食材（元/餐）',
  delivery_cost_per_meal: '配送费（元/餐）',
  seats: '餐位数（个）',
  daily_capacity: '日供餐能力（份/天）',
  meal_price: '售价（元/餐）',
};
const ASSUMPTION_LABELS = {
  dining_rate: '就餐率假设',
  meals_per_person_per_day: '每人每天餐次',
  days_per_month: '月运营天数',
  delivery_share: '配送比例',
  seat_turns_per_day: '餐位日翻台次数',
  subsidy_per_meal: '补贴标准（元/餐）',
};
export const PLAN_LABEL_MAP = PLAN_LABELS;
export const ASSUMPTION_LABEL_MAP = ASSUMPTION_LABELS;

const round2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;
const round4 = (x) => Math.round((Number(x) + Number.EPSILON) * 10000) / 10000;

function rangeOf(key, cfg) {
  const r = cfg?.cost?.ranges?.[key];
  if (Array.isArray(r) && r.length === 2 && r.every(Number.isFinite)) return r;
  return [0, 1e12];
}

/** 只保留数值合法且在范围内的键（用于请求 / 台账补丁；不抛错） */
export function sanitizeNumericPatch(raw, keys, cfg) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of keys) {
    if (!(key in raw)) continue;
    const v = raw[key];
    if (v === null || v === undefined || v === '') continue;
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    const [min, max] = rangeOf(key, cfg);
    if (n < min || n > max) continue;
    out[key] = key === 'seats' || key === 'days_per_month' || key === 'meals_per_person_per_day' || key === 'seat_turns_per_day'
      ? Math.round(n)
      : n;
  }
  return out;
}

export function sanitizePlanPatch(raw, cfg) {
  return sanitizeNumericPatch(raw, PLAN_KEYS, cfg);
}

export function sanitizeAssumptionsPatch(raw, cfg) {
  return sanitizeNumericPatch(raw, ASSUMPTION_KEYS, cfg);
}

export function configCostDefaults(cfg) {
  const d = cfg?.cost?.defaults || {};
  const out = {};
  for (const key of [...ASSUMPTION_KEYS, ...PLAN_KEYS]) {
    const v = Number(d[key]);
    out[key] = Number.isFinite(v) ? v : (key === 'meals_per_person_per_day' || key === 'seat_turns_per_day' || key === 'days_per_month' ? 1 : 0);
  }
  return out;
}

/** 合并假设参数：config 默认 < 台账保存 < 本次请求覆盖；返回生效值与每个键的来源 */
export function resolveAssumptions(cfg, { ledger = null, request = null } = {}) {
  const defaults = configCostDefaults(cfg);
  const values = {};
  const sources = {};
  for (const key of ASSUMPTION_KEYS) {
    values[key] = defaults[key];
    sources[key] = 'config_default';
  }
  const lPatch = sanitizeAssumptionsPatch(ledger, cfg);
  for (const [k, v] of Object.entries(lPatch)) { values[k] = v; sources[k] = 'ledger_saved'; }
  const rPatch = sanitizeAssumptionsPatch(request, cfg);
  for (const [k, v] of Object.entries(rPatch)) { values[k] = v; sources[k] = 'request_override'; }
  return { values, sources };
}

/** 合并单个候选点/运营方案的成本参数：config 默认 < 数据集 / 台账录入值 */
export function resolvePlan(cfg, input = null) {
  const defaults = configCostDefaults(cfg);
  const plan = {};
  const sources = {};
  for (const key of PLAN_KEYS) {
    plan[key] = defaults[key];
    sources[key] = 'config_default';
  }
  const patch = sanitizePlanPatch(input, cfg);
  for (const [k, v] of Object.entries(patch)) { plan[k] = v; sources[k] = 'ledger_or_dataset'; }
  return { plan, sources };
}

/**
 * 单个候选点/运营方案的成本测算。
 * @param {object} args
 *   planInput: 候选点台账里的成本字段（缺省用 config 默认）
 *   assumptions: resolveAssumptions().values 或直接对象（含缺失时回退 config 默认）
 *   coveredElderly: 候选点阈值内覆盖老人数（需求基数）
 *   newCoveredElderly: 候选点新增覆盖老人数（单位成本分母）
 */
export function computeCandidateCost({ planInput = null, assumptions = null, coveredElderly = 0, newCoveredElderly = 0, cfg, servedDailyMeals = null }) {
  const { plan, sources: planSources } = resolvePlan(cfg, planInput);
  const aDefault = configCostDefaults(cfg);
  const aValues = {};
  for (const key of ASSUMPTION_KEYS) {
    const raw = assumptions && Number.isFinite(Number(assumptions[key])) ? Number(assumptions[key]) : aDefault[key];
    const [min, max] = rangeOf(key, cfg);
    aValues[key] = Math.min(max, Math.max(min, raw));
  }
  const {
    dining_rate, meals_per_person_per_day, days_per_month, delivery_share, seat_turns_per_day, subsidy_per_meal,
  } = aValues;
  const covered = Math.max(0, Number(coveredElderly) || 0);
  const newCovered = Math.max(0, Number(newCoveredElderly) || 0);

  // 需求餐数：无容量分配时按覆盖老人数估；有分配结果时成本按实际分到的餐数算，同时保留按距离的理论需求
  const theoreticalDaily = Math.round(covered * dining_rate * meals_per_person_per_day);
  const theoreticalMonthly = theoreticalDaily * days_per_month;
  const hasServed = servedDailyMeals !== null && servedDailyMeals !== undefined && Number.isFinite(Number(servedDailyMeals));
  const dailyMeals = hasServed ? round2(Math.max(0, Number(servedDailyMeals))) : theoreticalDaily;
  const monthlyMeals = hasServed ? round2(dailyMeals * days_per_month) : theoreticalMonthly;
  const deliveryDailyMeals = hasServed ? round2(dailyMeals * delivery_share) : Math.round(dailyMeals * delivery_share);
  const deliveryMonthlyMeals = hasServed ? round2(deliveryDailyMeals * days_per_month) : deliveryDailyMeals * days_per_month;
  const dineInDailyMeals = hasServed ? round2(dailyMeals - deliveryDailyMeals) : dailyMeals - deliveryDailyMeals;

  // 成本
  const rent = round2(plan.monthly_rent);
  const labor = round2(plan.labor_monthly);
  const utilities = round2(plan.utilities_monthly);
  const fixed = round2(rent + labor + utilities);
  const food = round2(plan.food_cost_per_meal * monthlyMeals);
  const deliveryCost = round2(plan.delivery_cost_per_meal * deliveryMonthlyMeals);
  const variable = round2(food + deliveryCost);
  const monthlyTotal = round2(fixed + variable);
  const selfpayRevenue = round2(plan.meal_price * monthlyMeals);
  const subsidyMonthly = round2(subsidy_per_meal * monthlyMeals);
  const net = round2(selfpayRevenue + subsidyMonthly - monthlyTotal);
  const subsidyGapMonthly = round2(monthlyTotal - selfpayRevenue - subsidyMonthly);

  // 单位成本与盈亏平衡
  const costPerMeal = monthlyMeals > 0 ? round2(monthlyTotal / monthlyMeals) : null;
  const variableCostPerMeal = monthlyMeals > 0 ? round2(variable / monthlyMeals) : null;
  const breakEvenRaw = monthlyMeals > 0 ? Math.max(0, (monthlyTotal - selfpayRevenue) / monthlyMeals) : null;
  const breakEvenSubsidy = breakEvenRaw === null ? null : round2(breakEvenRaw);
  const subsidyGapPerMeal = breakEvenSubsidy === null ? null : round2(breakEvenSubsidy - subsidy_per_meal);
  const capexPerNew = newCovered > 0 ? round2(plan.capex / newCovered) : null;
  const monthlyPerNew = newCovered > 0 ? round2(monthlyTotal / newCovered) : null;
  const monthlyPerCovered = covered > 0 ? round2(monthlyTotal / covered) : null;

  // 餐位与供餐能力
  const seatCapacityDaily = round2(plan.seats * seat_turns_per_day);
  const theoreticalDineInDaily = Math.max(0, theoreticalDaily - Math.round(theoreticalDaily * delivery_share));
  const capacityGapDaily = dailyMeals - plan.daily_capacity;
  const seatGapDaily = dineInDailyMeals - seatCapacityDaily;
  const theoreticalGapDaily = theoreticalDaily - plan.daily_capacity;
  const theoreticalSeatGapDaily = theoreticalDineInDaily - seatCapacityDaily;
  const capacityUtilization = plan.daily_capacity > 0 ? round4(dailyMeals / plan.daily_capacity) : null;
  const fitsDailyCapacity = dailyMeals <= plan.daily_capacity;
  const fitsSeats = dineInDailyMeals <= seatCapacityDaily;
  const fitsCapacity = fitsDailyCapacity && fitsSeats;
  const fitsTheoreticalDaily = theoreticalDaily <= plan.daily_capacity;
  const fitsTheoreticalSeats = theoreticalDineInDaily <= seatCapacityDaily;
  const fitsTheoreticalCapacity = fitsTheoreticalDaily && fitsTheoreticalSeats;

  const notes = [];
  if (dailyMeals === 0) {
    notes.push(hasServed && theoreticalDaily > 0
      ? '按容量分配后该候选点没有分到需求（附近现有助餐点更近或该点日供餐能力为 0），成本只计已配置的月固定支出。'
      : '按当前覆盖老人数与就餐率，日需求餐数为 0（成本仍按配置的改造投入与月固定支出列出）。');
  }
  if (newCovered === 0) notes.push('该候选点没有新增覆盖老人，每新增覆盖老人成本不适用；可参考月总成本或每覆盖老人月成本。');
  if (hasServed && theoreticalDaily > dailyMeals + 0.5) {
    notes.push(`按距离可覆盖需求 ${theoreticalDaily} 份/天，容量内实际分到 ${dailyMeals} 份/天，其余 ${round2(theoreticalDaily - dailyMeals)} 份/天超出该点能力（由其他可达点承接或记为未服务）。`);
  }
  if (theoreticalGapDaily > 0) {
    notes.push(`按距离需求 ${theoreticalDaily} 份/天超过日供餐能力 ${plan.daily_capacity} 份/天（缺 ${round2(theoreticalGapDaily)} 份/天），需扩容或调整配送/供餐安排。`);
  }
  if (theoreticalSeatGapDaily > 0) {
    notes.push(`按距离堂食需求 ${theoreticalDineInDaily} 份/天超过餐位日接待能力 ${seatCapacityDaily} 人次/天（缺 ${round2(theoreticalSeatGapDaily)} 人次/天），需增加餐位或提高翻台/外带比例。`);
  }
  if (!fitsCapacity && !theoreticalGapDaily && !theoreticalSeatGapDaily) {
    if (!fitsDailyCapacity) notes.push(`日需求餐数超过日供餐能力 ${capacityGapDaily} 份/天，需扩容或调整配送/供餐安排。`);
    if (!fitsSeats) notes.push(`堂食需求超过餐位日接待能力 ${round2(-seatGapDaily)} 人次/天，需增加餐位或提高翻台/外带比例。`);
  }

  return {
    plan,
    plan_sources: planSources,
    assumptions: { ...aValues },
    demand: {
      mode: hasServed ? 'allocated' : 'theoretical',
      covered_elderly: covered,
      new_covered_elderly: newCovered,
      dining_rate,
      meals_per_person_per_day,
      days_per_month,
      daily_meals: dailyMeals,
      monthly_meals: monthlyMeals,
      theoretical_daily_meals: theoreticalDaily,
      theoretical_monthly_meals: theoreticalMonthly,
      served_daily_meals: hasServed ? dailyMeals : null,
      served_monthly_meals: hasServed ? monthlyMeals : null,
      dine_in_daily_meals: dineInDailyMeals,
      delivery_daily_meals: deliveryDailyMeals,
      delivery_monthly_meals: deliveryMonthlyMeals,
    },
    capex: round2(plan.capex),
    monthly: {
      rent,
      labor,
      utilities,
      fixed,
      food,
      delivery: deliveryCost,
      variable,
      total: monthlyTotal,
      selfpay_revenue: selfpayRevenue,
      subsidy: subsidyMonthly,
      net,
      subsidy_gap: subsidyGapMonthly,
    },
    per_meal: {
      total_cost: costPerMeal,
      variable_cost: variableCostPerMeal,
      meal_price: round2(plan.meal_price),
      current_subsidy: round2(subsidy_per_meal),
      break_even_subsidy: breakEvenSubsidy,
      subsidy_gap: subsidyGapPerMeal,
    },
    per_elderly: {
      capex_per_new: capexPerNew,
      monthly_per_new: monthlyPerNew,
      monthly_per_covered: monthlyPerCovered,
    },
    capacity: {
      seats: plan.seats,
      seat_turns_per_day,
      seat_capacity_daily: seatCapacityDaily,
      daily_capacity: plan.daily_capacity,
      daily_meals_needed: dailyMeals,
      capacity_gap_daily: capacityGapDaily,
      seat_gap_daily: seatGapDaily,
      capacity_utilization: capacityUtilization,
      fits_daily_capacity: fitsDailyCapacity,
      fits_seats: fitsSeats,
      fits_capacity: fitsCapacity,
      theoretical_daily_meals: theoreticalDaily,
      theoretical_dine_in_daily_meals: theoreticalDineInDaily,
      theoretical_gap_daily: theoreticalGapDaily,
      theoretical_seat_gap_daily: theoreticalSeatGapDaily,
      fits_theoretical_daily_capacity: fitsTheoreticalDaily,
      fits_theoretical_seats: fitsTheoreticalSeats,
      fits_theoretical_capacity: fitsTheoreticalCapacity,
    },
    delivery: {
      share: delivery_share,
      daily_meals: deliveryDailyMeals,
      monthly_meals: deliveryMonthlyMeals,
      cost_per_meal: round2(plan.delivery_cost_per_meal),
      monthly_cost: deliveryCost,
    },
    notes,
  };
}

/** 报告里写清的公式说明（复算用） */
export function costFormulas() {
  return {
    daily_meals: 'round(覆盖老人数 × 就餐率 × 每人每天餐次)（按距离可覆盖的理论日需求）',
    allocated_demand: '有容量分配时：成本用的日需求 = 该候选点按「最近可达优先、装满顺延、都装不下记未服务」分到的餐数（见逐候选 allocation）；未分到需求时只计固定成本',
    monthly_meals: '生效日需求餐数 × 月运营天数',
    monthly_fixed: '月租 + 人工 + 水电',
    monthly_variable: '食材单价 × 月需求餐数 + 配送单价 × 月配送餐数',
    monthly_total: '月固定成本 + 月变动成本',
    cost_per_meal: '月运营成本 ÷ 月需求餐数',
    break_even_subsidy: 'max(0, (月运营成本 − 售价 × 月需求餐数) ÷ 月需求餐数)',
    subsidy_gap: '盈亏平衡补贴 − 当前补贴标准（正数为补贴缺口，负数为结余）',
    cost_per_new_elderly_monthly: '月运营成本 ÷ 新增覆盖老人数（新增为 0 时不适用）',
    capacity_gap: '日需求餐数 − 日供餐能力（正数为缺口，负数为余量）',
    seat_gap: '堂食日需求餐数 − 餐位数 × 餐位日翻台次数（正数为缺口）',
    delivery: '配送日餐数 = round(日需求餐数 × 配送比例)；配送月成本 = 配送单价 × 月配送餐数',
  };
}
