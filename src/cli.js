/**
 * cli.js — 命令行跑一次审计：`npm run audit:cli -- 望京街道 15 15,10`
 * 输出：report JSON 摘要（覆盖率 / 缺口 / 候选点排序）
 */
import { runAudit } from './service/auditService.js';

const street = process.argv[2] || '望京街道';
const threshold = Number(process.argv[3] || 15);
const r = await runAudit({ street, threshold_min: threshold });
console.log('street:', r.meta.street, '| mode:', r.meta.mode, '| threshold:', r.meta.threshold_min);
console.log('coverage:', (r.coverage.value * 100).toFixed(1) + '%', '| gaps:', r.overview.kpi.gap_communities, '| total elderly(est):', r.coverage.denominator_elderly);
console.log('candidates:', r.candidates.map((c) => `${c.rank}.${c.id} ${c.name} score=${c.metrics.score} Δ=${c.delta_vs_baseline.covered_elderly}`).join(' | '));
console.log('one_liner:', r.overview.one_liner);