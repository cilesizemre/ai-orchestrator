import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionCard } from '../../web/chat/PermissionCard.js';
import { buildTimeline, type PermissionItem } from '../../web/chat/timeline.js';
import type { LoggedEvent } from '../../shared/types.js';

function makeItem(partial: Partial<PermissionItem>): PermissionItem {
  return {
    kind: 'permission',
    requestId: 'perm-1',
    title: 'npm test',
    toolKind: 'execute',
    detail: null,
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
    state: 'pending',
    selectedOptionId: null,
    ruleId: null,
    rule: { kind: 'execute', pattern: 'npm test', exact: false },
    savedRulePattern: null,
    ...partial,
  };
}

function rememberButtons(): HTMLElement[] {
  return screen.getAllByRole('button').filter((button) => /always|remember|don't ask/i.test(button.textContent ?? ''));
}

describe('PermissionCard', () => {
  afterEach(() => {
    cleanup();
  });

  it('shows one app remember button that names the exact pattern it saves', () => {
    const onAnswer = vi.fn();
    render(<PermissionCard item={makeItem({})} agent="agy" onAnswer={onAnswer} />);

    expect(rememberButtons()).toHaveLength(1);
    const button = screen.getByRole('button', { name: 'Always allow: npm test' });
    expect(button.getAttribute('aria-description')).toContain('Commands that start with "npm test"');
    fireEvent.click(button);
    expect(onAnswer).toHaveBeenCalledWith('perm-1', 'allow', true);
  });

  it('labels an exact command rule as exact', () => {
    render(
      <PermissionCard
        item={makeItem({ title: 'rm -rf build', rule: { kind: 'execute', pattern: 'rm -rf build', exact: true } })}
        agent="agy"
        onAnswer={() => {}}
      />,
    );
    const button = screen.getByRole('button', { name: 'Always allow exactly: rm -rf build' });
    expect(button.getAttribute('aria-description')).toContain('Only the exact command "rm -rf build"');
  });

  it('hides the app button when the agent offers allow_always and labels the agent option for Claude', () => {
    const onAnswer = vi.fn();
    const options = [
      { optionId: 'always', name: "Yes, and don't ask again for npm test", kind: 'allow_always' },
      { optionId: 'allow', name: 'Yes', kind: 'allow_once' },
      { optionId: 'deny', name: 'No', kind: 'reject_once' },
    ];
    render(<PermissionCard item={makeItem({ options })} agent="claude" onAnswer={onAnswer} />);

    expect(rememberButtons()).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /^Always allow/ })).toBeNull();
    const agentButton = screen.getByRole('button', { name: 'Let Claude remember (writes .claude/settings.local.json)' });
    expect(agentButton.getAttribute('aria-description')).toContain('.claude/settings.local.json');
    fireEvent.click(agentButton);
    expect(onAnswer).toHaveBeenCalledWith('perm-1', 'always', false);
  });

  it('labels an allow_always option from another agent as an agent rule', () => {
    const options = [
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    ];
    render(<PermissionCard item={makeItem({ options })} agent="agy" onAnswer={() => {}} />);
    expect(rememberButtons()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Always allow (agent rule)' })).toBeTruthy();
  });

  it('shows no app remember button when the server offered no rule', () => {
    render(<PermissionCard item={makeItem({ rule: null })} agent="agy" onAnswer={() => {}} />);
    expect(rememberButtons()).toHaveLength(0);
    for (const button of screen.getAllByRole('button')) {
      expect(button.getAttribute('aria-description')).toBeTruthy();
    }
  });

  it('uses Escape inside the card to deny once and stops the event before it reaches Stop', () => {
    const onAnswer = vi.fn();
    const onWindowKeyDown = vi.fn();
    window.addEventListener('keydown', onWindowKeyDown);
    try {
      render(<PermissionCard item={makeItem({})} agent="agy" onAnswer={onAnswer} />);
      const button = screen.getByRole('button', { name: /^Allow$/ });
      button.focus();

      expect(fireEvent.keyDown(button, { key: 'Escape' })).toBe(false);
      expect(onAnswer).toHaveBeenCalledExactlyOnceWith('perm-1', 'deny', false);
      expect(onWindowKeyDown).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', onWindowKeyDown);
    }
  });

  it('leaves the prompt pending when Escape has no one-time denial option', () => {
    const onAnswer = vi.fn();
    const options = [
      { optionId: 'always', name: 'Always deny', kind: 'reject_always' },
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    ];
    render(<PermissionCard item={makeItem({ options })} agent="agy" onAnswer={onAnswer} />);
    const button = screen.getByRole('button', { name: /^Allow$/ });
    button.focus();

    expect(fireEvent.keyDown(button, { key: 'Escape' })).toBe(false);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('shows the saved rule with a link to Settings > Permissions after answering', () => {
    render(
      <PermissionCard
        item={makeItem({ state: 'selected', selectedOptionId: 'allow', savedRulePattern: 'npm test' })}
        agent="agy"
        onAnswer={() => {}}
      />,
    );
    expect(screen.getByTestId('permission-saved-rule').textContent).toContain('Saved rule: npm test');
    expect(screen.getByRole('link', { name: 'Settings > Permissions' }).getAttribute('href')).toBe('#/settings/permissions');
  });
});

describe('permission timeline', () => {
  function appEvent(seq: number, kind: string, payload: Record<string, unknown>): LoggedEvent {
    return { seq, at: '2026-11-29T00:00:00.000Z', dir: 'app', kind, payload };
  }

  it('carries the offered rule and the saved pattern, and turns a save error into a notice', () => {
    const toolCall = { kind: 'execute', title: 'npm test', rawInput: { command: 'npm test' } };
    const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }];
    const items = buildTimeline([
      appEvent(1, 'permission.request', { permissionId: 'p1', toolCall, options, rule: { kind: 'execute', pattern: 'npm test', exact: false } }),
      appEvent(2, 'permission.answered', { permissionId: 'p1', outcome: 'selected', optionId: 'allow', ruleId: 'r1', rulePattern: 'npm test' }),
      appEvent(3, 'permission.request', { permissionId: 'p2', toolCall, options }),
      appEvent(4, 'permission.answered', { permissionId: 'p2', outcome: 'selected', optionId: 'allow', ruleError: 'disk full' }),
    ]);
    const permissions = items.filter((item): item is PermissionItem => item.kind === 'permission');
    expect(permissions[0]).toMatchObject({ rule: { pattern: 'npm test', exact: false }, savedRulePattern: 'npm test' });
    expect(permissions[1]).toMatchObject({ rule: null, savedRulePattern: null });
    expect(items).toContainEqual({ kind: 'notice', text: 'Could not save the permission rule: disk full', tone: 'error' });
  });

  it('offers no app button for an old rule preview that is no longer used', () => {
    const toolCall = { kind: 'fetch', title: 'Fetch docs' };
    const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }];
    const items = buildTimeline([
      appEvent(1, 'permission.request', { permissionId: 'p1', toolCall, options, rule: { kind: 'other', pattern: 'Fetch docs', exact: false } }),
    ]);
    const permissions = items.filter((item): item is PermissionItem => item.kind === 'permission');
    expect(permissions[0]).toMatchObject({ rule: null });
    render(<PermissionCard item={permissions[0]!} agent="agy" onAnswer={() => {}} />);
    expect(rememberButtons()).toHaveLength(0);
    cleanup();
  });

  it('attaches the offered rule to a permission the agent already asked for', () => {
    const toolCall = { kind: 'execute', title: 'npm test', rawInput: { command: 'npm test' } };
    const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }];
    const items = buildTimeline([
      { seq: 1, at: '2026-11-29T00:00:00.000Z', dir: 'in', kind: 'session/request_permission', payload: { id: 7, params: { toolCall, options } } },
      appEvent(2, 'permission.request', { permissionId: 'p1', toolCall, options, rule: { kind: 'execute', pattern: 'npm test', exact: false } }),
    ]);
    const permissions = items.filter((item): item is PermissionItem => item.kind === 'permission');
    expect(permissions).toHaveLength(1);
    expect(permissions[0]).toMatchObject({ requestId: 'p1', rule: { kind: 'execute', pattern: 'npm test', exact: false } });
  });
});
