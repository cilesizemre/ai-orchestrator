import { describe, expect, it, vi } from 'vitest';
import type { AcpClient, NewSessionResult } from '../../server/acp/acpClient.js';
import { configureCoordinatorSession } from '../../server/acp/sessionConfiguration.js';

const config = (id: string, category: string, options: string[], currentValue = '') => ({ id, category, type: 'select', currentValue, options: options.map(value => ({ value, name: value })) });
const session: NewSessionResult = {
  sessionId: 'codex-1',
  configOptions: [config('model', 'model', ['gpt-6.2-sol'])],
  modes: { availableModes: [{ id: 'agent' }, { id: 'workspace-write' }, { id: 'read-only' }] },
};

function client(efforts = ['ultra', 'low', 'max', 'medium', 'xhigh', 'high']) {
  return {
    setConfig: vi.fn(async (_sessionId: string, id: string, value: string) => [
      config('model', 'model', ['gpt-6.2-sol'], 'gpt-6.2-sol'),
      config('reasoning_effort', 'thought_level', efforts, id === 'reasoning_effort' ? value : 'medium'),
    ]),
    setMode: vi.fn(),
  };
}

const configure = (fake: ReturnType<typeof client>, effort: 'high' | 'medium' | 'max' = 'max', mode = 'agent', model = 'gpt-6.2-sol') => configureCoordinatorSession(fake as unknown as AcpClient, session, 'codex', model, effort, mode);

describe('Codex coordinator configuration', () => {
  it('selects model before its advertised reasoning setting and caps unordered native efforts at max', async () => {
    const fake = client();
    await configure(fake);
    expect(fake.setConfig.mock.calls).toEqual([
      ['codex-1', 'model', 'gpt-6.2-sol'],
      ['codex-1', 'reasoning_effort', 'max'],
    ]);
    expect(fake.setMode).toHaveBeenCalledWith('codex-1', 'agent');
    const lower = client(['ultra', 'medium', 'xhigh', 'low']);
    await configure(lower);
    expect(lower.setConfig).toHaveBeenLastCalledWith('codex-1', 'reasoning_effort', 'xhigh');
  });

  it('uses model-dependent options and rejects unavailable models, efforts and modes', async () => {
    const fake = client(['low', 'medium']);
    await expect(configure(fake, 'high', 'agent', 'not-available')).rejects.toThrow('unavailable for this ChatGPT account');
    expect(fake.setConfig).not.toHaveBeenCalled();
    await expect(configure(fake, 'high')).rejects.toThrow('Supported efforts: low, medium');
    await expect(configure(fake, 'medium', 'plan')).rejects.toThrow('permission mode plan');
    expect(fake.setMode).not.toHaveBeenCalled();
  });

  it('rejects successful responses that silently keep a different model or reasoning effort', async () => {
    const fake = client();
    fake.setConfig.mockResolvedValue([config('model', 'model', ['gpt-6.2-sol'], 'gpt-6.2-astra')]);
    await expect(configure(fake)).rejects.toThrow('did not apply model');
    fake.setConfig.mockResolvedValue([
      config('model', 'model', ['gpt-6.2-sol'], 'gpt-6.2-sol'),
      config('reasoning_effort', 'thought_level', ['high'], 'medium'),
    ]);
    await expect(configure(fake, 'high')).rejects.toThrow('did not apply reasoning effort high');
    expect(fake.setMode).not.toHaveBeenCalled();
  });
});
