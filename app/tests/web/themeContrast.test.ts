import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../../web/theme.css', import.meta.url), 'utf8');
const root = css.split(':root {')[1]?.split('}')[0] ?? '';
const light = css.split('[data-theme="light"] {')[1]?.split('}')[0] ?? '';
const surfaces = ['bg', 'win', 'panel', 'panel2'];
const backends = ['claude', 'opencode', 'agy', 'deepseek', 'codex'];

function getTokens(block: string): Record<string, string> {
  return Object.fromEntries(Array.from(block.matchAll(/--([\w-]+): ([^;]+);/g), ([, name, value]) => [name, value]));
}

type Rgb = [number, number, number];

function rgb(tokens: Record<string, string>, name: string): Rgb {
  const color = tokens[name];
  if (!color) throw new Error(`Missing CSS color token --${name}`);
  if (color.startsWith('var(--')) return rgb(tokens, color.slice(6, -1));
  const value = Number.parseInt(color.slice(1), 16);
  return [(value >> 16) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

function linear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function luminance([red, green, blue]: Rgb): number {
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

function contrast(foreground: Rgb, background: Rgb): number {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function tint(base: Rgb, overlay: Rgb, opacity: number): Rgb {
  const mix = (channel: 0 | 1 | 2) => base[channel] * (1 - opacity) + overlay[channel] * opacity;
  return [mix(0), mix(1), mix(2)];
}

describe.each([
  ['dark', getTokens(root)],
  ['light', { ...getTokens(root), ...getTokens(light) }],
] as const)('%s theme contrast', (_theme, tokens) => {
  it.each(surfaces)('meets AA for small text and gives keyboard focus visible contrast on %s', (surface) => {
    const background = rgb(tokens, surface);
    expect(contrast(rgb(tokens, 'dim'), background)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(rgb(tokens, 'focus-ring'), background)).toBeGreaterThanOrEqual(3);
    for (const name of ['warn', ...backends]) {
      const swatch = rgb(tokens, name);
      const foreground = name === 'warn' ? swatch : rgb(tokens, `${name}-text`);
      expect(contrast(foreground, background), name).toBeGreaterThanOrEqual(4.5);
      expect(contrast(foreground, tint(background, swatch, 0.15)), `${name} on tinted ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('meets AA for text in the filled warning action', () => {
    expect(contrast(rgb(tokens, 'win'), rgb(tokens, 'warn'))).toBeGreaterThanOrEqual(4.5);
  });
});
