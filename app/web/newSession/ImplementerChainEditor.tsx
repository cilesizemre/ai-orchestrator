import { ACTIVE_BACKENDS } from '../../shared/types.js';
import { useState } from 'react';
import { bestScoreWithin, type Catalog } from '../../shared/catalog.js';
import { implementerRouteKey } from '../../shared/implementerRoutes.js';
import type { Backend, Effort, Subscription, Team } from '../../shared/types.js';
import { BACKEND_SWATCH } from '../settings/subscriptionList.js';
import { implementerLabel, implementerModels, namedImplementerProblem, hasEnabledSubscription } from './implementerSelection.js';
import { ALL_EFFORTS } from './teamSelection.js';

type Implementer = Team['implementers'][number];

function fitsChain(option: Implementer, chain: Team['implementers']): boolean {
  return !chain.some((item) => item.backend === option.backend &&
    (!item.subscriptionId || !option.subscriptionId || item.subscriptionId === option.subscriptionId));
}


export function ImplementerChainEditor({ catalog, subscriptions, implementers, onChange, allowEmpty = false }: {
  catalog: Catalog;
  subscriptions: Subscription[];
  implementers: Team['implementers'];
  onChange: (implementers: Team['implementers']) => void;
  allowEmpty?: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const choices = ACTIVE_BACKENDS.flatMap((backend): Implementer[] => {
    if (!hasEnabledSubscription(subscriptions, backend)) return [];
    const named = subscriptions.filter((sub) => sub.backend === backend && sub.enabled).map((sub) => ({
      backend, subscriptionId: sub.id, maxEffort: null,
    }));
    return [{ backend, maxEffort: null }, ...named.filter((item) => !namedImplementerProblem(item, subscriptions))];
  });
  const unusedRoutes = choices.filter((option) => fitsChain(option, implementers));

  const handleMaxEffortChange = (index: number, rawValue: string): void => {
    const maxEffort: Effort | null = rawValue === '' ? null : (rawValue as Effort);
    onChange(implementers.map((item, idx) => {
      if (idx !== index) return item;
      const { allowFixed, ...remaining } = item;
      return { ...remaining, maxEffort, ...(maxEffort && allowFixed ? { allowFixed } : {}) };
    }));
  };

  const handleAllowFixedChange = (index: number, allowFixed: boolean): void => {
    onChange(implementers.map((item, idx) => idx === index ? { ...item, allowFixed } : item));
  };

  const handleMove = (index: number, delta: -1 | 1): void => {
    const target = index + delta;
    const next = [...implementers];
    const current = next[index];
    const swap = next[target];
    if (!current || !swap) return;
    next[index] = swap;
    next[target] = current;
    onChange(next);
  };

  const handleRemove = (index: number): void => {
    if (!allowEmpty && implementers.length <= 1) return;
    onChange(implementers.filter((_, idx) => idx !== index));
  };

  const handleAdd = (route: Implementer): void => {
    onChange([...implementers, route]);
    setAdding(false);
  };

  return (
    <>
      <div className="flex items-center gap-2 border-b border-line px-3.5 py-2.5 text-[11.5px] uppercase tracking-[0.06em] text-dim">
        <span>Implementers · tried in order</span>
        <span className="flex-1" />
        <span className="hidden normal-case tracking-normal text-dim sm:inline">
          scores: at chosen effort, Artificial Analysis
        </span>
      </div>

      {allowEmpty && implementers.length === 0 && (
        <p className="m-0 border-b border-line px-3.5 py-2.5 text-[12px] text-muted">Coordinator only</p>
      )}

      {implementers.map((item, idx) => {
        const key = implementerRouteKey(item);
        const label = implementerLabel(item, subscriptions);
        const problem = namedImplementerProblem(item, subscriptions);
        const otherRoutes = implementers.filter((_, index) => index !== idx);
        const alternatives = choices.filter((option) => option.backend === item.backend &&
          fitsChain(option, otherRoutes));
        const models = problem ? [] : implementerModels(item, subscriptions, catalog);
        return (
          <div key={key}>
            {idx > 0 && (
              <div className="border-b border-line py-1 pr-3.5 pl-12 text-[11px] text-dim">
                ↓ next on quota
              </div>
            )}
            <div
              data-testid={`implementer-row-${key}`}
              className="flex flex-wrap items-center gap-2.5 border-b border-line px-3.5 py-2.5 text-[13px]"
            >
              <span className="grid h-5 w-[22px] shrink-0 place-items-center rounded-full bg-accent/15 text-[11px] font-bold text-accent">
                #{idx + 1}
              </span>

              <span className="inline-flex min-w-[92px] items-center gap-2 font-semibold text-text">
                <span className={`h-2 w-2 shrink-0 rounded-full ${BACKEND_SWATCH[item.backend]}`} />
                <span title={item.subscriptionId}>{label}</span>
              </span>

              {alternatives.some((option) => option.subscriptionId !== item.subscriptionId) && (
                <select
                  aria-label={`${label} account`}
                  value={item.subscriptionId ?? ''}
                  onChange={(event) => {
                    const selected = alternatives.find((option) => (option.subscriptionId ?? '') === event.target.value);
                    if (!selected) return;
                    onChange(implementers.map((route, index) => index === idx
                      ? { ...selected, maxEffort: route.maxEffort, ...(route.allowFixed ? { allowFixed: true } : {}) }
                      : route));
                  }}
                  className="max-w-full cursor-pointer rounded-[9px] border border-line2 bg-panel2 px-2.5 py-1 text-[12.5px] text-text"
                >
                  {problem && <option value={item.subscriptionId} disabled>Unavailable ({item.subscriptionId})</option>}
                  {alternatives.map((option) => (
                    <option key={implementerRouteKey(option)} value={option.subscriptionId ?? ''}>
                      {option.subscriptionId ? implementerLabel(option, subscriptions) : 'Default adapter'}
                    </option>
                  ))}
                </select>
              )}

              <span className="text-[11px] uppercase tracking-[0.05em] text-dim">Max</span>
              <select
                aria-label={`${label} max effort`}
                value={item.maxEffort ?? ''}
                onChange={(event) => handleMaxEffortChange(idx, event.target.value)}
                className="cursor-pointer rounded-[9px] border border-line2 bg-panel2 px-2.5 py-1 text-[12.5px] text-text focus:border-accent focus:outline-none"
              >
                <option value="" className="bg-panel text-text">
                  No limit
                </option>
                {ALL_EFFORTS.map((effort) => (
                  <option key={effort} value={effort} className="bg-panel text-text">
                    {effort}
                  </option>
                ))}
              </select>

              {item.maxEffort && (
                <label className="inline-flex items-center gap-1.5 text-[11.5px] text-muted">
                  <input
                    type="checkbox"
                    checked={item.allowFixed ?? false}
                    onChange={(event) => handleAllowFixedChange(idx, event.target.checked)}
                  />
                  Allow fixed-effort models
                </label>
              )}

              <span className="ml-1 text-[11px] uppercase tracking-[0.05em] text-dim">Models</span>
              <div className="flex flex-wrap gap-1.5">
                {!problem && models.length === 0 && (
                  <span className="text-[11.5px] text-muted">No matching models in the catalog</span>
                )}
                {models.map((model) => {
                  const score = bestScoreWithin(model.id, item.maxEffort, catalog.scores);
                  return (
                    <span
                      key={model.alias}
                      data-testid={`model-chip-${key}-${model.alias}`}
                      className="inline-flex items-center gap-1 rounded-[7px] border border-line bg-panel2 px-2 py-0.5 text-[11.5px] text-muted"
                    >
                      <span>{model.alias}</span>
                      <b className="font-semibold text-text tabular-nums">{score !== null ? score : '—'}</b>
                    </span>
                  );
                })}
              </div>

              <div className="ml-auto flex items-center gap-0.5 text-[12px] text-dim">
                <button
                  type="button"
                  aria-label={`Move ${label} up`}
                  disabled={idx === 0}
                  onClick={() => handleMove(idx, -1)}
                  className="rounded px-1.5 py-0.5 hover:bg-panel2 hover:text-text disabled:cursor-not-allowed disabled:opacity-30"
                >
                  ↑
                </button>
                <button
                  type="button"
                  aria-label={`Move ${label} down`}
                  disabled={idx === implementers.length - 1}
                  onClick={() => handleMove(idx, 1)}
                  className="rounded px-1.5 py-0.5 hover:bg-panel2 hover:text-text disabled:cursor-not-allowed disabled:opacity-30"
                >
                  ↓
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${label}`}
                  disabled={!allowEmpty && implementers.length <= 1}
                  onClick={() => handleRemove(idx)}
                  className="rounded px-1.5 py-0.5 hover:bg-panel2 hover:text-err disabled:cursor-not-allowed disabled:opacity-30"
                >
                  ✕
                </button>
              </div>
              {problem && <p role="status" className="m-0 w-full pl-8 text-[12px] text-warn">{problem}</p>}
            </div>
          </div>
        );
      })}

      {unusedRoutes.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 px-3.5 py-2.5 text-[13px]">
          {!adding ? (
            <button
              type="button"
              onClick={() => setAdding(true)}
              className="font-medium text-accent hover:underline"
            >
              + Add implementer
            </button>
          ) : (
            <>
              <span className="text-[12px] text-muted">Add:</span>
              {unusedRoutes.map((route) => (
                <button
                  key={implementerRouteKey(route)}
                  type="button"
                  aria-label={`Add ${implementerLabel(route, subscriptions)}`}
                  onClick={() => handleAdd(route)}
                  className="inline-flex items-center gap-1.5 rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1 text-[12.5px] font-medium text-text hover:border-accent"
                >
                  <span className={`h-2 w-2 rounded-full ${BACKEND_SWATCH[route.backend]}`} />
                  <span title={route.subscriptionId}>{implementerLabel(route, subscriptions)}</span>
                </button>
              ))}
              <button
                type="button"
                aria-label={allowEmpty ? 'Cancel adding implementer' : undefined}
                onClick={() => setAdding(false)}
                className="ml-auto text-[12px] text-muted hover:text-text"
              >
                Cancel
              </button>
            </>
          )}
        </div>
      )}
    </>
  );
}
