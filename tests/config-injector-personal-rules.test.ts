import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

/**
 * Personal Rules (Me) 렌더링 — ME_RULES(*.md) 주입 규칙.
 * - 은퇴 status(retired/removed/suppressed/superseded) 파일은 주입하지 않는다.
 * - 제목줄(`## Rule` 등)은 건너뛰고 첫 본문 줄을 쓴다. 본문이 없으면 렌더링하지 않는다.
 * ME_RULES 는 import 시점에 FORGEN_HOME 으로 정해지므로 임시 홈을 잡고 모듈을 다시 불러온다.
 */

const FM = (status: string, extra = '') => `---
name: r-${status}
version: 1
status: ${status}
confidence: 0.5
type: decision
scope: me
tags:
  - t
identifiers: []
evidence:
  injected: 0
  reflected: 0
  negative: 0
  sessions: 0
  reExtracted: 0
created: 2026-01-01
updated: 2026-01-01
supersedes: null
extractedBy: manual
${extra}---
`;

let home: string;
let rulesDir: string;
const prevHome = process.env.FORGEN_HOME;

async function render(): Promise<string> {
  vi.resetModules();
  const mod = await import('../src/core/config-injector.js');
  return mod.generateCompoundRules('/tmp/nonexistent-cwd');
}

function personalRulesSection(out: string): string[] {
  const lines = out.split('\n');
  const start = lines.indexOf('## Personal Rules (Me)');
  if (start === -1) return [];
  const rules: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (!l.startsWith('- ')) break;
    rules.push(l.slice(2));
  }
  return rules;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'forgen-personal-rules-'));
  rulesDir = path.join(home, 'me', 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  process.env.FORGEN_HOME = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.FORGEN_HOME;
  else process.env.FORGEN_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('Personal Rules — status 필터', () => {
  it('retired 규칙은 빠지고 active/candidate 규칙은 들어간다', async () => {
    fs.writeFileSync(path.join(rulesDir, 'old.md'), `${FM('retired')}\n## Content\n은퇴한 규칙\n`);
    fs.writeFileSync(path.join(rulesDir, 'cand.md'), `${FM('candidate')}\n## Content\n후보 규칙\n`);
    fs.writeFileSync(path.join(rulesDir, 'mature.md'), `${FM('mature')}\n## Content\n성숙 규칙\n`);
    const rules = personalRulesSection(await render());
    expect(rules).toContain('후보 규칙');
    expect(rules).toContain('성숙 규칙');
    expect(rules).not.toContain('은퇴한 규칙');
  });

  it('retired 뿐이면 Personal Rules 섹션 자체가 없다', async () => {
    fs.writeFileSync(path.join(rulesDir, 'old.md'), `${FM('retired')}\n## Content\n은퇴한 규칙\n`);
    const out = await render();
    expect(out).not.toContain('Personal Rules (Me)');
    expect(out).not.toContain('은퇴한 규칙');
  });

  it.each(['removed', 'suppressed', 'superseded'])(
    '정식 파서가 거절하는 status(%s) frontmatter 도 주입하지 않는다',
    async (status) => {
      fs.writeFileSync(path.join(rulesDir, 'x.md'), `${FM(status)}\n## Content\n비활성 규칙\n`);
      fs.writeFileSync(path.join(rulesDir, 'ok.md'), `---\nstatus: active\n---\n활성 규칙\n`);
      const rules = personalRulesSection(await render());
      expect(rules).toContain('활성 규칙');
      expect(rules).not.toContain('비활성 규칙');
    },
  );

  it('status 없는 frontmatter 없는 파일은 그대로 주입한다', async () => {
    fs.writeFileSync(path.join(rulesDir, 'plain.md'), '평범한 규칙\n');
    expect(personalRulesSection(await render())).toEqual(['평범한 규칙']);
  });
});

describe('Personal Rules — 제목줄 처리', () => {
  it('제목줄만 있는 파일은 렌더링하지 않는다 (제목어 하나만 남는 줄 금지)', async () => {
    fs.writeFileSync(path.join(rulesDir, 'only-heading.md'), `${FM('candidate')}\n## Rule\n`);
    fs.writeFileSync(path.join(rulesDir, 'only-heading-2.md'), '# 규칙\n\n## Rule\n');
    fs.writeFileSync(path.join(rulesDir, 'real.md'), '진짜 규칙\n');
    const rules = personalRulesSection(await render());
    expect(rules).toEqual(['진짜 규칙']);
  });

  it('`## Rule` 다음 본문이 있으면 본문 첫 줄을 쓴다', async () => {
    fs.writeFileSync(path.join(rulesDir, 'a.md'), `${FM('candidate')}\n## Rule\n제목 아래 본문\n둘째 줄\n`);
    fs.writeFileSync(path.join(rulesDir, 'b.md'), '# 규칙\n\n## Rule\n제목 없는 파일의 본문\n');
    const rules = personalRulesSection(await render());
    expect(rules.sort()).toEqual(['제목 아래 본문', '제목 없는 파일의 본문'].sort());
  });

  it('## Context / ## Content 구조도 첫 본문 줄을 쓴다', async () => {
    fs.writeFileSync(path.join(rulesDir, 'c.md'), `${FM('candidate')}\n## Context\n\n## Content\n콘텐츠 본문\n`);
    expect(personalRulesSection(await render())).toEqual(['콘텐츠 본문']);
  });
});
