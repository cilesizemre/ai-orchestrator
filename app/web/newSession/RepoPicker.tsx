import type { RepoInfo } from '../../shared/types.js';

const CHOOSE_FOLDER_OPTION = '__choose_folder__';

export interface RepoPickerProps {
  repos: RepoInfo[];
  value: string;
  loading?: boolean;
  canChooseFolder?: boolean;
  choosingFolder?: boolean;
  onChange: (repoPath: string) => void;
  onChooseFolder?: () => void;
}

function parentFolderName(repoPath: string): string {
  const trimmed = repoPath.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  if (idx <= 0) {
    return '';
  }
  const parent = trimmed.slice(0, idx);
  const parentIdx = parent.lastIndexOf('/');
  return parentIdx >= 0 ? parent.slice(parentIdx + 1) : parent;
}

function formatRepoLabel(repo: RepoInfo, duplicateName: boolean): string {
  const parent = duplicateName ? parentFolderName(repo.path) : '';
  const namePart = parent ? `${parent}/${repo.name}` : repo.name;
  if (repo.isGitRepo === false) {
    return `${namePart} (folder)`;
  }
  const branchPart = repo.branch ? ` · ${repo.branch}` : '';
  const dirtyPart = repo.dirty > 0 ? ` (${repo.dirty} dirty)` : '';
  return `${namePart}${branchPart}${dirtyPart}`;
}

export function RepoPicker({
  repos, value, loading = false, canChooseFolder, choosingFolder = false, onChange, onChooseFolder,
}: RepoPickerProps) {
  const nameCounts = new Map<string, number>();
  for (const repo of repos) {
    nameCounts.set(repo.name, (nameCounts.get(repo.name) ?? 0) + 1);
  }

  const canChoose = Boolean(canChooseFolder && onChooseFolder);
  const disabled = loading || choosingFolder || (repos.length === 0 && !canChoose);

  return (
    <label className="inline-flex items-center gap-1.5 rounded-[9px] border border-line2 bg-panel2 px-2.5 py-1 text-[12.5px] text-text">
      <span aria-hidden="true">📁</span>
      <select
        aria-label="Repository"
        value={disabled ? '' : value}
        disabled={disabled}
        onChange={(event) => {
          if (event.target.value === CHOOSE_FOLDER_OPTION) {
            onChooseFolder?.();
            return;
          }
          onChange(event.target.value);
        }}
        className="max-w-[240px] cursor-pointer bg-transparent text-[12.5px] text-text focus:outline-none disabled:cursor-not-allowed disabled:text-muted"
      >
        {loading && repos.length === 0 ? (
          <option value="">Loading repos...</option>
        ) : repos.length === 0 ? (
          <option value="">No repos found</option>
        ) : (
          repos.map((repo) => (
            <option key={repo.path} value={repo.path} className="bg-panel text-text">
              {formatRepoLabel(repo, (nameCounts.get(repo.name) ?? 0) > 1)}
            </option>
          ))
        )}
        {!loading && canChoose && (
          <option value={CHOOSE_FOLDER_OPTION} className="bg-panel text-text">Choose folder…</option>
        )}
      </select>
    </label>
  );
}
