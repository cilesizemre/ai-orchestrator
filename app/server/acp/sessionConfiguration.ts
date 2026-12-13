import type { CoordinatorBackend, Effort } from '../../shared/types.js';
import type { AcpClient, NewSessionResult } from './acpClient.js';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function selectOption(options: unknown[], id: string, category: string): Record<string, unknown> | undefined {
  const entries = options.filter(record);
  return entries.find((entry) => entry.id === id && entry.type === 'select')
    ?? entries.find((entry) => entry.category === category && entry.type === 'select');
}

function values(option: Record<string, unknown> | undefined): string[] {
  if (!Array.isArray(option?.options)) return [];
  return option.options.flatMap((item: unknown): string[] => {
    if (!record(item)) return [];
    if (typeof item.value === 'string') return [item.value];
    return values(item);
  });
}

/** Read the advertised options again after model selection: efforts are model-dependent. */
export async function configureCoordinatorSession(
  client: AcpClient,
  session: NewSessionResult,
  backend: CoordinatorBackend,
  model: string,
  effort: Effort,
  mode: string,
): Promise<void> {
  const strict = backend === 'codex';
  const modelOption = selectOption(session.configOptions, 'model', 'model');
  if (strict && !values(modelOption).includes(model)) {
    throw new Error(`Codex model ${model} is unavailable for this ChatGPT account. Choose an available model.`);
  }
  const afterModel = await client.setConfig(session.sessionId, typeof modelOption?.id === 'string' ? modelOption.id : 'model', model);
  if (strict && selectOption(afterModel, typeof modelOption?.id === 'string' ? modelOption.id : 'model', 'model')?.currentValue !== model) {
    throw new Error(`Codex did not apply model ${model}.`);
  }
  const fallbackId = backend === 'claude' ? 'effort' : backend === 'codex' ? 'reasoning_effort' : 'thought_level';
  const effortOption = selectOption(afterModel, fallbackId, 'thought_level');
  const supportedEfforts = values(effortOption);
  // Never exceed the orchestrator cap, even if the provider advertises higher or unordered levels.
  const scale: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
  const nativeEffort = strict && effort === 'max'
    ? [...scale].reverse().find(value => supportedEfforts.includes(value))
    : effort;
  if (strict && (!nativeEffort || !supportedEfforts.includes(nativeEffort))) {
    throw new Error(`Codex effort ${effort} is unavailable for ${model}. Supported efforts: ${supportedEfforts.join(', ') || 'none'}.`);
  }
  const afterEffort = await client.setConfig(session.sessionId, typeof effortOption?.id === 'string' ? effortOption.id : fallbackId, nativeEffort ?? effort);
  if (strict && selectOption(afterEffort, typeof effortOption?.id === 'string' ? effortOption.id : fallbackId, 'thought_level')?.currentValue !== nativeEffort) {
    throw new Error(`Codex did not apply reasoning effort ${nativeEffort}.`);
  }
  if (strict) {
    const modes = record(session.modes) && Array.isArray(session.modes.availableModes) ? session.modes.availableModes : [];
    if (!modes.some((entry: unknown) => record(entry) && entry.id === mode)) {
      throw new Error(`Codex does not support permission mode ${mode}.`);
    }
  }
  await client.setMode(session.sessionId, mode);
}
