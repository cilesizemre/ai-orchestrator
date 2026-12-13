import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron';

export type ContextMenuInput = Pick<ContextMenuParams, 'mediaType' | 'selectionText' | 'isEditable'>;

export interface ContextMenuActions {
  copyImage: () => void;
}

const EDITABLE_ITEMS: MenuItemConstructorOptions[] = [
  { role: 'cut' },
  { role: 'copy' },
  { role: 'paste' },
  { role: 'selectAll' },
];

const SELECTION_ITEMS: MenuItemConstructorOptions[] = [{ role: 'copy' }, { role: 'selectAll' }];

const SEPARATOR: MenuItemConstructorOptions = { type: 'separator' };

function textItems(params: ContextMenuInput): MenuItemConstructorOptions[] {
  if (params.isEditable) {
    return EDITABLE_ITEMS;
  }
  if (params.selectionText.trim().length > 0) {
    return SELECTION_ITEMS;
  }
  return [];
}

function imageItems(params: ContextMenuInput, actions: ContextMenuActions): MenuItemConstructorOptions[] {
  if (params.mediaType !== 'image') {
    return [];
  }
  return [{ label: 'Copy Image', click: () => actions.copyImage() }];
}

export function buildContextMenuTemplate(
  params: ContextMenuInput,
  actions: ContextMenuActions,
): MenuItemConstructorOptions[] {
  const groups = [imageItems(params, actions), textItems(params)].filter((group) => group.length > 0);
  return groups.flatMap((group, index) => (index === 0 ? group : [SEPARATOR, ...group]));
}
