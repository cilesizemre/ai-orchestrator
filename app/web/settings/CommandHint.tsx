import { CopyButton } from '../chat/CopyButton.js';
import { copyText } from '../chat/clipboard.js';

export function CommandHint({ command, copyLabel }: { command: string; copyLabel: string }) {
  return (
    <div className="flex items-start gap-2 rounded-[8px] border border-line bg-win px-2.5 py-1.5 text-[12px] text-text">
      <code className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{command}</code>
      <CopyButton onCopy={() => copyText(command)} ariaLabel={copyLabel} className="shrink-0 rounded px-1 text-accent hover:bg-panel2" />
    </div>
  );
}
