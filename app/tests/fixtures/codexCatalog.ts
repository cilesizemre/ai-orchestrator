import type { CoordinatorCatalog, ImplementerCatalog } from '../../shared/catalog.js';

export const codexCoordinator: CoordinatorCatalog = {
  defaultModel: 'sol',
  defaultEffort: 'high',
  defaultMode: 'auto',
  models: [
    { alias: 'sol', id: 'gpt-6.2-sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { alias: 'astra', id: 'gpt-6.2-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ],
  modes: [
    { mode: 'auto', acpId: 'agent', label: 'Auto review', description: 'Automatically review approval requests within the workspace sandbox.' },
    { mode: 'accept-edits', acpId: 'workspace-write', label: 'Workspace access', description: 'Edit workspace files; ask before accessing the network or writing elsewhere.' },
    { mode: 'default', acpId: 'read-only', label: 'Read-only', description: 'Ask before editing files or accessing the network.' },
  ],
};

export const codexImplementer: ImplementerCatalog = { models: codexCoordinator.models };
