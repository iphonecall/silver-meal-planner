/**
 * ledger.js — 阶段 3/4 场地与成本台账的本地持久化（data/venue-ledger.json）
 *
 * 结构（venue-ledger/v1）：
 * {
 *   schema: 'venue-ledger/v1',
 *   updated_at: ISO,
 *   streets: {
 *     [街道名]: {
 *       existing: { [名称]: { open_status, seats, operator, verify_status, verified_at, verify_note, updated_at } },
 *       candidates: { [名称]: { 场地字段 + 成本参数 + updated_at } },
 *       cost_assumptions: { dining_rate, meals_per_person_per_day, days_per_month, delivery_share, seat_turns_per_day, subsidy_per_meal }
 *     }
 *   }
 * }
 * 页面填写的场地信息与成本参数保存后刷新仍在；只认本地文件，不编造数据。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../calc/scoring.js';
import { sanitizeAssumptionsPatch } from '../calc/cost.js';
import { sanitizeCandidateEntry, sanitizeExistingEntry } from './venue.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');
export const LEDGER_SCHEMA = 'venue-ledger/v1';

export function ledgerFilePath() {
  return process.env.VENUE_LEDGER_FILE || join(ROOT, 'data', 'venue-ledger.json');
}

export function ledgerKey(name) {
  return String(name ?? '').trim().slice(0, 80);
}

function emptyFile() {
  return { schema: LEDGER_SCHEMA, updated_at: '', streets: {} };
}

function readFileLedger() {
  try {
    const file = ledgerFilePath();
    if (!existsSync(file)) return emptyFile();
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.streets || typeof raw.streets !== 'object') return emptyFile();
    if (raw.schema !== LEDGER_SCHEMA) return emptyFile();
    return raw;
  } catch {
    return emptyFile();
  }
}

function writeFileLedger(data) {
  const file = ledgerFilePath();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, file);
}

function streetBucket(file, street, create = false) {
  const key = String(street || '').trim().slice(0, 80);
  if (!key) return null;
  if (!file.streets[key] && create) file.streets[key] = {};
  return file.streets[key] || null;
}

/** 读取某个街道的台账（已按当前校验规则清洗；没有记录时返回空对象） */
export function getStreetLedger(street, cfg = null) {
  const c = cfg || loadConfig();
  const file = readFileLedger();
  const bucket = streetBucket(file, street) || {};
  const candidates = {};
  for (const [k, v] of Object.entries(bucket.candidates || {})) {
    if (!k || !v || typeof v !== 'object') continue;
    candidates[k] = sanitizeCandidateEntry(v, c);
  }
  const existing = {};
  for (const [k, v] of Object.entries(bucket.existing || {})) {
    if (!k || !v || typeof v !== 'object') continue;
    existing[k] = sanitizeExistingEntry(v);
  }
  return {
    street: String(street || '').trim().slice(0, 80),
    candidates,
    existing,
    cost_assumptions: sanitizeAssumptionsPatch(bucket.cost_assumptions || {}, c),
    updated_at: file.updated_at || '',
  };
}

/** 保存候选点场地 / 成本字段：缺省字段沿用旧值，显式传入 null 表示清空 */
export function upsertCandidate(street, key, data, cfg = null) {
  const c = cfg || loadConfig();
  const k = ledgerKey(key);
  if (!k) throw new Error('候选点名称不能为空');
  const file = readFileLedger();
  const bucket = streetBucket(file, street, true);
  if (!bucket) throw new Error('street 参数非法');
  bucket.candidates = bucket.candidates || {};
  const old = bucket.candidates[k] && typeof bucket.candidates[k] === 'object' ? bucket.candidates[k] : {};
  const merged = { ...old, ...(data && typeof data === 'object' ? data : {}) };
  const entry = sanitizeCandidateEntry(merged, c);
  entry.updated_at = new Date().toISOString();
  bucket.candidates[k] = entry;
  file.schema = LEDGER_SCHEMA;
  file.updated_at = entry.updated_at;
  writeFileLedger(file);
  return { ...entry };
}

/** 保存现有助餐点核查字段 */
export function upsertExisting(street, key, data) {
  const k = ledgerKey(key);
  if (!k) throw new Error('现有助餐点名称不能为空');
  const file = readFileLedger();
  const bucket = streetBucket(file, street, true);
  if (!bucket) throw new Error('street 参数非法');
  bucket.existing = bucket.existing || {};
  const old = bucket.existing[k] && typeof bucket.existing[k] === 'object' ? bucket.existing[k] : {};
  const merged = { ...old, ...(data && typeof data === 'object' ? data : {}) };
  const entry = sanitizeExistingEntry(merged);
  entry.updated_at = new Date().toISOString();
  bucket.existing[k] = entry;
  file.schema = LEDGER_SCHEMA;
  file.updated_at = entry.updated_at;
  writeFileLedger(file);
  return { ...entry };
}

/** 保存全街道共用的成本假设（就餐率 / 餐次 / 月天数 / 配送比例 / 翻台次数 / 补贴标准） */
export function saveCostAssumptions(street, data, cfg = null) {
  const c = cfg || loadConfig();
  const file = readFileLedger();
  const bucket = streetBucket(file, street, true);
  if (!bucket) throw new Error('street 参数非法');
  const old = bucket.cost_assumptions && typeof bucket.cost_assumptions === 'object' ? bucket.cost_assumptions : {};
  const patch = sanitizeAssumptionsPatch(data, c);
  const merged = { ...old, ...patch };
  bucket.cost_assumptions = sanitizeAssumptionsPatch(merged, c);
  file.schema = LEDGER_SCHEMA;
  file.updated_at = new Date().toISOString();
  writeFileLedger(file);
  return { ...bucket.cost_assumptions };
}

/** 清空台账（仅测试用） */
export function resetLedgerFile() {
  const file = ledgerFilePath();
  if (existsSync(file)) writeFileSync(file, JSON.stringify(emptyFile(), null, 2), 'utf8');
}
