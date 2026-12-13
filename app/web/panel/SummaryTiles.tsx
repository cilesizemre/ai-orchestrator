import { CostSubtotals } from './Cost.js';
import { formatTokenTotal } from './panelTree.js';
import type { SessionTotals } from './sessionTotals.js';

export interface SummaryTilesProps {
  totals: SessionTotals;
  onOpenCost?: () => void;
  onOpenPlan?: () => void;
}

const TILE_CLASS = 'min-w-0 rounded-[10px] border border-line bg-panel2/50 px-2.5 py-2 text-left';
const LABEL_CLASS = 'truncate text-[10.5px] uppercase tracking-[0.06em] text-dim';
const VALUE_CLASS = 'mt-0.5 truncate font-mono text-[13px] font-semibold text-text';

export function SummaryTiles({ totals, onOpenCost, onOpenPlan }: SummaryTilesProps) {
  const { cost, tasksTotal, tasksDone, unlinkedStageCount } = totals;
  const hasCosts = cost.length > 0;
  const tokenText = totals.tokens === null ? null : formatTokenTotal(totals.tokens);
  const costTitle = cost.some((subtotal) => subtotal.partial)
    ? 'Some reported costs are incomplete. Open the cost details.'
    : 'Open the cost details';
  const stageLabel = unlinkedStageCount === 1 ? '1 stage' : `${unlinkedStageCount} stages`;
  const stageOnly = tasksTotal === 0 && unlinkedStageCount > 0;

  return (
    <div data-testid="summary-tiles" className={`mx-3 mt-2 grid shrink-0 gap-2 ${hasCosts ? 'grid-cols-2' : 'grid-cols-3'}`}>
      <button
        type="button"
        data-testid="tile-tasks"
        title={stageOnly ? 'Open session stages' : 'Open the plan'}
        onClick={onOpenPlan}
        className={`${TILE_CLASS} hover:border-accent focus-visible:outline focus-visible:outline-accent`}
      >
        <span className={`block ${LABEL_CLASS}`}>{stageOnly ? 'Stages' : 'Tasks'}</span>
        <span className={`block ${VALUE_CLASS}`}>
          {tasksTotal > 0 ? `${tasksDone} / ${tasksTotal} done` : unlinkedStageCount > 0 ? stageLabel : '—'}
        </span>
        {tasksTotal > 0 && unlinkedStageCount > 0 && (
          <span className="block truncate text-[10.5px] text-muted">{stageLabel} outside plan</span>
        )}
      </button>

      <div data-testid="tile-files" className={TILE_CLASS}>
        <div className={LABEL_CLASS}>Files ({totals.fileCount})</div>
        <div className={VALUE_CLASS}>
          {totals.fileCount === 0 ? (
            '—'
          ) : (
            <>
              <span className="text-ok">+{totals.added}</span>{' '}
              <span className="text-err">−{totals.removed}</span>
            </>
          )}
        </div>
      </div>

      <button
        type="button"
        data-testid="tile-cost"
        title={costTitle}
        onClick={onOpenCost}
        className={`${TILE_CLASS} hover:border-accent ${hasCosts ? 'col-span-2' : ''}`}
      >
        <div className={LABEL_CLASS}>Cost</div>
        {hasCosts ? (
          <>
            <div className="mt-0.5 text-[11px]"><CostSubtotals totals={cost} /></div>
            {tokenText && (
              <div data-testid="tile-cost-tokens" className="truncate font-mono text-[10.5px] text-dim">
                {tokenText}
              </div>
            )}
          </>
        ) : (
          <div className={VALUE_CLASS}>{tokenText ?? '—'}</div>
        )}
      </button>
    </div>
  );
}
