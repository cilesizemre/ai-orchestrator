import { beforeEach } from 'vitest';
import { setAuthToken } from '../../web/state/serverAuth.js';

export const TEST_AUTH_TOKEN = 'test-auth-token';

beforeEach(() => {
  setAuthToken(TEST_AUTH_TOKEN);
});
