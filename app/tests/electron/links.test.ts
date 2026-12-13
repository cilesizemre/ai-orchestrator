import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  handleWindowOpenUrl,
  OPENABLE_FILE_EXTENSIONS,
  openSafeLink,
  resolveFileUrlPath,
} from '../../electron/links.js';

describe('handleWindowOpenUrl', () => {
  it('calls openExternal for http, https, and mailto URLs and returns deny', () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);

    expect(handleWindowOpenUrl('https://example.com/docs', { openExternal })).toEqual({ action: 'deny' });
    expect(handleWindowOpenUrl('http://example.com', { openExternal })).toEqual({ action: 'deny' });
    expect(handleWindowOpenUrl('mailto:test@example.com', { openExternal })).toEqual({ action: 'deny' });

    expect(openExternal).toHaveBeenCalledTimes(3);
    expect(openExternal).toHaveBeenNthCalledWith(1, 'https://example.com/docs');
    expect(openExternal).toHaveBeenNthCalledWith(2, 'http://example.com');
    expect(openExternal).toHaveBeenNthCalledWith(3, 'mailto:test@example.com');
  });

  it('does not call openExternal for javascript, data, or file URLs and returns deny', () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);

    expect(handleWindowOpenUrl('javascript:alert(1)', { openExternal })).toEqual({ action: 'deny' });
    expect(handleWindowOpenUrl('data:text/html,hi', { openExternal })).toEqual({ action: 'deny' });
    expect(handleWindowOpenUrl('file:///etc/hosts', { openExternal })).toEqual({ action: 'deny' });

    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe('resolveFileUrlPath', () => {
  it('decodes percent-encoded spaces and strips hash fragments and query strings', () => {
    expect(resolveFileUrlPath('file:///tmp/my%20dir/notes%201.md')).toBe('/tmp/my dir/notes 1.md');
    expect(resolveFileUrlPath('file:///tmp/my%20dir/notes%201.md#L10')).toBe('/tmp/my dir/notes 1.md');
    expect(resolveFileUrlPath('file:///tmp/my%20dir/notes%201.md#L10-L20')).toBe('/tmp/my dir/notes 1.md');
    expect(resolveFileUrlPath('file:///tmp/my%20dir/notes%201.md?line=10#L10-L20')).toBe(
      '/tmp/my dir/notes 1.md',
    );
  });

  it('accepts localhost file URLs', () => {
    expect(resolveFileUrlPath('file://localhost/tmp/a.txt')).toBe('/tmp/a.txt');
  });

  it('rejects non-local hosts and non-file URLs', () => {
    expect(resolveFileUrlPath('file://evil.example/share/a.txt')).toBeNull();
    expect(resolveFileUrlPath('https://example.com')).toBeNull();
    expect(resolveFileUrlPath('javascript:alert(1)')).toBeNull();
  });
});

describe('openSafeLink', () => {
  let dir: string;
  let openExternal: Mock<(url: string) => Promise<void>>;
  let openPath: Mock<(filePath: string) => Promise<string>>;
  let revealPath: Mock<(filePath: string) => void>;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-links-')));
    openExternal = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined);
    openPath = vi.fn<(filePath: string) => Promise<string>>().mockResolvedValue('');
    revealPath = vi.fn<(filePath: string) => void>();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function deps() {
    return { openExternal, openPath, revealPath };
  }

  function touch(name: string): string {
    const target = path.join(dir, name);
    fs.writeFileSync(target, 'x');
    return target;
  }

  it('delegates http, https, and mailto links to openExternal', async () => {
    await expect(openSafeLink('https://example.com/docs', deps())).resolves.toEqual({ ok: true });
    await expect(openSafeLink('http://example.com', deps())).resolves.toEqual({ ok: true });
    await expect(openSafeLink('mailto:test@example.com', deps())).resolves.toEqual({ ok: true });

    expect(openExternal).toHaveBeenCalledTimes(3);
    expect(openPath).not.toHaveBeenCalled();
  });

  it('opens an existing document with spaces and line fragments', async () => {
    const target = touch('my file.md');

    const result = await openSafeLink(`${pathToFileURL(target).href}#L10-L20`, deps());

    expect(result).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledWith(target);
    expect(revealPath).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('opens every allowed document type directly', async () => {
    for (const ext of OPENABLE_FILE_EXTENSIONS) {
      const target = touch(`doc${ext.toUpperCase()}`);
      await expect(openSafeLink(pathToFileURL(target).href, deps())).resolves.toEqual({ ok: true });
      expect(openPath).toHaveBeenLastCalledWith(target);
    }
    expect(revealPath).not.toHaveBeenCalled();
  });

  it('reveals scripts, app bundles and unknown types in Finder instead of opening them', async () => {
    const appBundle = path.join(dir, 'Evil.app');
    fs.mkdirSync(path.join(appBundle, 'Contents'), { recursive: true });
    const targets = [
      touch('notes.command'),
      touch('run.terminal'),
      touch('a.tool'),
      touch('b.pkg'),
      touch('c.webloc'),
      touch('d.fileloc'),
      touch('e.sh'),
      touch('f.unknown'),
      touch('no-extension'),
      appBundle,
    ];
    const workflow = path.join(dir, 'g.workflow');
    fs.mkdirSync(workflow);
    targets.push(workflow);

    for (const target of targets) {
      await expect(openSafeLink(pathToFileURL(target).href, deps())).resolves.toEqual({ ok: true, revealed: true });
      expect(revealPath).toHaveBeenLastCalledWith(target);
    }
    expect(openPath).not.toHaveBeenCalled();
  });

  it('judges the real target of a symlink', async () => {
    const appBundle = path.join(dir, 'Real.app');
    fs.mkdirSync(appBundle);
    const linkToApp = path.join(dir, 'report.md');
    fs.symlinkSync(appBundle, linkToApp);
    const script = touch('payload.command');
    const linkToScript = path.join(dir, 'readme.txt');
    fs.symlinkSync(script, linkToScript);
    const doc = touch('real.md');
    const linkToDoc = path.join(dir, 'link-to-doc');
    fs.symlinkSync(doc, linkToDoc);

    await expect(openSafeLink(pathToFileURL(linkToApp).href, deps())).resolves.toEqual({ ok: true, revealed: true });
    expect(revealPath).toHaveBeenLastCalledWith(appBundle);
    await expect(openSafeLink(pathToFileURL(linkToScript).href, deps())).resolves.toEqual({ ok: true, revealed: true });
    expect(revealPath).toHaveBeenLastCalledWith(script);
    await expect(openSafeLink(pathToFileURL(linkToDoc).href, deps())).resolves.toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledTimes(1);
    expect(openPath).toHaveBeenCalledWith(doc);
  });

  it('returns an error without opening or revealing when the target file does not exist', async () => {
    const missing = path.join(dir, 'missing.md');

    const result = await openSafeLink(`${pathToFileURL(missing).href}#L5`, deps());

    expect(result).toEqual({ ok: false, error: `File not found: ${missing}` });
    expect(openPath).not.toHaveBeenCalled();
    expect(revealPath).not.toHaveBeenCalled();
  });

  it('returns an error when openPath returns a non-empty OS error string', async () => {
    openPath.mockResolvedValue('No application knows how to open document');
    const target = touch('data.json');

    const result = await openSafeLink(pathToFileURL(target).href, deps());

    expect(result).toEqual({ ok: false, error: 'No application knows how to open document' });
  });

  it('rejects javascript: and data: schemes without calling openExternal or openPath', async () => {
    const jsResult = await openSafeLink('javascript:alert(1)', deps());
    const dataResult = await openSafeLink('data:text/html,<script>alert(1)</script>', deps());

    expect(jsResult.ok).toBe(false);
    expect(jsResult.error).toContain('javascript:');
    expect(dataResult.ok).toBe(false);
    expect(dataResult.error).toContain('data:');
    expect(openExternal).not.toHaveBeenCalled();
    expect(openPath).not.toHaveBeenCalled();
    expect(revealPath).not.toHaveBeenCalled();
  });
});
