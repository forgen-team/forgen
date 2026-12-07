import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SolutionFrontmatter, SolutionIndexEntry, SolutionStatus, SolutionType } from './solution-format.js';
import { parseFrontmatterOnly, isV1Format, migrateV1toV3 } from './solution-format.js';
import { defaultNormalizer } from './term-normalizer.js';
import { withFileLockSync } from '../hooks/shared/file-lock.js';
import { atomicWriteText } from '../hooks/shared/atomic-write.js';
import { createLogger } from '../core/logger.js';
import { recordQuarantine, diagnoseFromRawContent } from './solution-quarantine.js';
import { isHabitLog } from './solution-habit.js';
import { ME_SOLUTIONS, PACKS_DIR, STATE_DIR } from '../core/paths.js';

const log = createLogger('solution-index');

export interface SolutionDirConfig {
  dir: string;
  scope: 'me' | 'team' | 'project' | 'universal';
}

export interface SolutionIndex {
  entries: SolutionIndexEntry[];
  directoryMtimes: Record<string, number>;
  builtAt: number;
  /** 상한(INDEX_CAP) 때문에 색인에서 빠진 활성 솔루션 수 (디렉터리별, 0이면 키 없음). */
  truncated: Record<string, number>;
  /** 이번 빌드에서 새로 읽고 파싱한 파일 수 (나머지는 파싱 캐시 재사용). 증분 색인 진단용. */
  parsed: number;
}

/**
 * Cache keyed by an order-preserving directory signature.
 *
 * Why this matters:
 *   - `buildIndex` accumulates entries in dir order, and `solution-reader`
 *     returns the first match — so dir order is the precedence chain
 *     (me > team > project, by convention).
 *   - The previous single `cachedIndex` global was reused regardless of the
 *     `dirs` argument, so different cwd contexts received stale results
 *     when their cached dirs' mtimes hadn't changed.
 *   - We must NOT sort the signature: `[me,project]` and `[project,me]` are
 *     legitimately different precedence chains and need separate cache slots.
 *
 * PR2c-2: LRU eviction with insertion-order touch.
 *   long-running MCP 서버가 여러 cwd를 처리하면 cache가 무한 누적될 수 있음.
 *   Map의 insertion order를 LRU 시뮬레이션에 활용 — set/get 시 delete + set으로
 *   touch해 가장 최근 사용된 entry가 마지막에 오게 한다. 32 초과 시 oldest evict.
 */
const MAX_CACHE_ENTRIES = 32;
const cachedIndexes = new Map<string, SolutionIndex>();

/**
 * INDEX_CAP: 디렉터리당 색인하는 활성 솔루션 수 상한 (0.9.9, 1-1).
 *
 * 0.9.8 까지는 SOFT_CAP=500 을 mtime 최신순으로 잘랐다. 활성 2,149개 중 1,649개가 검색·주입·통계에서
 * 빠졌고, 증거 갱신(incrementEvidence)이 mtime 을 바꿔 어떤 500개가 들어가는지가 계속 바뀌었다.
 * 이제는 파일별 파싱 결과를 캐시(아래 FileRecord)해 전부 색인한다. 상한은 비정상적으로 큰 디렉터리에 대한
 * 안전장치로만 남기고, 넘치면 mtime 이 아니라 상태 → 주입 수 → 재관측 세션 수 → 파일명 순으로 고른다.
 * 잘린 수는 `SolutionIndex.truncated` 로 공개되고 `forgen status` 에 나온다.
 */
export const INDEX_CAP = 5000;

/** 디스크 캐시 형식 버전. FileRecord 모양이 바뀌면 올린다. */
const PARSE_CACHE_VERSION = 1;

type RecordKind = 'ok' | 'retired' | 'habit' | 'malformed';

/** 파일 한 개의 파싱 결과. (m, c, s, i) 가 그대로면 다시 읽지 않는다. */
interface FileRecord {
  m: number;
  c: number;
  s: number;
  i: number;
  kind: RecordKind;
  name?: string;
  status?: SolutionStatus;
  confidence?: number;
  type?: SolutionType;
  tags?: string[];
  projects?: string[];
  identifiers?: string[];
  /** evidence.injected — 상한 선택 순서용. */
  inj?: number;
  /** 서로 다른 evidenceSessions 수 — 상한 선택 순서용. */
  reobs?: number;
}

interface DirCache {
  files: Map<string, FileRecord>;
  /** 디스크 캐시와 달라졌는지. */
  dirty: boolean;
  /** 디스크 캐시를 이미 읽어 왔는지 (프로세스당 1회). */
  loaded: boolean;
}

/** 프로세스 안에서 디렉터리별 파싱 결과. 서명이 다른 색인끼리도 공유한다. */
const dirCaches = new Map<string, DirCache>();
/** 정규화 태그는 저장하지 않고 레코드 객체마다 한 번만 계산한다. */
const normalizedTagMemo = new WeakMap<FileRecord, string[]>();

function parseCachePath(dir: string): string {
  const key = crypto.createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 16);
  return path.join(STATE_DIR, 'solution-index', `${key}.json`);
}

function loadDirCache(dir: string): DirCache {
  let dc = dirCaches.get(dir);
  if (!dc) {
    dc = { files: new Map(), dirty: false, loaded: false };
    dirCaches.set(dir, dc);
  }
  if (dc.loaded) return dc;
  dc.loaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(parseCachePath(dir), 'utf-8')) as { v?: number; dir?: string; files?: Record<string, FileRecord> };
    if (raw.v === PARSE_CACHE_VERSION && raw.dir === path.resolve(dir) && raw.files && typeof raw.files === 'object') {
      for (const [file, rec] of Object.entries(raw.files)) {
        if (!dc.files.has(file) && rec && typeof rec.m === 'number') dc.files.set(file, rec);
      }
    }
  } catch { /* 캐시 없음·깨짐 → 전부 새로 파싱 */ }
  return dc;
}

function saveDirCache(dir: string, dc: DirCache): void {
  if (!dc.dirty) return;
  try {
    const files: Record<string, FileRecord> = {};
    for (const [file, rec] of dc.files) files[file] = rec;
    atomicWriteText(parseCachePath(dir), JSON.stringify({ v: PARSE_CACHE_VERSION, dir: path.resolve(dir), files }));
    dc.dirty = false;
  } catch (e) {
    log.debug(`parse cache write failed for ${dir}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Build an escape-safe, order-preserving signature for a dirs set.
 * JSON.stringify avoids delimiter collisions when paths contain `|` or `:`.
 */
function dirsSignature(dirs: SolutionDirConfig[]): string {
  return JSON.stringify(dirs.map(d => [d.scope, d.dir]));
}

export function isIndexStale(index: SolutionIndex): boolean {
  for (const [dir, mtime] of Object.entries(index.directoryMtimes)) {
    try {
      const current = fs.statSync(dir).mtimeMs;
      if (current !== mtime) return true;
    } catch {
      // Dir doesn't exist anymore
      return true;
    }
  }
  return false;
}

/** 파일 내용을 읽어 FileRecord 를 만든다. 읽기 실패는 throw (캐시하지 않는다). */
function parseFile(filePath: string, st: fs.Stats): FileRecord {
  const key = { m: st.mtimeMs, c: st.ctimeMs, s: st.size, i: st.ino };
  let content = fs.readFileSync(filePath, 'utf-8');

  if (!content.trimStart().startsWith('---') && isV1Format(content)) {
    // PR2b: V1→V3 migration도 lock으로 보호. 동시 hook이 같은 V1 파일을
    // 마이그레이션하면 last-writer-wins로 손상될 수 있다. parseSolutionV3를
    // 못 쓰는 케이스라 mutateSolutionFile API 대신 명시적 lock + atomic write.
    try {
      withFileLockSync(filePath, () => {
        const fresh = fs.readFileSync(filePath, 'utf-8');
        if (fresh.trimStart().startsWith('---')) return; // 다른 mutator가 이미 마이그레이션
        if (!isV1Format(fresh)) return;
        const migrated = migrateV1toV3(fresh, filePath);
        atomicWriteText(filePath, migrated);
        content = migrated;
      });
    } catch { /* lock 실패는 non-fatal */ }
    // 마이그레이션으로 파일이 바뀌었으면 새 stat 으로 기록해야 다음 빌드에서 재파싱하지 않는다.
    try {
      const after = fs.lstatSync(filePath);
      Object.assign(key, { m: after.mtimeMs, c: after.ctimeMs, s: after.size, i: after.ino });
    } catch { /* ignore */ }
  }

  const fm = parseFrontmatterOnly(content);
  if (!fm) {
    // Slow-path diagnosis: re-parse YAML to produce actionable errors,
    // then persist to ~/.forgen/state/solution-quarantine.jsonl so the
    // file is visible to `forgen doctor` instead of silently dead.
    // 파싱 결과가 캐시되므로 같은 파일은 내용이 바뀔 때만 다시 기록된다.
    try {
      recordQuarantine(filePath, diagnoseFromRawContent(content));
    } catch { /* ignore */ }
    log.debug(`dropped (malformed frontmatter): ${filePath}`);
    return { ...key, kind: 'malformed' };
  }
  return { ...key, kind: classify(fm, content), ...recordFields(fm) };
}

function classify(fm: SolutionFrontmatter, content: string): RecordKind {
  if (fm.status === 'retired') return 'retired';
  // 습관 로그(`works-with-typescript` 류)는 솔루션이 아니라 behavior 다 — 매처·검색 대상에서 뺀다.
  if (isHabitLog(fm.name, content)) return 'habit';
  return 'ok';
}

function recordFields(fm: SolutionFrontmatter): Partial<FileRecord> {
  const projects = Array.isArray(fm.projects) && fm.projects.length
    ? fm.projects.filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase())
    : undefined;
  return {
    name: fm.name,
    status: fm.status,
    confidence: fm.confidence,
    type: fm.type,
    tags: fm.tags,
    ...(projects?.length ? { projects } : {}),
    identifiers: fm.identifiers,
    inj: fm.evidence?.injected ?? 0,
    reobs: new Set(fm.evidenceSessions ?? []).size,
  };
}

/** 디렉터리 한 곳의 스캔 결과 (파일명 오름차순 — mtime 과 무관하게 결정적). */
export interface ScannedFile {
  file: string;
  filePath: string;
  record: Readonly<FileRecord>;
}

interface DirScan {
  files: ScannedFile[];
  counters: { malformed: number; ioError: number; symlink: number; scanned: number; parsed: number };
}

/**
 * 디렉터리의 .md 파일을 모두 훑어 파일별 FileRecord 를 돌려준다. 바뀐 파일만 다시 읽고 파싱한다.
 * 은퇴·습관 로그도 포함한다(통계가 같은 결과를 쓴다). 심볼릭 링크와 읽기 실패는 빠진다.
 */
function scanDir(dir: string): DirScan | null {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter(f => f.endsWith('.md')).sort();
  } catch {
    return null;
  }
  const dc = loadDirCache(dir);
  const counters = { malformed: 0, ioError: 0, symlink: 0, scanned: names.length, parsed: 0 };
  const files: ScannedFile[] = [];
  const seen = new Set<string>();

  for (const file of names) {
    const filePath = path.join(dir, file);
    try {
      // Security: symlink을 통한 임의 파일 읽기 방지 (모든 형식 공통)
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink()) {
        counters.symlink++;
        continue;
      }
      seen.add(file);
      // A1 performance fix (2026-04-09): 64바이트 미만은 유효한 frontmatter 를 담을 수 없다.
      // 빈 파일 6000개가 hook 예산 3초를 YAML parse 로 다 쓰던 경로 — 읽지 않고 버린다.
      if (st.size < 64) {
        counters.malformed++;
        log.debug(`dropped (file too small: ${st.size} bytes): ${filePath}`);
        continue;
      }
      let record = dc.files.get(file);
      if (!record || record.m !== st.mtimeMs || record.c !== st.ctimeMs || record.s !== st.size || record.i !== st.ino) {
        record = parseFile(filePath, st);
        counters.parsed++;
        dc.files.set(file, record);
        dc.dirty = true;
      }
      if (record.kind === 'malformed') counters.malformed++;
      files.push({ file, filePath, record });
    } catch (e) {
      counters.ioError++;
      log.debug(`dropped (i/o or parse error) ${file}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  for (const file of dc.files.keys()) {
    if (!seen.has(file)) {
      dc.files.delete(file);
      dc.dirty = true;
    }
  }
  saveDirCache(dir, dc);
  return { files, counters };
}

/** 디렉터리별 스캔 결과 — 통계(getSolutionStats)가 색인과 같은 파싱 결과로 디스크 개수를 센다. */
export function scanSolutionDirs(dirs: SolutionDirConfig[]): Array<SolutionDirConfig & { files: ScannedFile[] }> {
  const out: Array<SolutionDirConfig & { files: ScannedFile[] }> = [];
  for (const d of dirs) {
    const scan = scanDir(d.dir);
    if (scan) out.push({ ...d, files: scan.files });
  }
  return out;
}

const STATUS_RANK: Record<string, number> = { mature: 0, verified: 1, candidate: 2, experiment: 3 };

/** 상한 선택 순서: 상태 → 주입 수 → 재관측 세션 수 → 파일명. mtime 은 쓰지 않는다. */
function capOrder(a: ScannedFile, b: ScannedFile): number {
  const ra = STATUS_RANK[a.record.status ?? ''] ?? 9;
  const rb = STATUS_RANK[b.record.status ?? ''] ?? 9;
  return ra - rb
    || (b.record.inj ?? 0) - (a.record.inj ?? 0)
    || (b.record.reobs ?? 0) - (a.record.reobs ?? 0)
    || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
}

function toEntry(f: ScannedFile, scope: SolutionDirConfig['scope']): SolutionIndexEntry {
  const r = f.record;
  let normalizedTags = normalizedTagMemo.get(r);
  if (!normalizedTags) {
    // T2: pre-expand via the shared term normalizer. 레코드당 한 번 (저장하지 않음 — 사전이 바뀌어도 안전).
    normalizedTags = defaultNormalizer.normalizeTerms(r.tags ?? []);
    normalizedTagMemo.set(r, normalizedTags);
  }
  return {
    name: r.name as string,
    status: r.status as SolutionStatus,
    confidence: r.confidence as number,
    type: r.type as SolutionType,
    scope,
    tags: r.tags ?? [],
    ...(r.projects?.length ? { projects: r.projects } : {}),
    normalizedTags,
    identifiers: r.identifiers ?? [],
    filePath: f.filePath,
  };
}

function logDrops(dir: string, scan: DirScan, retired: number, habit: number): void {
  // 요약 로그: 구조적 문제(>10% 또는 10개 이상)일 때만 warn, 나머지는 debug. retired 는 기대 동작이라 항상 debug.
  const { malformed, ioError, symlink, scanned } = scan.counters;
  const totalBad = malformed + ioError + symlink;
  const badRatio = scanned > 0 ? totalBad / scanned : 0;
  const msg = `${dir}: ${malformed} malformed, ${ioError} i/o errors, ${symlink} symlinks skipped (${totalBad}/${scanned} files)`;
  if (totalBad >= 10 || (totalBad > 0 && badRatio >= 0.1)) log.warn(msg);
  else if (totalBad > 0) log.debug(msg);
  if (habit > 0) log.debug(`${dir}: ${habit} habit-log entries excluded from matching (move with \`forgen compound habits --apply\`)`);
  if (retired > 0) log.debug(`${dir}: ${retired} retired solutions filtered (expected)`);
}

function buildIndex(dirs: SolutionDirConfig[]): SolutionIndex {
  const entries: SolutionIndexEntry[] = [];
  const directoryMtimes: Record<string, number> = {};
  const truncated: Record<string, number> = {};
  let parsed = 0;

  for (const { dir, scope } of dirs) {
    try {
      directoryMtimes[dir] = fs.statSync(dir).mtimeMs;
    } catch {
      continue; // skip non-existent dirs
    }
    const scan = scanDir(dir);
    if (!scan) continue;
    parsed += scan.counters.parsed;

    let active = scan.files.filter(f => f.record.kind === 'ok');
    const retired = scan.files.filter(f => f.record.kind === 'retired').length;
    const habit = scan.files.filter(f => f.record.kind === 'habit').length;
    logDrops(dir, scan, retired, habit);

    if (active.length > INDEX_CAP) {
      truncated[dir] = active.length - INDEX_CAP;
      log.warn(`${dir} has ${active.length} solutions; indexing ${INDEX_CAP} (by status, injections, re-observations). ${truncated[dir]} not indexed.`);
      const keep = new Set([...active].sort(capOrder).slice(0, INDEX_CAP));
      active = active.filter(f => keep.has(f)); // 파일명 순서 유지
    }
    for (const f of active) entries.push(toEntry(f, scope));
  }

  return { entries, directoryMtimes, builtAt: Date.now(), truncated, parsed };
}

export function getOrBuildIndex(dirs: SolutionDirConfig[]): SolutionIndex {
  const sig = dirsSignature(dirs);
  const cached = cachedIndexes.get(sig);
  if (cached && !isIndexStale(cached)) {
    // LRU touch: re-insert으로 가장 최근 사용 표시
    cachedIndexes.delete(sig);
    cachedIndexes.set(sig, cached);
    return cached;
  }
  // Stale rebuild path도 LRU touch — JS Map.set on existing key는
  // insertion order를 갱신하지 않으므로 hot cwd가 자주 invalidate되면
  // 영원히 oldest로 남는다. delete + set으로 강제 reorder.
  cachedIndexes.delete(sig);
  const fresh = buildIndex(dirs);
  cachedIndexes.set(sig, fresh);
  // Evict oldest until size within cap
  while (cachedIndexes.size > MAX_CACHE_ENTRIES) {
    const oldestKey = cachedIndexes.keys().next().value;
    if (oldestKey === undefined) break;
    cachedIndexes.delete(oldestKey);
  }
  return fresh;
}

/** 메모리 캐시(색인 + 파일별 파싱 결과)를 비운다. 디스크 캐시는 stat 으로 검증되므로 그대로 둔다. */
export function resetIndexCache(): void {
  cachedIndexes.clear();
  dirCaches.clear();
}


/**
 * 기본 솔루션 디렉터리 목록 — hook 매칭과 MCP 검색이 **같은 목록**을 쓴다(경로 일치).
 * 설치된 팩의 solutions/ 와 cwd 의 project 스코프를 포함한다. 이름순 정렬로 우선순위가 결정적이다.
 */
export function defaultSolutionDirs(cwd?: string): SolutionDirConfig[] {
  const dirs: SolutionDirConfig[] = [{ dir: ME_SOLUTIONS, scope: 'me' }];
  try {
    if (fs.existsSync(PACKS_DIR)) {
      for (const entry of fs.readdirSync(PACKS_DIR).sort()) {
        const solDir = path.join(PACKS_DIR, entry, 'solutions');
        if (fs.existsSync(solDir)) dirs.push({ dir: solDir, scope: 'team' });
      }
    }
  } catch { /* 팩 디렉터리 접근 실패는 무시 */ }
  if (cwd) dirs.push({ dir: path.join(cwd, '.compound', 'solutions'), scope: 'project' });
  return dirs;
}
