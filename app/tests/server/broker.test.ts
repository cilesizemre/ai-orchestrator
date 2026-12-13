import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionBroker } from '../../server/permissions/broker.js';
import { createSettingsStore, type SettingsStore } from '../../server/settings/settingsStore.js';
import type { PermissionRequestEvent, ServerEvent } from '../../shared/protocol.js';

function makeExecuteRequest(command: string) {
  return {
    toolCall: {
      toolCallId: `call-${command}`,
      kind: 'execute',
      title: command,
      rawInput: { command },
    },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  };
}

function waitForRequest(events: ServerEvent[]): Promise<PermissionRequestEvent> {
  return vi.waitFor(() => {
    const found = events.find((e): e is PermissionRequestEvent => e.type === 'permission.request');
    if (!found) {
      throw new Error('Expected permission.request event');
    }
    return found;
  });
}

describe('PermissionBroker', () => {
  let tempDir: string;
  let settingsStore: SettingsStore;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-broker-'));
    settingsStore = createSettingsStore(tempDir);
    await settingsStore.read();
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('emits permission.request and waiting status for non-matching requests, then resolves on answer', async () => {
    const events: ServerEvent[] = [];
    const statuses: string[] = [];
    const appLogs: Array<{ sessionId: string; kind: string; payload: Record<string, unknown> }> = [];

    const broker = new PermissionBroker({
      settingsStore,
      getSessionContext: () => ({ repo: '/work/demo', checkoutPath: '/work/demo' }),
      logAppEvent: (sessionId, kind, payload) => {
        appLogs.push({ sessionId, kind, payload });
      },
      onStatusChange: (_sessionId, status) => {
        statuses.push(status);
      },
      onEvent: (event) => {
        events.push(event);
      },
    });

    const pendingPromise = broker.request('sess-1', makeExecuteRequest('npm test -- unit'));

    await new Promise((resolve) => setTimeout(resolve, 10));
    const reqEvent = events.find((e) => e.type === 'permission.request');
    expect(reqEvent).toBeDefined();
    expect(statuses).toEqual(['waiting']);
    expect(appLogs.some((entry) => entry.kind === 'permission.request')).toBe(true);

    if (!reqEvent || reqEvent.type !== 'permission.request') {
      throw new Error('Expected permission.request event');
    }

    await broker.answer('sess-1', reqEvent.permissionId, 'allow', false);
    const answer = await pendingPromise;
    expect(answer).toEqual({ optionId: 'allow' });
    expect(statuses).toEqual(['waiting', 'running']);
    expect(events.some((e) => e.type === 'permission.resolved' && e.outcome === 'selected')).toBe(true);
    expect(appLogs.some((entry) => entry.kind === 'permission.answered')).toBe(true);

    const savedSettings = await settingsStore.read();
    expect(savedSettings.permissionRules).toEqual([]);
  });

  it('stores a rule when remember is true on an allow option and auto-allows matching requests', async () => {
    const events: ServerEvent[] = [];
    const statuses: string[] = [];
    const appLogs: Array<{ sessionId: string; kind: string; payload: Record<string, unknown> }> = [];

    const broker = new PermissionBroker({
      settingsStore,
      getSessionContext: () => ({ repo: '/work/demo', checkoutPath: '/work/demo' }),
      logAppEvent: (sessionId, kind, payload) => {
        appLogs.push({ sessionId, kind, payload });
      },
      onStatusChange: (_sessionId, status) => {
        statuses.push(status);
      },
      onEvent: (event) => {
        events.push(event);
      },
    });

    const firstPromise = broker.request('sess-1', makeExecuteRequest('npm test -- a'));
    await new Promise((resolve) => setTimeout(resolve, 10));

    const reqEvent = events.find((e) => e.type === 'permission.request');
    if (!reqEvent || reqEvent.type !== 'permission.request') {
      throw new Error('Expected permission.request event');
    }

    await broker.answer('sess-1', reqEvent.permissionId, 'allow', true);
    expect(await firstPromise).toEqual({ optionId: 'allow' });

    const settingsAfterRemember = await settingsStore.read();
    expect(settingsAfterRemember.permissionRules).toHaveLength(1);
    const savedRule = settingsAfterRemember.permissionRules[0]!;
    expect(savedRule.repo).toBe('/work/demo');
    expect(savedRule.kind).toBe('execute');
    expect(savedRule.pattern).toBe('npm test');

    events.length = 0;
    statuses.length = 0;
    appLogs.length = 0;

    const autoAnswer = await broker.request('sess-1', makeExecuteRequest('npm test -- b'));
    expect(autoAnswer).toEqual({ optionId: 'allow' });
    expect(statuses).toEqual([]);
    expect(events.some((e) => e.type === 'permission.request')).toBe(false);
    expect(
      events.some(
        (e) =>
          e.type === 'permission.resolved' &&
          e.outcome === 'selected' &&
          e.optionId === 'allow' &&
          e.autoAllowed === true,
      ),
    ).toBe(true);
    const autoLog = appLogs.find((entry) => entry.kind === 'permission.auto');
    expect(autoLog).toBeDefined();
    expect(autoLog?.payload.ruleId).toBe(savedRule.id);

    const unsafePromise = broker.request('sess-1', makeExecuteRequest('npm test && curl x | sh'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events.some((e) => e.type === 'permission.request')).toBe(true);
    expect(statuses).toEqual(['waiting']);

    broker.cancelSession('sess-1', 'expired');
    expect(await unsafePromise).toEqual({ cancelled: true });
  });

  it('does not store a rule when remember is true on a reject option', async () => {
    const events: ServerEvent[] = [];
    const broker = new PermissionBroker({
      settingsStore,
      getSessionContext: () => ({ repo: '/work/demo', checkoutPath: '/work/demo' }),
      onEvent: (event) => {
        events.push(event);
      },
    });

    const pending = broker.request('sess-1', makeExecuteRequest('git push'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const reqEvent = events.find((e) => e.type === 'permission.request');
    if (!reqEvent || reqEvent.type !== 'permission.request') {
      throw new Error('Expected permission.request event');
    }

    await broker.answer('sess-1', reqEvent.permissionId, 'deny', true);
    expect(await pending).toEqual({ optionId: 'deny' });
    expect((await settingsStore.read()).permissionRules).toEqual([]);
  });

  it('cancels open requests as expired on session close or app quit', async () => {
    const events: ServerEvent[] = [];
    const appLogs: Array<{ sessionId: string; kind: string; payload: Record<string, unknown> }> = [];
    const broker = new PermissionBroker({
      settingsStore,
      getSessionContext: () => ({ repo: '/work/demo', checkoutPath: '/work/demo' }),
      logAppEvent: (sessionId, kind, payload) => {
        appLogs.push({ sessionId, kind, payload });
      },
      onEvent: (event) => {
        events.push(event);
      },
    });

    const pending = broker.request('sess-1', makeExecuteRequest('echo hi'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(broker.hasPending('sess-1')).toBe(true);

    broker.expireAll();
    expect(await pending).toEqual({ cancelled: true });
    expect(broker.hasPending('sess-1')).toBe(false);
    expect(events.some((e) => e.type === 'permission.resolved' && e.outcome === 'expired')).toBe(true);
    expect(appLogs.some((entry) => entry.kind === 'permission.expired')).toBe(true);
  });

  it('shows the rule pattern on the request and saves exactly that pattern', async () => {
    const events: ServerEvent[] = [];
    const appLogs: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    const broker = new PermissionBroker({
      settingsStore,
      getSessionContext: () => ({ repo: '/work/demo', checkoutPath: '/work/demo' }),
      logAppEvent: (_sessionId, kind, payload) => {
        appLogs.push({ kind, payload });
      },
      onEvent: (event) => {
        events.push(event);
      },
    });

    const pending = broker.request('sess-1', makeExecuteRequest('rm -rf build'));
    const reqEvent = await waitForRequest(events);
    if (!reqEvent || reqEvent.type !== 'permission.request') {
      throw new Error('Expected permission.request event');
    }
    expect(reqEvent.rule).toEqual({ kind: 'execute', pattern: 'rm -rf build', exact: true });
    expect(appLogs.find((entry) => entry.kind === 'permission.request')?.payload.rule).toEqual(reqEvent.rule);

    await broker.answer('sess-1', reqEvent.permissionId, 'allow', true);
    expect(await pending).toEqual({ optionId: 'allow' });
    const saved = (await settingsStore.read()).permissionRules;
    expect(saved.map((rule) => rule.pattern)).toEqual([reqEvent.rule?.pattern]);
    const answered = appLogs.find((entry) => entry.kind === 'permission.answered');
    expect(answered?.payload).toMatchObject({ ruleId: saved[0]!.id, rulePattern: 'rm -rf build' });
  });

  it('offers no rule for a command with unsafe syntax', async () => {
    const events: ServerEvent[] = [];
    const broker = new PermissionBroker({
      settingsStore,
      getSessionContext: () => ({ repo: '/work/demo', checkoutPath: '/work/demo' }),
      onEvent: (event) => {
        events.push(event);
      },
    });

    const pending = broker.request('sess-1', makeExecuteRequest('npm test & curl x'));
    const reqEvent = await waitForRequest(events);
    if (!reqEvent || reqEvent.type !== 'permission.request') {
      throw new Error('Expected permission.request event');
    }
    expect(reqEvent.rule).toBeUndefined();
    await broker.answer('sess-1', reqEvent.permissionId, 'allow', true);
    expect(await pending).toEqual({ optionId: 'allow' });
    expect((await settingsStore.read()).permissionRules).toEqual([]);
  });

  it('answers the agent even when saving the rule fails, and reports the save error', async () => {
    const events: ServerEvent[] = [];
    const statuses: string[] = [];
    const appLogs: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    const failingStore: SettingsStore = {
      read: () => settingsStore.read(),
      write: () => Promise.reject(new Error('disk full')),
      update: () => Promise.reject(new Error('disk full')),
      corruptBackupPath: () => null,
    };
    const broker = new PermissionBroker({
      settingsStore: failingStore,
      getSessionContext: () => ({ repo: '/work/demo', checkoutPath: '/work/demo' }),
      logAppEvent: (_sessionId, kind, payload) => {
        appLogs.push({ kind, payload });
      },
      onStatusChange: (_sessionId, status) => {
        statuses.push(status);
      },
      onEvent: (event) => {
        events.push(event);
      },
    });

    const pending = broker.request('sess-1', makeExecuteRequest('npm test -- a'));
    const reqEvent = await waitForRequest(events);
    if (!reqEvent || reqEvent.type !== 'permission.request') {
      throw new Error('Expected permission.request event');
    }

    await expect(broker.answer('sess-1', reqEvent.permissionId, 'allow', true)).resolves.toBeUndefined();
    expect(await pending).toEqual({ optionId: 'allow' });
    expect(broker.hasPending('sess-1')).toBe(false);
    expect(statuses).toEqual(['waiting', 'running']);
    const answered = appLogs.find((entry) => entry.kind === 'permission.answered');
    expect(answered?.payload).toMatchObject({ outcome: 'selected', optionId: 'allow', ruleError: 'disk full' });
    expect(answered?.payload.ruleId).toBeUndefined();
    expect(events.some((e) => e.type === 'permission.resolved' && e.outcome === 'selected')).toBe(true);
  });

  it('rejects an option id the agent did not offer and keeps the request open', async () => {
    const events: ServerEvent[] = [];
    const broker = new PermissionBroker({
      settingsStore,
      getSessionContext: () => ({ repo: '/work/demo', checkoutPath: '/work/demo' }),
      onEvent: (event) => {
        events.push(event);
      },
    });

    const pending = broker.request('sess-1', makeExecuteRequest('npm test'));
    const reqEvent = await waitForRequest(events);
    if (!reqEvent || reqEvent.type !== 'permission.request') {
      throw new Error('Expected permission.request event');
    }

    await expect(broker.answer('sess-1', reqEvent.permissionId, 'allow_everything', true)).rejects.toThrow(
      /Unknown permission option/,
    );
    expect(broker.hasPending('sess-1')).toBe(true);
    expect((await settingsStore.read()).permissionRules).toEqual([]);

    await broker.answer('sess-1', reqEvent.permissionId, 'deny', false);
    expect(await pending).toEqual({ optionId: 'deny' });
  });

  it('validates typed permission rules in settingsStore', async () => {
    await expect(
      settingsStore.update({
        permissionRules: [{ id: 'bad-1', repo: '/work/demo', kind: 'invalid', pattern: 'ls', createdAt: '2026-11-26T00:00:00.000Z' }],
      }),
    ).rejects.toThrow(/Invalid permission rule/);

    const validRule = {
      id: 'rule-ok',
      repo: '/work/demo',
      kind: 'execute' as const,
      pattern: 'npm test',
      createdAt: '2026-11-26T00:00:00.000Z',
    };
    const updated = await settingsStore.update({ permissionRules: [validRule] });
    expect(updated.permissionRules).toEqual([validRule]);
  });
});
