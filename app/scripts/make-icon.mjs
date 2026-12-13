import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ICONSET_SIZES = [
  ['icon_16x16.png', 16],
  ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32],
  ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128],
  ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256],
  ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512],
  ['icon_512x512@2x.png', 1024],
];

const scriptDir = dirname(fileURLToPath(import.meta.url));
const sourcePath = resolve(scriptDir, '..', 'assets', 'icon.png');
const buildDir = resolve(scriptDir, '..', 'build');
const iconsetDir = resolve(buildDir, 'icon.iconset');
const icnsPath = resolve(buildDir, 'icon.icns');

mkdirSync(iconsetDir, { recursive: true });

for (const [name, px] of ICONSET_SIZES) {
  execFileSync(
    'sips',
    ['-z', String(px), String(px), sourcePath, '--out', resolve(iconsetDir, name)],
    { stdio: 'ignore' },
  );
}

execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', icnsPath]);
