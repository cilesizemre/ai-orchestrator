import type { PlanView, StageView } from '../../shared/types.js';
import { presentStage } from '../chat/stagePresentation.js';
import type { StageCallMeta } from '../chat/timeline.js';
import { groupPlanStages, planTaskIsDone } from './planTasks.js';

interface PlanProps {
  plan: PlanView | null;
  stages: StageView[];
  calls: ReadonlyMap<string, StageCallMeta>;
  onJumpToStage?: (stageId: string) => void;
}

const STAGE_CLASS = 'flex w-full items-start justify-between gap-2 rounded-md px-2 py-1.5 text-left';

function stageTime(stage: StageView, call: StageCallMeta | undefined): number {
  const round = stage.rounds.at(-1);
  const recordTime = Date.parse(stage.updatedAt ?? round?.endedAt ?? round?.startedAt ?? '');
  const callTime = Date.parse(call?.startedAt ?? '');
  return Math.max(Number.isFinite(recordTime) ? recordTime : -Infinity, Number.isFinite(callTime) ? callTime : -Infinity);
}

function stageStatus(presentation: ReturnType<typeof presentStage>): string {
  return presentation.status === 'unapplied' ? 'Completed without applying' : presentation.statusLabel;
}

function StageList({ stages, calls, onJumpToStage, label }: Omit<PlanProps, 'plan'> & { label: string }) {
  return (
    <ul aria-label={label} className="list-none space-y-1">
      {stages.map((stage) => {
        const presentation = presentStage(stage, stage.id, calls.get(stage.id));
        const details = (
          <>
            <span className="min-w-0">
              <span className="block break-words text-[11.5px] text-text">{presentation.title}</span>
              <span className="block break-all font-mono text-[10.5px] text-dim">{stage.id}</span>
            </span>
            <span className="max-w-[45%] text-right text-[10.5px] text-muted">
              {stageStatus(presentation)}
            </span>
          </>
        );
        return (
          <li key={stage.id}>
            {onJumpToStage ? (
              <button
                type="button"
                onClick={() => onJumpToStage(stage.id)}
                title="Jump to stage in chat"
                className={`${STAGE_CLASS} hover:bg-panel focus-visible:outline focus-visible:outline-accent`}
              >
                {details}
              </button>
            ) : (
              <div className={STAGE_CLASS}>{details}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function Plan({ plan, stages, calls, onJumpToStage }: PlanProps) {
  const tasks = plan?.tasks ?? [];
  const { byTask, unlinked } = groupPlanStages(stages, plan);
  const unlinkedLabel = tasks.length > 0 ? 'Stages outside the plan' : 'Session stages';

  return (
    <div className="space-y-3 px-3 py-3">
      {tasks.length === 0 ? (
        <p className="rounded-[10px] border border-line bg-panel2/40 px-3.5 py-3 text-[12px] text-muted">
          No plan tasks yet.
        </p>
      ) : (
        <ol aria-label="Plan tasks" className="m-0 list-none space-y-2">
          {tasks.map((task) => {
            const linked = byTask.get(task.id) ?? [];
            const done = planTaskIsDone(task, linked, calls);
            const latest = linked.reduce<StageView | undefined>((selected, stage) =>
              !selected || stageTime(stage, calls.get(stage.id)) >= stageTime(selected, calls.get(selected.id))
                ? stage : selected,
            undefined);
            const status = done ? 'Done' : latest ? stageStatus(presentStage(latest, latest.id, calls.get(latest.id))) : 'Pending';
            return (
              <li key={task.id} className="min-w-0 rounded-[10px] border border-line bg-panel2/40 p-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-baseline gap-1.5">
                    <span className="shrink-0 font-mono text-[11px] text-dim">{task.id}</span>
                    <span className="min-w-0 break-words text-[12px] font-semibold text-text">{task.title}</span>
                  </div>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${done ? 'bg-ok/15 text-ok' : 'bg-panel text-muted'}`}>
                    {status}
                  </span>
                </div>
                {linked.length > 0 && (
                  <div className="mt-2 border-t border-line pt-1">
                    <StageList stages={linked} calls={calls} onJumpToStage={onJumpToStage} label="Linked stages" />
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {unlinked.length > 0 && (
        <section className="rounded-[10px] border border-line bg-panel2/40 p-2.5">
          <h3 className="mb-1 text-[12px] font-semibold text-text">{unlinkedLabel}</h3>
          <StageList stages={unlinked} calls={calls} onJumpToStage={onJumpToStage} label={unlinkedLabel} />
        </section>
      )}
    </div>
  );
}
