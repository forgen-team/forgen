/**
 * 사건 목록 → 카운터. 규칙(위반·우회·준수)과 해법 증거(negative)가 같은 함수 하나로 센다.
 *
 * 카운터는 저장하지 않는다 — 읽을 때 사건 로그에서 계산한다. 룰 JSON·해법 frontmatter 에 남은 숫자는
 * 이 함수 결과의 캐시일 뿐이다.
 *
 * 규칙 세 가지:
 *   1. 같은 세션 안의 같은 (대상 주체, 사건 종류, 정규화된 대상) 은 한 번만 센다.
 *      예: 같은 세션에서 같은 규칙이 같은 이유로 10번 차단돼도 위반 1.
 *   2. 귀속이 불확실한 사건(`ok: null` 또는 주체 없음)은 어느 쪽에도 세지 않는다.
 *   3. `weight` 는 마이그레이션 기준선(과거 저장값) 한 건에만 쓴다 — 중복 제거 없이 그 값만큼 더한다.
 */

export interface CountableEvent {
  /** 카운터 주인: 규칙 id 또는 해법 이름. 없으면 귀속 불확실. */
  subject: string | null | undefined;
  /** 사건 종류: violation · bypass · accept · negative … */
  kind: string;
  session?: string | null;
  /** 같은 사건인지 가르는 대상(오류 문구·차단 사유 등). normalizeTarget 으로 정규화된다. */
  target?: string | null;
  /** null = 귀속 불확실 → 세지 않음. undefined/true = 셈. */
  ok?: boolean | null;
  /** 기준선 사건 전용. 주어지면 중복 제거 없이 이 값만큼 더한다. */
  weight?: number;
}

const TARGET_MAX = 160;

/** 숫자는 #, 공백은 한 칸으로 — 줄 번호·시각·횟수만 다른 같은 사건을 하나로 본다. */
export function normalizeTarget(s: string | null | undefined): string {
  if (!s) return '';
  return String(s).replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, TARGET_MAX);
}

export function eventKey(e: CountableEvent): string {
  return [e.session ?? '', e.subject ?? '', e.kind, normalizeTarget(e.target)].join('|');
}

/** subject → kind → 횟수. 입력 순서와 무관하다. */
export function countEvents(events: Iterable<CountableEvent>): Map<string, Record<string, number>> {
  const out = new Map<string, Record<string, number>>();
  const seen = new Set<string>();
  for (const e of events) {
    if (!e.subject || e.ok === null) continue;
    let add = 1;
    if (typeof e.weight === 'number') {
      if (!Number.isFinite(e.weight) || e.weight <= 0) continue;
      add = Math.floor(e.weight);
    } else {
      const k = eventKey(e);
      if (seen.has(k)) continue;
      seen.add(k);
    }
    const row = out.get(e.subject) ?? {};
    row[e.kind] = (row[e.kind] ?? 0) + add;
    out.set(e.subject, row);
  }
  return out;
}
