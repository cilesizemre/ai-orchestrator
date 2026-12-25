import { describe, expect, it } from 'vitest';
import {
  extractSessionIdFromUrl,
  shouldShowNotification,
  type FocusedWindowInfo,
} from '../../electron/notifications.js';

describe('extractSessionIdFromUrl', () => {
  it('extracts and decodes session ids from session route hashes', () => {
    expect(extractSessionIdFromUrl('http://127.0.0.1:4123/#/session/sess-1')).toBe('sess-1');
    expect(
      extractSessionIdFromUrl('http://127.0.0.1:4123/#/session/team%20a%2F1'),
    ).toBe('team a/1');
  });

  it('returns null for non-session hashes or invalid URLs', () => {
    expect(extractSessionIdFromUrl('http://127.0.0.1:4123/#/settings')).toBeNull();
    expect(extractSessionIdFromUrl('http://127.0.0.1:4123/')).toBeNull();
    expect(extractSessionIdFromUrl('http://127.0.0.1:4123/#token=abc')).toBeNull();
    expect(extractSessionIdFromUrl('http://127.0.0.1:4123/#/session/')).toBeNull();
    expect(extractSessionIdFromUrl('not a url')).toBeNull();
  });

  it('falls back to raw match when percent-encoding is malformed', () => {
    expect(extractSessionIdFromUrl('http://127.0.0.1:4123/#/session/%E0%A4%A')).toBe('%E0%A4%A');
  });
});

describe('shouldShowNotification', () => {
  const unfocusedWindows: FocusedWindowInfo[] = [
    { focused: false, url: 'http://127.0.0.1:4123/#/session/s1' },
  ];

  it('handles unfocused policy', () => {
    expect(shouldShowNotification({ when: 'unfocused', sessionId: 's1' }, [])).toBe(true);
    expect(shouldShowNotification({ when: 'unfocused', sessionId: 's1' }, unfocusedWindows)).toBe(true);
    expect(
      shouldShowNotification({ when: 'unfocused', sessionId: 's1' }, [
        { focused: true, url: 'http://127.0.0.1:4123/#/settings' },
      ]),
    ).toBe(false);
    expect(
      shouldShowNotification({ when: 'unfocused', sessionId: 's1' }, [
        { focused: true, url: 'http://127.0.0.1:4123/#/session/s2' },
      ]),
    ).toBe(false);
  });

  it('handles inactive-session policy', () => {
    expect(shouldShowNotification({ when: 'inactive-session', sessionId: 's1' }, unfocusedWindows)).toBe(true);

    expect(
      shouldShowNotification({ when: 'inactive-session', sessionId: 's1' }, [
        { focused: true, url: 'http://127.0.0.1:4123/#/session/s1' },
      ]),
    ).toBe(false);

    expect(
      shouldShowNotification({ when: 'inactive-session', sessionId: 'my session/1' }, [
        { focused: true, url: `http://127.0.0.1:4123/#/session/${encodeURIComponent('my session/1')}` },
      ]),
    ).toBe(false);

    expect(
      shouldShowNotification({ when: 'inactive-session', sessionId: 's1' }, [
        { focused: true, url: 'http://127.0.0.1:4123/#/session/s2' },
      ]),
    ).toBe(true);

    expect(
      shouldShowNotification({ when: 'inactive-session', sessionId: 's1' }, [
        { focused: true, url: 'http://127.0.0.1:4123/#/settings' },
      ]),
    ).toBe(true);

    expect(
      shouldShowNotification({ when: 'inactive-session', sessionId: 's1' }, [
        { focused: true, url: 'http://127.0.0.1:4123/' },
      ]),
    ).toBe(true);

    expect(
      shouldShowNotification({ when: 'inactive-session' }, [
        { focused: true, url: 'http://127.0.0.1:4123/#/session/s1' },
      ]),
    ).toBe(true);
  });

  it('handles always policy', () => {
    expect(
      shouldShowNotification({ when: 'always', sessionId: 's1' }, [
        { focused: true, url: 'http://127.0.0.1:4123/#/session/s1' },
      ]),
    ).toBe(true);
  });

  it('handles bypassFocusCheck regardless of when policy', () => {
    const focusedOnSame: FocusedWindowInfo[] = [
      { focused: true, url: 'http://127.0.0.1:4123/#/session/s1' },
    ];
    expect(
      shouldShowNotification({ when: 'unfocused', sessionId: 's1', bypassFocusCheck: true }, focusedOnSame),
    ).toBe(true);
    expect(
      shouldShowNotification({ when: 'inactive-session', sessionId: 's1', bypassFocusCheck: true }, focusedOnSame),
    ).toBe(true);
  });
});
