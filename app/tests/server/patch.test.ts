import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePatch } from '../../server/impl/patch.js';

const FIXTURES = path.resolve(import.meta.dirname, '../fixtures/stages');

describe('parsePatch', () => {
  it('returns an empty list for empty input', () => {
    expect(parsePatch('')).toEqual([]);
    expect(parsePatch('   \n\n')).toEqual([]);
  });

  it('parses modified, deleted, and added files from a real stage patch fixture', async () => {
    const raw = await fs.readFile(path.join(FIXTURES, 'ok', 'changes.patch'), 'utf8');
    const diffs = parsePatch(raw);

    expect(diffs).toHaveLength(3);
    expect(diffs[0]).toMatchObject({
      path: 'README',
      status: 'modified',
      added: 1,
      removed: 1,
      binary: false,
    });
    expect(diffs[1]).toMatchObject({
      path: 'old.txt',
      status: 'deleted',
      added: 0,
      removed: 1,
      binary: false,
    });
    expect(diffs[2]).toMatchObject({
      path: 'src/greet.ts',
      status: 'added',
      added: 1,
      removed: 0,
      binary: false,
    });
  });

  it('tracks line numbers across multiple hunks, context lines, and no-newline markers', () => {
    const patch = [
      'diff --git a/src/math.ts b/src/math.ts',
      'index 1111111..2222222 100644',
      '--- a/src/math.ts',
      '+++ b/src/math.ts',
      '@@ -1,4 +1,5 @@ export function demo() {',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 20;',
      '+const c = 30;',
      ' const d = 4;',
      '@@ -10,1 +11,1 @@ export function tail() {',
      '-return 0;',
      '+return 1;',
      '\\ No newline at end of file',
      '',
    ].join('\n');

    const diffs = parsePatch(patch);
    expect(diffs).toHaveLength(1);
    const file = diffs[0]!;
    expect(file.path).toBe('src/math.ts');
    expect(file.status).toBe('modified');
    expect(file.added).toBe(3);
    expect(file.removed).toBe(2);
    expect(file.hunks).toHaveLength(2);

    expect(file.hunks[0]?.lines).toEqual([
      { kind: 'context', text: 'const a = 1;', oldLine: 1, newLine: 1 },
      { kind: 'del', text: 'const b = 2;', oldLine: 2, newLine: null },
      { kind: 'add', text: 'const b = 20;', oldLine: null, newLine: 2 },
      { kind: 'add', text: 'const c = 30;', oldLine: null, newLine: 3 },
      { kind: 'context', text: 'const d = 4;', oldLine: 3, newLine: 4 },
    ]);

    expect(file.hunks[1]?.lines).toEqual([
      { kind: 'del', text: 'return 0;', oldLine: 10, newLine: null },
      { kind: 'add', text: 'return 1;', oldLine: null, newLine: 11 },
    ]);
  });

  it('handles binary patches and --no-index /dev/null additions', () => {
    const patch = [
      'diff --git a/assets/icon.png b/assets/icon.png',
      'new file mode 100644',
      'index 0000000..abcdef0',
      'Binary files /dev/null and b/assets/icon.png differ',
      'diff --git a/dev/null b/src/new.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/new.ts',
      '@@ -0,0 +1,2 @@',
      '+line 1',
      '+line 2',
      '',
    ].join('\n');

    const diffs = parsePatch(patch);
    expect(diffs).toHaveLength(2);
    expect(diffs[0]).toMatchObject({
      path: 'assets/icon.png',
      status: 'added',
      binary: true,
      added: 0,
      removed: 0,
      hunks: [],
    });
    expect(diffs[1]).toMatchObject({
      path: 'src/new.ts',
      status: 'added',
      binary: false,
      added: 2,
      removed: 0,
    });
  });
});
