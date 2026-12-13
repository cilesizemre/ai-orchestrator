import type { Express } from 'express';
import type { CliUsageAmount, CliUsageBackend, CliUsageReport } from '../../shared/cliUsage.js';
import { cliFailure, findCliRepo, type CliRoutesContext } from './context.js';

function isUsageDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) {
    return false;
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isTokens(value: unknown): value is Record<string, number> {
  return isRecord(value) && Object.values(value).every(isCount);
}

function parseAmount(value: unknown): CliUsageAmount | null {
  if (!isRecord(value)) return null;
  const { basis, usd, complete } = value;
  if (
    (basis !== 'estimate_go_cap' && basis !== 'estimate_deepseek_peak' && basis !== 'api_equivalent_not_billed') ||
    typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0 || typeof complete !== 'boolean'
  ) {
    return null;
  }
  return { basis, usd, complete };
}

function parseCost(value: unknown): CliUsageBackend['cost'] {
  if (!isRecord(value)) return null;
  const estimated = parseAmount(value.estimated_cost_usd);
  const equivalent = parseAmount(value.subscription_equivalent_usd);
  if (estimated && estimated.basis !== 'api_equivalent_not_billed' && !('subscription_equivalent_usd' in value)) {
    return { estimated_cost_usd: estimated };
  }
  if (equivalent?.basis === 'api_equivalent_not_billed' && !('estimated_cost_usd' in value)) {
    return { subscription_equivalent_usd: equivalent };
  }
  return null;
}

function parseRows<T>(value: unknown, parse: (row: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const rows = value.map(parse);
  return rows.every((row) => row !== null) ? rows : null;
}

function parseModel(value: unknown): CliUsageBackend['models'][number] | null {
  if (!isRecord(value)) return null;
  const { model, rounds, tokens } = value;
  if (typeof model !== 'string' || !model || !isCount(rounds) || !isTokens(tokens)) return null;
  return { model, rounds, tokens };
}

function parseBackend(value: unknown): CliUsageBackend | null {
  if (!isRecord(value)) return null;
  const { backend, rounds, tokens, tokens_complete: tokensComplete } = value;
  if (typeof backend !== 'string' || !backend || !isCount(rounds) || !isTokens(tokens)) return null;
  if (tokensComplete !== undefined && typeof tokensComplete !== 'boolean') return null;
  const models = parseRows(value.models, parseModel);
  const cost = parseCost(value.cost);
  if (!models || (value.cost !== null && !cost)) return null;
  return { backend, rounds, tokens, ...(tokensComplete === undefined ? {} : { tokens_complete: tokensComplete }), models, cost };
}

function parseUsageReport(stdout: string, since: string, repo: string | null): CliUsageReport | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.schema !== 1 || value.repo !== repo || value.since !== since) return null;
  const backends = parseRows(value.backends, parseBackend);
  const totals = parseRows(value.totals, parseAmount);
  if (!backends || !totals) return null;
  return { schema: 1, repo, since, backends, totals };
}

export function registerUsageRoutes(app: Express, context: CliRoutesContext): void {
  app.get('/api/cli/usage', async (req, res) => {
    const { repo: requestedRepo, since } = req.query;
    if (!isUsageDate(since)) {
      res.status(400).json({ error: 'Choose a valid start date in YYYY-MM-DD format.' });
      return;
    }

    const repo = requestedRepo === undefined ? null : await findCliRepo(context, requestedRepo);
    if (requestedRepo !== undefined && !repo) {
      res.status(400).json({ error: 'Choose a discovered repository.' });
      return;
    }

    const scope = repo ? ['--repo', repo.path, '--include-worktrees'] : ['--all'];
    const result = await context.runImpl(['usage', ...scope, '--since', since, '--json'], { timeoutMs: 30_000 });
    if (result.code !== 0) {
      res.status(502).json(cliFailure(result));
      return;
    }

    const report = parseUsageReport(result.stdout, since, repo?.path ?? null);
    if (!report) {
      res.status(502).json({ error: 'impl returned an invalid usage report.' });
      return;
    }

    res.json(report);
  });
}
