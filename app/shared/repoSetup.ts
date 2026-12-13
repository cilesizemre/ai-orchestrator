import type { RepoInfo } from './types.js';

export interface RepoSetup {
  rootsFile: string;
  canChooseFolder: boolean;
}

export type RepoFolderSelection = { folder: null } | { folder: string; repos: RepoInfo[] };

export interface WorktreeSlugPreview {
  path: string;
  suggestion: string | null;
}
