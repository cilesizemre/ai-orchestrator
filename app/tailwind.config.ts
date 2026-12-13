const config = {
  content: ['./web/**/*.{html,ts,tsx}'],
  theme: {
    extend: {
      colors: {
        bg: 'var(--bg)',
        win: 'var(--win)',
        panel: 'var(--panel)',
        panel2: 'var(--panel2)',
        line: 'var(--line)',
        line2: 'var(--line2)',
        text: 'var(--text)',
        muted: 'var(--muted)',
        dim: 'var(--dim)',
        accent: 'var(--accent)',
        ok: 'var(--ok)',
        warn: 'var(--warn)',
        err: 'var(--err)',
        claude: 'var(--claude)',
        opencode: 'var(--opencode)',
        agy: 'var(--agy)',
        deepseek: 'var(--deepseek)',
        codex: 'var(--codex)',
        'claude-text': 'var(--claude-text)',
        'opencode-text': 'var(--opencode-text)',
        'agy-text': 'var(--agy-text)',
        'deepseek-text': 'var(--deepseek-text)',
        'codex-text': 'var(--codex-text)',
        user: 'var(--user)',
      },
      fontFamily: {
        mono: ['"SF Mono"', 'ui-monospace', 'Menlo', 'monospace'],
      },
    },
  },
};

export default config;
