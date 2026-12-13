import fs from 'node:fs/promises';

export async function writeFileDurably(filePath: string, content: string, mode?: number): Promise<void> {
  const handle = await fs.open(filePath, 'w', mode);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}
