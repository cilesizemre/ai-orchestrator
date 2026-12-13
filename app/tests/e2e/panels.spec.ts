import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

test('resizes the sidebar by dragging and restores its width after reload', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-e2e-'));
  const dataDir = path.join(tempRoot, 'data');
  const { env, args } = e2eLaunch(tempRoot, { dataDir });
  env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(tempRoot);

  const electronApp = await launchE2eApp({ args, env });

  try {
    const win = await electronApp.firstWindow();
    // Narrow displays can cap the sidebar at its starting width to keep chat visible.
    const browserWindow = await electronApp.browserWindow(win);
    await browserWindow.evaluate((window) => window.setSize(1280, 800));
    const errors: string[] = [];
    win.on('pageerror', (err) => errors.push(err.message));

    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');

    const sidebar = win.locator('[data-testid="sidebar"]');
    const initialBox = await sidebar.boundingBox();
    expect(initialBox).not.toBeNull();
    expect(Math.abs(initialBox!.width - 240)).toBeLessThanOrEqual(2);

    const handle = win.locator('[data-testid="resize-left"]');
    await expect.poll(async () => Number(await handle.getAttribute('aria-valuemax'))).toBeGreaterThanOrEqual(340);
    const handleBox = await handle.boundingBox();
    expect(handleBox).not.toBeNull();

    const startX = handleBox!.x + handleBox!.width / 2;
    const startY = handleBox!.y + handleBox!.height / 2;
    await win.mouse.move(startX, startY);
    await win.mouse.down();
    await win.mouse.move(startX + 100, startY, { steps: 10 });
    await win.mouse.up();

    const resizedBox = await sidebar.boundingBox();
    expect(resizedBox).not.toBeNull();
    expect(Math.abs(resizedBox!.width - 340)).toBeLessThanOrEqual(2);

    const settingsPath = path.join(dataDir, 'settings.json');
    await expect
      .poll(() => {
        if (!fs.existsSync(settingsPath)) {
          return Number.POSITIVE_INFINITY;
        }
        try {
          const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { leftPanelWidth?: unknown };
          return typeof parsed.leftPanelWidth === 'number'
            ? Math.abs(parsed.leftPanelWidth - 340)
            : Number.POSITIVE_INFINITY;
        } catch {
          return Number.POSITIVE_INFINITY;
        }
      })
      .toBeLessThanOrEqual(2);

    await win.reload();
    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');

    await expect
      .poll(async () => {
        const box = await sidebar.boundingBox();
        return box ? Math.abs(box.width - 340) : Number.POSITIVE_INFINITY;
      })
      .toBeLessThanOrEqual(2);

    expect(errors).toEqual([]);
  } finally {
    await electronApp.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
