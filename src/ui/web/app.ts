/**
 * forgen ui 화면 — 바닐라 TS(새 의존 없음). 모든 문구는 텍스트 노드(textContent)로만 넣는다(HTML 문자열을 DOM 에 넣지 않음).
 * 동선: 입력 → 실행 버튼(마지막 입력 아래·같은 줄) → 결과는 누른 자리 한 줄 → 다음 일은 링크.
 *
 * 주소:
 *   #/              규칙 목록 + 건강 요약
 *   #/rule/<id>     규칙 상세
 *   #/new?text=..&kind=..   새 규칙(폼만 미리 채움 — 미리보기·추가는 사람이 누른다)
 */

// ── 데이터 모양(서버 src/ui/data.ts 와 같음) ──

interface Row {
  id: string; statement: string; group: string; category: string; strength: string; status: string;
  enforce: string; inject: number; blocks30: number; selectable: boolean; createdAt: string;
}
interface Health {
  windowDays: number; active: number; corrections: number; blocks: number; bypasses: number;
  topBlocking: Array<{ id: string; statement: string | null; blocks: number }>;
}
interface Detail {
  rule: Row; trigger: string; scope: string; projects: string[]; updatedAt: string;
  counts: { inject: number; violation: number; bypass: number };
  lastInjectAt: string | null; lastViolationAt: string | null;
  statusHistory: Array<{ at: string; from: string; to: string; reason: string; by: string }>;
  evidence: Array<{ id: string; at: string | null; kind: string; masked: string | null; full: string | null }>;
  evidenceTruncated: number;
  recent: Array<{ at: string; kind: string }>;
}
interface Preview {
  previewId: string | null; expiresAt: string | null; added: string[]; ignored: string[];
  errors: string[]; warnings: string[]; canAdd: boolean;
}
type ToggleOutcome = 'done' | 'already' | 'hard' | 'not-found' | 'ambiguous' | 'not-revivable';

// ── 라벨 ──

export const CATEGORY_LABEL: Record<string, string> = {
  workflow: '작업 방식', quality: '품질', autonomy: '자율성', communication: '소통', safety: '안전',
};
const GROUP_LABEL: Record<string, string> = { said: '직접 말한', found: '작업에서 찾은', imported: '가져온', other: '기타' };
const STATUS_LABEL: Record<string, string> = { active: '켜짐', candidate: '후보', suppressed: '꺼짐', removed: '정리됨', superseded: '대체됨' };
const STRENGTH_LABEL: Record<string, string> = { soft: '약함', default: '보통', strong: '강함', hard: '필수' };
const EVENT_LABEL: Record<string, string> = {
  block: '막음', bypass: '우회', false_positive: '잘못 막음 판정', correction_user: '직접 교정', correction_mined: '작업에서 찾은 교정',
};
const EVIDENCE_LABEL: Record<string, string> = { user: '직접 말함', mined: '작업에서 찾음', other: '기타' };
const label = (m: Record<string, string>, k: string) => m[k] ?? k;

/** `#/new?text=..&kind=..` 의 미리 채울 값. 분류가 목록에 없으면 비운다. 아무것도 보내거나 쓰지 않는다. */
export function parseNewHash(hash: string): { text: string; kind: string } {
  const q = hash.indexOf('?');
  const params = new URLSearchParams(q >= 0 ? hash.slice(q + 1) : '');
  const text = (params.get('text') ?? '').slice(0, 500);
  const kind = params.get('kind') ?? params.get('category') ?? '';
  return { text, kind: kind in CATEGORY_LABEL ? kind : '' };
}

// ── DOM 도우미 ──

type Child = Node | string | null | undefined | false;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, string | boolean | undefined> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (k === 'class') el.className = String(v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return el;
}

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('ko-KR', { dateStyle: 'medium' }) : '–');
const moment = (iso: string | null) => (iso ? new Date(iso).toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' }) : '–');
const ruleHref = (id: string) => `#/rule/${encodeURIComponent(id)}`;

// ── 서버 호출 ──

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details: string[] = []) { super(message); }
}

function csrfToken(): string {
  return document.querySelector<HTMLMetaElement>('meta[name="forgen-csrf"]')?.content ?? '';
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, body === undefined
    ? { headers: { Accept: 'application/json' } }
    : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forgen-Csrf': csrfToken() }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string; details?: string[] };
  if (!res.ok) {
    const msg = data.message ?? (data.error === 'bad-csrf' ? '화면이 오래됐어요. 새로고침해 주세요.' : `요청이 실패했어요 (${res.status}).`);
    throw new ApiError(res.status, data.error ?? 'error', msg, data.details ?? []);
  }
  return data as T;
}

// ── 화면 공통 ──

const view = () => document.getElementById('view') as HTMLElement;

function mount(...nodes: Child[]): void {
  const v = view();
  v.replaceChildren();
  for (const n of nodes) if (n) v.append(n);
}

/** 결과 한 줄. 누른 버튼 옆/아래에 둔다. */
function resultLine(): { el: HTMLElement; set: (text: string, tone?: 'ok' | 'error' | 'muted', link?: { href: string; text: string }) => void } {
  const el = h('p', { class: 'result', role: 'status', 'aria-live': 'polite' });
  return {
    el,
    set(text, tone = 'muted', link) {
      el.className = `result ${tone}`;
      el.replaceChildren(text);
      if (link) el.append(' ', h('a', { href: link.href }, link.text));
    },
  };
}

function setNav(active: 'list' | 'new' | null): void {
  document.getElementById('nav-list')?.toggleAttribute('aria-current', active === 'list');
  document.getElementById('nav-new')?.toggleAttribute('aria-current', active === 'new');
}

// ── 목록 ──

let listState = { q: '', status: 'all' };

function healthCard(hl: Health): HTMLElement {
  const stat = (n: number, t: string) => h('div', { class: 'stat' }, h('strong', {}, String(n)), h('span', {}, t));
  const top = hl.topBlocking.length
    ? h('ol', { class: 'top-blocking' }, ...hl.topBlocking.map((b) =>
        h('li', {}, h('a', { href: ruleHref(b.id) }, b.statement ?? b.id.slice(0, 8)), h('span', { class: 'num' }, `${b.blocks}번`))))
    : h('p', { class: 'muted' }, `최근 ${hl.windowDays}일 동안 막은 규칙이 없어요.`);
  return h('section', { class: 'card', 'aria-label': '건강 요약' },
    h('div', { class: 'stats' },
      stat(hl.active, '켜진 규칙'),
      stat(hl.corrections, `${hl.windowDays}일 교정`),
      stat(hl.blocks, `${hl.windowDays}일 차단`),
      stat(hl.bypasses, `${hl.windowDays}일 우회`)),
    h('h2', { class: 'sub' }, '많이 막은 규칙'),
    top);
}

async function renderList(): Promise<void> {
  setNav('list');
  mount(h('p', { class: 'muted' }, '불러오는 중…'));
  let data: { rules: Row[]; health: Health };
  try { data = await api('/api/overview'); } catch (e) { mount(h('p', { class: 'result error' }, (e as Error).message)); return; }

  const selected = new Set<string>();
  const q = h('input', { type: 'search', placeholder: '문장으로 찾기', 'aria-label': '문장으로 찾기', value: listState.q });
  const statusSel = h('select', { 'aria-label': '상태' },
    ...[['all', '모든 상태'], ['active', '켜짐'], ['suppressed', '꺼짐'], ['candidate', '후보'], ['removed', '정리됨'], ['superseded', '대체됨']]
      .map(([v, t]) => h('option', { value: v, selected: v === listState.status }, t)));
  const tbody = h('tbody');
  const count = h('span', { class: 'count' });
  const offBtn = h('button', { type: 'button', class: 'primary', disabled: true }, '끄기');
  const result = resultLine();
  const bar = h('div', { class: 'bar', role: 'region', 'aria-label': '선택한 규칙' }, count, offBtn, result.el);

  const syncBar = () => {
    count.textContent = `선택 ${selected.size}개`;
    offBtn.disabled = selected.size === 0;
  };

  const draw = () => {
    const term = listState.q.trim().toLowerCase();
    const rows = data.rules
      .filter((r) => listState.status === 'all' || r.status === listState.status)
      .filter((r) => !term || r.statement.toLowerCase().includes(term))
      .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || b.createdAt.localeCompare(a.createdAt));
    tbody.replaceChildren(...rows.map((r) => {
      const box = h('input', { type: 'checkbox', 'aria-label': '선택', disabled: !r.selectable, checked: selected.has(r.id) });
      if (!r.selectable) box.title = r.strength === 'hard' ? '필수 규칙은 끌 수 없어요' : '켜진 규칙만 끌 수 있어요';
      box.addEventListener('change', () => { if (box.checked) selected.add(r.id); else selected.delete(r.id); syncBar(); });
      return h('tr', { class: r.status === 'active' ? '' : 'inactive' },
        h('td', { class: 'pick' }, box),
        h('td', { class: 'statement' }, h('a', { href: ruleHref(r.id) }, r.statement)),
        h('td', {}, label(GROUP_LABEL, r.group)),
        h('td', {}, label(STRENGTH_LABEL, r.strength)),
        h('td', {}, label(STATUS_LABEL, r.status)),
        h('td', { class: 'num' }, String(r.inject)),
        h('td', { class: 'num' }, String(r.blocks30)));
    }));
    if (!rows.length) tbody.append(h('tr', {}, h('td', { colspan: '7', class: 'muted empty' }, data.rules.length ? '조건에 맞는 규칙이 없어요.' : '아직 규칙이 없어요.')));
    syncBar();
  };

  q.addEventListener('input', () => { listState = { ...listState, q: q.value }; draw(); });
  statusSel.addEventListener('change', () => { listState = { ...listState, status: statusSel.value }; draw(); });

  offBtn.addEventListener('click', async () => {
    const ids = [...selected];
    offBtn.disabled = true;
    result.set('끄는 중…');
    try {
      const { results } = await api<{ results: Array<{ id: string; outcome: ToggleOutcome }> }>('/api/rules/toggle', { ids, to: 'suppressed' });
      const done = results.filter((r) => r.outcome === 'done' || r.outcome === 'already');
      const failed = results.length - done.length;
      const fresh = await api<{ rules: Row[]; health: Health }>('/api/overview');
      data = fresh;
      selected.clear();
      draw();
      result.set(failed ? `${done.length}개 껐어요. ${failed}개는 끄지 못했어요(필수 규칙이거나 이미 바뀜).` : `${done.length}개 껐어요.`, failed ? 'error' : 'ok');
    } catch (e) {
      result.set((e as Error).message, 'error');
      syncBar();
    }
  });

  mount(
    healthCard(data.health),
    h('div', { class: 'filters' }, q, statusSel),
    h('table', { class: 'rules' },
      h('thead', {}, h('tr', {},
        h('th', { class: 'pick' }, h('span', { class: 'sr' }, '선택')), h('th', {}, '문장'), h('th', {}, '분류'), h('th', {}, '강도'),
        h('th', {}, '상태'), h('th', { class: 'num' }, '누적 적용'), h('th', { class: 'num' }, `${data.health.windowDays}일 차단`))),
      tbody),
    bar,
  );
  draw();
}

// ── 상세 ──

async function renderDetail(id: string): Promise<void> {
  setNav(null);
  mount(h('p', { class: 'muted' }, '불러오는 중…'));
  let d: Detail;
  try { d = await api(`/api/rules/${encodeURIComponent(id)}`); } catch (e) {
    mount(h('p', {}, h('a', { href: '#/' }, '← 규칙 목록')), h('p', { class: 'result error' }, (e as ApiError).status === 404 ? '이 규칙을 찾을 수 없어요.' : (e as Error).message));
    return;
  }
  const r = d.rule;
  const fact = (k: string, v: string) => h('div', { class: 'fact' }, h('dt', {}, k), h('dd', {}, v));

  // 끄기/켜기 — 화면의 주 버튼은 이것 하나.
  const result = resultLine();
  let action: HTMLElement;
  if (r.status === 'active' && r.strength === 'hard') action = h('p', { class: 'muted' }, '필수 규칙이라 여기서 끌 수 없어요.');
  else if (r.status === 'removed' || r.status === 'superseded') action = h('p', { class: 'muted' }, '정리된 규칙이라 다시 켤 수 없어요.');
  else {
    const to = r.status === 'active' ? 'suppressed' : 'active';
    const btn = h('button', { type: 'button', class: 'primary' }, to === 'suppressed' ? '끄기' : '다시 켜기');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      result.set(to === 'suppressed' ? '끄는 중…' : '켜는 중…');
      try {
        const { results } = await api<{ results: Array<{ outcome: ToggleOutcome }> }>('/api/rules/toggle', { ids: [r.id], to });
        const o = results[0]?.outcome;
        if (o === 'done' || o === 'already') {
          await renderDetail(r.id);
          return;
        }
        result.set(o === 'hard' ? '필수 규칙은 끌 수 없어요.' : o === 'not-revivable' ? '정리된 규칙이라 켤 수 없어요.' : '바꾸지 못했어요. 목록을 새로 열어 주세요.', 'error');
      } catch (e) { result.set((e as Error).message, 'error'); }
      btn.disabled = false;
    });
    action = h('div', { class: 'actions' }, btn, result.el);
  }

  const evidence = d.evidence.length
    ? h('ul', { class: 'evidence' }, ...d.evidence.map((e) => {
        const text = h('span', { class: 'quote' }, e.masked ?? '(내용 없음)');
        const li = h('li', {}, h('span', { class: 'meta' }, `${day(e.at)} · ${label(EVIDENCE_LABEL, e.kind)}`), text);
        if (e.full && e.full !== e.masked) {
          const more = h('button', { type: 'button', class: 'link' }, '원문 보기');
          let open = false;
          more.addEventListener('click', () => {
            open = !open;
            text.textContent = (open ? e.full : e.masked) ?? '';
            more.textContent = open ? '가리기' : '원문 보기';
          });
          li.append(more);
        }
        return li;
      }), ...(d.evidenceTruncated ? [h('li', { class: 'muted' }, `그 밖에 ${d.evidenceTruncated}개`)] : []))
    : h('p', { class: 'muted' }, '남은 근거가 없어요.');

  const history = d.statusHistory.length
    ? h('ul', { class: 'plain' }, ...[...d.statusHistory].reverse().map((s) =>
        h('li', {}, h('span', { class: 'meta' }, moment(s.at)), `${label(STATUS_LABEL, s.from)} → ${label(STATUS_LABEL, s.to)}`, s.reason ? h('span', { class: 'muted' }, ` · ${s.reason}`) : null)))
    : h('p', { class: 'muted' }, '상태가 바뀐 적이 없어요.');

  const recent = d.recent.length
    ? h('ul', { class: 'plain' }, ...d.recent.map((e) => h('li', {}, h('span', { class: 'meta' }, moment(e.at)), label(EVENT_LABEL, e.kind))))
    : h('p', { class: 'muted' }, `최근 30일 기록이 없어요.`);

  mount(
    h('p', {}, h('a', { href: '#/' }, '← 규칙 목록')),
    h('h1', { class: 'statement' }, r.statement),
    h('dl', { class: 'facts' },
      fact('분류', label(GROUP_LABEL, r.group)), fact('종류', label(CATEGORY_LABEL, r.category)),
      fact('강도', label(STRENGTH_LABEL, r.strength)), fact('상태', label(STATUS_LABEL, r.status)),
      fact('지키는 방식', r.enforce), fact('범위', d.projects.length ? d.projects.join(', ') : '모든 프로젝트'),
      fact('만든 날', day(r.createdAt))),
    action,
    h('h2', {}, '쓰임'),
    h('dl', { class: 'facts' },
      fact('누적 적용', `${d.counts.inject}번`), fact('마지막 적용', moment(d.lastInjectAt)),
      fact('위반', `${d.counts.violation}번`), fact('우회', `${d.counts.bypass}번`),
      fact('30일 차단', `${r.blocks30}번`)),
    recent,
    h('h2', {}, '근거'),
    h('p', { class: 'muted small' }, '비밀번호·토큰·이메일처럼 보이는 부분은 가려서 보여 줘요.'),
    evidence,
    h('h2', {}, '상태 이력'),
    history,
    h('p', { class: 'muted small mono' }, r.id),
  );
}

// ── 새 규칙 ──

function renderNew(hash: string): void {
  setNav('new');
  const pre = parseNewHash(hash);
  const text = h('textarea', { id: 'new-text', rows: '3', maxlength: '500', placeholder: '예: 커밋 메시지는 한국어로 쓴다' });
  text.value = pre.text;
  const kind = h('select', { id: 'new-kind' },
    h('option', { value: '', selected: !pre.kind }, '분류 고르기'),
    ...Object.entries(CATEGORY_LABEL).map(([v, t]) => h('option', { value: v, selected: v === pre.kind }, t)));
  const previewBtn = h('button', { type: 'button', class: 'primary' }, '미리보기');
  const previewResult = resultLine();
  const outcome = h('div', { class: 'preview' });

  let current: { previewId: string; text: string; kind: string } | null = null;
  const invalidate = () => {
    if (!current) return;
    current = null;
    outcome.replaceChildren();
    previewBtn.className = 'primary';
    previewResult.set('문장이 바뀌었어요. 다시 미리보기를 눌러 주세요.');
  };
  text.addEventListener('input', invalidate);
  kind.addEventListener('change', invalidate);

  previewBtn.addEventListener('click', async () => {
    outcome.replaceChildren();
    current = null;
    previewBtn.className = 'primary';
    previewBtn.disabled = true;
    previewResult.set('확인하는 중…');
    try {
      const p = await api<Preview>('/api/rules/preview', { text: text.value, category: kind.value });
      const lines: HTMLElement[] = [];
      for (const s of p.added) lines.push(h('li', { class: 'ok' }, h('span', { class: 'tag' }, '추가'), s));
      for (const s of p.ignored) lines.push(h('li', {}, h('span', { class: 'tag' }, '무시'), s));
      for (const s of p.warnings) lines.push(h('li', {}, h('span', { class: 'tag' }, '경고'), s));
      for (const s of p.errors) lines.push(h('li', { class: 'error' }, h('span', { class: 'tag' }, '오류'), s));
      previewResult.set(p.canAdd ? '이대로 추가할 수 있어요.' : '추가할 수 없어요. 아래 이유를 확인해 주세요.', p.canAdd ? 'ok' : 'error');
      outcome.append(h('ul', { class: 'plan' }, ...lines));
      if (p.canAdd && p.previewId) {
        current = { previewId: p.previewId, text: text.value, kind: kind.value };
        previewBtn.className = 'secondary'; // 주 버튼은 이제 [추가]
        const addBtn = h('button', { type: 'button', class: 'primary' }, '추가');
        const addResult = resultLine();
        addBtn.addEventListener('click', async () => {
          if (!current) return;
          addBtn.disabled = true;
          addResult.set('추가하는 중…');
          try {
            const r = await api<{ created: string }>('/api/rules/add', { previewId: current.previewId, text: current.text, category: current.kind });
            current = null;
            addResult.set('추가했어요. 다음 세션부터 적용돼요.', 'ok', { href: ruleHref(r.created), text: '추가한 규칙 보기' });
          } catch (e) {
            addResult.set((e as Error).message, 'error');
            if ((e as ApiError).code === 'busy') addBtn.disabled = false;
          }
        });
        outcome.append(h('div', { class: 'actions' }, addBtn, addResult.el));
      }
    } catch (e) {
      previewResult.set((e as Error).message, 'error');
    }
    previewBtn.disabled = false;
  });

  mount(
    h('h1', {}, '새 규칙'),
    h('p', { class: 'muted' }, '문장과 분류를 적고 미리보기를 눌러 주세요. 미리보기에서 확인한 것만 추가할 수 있어요.'),
    h('div', { class: 'form' },
      h('label', { for: 'new-text' }, '규칙 문장'), text,
      h('label', { for: 'new-kind' }, '분류'),
      h('div', { class: 'row' }, kind, previewBtn),
      previewResult.el),
    outcome,
  );
  if (!pre.text) text.focus();
}

// ── 라우터 ──

function route(): void {
  const hash = location.hash || '#/';
  if (hash.startsWith('#/rule/')) {
    let id = '';
    try { id = decodeURIComponent(hash.slice('#/rule/'.length)); } catch { /* 잘못된 주소 → 서버가 400 */ }
    void renderDetail(id);
    return;
  }
  if (hash === '#/new' || hash.startsWith('#/new?')) { renderNew(hash); return; }
  void renderList();
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  window.addEventListener('hashchange', route);
  route();
}
