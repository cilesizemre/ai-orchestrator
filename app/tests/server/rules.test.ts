import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isActivePermissionRule,
} from '../../shared/types.js';
import {
  DEFAULT_PROTECTED_NAMES,
  matches,
  readProtectedNames,
  requiresExactCommandRule,
  ruleFor,
  savableRuleFor,
  type PermissionRequestInfo,
  type PermissionRule,
} from '../../server/permissions/rules.js';

const REPO = '/work/my-repo';

function execute(command: string): PermissionRequestInfo {
  return { repo: REPO, checkoutPath: REPO, toolCall: { kind: 'execute', title: command, rawInput: { command } } };
}

function edit(filePath: string): PermissionRequestInfo {
  return { repo: REPO, checkoutPath: REPO, toolCall: { kind: 'edit', rawInput: { file_path: filePath } } };
}

function editFiles(paths: string[], extra: Record<string, unknown> = {}): PermissionRequestInfo {
  return {
    repo: REPO,
    checkoutPath: REPO,
    toolCall: {
      kind: 'edit',
      title: 'Edit files',
      locations: paths.map((filePath) => ({ path: filePath })),
      content: paths.map((filePath) => ({ type: 'diff', path: filePath, oldText: 'a', newText: 'b' })),
      ...extra,
    },
  };
}

function codexEdit(locations: string[], diffPaths: string[]): PermissionRequestInfo {
  return {
    repo: REPO,
    checkoutPath: REPO,
    toolCall: { toolCallId: 'call-1', title: 'Editing files', kind: 'edit', locations: locations.map((filePath) => ({ path: filePath })) },
    earlierFiles: { diffPaths },
  };
}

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

  it('offers no rule for other tool kinds and never matches old title rules', () => {
    const sandbox: PermissionRequestInfo = {
      repo: REPO,
      checkoutPath: REPO,
      toolCall: {
        kind: 'other',
        title: 'Additional sandbox permissions',
        rawInput: { permissions: { network: { enabled: true }, fileSystem: { write: ['/Users/me/.ssh'] } }, cwd: REPO },
      },
    };
    const fetchDocs: PermissionRequestInfo = { repo: REPO, checkoutPath: REPO, toolCall: { kind: 'fetch', title: 'Fetch docs' } };
    expect(savableRuleFor(sandbox)).toBeNull();
    expect(savableRuleFor(fetchDocs)).toBeNull();
    expect(matches(makeRule({ repo: REPO, kind: 'other', pattern: 'Additional sandbox permissions' }), sandbox)).toBe(false);
    expect(matches(makeRule({ repo: REPO, kind: 'other', pattern: 'Fetch docs' }), fetchDocs)).toBe(false);
  });

  it('marks old title-based and unusable command rules as inactive', () => {
    for (const pattern of ['MCP tool', 'Run command', 'List files', 'Read README', 'https network', 'git -C /work/demo']) {
      expect(isActivePermissionRule(makeRule({ repo: REPO, kind: 'execute', pattern })), pattern).toBe(false);
    }
    for (const pattern of ['npm test', 'X=1 npm test', 'docker network', 'git status', '/usr/bin/env ls']) {
      expect(isActivePermissionRule(makeRule({ repo: REPO, kind: 'execute', pattern })), pattern).toBe(true);
    }
  });

  it('enforces repo scope', () => {
    const rule = makeRule({ repo: '/work/repo-a', kind: 'edit', pattern: 'src/**' });
    const request = (repo: string): PermissionRequestInfo => ({
      repo,
      checkoutPath: repo,
      toolCall: { kind: 'edit', rawInput: { file_path: `${repo}/src/a.ts` } },
    });
    expect(matches(rule, request('/work/repo-a'))).toBe(true);
    expect(matches(rule, request('/work/repo-b'))).toBe(false);
  });

  it('offers no execute rule and matches nothing when the request has no command', () => {
    const requests: PermissionRequestInfo[] = [
      {
        repo: REPO,
        checkoutPath: REPO,
        toolCall: { kind: 'execute', title: 'MCP tool call approval', rawInput: { serverName: 'docs', description: 'Run search' } },
      },
      { repo: REPO, checkoutPath: REPO, toolCall: { kind: 'execute', status: 'pending' } },
    ];
    for (const request of requests) {
      expect(savableRuleFor(request)).toBeNull();
      for (const pattern of ['MCP tool', 'MCP tool call approval']) {
        expect(matches(makeRule({ repo: REPO, kind: 'execute', pattern }), request), pattern).toBe(false);
      }
    }
  });

  it('never matches or saves command rules for Codex network or extra-permission approvals', () => {
    const cases: Array<{ rule: string; request: PermissionRequestInfo }> = [
      {
        rule: 'curl',
        request: {
          repo: REPO,
          checkoutPath: REPO,
          toolCall: {
            kind: 'execute',
            title: 'https network access to example.com',
            rawInput: { command: 'curl https://example.com', cwd: REPO, url: 'https://example.com' },
          },
        },
      },
      {
        rule: 'nc',
        request: {
          repo: REPO,
          checkoutPath: REPO,
          toolCall: {
            kind: 'execute',
            title: 'tcp network access to example.com',
            rawInput: { command: 'nc example.com 443', cwd: REPO },
            content: [{ type: 'content', content: { type: 'text', text: 'tcp access to example.com' } }],
          },
        },
      },
      {
        rule: 'npm test',
        request: {
          repo: REPO,
          checkoutPath: REPO,
          toolCall: {
            kind: 'execute',
            title: 'Run command',
            rawInput: { command: 'npm test', cwd: REPO, additionalPermissions: { fileSystem: { write: ['/tmp/out'] } } },
          },
        },
      },
      {
        rule: 'npm test',
        request: {
          repo: REPO,
          checkoutPath: REPO,
          toolCall: { kind: 'execute', title: 'Run command', rawInput: { command: 'npm test', cwd: REPO } },
          meta: { permission_prompt: { version: 1, title: 'Grant permissions?' } },
        },
      },
    ];
    for (const { rule, request } of cases) {
      expect(savableRuleFor(request), rule).toBeNull();
      expect(matches(makeRule({ repo: REPO, kind: 'execute', pattern: rule }), request), rule).toBe(false);
    }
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
  it('builds git rules from the subcommand and keeps -C folders outside the checkout', () => {
    const inside = savableRuleFor(execute(`git -C ${REPO}/sub status --short`));
    expect(inside).toEqual({ repo: REPO, kind: 'execute', pattern: 'git status' });
    const rule = makeRule(inside!);
    expect(matches(rule, execute('git status'))).toBe(true);
    expect(matches(rule, execute('git -C sub status'))).toBe(true);
    expect(matches(rule, execute('git -C /etc status'))).toBe(false);
    expect(matches(rule, execute('git -C ../other status'))).toBe(false);
    expect(matches(rule, execute('git -C sub log'))).toBe(false);
    expect(matches(rule, execute('git --git-dir=/tmp/x status'))).toBe(false);

    const outside = savableRuleFor(execute('git -C /etc status'));
    expect(outside?.pattern).toBe('git -C /etc status');
    expect(matches(makeRule(outside!), execute('git -C /etc log'))).toBe(false);
  });

  it('never matches saved git rules that stop before the subcommand', () => {
    for (const pattern of ['git -C', 'git -C /work/my-repo', 'git', 'git --no-pager']) {
      const rule = makeRule({ repo: REPO, kind: 'execute', pattern });
      expect(matches(rule, execute('git -C /work/my-repo push --force'))).toBe(false);
      expect(matches(rule, execute('git --no-pager log'))).toBe(false);
    }
    expect(savableRuleFor(execute('git -C /etc'))).toBeNull();
    expect(savableRuleFor(execute('git'))).toBeNull();
  });

  it('saves the full command when an option comes before the first word', () => {
    expect(ruleFor(execute('npm --prefix app test')).pattern).toBe('npm --prefix app test');
    expect(ruleFor(execute('ls -la src')).pattern).toBe('ls -la src');
    expect(matches(makeRule(ruleFor(execute('npm --prefix app test'))), execute('npm --prefix other test'))).toBe(false);
  });

  it('matches every savable execute rule against the request it came from', () => {
    for (const command of [
      'git -C sub status', 'git -C /etc status', 'git --no-pager log -1', 'npm --prefix app test',
      'npm test -- unit', 'ls', 'find . -name x', 'git -c core.pager=cat log', 'rm -rf build',
    ]) {
      const request = execute(command);
      const rule = savableRuleFor(request);
      expect(rule, command).not.toBeNull();
      expect(matches(makeRule(rule!), request), command).toBe(true);
    }
  });

  it('uses the file itself for a root-level edit instead of the whole checkout', () => {
    const rule = savableRuleFor(edit(`${REPO}/README.md`));
    expect(rule).toEqual({ repo: REPO, kind: 'edit', pattern: 'README.md' });
    expect(matches(makeRule(rule!), edit(`${REPO}/README.md`))).toBe(true);
    expect(matches(makeRule(rule!), edit(`${REPO}/package.json`))).toBe(false);
    expect(matches(makeRule(rule!), edit(`${REPO}/src/README.md`))).toBe(false);
  });

  it('offers no edit rule for protected folders or dotfiles and never matches them', () => {
    for (const target of [
      '.env', '.git/config', 'src/.env', 'src/.claude/settings.json', 'pkg/_agents/a.md', '.github/workflows/ci.yml',
      'src/.ENV', 'pkg/_AGENTS/a.md', '.AWS/credentials',
    ]) {
      expect(savableRuleFor(edit(`${REPO}/${target}`)), target).toBeNull();
      for (const pattern of ['**', 'src/**', 'pkg/**', target]) {
        expect(matches(makeRule({ repo: REPO, kind: 'edit', pattern }), edit(`${REPO}/${target}`)), `${pattern} ${target}`).toBe(false);
      }
    }
    expect(matches(makeRule({ repo: REPO, kind: 'edit', pattern: '**' }), edit(`${REPO}/src/a.ts`))).toBe(true);
  });

  it('checks every file of a multi-file edit request', () => {
    const srcRule = makeRule({ repo: REPO, kind: 'edit', pattern: 'src/**' });
    const anyRule = makeRule({ repo: REPO, kind: 'edit', pattern: '**' });
    for (const second of [`${REPO}/.git/hooks/pre-commit`, '/Users/victim/.zshrc', '/etc/hosts']) {
      const request = editFiles([`${REPO}/src/app.ts`, second]);
      expect(matches(srcRule, request), second).toBe(false);
      expect(matches(anyRule, request), second).toBe(false);
      expect(savableRuleFor(request), second).toBeNull();
    }
    expect(matches(srcRule, editFiles([`${REPO}/src/app.ts`, `${REPO}/lib/b.ts`]))).toBe(false);
    expect(matches(srcRule, editFiles([`${REPO}/src/app.ts`, `${REPO}/src/b.ts`]))).toBe(true);
  });

  it('reads edit paths from rawInput, locations and diff content together', () => {
    const rule = makeRule({ repo: REPO, kind: 'edit', pattern: 'src/**' });
    const rawAndLocation = editFiles([`${REPO}/.git/config`], { rawInput: { file_path: `${REPO}/src/app.ts` } });
    const locationAndDiff = editFiles([`${REPO}/src/app.ts`], {
      content: [{ type: 'diff', path: `${REPO}/.claude/settings.json`, oldText: null, newText: '{}' }],
    });
    const twoRawKeys: PermissionRequestInfo = {
      repo: REPO,
      checkoutPath: REPO,
      toolCall: { kind: 'edit', rawInput: { file_path: `${REPO}/src/a.ts`, path: '/etc/hosts' } },
    };
    for (const request of [rawAndLocation, locationAndDiff, twoRawKeys]) {
      expect(matches(rule, request)).toBe(false);
      expect(savableRuleFor(request)).toBeNull();
    }
  });

  it('never matches an edit request that names no file', () => {
    for (const toolCall of [{ kind: 'edit', title: 'Edit files', locations: [] }, { kind: 'edit', title: 'Edit files' }]) {
      const request: PermissionRequestInfo = { repo: REPO, checkoutPath: REPO, toolCall };
      expect(matches(makeRule({ repo: REPO, kind: 'edit', pattern: '**' }), request)).toBe(false);
      expect(savableRuleFor(request)).toBeNull();
    }
  });

  it('saves one rule for a multi-file edit only when it covers every file', () => {
    const sameDir = editFiles([`${REPO}/src/sub/b.ts`, `${REPO}/src/a.ts`, `${REPO}/src/a.ts`]);
    const rule = savableRuleFor(sameDir);
    expect(rule).toEqual({ repo: REPO, kind: 'edit', pattern: 'src/**' });
    expect(matches(makeRule(rule!), sameDir)).toBe(true);
    expect(savableRuleFor(editFiles([`${REPO}/src/a.ts`, `${REPO}/lib/b.ts`]))).toBeNull();
    expect(savableRuleFor(editFiles([`${REPO}/README.md`, `${REPO}/src/a.ts`]))).toBeNull();
  });

  it('checks the rename target that the earlier tool call reported', () => {
    const rule = makeRule({ repo: REPO, kind: 'edit', pattern: 'src/**' });
    const intoGit = codexEdit([`${REPO}/src/old.ts`], [`${REPO}/.git/hooks/pre-commit`]);
    expect(matches(rule, intoGit)).toBe(false);
    expect(savableRuleFor(intoGit)).toBeNull();
    const insideSrc = codexEdit([`${REPO}/src/old.ts`], [`${REPO}/src/new.ts`]);
    expect(matches(rule, insideSrc)).toBe(true);
    expect(savableRuleFor(insideSrc)).toEqual({ repo: REPO, kind: 'edit', pattern: 'src/**' });
  });

  it('never matches an edit when a listed file has no known change', () => {
    const rule = makeRule({ repo: REPO, kind: 'edit', pattern: 'src/**' });
    for (const request of [
      codexEdit([`${REPO}/src/a.ts`], []),
      codexEdit([`${REPO}/src/a.ts`, `${REPO}/src/b.ts`], [`${REPO}/src/a.ts`]),
      editFiles([`${REPO}/src/a.ts`, `${REPO}/src/b.ts`], { content: [] }),
    ]) {
      expect(matches(rule, request)).toBe(false);
      expect(savableRuleFor(request)).toBeNull();
    }
  });

  it('never matches a move tool call or a move target outside the rule', () => {
    const rule = makeRule({ repo: REPO, kind: 'edit', pattern: 'src/**' });
    const move: PermissionRequestInfo = {
      repo: REPO,
      checkoutPath: REPO,
      toolCall: { kind: 'move', title: 'Move file', rawInput: { path: `${REPO}/src/a.ts` } },
    };
    expect(matches(rule, move)).toBe(false);
    expect(savableRuleFor(move)).toBeNull();
    const movePath: PermissionRequestInfo = {
      repo: REPO,
      checkoutPath: REPO,
      toolCall: { kind: 'edit', rawInput: { file_path: `${REPO}/src/a.ts`, move_path: `${REPO}/.git/hooks/pre-commit` } },
    };
    expect(matches(rule, movePath)).toBe(false);
    expect(savableRuleFor(movePath)).toBeNull();
  });

  it('uses the protected names it is given and reads them from the CLI config', async () => {
    const options = { protectedNames: ['secrets'] };
    expect(savableRuleFor(edit(`${REPO}/secrets/key.txt`), options)).toBeNull();
    expect(matches(makeRule({ repo: REPO, kind: 'edit', pattern: '**' }), edit(`${REPO}/app/Secrets/key.txt`), options)).toBe(false);
    expect(matches(makeRule({ repo: REPO, kind: 'edit', pattern: '**' }), edit(`${REPO}/_agents/a.md`), options)).toBe(true);

    const aiHome = path.resolve(import.meta.dirname, '../../..');
    const listed = (await fs.readFile(path.join(aiHome, 'config', 'protected-paths'), 'utf8')).split('\n').map((line) => line.trim()).filter(Boolean);
    expect(await readProtectedNames(aiHome)).toEqual(listed);
    expect(DEFAULT_PROTECTED_NAMES).toEqual(listed);
    expect(await readProtectedNames(path.join(os.tmpdir(), 'no-such-ai-home'))).toContain('.git');
  });
});
