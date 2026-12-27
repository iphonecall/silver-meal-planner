import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { normalizeWeights, minMax, haversine, walkMinutes, estimateElderly, computeAudit, summarizeForThreshold, loadConfig } from '../src/calc/scoring.js';
import { templateAdvice, buildLlmFacts, extractNumbers, validateAdviceNumbers, makeAdvice } from '../src/llm/advice.js';
import { resetLlmState } from '../src/llm/client.js';
import { normalizeDataset, prepareDataset, allocateByWeights, listDatasets, loadDatasetById } from '../src/service/communityDataset.js';
import { buildAllWalkPairs, runWalkBatch, walkCacheKey } from '../src/service/walkBatch.js';
import { runAudit } from '../src/service/auditService.js';
import { computeCandidateCost, resolveAssumptions, sanitizeAssumptionsPatch, sanitizePlanPatch, costFormulas, configCostDefaults } from '../src/calc/cost.js';
import { allocateDemand, existingFacilities, candidateFacility } from '../src/calc/allocation.js';
import { optimizePlan } from '../src/calc/planOptimizer.js';
import { sanitizeCandidateEntry, sanitizeExistingEntry, candidateReadiness, mergeCandidateVenue, mergeExistingVenue } from '../src/service/venue.js';
import { getStreetLedger, upsertCandidate, upsertExisting, saveCostAssumptions, resetLedgerFile } from '../src/service/ledger.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 阶段 3/4 的台账测试使用临时文件，避免污染项目 data/venue-ledger.json
process.env.VENUE_LEDGER_FILE = join(tmpdir(), `silver-meal-ledger-test-${process.pid}.json`);

test('normalizeWeights: 公平性 0.15→0.50 其余等比缩放，总和=1', () => {
  const w = normalizeWeights({ covered_elderly: 0.50, reach_rate_15min: 0.30, equity: 0.50, overlap_penalty: 0.05 });
  const sum = w.covered_elderly + w.reach_rate_15min + w.equity + w.overlap_penalty;
  assert.ok(Math.abs(sum - 1) < 1e-9, 'sum should be 1');
  assert.ok(w.equity > w.covered_elderly * 0.9, 'equity should rise after normalization');
});

test('minMax: 常规与全等情况', () => {
  assert.deepEqual(minMax([0, 10, 20]), [0, 0.5, 1]);
  assert.deepEqual(minMax([5, 5, 5]), [0.5, 0.5, 0.5]);
});

test('haversine: 约 1 公里', () => {
  const d = haversine([116.47, 39.99], [116.47, 40.0]);
  assert.ok(d > 1000 && d < 1200, `got ${d}`);
  assert.ok(walkMinutes([116.47, 39.99], [116.47, 40.0], { scope: { walk_speed_m_per_min: 72 } }) > 15, '1km 直线步行约 18min（含绕行）');
});

test('estimateElderly: 估算口径 户数×2.4×0.25', () => {
  assert.equal(estimateElderly(500, { population: { avg_household_size: 2.4, aging_rate: 0.25 } }), 300);
});

test('computeAudit: 端到端（2 社区 / 1 现有 / 2 候选）', () => {
  const cfg = {
    weights: { covered_elderly: 0.5, reach_rate_15min: 0.3, equity: 0.15, overlap_penalty: 0.05 },
    scope: { walk_speed_m_per_min: 72, walk_sampling_pairs_max: 10 },
    population: { avg_household_size: 2.4, aging_rate: 0.25 },
  };
  const communities = [
    { name: '甲社区', equity_ratio: 0.3, points: [{ name: '甲1', loc: [116.470, 39.992], households: 1000 }, { name: '甲2', loc: [116.471, 39.993], households: 500 }] },
    { name: '乙社区', equity_ratio: 0.1, points: [{ name: '乙1', loc: [116.490, 40.010], households: 800 }] },
  ];
  const existing = [{ id: 'e1', name: '现有食堂', loc: [116.470, 39.992] }];
  const candidates = [
    { id: 'A', name: '候选A', loc: [116.490, 40.010] },
    { id: 'B', name: '候选B', loc: [116.470, 39.992] },
  ];
  const r = computeAudit({ communities, existing, candidates, weights: cfg.weights, threshold_min: 15, gap_threshold_ratio: 0.6, cfg });
  assert.equal(r.total_elderly, estimateElderly(1000, cfg) + estimateElderly(500, cfg) + estimateElderly(800, cfg));
  assert.ok(r.coverage > 0 && r.coverage < 1);
  assert.equal(r.candidates.length, 2);
  assert.ok(r.candidates[0].rank === 1 && r.candidates[1].rank === 2);
  // Δ 可复算：A 在乙社区旁 → A 的新覆盖 > 0；B 在现有食堂旁 → 重叠高、Δ≈0
  const A = r.candidates.find((c) => c.id === 'A');
  const B = r.candidates.find((c) => c.id === 'B');
  assert.ok(A.delta_vs_baseline.covered_elderly > 0, 'A 应新覆盖乙社区');
  assert.ok(B.delta_vs_baseline.covered_elderly === 0 || B.delta_vs_baseline.covered_elderly <= A.delta_vs_baseline.covered_elderly);
  assert.ok(B.metrics.overlap > 0.5, 'B 与现有食堂重叠应高');
  // 缺口：乙社区无人可达 → 缺口
  const gapYi = r.gap_list.find((g) => g.community === '乙社区');
  assert.equal(gapYi.reachable, false);
});

test('阈值 15→10：可达人数单调不增', () => {
  const cfg = { weights: { covered_elderly: 0.5, reach_rate_15min: 0.3, equity: 0.15, overlap_penalty: 0.05 }, scope: { walk_speed_m_per_min: 72 }, population: { avg_household_size: 2.4, aging_rate: 0.25 } };
  const communities = [{ name: '甲社区', equity_ratio: 0.2, points: [{ name: '甲1', loc: [116.470, 39.992], households: 1000 }] }];
  const existing = [{ id: 'e1', name: '现有', loc: [116.470, 39.992] }];
  const r15 = computeAudit({ communities, existing, candidates: [], weights: cfg.weights, threshold_min: 15, gap_threshold_ratio: 0.6, cfg });
  const r10 = computeAudit({ communities, existing, candidates: [], weights: cfg.weights, threshold_min: 10, gap_threshold_ratio: 0.6, cfg });
  assert.ok(r10.coverage <= r15.coverage);
});

test('walkMatrix 按采样点 id 命中：真实步行参与现状可达与候选点评分', () => {
  const cfg = { weights: { covered_elderly: 0.5, reach_rate_15min: 0.3, equity: 0.15, overlap_penalty: 0.05 }, scope: { walk_speed_m_per_min: 72, walk_sampling_pairs_max: 10 }, population: { avg_household_size: 2.4, aging_rate: 0.25 } };
  const communities = [{
    name: '甲社区', equity_ratio: 0.2,
    points: [
      { id: 'p1', name: '甲1', loc: [116.470, 39.992], households: 1000 },
      { id: 'p2', name: '甲2', loc: [116.472, 39.993], households: 1000 },
    ],
  }];
  // 现有食堂离 p1 直线很近（近似可达），但真实步行要 20 分钟（超过阈值）
  const existing = [{ id: 'e1', name: '现有', loc: [116.470, 39.992] }];
  // 候选 A 离采样点很远（近似 > 15 分钟），但真实步行矩阵给出 8 分钟
  const candidates = [{ id: 'A', name: '候选A', loc: [116.490, 40.010] }];
  const walkMatrix = { p1: { e1: 20, A: 8 }, p2: { e1: 20, A: 25 } };
  const r = computeAudit({ communities, existing, candidates, weights: cfg.weights, threshold_min: 15, gap_threshold_ratio: 0.6, cfg, walkMatrix });

  assert.equal(r.samples[0].dist_min, 20);
  assert.equal(r.samples[0].dist_source, 'real');
  assert.equal(r.samples[0].reachable_now, false, '真实步行 20 分钟应判不可达，而不是被直线近似误判可达');
  assert.equal(r.candidates[0].metrics.reach_rate, 0.5, '候选 A 通过真实步行矩阵覆盖 p1');
  assert.equal(r.candidates[0].delta_vs_baseline.covered_elderly, 600, '每个采样点估算老人 1000×2.4×0.25=600');
  assert.equal(r.samples[1].dist_min, 20);
  assert.equal(r.samples[1].reachable_now, false);
  assert.equal(r.sampling.lookups_real, 4, 'existing 2 次 + candidate 2 次都命中真实矩阵');
  assert.equal(r.sampling.approx_ratio, 0);
  assert.equal(r.sampling.samples_with_real, 2);
});

test('联合补点：多个候选点并集覆盖，不重复计算重叠；自定义标记保留', () => {
  const cfg = { weights: { covered_elderly: 0.5, reach_rate_15min: 0.3, equity: 0.15, overlap_penalty: 0.05 }, scope: { walk_speed_m_per_min: 72, walk_sampling_pairs_max: 10 }, population: { avg_household_size: 2.4, aging_rate: 0.25 } };
  const communities = [{
    name: '甲社区', equity_ratio: 0.2,
    points: [
      { id: 'p1', name: '甲1', loc: [116.470, 39.992], households: 1000 },
      { id: 'p2', name: '甲2', loc: [116.472, 39.993], households: 1000 },
      { id: 'p3', name: '甲3', loc: [116.474, 39.994], households: 1000 },
    ],
  }];
  const candidates = [
    { id: 'A', name: '候选A', loc: [116.490, 40.010], custom: true },
    { id: 'B', name: '候选B', loc: [116.495, 40.015] },
  ];
  const walkMatrix = { p1: { A: 5, B: 30 }, p2: { A: 30, B: 5 }, p3: { A: 30, B: 30 } };
  const r = computeAudit({ communities, existing: [], candidates, weights: cfg.weights, threshold_min: 15, gap_threshold_ratio: 0.6, cfg, walkMatrix });
  assert.equal(r.candidates.find((c) => c.id === 'A').custom, true);
  assert.equal(r.candidates.find((c) => c.id === 'B').custom, false);
  assert.equal(r.joint.count, 2);
  assert.deepEqual(r.joint.candidate_ids.slice().sort(), ['A', 'B']);
  assert.equal(r.joint.baseline_coverage, 0);
  assert.equal(r.joint.after_coverage, 0.6667, '两个候选各覆盖 1 个点 → 并集 2/3');
  assert.equal(r.joint.delta_elderly, 1200);
  assert.equal(r.joint.delta_pp, 66.67);
  // 单看 A 只能覆盖 1/3；联合覆盖不等于各自相加（p3 都覆盖不到）
  const A = r.candidates.find((c) => c.id === 'A');
  assert.equal(A.metrics.reach_rate, 0.3333);
});

test('公平性：采样点 equity_ratio 不同时，候选点 equity 不再恒等于 reach_rate', () => {
  const cfg = { weights: { covered_elderly: 0.5, reach_rate_15min: 0.3, equity: 0.15, overlap_penalty: 0.05 }, scope: { walk_speed_m_per_min: 72, walk_sampling_pairs_max: 10 }, population: { avg_household_size: 2.4, aging_rate: 0.25 } };
  const communities = [{
    name: '甲社区', equity_ratio: 0.2,
    points: [
      { id: 'p1', name: '甲1', loc: [116.470, 39.992], households: 1000, equity_ratio: 0.3 },
      { id: 'p2', name: '甲2', loc: [116.472, 39.993], households: 1000, equity_ratio: 0.1 },
    ],
  }];
  const candidates = [{ id: 'A', name: '候选A', loc: [116.490, 40.010] }];
  const walkMatrix = { p1: { A: 5 }, p2: { A: 25 } };
  const r = computeAudit({ communities, existing: [], candidates, weights: cfg.weights, threshold_min: 15, gap_threshold_ratio: 0.6, cfg, walkMatrix });
  const A = r.candidates[0];
  assert.equal(A.metrics.reach_rate, 0.5);
  assert.equal(A.metrics.equity, 0.75, '覆盖高占比点 p1 → 公平性应高于可达率');
  assert.notEqual(A.metrics.equity, A.metrics.reach_rate);
  // 没有现有助餐点时，不可达原因应明确，dist_min 为 Infinity
  assert.equal(r.samples[0].reachable_now, false);
  assert.equal(r.samples[0].dist_source, 'none');
});

test('阈值对比摘要：10 分钟覆盖率不高于 15 分钟、缺口社区不少于 15 分钟', () => {
  const cfg = { weights: { covered_elderly: 0.5, reach_rate_15min: 0.3, equity: 0.15, overlap_penalty: 0.05 }, scope: { walk_speed_m_per_min: 72 }, population: { avg_household_size: 2.4, aging_rate: 0.25 } };
  const communities = [{
    name: '甲社区', equity_ratio: 0.2,
    points: [
      { id: 'p1', name: '甲1', loc: [116.470, 39.992], households: 1000 },
      { id: 'p2', name: '甲2', loc: [116.478, 39.999], households: 1000 },
    ],
  }];
  const existing = [{ id: 'e1', name: '现有', loc: [116.470, 39.992] }];
  const candidates = [{ id: 'A', name: '候选A', loc: [116.478, 39.999] }];
  const args = { communities, existing, candidates, weights: cfg.weights, gap_threshold_ratio: 0.6, cfg };
  const r15 = computeAudit({ ...args, threshold_min: 15 });
  const r10 = computeAudit({ ...args, threshold_min: 10 });
  const s15 = summarizeForThreshold(r15, 15);
  const s10 = summarizeForThreshold(r10, 10);
  assert.equal(s15.threshold_min, 15);
  assert.ok(s10.coverage <= s15.coverage);
  assert.ok(s10.gap_communities >= s15.gap_communities);
  assert.equal(s15.top1.id, 'A');
  assert.equal(s15.top1.delta_elderly, 600);
  assert.equal(s15.gap_names.includes('甲社区'), true);
});

test('上会建议模板：3 条建议 + 2 条风险，且每个数字都在大模型所见事实内', () => {
  const facts = {
    street: '甲社区', mode: 'live', threshold_min: 15,
    coverage: 0.6, covered_elderly: 1200, total_elderly: 2000,
    gap_communities: 1, gap_names: ['乙社区'],
    candidates: [
      { id: 'A', name: '候选A', rank: 1, delta_elderly: 600, reach_rate: 0.3, equity: 0.35 },
      { id: 'B', name: '候选B', rank: 2, delta_elderly: 300, reach_rate: 0.15, equity: 0.2 },
    ],
    joint: { count: 2, ids: ['A', 'B'], baseline_coverage: 0.6, after_coverage: 0.9, delta_pp: 30, delta_elderly: 600 },
    compare: [
      { threshold_min: 15, coverage: 0.6, gap_communities: 1, top1: { id: 'A', name: '候选A', delta_elderly: 600 }, joint: null },
      { threshold_min: 10, coverage: 0.3, gap_communities: 2, top1: { id: 'A', name: '候选A', delta_elderly: 400 }, joint: null },
    ],
    credibility: { existing_count: 1, sampling_count: 2, walk_pairs_real: 2, walk_pairs_planned: 4, walk_approx_ratio: 0.5, population_estimate_ratio: 1 },
  };
  const advice = templateAdvice(facts);
  assert.equal(advice.suggestions.length, 3);
  assert.equal(advice.risks.length, 2);
  const llmFacts = buildLlmFacts(facts);
  const allowed = extractNumbers(JSON.stringify(llmFacts));
  assert.deepEqual(validateAdviceNumbers(advice, allowed), [], '模板自身的数字必须全部来自事实');
  const bad = { suggestions: [{ title: 'x', text: '新增覆盖 9999 位老人' }], risks: [] };
  assert.deepEqual(validateAdviceNumbers(bad, allowed), ['9999'], '报告外数字必须被拦截');
});

test('上会建议：大模型可用时经校验后采用，出现报告外数字则退回模板', async () => {
  const facts = {
    street: '甲社区', mode: 'live', threshold_min: 15,
    coverage: 0.6, covered_elderly: 1200, total_elderly: 2000,
    gap_communities: 1, gap_names: ['乙社区'],
    candidates: [
      { id: 'A', name: '候选A', rank: 1, score: 0.9, delta_elderly: 600, reach_rate: 0.3, equity: 0.35 },
      { id: 'B', name: '候选B', rank: 2, score: 0.5, delta_elderly: 300, reach_rate: 0.15, equity: 0.2 },
    ],
    joint: { count: 2, ids: ['A', 'B'], baseline_coverage: 0.6, after_coverage: 0.9, delta_pp: 30, delta_elderly: 600 },
    compare: [
      { threshold_min: 15, coverage: 0.6, gap_communities: 1, top1: { id: 'A', name: '候选A', delta_elderly: 600 }, joint: null },
      { threshold_min: 10, coverage: 0.3, gap_communities: 2, top1: { id: 'A', name: '候选A', delta_elderly: 400 }, joint: null },
    ],
    credibility: { existing_count: 1, sampling_count: 2, walk_pairs_real: 2, walk_pairs_planned: 4, walk_approx_ratio: 0.5, population_estimate_ratio: 1 },
  };
  let mode = 'ok';
  const valid = {
    suggestions: [
      { title: '补点顺序', text: '首选 A·候选A 单独补点新增覆盖 600 位估算老人，覆盖率从 60.0% 升到 90.0%。' },
      { title: '联合方案', text: '同时补 A + B 覆盖率从 60.0% 升到 90.0%；按 10 分钟标准现状覆盖率 30.0%。' },
      { title: '实施核验', text: '先到 1 个缺口社区核对现有助餐点营业状态，步行真实抽样 2/4 对。' },
    ],
    risks: [
      { level: 'data', text: '直线近似占 50.0%，老人数与公平性占比均为代理估算。' },
      { level: 'delivery', text: '候选点场地权属与运营条件尚未核实，上会前需人工确认。' },
    ],
  };
  const invalid = {
    suggestions: valid.suggestions.map((s, i) => (i === 0 ? { ...s, text: s.text + ' 预计可服务 9999 位老人。' } : s)),
    risks: valid.risks,
  };
  const srv = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const content = JSON.stringify(mode === 'ok' ? valid : invalid);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const prev = { k: process.env.LLM_API_KEY, u: process.env.LLM_BASE_URL, m: process.env.LLM_MODEL };
  process.env.LLM_API_KEY = 'stub';
  process.env.LLM_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.LLM_MODEL = 'test-model';
  try {
    resetLlmState();
    const ok = await makeAdvice({ facts, allow_llm: true });
    assert.equal(ok.by, 'llm');
    assert.equal(ok.suggestions.length, 3);
    assert.equal(ok.risks.length, 2);
    assert.match(ok.note, /校验/);

    mode = 'bad';
    resetLlmState();
    const bad = await makeAdvice({ facts, allow_llm: true });
    assert.equal(bad.by, 'template(fallback)');
    assert.match(bad.note, /报告外数字/);
    assert.equal(bad.suggestions.length, 3);
    assert.equal(bad.risks.length, 2);
  } finally {
    srv.close();
    for (const [key, val] of [['LLM_API_KEY', prev.k], ['LLM_BASE_URL', prev.u], ['LLM_MODEL', prev.m]]) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
});
/* ================= 阶段 1：社区级数据底座 ================= */

test('未导入真实社区：缺口表按采样点逐行列出，matched=false', () => {
  const cfg = { weights: { covered_elderly: 0.5, reach_rate_15min: 0.3, equity: 0.15, overlap_penalty: 0.05 }, scope: { walk_speed_m_per_min: 72 }, population: { avg_household_size: 2.4, aging_rate: 0.25 } };
  const communities = [
    { name: '采样点甲', matched: false, equity_ratio: 0.2, source: '代理指标：小区数量（估算）', points: [{ id: 'p1', name: '采样点甲', loc: [116.470, 39.992], households: 500, is_estimate: true }] },
    { name: '采样点乙', matched: false, equity_ratio: 0.2, source: '代理指标：小区数量（估算）', points: [{ id: 'p2', name: '采样点乙', loc: [116.500, 40.020], households: 500, is_estimate: true }] },
    { name: '采样点丙', matched: false, equity_ratio: 0.2, source: '代理指标：小区数量（估算）', points: [{ id: 'p3', name: '采样点丙', loc: [116.505, 40.030], households: 500, is_estimate: true }] },
  ];
  const existing = [{ id: 'e1', name: '现有食堂', loc: [116.470, 39.992] }];
  const r = computeAudit({ communities, existing, candidates: [], weights: cfg.weights, threshold_min: 15, gap_threshold_ratio: 0.6, cfg });
  assert.equal(r.gap_list.length, 3, '每个采样点各占一行，不再合并成一条');
  const gaps = r.gap_list.filter((g) => !g.reachable);
  assert.equal(gaps.length, 2);
  assert.ok(gaps.every((g) => g.matched === false), '未匹配真实社区必须标 matched=false');
  assert.ok(gaps.every((g) => g.point_count === 1));
  assert.equal(r.samples[0].matched, false);
  assert.match(r.samples[0].source, /代理指标/);
});

test('人口分摊：allocateByWeights 合计等于总量；0 权重按 1 计', () => {
  const vals = allocateByWeights(19639, [18, 36, 0, 14, 22, 7, 1, 9999]);
  assert.equal(vals.reduce((a, b) => a + b, 0), 19639);
  assert.ok(vals.every((v) => v >= 0));
  const pilot = loadDatasetById('pilot-wangjing');
  const norm = normalizeDataset(pilot);
  assert.equal(norm.ok, true);
  assert.equal(norm.dataset.communities.length, 29);
  assert.ok(norm.dataset.communities.every((c) => c.loc && c.proxy_weight !== null), '公开底稿的社区坐标与小区权重应已解析');
  assert.ok(norm.dataset.subsidy.length >= 2, '补贴标准（meta.subsidy）应被读取');
});

test('数据底座校验：schema 错误报错；缺坐标/人口的社区进待补清单，自动候选标注', async () => {
  assert.equal(normalizeDataset({ schema: 'wrong', communities: [] }).ok, false);
  const raw = {
    schema: 'community-dataset/v1',
    meta: { street: '测试街道', city: '北京市', district: '朝阳区', label: '测试底稿' },
    communities: [
      { name: '甲社区', loc: [116.470, 39.992], elderly: 1200, source: '社区台账', year: 2025, is_estimate: false },
      { name: '乙社区', loc: [116.500, 40.020], elderly: 800, source: '社区台账', year: 2025, is_estimate: false },
      { name: '丙社区', source: '社区名单', year: 2026 },
    ],
    existing: [{ name: '现有食堂', loc: [116.470, 39.992], source: '现场核对', year: 2026 }],
    candidates: [],
    subsidy: [{ item: '就餐补贴', standard: '5 元/人/天', source: '政策文件', year: 2022 }],
  };
  const norm = normalizeDataset(raw);
  assert.equal(norm.ok, true);
  const { ds, quality } = await prepareDataset(norm.dataset, { cfg: { population: { avg_household_size: 2.4, aging_rate: 0.25 } }, demoMode: true });
  assert.equal(quality.communities_total, 3);
  assert.equal(quality.communities_computed, 2);
  assert.equal(quality.communities_pending, 1);
  assert.equal(quality.pending[0].name, '丙社区');
  assert.match(quality.pending[0].reason, /缺社区坐标/);
  assert.equal(quality.community_elderly_real, 2);
  assert.equal(quality.community_elderly_estimated, 0);
  assert.equal(ds.communities.length, 2);
  assert.equal(ds.candidates.length, 2, '没有候选点时从参与计算的社区中心点自动生成');
  assert.ok(ds.candidates.every((c) => c.auto === true && /自动生成/.test(c.name)));

  const report = await runAudit({ street: '测试街道', demo: true, dataset: raw, threshold_min: 15 });
  assert.equal(report.dataset.quality.communities_pending, 1);
  assert.equal(report.dataset.subsidy.length, 1);
  assert.equal(report.gap_list.length, 2, '缺口表只统计参与计算的社区');
  assert.equal(report.coverage.is_estimate, false, '全部为真实老年人口时不标估算');
  assert.equal(report.credibility.population_estimate_ratio, 0);
  assert.ok(report.credibility.warnings.some((w) => /丙社区|待补|缺少坐标或老年人口/.test(w.text)));
});

test('望京街道公开数据底稿：离线可算，29 社区全部分摊估算，15 个现有助餐点已定位', async () => {
  const list = listDatasets();
  assert.ok(list.some((d) => d.id === 'pilot-wangjing'));
  const r = await runAudit({ street: '望京街道', demo: true, dataset_id: 'pilot-wangjing', threshold_min: 15 });
  assert.equal(r.meta.dataset_id, 'pilot-wangjing');
  assert.equal(r.dataset.quality.communities_total, 29);
  assert.equal(r.dataset.quality.communities_computed, 29);
  assert.equal(r.dataset.quality.communities_pending, 0);
  assert.equal(r.dataset.quality.community_elderly_estimated, 29);
  assert.equal(r.dataset.quality.existing_resolved, 15);
  assert.equal(r.dataset.subsidy.length >= 2, true);
  assert.equal(r.coverage.denominator_elderly, 19639, '合计等于街道公开 65 岁及以上 19639 人');
  assert.equal(r.dataset.community_rows.length, 29);
  assert.match(r.credibility.equity_note, /统一|小区|代理/);
  assert.equal(r.overview.kpi.gap_unit, '个社区');
});

/* ================= 阶段 2：精确步行批处理 ================= */

test('buildAllWalkPairs：采样点 ×（现有 + 候选）全部点对', () => {
  const samplePoints = [
    { id: 'p1', loc: [116.47, 39.992] },
    { id: 'p2', loc: [116.48, 40.0] },
  ];
  const existing = [{ id: 'e1', loc: [116.471, 39.993] }];
  const candidates = [{ id: 'A', loc: [116.481, 40.001] }, { id: 'B', loc: [116.479, 39.999] }];
  const pairs = buildAllWalkPairs({ samplePoints, existing, candidates });
  assert.equal(pairs.length, 6);
  assert.equal(new Set(pairs.map((p) => `${p.spId}|${p.fid}`)).size, 6);
  assert.equal(pairs[0].key, walkCacheKey([116.47, 39.992], [116.471, 39.993]));
});

test('runWalkBatch：并发受限、结果入矩阵、二次运行全部命中缓存', async () => {
  const pairs = buildAllWalkPairs({
    samplePoints: [{ id: 'p1', loc: [116.47, 39.992] }, { id: 'p2', loc: [116.49, 40.01] }],
    existing: [{ id: 'e1', loc: [116.471, 39.993] }],
    candidates: [{ id: 'A', loc: [116.491, 40.011] }],
  });
  let active = 0, maxActive = 0, calls = 0;
  const invokeFn = async () => {
    calls++;
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 12));
    active--;
    return 6.5;
  };
  const cache = new Map();
  const progressEvents = [];
  const first = await runWalkBatch({
    pairs, concurrency: 2, invokeFn, cache, persist: false,
    onProgress: (p) => progressEvents.push(p),
  });
  assert.equal(first.stopReason, null);
  assert.equal(first.called, 4);
  assert.equal(first.cacheHits, 0);
  assert.equal(first.failed, 0);
  assert.equal(maxActive, 2, '并发上限为 2');
  assert.equal(Object.keys(first.matrix.p1).length, 2);
  assert.equal(first.matrix.p2.A, 6.5);
  assert.equal(first.progress.done, 4);
  assert.equal(first.progress.remaining, 0);
  assert.ok(progressEvents.length >= 4);
  assert.equal(progressEvents[progressEvents.length - 1].done, 4);

  const callsBefore = calls;
  const second = await runWalkBatch({ pairs, concurrency: 2, invokeFn, cache, persist: false });
  assert.equal(second.cacheHits, 4);
  assert.equal(second.called, 0);
  assert.equal(calls, callsBefore, '缓存命中时不再调用步行接口');
  assert.equal(second.matrix.p1.e1, 6.5);
});

test('runWalkBatch：中断后停止调度，已完成的对保留在矩阵里', async () => {
  const pairs = buildAllWalkPairs({
    samplePoints: [
      { id: 'p1', loc: [116.470, 39.992] }, { id: 'p2', loc: [116.480, 40.000] },
      { id: 'p3', loc: [116.490, 40.010] }, { id: 'p4', loc: [116.500, 40.020] },
    ],
    existing: [{ id: 'e1', loc: [116.471, 39.993] }],
    candidates: [{ id: 'A', loc: [116.491, 40.011] }],
  });
  let called = 0;
  const res = await runWalkBatch({
    pairs, concurrency: 1, cache: new Map(), persist: false,
    invokeFn: async () => { called++; return 8; },
    shouldStop: () => called >= 3,
  });
  assert.equal(res.stopReason, 'aborted');
  assert.equal(res.called, 3);
  assert.equal(res.progress.remaining, 5);
  assert.equal(res.progress.real, 3);
  assert.equal(Object.keys(res.matrix).length >= 1, true);
  assert.ok(Object.values(res.matrix).reduce((n, row) => n + Object.keys(row).length, 0) === 3);
});

test('runWalkBatch：额度受限 / 单对超时 / 总超时都会停下并保留剩余为近似', async () => {
  const mkPairs = (n) => Array.from({ length: n }, (_, i) => ({
    spId: `p${i}`, fid: 'A', from: [116.47 + i * 0.001, 39.992], to: [116.48, 40.0],
    key: `k${i}`,
  }));
  // ① 额度/频率错误 → 提前停止
  const quota = await runWalkBatch({
    pairs: mkPairs(8), concurrency: 2, cache: new Map(), persist: false,
    invokeFn: async () => { throw new Error('amap error: DAILY_QUERY_OVER_LIMIT (10003)'); },
  });
  assert.equal(quota.stopReason, 'quota');
  assert.equal(quota.called, 0);
  assert.ok(quota.progress.remaining >= 6);

  // ② 单对连续超时 → 停止（总超时放很长，靠单对超时触发）
  const t0 = Date.now();
  const hang = await runWalkBatch({
    pairs: mkPairs(10), concurrency: 2, cache: new Map(), persist: false,
    perPairTimeoutMs: 20, timeoutMs: 60000,
    invokeFn: () => new Promise(() => {}),
  });
  assert.equal(hang.stopReason, 'timeout');
  assert.ok(hang.failed >= 2, '连续超时计数触发停止');
  assert.ok(hang.progress.remaining > 0, '未处理的点对保持近似');
  assert.ok(Date.now() - t0 < 2000, '不应等满 8 对 × 超时');

  // ③ 总超时 → 停止
  const total = await runWalkBatch({
    pairs: mkPairs(12), concurrency: 1, cache: new Map(), persist: false,
    timeoutMs: 45, perPairTimeoutMs: 5000,
    invokeFn: async () => { await new Promise((r) => setTimeout(r, 15)); return 5; },
  });
  assert.equal(total.stopReason, 'timeout');
  assert.ok(total.called >= 1 && total.progress.remaining > 0);
  assert.ok(total.progress.real === total.called);
});

test('runWalkBatch：单对失败不影响其他点对（保留为近似）', async () => {
  const pairs = buildAllWalkPairs({
    samplePoints: [{ id: 'p1', loc: [116.47, 39.992] }, { id: 'p2', loc: [116.49, 40.01] }],
    existing: [{ id: 'e1', loc: [116.471, 39.993] }],
    candidates: [],
  });
  let n = 0;
  const res = await runWalkBatch({
    pairs, concurrency: 1, cache: new Map(), persist: false,
    invokeFn: async () => { n++; if (n === 1) throw new Error('NO_ROUTE'); return 7; },
  });
  assert.equal(res.stopReason, null, '单次失败不应触发整体停止');
  assert.equal(res.failed, 1);
  assert.equal(res.called, 1);
  assert.equal(res.matrix.p2.e1, 7);
  assert.equal(res.matrix.p1, undefined);
  assert.equal(res.progress.remaining, 0);
});

/* ================= 阶段 3：场地核实字段与校验 ================= */

test('场地字段：自动抓取默认未核实；核实 + 无障碍 + 消防都满足才可参评', () => {
  const cfg = loadConfig();
  const empty = sanitizeCandidateEntry({}, cfg);
  assert.equal(empty.verify_status, 'unverified');
  assert.equal(empty.accessible, null);
  assert.equal(empty.fire_safe, null);
  assert.equal(empty.area_sqm, null);
  const r0 = candidateReadiness(empty);
  assert.equal(r0.venue_ready, false);
  assert.equal(r0.readiness_reasons.length, 3);

  const onlyStatus = sanitizeCandidateEntry({ verify_status: 'phone', accessible: true, fire_safe: null }, cfg);
  const r1 = candidateReadiness(onlyStatus);
  assert.equal(r1.venue_ready, false);
  assert.ok(r1.readiness_reasons.some((x) => /消防/.test(x)));

  const badAccess = sanitizeCandidateEntry({ verify_status: 'site', accessible: false, fire_safe: true }, cfg);
  assert.equal(candidateReadiness(badAccess).venue_ready, false);
  assert.ok(candidateReadiness(badAccess).readiness_reasons.some((x) => /无障碍不满足/.test(x)));

  const ready = sanitizeCandidateEntry({
    venue_type: ' 社区配套用房 ', area_sqm: 180, ownership: '街道办', contact: '张主任 待补',
    available_from: '2027-01', accessible: 'true', fire_safe: 1, operator: '养老服务中心',
    verify_status: 'site', verified_at: '2026-12-20', verify_note: '现场查看', monthly_rent: 4000,
  }, cfg);
  assert.equal(ready.venue_type, '社区配套用房');
  assert.equal(ready.accessible, true);
  assert.equal(ready.fire_safe, true);
  assert.equal(ready.monthly_rent, 4000);
  assert.equal(candidateReadiness(ready).venue_ready, true);

  // 越界 / 非法值被丢弃，不写进台账
  const dirty = sanitizeCandidateEntry({ area_sqm: -5, verify_status: 'xxx', accessible: 'maybe' }, cfg);
  assert.equal(dirty.area_sqm, null);
  assert.equal(dirty.verify_status, 'unverified');
  assert.equal(dirty.accessible, null);

  const e0 = sanitizeExistingEntry({});
  assert.equal(e0.open_status, 'unknown');
  assert.equal(e0.verify_status, 'unverified');
  // 台账保存值覆盖数据集旧值
  const merged = mergeCandidateVenue({ id: 'A', name: '候选A', loc: [116.47, 39.99], verify_status: 'unverified' }, { verify_status: 'phone', accessible: true, fire_safe: true }, cfg);
  assert.equal(merged.verify_status, 'phone');
  assert.equal(merged.venue_ready, true);
  const mergedEx = mergeExistingVenue({ id: 'e1', name: '现有', loc: [116.47, 39.99] }, { open_status: 'closed', seats: 0, verify_status: 'site' });
  assert.equal(mergedEx.open_status, 'closed');
  assert.equal(mergedEx.open_status_label, '停业');
  assert.equal(mergedEx.verified, true);
});

/* ================= 阶段 4：成本测算公式 ================= */

test('成本测算：手算核对需求、月成本、每餐成本、盈亏平衡补贴、单位成本与容量缺口', () => {
  const cfg = loadConfig();
  const plan = {
    capex: 100000, monthly_rent: 5000, labor_monthly: 10000, utilities_monthly: 2000,
    food_cost_per_meal: 8, delivery_cost_per_meal: 3, seats: 30, daily_capacity: 100, meal_price: 15,
  };
  const assumptions = {
    dining_rate: 0.4, meals_per_person_per_day: 1, days_per_month: 30,
    delivery_share: 0.25, seat_turns_per_day: 3, subsidy_per_meal: 4,
  };
  const c = computeCandidateCost({ planInput: plan, assumptions, coveredElderly: 500, newCoveredElderly: 100, cfg });
  // 需求：500 × 0.4 × 1 = 200 份/天；月 6000 份；配送 50 份/天、1500 份/月；堂食 150 份/天
  assert.equal(c.demand.daily_meals, 200);
  assert.equal(c.demand.monthly_meals, 6000);
  assert.equal(c.demand.delivery_daily_meals, 50);
  assert.equal(c.demand.delivery_monthly_meals, 1500);
  assert.equal(c.demand.dine_in_daily_meals, 150);
  // 成本：固定 17000；食材 48000；配送 4500；变动 52500；月总 69500；自付 90000
  assert.equal(c.monthly.fixed, 17000);
  assert.equal(c.monthly.food, 48000);
  assert.equal(c.monthly.delivery, 4500);
  assert.equal(c.monthly.variable, 52500);
  assert.equal(c.monthly.total, 69500);
  assert.equal(c.monthly.selfpay_revenue, 90000);
  assert.equal(c.monthly.subsidy, 24000);
  assert.equal(c.monthly.net, 44500);
  // 每餐成本 69500 / 6000 = 11.58；售价 15 元 > 成本 → 盈亏平衡补贴 0（补贴缺口 -4）
  assert.equal(c.per_meal.total_cost, 11.58);
  assert.equal(c.per_meal.variable_cost, 8.75);
  assert.equal(c.per_meal.break_even_subsidy, 0);
  assert.equal(c.per_meal.subsidy_gap, -4);
  // 每新增覆盖：改造 100000/100=1000；月 69500/100=695；每覆盖月成本 69500/500=139
  assert.equal(c.per_elderly.capex_per_new, 1000);
  assert.equal(c.per_elderly.monthly_per_new, 695);
  assert.equal(c.per_elderly.monthly_per_covered, 139);
  // 容量：日需求 200 > 日供餐能力 100 → 缺口 100；餐位日接待 30×3=90，堂食 150 → 餐位缺口 60
  assert.equal(c.capacity.seat_capacity_daily, 90);
  assert.equal(c.capacity.capacity_gap_daily, 100);
  assert.equal(c.capacity.seat_gap_daily, 60);
  assert.equal(c.capacity.capacity_utilization, 2);
  assert.equal(c.capacity.fits_daily_capacity, false);
  assert.equal(c.capacity.fits_seats, false);
  assert.equal(c.capacity.fits_capacity, false);
  assert.ok(c.notes.some((x) => /供餐能力/.test(x)) && c.notes.some((x) => /餐位/.test(x)));

  // 售价降到 5 元 → 盈亏平衡补贴 = (69500 − 30000) / 6000 = 6.58 元/餐
  const c2 = computeCandidateCost({ planInput: { ...plan, meal_price: 5 }, assumptions, coveredElderly: 500, newCoveredElderly: 0, cfg });
  assert.equal(c2.per_meal.break_even_subsidy, 6.58);
  assert.equal(c2.per_meal.subsidy_gap, 2.58);
  assert.equal(c2.per_elderly.monthly_per_new, null, '新增覆盖为 0 时单位新增成本不适用');
  assert.equal(c2.per_elderly.capex_per_new, null);
  assert.ok(c2.notes.some((x) => /不适用/.test(x)));

  // 容量够用的边界：日需求 100、堂食 75、餐位接待 90 → 够用
  const c3 = computeCandidateCost({
    planInput: { ...plan, seats: 30, daily_capacity: 100, delivery_cost_per_meal: 0 },
    assumptions: { ...assumptions, dining_rate: 0.2, delivery_share: 0.25 },
    coveredElderly: 500, newCoveredElderly: 10, cfg, // 日需求 100，配送 25，堂食 75
  });
  assert.equal(c3.demand.daily_meals, 100);
  assert.equal(c3.capacity.fits_capacity, true);
  assert.equal(c3.capacity.capacity_gap_daily, 0);
  assert.equal(c3.capacity.seat_gap_daily, -15);
  assert.ok(costFormulas().break_even_subsidy.includes('售价'));
});

test('成本参数校验与合并：越界丢弃、台账 > 配置示例、请求 > 台账', () => {
  const cfg = loadConfig();
  const def = configCostDefaults(cfg);
  assert.ok(def.dining_rate > 0 && def.days_per_month > 0 && def.seats > 0);
  const sp = sanitizeAssumptionsPatch({ dining_rate: 2, delivery_share: 0.5, subsidy_per_meal: -3, unknown: 9 }, cfg);
  assert.deepEqual(sp, { delivery_share: 0.5 });
  const pp = sanitizePlanPatch({ seats: 30.6, monthly_rent: -1, capex: 'abc', meal_price: 12.5 }, cfg);
  assert.deepEqual(pp, { seats: 31, meal_price: 12.5 });

  const r1 = resolveAssumptions(cfg, { ledger: { dining_rate: 0.25 }, request: { dining_rate: 0.5, subsidy_per_meal: 6 } });
  assert.equal(r1.values.dining_rate, 0.5);
  assert.equal(r1.values.subsidy_per_meal, 6);
  assert.equal(r1.sources.dining_rate, 'request_override');
  assert.equal(r1.sources.subsidy_per_meal, 'request_override');
  assert.equal(r1.sources.days_per_month, 'config_default');
  const r2 = resolveAssumptions(cfg, { ledger: { dining_rate: 0.25 } });
  assert.equal(r2.values.dining_rate, 0.25);
  assert.equal(r2.sources.dining_rate, 'ledger_saved');
});

/* ================= 阶段 3：场地台账持久化 ================= */

test('场地台账：候选点 / 现有助餐点 / 成本假设保存后重新读取仍在，显式 null 可清空', () => {
  const cfg = loadConfig();
  const street = '台账测试街道';
  resetLedgerFile();
  const saved = upsertCandidate(street, '候选甲', {
    venue_type: '底商', area_sqm: 120, monthly_rent: 5000, ownership: '物业', contact: '张主任',
    available_from: '2027-01', accessible: true, fire_safe: true, verify_status: 'site', verified_at: '2026-12-20',
    seats: 40, daily_capacity: 150,
  }, cfg);
  assert.equal(saved.venue_type, '底商');
  assert.ok(saved.updated_at);
  // 第二次只提交联系人 → 其他字段保留
  upsertCandidate(street, '候选甲', { contact: '李主任 待补' }, cfg);
  let l = getStreetLedger(street, cfg);
  assert.equal(l.candidates['候选甲'].area_sqm, 120);
  assert.equal(l.candidates['候选甲'].verify_status, 'site');
  assert.equal(l.candidates['候选甲'].contact, '李主任 待补');
  assert.equal(l.candidates['候选甲'].seats, 40);
  // 显式 null 清空
  upsertCandidate(street, '候选甲', { accessible: null }, cfg);
  l = getStreetLedger(street, cfg);
  assert.equal(l.candidates['候选甲'].accessible, null);
  assert.equal(l.candidates['候选甲'].fire_safe, true);

  upsertExisting(street, '现有食堂', { open_status: 'open', seats: 60, operator: '街道运营', verify_status: 'phone', verified_at: '2026-12-18', verify_note: '电话确认' });
  l = getStreetLedger(street, cfg);
  assert.equal(l.existing['现有食堂'].open_status, 'open');
  assert.equal(l.existing['现有食堂'].seats, 60);
  assert.equal(l.existing['现有食堂'].verify_status, 'phone');

  saveCostAssumptions(street, { dining_rate: 0.35, subsidy_per_meal: 6 }, cfg);
  l = getStreetLedger(street, cfg);
  assert.equal(l.cost_assumptions.dining_rate, 0.35);
  assert.equal(l.cost_assumptions.subsidy_per_meal, 6);

  // 另一街道互不影响
  const other = getStreetLedger('另一个街道', cfg);
  assert.deepEqual(other.candidates, {});
  assert.deepEqual(other.cost_assumptions, {});
});

/* ================= 阶段 3/4：报告集成 ================= */

test('报告集成：场地核实与筛选、成本测算随台账/请求重算，默认未核实不伪装', async () => {
  const cfg = loadConfig();
  const street = '望京街道';
  resetLedgerFile();

  // 未保存任何台账时：候选点、现有助餐点默认未核实，成本为配置示例
  const before = await runAudit({ street, demo: true, dataset_id: 'pilot-wangjing', threshold_min: 15 });
  assert.equal(before.venue.summary.candidates_total, 3);
  assert.equal(before.venue.summary.candidates_verified, 0);
  assert.equal(before.venue.summary.candidates_venue_ready, 0);
  assert.equal(before.venue.summary.existing_total, 15);
  assert.equal(before.venue.summary.existing_unverified, 15);
  assert.ok(before.candidates.every((c) => c.verify_status === 'unverified' && c.venue_ready === false && c.venue.verify_status_label === '未核实'));
  assert.equal(before.cost.by_candidate.length, before.candidates.length);
  assert.equal(before.cost.assumptions.sources.dining_rate, 'config_default');
  assert.ok(before.cost.by_candidate.every((c) => c.per_meal.total_cost > 0));
  assert.ok(before.limitations.some((x) => /默认未核实/.test(x)));
  assert.ok(before.limitations.some((x) => /成本测算为估算/.test(x)));

  // 保存 1 个可参评候选点 + 1 个现有助餐点 + 成本假设
  upsertCandidate(street, '望花路西里社区居委会', {
    venue_type: '社区配套用房', area_sqm: 180, monthly_rent: 4000, ownership: '街道办',
    accessible: true, fire_safe: true, verify_status: 'site', verified_at: '2026-12-20',
    seats: 60, daily_capacity: 300, food_cost_per_meal: 7, meal_price: 16,
  }, cfg);
  upsertExisting(street, '望京街道养老服务中心餐桌', {
    open_status: 'open', seats: 50, operator: '街道养老服务中心', verify_status: 'phone', verified_at: '2026-12-19',
  });
  saveCostAssumptions(street, { dining_rate: 0.25, subsidy_per_meal: 6 }, cfg);

  const after = await runAudit({ street, demo: true, dataset_id: 'pilot-wangjing', threshold_min: 15 });
  // 重读台账（等同刷新页面）：保存的场地与成本字段仍在
  const l = getStreetLedger(street, cfg);
  assert.equal(l.candidates['望花路西里社区居委会'].area_sqm, 180);
  assert.equal(l.existing['望京街道养老服务中心餐桌'].open_status, 'open');
  assert.equal(l.cost_assumptions.dining_rate, 0.25);

  assert.equal(after.venue.summary.candidates_verified, 1);
  assert.equal(after.venue.summary.candidates_venue_ready, 1);
  assert.equal(after.venue.summary.existing_verified, 1);
  assert.equal(after.venue.summary.existing_unverified, 14);
  const vc = after.venue.candidates.find((c) => c.name === '望花路西里社区居委会');
  assert.equal(vc.verify_status, 'site');
  assert.equal(vc.verify_status_label, '已实地核实');
  assert.equal(vc.venue_type, '社区配套用房');
  assert.equal(vc.monthly_rent, 4000);
  assert.equal(vc.venue_ready, true);
  const ve = after.venue.existing.find((e) => e.name === '望京街道养老服务中心餐桌');
  assert.equal(ve.open_status, 'open');
  assert.equal(ve.open_status_label, '营业');
  assert.equal(ve.verify_status_label, '已电话核实');
  assert.equal(ve.verified, true);

  // 成本：台账假设生效 + 该候选点台账运营方案生效
  assert.equal(after.cost.assumptions.values.dining_rate, 0.25);
  assert.equal(after.cost.assumptions.values.subsidy_per_meal, 6);
  assert.equal(after.cost.assumptions.sources.dining_rate, 'ledger_saved');
  const top = after.candidates.find((c) => c.name === '望花路西里社区居委会');
  assert.equal(top.cost.plan.seats, 60);
  assert.equal(top.cost.plan.monthly_rent, 4000);
  assert.equal(top.cost.plan.food_cost_per_meal, 7);
  assert.equal(top.cost.plan.meal_price, 16);
  assert.equal(top.cost.demand.dining_rate, 0.25);
  assert.equal(top.cost.demand.mode, 'allocated');
  assert.equal(top.cost.demand.theoretical_daily_meals, Math.round(top.metrics.covered_elderly * 0.25 * 1), '按距离理论日需求保留');
  assert.equal(top.cost.demand.daily_meals, 300, '成本按容量分配后的需求：封顶在日供餐能力 300 份/天');
  const allocTop = after.cost.allocation.facilities.find((f) => f.kind === 'candidate' && f.id === top.id);
  assert.equal(allocTop.capacity_daily, 300);
  assert.equal(allocTop.served_daily_meals, 300);
  assert.ok(after.cost.allocation.totals.demand_daily_meals > 0);
  assert.ok(Array.isArray(after.cost.optimizer.schemes));
  assert.equal(after.cost.optimizer.combos_total, 7, '3 个候选点的 1–3 点组合共 7 种');
  assert.equal(after.cost.optimizer.budget_capex, 200000, '未传预算时用配置默认预算');
  assert.equal(after.cost.optimizer.budget_is_default, true);
  assert.equal(after.cost.optimizer.feasible_count, 6, '默认改造投入 8 万/点、预算 20 万：3 个单点 + 3 个两点组合可行，三点组合超预算');
  assert.equal(top.venue_ready, true);
  assert.equal(top.verified, true);
  assert.equal(after.cost.by_candidate.length, after.candidates.length);
  assert.ok(after.cost.by_candidate.every((c) => c.per_meal.total_cost != null));
  assert.ok(after.cost.formulas.break_even_subsidy);

  // 仅已核实且无障碍/消防通过参与排序 → 只剩 1 个可参评
  const filtered = await runAudit({ street, demo: true, dataset_id: 'pilot-wangjing', threshold_min: 15, only_verified_candidates: true });
  assert.equal(filtered.venue.only_verified, true);
  assert.equal(filtered.candidates.length, 1);
  assert.equal(filtered.candidates[0].name, '望花路西里社区居委会');
  assert.equal(filtered.venue.summary.excluded_by_filter, 2);
  assert.equal(filtered.venue.summary.scored_candidates, 1);
  assert.equal(filtered.venue.candidates.length, 3, '被排除的候选点仍在场地清单里');
  assert.ok(filtered.credibility.warnings.some((w) => /筛选/.test(w.text)));
  assert.equal(filtered.credibility.venue_only_verified, true);
  assert.equal(filtered.credibility.candidates_venue_ready, 1);

  // 全部候选点均不可参评时：开启筛选得 0 个可评分并给出警告
  resetLedgerFile();
  const none = await runAudit({ street, demo: true, dataset_id: 'pilot-wangjing', threshold_min: 15, only_verified_candidates: true });
  assert.equal(none.candidates.length, 0);
  assert.equal(none.venue.summary.excluded_by_filter, 3);
  assert.ok(none.credibility.warnings.some((w) => /没有满足条件/.test(w.text)));

  // 恢复台账后再测请求覆盖成本假设（不写回台账）
  saveCostAssumptions(street, { dining_rate: 0.25, subsidy_per_meal: 6 }, cfg);
  const base = await runAudit({ street, demo: true, dataset_id: 'pilot-wangjing', threshold_min: 15 });
  const over = await runAudit({ street, demo: true, dataset_id: 'pilot-wangjing', threshold_min: 15, cost_assumptions: { dining_rate: 0.5 } });
  assert.equal(over.cost.assumptions.values.dining_rate, 0.5);
  assert.equal(over.cost.assumptions.sources.dining_rate, 'request_override');
  assert.equal(over.cost.assumptions.values.subsidy_per_meal, 6, '未覆盖的假设沿用台账值');
  const b0 = base.cost.by_candidate[0];
  const o0 = over.cost.by_candidate.find((c) => c.id === b0.id);
  assert.ok(o0.demand.theoretical_daily_meals > b0.demand.theoretical_daily_meals, '就餐率提高 → 按距离理论日需求增加');
  assert.ok(o0.demand.theoretical_monthly_meals > b0.demand.theoretical_monthly_meals);
  assert.equal(o0.demand.daily_meals, b0.demand.daily_meals, '分配餐数受日供餐能力封顶，不随理论需求增加');
  assert.ok(over.cost.allocation.totals.demand_daily_meals > base.cost.allocation.totals.demand_daily_meals, '就餐率提高 → 总需求餐数增加');
  assert.equal(getStreetLedger(street, cfg).cost_assumptions.dining_rate, 0.25, '请求覆盖不写回台账');

  // 上会建议模板包含场地与成本文案时，数字仍在事实白名单内
  const adv = templateAdvice({
    street, mode: 'live', threshold_min: 15, coverage: 0.6, covered_elderly: 1200, total_elderly: 2000,
    gap_communities: 0, gap_names: [],
    candidates: [{ id: 'A', name: '候选A', rank: 1, score: 0.9, delta_elderly: 20, reach_rate: 0.3, equity: 0.35, verify_label: '已实地核实', cost_per_meal: 10.5, break_even_subsidy: 0, monthly_total_cost: 19800 }],
    joint: { count: 1, ids: ['A'], baseline_coverage: 0.6, after_coverage: 0.61, delta_pp: 1, delta_elderly: 20 },
    compare: [{ threshold_min: 15, coverage: 0.6, gap_communities: 0, top1: { id: 'A', name: '候选A', delta_elderly: 20 }, joint: null }],
    venue: { candidates_total: 3, candidates_unverified: 2, existing_total: 15, existing_unverified: 14, only_verified: false },
    cost: { assumptions: { dining_rate: 0.3, meals_per_person_per_day: 1, days_per_month: 30 }, subsidy_per_meal: 5 },
    credibility: { existing_count: 15, sampling_count: 20, walk_pairs_real: 2, walk_pairs_planned: 4, walk_approx_ratio: 0.5, population_estimate_ratio: 1 },
  });
  const llmFacts = buildLlmFacts({
    street, mode: 'live', threshold_min: 15, coverage: 0.6, covered_elderly: 1200, total_elderly: 2000,
    gap_communities: 0, gap_names: [],
    candidates: [{ id: 'A', name: '候选A', rank: 1, score: 0.9, delta_elderly: 20, reach_rate: 0.3, equity: 0.35, verify_label: '已实地核实', cost_per_meal: 10.5, break_even_subsidy: 0, monthly_total_cost: 19800 }],
    joint: null,
    compare: [{ threshold_min: 15, coverage: 0.6, gap_communities: 0, top1: { id: 'A', name: '候选A', delta_elderly: 20 }, joint: null }],
    venue: { candidates_total: 3, candidates_unverified: 2, existing_total: 15, existing_unverified: 14, only_verified: false },
    cost: { assumptions: { dining_rate: 0.3, meals_per_person_per_day: 1, days_per_month: 30 }, subsidy_per_meal: 5 },
    credibility: { existing_count: 15, sampling_count: 20, walk_pairs_real: 2, walk_pairs_planned: 4, walk_approx_ratio: 0.5, population_estimate_ratio: 1 },
  });
  assert.deepEqual(validateAdviceNumbers(adv, extractNumbers(JSON.stringify(llmFacts))), [], '含场地/成本的模板数字全部来自事实');
  assert.match(adv.risks[1].text, /2\/3|15\/15/);
  assert.match(adv.risks[1].text, /示例参数/);
});

test('按容量分配：2 个采样点 / 2 个不同容量助餐点，手算顺延与未服务', () => {
  const cfg = loadConfig();
  // 采样点 s1 100 人、s2 200 人；就餐率 0.3、每人每天 1 餐 → 日需求 30 份、60 份
  const samples = [
    { id: 's1', name: '采样点1', loc: [116.47, 39.99], P: 100 },
    { id: 's2', name: '采样点2', loc: [116.471, 39.991], P: 200 },
  ];
  // 现有助餐点 f1：餐位数 10 × 日翻台 3 次 = 30 份/天；候选点 f2：日供餐能力 50 份/天
  const facilities = [
    ...existingFacilities([{ id: 'f1', name: '现有助餐点1', loc: [116.472, 39.992], seats: 10 }], 3),
    candidateFacility({ id: 'f2', name: '候选点2', loc: [116.473, 39.993] }, { daily_capacity: 50 }),
  ];
  assert.equal(facilities[0].capacity_daily, 30);
  assert.equal(facilities[0].capacity_unknown, false);
  assert.equal(facilities[1].capacity_daily, 50);
  // 步行时间（分钟）：s1 到 f1 5 分钟、到 f2 10 分钟；s2 到 f2 6 分钟、到 f1 8 分钟
  const walkMatrix = {
    s1: { f1: 5, f2: 10 },
    s2: { f1: 8, f2: 6 },
  };
  const al = allocateDemand({
    samples, facilities, thresholdMin: 15, cfg, walkMatrix,
    diningRate: 0.3, mealsPerPersonPerDay: 1, daysPerMonth: 30,
  });
  // 处理顺序：两点可达点都是 2 个 → 老人多的 s2 先分
  // s2 需求 60：最近 f2（6 分钟，容量 50）分 50 → f2 满；余 10 顺延到 f1（8 分钟，容量 30）分 10
  // s1 需求 30：最近 f1（5 分钟，剩 20）分 20 → f1 满；剩余 10 顺延到 f2（10 分钟）但 f2 已满 → 未服务 10
  const s1 = al.samples.find((x) => x.id === 's1');
  const s2 = al.samples.find((x) => x.id === 's2');
  assert.equal(s2.demand_daily_meals, 60);
  assert.equal(s2.served_daily_meals, 60);
  assert.equal(s2.unmet_daily_meals, 0);
  assert.deepEqual(s2.assignments.map((a) => [a.facility_id, a.daily_meals, a.walk_minutes]), [['f2', 50, 6], ['f1', 10, 8]]);
  assert.equal(s1.demand_daily_meals, 30);
  assert.equal(s1.served_daily_meals, 20);
  assert.equal(s1.unmet_daily_meals, 10);
  assert.deepEqual(s1.assignments.map((a) => [a.facility_id, a.daily_meals]), [['f1', 20]]);
  // 设施：f1 服务 10 + 20 = 30 份/天（利用率 1）；f2 服务 50 份/天（利用率 1）
  const f1 = al.facilities.find((x) => x.id === 'f1');
  const f2 = al.facilities.find((x) => x.id === 'f2');
  assert.equal(f1.served_daily_meals, 30);
  assert.equal(f1.served_monthly_meals, 900);
  assert.equal(f1.utilization, 1);
  assert.equal(f2.served_daily_meals, 50);
  assert.equal(f2.served_monthly_meals, 1500);
  assert.equal(f2.utilization, 1);
  // 老人按分到的餐数比例折算：f1 = 10/60×200 + 20/30×100 = 33.33 + 66.67 = 100；f2 = 50/60×200 = 166.67
  assert.equal(f1.served_elderly, 100);
  assert.equal(f2.served_elderly, 166.67);
  // 合计：需求 90、服务 80、未服务 10；服务老人 100 + 166.67 = 266.67
  assert.equal(al.totals.demand_daily_meals, 90);
  assert.equal(al.totals.served_daily_meals, 80);
  assert.equal(al.totals.served_monthly_meals, 2400);
  assert.equal(al.totals.unmet_daily_meals, 10);
  assert.equal(al.totals.served_elderly, 266.67);
  assert.equal(al.totals.unmet_elderly, 33.33);
  assert.equal(al.totals.coverage_by_demand, 0.8889);
  assert.ok(al.notes.some((x) => /未服务/.test(x)));
});

test('按容量分配：现有助餐点未填餐位数按不设上限并标注，可服务全部可达需求', () => {
  const cfg = loadConfig();
  const facilities = existingFacilities([{ id: 'e1', name: '未填餐位数食堂', loc: [116.47, 39.99] }], 3);
  assert.equal(facilities[0].capacity_daily, null);
  assert.equal(facilities[0].capacity_unknown, true);
  const al = allocateDemand({
    samples: [{ id: 's1', name: '采样点1', loc: [116.47, 39.99], P: 100 }],
    facilities,
    thresholdMin: 15, cfg,
    walkMatrix: { s1: { e1: 8 } },
    diningRate: 0.3, mealsPerPersonPerDay: 1, daysPerMonth: 30,
  });
  assert.equal(al.totals.demand_daily_meals, 30);
  assert.equal(al.totals.served_daily_meals, 30);
  assert.equal(al.totals.unmet_daily_meals, 0);
  assert.equal(al.facilities[0].capacity_daily, null);
  assert.equal(al.facilities[0].capacity_unknown, true);
  assert.equal(al.facilities[0].utilization, null);
  assert.ok(al.notes.some((x) => /未填餐位数/.test(x) && /不设上限/.test(x)));
});

test('预算内挑组合：手算可行组合、排序并列规则、预算边界与预算为 0', () => {
  const cfg = loadConfig();
  const assumptions = { dining_rate: 0.3, meals_per_person_per_day: 1, days_per_month: 30, delivery_share: 0.2, seat_turns_per_day: 3 };
  const samples = [
    { id: 's1', name: '采样点1', loc: [116.47, 39.99], P: 200 },
    { id: 's2', name: '采样点2', loc: [116.471, 39.991], P: 100 },
  ];
  // 现有 E：餐位数 10 × 3 = 30 份/天
  const existing = [{ id: 'E', name: '现有E', loc: [116.472, 39.992], seats: 10 }];
  // 候选 A：capex 10 万，月固定 3500，日供餐 100 份；候选 B：capex 5 万，月固定 2500，日供餐 100 份
  const planA = { capex: 100000, daily_capacity: 100, monthly_rent: 1000, labor_monthly: 2000, utilities_monthly: 500, food_cost_per_meal: 5, delivery_cost_per_meal: 2, seats: 20, meal_price: 10 };
  const planB = { capex: 50000, daily_capacity: 100, monthly_rent: 1000, labor_monthly: 1000, utilities_monthly: 500, food_cost_per_meal: 5, delivery_cost_per_meal: 2, seats: 20, meal_price: 10 };
  const candidates = [
    { id: 'A', name: '候选A', loc: [116.472, 39.992], plan: planA },
    { id: 'B', name: '候选B', loc: [116.472, 39.992], plan: planB },
  ];
  const walkMatrix = {
    s1: { E: 5, A: 6, B: 7 },
    s2: { E: 5, A: 6, B: 7 },
  };
  const base = { samples, existing, candidates, thresholdMin: 15, cfg, walkMatrix, assumptions };

  // 不补点：E 容量 30，s1 需求 60（先分）占满 E 的 30 → E 服务 30/60×200 = 100 人；s2 需求 30 未服务
  // 补任意一个候选点：s1 的 E 30 + A 30，s2 的 A 30 → 共服务 90 份/天 = 全部 300 位老人；新增服务 = 300 − 100 = 200 人
  // 月成本：A = 3500 + 5×60×30 + 2×0.2×60×30 = 3500 + 9000 + 720 = 13220
  //         B = 2500 + 9000 + 720 = 12220；A+B = 13220 + 2500（B 分到 0 份只有固定成本）= 15720
  const r = optimizePlan({ ...base, budgetCapex: 200000 });
  assert.equal(r.combos_total, 3, '2 个候选点的 1–2 点组合共 3 种');
  assert.equal(r.feasible_count, 3);
  assert.equal(r.budget_is_default, false);
  assert.equal(r.baseline.served_elderly, 100);
  assert.equal(r.baseline.served_daily_meals, 30);
  assert.equal(r.baseline.unmet_daily_meals, 60);
  assert.deepEqual(r.schemes.map((s) => s.ids.join('+')), ['B', 'A', 'A+B'], '新增服务老人相同（200 人）→ 按距离新增相同（0）→ 月总成本低者优先');
  assert.deepEqual(r.recommended.ids, ['B']);
  assert.equal(r.recommended.new_served_elderly, 200);
  assert.equal(r.recommended.new_covered_distance_elderly, 0);
  assert.equal(r.recommended.monthly_total_cost, 12220);
  assert.equal(r.recommended.capex_total, 50000);
  assert.equal(r.recommended.capex_per_new_served, 250);
  assert.equal(r.recommended.monthly_per_new_served, 61.1);
  const ab = r.schemes.find((s) => s.ids.length === 2);
  assert.equal(ab.capex_total, 150000);
  assert.equal(ab.monthly_total_cost, 15720);
  const memberB = ab.candidates.find((c) => c.id === 'B');
  assert.equal(memberB.served_daily_meals, 0, 'B 在该组合未分到需求，但仍计固定成本');
  assert.equal(memberB.fixed, 2500);
  assert.equal(memberB.monthly_total, 2500);

  // 预算边界：6 万 → 只有 B（5 万）可行；4 万 → 一套都没有，如实说明
  const onlyB = optimizePlan({ ...base, budgetCapex: 60000 });
  assert.equal(onlyB.feasible_count, 1);
  assert.deepEqual(onlyB.recommended.ids, ['B']);
  assert.equal(onlyB.budget_capex, 60000);
  const none = optimizePlan({ ...base, budgetCapex: 40000 });
  assert.equal(none.feasible_count, 0);
  assert.equal(none.recommended, null);
  assert.equal(none.schemes.length, 0);
  assert.ok(none.notes.some((x) => /没有可行组合/.test(x)));
  // 预算为 0：改造投入都大于 0 → 无可行组合，并说明预算为 0
  const zero = optimizePlan({ ...base, budgetCapex: 0 });
  assert.equal(zero.budget_capex, 0);
  assert.equal(zero.budget_is_default, false);
  assert.equal(zero.feasible_count, 0);
  assert.equal(zero.recommended, null);
  assert.ok(zero.notes.some((x) => /预算为 0/.test(x)));

  // 并列规则：两个候选点效果与成本完全相同 → 按 id 字典序取 P
  const tiePlan = { ...planA };
  const tie = optimizePlan({
    ...base,
    candidates: [
      { id: 'Q', name: '候选Q', loc: [116.472, 39.992], plan: tiePlan },
      { id: 'P', name: '候选P', loc: [116.472, 39.992], plan: tiePlan },
    ],
    budgetCapex: 200000,
  });
  assert.deepEqual(tie.recommended.ids, ['P']);
  assert.deepEqual(tie.schemes.map((s) => s.ids.join('+')), ['P', 'Q', 'Q+P']);

  // 12 个候选点、1–3 点组合共 298 种
  const many = Array.from({ length: 12 }, (_, i) => ({
    id: 'C' + (i + 1),
    name: '候选' + (i + 1),
    loc: [116.472, 39.992],
    plan: { ...planA, capex: 0 },
  }));
  const r12 = optimizePlan({ ...base, candidates: many, budgetCapex: 200000 });
  assert.equal(r12.candidate_count, 12);
  assert.equal(r12.combos_total, 298, 'C(12,1)+C(12,2)+C(12,3)=12+66+220=298');
  assert.equal(r12.feasible_count, 298);
});
