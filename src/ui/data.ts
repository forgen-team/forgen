/**
 * `forgen ui` 의 읽기 모델과 쓰기 동작. HTTP 는 모른다(server.ts 가 부른다).
 *
 * 읽기: 기존 JSON 빌더(buildRuleList·healthWithHistory·buildEvents)를 그대로 쓴다 — 숫자 정의를 새로 만들지 않는다.
 * 쓰기: 끄기/켜기는 CLI 와 같은 판정(decideToggle), 새 규칙은 `forgen way import` 와 같은 절차
 *       (parseWayJson → planImport → createSnapshot('pre-way-import') → applyImport).
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildRuleList, type RuleListItem } from '../core/rule-list-json.js';
import { healthWithHistory } from '../core/metrics-history.js';
import { buildEvents } from '../core/events-json.js';
import { STATE_DIR } from '../core/paths.js';
import { maskQuote } from '../audit/quote.js';
import { loadAllRules, saveRule } from '../store/rule-store.js';
import { withStatusChange } from '../store/rule-lifecycle.js';
import { decideToggle, toggleReason, type ToggleTarget } from '../engine/rule-toggle.js';
import { createSnapshot } from '../engine/rule-recovery-cli.js';
import { applyImport, parseWayJson, planImport } from '../way/io.js';
import { withFileLock } from '../hooks/shared/file-lock.js';

const DAY = 86_400_000;
export const WINDOW_DAYS = 30;
export const CATEGORIES = ['workflow', 'quality', 'autonomy', 'communication', 'safety'] as const;
export type Category = (typeof CATEGORIES)[number];
export const MAX_STATEMENT = 500;
export const MAX_TOGGLE_IDS = 200;
export const PREVIEW_TTL_MS = 10 * 60_000;
const MAX_PREVIEWS = 50;

// ── 읽기 ──

export type RuleGroup = 'said' | 'found' | 'imported' | 'other';

export interface UiRuleRow {
  id: string;
  statement: string;
  group: RuleGroup;
  category: string;
  strength: string;
  status: string;
  enforce: string;
  inject: number;
  blocks30: number;
  /** 목록에서 골라 끌 수 있는가: hard 가 아니고 켜져 있을 때만. */
  selectable: boolean;
  createdAt: string;
}

export interface UiHealth {
  windowDays: number;
  active: number;
  corrections: number;
  blocks: number;
  bypasses: number;
  topBlocking: Array<{ id: string; statement: string | null; blocks: number }>;
}

export function groupOf(r: Pick<RuleListItem, 'origin' | 'source'>): RuleGroup {
  if (r.origin === 'user') return 'said';
  if (r.origin === 'mined') return 'found';
  if (r.source === 'imported') return 'imported';
  return 'other';
}

function toRow(r: RuleListItem, blocks: Map<string, number>): UiRuleRow {
  return {
    id: r.id, statement: r.statement, group: groupOf(r), category: r.category, strength: r.strength,
    status: r.status, enforce: r.enforce.label, inject: r.counts.inject, blocks30: blocks.get(r.id) ?? 0,
    selectable: r.strength !== 'hard' && r.status === 'active', createdAt: r.createdAt,
  };
}

/** 목록 + 건강 요약. 건강은 한 번만 계산하고(기록하지 않음, record:false) 30일 차단 수를 행에 붙인다. */
export function overview(now = Date.now()): { rules: UiRuleRow[]; health: UiHealth } {
  const list = buildRuleList({ now });
  const h = healthWithHistory({ days: WINDOW_DAYS, now, record: false });
  const blocks = new Map(h.top.blockingAll.map((b) => [b.ruleId, b.blocks]));
  const byId = new Map(list.rules.map((r) => [r.id, r]));
  const rules = list.rules.map((r) => toRow(r, blocks));
  return {
    rules,
    health: {
      windowDays: WINDOW_DAYS,
      active: h.rules.active.total,
      corrections: h.flow.correctionsUser + h.flow.correctionsMined,
      blocks: h.flow.blocks,
      bypasses: h.flow.bypasses,
      topBlocking: h.top.blockingAll.slice(0, 5).map((b) => ({ id: b.ruleId, statement: byId.get(b.ruleId)?.statement ?? null, blocks: b.blocks })),
    },
  };
}

export interface UiRuleDetail {
  rule: UiRuleRow;
  trigger: string;
  scope: string;
  projects: string[];
  updatedAt: string;
  counts: { inject: number; violation: number; bypass: number };
  lastInjectAt: string | null;
  lastViolationAt: string | null;
  statusHistory: RuleListItem['statusHistory'];
  /** 근거 인용: masked 는 비밀·이메일을 가린 한 줄(기본 표시), full 은 펼쳤을 때. */
  evidence: Array<{ id: string; at: string | null; kind: string; masked: string | null; full: string | null }>;
  evidenceTruncated: number;
  recent: Array<{ at: string; kind: string }>;
}

export function ruleDetail(id: string, now = Date.now()): UiRuleDetail | null {
  const r = buildRuleList({ now }).rules.find((x) => x.id === id);
  if (!r) return null;
  const h = healthWithHistory({ days: WINDOW_DAYS, now, record: false });
  const blocks = new Map(h.top.blockingAll.map((b) => [b.ruleId, b.blocks]));
  const ev = buildEvents({ since: now - WINDOW_DAYS * DAY, now });
  const recent = ev.events.filter((e) => e.ruleId === id).slice(-20).reverse().map((e) => ({ at: e.at, kind: e.kind }));
  return {
    rule: toRow(r, blocks), trigger: r.trigger, scope: r.scope, projects: r.projects, updatedAt: r.updatedAt,
    counts: r.counts, lastInjectAt: r.lastInjectAt, lastViolationAt: r.lastViolationAt, statusHistory: r.statusHistory,
    evidence: r.evidence.map((e) => ({ id: e.id, at: e.at, kind: e.kind, masked: e.summary === null ? null : maskQuote(e.summary, 200), full: e.summary })),
    evidenceTruncated: r.evidenceTruncated, recent,
  };
}

// ── 쓰기 직렬화 ──

export class BusyError extends Error { constructor() { super('busy'); this.name = 'BusyError'; } }

/**
 * 쓰기는 한 번에 하나. 이 프로세스 안에서 진행 중이면 바로 BusyError(→ 409),
 * 다른 `forgen ui` 프로세스가 쓰는 중이면(같은 잠금 파일) 짧게 기다렸다가 BusyError.
 */
export class WriteGate {
  private active = false;
  constructor(private readonly lockTarget = path.join(STATE_DIR, 'ui-write'), private readonly lockTimeoutMs = 500) {}

  get busy(): boolean { return this.active; }

  async run<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.active) throw new BusyError();
    this.active = true;
    try {
      fs.mkdirSync(path.dirname(this.lockTarget), { recursive: true });
      return await withFileLock(this.lockTarget, fn, { timeoutMs: this.lockTimeoutMs, staleMs: 60_000 });
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('File lock timeout')) throw new BusyError();
      throw e;
    } finally {
      this.active = false;
    }
  }
}

// ── 끄기/켜기 ──

export type ToggleOutcome = 'done' | 'already' | 'hard' | 'not-found' | 'ambiguous' | 'not-revivable';
export interface ToggleResult { id: string; outcome: ToggleOutcome }

/** ids 하나하나를 CLI 와 같은 판정으로. 성공한 것만 쓴다(by='cli', reason 'user: … (forgen ui)'). */
export function toggleRules(ids: readonly string[], to: ToggleTarget): ToggleResult[] {
  const out: ToggleResult[] = [];
  for (const id of ids) {
    const d = decideToggle(loadAllRules(), id, to);
    if (d.kind === 'ok') {
      const { reason, by } = toggleReason(to, 'ui');
      saveRule(withStatusChange(d.rule, to, reason, by));
      out.push({ id, outcome: 'done' });
    } else {
      out.push({ id, outcome: d.kind });
    }
  }
  return out;
}

// ── 새 규칙: 미리보기 → 추가 ──

export interface PreviewView {
  previewId: string | null;
  expiresAt: string | null;
  added: string[];
  ignored: string[];
  errors: string[];
  warnings: string[];
  canAdd: boolean;
}

interface StoredPreview { hash: string; at: number; doc: string; itemId: string }

const hashOf = (text: string, category: string) => createHash('sha256').update(`${category}\0${text}`).digest('hex');

/** 한 항목짜리 forgen-way/1 문서(handoff 가 `forgen way import` 에 넘기던 것과 같은 모양). */
function wayDoc(text: string, category: Category, itemId: string, now: number): string {
  return JSON.stringify({
    schema: 'forgen-way/1', generator: 'forgen-ui', generated_at: new Date(now).toISOString(),
    items: [{
      id: itemId, kind: 'rule', statement: text, applies_when: text.slice(0, 40), why: 'forgen ui 에서 직접 추가',
      projects: [], strength: 'default', provenance: { kind: 'imported', from: 'forgen-ui' }, enforceable: false,
      status: 'active', category,
    }],
  });
}

export function normalizeInput(raw: { text?: unknown; category?: unknown }): { text: string; category: Category } | { error: string } {
  const text = typeof raw.text === 'string' ? raw.text.replace(/\s+/g, ' ').trim() : '';
  if (!text) return { error: '규칙 문장을 적어 주세요.' };
  if (text.length > MAX_STATEMENT) return { error: `규칙 문장은 ${MAX_STATEMENT}자까지예요.` };
  const category = raw.category;
  if (typeof category !== 'string' || !(CATEGORIES as readonly string[]).includes(category)) return { error: '분류를 골라 주세요.' };
  return { text, category: category as Category };
}

function plan(doc: string, itemId: string) {
  const parsed = parseWayJson(doc);
  if (!parsed.ok) return { parsed, plan: null, strip: (s: string) => s };
  const strip = (s: string) => s.split(`${itemId}: `).join('').split(`${itemId.slice(0, 8)}: `).join('');
  return { parsed, plan: planImport(parsed.items, loadAllRules()), strip };
}

export class RuleAdder {
  private readonly previews = new Map<string, StoredPreview>();
  constructor(private readonly now: () => number = Date.now) {}

  /** 읽기만 한다(아무것도 쓰지 않음). 추가할 수 있으면 previewId 를 돌려준다. */
  preview(text: string, category: Category): PreviewView {
    const at = this.now();
    const itemId = `forgen-ui-${randomUUID()}`;
    const doc = wayDoc(text, category, itemId, at);
    const p = plan(doc, itemId);
    if (!p.plan) return { previewId: null, expiresAt: null, added: [], ignored: [], errors: p.parsed.ok ? [] : p.parsed.errors, warnings: [], canAdd: false };
    const view: PreviewView = {
      previewId: null, expiresAt: null,
      added: p.plan.newRules.map((i) => i.statement),
      ignored: p.plan.ignored.map((i) => p.strip(i.reason)),
      errors: p.plan.errors.map(p.strip),
      warnings: p.plan.warnings.map(p.strip),
      canAdd: p.plan.errors.length === 0 && p.plan.newRules.length === 1,
    };
    if (view.canAdd) {
      const previewId = randomUUID();
      this.previews.set(previewId, { hash: hashOf(text, category), at, doc, itemId });
      while (this.previews.size > MAX_PREVIEWS) this.previews.delete(this.previews.keys().next().value as string);
      view.previewId = previewId;
      view.expiresAt = new Date(at + PREVIEW_TTL_MS).toISOString();
    }
    return view;
  }

  /**
   * 미리보기를 본 그 문장·분류만, TTL 안에서 한 번 추가한다. 상태가 그새 바뀌었으면(중복이 생김 등) 다시 판정해 거절.
   * 반환: ok 면 새 룰 id 와 스냅샷 이름. 아니면 409/422 로 보낼 사유.
   */
  add(previewId: unknown, text: string, category: Category):
    | { ok: true; created: string; snapshot: string }
    | { ok: false; status: 409 | 422; error: string; message: string; details?: string[] } {
    const stored = typeof previewId === 'string' ? this.previews.get(previewId) : undefined;
    if (!stored) return { ok: false, status: 409, error: 'preview-required', message: '먼저 미리보기를 해 주세요.' };
    if (this.now() - stored.at > PREVIEW_TTL_MS) {
      this.previews.delete(previewId as string);
      return { ok: false, status: 409, error: 'preview-expired', message: '미리보기가 오래됐어요. 다시 미리보기를 해 주세요.' };
    }
    if (stored.hash !== hashOf(text, category)) return { ok: false, status: 409, error: 'preview-mismatch', message: '미리보기 뒤에 문장이나 분류가 바뀌었어요. 다시 미리보기를 해 주세요.' };
    this.previews.delete(previewId as string); // 한 번만 쓴다
    const p = plan(stored.doc, stored.itemId);
    if (!p.parsed.ok || !p.plan) return { ok: false, status: 422, error: 'invalid', message: '형식 오류가 있어요.', details: p.parsed.ok ? [] : p.parsed.errors };
    if (p.plan.errors.length) return { ok: false, status: 422, error: 'plan-errors', message: '오류가 있어 추가하지 않았어요.', details: p.plan.errors.map(p.strip) };
    if (p.plan.newRules.length !== 1) return { ok: false, status: 409, error: 'nothing-to-add', message: '그새 같은 규칙이 생겨 추가하지 않았어요.', details: p.plan.ignored.map((i) => p.strip(i.reason)) };
    const snapshot = createSnapshot('pre-way-import');
    const r = applyImport(p.parsed.items, p.plan);
    return { ok: true, created: r.created[0], snapshot };
  }
}
