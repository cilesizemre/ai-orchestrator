import { useEffect, useState } from 'react';
import type { Catalog } from '../../shared/catalog.js';
import { apiFetch } from './serverAuth.js';

let cachedCatalog: Catalog | null = null;
let pendingCatalog: Promise<Catalog | null> | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCatalog(value: unknown): value is Catalog {
  return (
    isRecord(value) &&
    isRecord(value.coordinators) &&
    isRecord(value.implementers) &&
    isRecord(value.scores)
  );
}

async function loadCatalog(): Promise<Catalog | null> {
  const res = await apiFetch('/api/catalog');
  if (!res.ok) {
    return null;
  }
  const parsed: unknown = await res.json();
  return isCatalog(parsed) ? parsed : null;
}

function fetchCatalog(): Promise<Catalog | null> {
  if (cachedCatalog !== null) {
    return Promise.resolve(cachedCatalog);
  }
  if (pendingCatalog === null) {
    const request = loadCatalog()
      .catch(() => null)
      .then((loaded) => {
        if (pendingCatalog === request) pendingCatalog = null;
        if (loaded !== null) cachedCatalog = loaded;
        return loaded;
      });
    pendingCatalog = request;
  }
  return pendingCatalog;
}

export function resetCatalogCache(): void {
  cachedCatalog = null;
  pendingCatalog = null;
}

export function useCatalog(): Catalog | null {
  const [catalog, setCatalog] = useState<Catalog | null>(cachedCatalog);

  useEffect(() => {
    if (cachedCatalog !== null) {
      setCatalog(cachedCatalog);
      return;
    }
    let active = true;
    void fetchCatalog().then((loaded) => {
      if (active && loaded !== null) {
        setCatalog(loaded);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  return catalog;
}
