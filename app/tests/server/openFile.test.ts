import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startServer, type RunningServer } from '../../server/index.js';

interface RawResponse {
  status: number;
  body: string;
}

function rawPostJson(
  port: number,
  reqPath: string,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<RawResponse> {
  const rawBody = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(rawBody)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.write(rawBody);
    req.end();
  });
}

describe('POST /api/open-file', () => {
  let server: RunningServer;
  let dataDir: string;
  let tempDir: string;
  const openFileMock = vi.fn<(filePath: string) => Promise<void>>();
  const revealFileMock = vi.fn<(filePath: string) => Promise<void>>();

  beforeAll(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-openfile-data-'));
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-openfile-files-')));
    server = await startServer({
      dataDir,
      openFile: (filePath) => openFileMock(filePath),
      revealFile: (filePath) => revealFileMock(filePath),
    });
  });

  beforeEach(() => {
    openFileMock.mockReset();
    openFileMock.mockResolvedValue(undefined);
    revealFileMock.mockReset();
    revealFileMock.mockResolvedValue(undefined);
  });

  afterAll(async () => {
    if (server) {
      await server.close();
    }
    if (dataDir) {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects unauthenticated requests with 401', async () => {
    const res = await rawPostJson(server.port, '/api/open-file', { url: 'file:///tmp/a.md' });
    expect(res.status).toBe(401);
    expect(openFileMock).not.toHaveBeenCalled();
  });

  it('opens an existing file with spaces and #L10-L20 fragment via openFile and returns 200', async () => {
    const targetFile = path.join(tempDir, 'my notes 1.md');
    await fs.writeFile(targetFile, '# hello\n', 'utf8');
    const fileUrl = `${pathToFileURL(targetFile).href}#L10-L20`;

    const res = await rawPostJson(
      server.port,
      '/api/open-file',
      { url: fileUrl },
      { Authorization: `Bearer ${server.token}` },
    );

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
    expect(openFileMock).toHaveBeenCalledTimes(1);
    expect(openFileMock).toHaveBeenCalledWith(targetFile);
  });

  it('reveals a .command file, an .app directory and a symlink to an .app instead of opening them', async () => {
    const script = path.join(tempDir, 'notes.command');
    await fs.writeFile(script, 'echo hi\n', 'utf8');
    const appBundle = path.join(tempDir, 'Tool.app');
    await fs.mkdir(path.join(appBundle, 'Contents'), { recursive: true });
    const disguised = path.join(tempDir, 'report.md');
    await fs.symlink(appBundle, disguised);

    for (const [target, revealed] of [[script, script], [appBundle, appBundle], [disguised, appBundle]] as const) {
      const res = await rawPostJson(
        server.port,
        '/api/open-file',
        { url: pathToFileURL(target).href },
        { Authorization: `Bearer ${server.token}` },
      );
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true, revealed: true });
      expect(revealFileMock).toHaveBeenLastCalledWith(revealed);
    }
    expect(revealFileMock).toHaveBeenCalledTimes(3);
    expect(openFileMock).not.toHaveBeenCalled();
  });

  it('returns 404 when the target file does not exist', async () => {
    const missingFile = path.join(tempDir, 'does-not-exist.md');
    const fileUrl = pathToFileURL(missingFile).href;

    const res = await rawPostJson(
      server.port,
      '/api/open-file',
      { url: fileUrl },
      { Authorization: `Bearer ${server.token}` },
    );

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: `File not found: ${missingFile}` });
    expect(openFileMock).not.toHaveBeenCalled();
  });

  it('rejects javascript: and https:// URLs with 400 without calling openFile', async () => {
    const jsRes = await rawPostJson(
      server.port,
      '/api/open-file',
      { url: 'javascript:alert(1)' },
      { Authorization: `Bearer ${server.token}` },
    );
    const httpsRes = await rawPostJson(
      server.port,
      '/api/open-file',
      { url: 'https://example.com' },
      { Authorization: `Bearer ${server.token}` },
    );

    expect(jsRes.status).toBe(400);
    expect(httpsRes.status).toBe(400);
    expect(openFileMock).not.toHaveBeenCalled();
  });
});
