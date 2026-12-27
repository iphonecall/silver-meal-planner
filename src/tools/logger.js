/**
 * logger.js — 调用日志（calls.log，JSON Lines；同时支持 CSV 导出）
 * 字段：ts / tool / params_hash / returned / elapsed_ms / http_status / channel / cached
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const LOG_DIR = join(__dirname, '..', '..', 'logs');
export const LOG_FILE = join(LOG_DIR, 'calls.log');

function ensureLog() {
  if (!existsSync(LOG_DIR)) mkdirSync(LOG_DIR, { recursive: true });
  if (!existsSync(LOG_FILE)) writeFileSync(LOG_FILE, '', 'utf8');
}

export function paramsHash(params) {
  const s = JSON.stringify(params || {});
  return createHash('sha1').update(s).digest('hex').slice(0, 8);
}

export function logCall({ tool, params, returned = 0, elapsed_ms = 0, http_status = 200, channel = 'calc', cached = false, note = '' }) {
  ensureLog();
  const row = {
    ts: new Date().toISOString(),
    tool,
    params_hash: paramsHash(params),
    params_summary: sumarize(params),
    returned,
    elapsed_ms,
    http_status,
    channel,
    cached: !!cached,
    note,
  };
  appendFileSync(LOG_FILE, JSON.stringify(row) + '\n', 'utf8');
  return row;
}

function sumarize(p) {
  if (!p) return '';
  const keys = ['keywords', 'address', 'city', 'location', 'radius', 'origin', 'destination', 'id'];
  return keys
    .filter((k) => p[k] !== undefined)
    .map((k) => `${k}=${p[k]}`)
    .join(' & ')
    .slice(0, 120);
}

export function readCalls(limit = 200) {
  try {
    if (!existsSync(LOG_FILE)) return [];
    const lines = readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
  } catch { return []; }
}

export function callsCsv(limit = 500) {
  const rows = readCalls(limit);
  const cols = ['ts', 'tool', 'params_hash', 'params_summary', 'returned', 'elapsed_ms', 'http_status', 'channel', 'cached', 'note'];
  const header = cols.join(',');
  const body = rows
    .map((r) => cols.map((c) => `"${String(r[c] ?? '').replace(/"/g, '""')}"`).join(','))
    .join('\n');
  return header + '\n' + body;
}

export function callsSummary() {
  const rows = readCalls(1000);
  const by = {};
  for (const r of rows) {
    const b = (by[r.tool] ||= { tool: r.tool, count: 0, returned: 0, elapsed_ms: 0 });
    b.count += 1; b.returned += r.returned || 0; b.elapsed_ms += r.elapsed_ms || 0;
  }
  return { total: rows.length, by_tool: Object.values(by).sort((a, b) => b.count - a.count), latest: rows[0]?.ts || null };
}