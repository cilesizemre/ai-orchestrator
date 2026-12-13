import fs from 'node:fs/promises';
import path from 'node:path';
import type { Catalog, CoordinatorCatalog, ImplementerCatalog, ModeOption, ModelOption } from '../../shared/catalog.js';
import {
  isCoordinatorMode,
  BACKENDS,
  COORDINATOR_BACKENDS,
  type Backend,
  type CoordinatorBackend,
  type CoordinatorMode,
  type Effort,
} from '../../shared/types.js';
import { loadRanks } from './ranks.js';

const VALID_EFFORTS = new Set<Effort>(['low', 'medium', 'high', 'xhigh', 'max']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEffort(value: unknown): value is Effort {
  return typeof value === 'string' && VALID_EFFORTS.has(value as Effort);
}

function parseEfforts(value: unknown, label: string): Effort[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Invalid catalog efforts for ${label}`);
  }
  const result: Effort[] = [];
  for (const item of value) {
    if (!isEffort(item)) {
      throw new Error(`Invalid effort in ${label}: ${String(item)}`);
    }
    result.push(item);
  }
  return result;
}

function parseCoordinatorEntry(raw: unknown, backend: CoordinatorBackend): CoordinatorCatalog {
  if (!isRecord(raw)) {
    throw new Error(`Invalid coordinator entry: ${backend}`);
  }
  if (typeof raw.default !== 'string' || !raw.default) {
    throw new Error(`Missing default model for coordinator: ${backend}`);
  }
  if (!isEffort(raw.defaultEffort)) {
    throw new Error(`Invalid defaultEffort for coordinator: ${backend}`);
  }
  if (!isRecord(raw.models)) {
    throw new Error(`Invalid models map for coordinator: ${backend}`);
  }
  const models: ModelOption[] = [];
  for (const [alias, modelRaw] of Object.entries(raw.models)) {
    if (!isRecord(modelRaw) || typeof modelRaw.id !== 'string' || !modelRaw.id) {
      throw new Error(`Invalid coordinator model ${backend}.${alias}`);
    }
    models.push({
      alias,
      id: modelRaw.id,
      efforts: parseEfforts(modelRaw.efforts, `${backend}.${alias}`),
    });
  }
  if (!isRecord(raw.modes)) {
    throw new Error(`Invalid modes map for coordinator: ${backend}`);
  }
  const modeEntries = Object.entries(raw.modes);
  if (modeEntries.length === 0) {
    throw new Error(`Invalid modes map for coordinator: ${backend}`);
  }
  const modes: ModeOption[] = [];
  const parsedModes = new Set<CoordinatorMode>();
  for (const [modeKey, modeRaw] of modeEntries) {
    if (!isCoordinatorMode(modeKey)) {
      throw new Error(`Invalid coordinator mode ${backend}.${modeKey}`);
    }
    if (
      !isRecord(modeRaw) ||
      typeof modeRaw.acp !== 'string' ||
      !modeRaw.acp ||
      typeof modeRaw.label !== 'string' ||
      !modeRaw.label ||
      typeof modeRaw.description !== 'string'
    ) {
      throw new Error(`Invalid coordinator mode ${backend}.${modeKey}`);
    }
    parsedModes.add(modeKey);
    modes.push({
      mode: modeKey,
      acpId: modeRaw.acp,
      label: modeRaw.label,
      description: modeRaw.description,
    });
  }
  if (!isCoordinatorMode(raw.defaultMode) || !parsedModes.has(raw.defaultMode)) {
    throw new Error(`Invalid defaultMode for coordinator: ${backend}`);
  }
  return {
    models,
    defaultModel: raw.default,
    defaultEffort: raw.defaultEffort,
    modes,
    defaultMode: raw.defaultMode,
  };
}

function parseImplementerEntry(raw: unknown, backend: Backend, allEfforts: Effort[]): ImplementerCatalog {
  if (!isRecord(raw) || !isRecord(raw.models)) {
    throw new Error(`Invalid implementer entry: ${backend}`);
  }
  const models: ModelOption[] = [];
  for (const [alias, modelRaw] of Object.entries(raw.models)) {
    if (!isRecord(modelRaw) || typeof modelRaw.id !== 'string' || !modelRaw.id) {
      throw new Error(`Invalid implementer model ${backend}.${alias}`);
    }
    models.push({
      alias,
      id: modelRaw.id,
      efforts: modelRaw.efforts === undefined ? [...allEfforts] : parseEfforts(modelRaw.efforts, `${backend}.${alias}`),
    });
  }
  return { models };
}

export async function loadCatalog(aiHome: string): Promise<Catalog> {
  const catalogPath = path.join(aiHome, 'config', 'catalog.json');
  const rawText = await fs.readFile(catalogPath, 'utf8');
  const parsed: unknown = JSON.parse(rawText);

  if (!isRecord(parsed) || parsed.schema !== 1) {
    throw new Error(`Invalid catalog schema in ${catalogPath}`);
  }

  const allEfforts = parseEfforts(parsed.efforts, 'catalog.efforts');

  if (!isRecord(parsed.coordinators)) {
    throw new Error(`Missing coordinators in ${catalogPath}`);
  }
  if (!isRecord(parsed.implementers)) {
    throw new Error(`Missing implementers in ${catalogPath}`);
  }

  const coordinators = {} as Record<CoordinatorBackend, CoordinatorCatalog>;
  for (const backend of COORDINATOR_BACKENDS) {
    coordinators[backend] = parseCoordinatorEntry(parsed.coordinators[backend], backend);
  }

  const implementers = {} as Record<Backend, ImplementerCatalog>;
  for (const backend of BACKENDS) {
    implementers[backend] = parseImplementerEntry(parsed.implementers[backend], backend, allEfforts);
  }

  const scores = await loadRanks(aiHome);

  return {
    coordinators,
    implementers,
    scores,
  };
}
