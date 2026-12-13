import { describe, expect, it, vi } from 'vitest';
import { buildContextMenuTemplate, type ContextMenuInput } from '../../electron/contextMenu.js';

function params(overrides: Partial<ContextMenuInput>): ContextMenuInput {
  return { mediaType: 'none', selectionText: '', isEditable: false, ...overrides };
}

function roles(template: ReturnType<typeof buildContextMenuTemplate>): Array<string | undefined> {
  return template.map((item) => item.role ?? item.type ?? item.label);
}

describe('buildContextMenuTemplate', () => {
  it('offers Copy Image for images and calls copyImage on click', () => {
    const copyImage = vi.fn();
    const template = buildContextMenuTemplate(params({ mediaType: 'image' }), { copyImage });

    expect(template).toHaveLength(1);
    const item = template[0]!;
    expect(item.label).toBe('Copy Image');
    (item.click as () => void)();
    expect(copyImage).toHaveBeenCalledTimes(1);
  });

  it('offers copy and selectAll for selected text', () => {
    const template = buildContextMenuTemplate(params({ selectionText: 'hello' }), { copyImage: vi.fn() });

    expect(roles(template)).toEqual(['copy', 'selectAll']);
  });

  it('ignores whitespace-only selections', () => {
    const template = buildContextMenuTemplate(params({ selectionText: '  \n ' }), { copyImage: vi.fn() });

    expect(template).toEqual([]);
  });

  it('offers cut, copy, paste and selectAll for editable fields', () => {
    const template = buildContextMenuTemplate(params({ isEditable: true, selectionText: 'x' }), {
      copyImage: vi.fn(),
    });

    expect(roles(template)).toEqual(['cut', 'copy', 'paste', 'selectAll']);
  });

  it('separates the image item from the text items', () => {
    const template = buildContextMenuTemplate(params({ mediaType: 'image', selectionText: 'caption' }), {
      copyImage: vi.fn(),
    });

    expect(roles(template)).toEqual(['Copy Image', 'separator', 'copy', 'selectAll']);
  });

  it('returns an empty template when nothing applies', () => {
    expect(buildContextMenuTemplate(params({}), { copyImage: vi.fn() })).toEqual([]);
  });
});
