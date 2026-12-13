const BACKEND_DISPLAY_NAMES: Record<string, string> = {
  claude: 'Claude',
  opencode: 'OpenCode',
  agy: 'Agy',
  deepseek: 'DeepSeek',
  codex: 'Codex',
};

export function formatBackendName(backend: string): string {
  return BACKEND_DISPLAY_NAMES[backend] ?? (backend ? backend.charAt(0).toUpperCase() + backend.slice(1) : 'Agent');
}

export function formatAccountRoute(backend: string, subscriptionId?: string, accountName?: string): string {
  const provider = formatBackendName(backend);
  if (!subscriptionId) return provider;
  const name = accountName?.trim();
  if (name?.startsWith(`${provider} · `)) return name;
  return `${provider} · ${name && name !== provider ? name : subscriptionId}`;
}

export function formatUsd(amount: number): string {
  return amount > 0 && amount < 0.01 ? `$${amount.toFixed(4)}` : `$${amount.toFixed(2)}`;
}

export function formatLocalTime(value: string): string {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return value;
  const sameDay = at.toDateString() === new Date().toDateString();
  return at.toLocaleString(undefined, {
    ...(sameDay ? {} : { month: 'short', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
  });
}
