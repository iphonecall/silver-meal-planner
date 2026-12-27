/**
 * advice.js —— 「上会建议与风险提示」生成（3 条建议 + 2 条风险）
 *
 * 红线：
 *   1. 所有数字来自代码算出的报告 facts，模板与大模型都不得新增数字；
 *   2. 大模型只负责把已算事实组织成上会语言，输出必须通过 JSON 结构校验 + 数字白名单校验；
 *   3. 任一校验失败或大模型不可用 → 退回规则模板，报告里如实标注 by / note，不伪造 AI 输出。
 */
import { callLlm } from './client.js';

const pct1 = (x) => (Number(x || 0) * 100).toFixed(1) + '%';

export function extractNumbers(text) {
  return String(text ?? '').match(/\d+(?:\.\d+)?/g) || [];
}

/** 校验建议/风险里的每个数字都出现在允许集合里（按数值比较，忽略 4 与 4.0 的写法差异） */
export function validateAdviceNumbers(advice, allowedNumbers) {
  const allowed = new Set((allowedNumbers || []).map((x) => String(Number(x))));
  const bad = [];
  const scan = (text) => {
    for (const n of extractNumbers(text)) {
      if (!allowed.has(String(Number(n)))) bad.push(n);
    }
  };
  for (const s of advice?.suggestions || []) scan(`${s.title || ''} ${s.text || ''}`);
  for (const r of advice?.risks || []) scan(typeof r === 'string' ? r : r.text || '');
  return [...new Set(bad)];
}

function findOtherThreshold(facts) {
  const rows = (facts.compare || []).filter((row) => row.threshold_min !== facts.threshold_min);
  return rows.sort((a, b) => a.threshold_min - b.threshold_min)[0] || null;
}

/** 规则模板：完全由已算数字拼出，不依赖网络 */
export function templateAdvice(facts) {
  const T = facts.threshold_min;
  const cands = facts.candidates || [];
  const top = cands[0];
  const second = cands[1];
  const cov = pct1(facts.coverage);
  const cr = facts.credibility || {};
  const popIsEstimate = !(Number(cr.population_estimate_ratio ?? 1) <= 0.5);
  const popWord = popIsEstimate ? '估算老人' : '老人';

  // ① 补点顺序
  const suggestions = [];
  if (top) {
    const after = Math.min(1, facts.coverage + (top.delta_elderly || 0) / (facts.total_elderly || 1));
    const secondTxt = second
      ? `；排第 2 的是 ${second.id}·${second.name}（综合分 ${Number(second.score ?? 0).toFixed(3)}，新增覆盖 +${second.delta_elderly} 位${popWord}）`
      : '';
    suggestions.push({
      title: '补点顺序',
      text: `首选 ${top.id}·${top.name}：单独补点新增覆盖 ${top.delta_elderly} 位${popWord}，覆盖率从 ${cov} 升到 ${pct1(after)}${secondTxt}。`,
    });
  } else {
    suggestions.push({ title: '补点顺序', text: '当前没有可评分的候选点，请先在地图上补充候选点，再生成补点建议。' });
  }

  // ② 联合方案 + 阈值对比
  const j = facts.joint;
  let s2 = '';
  if (j && j.count) {
    const ids = j.ids || j.candidate_ids || [];
    s2 = j.count > 1
      ? `已选 ${j.count} 个候选点（${ids.join(' + ')}）同时补点，覆盖率从 ${pct1(j.baseline_coverage)} 升到 ${pct1(j.after_coverage)}（+${Number(j.delta_pp).toFixed(1)} 个百分点，新覆盖 ${j.delta_elderly} 位${popWord}）。`
      : `本次只参评 ${ids[0]} 一个候选点，覆盖率从 ${pct1(j.baseline_coverage)} 升到 ${pct1(j.after_coverage)}（+${Number(j.delta_pp).toFixed(1)} 个百分点）。`;
  }
  const other = findOtherThreshold(facts);
  if (other) {
    const topTxt = other.top1 ? `，首选为 ${other.top1.id}·${other.top1.name}（+${other.top1.delta_elderly} 位${popWord}）` : '';
    s2 += `${s2 ? ' ' : ''}若按 ${other.threshold_min} 分钟标准，现状覆盖率 ${pct1(other.coverage)}、缺口社区 ${other.gap_communities} 个${topTxt}。`;
  }
  if (!s2) s2 = '当前没有可对比的阈值档位，报告已给出当前阈值下的覆盖率与缺口。';
  const pl = facts.plan;
  if (pl && pl.recommended) {
    s2 += ` 预算 ${pl.budget_capex} 元内推荐组合 ${pl.recommended.ids.join(' + ')}：改造投入合计 ${pl.recommended.capex_total} 元，按容量分配后新增覆盖 ${pl.recommended.new_covered_distance_elderly} 位${popWord}、容量内新增服务 ${pl.recommended.new_served_elderly} 位。`;
  } else if (pl && pl.candidate_count > 0) {
    s2 += ` 预算 ${pl.budget_capex} 元内没有可行组合，请提高预算或调低候选点改造投入。`;
  }
  suggestions.push({ title: '联合方案与阈值', text: s2 });

  // ③ 实施核验
  const gapCount = facts.gap_communities || 0;
  const gapNames = (facts.gap_names || []).slice(0, 3).join('、');
  const walkReal = cr.walk_pairs_real ?? 0;
  const walkPlanned = cr.walk_pairs_planned ?? 0;
  const approx = pct1(cr.walk_approx_ratio ?? 1);
  const s3 = gapCount
    ? `实施顺序：先到 ${gapCount} 个缺口社区${gapNames ? `（${gapNames}${gapCount > 3 ? ' 等' : ''}）` : ''}核对现有助餐点营业状态与老人就餐需求，再对候选点场地、权属和运营条件做踏勘；本报告步行真实抽样 ${walkReal}/${walkPlanned} 对，直线近似占 ${approx}，落地方案前建议按实际路线复走一遍。`
    : `当前 ${T} 分钟阈值下没有缺口社区；仍建议核对现有助餐点营业状态，并对候选点场地、权属和运营条件做踏勘。本报告步行真实抽样 ${walkReal}/${walkPlanned} 对，直线近似占 ${approx}。`;
  suggestions.push({ title: '实施核验', text: s3 });

  // ④ 两条风险
  const risks = [];
  if (facts.mode !== 'live') {
    risks.push({
      level: 'data',
      text: facts.mode === 'demo-fallback'
        ? `实时取数失败，当前显示演示数据；其中的老人数、步行时间与点位不代表「${facts.street}」的实际情况。`
        : '当前为演示模式；老人数、步行时间与点位以数据底座/演示估算为准，步行未调用真实路网，不能作为资金测算依据。',
    });
  } else {
    risks.push({
      level: 'data',
      text: `老人数与公平性占比${popIsEstimate ? '均为代理估算' : '部分为估算'}（估算占比 ${pct1(cr.population_estimate_ratio ?? 1)}），步行判定中直线近似占 ${approx}；结论适合排序与方向判断，不宜直接用于资金测算。`,
    });
  }
  const vs = facts.venue;
  let riskDelivery;
  if (vs && (Number(vs.candidates_total) > 0 || Number(vs.existing_total) > 0)) {
    const cT = Number(vs.candidates_total || 0);
    const cUn = Number(vs.candidates_unverified || 0);
    const eT = Number(vs.existing_total || 0);
    const eUn = Number(vs.existing_unverified || 0);
    const bits = [];
    if (cT > 0) {
      bits.push(cUn > 0
        ? `候选点场地面积、权属、租金、无障碍与消防条件有 ${cUn}/${cT} 个未核实`
        : '候选点场地已核实，仍需复核权属与合同条件');
    }
    if (eT > 0) {
      bits.push(eUn > 0
        ? `现有助餐点有 ${eUn}/${eT} 个营业状态待电话或实地确认`
        : '现有助餐点营业状态已核实');
    }
    riskDelivery = `${bits.join('，')}；成本测算使用示例参数（就餐率、租金、人工、食材、配送费、售价等），需按当地报价与补贴政策核实后再上会。`;
  } else {
    riskDelivery = '候选点仅核对到名称与坐标，场地权属、租金、无障碍与消防条件尚未核实；现有助餐点营业状态来自公开 POI，需逐点电话或实地确认后再上会。';
  }
  risks.push({ level: 'delivery', text: riskDelivery });

  return { suggestions, risks };
}

/** 给大模型的所见事实（全部是已算好的展示值，不含坐标与长地址） */
export function buildLlmFacts(facts) {
  const cr = facts.credibility || {};
  const other = findOtherThreshold(facts);
  const top = (facts.candidates || [])[0];
  const popEst = !(Number(cr.population_estimate_ratio ?? 1) <= 0.5);
  const popSuffix = popEst ? '（估算）' : '';
  const topAfterCoverage = top
    ? Math.min(1, Number(facts.coverage || 0) + Number(top.delta_elderly || 0) / (Number(facts.total_elderly) || 1))
    : null;
  return {
    street: facts.street,
    data_mode: facts.mode === 'live' ? '实时/数据底座数据（POI 与社区数据，老人数见估算标记）' : '演示或未切实时（估算，仅用于预演，不代表所输地点）',
    threshold_min: `${facts.threshold_min} 分钟`,
    coverage: pct1(facts.coverage),
    top1_after_coverage: topAfterCoverage == null ? null : pct1(topAfterCoverage),
    covered_elderly: `${facts.covered_elderly} 位${popSuffix}`,
    total_elderly: `${facts.total_elderly} 位${popSuffix}`,
    gap_communities: `${facts.gap_communities} 个`,
    gap_names: (facts.gap_names || []).slice(0, 5),
    candidate_count: String((facts.candidates || []).length),
    candidates: (facts.candidates || []).map((c) => ({
      id: c.id,
      name: c.name,
      rank: String(c.rank),
      score: Number(c.score ?? 0).toFixed(3),
      delta_elderly: `+${c.delta_elderly} 位${popSuffix}`,
      ...(c.verify_label ? { venue_verify: c.verify_label } : {}),
      ...(c.cost_per_meal != null ? {
        estimated_cost_per_meal: `${c.cost_per_meal} 元/餐`,
        estimated_break_even_subsidy: `${c.break_even_subsidy} 元/餐`,
        estimated_monthly_total: `${c.monthly_total_cost} 元/月`,
      } : {}),
    })),
    venue: facts.venue ? {
      candidates_total: String(facts.venue.candidates_total ?? 0),
      candidates_unverified: String(facts.venue.candidates_unverified ?? 0),
      existing_total: String(facts.venue.existing_total ?? 0),
      existing_unverified: String(facts.venue.existing_unverified ?? 0),
      only_verified: facts.venue.only_verified ? '已开启（仅已核实且无障碍/消防通过参与排序）' : '未开启',
    } : null,
    cost_assumptions: facts.cost ? {
      dining_rate: pct1(facts.cost.assumptions?.dining_rate ?? 0),
      meals_per_person_per_day: `${facts.cost.assumptions?.meals_per_person_per_day ?? 0} 餐`,
      days_per_month: `${facts.cost.assumptions?.days_per_month ?? 0} 天`,
      subsidy_per_meal: `${facts.cost.subsidy_per_meal ?? 0} 元/餐`,
      note: '示例参数，估算值，需按当地政策与报价核实',
    } : null,
    plan: facts.plan ? {
      budget_capex: `${facts.plan.budget_capex} 元`,
      budget_is_default: facts.plan.budget_is_default ? '是（配置默认值）' : '否（页面输入）',
      candidate_count: String(facts.plan.candidate_count),
      combos_total: String(facts.plan.combos_total),
      feasible_count: String(facts.plan.feasible_count),
      baseline_served_elderly: `${facts.plan.baseline?.served_elderly ?? 0} 位${popSuffix}`,
      recommended_ids: facts.plan.recommended?.ids || [],
      recommended_capex_total: facts.plan.recommended ? `${facts.plan.recommended.capex_total} 元` : null,
      recommended_monthly_total: facts.plan.recommended ? `${facts.plan.recommended.monthly_total_cost} 元/月` : null,
      recommended_new_served_elderly: facts.plan.recommended ? `${facts.plan.recommended.new_served_elderly} 位${popSuffix}` : null,
      recommended_new_covered_elderly: facts.plan.recommended ? `${facts.plan.recommended.new_covered_distance_elderly} 位${popSuffix}` : null,
    } : null,
    joint: facts.joint ? {
      count: String(facts.joint.count),
      ids: facts.joint.ids || facts.joint.candidate_ids || [],
      baseline_coverage: pct1(facts.joint.baseline_coverage),
      after_coverage: pct1(facts.joint.after_coverage),
      delta_pp: `+${Number(facts.joint.delta_pp).toFixed(1)} 个百分点`,
      delta_elderly: `${facts.joint.delta_elderly} 位${popSuffix}`,
    } : null,
    other_threshold: other ? {
      threshold_min: `${other.threshold_min} 分钟`,
      coverage: pct1(other.coverage),
      gap_communities: `${other.gap_communities} 个`,
      top1: other.top1 ? { id: other.top1.id, name: other.top1.name, delta_elderly: `+${other.top1.delta_elderly} 位${popSuffix}` } : null,
    } : null,
    credibility: {
      existing_count: String(cr.existing_count ?? 0),
      sampling_count: String(cr.sampling_count ?? 0),
      walk_real_pairs: `${cr.walk_pairs_real ?? 0} 对`,
      walk_planned_pairs: `${cr.walk_pairs_planned ?? 0} 对`,
      walk_approx_ratio: pct1(cr.walk_approx_ratio ?? 1),
      population_estimate_ratio: pct1(cr.population_estimate_ratio ?? 1),
    },
  };
}

function parseAdviceJson(text) {
  let t = String(text || '').trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let obj;
  try { obj = JSON.parse(t.slice(start, end + 1)); } catch { return null; }
  const clean = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
  const suggestions = Array.isArray(obj.suggestions)
    ? obj.suggestions.map((s) => ({ title: clean(s?.title, 16) || '建议', text: clean(s?.text, 160) })).filter((s) => s.text.length >= 12)
    : [];
  const risks = Array.isArray(obj.risks)
    ? obj.risks.map((r) => {
        const raw = typeof r === 'string' ? r : r?.text;
        const level = (typeof r === 'object' && (r?.level === 'delivery' || r?.level === 'data')) ? r.level : 'data';
        return { level, text: clean(raw, 160) };
      }).filter((r) => r.text.length >= 10)
    : [];
  if (suggestions.length !== 3 || risks.length !== 2) return null;
  return { suggestions, risks };
}

export async function makeAdvice({ facts, allow_llm = true }) {
  const tpl = templateAdvice(facts);
  const llmFacts = buildLlmFacts(facts);
  const allowedNumbers = extractNumbers(JSON.stringify(llmFacts));
  const key = 'advice|' + JSON.stringify(llmFacts);
  const system = '你是街道民政上会材料撰写助手。只能使用用户给出的 JSON 事实，严禁新增、推算或编造任何数字、比例、日期、名称；所有数字必须原样出现在事实中。用平实的短句写给街道经办人员看，不要罗列内部抽样过程，输出严格 JSON，不要 markdown、不要解释。';
  const prompt = `事实 JSON：${JSON.stringify(llmFacts)}\n请输出严格 JSON：{"suggestions":[{"title":"...","text":"..."},{"title":"...","text":"..."},{"title":"...","text":"..."}],"risks":[{"text":"..."},{"text":"..."}]}。\n三条建议：\n1）补点顺序：直接点名首选候选点（id + 名称），说明单独补点新增覆盖多少位估算老人、覆盖率从 coverage 升到 top1_after_coverage（必须用该字段，不要用候选点可达率代替）；只提一句第 2 名，不要罗列所有候选。\n2）联合方案与阈值：说明已选候选点一起补后的覆盖率；再说明另一个阈值（如 10 分钟）下的覆盖率、缺口社区数和首选候选点有什么变化。\n3）实施核验：先到缺口社区核对现有助餐点营业状态和老人需求，再踏勘候选点场地；结尾提醒按实际路线复走，不要写采样点数量、步行计划对数或配对情况。\n两条风险：\n1）数据风险：老人数与公平性占比为估算、步行近似占比多少，结论适合排序和方向判断，不宜直接用于资金测算。\n2）落地风险：候选点场地权属、租金、无障碍和消防条件，以及现有助餐点营业状态的核实情况，成本测算为示例参数，都需要人工确认后再上会。\n每条 text 用 40～100 个汉字，不要写编号，不要写事实 JSON 里没有的数字。`;

  const r = await callLlm({ key, prompt, system, maxTokens: 700, allow: allow_llm, timeoutMs: 3500 });
  if (!r.ok) {
    if (r.reason === 'no-key' || r.reason === 'not-allowed') {
      return { by: 'template', note: '规则模板根据报告内已算数字生成；未调用大模型。', ...tpl };
    }
    if (r.reason === 'circuit-open') {
      return { by: 'template(circuit-open)', note: '大模型接口暂不可用，已用规则模板生成。', ...tpl };
    }
    return { by: 'template(fallback)', note: `大模型接口暂不可用（${r.reason}），已用规则模板生成。`, ...tpl };
  }
  const parsed = parseAdviceJson(r.text);
  if (!parsed) {
    return { by: 'template(fallback)', note: '大模型输出格式不符合要求，已用规则模板生成。', ...tpl };
  }
  const bad = validateAdviceNumbers(parsed, allowedNumbers);
  if (bad.length) {
    return { by: 'template(fallback)', note: '大模型输出出现报告外数字，已退回规则模板。', ...tpl };
  }
  return { by: 'llm', note: '大模型仅组织语言；所有数字取自报告计算结果，已校验未新增数字。', ...parsed };
}
