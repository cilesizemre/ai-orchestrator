import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loginPath, readLoginPath, resetLoginPathCache } from '../../server/env/loginPath.js';

describe('loginPath', () => {
  let tempDir: string;
  let origShell: string | undefined;
  let origPath: string | undefined;
  let origHome: string | undefined;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-login-path-'));
  });

  afterAll(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    origShell = process.env.SHELL;
    origPath = process.env.PATH;
    origHome = process.env.HOME;
    resetLoginPathCache();
  });

  afterEach(() => {
    if (origShell === undefined) {
      delete process.env.SHELL;
    } else {
      process.env.SHELL = origShell;
    }
    if (origPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = origPath;
    }
    if (origHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = origHome;
    }
    resetLoginPathCache();
  });

  async function writeScript(name: string, body: string): Promise<string> {
    const scriptPath = path.join(tempDir, name);
    await fs.writeFile(scriptPath, body, { encoding: 'utf8', mode: 0o755 });
    await fs.chmod(scriptPath, 0o755);
    return scriptPath;
  }

  it('includes installer paths after a clean login-shell PATH and caches the result', async () => {
    const fakeHome = path.join(tempDir, 'home');
    const first = await writeScript('print-path.sh', '#!/bin/sh\nprintf "%s" "/custom/bin:/usr/bin:/bin:/usr/bin"\n');
    const second = await writeScript('print-other.sh', '#!/bin/sh\nprintf "%s" "/other/bin"\n');
    process.env.SHELL = first;
    process.env.HOME = fakeHome;
    process.env.PATH = '/finder-only:/usr/bin:/bin';

    const expected = ['/custom/bin', '/usr/bin', '/bin', path.join(fakeHome, '.local', 'bin'), '/opt/homebrew/bin'];
    expect((await loginPath()).split(path.delimiter)).toEqual(expected);

    process.env.SHELL = second;
    expect((await loginPath()).split(path.delimiter)).toEqual(expected);
  });

  it('keeps explicitly configured installer paths in their login-shell position', async () => {
    const fakeHome = path.join(tempDir, 'home-priorities');
    process.env.HOME = fakeHome;
    process.env.SHELL = await writeScript(
      'print-preferred.sh',
      '#!/bin/sh\nprintf "%s" "/opt/homebrew/bin:/usr/bin:$HOME/.local/bin:/bin"\n',
    );

    expect((await readLoginPath()).split(path.delimiter))
      .toEqual(['/opt/homebrew/bin', '/usr/bin', path.join(fakeHome, '.local', 'bin'), '/bin']);
  });

  it('returns the fallback when SHELL exceeds the requested timeout', async () => {
    const fakeHome = path.join(tempDir, 'home');
    const hangScript = await writeScript('hang.sh', '#!/bin/sh\nexec /bin/sleep 30\n');
    process.env.SHELL = hangScript;
    process.env.PATH = '/usr/bin:/bin';
    process.env.HOME = fakeHome;

    const started = Date.now();
    const result = await readLoginPath(100);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(2_000);
    const entries = result.split(path.delimiter);
    expect(entries).toContain('/usr/bin');
    expect(entries).toContain('/bin');
    expect(entries).toContain(path.join(fakeHome, '.local', 'bin'));
    expect(entries).toContain('/opt/homebrew/bin');
  });

  it('returns the fallback when SHELL exits with an error', async () => {
    const fakeHome = path.join(tempDir, 'home-err');
    const failScript = await writeScript('fail.sh', '#!/bin/sh\nexit 1\n');
    process.env.SHELL = failScript;
    process.env.PATH = '/usr/bin:/bin';
    process.env.HOME = fakeHome;

    const result = await loginPath();
    const entries = result.split(path.delimiter);
    expect(entries).toContain('/usr/bin');
    expect(entries).toContain(path.join(fakeHome, '.local', 'bin'));
    expect(entries).toContain('/opt/homebrew/bin');
  });
});
