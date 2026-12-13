import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  matches,
  requiresExactCommandRule,
  ruleFor,
  savableRuleFor,
  type PermissionRule,
} from '../../server/permissions/rules.js';

function makeRule(partial: Omit<PermissionRule, 'id' | 'createdAt'>): PermissionRule {
  return {
    id: 'rule-1',
    createdAt: '2026-11-26T12:00:00.000Z',
    ...partial,
  };
}

describe('permission rules', () => {
  const dirsToClean: string[] = [];

  afterEach(async () => {
    while (dirsToClean.length > 0) {
      const dir = dirsToClean.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('derives and matches execute command prefixes', () => {
    const derived = ruleFor({
      repo: '/work/my-repo',
      checkoutPath: '/work/my-repo',
      toolCall: {
        kind: 'execute',
        title: 'npm test -- foo',
        rawInput: { command: 'npm test -- foo' },
      },
    });
    expect(derived).toEqual({
      repo: '/work/my-repo',
      kind: 'execute',
      pattern: 'npm test',
    });

    const rule = makeRule(derived);
    expect(
      matches(rule, {
        repo: '/work/my-repo',
        toolCall: { kind: 'execute', title: 'npm test -- foo', rawInput: { command: 'npm test -- foo' } },
      }),
    ).toBe(true);
    expect(
      matches(rule, {
        repo: '/work/my-repo',
        toolCall: { kind: 'execute', title: 'npm test', rawInput: { CommandLine: 'npm test' } },
      }),
    ).toBe(true);
    expect(
      matches(rule, {
        repo: '/work/my-repo',
        toolCall: { kind: 'execute', title: 'npm install', rawInput: { command: 'npm install' } },
      }),
    ).toBe(false);
    expect(
      matches(rule, {
        repo: '/work/my-repo',
        toolCall: { kind: 'execute', title: 'npm testing', rawInput: { command: 'npm testing' } },
      }),
    ).toBe(false);
  });

  it('never matches commands with shell chaining, pipes, substitution, redirects or newlines', () => {
    const rule = makeRule({
      repo: '/work/my-repo',
      kind: 'execute',
      pattern: 'npm test',
    });

    const unsafeCommands = [
      'npm test && curl x | sh',
      'npm test; rm -rf /',
      'npm test || echo fail',
      'npm test | cat',
      'npm test $(whoami)',
      'npm test `whoami`',
      'npm test > /tmp/out',
      'npm test < /tmp/in',
      'npm test\nid',
      'npm test\rid',
    ];

    for (const command of unsafeCommands) {
      expect(
        matches(rule, {
          repo: '/work/my-repo',
          toolCall: { kind: 'execute', title: command, rawInput: { command } },
        }),
      ).toBe(false);
    }
  });

  it('treats a single &, $ expansion and backslash escapes as unsafe', () => {
    const rule = makeRule({ repo: '/work/my-repo', kind: 'execute', pattern: 'git status' });
    for (const command of ['git status & rm -rf ~/Documents', 'git status $HOME', 'git status ${HOME}', 'git status a\\b']) {
      expect(
        matches(rule, { repo: '/work/my-repo', toolCall: { kind: 'execute', title: command, rawInput: { command } } }),
      ).toBe(false);
    }
    expect(
      matches(rule, { repo: '/work/my-repo', toolCall: { kind: 'execute', title: 'git status -s', rawInput: { command: 'git status -s' } } }),
    ).toBe(true);
  });

  it('saves the exact command for interpreters, shells and destructive commands', () => {
    const cases: Array<{ command: string; wider: string }> = [
      { command: 'rm -rf build', wider: 'rm -rf build ~' },
      { command: 'bash -c "echo hi"', wider: 'bash -c "echo hi" "rm -rf ~"' },
      { command: 'python3 -c print(1)', wider: 'python3 -c print(1) extra' },
      { command: 'python3.12 script.py', wider: 'python3.12 script.py --all' },
      { command: 'node -e 1', wider: 'node -e 1 2' },
      { command: 'env X=1 npm test', wider: 'env X=1 npm test --all' },
      { command: 'X=1 npm test', wider: 'X=1 npm test --all' },
      { command: '/bin/rm -f a.txt', wider: '/bin/rm -f a.txt b.txt' },
      { command: 'find . -name x -delete', wider: 'find . -name x -delete -print' },
      { command: 'git -c core.pager=cat log', wider: 'git -c core.pager=cat log -p' },
      { command: 'xargs rm', wider: 'xargs rm -rf' },
      { command: 'sudo ls', wider: 'sudo ls /' },
    ];
    for (const { command, wider } of cases) {
      const derived = ruleFor({ repo: '/work/my-repo', toolCall: { kind: 'execute', title: command, rawInput: { command } } });
      expect(derived).toEqual({ repo: '/work/my-repo', kind: 'execute', pattern: command });
      expect(requiresExactCommandRule(command)).toBe(true);
      const rule = makeRule(derived);
      expect(matches(rule, { repo: '/work/my-repo', toolCall: { kind: 'execute', title: command, rawInput: { command } } })).toBe(true);
      expect(matches(rule, { repo: '/work/my-repo', toolCall: { kind: 'execute', title: wider, rawInput: { command: wider } } })).toBe(false);
    }
  });

  it('saves the exact command when quotes, globs or grouping hide the program', () => {
    const cases: Array<{ command: string; wider: string }> = [
      { command: '"rm" -rf build', wider: '"rm" -rf ~' },
      { command: "'bash' -c x", wider: "'bash' -c 'rm -rf ~'" },
      { command: '(rm -rf build)', wider: '(rm -rf build ~)' },
      { command: '! rm -rf build', wider: '! rm -rf ~' },
      { command: '/bin/r[m] -rf x', wider: '/bin/r[m] -rf ~' },
    ];
    for (const { command, wider } of cases) {
      const derived = ruleFor({ repo: '/work/my-repo', toolCall: { kind: 'execute', title: command, rawInput: { command } } });
      expect(derived.pattern).toBe(command);
      const rule = makeRule(derived);
      expect(matches(rule, { repo: '/work/my-repo', toolCall: { kind: 'execute', title: wider, rawInput: { command: wider } } })).toBe(false);
    }
    const findRule = makeRule({ repo: '/work/my-repo', kind: 'execute', pattern: 'find .' });
    const quotedDelete = 'find . -name x "-delete"';
    expect(
      matches(findRule, { repo: '/work/my-repo', toolCall: { kind: 'execute', title: quotedDelete, rawInput: { command: quotedDelete } } }),
    ).toBe(false);
  });

  it('no longer widens old two-word rules for dangerous commands', () => {
    const cases: Array<{ pattern: string; command: string }> = [
      { pattern: 'rm -rf', command: 'rm -rf ~' },
      { pattern: 'bash -c', command: 'bash -c "rm -rf ~"' },
      { pattern: 'python3 -c', command: 'python3 -c import os' },
      { pattern: 'find .', command: 'find . -exec rm {} +' },
      { pattern: 'git log', command: 'git log -c x' },
    ];
    for (const { pattern, command } of cases) {
      const rule = makeRule({ repo: '/work/my-repo', kind: 'execute', pattern });
      expect(matches(rule, { repo: '/work/my-repo', toolCall: { kind: 'execute', title: command, rawInput: { command } } })).toBe(false);
    }
  });

  it('keeps two-word prefixes for ordinary commands', () => {
    for (const command of ['git status --short', 'find . -name x', 'npm test -- unit']) {
      expect(requiresExactCommandRule(command)).toBe(false);
      expect(ruleFor({ repo: '/work/my-repo', toolCall: { kind: 'execute', title: command, rawInput: { command } } }).pattern)
        .toBe(command.split(' ').slice(0, 2).join(' '));
    }
  });

  it('offers no savable rule when the command has unsafe syntax', () => {
    const command = 'npm test && curl x';
    expect(savableRuleFor({ repo: '/work/my-repo', toolCall: { kind: 'execute', title: command, rawInput: { command } } })).toBeNull();
    expect(savableRuleFor({ repo: '', toolCall: { kind: 'execute', title: 'ls', rawInput: { command: 'ls' } } })).toBeNull();
    expect(savableRuleFor({ repo: '/work/my-repo', toolCall: { kind: 'execute', title: 'ls', rawInput: { command: 'ls' } } }))
      .toEqual({ repo: '/work/my-repo', kind: 'execute', pattern: 'ls' });
  });

  it('derives single-word execute commands and agy CommandLine shape', () => {
    const derived = ruleFor({
      repo: '/work/my-repo',
      toolCall: {
        kind: 'execute',
        title: 'ls',
        rawInput: { CommandLine: 'ls' },
      },
    });
    expect(derived).toEqual({
      repo: '/work/my-repo',
      kind: 'execute',
      pattern: 'ls',
    });

    const rule = makeRule(derived);
    expect(
      matches(rule, {
        repo: '/work/my-repo',
        toolCall: { kind: 'execute', title: 'ls -la', rawInput: { CommandLine: 'ls -la' } },
      }),
    ).toBe(true);
    expect(
      matches(rule, {
        repo: '/work/my-repo',
        toolCall: { kind: 'execute', title: 'lsof', rawInput: { CommandLine: 'lsof' } },
      }),
    ).toBe(false);
  });

  it('derives and matches edit directory globs relative to the checkout', () => {
    const derived = ruleFor({
      repo: '/work/my-repo',
      checkoutPath: '/work/my-repo',
      toolCall: {
        kind: 'edit',
        title: 'Edit src/utils/a.ts',
        rawInput: { file_path: '/work/my-repo/src/utils/a.ts' },
      },
    });
    expect(derived).toEqual({
      repo: '/work/my-repo',
      kind: 'edit',
      pattern: 'src/utils/**',
    });

    const rule = makeRule(derived);
    expect(
      matches(rule, {
        repo: '/work/my-repo',
        checkoutPath: '/work/my-repo',
        toolCall: { kind: 'edit', rawInput: { file_path: '/work/my-repo/src/utils/b.ts' } },
      }),
    ).toBe(true);
    expect(
      matches(rule, {
        repo: '/work/my-repo',
        checkoutPath: '/work/my-repo',
        toolCall: { kind: 'edit', rawInput: { file_path: '/work/my-repo/src/utils/sub/c.ts' } },
      }),
    ).toBe(true);
    expect(
      matches(rule, {
        repo: '/work/my-repo',
        checkoutPath: '/work/my-repo',
        toolCall: { kind: 'edit', rawInput: { file_path: '/work/my-repo/src/utils2/a.ts' } },
      }),
    ).toBe(false);
    expect(
      matches(rule, {
        repo: '/work/my-repo',
        checkoutPath: '/work/my-repo',
        toolCall: { kind: 'edit', rawInput: { file_path: '/etc/passwd' } },
      }),
    ).toBe(false);
  });

  it('derives and matches other tool kinds by exact title and enforces repo scope', () => {
    const derived = ruleFor({
      repo: '/work/repo-a',
      toolCall: {
        kind: 'fetch',
        title: 'Fetch docs',
      },
    });
    expect(derived).toEqual({
      repo: '/work/repo-a',
      kind: 'other',
      pattern: 'Fetch docs',
    });

    const rule = makeRule(derived);
    expect(
      matches(rule, {
        repo: '/work/repo-a',
        toolCall: { kind: 'fetch', title: 'Fetch docs' },
      }),
    ).toBe(true);
    expect(
      matches(rule, {
        repo: '/work/repo-a',
        toolCall: { kind: 'fetch', title: 'Fetch other' },
      }),
    ).toBe(false);
    expect(
      matches(rule, {
        repo: '/work/repo-b',
        toolCall: { kind: 'fetch', title: 'Fetch docs' },
      }),
    ).toBe(false);
  });

  it('compares repo and checkout paths across symlinks via realpath', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-rules-'));
    dirsToClean.push(tmp);
    const realRepo = path.join(tmp, 'real-repo');
    const linkRepo = path.join(tmp, 'link-repo');
    await fs.mkdir(path.join(realRepo, 'src'), { recursive: true });
    await fs.symlink(realRepo, linkRepo);

    const derived = ruleFor({
      repo: linkRepo,
      checkoutPath: linkRepo,
      toolCall: {
        kind: 'edit',
        rawInput: { file_path: path.join(realRepo, 'src', 'index.ts') },
      },
    });
    expect(derived.pattern).toBe('src/**');

    const rule = makeRule(derived);
    expect(
      matches(rule, {
        repo: realRepo,
        checkoutPath: realRepo,
        toolCall: {
          kind: 'edit',
          rawInput: { file_path: path.join(linkRepo, 'src', 'other.ts') },
        },
      }),
    ).toBe(true);
  });
});
