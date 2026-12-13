export function RoundNotes({ notes }: { notes?: string[] }) {
  if (!notes?.length) return null;
  return (
    <details className="px-2 text-[11px] text-muted">
      <summary className="cursor-pointer">Notes ({notes.length})</summary>
      <pre className="mt-1 whitespace-pre-wrap break-words font-mono">{notes.join('\n')}</pre>
    </details>
  );
}
