/**
 * amap.js — 高德能力统一入口
 *
 * 三通道（按 11-ai-build-spec.md §3 的顺序）：
 *   ① 高德 MCP（AMS MCP_ENDPOINT 配置了才用；Streamable HTTP JSON-RPC）
 *   ② Web 服务 API（v3/place/around · v3/place/text · v3/geocode/geo · v3/geocode/regeo
 *                     v3/direction/walking · v3/weather/weatherInfo · v3/place/detail）
 *   ③ 缓存 / 演示数据（无 Key 时）
 *
 * 每次调用都写 logs/calls.log（见 logger.js）。
 * 端点溯源（2026-12-26 16:03 抓官方页 200）：
 *   - 搜索 POI: https://lbs.amap.com/api/webservice/guide/api/search
 *   - 路径规划: https://lbs.amap.com/api/webservice/guide/api/direction  → 步行官方基础 URL 是
 *              https://restapi.amap.com/v3/direction/walking（不是 v5；v5 未在官方页核实）
 *   - 地理/逆地理: https://lbs.amap.com/api/webservice/guide/api/georegeo
 *   - 天气: https://lbs.amap.com/api/webservice/guide/api/weatherinfo
 *   - MCP 12 项: https://lbs.amap.com/api/mcp-server/summary
 */
import { logCall } from './logger.js';

const WEB = 'https://restapi.amap.com';
const TIMEOUT_MS = 5000;
const WEB_GAP_MS = 350; // 高德个人 Key 有 QPS 限制，请求间留点间隔避免触发 10021
let lastWebCall = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function hasWebKey() {
  return !!process.env.AMAP_WEB_KEY;
}
export function hasMcp() {
  return !!process.env.MCP_ENDPOINT;
}
export function isDemoOnly() {
  return process.env.DEMO_ONLY === '1' || !hasWebKey();
}

function withTimeout(p, ms) {
  return Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)),
  ]);
}

/** 调 Web 服务 API 的一个工具 */
async function callWeb(tool, params) {
  const key = process.env.AMAP_WEB_KEY;
  if (!key) throw new Error('NO_WEB_KEY');
  let url = '';
  switch (tool) {
    case 'geocode':
      url = `${WEB}/v3/geocode/geo?address=${encodeURIComponent(params.address)}&city=${encodeURIComponent(params.city || '')}`;
      break;
    case 'regeo':
      url = `${WEB}/v3/geocode/regeo?location=${params.location}&extensions=all&radius=${params.radius ?? 200}`;
      break;
    case 'inputtips':
      url = `${WEB}/v3/assist/inputtips?keywords=${encodeURIComponent(params.keywords || '')}&location=${params.location || ''}&city=${encodeURIComponent(params.city || '')}&datatype=all`;
      break;
    case 'place_around':
      url = `${WEB}/v3/place/around?location=${params.location}&keywords=${encodeURIComponent(params.keywords || '')}&radius=${params.radius ?? 1500}&offset=${params.offset ?? 25}&extensions=all&page=${params.page ?? 1}`;
      break;
    case 'place_text':
      url = `${WEB}/v3/place/text?keywords=${encodeURIComponent(params.keywords || '')}&city=${encodeURIComponent(params.city || '')}&citylimit=${params.citylimit ?? 'true'}&offset=${params.offset ?? 25}&page=${params.page ?? 1}`;
      break;
    case 'direction_walking':
      url = `${WEB}/v3/direction/walking?origin=${params.origin}&destination=${params.destination}`;
      break;
    case 'weather':
      url = `${WEB}/v3/weather/weatherInfo?city=${params.city || '110105'}&extensions=base`;
      break;
    case 'place_detail':
      url = `${WEB}/v3/place/detail?id=${encodeURIComponent(params.id)}`;
      break;
    default:
      throw new Error('unknown tool: ' + tool);
  }
  url += `&key=${key}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = WEB_GAP_MS - (Date.now() - lastWebCall);
    if (wait > 0) await sleep(wait);
    lastWebCall = Date.now();
    const res = await withTimeout(fetch(url), TIMEOUT_MS);
    const data = await res.json();
    if (String(data.status) === '1') return { data, http: res.status };
    const code = String(data.infocode || '');
    if (code === '10021' && attempt < 3) {
      await sleep(400 * (attempt + 1));
      continue;
    }
    throw new Error(`amap error: ${data.info || 'unknown'} (${code})`);
  }
}

/** 调 MCP（若配置了 MCP_ENDPOINT）：Streamable HTTP JSON-RPC tools/call */
async function callMcp(toolName, params) {
  const endpoint = process.env.MCP_ENDPOINT;
  if (!endpoint) throw new Error('NO_MCP');
  const body = {
    jsonrpc: '2.0', id: Date.now(), method: 'tools/call',
    params: { name: toolName, arguments: params },
  };
  const res = await withTimeout(
    fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) }),
    TIMEOUT_MS
  );
  const text = await res.text();
  // 解析 SSE（data: {...}）或纯 JSON
  let json;
  if (text.trim().startsWith('data:')) {
    const line = text.split('\n').find((l) => l.startsWith('data:'));
    json = JSON.parse(line.slice(5).trim());
  } else json = JSON.parse(text);
  if (json.error) throw new Error('mcp error: ' + (json.error.message || 'unknown'));
  return { data: json.result, http: res.status };
}

const MCP_TOOL_NAMES = {
  geocode: '地理编码', regeo: '逆地理编码', inputtips: '输入提示', place_around: '周边搜索', place_text: '关键词搜索',
  direction_walking: '步行路径规划', weather: '天气查询', place_detail: '详情搜索',
};

/** 统一 invoke：MCP → Web → 抛错（上层再降级缓存/演示） */
export async function invoke(tool, params) {
  const t0 = Date.now();
  if (hasMcp()) {
    try {
      const { data, http } = await callMcp(MCP_TOOL_NAMES[tool] || tool, params);
      logCall({ tool, params, returned: countOf(tool, data), elapsed_ms: Date.now() - t0, http_status: http, channel: 'mcp', cached: false });
      return { data, channel: 'mcp' };
    } catch (e) {
      logCall({ tool, params, returned: 0, elapsed_ms: Date.now() - t0, http_status: 0, channel: 'mcp', cached: false, note: 'MCP 失败→降级 Web API: ' + e.message });
    }
  }
  try {
    const { data, http } = await callWeb(tool, params);
    logCall({ tool, params, returned: countOf(tool, data), elapsed_ms: Date.now() - t0, http_status: http, channel: 'webapi', cached: false });
    return { data, channel: 'webapi' };
  } catch (e) {
    logCall({ tool, params, returned: 0, elapsed_ms: Date.now() - t0, http_status: 0, channel: 'webapi', cached: false, note: 'Web API 失败: ' + e.message });
    throw e;
  }
}

function countOf(tool, data) {
  if (!data) return 0;
  const d = data.data ?? data;
  if (tool === 'place_around' || tool === 'place_text') return (d.pois || []).length;
  if (tool === 'geocode') return (d.geocodes || []).length;
  if (tool === 'inputtips') return (d.tips || []).length;
  if (tool === 'direction_walking') return (d.route?.paths || []).length;
  if (tool === 'weather') return (d.lives || []).length;
  return 1;
}

export function parseLoc(s) {
  if (Array.isArray(s)) return s;
  if (typeof s === 'string') { const [a, b] = s.split(',').map(Number); return [a, b]; }
  return [0, 0];
}