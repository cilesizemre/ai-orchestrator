import { isActivePermissionRule, type PermissionRule } from '../../shared/types.js';

export interface PermissionRulesProps {
  rules: PermissionRule[];
  onDelete: (id: string) => void;
}

const INACTIVE_RULE_HINT = 'This kind of rule no longer works. You can delete it.';

function repoDisplayName(repoPath: string): string {
  const trimmed = repoPath.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

export function PermissionRules({ rules, onDelete }: PermissionRulesProps) {
  if (rules.length === 0) {
    return <p className="m-0 text-[13px] text-muted">No saved permission rules.</p>;
  }

  return (
    <div className="space-y-2">
      {rules.map((rule) => (
        <div
          key={rule.id}
          data-rule-id={rule.id}
          className="flex items-center gap-3 rounded-[10px] border border-line bg-panel px-3 py-2.5 text-[13px]"
        >
          <span className="shrink-0 rounded-full border border-line bg-panel2 px-2 py-0.5 text-[11px] font-medium text-muted">
            {rule.kind}
          </span>
          {!isActivePermissionRule(rule) && (
            <span className="shrink-0 rounded-full border border-warn/50 bg-warn/10 px-2 py-0.5 text-[11px] font-medium text-warn">
              Inactive
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate font-mono text-[12.5px] text-text">{rule.pattern}</div>
            <div className="truncate text-[11.5px] text-muted" title={rule.repo}>
              {repoDisplayName(rule.repo)}
            </div>
            {!isActivePermissionRule(rule) && <div className="truncate text-[11.5px] text-warn">{INACTIVE_RULE_HINT}</div>}
          </div>
          <button
            type="button"
            onClick={() => onDelete(rule.id)}
            aria-label={`Delete rule ${rule.pattern}`}
            className="shrink-0 rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1 text-[12px] text-muted hover:border-err hover:text-err"
          >
            Delete
          </button>
        </div>
      ))}
    </div>
  );
}
