import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { resetCatalogCache, useCatalog } from '../../web/state/catalog.js';

afterEach(() => {
  cleanup();
  resetCatalogCache();
  vi.restoreAllMocks();
});

it('loads the catalog again after a failed load', async () => {
  const catalog = { coordinators: {}, implementers: {}, scores: {} };
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response('{}', { status: 500 }))
    .mockResolvedValueOnce(Response.json(catalog));

  const failed = renderHook(() => useCatalog());
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(failed.result.current).toBeNull();
  failed.unmount();

  const retried = renderHook(() => useCatalog());
  await waitFor(() => expect(retried.result.current).toEqual(catalog));
  expect(fetch).toHaveBeenCalledTimes(2);
});
