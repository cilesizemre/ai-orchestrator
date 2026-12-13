import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

test('opens Electron window with title ai-orchestrator and connected dot', async () => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-e2e-')));
  const dataDir = path.join(tempRoot, 'data');
  const { env, args, homeDir, stateRoot, userDataDir } = e2eLaunch(tempRoot, { dataDir });
  env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(tempRoot);

  const electronApp = await launchE2eApp({ args, env });

  try {
    const win = await electronApp.firstWindow();
    const errors: string[] = [];
    win.on('pageerror', (err) => errors.push(err.message));

    await expect(win).toHaveTitle('ai-orchestrator');
    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');
    const isolation = await electronApp.evaluate(({ app }) => ({
      userData: app.getPath('userData'),
      home: process.env.HOME,
      dataDir: process.env.AI_ORCHESTRATOR_DATA_DIR,
      stateRoot: process.env.AI_ORCHESTRATOR_STATE_ROOT,
    }));
    expect(isolation).toEqual({ userData: userDataDir, home: homeDir, dataDir, stateRoot });
    expect(fs.existsSync(path.join(dataDir, 'settings.json'))).toBe(true);

    const second = spawnSync(String(createRequire(import.meta.url)('electron')), args, { env, timeout: 20_000 });
    expect(second.error).toBeUndefined();
    expect(second.status).toBe(0);
    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');
    expect(errors).toEqual([]);
  } finally {
    await electronApp.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
