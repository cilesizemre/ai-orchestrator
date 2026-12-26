import { useState } from 'react';
import { Message } from './Message.js';
import { Thought } from './Thought.js';
import { ToolGroup } from './ToolGroup.js';
import { ToolRow } from './ToolRow.js';
import type { ChatItem } from './timeline.js';

export type SubagentItem = Extract<ChatItem, { kind: 'subagent' }>;

export interface SubagentCardProps {
  item: SubagentItem;
  sessionId: string;
}

function renderNestedItem(child: ChatItem, index: number, sessionId: string) {
  switch (child.kind) {
    case 'user':
      return <Message key={`u-${index}`} role="user" text={child.text} compact />;
    case 'assistant':
      return <Message key={`a-${index}`} role="assistant" text={child.text} sessionId={sessionId} compact />;
    case 'thought':
      return <Thought key={`t-${index}`} text={child.text} />;
    case 'tool':
      return <ToolRow key={child.call.id} call={child.call} />;
    case 'toolGroup':
      return <ToolGroup key={`tg-${index}`} calls={child.calls} label={child.label} />;
    case 'subagent':
      return <SubagentCard key={child.id} item={child} sessionId={sessionId} />;
    case 'stage':
      return (
        <div key={child.toolCallId} className="rounded-[8px] border border-line bg-win px-2.5 py-1.5 text-[12px] text-muted">
          Stage {child.stageId ?? child.toolCallId}{child.callMeta.status === 'stopped' && ' · stopped'}
        </div>
      );
    case 'permission':
      return (
        <div key={`p-${index}`} className="rounded-[8px] border border-warn/45 bg-warn/10 px-2.5 py-1.5 text-[12px] text-warn">
          {child.title} · {child.state === 'auto' ? 'Auto-allowed by rule' : child.state}
        </div>
      );
    case 'notice':
      return (
        <div key={`n-${index}`} className="rounded-[8px] border border-line bg-win px-2.5 py-1.5 text-[12px] text-muted">
          {child.text}
        </div>
      );
    case 'stopped':
      return <div key={`s-${index}`} className="text-muted">Stopped by you</div>;
  }
}

export function SubagentCard({ item, sessionId }: SubagentCardProps) {
  const [open, setOpen] = useState(true);

  return (
    <div className="overflow-hidden rounded-[12px] border border-line2 bg-panel">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full flex-wrap items-center gap-2 border-b border-line px-3 py-2 text-left text-[13px] hover:bg-panel2/50"
      >
        <span className="h-2 w-2 shrink-0 rounded-full bg-claude" aria-hidden="true" />
        <span className="font-semibold text-text">{item.title}</span>
        {item.stopped && <span className="rounded-full bg-warn/15 px-1.5 text-[11px] text-warn">stopped</span>}
        {item.model && (
          <span className="rounded-full border border-line bg-panel2 px-2 py-0.5 font-mono text-[11px] text-muted">
            {item.model}
          </span>
        )}
        {item.effort && (
          <span className="rounded-full border border-line bg-panel2 px-2 py-0.5 text-[11px] text-muted">
            {item.effort}
          </span>
        )}
        <span className="ml-auto text-dim">{open ? '▾' : '▸'}</span>
      </button>

      {open && (
        <div className="flex flex-col gap-2.5 px-3 py-2.5 text-[12.5px]">
          {item.items.length === 0 ? (
            <span className="text-muted">{item.stopped ? 'Stopped' : 'Running...'}</span>
          ) : (
            item.items.map((child, index) => renderNestedItem(child, index, sessionId))
          )}
        </div>
      )}
    </div>
  );
}
