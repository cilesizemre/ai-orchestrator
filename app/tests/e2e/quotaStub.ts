import fs from 'node:fs';
import path from 'node:path';

export const QUOTA_STUB_LINES = [
  'codex: five_hour: 72% left, resets 2026-11-27T19:00:00Z',
  'codex: seven_day: 56% left, resets 2026-12-03T06:29:07Z',
  'agy: Gemini Models / Five Hour Limit Remaining: 64% left, resets 2026-11-26T17:02:51Z',
  'agy: Gemini Models / Weekly Limit Remaining: 2% left, resets 2026-12-03T06:29:07Z',
  'agy: Claude/GPT Models / Five Hour Limit Remaining: disabled',
  'agy: Claude/GPT Models / Weekly Limit Remaining: 0% left, resets 2026-12-02T07:00:00Z',
];

export function writeQuotaStub(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const stubPath = path.join(dir, 'impl-quota-stub');
  const body = QUOTA_STUB_LINES.map((line) => `echo '${line}'`).join('\n');
  fs.writeFileSync(stubPath, `#!/bin/sh\n${body}\n`, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(stubPath, 0o755);
  return stubPath;
}

export function writeOpencodeQuotaStub(dir: string): string {
  const stubPath = path.join(dir, 'opencode-quota-stub');
  const response = JSON.stringify({
    data: {
      go: {
        rolling: { percent: 0, limited: false, resetsAt: Date.parse('2026-12-01T10:00:00Z') },
        weekly: { percent: 0, limited: false, resetsAt: Date.parse('2026-12-07T00:00:00Z') },
        monthly: { percent: 50, limited: false, resetsAt: Date.parse('2026-12-24T06:00:00Z') },
      },
    },
  });
  fs.writeFileSync(stubPath, [
    '#!/bin/sh',
    '[ "$*" = "api --standalone GET /api/experimental/usage/limits" ] || exit 2',
    `printf '%s\\n' '${response}'`,
    '',
  ].join('\n'), { encoding: 'utf8', mode: 0o755 });
  return stubPath;
}
