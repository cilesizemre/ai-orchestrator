import { describe, expect, it } from 'vitest';
import { seedSubscriptions } from '../../server/subscriptions/seed.js';

describe('seedSubscriptions', () => {
  it('seeds enabled defaults with Codex first and no standalone Claude account', () => {
    const subscriptions = seedSubscriptions();
    expect(subscriptions.map((sub) => sub.backend)).toEqual(['codex', 'opencode', 'agy', 'deepseek']);
    for (const sub of subscriptions) {
      expect(sub).toMatchObject({
        id: sub.backend,
        enabled: true,
        isDefault: true,
        configDir: null,
        preLaunchCommand: null,
        env: {},
      });
    }
  });
});
