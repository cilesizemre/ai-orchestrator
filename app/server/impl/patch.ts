import type { DiffHunk, DiffLine, DiffLineKind, FileDiff } from '../../shared/types.js';

export type { DiffHunk, DiffLine, DiffLineKind, FileDiff };

// Match git diff header lines with a/ and b/ prefixes.
const DIFF_GIT_RE = /^diff --git a\/(.+) b\/(.+)$/;

// Match unified diff hunk headers with optional counts.
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

function stripDiffPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  const trimmed = raw.trim();
  if (trimmed === '/dev/null') {
    return '/dev/null';
  }
  if (trimmed.startsWith(prefix)) {
    return trimmed.slice(prefix.length);
  }
  return trimmed;
}

export function parsePatch(text: string): FileDiff[] {
  if (!text || !text.trim()) {
    return [];
  }

  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const files: FileDiff[] = [];
  let current: FileDiff | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  const finalizeCurrent = (): void => {
    if (!current) {
      return;
    }
    if (!current.path && current.oldPath) {
      current.path = current.oldPath;
    }
    files.push(current);
    current = null;
    currentHunk = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';

    if (line.startsWith('diff --git ')) {
      finalizeCurrent();
      const match = DIFF_GIT_RE.exec(line);
      const oldCandidate = match?.[1] ?? '';
      const newCandidate = match?.[2] ?? '';
      const isOldDevNull = oldCandidate === 'dev/null' || oldCandidate === '/dev/null';
      const isNewDevNull = newCandidate === 'dev/null' || newCandidate === '/dev/null';
      current = {
        path: isNewDevNull ? oldCandidate : newCandidate,
        oldPath: isOldDevNull ? null : oldCandidate,
        status: isOldDevNull ? 'added' : isNewDevNull ? 'deleted' : 'modified',
        added: 0,
        removed: 0,
        binary: false,
        hunks: [],
      };
      currentHunk = null;
      oldRemaining = 0;
      newRemaining = 0;
      continue;
    }

    if (!current) {
      continue;
    }

    if (currentHunk === null) {
      if (line.startsWith('new file mode ')) {
        current.status = 'added';
        current.oldPath = null;
        continue;
      }
      if (line.startsWith('deleted file mode ')) {
        current.status = 'deleted';
        continue;
      }
      if (line.startsWith('rename from ')) {
        current.oldPath = line.slice('rename from '.length);
        continue;
      }
      if (line.startsWith('rename to ')) {
        current.path = line.slice('rename to '.length);
        continue;
      }
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        current.binary = true;
        continue;
      }
      if (line.startsWith('--- ')) {
        const oldPath = stripDiffPrefix(line.slice(4), 'a/');
        if (oldPath === '/dev/null') {
          current.status = 'added';
          current.oldPath = null;
        } else {
          current.oldPath = oldPath;
          if (!current.path) {
            current.path = oldPath;
          }
        }
        continue;
      }
      if (line.startsWith('+++ ')) {
        const newPath = stripDiffPrefix(line.slice(4), 'b/');
        if (newPath === '/dev/null') {
          current.status = 'deleted';
          if (current.oldPath) {
            current.path = current.oldPath;
          }
        } else {
          current.path = newPath;
        }
        continue;
      }
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      const oldStart = Number(hunkMatch[1]);
      const oldCount = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      const newStart = Number(hunkMatch[3]);
      const newCount = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      currentHunk = {
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
      };
      current.hunks.push(currentHunk);
      oldLine = oldStart;
      newLine = newStart;
      oldRemaining = oldCount;
      newRemaining = newCount;
      continue;
    }

    if (!currentHunk || current.binary) {
      continue;
    }

    if (line.startsWith('\\ ')) {
      continue;
    }

    if (line.startsWith('+') && newRemaining > 0) {
      currentHunk.lines.push({
        kind: 'add',
        text: line.slice(1),
        oldLine: null,
        newLine,
      });
      newLine += 1;
      newRemaining -= 1;
      current.added += 1;
    } else if (line.startsWith('-') && oldRemaining > 0) {
      currentHunk.lines.push({
        kind: 'del',
        text: line.slice(1),
        oldLine,
        newLine: null,
      });
      oldLine += 1;
      oldRemaining -= 1;
      current.removed += 1;
    } else if (line.startsWith(' ') && (oldRemaining > 0 || newRemaining > 0)) {
      currentHunk.lines.push({
        kind: 'context',
        text: line.slice(1),
        oldLine,
        newLine,
      });
      oldLine += 1;
      newLine += 1;
      oldRemaining = Math.max(0, oldRemaining - 1);
      newRemaining = Math.max(0, newRemaining - 1);
    } else if (line === '' && i < lines.length - 1 && oldRemaining > 0 && newRemaining > 0) {
      currentHunk.lines.push({
        kind: 'context',
        text: '',
        oldLine,
        newLine,
      });
      oldLine += 1;
      newLine += 1;
      oldRemaining -= 1;
      newRemaining -= 1;
    }
  }

  finalizeCurrent();
  return files;
}
