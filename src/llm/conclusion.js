/**
 * conclusion.js —— 一句话结论生成（LLM 只润色，不算数、不补数字）
 * 无 LLM_API_KEY / 大模型不可用时用内置模板，保证不依赖 LLM 也能出报告。
 *
 * 性能与稳定性：
 *   - 默认只允许首次实时取数时尝试 LLM（allow_llm），阈值/权重/候选点重算直接用模板，避免网络拖慢交互；
 *   - 成功结果按输入指纹缓存；
 *   - 失败/超时进入熔断（见 client.js），期间不再请求 LLM。
 */
import { callLlm } from './client.js';

export function templateOneLiner({ street, coverage, gapList, candidates, threshold_min: T }) {
  const gapsArr = gapList.filter((g) => !g.reachable);
  const gaps = gapsArr.length;
  const unmatched = gapsArr.some((g) => g.matched === false);
  const gapTxt = unmatched ? `${gaps} 个采样点存在缺口（未匹配到真实社区）` : `${gaps} 个社区存在缺口`;
  const top = candidates?.[0];
  const topTxt = top ? `；首选 ${top.name}（Δ+${top.delta_vs_baseline?.covered_elderly ?? 0} 位老人）` : '';
  return `「${street}」现有助餐点步行 ${T} 分钟覆盖约 ${(coverage * 100).toFixed(0)}% 的老人（估算），${gapTxt}${topTxt}。`;
}

export async function makeOneLiner({ street, coverage, gapList, candidates, totalElderly, threshold_min: T = 15, allow_llm = true }) {
  const template = templateOneLiner({ street, coverage, gapList, candidates, threshold_min: T });
  const gapsArr = gapList.filter((g) => !g.reachable);
  const gaps = gapsArr.length;
  const unmatched = gapsArr.some((g) => g.matched === false);
  const gapLabel = unmatched ? '个采样点（未匹配到真实社区）' : '个社区';
  const top = candidates?.[0];

  const key = 'one|' + JSON.stringify({
    street, coverage: +Number(coverage).toFixed(4), gaps, T, unmatched,
    topId: top?.id || null, topName: top?.name || null,
    delta: top?.delta_vs_baseline?.covered_elderly ?? null,
    totalElderly,
  });

  const prompt = `你是「银发助餐点规划师」的报告撰写助手。只允许使用给定 JSON 中的数字，不得新增任何数字或事实。用 ≤50 个汉字写一句话结论，必须包含：步行 ${T} 分钟覆盖率、缺口数量（单位：${gapLabel}，不得改写成其他单位）、首选候选点。\nJSON: ${JSON.stringify({ street, coverage: +Number(coverage).toFixed(4), gaps, gap_label: gapLabel, totalElderly, top: top ? { id: top.id, name: top.name, delta_elderly: top.delta_vs_baseline?.covered_elderly ?? 0 } : null })}`;

  const r = await callLlm({ key, prompt, maxTokens: 90, allow: allow_llm, timeoutMs: 2500 });
  if (r.ok) return { text: r.text.slice(0, 120), by: 'llm' };
  if (r.reason === 'no-key' || r.reason === 'not-allowed') return { text: template, by: 'template' };
  if (r.reason === 'circuit-open') return { text: template, by: 'template(circuit-open)' };
  return { text: template, by: 'template(fallback)' };
}
