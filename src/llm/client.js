/**
 * client.js —— 大模型调用统一入口（OpenAI 兼容 /chat/completions）
 *
 * 约定：
 *   - 只负责「把提示词发出去、拿回文本」，不做业务判断；
 *   - 超时 4 秒默认；失败后进入 5 分钟熔断，期间直接返回失败（不重复卡超时）；
 *   - 成功结果按 key 缓存；错误原因只记状态码/网络/超时，不记录密钥。
 * 上层（conclusion.js / advice.js）在失败时一律退回确定性模板，报告里如实标注。
 */
const DEFAULT_TIMEOUT_MS = 4000;
const FAIL_COOLDOWN_MS = 5 * 60 * 1000;
const cache = new Map();
let failAt = 0;
let lastError = '';

function getTimeoutMs(override) {
  const t = Number(override) || Number(process.env.LLM_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  return Math.max(800, Math.min(15000, t));
}

function circuitOpen() {
  return failAt > 0 && Date.now() - failAt < FAIL_COOLDOWN_MS;
}

export function llmStatus() {
  return {
    configured: !!process.env.LLM_API_KEY,
    circuit_open: circuitOpen(),
    last_error: circuitOpen() ? (lastError || 'unavailable') : '',
  };
}

/** 重置熔断/缓存（仅测试用） */
export function resetLlmState() {
  failAt = 0;
  lastError = '';
  cache.clear();
}

/**
 * @returns {Promise<{ok:true,text:string,cached?:boolean} | {ok:false,reason:string}>}
 */
export async function callLlm({ key, prompt, system, maxTokens = 300, allow = true, timeoutMs }) {
  const apiKey = process.env.LLM_API_KEY;
  if (!apiKey) return { ok: false, reason: 'no-key' };
  // 先查缓存：之前成功生成过的结果可以直接复用，不受本次是否允许发起新请求的影响
  if (cache.has(key)) return { ok: true, text: cache.get(key), cached: true };
  if (!allow) return { ok: false, reason: 'not-allowed' };
  if (circuitOpen()) return { ok: false, reason: 'circuit-open' };

  const base = (process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const url = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
  const model = process.env.LLM_MODEL || 'gpt-4o-mini';
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: prompt });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), getTimeoutMs(timeoutMs));
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, temperature: 0.2, max_tokens: maxTokens, messages }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      failAt = Date.now();
      lastError = `http ${res.status}`;
      return { ok: false, reason: lastError };
    }
    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content;
    const text = typeof raw === 'string' ? raw.trim() : Array.isArray(raw) ? raw.map((p) => p?.text || '').join('').trim() : '';
    if (!text) {
      failAt = Date.now();
      lastError = 'empty';
      return { ok: false, reason: 'empty' };
    }
    failAt = 0;
    lastError = '';
    if (cache.size > 80) cache.clear();
    cache.set(key, text);
    return { ok: true, text };
  } catch (e) {
    failAt = Date.now();
    const aborted = e?.name === 'AbortError' || /abort/i.test(String(e?.message || ''));
    lastError = aborted ? 'timeout' : 'network';
    return { ok: false, reason: lastError };
  } finally {
    clearTimeout(timer);
  }
}
