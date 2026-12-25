import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { expect, test } from '@playwright/test';
import { appWebSocketProtocols, e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((1 + width * 3) * height, 0x7f);
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

test('attaches image and text file in composer, sends expected ACP blocks, and renders thumbnail', async () => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-attach-e2e-')));
  const dataDir = path.join(tempRoot, 'data');
  const repoDir = path.join(tempRoot, 'repo');
  const rootsFile = path.join(tempRoot, 'roots');
  const promptLogPath = path.join(tempRoot, 'agent-prompts.jsonl');
  const pngPath = path.join(tempRoot, 'shot.png');
  const txtPath = path.join(tempRoot, 'note.txt');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo repo\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, shell: false });
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, shell: false });
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: repoDir, shell: false },
  );
  fs.writeFileSync(rootsFile, `${tempRoot}\n`, 'utf8');

  const pngBytes = makePng(8, 8);
  const pngBase64 = pngBytes.toString('base64');
  fs.writeFileSync(pngPath, pngBytes);
  fs.writeFileSync(txtPath, 'hello from attachment\n', 'utf8');

  const scenarioPath = path.resolve(import.meta.dirname, '../fake-agent/scenarios/tools.json');

  const { env, args } = e2eLaunch(tempRoot, { dataDir });
  env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(tempRoot);
  env.AI_ORCHESTRATOR_ROOTS_FILE = rootsFile;
  env.AI_ORCHESTRATOR_FAKE_AGENT = scenarioPath;
  env.AI_ORCHESTRATOR_FAKE_AGENT_LOG = promptLogPath;

  const electronApp = await launchE2eApp({ args, env });

  try {
    const win = await electronApp.firstWindow();
    const errors: string[] = [];
    win.on('pageerror', (err) => errors.push(err.message));

    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');

    const sessionId = await win.evaluate(
      async ({ repoPath, protocols }) => {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${protocol}//${window.location.host}/ws`, protocols);
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener('open', () => resolve(), { once: true });
          ws.addEventListener('error', () => reject(new Error('WS failed to open')), { once: true });
        });

        const id = await new Promise<string>((resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error('Timed out waiting for session.create')), 10_000);
          ws.addEventListener('message', (event) => {
            const parsed = JSON.parse(String(event.data)) as {
              type: string;
              requestId?: string;
              message?: string;
              session?: { id: string };
            };
            if (parsed.type === 'command.error' && parsed.requestId === 'e2e-attach-create') {
              window.clearTimeout(timer);
              reject(new Error(parsed.message ?? 'session.create failed'));
            }
            if (parsed.type === 'session.updated' && parsed.requestId === 'e2e-attach-create' && parsed.session) {
              window.clearTimeout(timer);
              resolve(parsed.session.id);
            }
          });
          ws.send(
            JSON.stringify({
              type: 'session.create',
              requestId: 'e2e-attach-create',
              repo: repoPath,
              choice: { kind: 'current' },
              team: {
                coordinator: { backend: 'agy', model: 'neon', effort: 'high' },
                implementers: [{ backend: 'opencode', maxEffort: 'high' }],
              },
              prompt: 'Start session',
            }),
          );
        });

        ws.close();
        return id;
      },
      { repoPath: repoDir, protocols: await appWebSocketProtocols(win) },
    );

    await win.evaluate((id) => {
      window.location.hash = `#/session/${id}`;
    }, sessionId);

    await expect(win.getByText('Read two files and ran echo recorded.')).toBeVisible();

    await win.locator('[data-testid="composer-file-input"]').setInputFiles([pngPath, txtPath]);
    await expect(win.locator('[data-testid="attachment-chip"]')).toHaveCount(2);

    const composer = win.getByRole('textbox');
    await composer.fill('Check image and note');
    await composer.press('Enter');

    await expect(win.locator('main').getByText('Check image and note')).toBeVisible();
    const thumb = win.locator('[data-testid="message-attachment-image"]');
    await expect(thumb).toBeVisible();
    await expect
      .poll(() =>
        thumb.evaluate((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0),
      )
      .toBe(true);
    await expect(win.locator('[data-testid="message-attachment-file"]')).toContainText('note.txt');

    await thumb.click();
    const lightbox = win.locator('[data-testid="image-lightbox"]');
    await expect(lightbox).toBeVisible();

    const clipboardHasPng = (): Promise<boolean> =>
      electronApp.evaluate(({ clipboard }) => clipboard.has('image/png'));

    await electronApp.evaluate(({ clipboard }) => clipboard.clear());
    await lightbox.locator('[data-testid="lightbox-copy"]').click();
    await expect(lightbox.getByText('Copied')).toBeVisible();
    await expect.poll(clipboardHasPng).toBe(true);

    await electronApp.evaluate(({ clipboard }) => clipboard.clear());
    await expect.poll(clipboardHasPng).toBe(false);
    await win.keyboard.press(process.platform === 'darwin' ? 'Meta+C' : 'Control+C');
    await expect.poll(clipboardHasPng).toBe(true);

    await win.keyboard.press('Escape');
    await expect(win.locator('[data-testid="image-lightbox"]')).toHaveCount(0);

    await expect
      .poll(() => fs.readFileSync(promptLogPath, 'utf8').trim().split('\n').length)
      .toBeGreaterThanOrEqual(2);

    const logLines = fs
      .readFileSync(promptLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { prompt: Array<Record<string, unknown>> });

    const secondPrompt = logLines[1]?.prompt;
    expect(secondPrompt).toEqual([
      { type: 'text', text: 'Check image and note' },
      { type: 'image', mimeType: 'image/png', data: pngBase64 },
      {
        type: 'resource',
        resource: expect.objectContaining({
          mimeType: 'text/plain',
          text: 'hello from attachment\n',
        }),
      },
    ]);

    const eventsRaw = fs.readFileSync(path.join(dataDir, 'sessions', sessionId, 'events.jsonl'), 'utf8');
    expect(eventsRaw).not.toContain(pngBase64);
    const savedFiles = fs.readdirSync(path.join(dataDir, 'sessions', sessionId, 'attachments'));
    expect(savedFiles.some((f) => f.endsWith('.png'))).toBe(true);
    expect(savedFiles.some((f) => f.endsWith('.txt'))).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await electronApp.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
