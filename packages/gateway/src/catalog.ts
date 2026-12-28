import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TASK_QUALITY_FLOOR,
  modelCatalogEntrySchema,
  type ModelCatalogEntry,
  type QualityLevel,
  type TaskClass,
} from '@athanga/shared';
import { z } from 'zod';

const catalogArraySchema = z.array(modelCatalogEntrySchema);

const QUALITY_RANK: Readonly<Record<QualityLevel, number>> = {
  basic: 1,
  good: 2,
  best: 3,
};

/** Returns true when `quality` meets or exceeds the minimum required quality for `task`. */
export function meetsTaskQuality(quality: QualityLevel, task: TaskClass): boolean {
  return QUALITY_RANK[quality] >= QUALITY_RANK[TASK_QUALITY_FLOOR[task]];
}

/** Loads the built-in editable `data/catalog.json` seed file. */
export function loadDefaultCatalogPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, '..', 'data', 'catalog.json');
}

/** Reads and Zod-validates a model catalog JSON file from disk. */
export function loadCatalogFromFile(
  filePath: string = loadDefaultCatalogPath(),
): ModelCatalogEntry[] {
  const raw = readFileSync(filePath, 'utf8');
  return catalogArraySchema.parse(JSON.parse(raw));
}

/** Holds the active model catalog, reloadable at runtime without an app release. */
export class ModelCatalog {
  private entries: ModelCatalogEntry[];
  private readonly filePath: string | undefined;

  constructor(initialEntries?: ModelCatalogEntry[], filePath?: string) {
    this.filePath = filePath;
    if (initialEntries) {
      this.entries = catalogArraySchema.parse(initialEntries);
    } else {
      this.entries = loadCatalogFromFile(filePath);
    }
  }

  list(): ModelCatalogEntry[] {
    return [...this.entries];
  }

  replace(entries: ModelCatalogEntry[]): void {
    this.entries = catalogArraySchema.parse(entries);
  }

  reload(): ModelCatalogEntry[] {
    this.entries = loadCatalogFromFile(this.filePath);
    return this.list();
  }

  find(provider: string, model: string): ModelCatalogEntry | undefined {
    return this.entries.find((e) => e.provider === provider && e.model === model);
  }
}
