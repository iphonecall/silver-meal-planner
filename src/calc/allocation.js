/**
 * allocation.js — 阶段 5（算法优化 1）：按容量把需求分到助餐点（纯函数，可复算）
 *
 * 规则（与页面/报告说明一致）：
 *   1) 每个采样点的老人按「就餐率 × 每人每天餐次」折成日需求餐数；
 *   2) 一个采样点的人在 15 分钟可达的点位里，按步行时间从近到远分；
 *      前一个点装满了（日供餐能力用完），多出来的顺延到下一个可达点；
 *      所有可达点都装不下，记为「未服务」；
 *   3) 可达点少的采样点先分，避免它的需求被可选点多的采样点抢光（同条件按老人数从多到少、id 排序，结果可复现）；
 *   4) 现有助餐点没填餐位数 → 容量未知，不设上限并标注；填了餐位数 → 容量 = 餐位数 × 餐位日翻台次数。
 *
 * 这里只做分配，不算钱；钱在 calc/cost.js 里按分到的餐数算。
 */
import { facilityWalkMinutes } from './scoring.js';

const EPS = 1e-9;
const round2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;

/** 把现有助餐点转成分配用的设施列表：餐位数未知 → capacity_daily = null（不设上限） */
export function existingFacilities(existing = [], seatTurnsPerDay = 3) {
  const out = [];
  for (const e of existing || []) {
    if (!e || !Array.isArray(e.loc) || e.loc.length < 2) continue;
    const seats = e.seats == null || e.seats === '' ? null : Number(e.seats);
    const finiteSeats = seats !== null && Number.isFinite(seats) && seats >= 0;
    out.push({
      id: e.id || e.name,
      name: e.name || e.id || '现有助餐点',
      kind: 'existing',
      loc: e.loc,
      capacity_daily: finiteSeats ? round2(seats * seatTurnsPerDay) : null,
      capacity_unknown: !finiteSeats,
      capacity_source: finiteSeats ? `餐位数 ${seats} × 日翻台 ${seatTurnsPerDay}` : '餐位数未填，按未知不设上限',
    });
  }
  return out;
}

/** 把候选点转成分配用的设施（容量 = 日供餐能力；改造投入等不参与分配） */
export function candidateFacility(c, plan) {
  const cap = Number(plan?.daily_capacity);
  return {
    id: c.id || c.name,
    name: c.name || c.id || '候选点',
    kind: 'candidate',
    loc: c.loc,
    capacity_daily: Number.isFinite(cap) && cap >= 0 ? round2(cap) : 0,
    capacity_unknown: false,
    capacity_source: '候选点日供餐能力',
  };
}

/**
 * 按容量分配需求。
 * @param {object} args
 *   samples: [{id,name,community,loc,P,reachable_now?}]（computeAudit 的 samples 可直接传）
 *   facilities: [{id,name,kind,loc,capacity_daily|null,capacity_unknown?}]（现有 + 候选）
 *   thresholdMin: 步行阈值（分钟）
 *   cfg, walkMatrix
 *   diningRate, mealsPerPersonPerDay, daysPerMonth
 */
export function allocateDemand({
  samples = [],
  facilities = [],
  thresholdMin = 15,
  cfg,
  walkMatrix,
  diningRate = 0.3,
  mealsPerPersonPerDay = 1,
  daysPerMonth = 30,
}) {
  const din = Math.max(0, Number(diningRate) || 0);
  const mpd = Math.max(0, Number(mealsPerPersonPerDay) || 0);
  const days = Math.max(1, Number(daysPerMonth) || 30);
  const T = Number(thresholdMin) || 15;

  const facs = facilities.filter((f) => f && Array.isArray(f.loc) && f.loc.length >= 2).map((f, i) => {
    const cap = f.capacity_daily == null || f.capacity_unknown === true ? null : Number(f.capacity_daily);
    const finiteCap = cap !== null && Number.isFinite(cap) && cap >= 0;
    return {
      ...f,
      _idx: i,
      capacity_daily: finiteCap ? round2(cap) : null,
      capacity_unknown: !finiteCap,
      _remaining: finiteCap ? cap : Infinity,
      served_daily_meals: 0,
      served_elderly: 0,
      reachable_elderly: 0,
      reachable_daily_meals: 0,
      _assigned_elderly_raw: 0,
    };
  });

  const notes = [];
  const unknownCapExisting = facs.filter((f) => f.kind === 'existing' && f.capacity_unknown).length;
  if (unknownCapExisting > 0) {
    notes.push(`现有助餐点有 ${unknownCapExisting} 个未填餐位数，容量按未知（不设上限）参与分配，结果偏乐观；在页面「核查」填入实际餐位数后更准。`);
  }

  const totalElderly = samples.reduce((s, x) => s + (Number(x.P) || 0), 0);
  const totalDemandDaily = round2(samples.reduce((s, x) => s + ((Number(x.P) || 0) * din * mpd), 0));

  // 先算每个采样点的可达点（按步行时间从近到远；同时间现有优先、id 排序，保证可复现）
  const prepared = samples.map((s, si) => {
    const demandRaw = (Number(s.P) || 0) * din * mpd;
    const reach = [];
    for (const f of facs) {
      const w = facilityWalkMinutes(s, f, cfg, walkMatrix);
      if (w.minutes <= T) {
        f.reachable_elderly += Number(s.P) || 0;
        f.reachable_daily_meals += demandRaw;
        reach.push({ f, minutes: w.minutes, source: w.source });
      }
    }
    reach.sort((a, b) => (a.minutes - b.minutes)
      || ((a.f.kind === 'existing' ? 0 : 1) - (b.f.kind === 'existing' ? 0 : 1))
      || String(a.f.id).localeCompare(String(b.f.id)));
    return { s, si, demandRaw, reach };
  });

  // 可达点少的采样点先分；同条件老人多的先分；再按 id 排序
  prepared.sort((a, b) => (a.reach.length - b.reach.length)
    || ((Number(b.s.P) || 0) - (Number(a.s.P) || 0))
    || String(a.s.id ?? a.s.name).localeCompare(String(b.s.id ?? b.s.name)));

  const sampleRows = new Map();
  let servedTotalDaily = 0;
  let unmetTotalDaily = 0;

  for (const item of prepared) {
    const { s, demandRaw, reach } = item;
    let remaining = demandRaw;
    const assignments = [];
    if (demandRaw > EPS) {
      for (const edge of reach) {
        if (remaining <= EPS) break;
        const f = edge.f;
        if (f._remaining <= EPS) continue;
        const give = Math.min(remaining, f._remaining);
        if (give <= EPS) continue;
        f._remaining -= give;
        f.served_daily_meals += give;
        const elderlyShare = (Number(s.P) || 0) * (give / demandRaw);
        f._assigned_elderly_raw += elderlyShare;
        remaining -= give;
        assignments.push({
          facility_id: f.id,
          facility_name: f.name,
          facility_kind: f.kind,
          walk_minutes: round2(edge.minutes),
          walk_source: edge.source,
          daily_meals: round2(give),
        });
      }
    }
    const served = demandRaw - Math.max(0, remaining);
    const unmet = Math.max(0, remaining);
    servedTotalDaily += served;
    unmetTotalDaily += unmet;
    sampleRows.set(item.si, {
      id: s.id ?? s.name,
      name: s.name || s.id || '',
      community: s.community || null,
      elderly: Number(s.P) || 0,
      demand_daily_meals: round2(demandRaw),
      served_daily_meals: round2(served),
      unmet_daily_meals: round2(unmet),
      assignments,
    });
  }

  const facilityRows = facs.map((f) => {
    const servedDaily = round2(f.served_daily_meals);
    return {
      id: f.id,
      name: f.name,
      kind: f.kind,
      capacity_daily: f.capacity_daily,
      capacity_unknown: f.capacity_unknown,
      capacity_source: f.capacity_source || '',
      reachable_elderly: round2(f.reachable_elderly),
      reachable_daily_meals: round2(f.reachable_daily_meals),
      served_elderly: round2(f._assigned_elderly_raw),
      served_daily_meals: servedDaily,
      served_monthly_meals: round2(servedDaily * days),
      utilization: f.capacity_daily && f.capacity_daily > 0 ? round2(servedDaily / f.capacity_daily) : (f.capacity_daily === 0 ? 0 : null),
    };
  });

  const servedElderly = round2(facilityRows.reduce((s, f) => s + f.served_elderly, 0));
  const servedDailyAll = round2(facilityRows.reduce((s, f) => s + f.served_daily_meals, 0));
  if (unmetTotalDaily > 0.5) {
    notes.push(`有 ${round2(unmetTotalDaily)} 份/天需求在所有可达点都装不下（未服务），可提高供餐能力、增加助餐点或调整就餐率假设。`);
  }

  return {
    threshold_min: T,
    dining_rate: din,
    meals_per_person_per_day: mpd,
    days_per_month: days,
    totals: {
      elderly: round2(totalElderly),
      demand_daily_meals: totalDemandDaily,
      served_daily_meals: servedDailyAll,
      served_monthly_meals: round2(servedDailyAll * days),
      served_elderly: servedElderly,
      unmet_daily_meals: round2(unmetTotalDaily),
      unmet_elderly: round2(Math.max(0, totalElderly - servedElderly)),
      coverage_by_demand: totalDemandDaily > 0 ? Math.round((servedDailyAll / totalDemandDaily) * 10000) / 10000 : 0,
    },
    facilities: facilityRows,
    samples: Array.from({ length: samples.length }, (_, i) => sampleRows.get(i)).filter(Boolean),
    notes,
  };
}
