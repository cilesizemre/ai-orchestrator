import { useEffect, useState, type KeyboardEvent } from 'react';
import type { PermissionOptionView, PermissionRulePreview } from '../../shared/protocol.js';
import type { Backend } from '../../shared/types.js';
import type { PermissionItem } from './timeline.js';

export const PERMISSION_SETTINGS_HASH = '#/settings/permissions';

export interface PermissionCardProps {
  item: PermissionItem;
  agent: Backend;
  expired?: boolean;
  onAnswer: (permissionId: string, optionId: string | null, alwaysAllow: boolean) => void;
}

interface ButtonText {
  label: string;
  description: string;
}

const SETTINGS_HINT = 'Remove it in Settings > Permissions.';

function findAllowOnceOption(options: PermissionOptionView[]): PermissionOptionView | null {
  return options.find((opt) => opt.kind === 'allow_once') ?? null;
}

function isAllowKind(kind: string): boolean {
  return kind === 'allow_once' || kind === 'allow_always';
}

function agentRememberText(option: PermissionOptionView, agent: Backend): ButtonText {
  if (agent === 'claude') {
    return {
      label: 'Let Claude remember (writes .claude/settings.local.json)',
      description:
        'Claude saves this rule in .claude/settings.local.json in the repo. The app does not store it, so it is not in Settings > Permissions.',
    };
  }
  return {
    label: `${option.name} (agent rule)`,
    description: 'The agent saves this rule itself. The app does not store it, so it is not in Settings > Permissions.',
  };
}

function optionText(option: PermissionOptionView, agent: Backend): ButtonText {
  switch (option.kind) {
    case 'allow_always':
      return agentRememberText(option, agent);
    case 'allow_once':
      return { label: option.name, description: 'Allow only this request.' };
    case 'reject_once':
      return { label: option.name, description: 'Deny only this request.' };
    case 'reject_always':
      return { label: option.name, description: 'Deny this request. The agent may remember this choice.' };
    default:
      return { label: option.name, description: option.name };
  }
}

function appRememberText(rule: PermissionRulePreview): ButtonText {
  const intro = 'Saves an app rule for this repo.';
  if (rule.kind === 'execute' && rule.exact) {
    return {
      label: `Always allow exactly: ${rule.pattern}`,
      description: `${intro} Only the exact command "${rule.pattern}" runs without asking. ${SETTINGS_HINT}`,
    };
  }
  if (rule.kind === 'execute') {
    return {
      label: `Always allow: ${rule.pattern}`,
      description: `${intro} Commands that start with "${rule.pattern}" run without asking. ${SETTINGS_HINT}`,
    };
  }
  if (rule.kind === 'edit') {
    return {
      label: `Always allow edits: ${rule.pattern}`,
      description: `${intro} Edits to files that match "${rule.pattern}" run without asking. ${SETTINGS_HINT}`,
    };
  }
  return {
    label: `Always allow: ${rule.pattern}`,
    description: `${intro} Requests named "${rule.pattern}" run without asking. ${SETTINGS_HINT}`,
  };
}

export function PermissionCard({ item, agent, expired = false, onAnswer }: PermissionCardProps) {
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    setSubmitted(false);
  }, [item.requestId]);

  const effectiveState = item.state === 'pending' && expired ? 'expired' : item.state;
  const agentRemembers = item.options.some((opt) => opt.kind === 'allow_always');
  const allowOnceOption = findAllowOnceOption(item.options);
  const appRemember = !agentRemembers && allowOnceOption && item.rule ? appRememberText(item.rule) : null;
  const selectedOption = item.selectedOptionId
    ? item.options.find((opt) => opt.optionId === item.selectedOptionId)
    : undefined;

  const borderStyle =
    effectiveState === 'pending'
      ? 'border-warn/50 bg-warn/10'
      : effectiveState === 'auto'
        ? 'border-ok/40 bg-panel'
        : 'border-line2 bg-panel';

  const handleChoose = (optionId: string, alwaysAllow: boolean): void => {
    if (submitted || effectiveState !== 'pending' || !item.requestId) {
      return;
    }
    setSubmitted(true);
    onAnswer(item.requestId, optionId, alwaysAllow);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    const deny = item.options.find((option) => option.kind === 'reject_once');
    if (!event.repeat && deny) {
      handleChoose(deny.optionId, false);
    }
  };

  return (
    <div
      data-testid={`permission-card-${item.requestId || 'unknown'}`}
      data-permission-request-id={item.requestId}
      data-state={effectiveState}
      role="group"
      aria-label={item.title}
      tabIndex={effectiveState === 'pending' ? -1 : undefined}
      onKeyDown={handleKeyDown}
      className={`rounded-[12px] border px-3.5 py-3 text-[13px] text-text ${borderStyle}`}
    >
      <div className="flex items-center gap-2">
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${
            effectiveState === 'pending'
              ? 'bg-warn'
              : effectiveState === 'auto' || (effectiveState === 'selected' && selectedOption && isAllowKind(selectedOption.kind))
                ? 'bg-ok'
                : 'bg-dim'
          }`}
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1 truncate font-semibold text-text">{item.title}</span>
        <span className="shrink-0 rounded-full border border-line bg-panel2 px-2 py-0.5 text-[11px] text-muted">
          {item.toolKind}
        </span>
      </div>

      {item.detail && (
        <pre className="mt-2 mb-0 max-h-40 overflow-auto rounded-[8px] border border-line bg-win px-2.5 py-1.5 font-mono text-[12px] whitespace-pre-wrap break-all text-text">
          {item.detail}
        </pre>
      )}

      {effectiveState === 'pending' ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          {item.options.map((option) => {
            const text = optionText(option, agent);
            return (
              <button
                key={option.optionId}
                type="button"
                data-permission-option={option.kind}
                disabled={submitted}
                title={text.description}
                aria-description={text.description}
                onClick={() => handleChoose(option.optionId, false)}
                className={`max-w-full truncate rounded-[8px] border px-3 py-1 text-[12.5px] font-medium disabled:cursor-not-allowed disabled:opacity-50 ${
                  isAllowKind(option.kind)
                    ? 'border-accent bg-panel2 text-text hover:border-accent'
                    : 'border-line2 bg-panel text-muted hover:border-line2 hover:text-text'
                }`}
              >
                {text.label}
              </button>
            );
          })}
          {allowOnceOption && appRemember && (
            <button
              type="button"
              disabled={submitted}
              title={appRemember.description}
              aria-description={appRemember.description}
              onClick={() => handleChoose(allowOnceOption.optionId, true)}
              className="max-w-full truncate rounded-[8px] border border-ok/50 bg-panel2 px-3 py-1 text-[12.5px] font-medium text-ok hover:border-ok disabled:cursor-not-allowed disabled:opacity-50"
            >
              {appRemember.label}
            </button>
          )}
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted">
          {effectiveState === 'auto' && <span className="text-ok">Auto-allowed by rule</span>}
          {effectiveState === 'selected' && (
            <span>{selectedOption ? optionText(selectedOption, agent).label : item.selectedOptionId ?? 'Answered'}</span>
          )}
          {effectiveState === 'cancelled' && <span>Cancelled</span>}
          {effectiveState === 'expired' && <span>expired</span>}
          {item.savedRulePattern && (
            <span data-testid="permission-saved-rule" className="min-w-0 break-all">
              Saved rule: <code className="font-mono text-text">{item.savedRulePattern}</code>
              {' · '}
              <a href={PERMISSION_SETTINGS_HASH} className="text-accent underline-offset-2 hover:underline">
                Settings &gt; Permissions
              </a>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
