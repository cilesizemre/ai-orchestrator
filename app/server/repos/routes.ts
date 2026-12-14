import path from 'node:path';
import type { Express } from 'express';
import type { RepoFolderSelection, RepoRootsUpdate, RepoSetup, WorktreeSlugPreview } from '../../shared/repoSetup.js';
import { isValidWorktreeSlug } from '../../shared/slug.js';
import type { RepoInfo } from '../../shared/types.js';
import { listTakenWorktreeSlugs, slugify, worktreePath } from '../git/checkouts.js';
import { isAllowedOrigin } from '../security.js';
import { createRootsManager, InvalidRootFolderError } from './roots.js';

interface RepoRoutesOptions {
  rootsFile: string;
  homeDir: string;
  listRepos: () => Promise<RepoInfo[]>;
  loadRoots: () => Promise<string[]>;
  isDiscoveredRepo: (repo: string) => Promise<boolean>;
  chooseFolder?: () => Promise<string | null>;
  getPort: () => number;
  getGitEnv: () => Promise<NodeJS.ProcessEnv>;
}

export function registerRepoRoutes(app: Express, options: RepoRoutesOptions): void {
  const { addRoot, removeRoot } = createRootsManager(options.rootsFile, options.homeDir);
  let choosing = false;

  app.get('/api/repos', async (_req, res) => res.json(await options.listRepos()));

  app.get('/api/repos/setup', async (_req, res) => {
    res.json({
      rootsFile: options.rootsFile,
      canChooseFolder: Boolean(options.chooseFolder),
      roots: await options.loadRoots(),
    } satisfies RepoSetup);
  });

  app.post('/api/repos/choose-folder', async (req, res) => {
    if (!options.chooseFolder) {
      res.status(404).json({ error: 'Folder selection is available in the desktop app.' });
      return;
    }
    const origin = req.get('origin');
    if (!origin || !isAllowedOrigin(origin, options.getPort())) {
      res.status(403).json({ error: 'Forbidden origin.' });
      return;
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length > 0) {
      res.status(400).json({ error: 'Choose the folder in the system dialog.' });
      return;
    }
    if (choosing) {
      res.status(409).json({ error: 'A folder picker is already open.' });
      return;
    }
    try {
      let folder: string | null;
      choosing = true;
      try {
        folder = await options.chooseFolder();
      } finally {
        choosing = false;
      }
      if (folder === null) {
        res.json({ folder: null } satisfies RepoFolderSelection);
        return;
      }
      const allowedFolder = await addRoot(folder);
      res.json({
        folder: allowedFolder,
        repos: await options.listRepos(),
        roots: await options.loadRoots(),
      } satisfies RepoFolderSelection);
    } catch (error) {
      res.status(error instanceof InvalidRootFolderError ? 400 : 500).json({
        error: error instanceof InvalidRootFolderError ? error.message : 'Could not add the folder to the workspace roots file.',
      });
    }
  });

  app.delete('/api/repos/roots', async (req, res) => {
    const origin = req.get('origin');
    if (!origin || !isAllowedOrigin(origin, options.getPort())) {
      res.status(403).json({ error: 'Forbidden origin.' });
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    if (
      !body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 1 ||
      typeof body.folder !== 'string' || body.folder.length === 0
    ) {
      res.status(400).json({ error: 'Specify a workspace folder to remove.' });
      return;
    }
    try {
      await removeRoot(body.folder);
      res.json({ roots: await options.loadRoots(), repos: await options.listRepos() } satisfies RepoRootsUpdate);
    } catch (error) {
      res.status(error instanceof InvalidRootFolderError ? 400 : 500).json({
        error: error instanceof InvalidRootFolderError ? error.message : 'Could not remove the folder from the workspace roots file.',
      });
    }
  });

  app.get('/api/repos/worktree-slug', async (req, res) => {
    const { repo, slug } = req.query;
    if (typeof repo !== 'string' || typeof slug !== 'string' || !isValidWorktreeSlug(slug)) {
      res.status(400).json({ error: 'Choose a repository and a valid worktree name.' });
      return;
    }
    if (!(await options.isDiscoveredRepo(repo))) {
      res.status(400).json({ error: 'Choose a discovered repository.' });
      return;
    }
    const taken = await listTakenWorktreeSlugs(repo, await options.getGitEnv());
    const suggestion = taken.has(slug) ? slugify(slug, taken) : null;
    res.json({ path: path.relative(repo, worktreePath(repo, slug)), suggestion } satisfies WorktreeSlugPreview);
  });
}
