/**
 * venue.js — 阶段 3：候选场地台账与现有助餐点核查字段的纯校验 / 合并逻辑
 *
 * 字段默认全部「未核实 / 待核实」，自动抓取的 POI 不会因为能定位就被当成已核实。
 * 核实状态三档：unverified（未核实）→ phone（已电话核实）→ site（已实地核实）。
 * 候选点「可参与排序」= 已电话或已实地核实，且无障碍、消防都明确为满足（true）。
 */
import { PLAN_KEYS, sanitizePlanPatch } from '../calc/cost.js';

export const VERIFY_STATUSES = ['unverified', 'phone', 'site'];
export const VERIFY_LABELS = { unverified: '未核实', phone: '已电话核实', site: '已实地核实' };
export const OPEN_STATUSES = ['unknown', 'open', 'closed', 'suspended'];
export const OPEN_LABELS = { unknown: '待核实', open: '营业', closed: '停业', suspended: '暂停/装修' };

export function verifyLabel(status) {
  return VERIFY_LABELS[status] || VERIFY_LABELS.unverified;
}
export function openStatusLabel(status) {
  return OPEN_LABELS[status] || OPEN_LABELS.unknown;
}

function str(v, max) {
  if (typeof v !== 'string') return '';
  return v.trim().slice(0, max);
}
function numOrNull(v, min = 0, max = 1e12) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}
function tri(v) {
  if (v === true || v === 'true' || v === 1 || v === '1') return true;
  if (v === false || v === 'false' || v === 0 || v === '0') return false;
  return null;
}
function normalizeVerify(raw) {
  if (VERIFY_STATUSES.includes(raw?.verify_status)) return raw.verify_status;
  if (raw?.verified === true) return 'phone';
  return 'unverified';
}

/** 候选点场地 + 成本参数（缺省为 null / 空 / 未核实） */
export function sanitizeCandidateEntry(raw, cfg) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const planPatch = sanitizePlanPatch(r, cfg);
  const out = {
    venue_type: str(r.venue_type, 60),
    area_sqm: numOrNull(r.area_sqm, 0, 1e6),
    ownership: str(r.ownership, 120),
    contact: str(r.contact, 80),
    available_from: str(r.available_from, 60),
    accessible: tri(r.accessible),
    fire_safe: tri(r.fire_safe),
    operator: str(r.operator, 80),
    verify_status: normalizeVerify(r),
    verified_at: str(r.verified_at, 40),
    verify_note: str(r.verify_note, 240),
  };
  for (const key of PLAN_KEYS) out[key] = key in planPatch ? planPatch[key] : null;
  return out;
}

/** 现有助餐点核查字段 */
export function sanitizeExistingEntry(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    open_status: OPEN_STATUSES.includes(r.open_status) ? r.open_status : 'unknown',
    seats: (() => {
      const n = numOrNull(r.seats, 0, 1e5);
      return n === null ? null : Math.round(n);
    })(),
    operator: str(r.operator, 80),
    verify_status: normalizeVerify(r),
    verified_at: str(r.verified_at, 40),
    verify_note: str(r.verify_note, 240),
  };
}

/** 候选点是否可参与排序（已核实 + 无障碍 + 消防都满足） */
export function candidateReadiness(c) {
  const reasons = [];
  const status = VERIFY_STATUSES.includes(c?.verify_status) ? c.verify_status : 'unverified';
  if (status === 'unverified') reasons.push('场地未核实');
  if (c?.accessible !== true) reasons.push(c?.accessible === false ? '无障碍不满足' : '无障碍待核实');
  if (c?.fire_safe !== true) reasons.push(c?.fire_safe === false ? '消防不满足' : '消防待核实');
  return { venue_ready: reasons.length === 0, readiness_reasons: reasons };
}

/** 把场地 / 成本字段合并到候选点对象；台账保存值优先于数据集 / 请求里的旧值 */
export function mergeCandidateVenue(c, ledgerEntry, cfg) {
  const base = sanitizeCandidateEntry(c, cfg);
  const saved = ledgerEntry && typeof ledgerEntry === 'object' ? sanitizeCandidateEntry(ledgerEntry, cfg) : null;
  const merged = saved ? { ...base, ...saved } : base;
  const readiness = candidateReadiness(merged);
  return {
    ...c,
    ...merged,
    verified: merged.verify_status !== 'unverified',
    verify_label: verifyLabel(merged.verify_status),
    ...readiness,
  };
}

/** 把核查字段合并到现有助餐点对象 */
export function mergeExistingVenue(e, ledgerEntry) {
  const base = sanitizeExistingEntry(e);
  const saved = ledgerEntry && typeof ledgerEntry === 'object' ? sanitizeExistingEntry(ledgerEntry) : null;
  const merged = saved ? { ...base, ...saved } : base;
  return {
    ...e,
    ...merged,
    verified: merged.verify_status !== 'unverified',
    verify_label: verifyLabel(merged.verify_status),
    open_status_label: openStatusLabel(merged.open_status),
  };
}

/** 报告 venue.candidates 行（场地字段 + 是否入选 / 排名 / 是否可参评） */
export function venueCandidateRow(c) {
  const readiness = candidateReadiness(c);
  const row = {
    id: c.id,
    name: c.name,
    community: c.community || null,
    address: c.address || '',
    loc: c.loc || null,
    custom: !!c.custom,
    venue_type: c.venue_type || '',
    area_sqm: c.area_sqm ?? null,
    monthly_rent: c.monthly_rent ?? null,
    ownership: c.ownership || '',
    contact: c.contact || '',
    available_from: c.available_from || '',
    accessible: c.accessible ?? null,
    fire_safe: c.fire_safe ?? null,
    operator: c.operator || '',
    verify_status: c.verify_status || 'unverified',
    verify_status_label: verifyLabel(c.verify_status),
    verified: (c.verify_status || 'unverified') !== 'unverified',
    verified_at: c.verified_at || '',
    verify_note: c.verify_note || '',
    venue_ready: readiness.venue_ready,
    readiness_reasons: readiness.readiness_reasons,
  };
  for (const key of PLAN_KEYS) row[key] = c[key] ?? null;
  return row;
}

/** 报告 venue.existing 行 */
export function venueExistingRow(e) {
  return {
    id: e.id,
    name: e.name,
    address: e.address || '',
    loc: e.loc || null,
    type: e.type || '',
    source: e.source || '',
    year: e.year ?? null,
    open_status: e.open_status || 'unknown',
    open_status_label: openStatusLabel(e.open_status),
    seats: e.seats ?? null,
    operator: e.operator || '',
    verify_status: e.verify_status || 'unverified',
    verify_status_label: verifyLabel(e.verify_status),
    verified: (e.verify_status || 'unverified') !== 'unverified',
    verified_at: e.verified_at || '',
    verify_note: e.verify_note || '',
  };
}
