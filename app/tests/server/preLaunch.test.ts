import { describe, expect, it } from 'vitest';
import { preLaunchFailureMessage, runPreLaunchCommand } from '../../server/subscriptions/preLaunch.js';
import type { Subscription } from '../../shared/types.js';

function subscription(env: Record<string, string> = {}): Subscription {
  return {
    id: 'claude-work',
    name: 'Claude · Work',
    backend: 'claude',
    enabled: true,
    isDefault: true,
    configDir: null,
    preLaunchCommand: 'sync --token=cmd-secret',
    env,
    models: null,
    showQuota: true,
  };
}

describe('preLaunchFailureMessage', () => {
  it('names the exit code and the stderr', () => {
    expect(preLaunchFailureMessage(subscription(), { code: 2 }, '  sync broken\n')).toBe(
      'Pre-launch command for "Claude · Work" failed (exit code 2): sync broken',
    );
  });

  it('omits the stderr part when stderr is empty', () => {
    expect(preLaunchFailureMessage(subscription(), { code: 1 }, ' \n')).toBe(
      'Pre-launch command for "Claude · Work" failed (exit code 1)',
    );
  });

  it('names a timeout and a signal', () => {
    expect(preLaunchFailureMessage(subscription(), { code: null, signal: 'SIGTERM', killed: true }, '')).toBe(
      'Pre-launch command for "Claude · Work" failed (timed out after 30s)',
    );
    expect(preLaunchFailureMessage(subscription(), { code: 143, signal: null, killed: true }, '')).toBe(
      'Pre-launch command for "Claude · Work" failed (timed out after 30s)',
    );
    expect(preLaunchFailureMessage(subscription(), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }, '')).toBe(
      'Pre-launch command for "Claude · Work" failed (ERR_CHILD_PROCESS_STDIO_MAXBUFFER)',
    );
    expect(preLaunchFailureMessage(subscription(), { code: null, signal: 'SIGKILL', killed: false }, '')).toBe(
      'Pre-launch command for "Claude · Work" failed (signal SIGKILL)',
    );
  });

  it('hides env values of four or more characters and keeps short ones', () => {
    const sub = subscription({ API_TOKEN: 'tok-123456', LONGER: 'tok-123456-extra', SHORT: 'abc' });
    expect(preLaunchFailureMessage(sub, { code: 1 }, 'bad tok-123456-extra and tok-123456 for abc')).toBe(
      'Pre-launch command for "Claude · Work" failed (exit code 1): bad *** and *** for abc',
    );
  });

  it('keeps only the last 300 characters of stderr and hides secrets before cutting', () => {
    const secret = 'sekret-value';
    const stderr = `${'a'.repeat(400)}${secret}${'b'.repeat(295)}`;
    const message = preLaunchFailureMessage(subscription({ KEY: secret }), { code: 1 }, stderr);
    const detail = message.split('): ')[1] ?? '';
    expect(detail).toHaveLength(300);
    expect(detail).toBe(`aa***${'b'.repeat(295)}`);
    expect(message).not.toContain('sekret');
  });
});

describe('runPreLaunchCommand', () => {
  it('never puts the command in the error and hides env values in stderr', async () => {
    const sub = subscription({ API_TOKEN: 'tok-123456' });
    const command = 'echo "denied for $API_TOKEN" >&2; exit 3 # cmd-secret';
    const run = runPreLaunchCommand(sub, command, {
      PATH: '/usr/bin:/bin',
      API_TOKEN: 'tok-123456',
    });

    await expect(run).rejects.toThrow('Pre-launch command for "Claude · Work" failed (exit code 3): denied for ***');
    await run.catch((err: unknown) => {
      expect(String(err)).not.toContain('cmd-secret');
      expect(String(err)).not.toContain('/bin/sh');
    });
  });

  it('reports a timeout', async () => {
    const sub = subscription();
    await expect(runPreLaunchCommand(sub, 'sleep 5', { PATH: '/usr/bin:/bin' }, 100)).rejects.toThrow(
      'Pre-launch command for "Claude · Work" failed (timed out after 0.1s)',
    );
  });

  it('resolves on success', async () => {
    await expect(runPreLaunchCommand(subscription(), 'true', { PATH: '/usr/bin:/bin' })).resolves.toBeUndefined();
  });
});
