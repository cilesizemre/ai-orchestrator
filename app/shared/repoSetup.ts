import type { RepoInfo } from './types.js';

export interface RepoSetup {
  rootsFile: string;
  canChooseFolder: boolean;
  roots?: string[];
}

export type RepoFolderSelection =
  | { folder: null }
  | { folder: string; repos: RepoInfo[]; roots?: string[] };

export interface RepoRootsUpdate {
  roots: string[];
  repos: RepoInfo[];
}

export interface WorktreeSlugPreview {
  path: string;
  suggestion: string | null;
}
