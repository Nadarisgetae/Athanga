import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { z } from 'zod';

export interface WindowBounds {
  x?: number | undefined;
  y?: number | undefined;
  width: number;
  height: number;
  isMaximized?: boolean | undefined;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const DEFAULT_WINDOW_BOUNDS: Readonly<WindowBounds> = {
  width: 1200,
  height: 800,
};

const MIN_WIDTH = 640;
const MIN_HEIGHT = 480;

const windowBoundsSchema = z.strictObject({
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
  isMaximized: z.boolean().optional(),
});

/** Parses saved window bounds JSON, falling back to defaults if invalid or missing. */
export function parseWindowBounds(raw: string | null): WindowBounds {
  if (!raw) {
    return { ...DEFAULT_WINDOW_BOUNDS };
  }
  try {
    const parsed = windowBoundsSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return { ...DEFAULT_WINDOW_BOUNDS };
    }
    return {
      ...parsed.data,
      width: Math.max(MIN_WIDTH, Math.round(parsed.data.width)),
      height: Math.max(MIN_HEIGHT, Math.round(parsed.data.height)),
      ...(parsed.data.x !== undefined ? { x: Math.round(parsed.data.x) } : {}),
      ...(parsed.data.y !== undefined ? { y: Math.round(parsed.data.y) } : {}),
    };
  } catch {
    return { ...DEFAULT_WINDOW_BOUNDS };
  }
}

function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/** Keeps restored bounds visible on at least one current display work area. */
export function clampWindowBounds(bounds: WindowBounds, workAreas: readonly Rect[]): WindowBounds {
  const width = Math.max(MIN_WIDTH, Math.round(bounds.width));
  const height = Math.max(MIN_HEIGHT, Math.round(bounds.height));
  if (bounds.x === undefined || bounds.y === undefined || workAreas.length === 0) {
    return {
      width,
      height,
      ...(bounds.isMaximized !== undefined ? { isMaximized: bounds.isMaximized } : {}),
    };
  }

  const candidate: Rect = { x: bounds.x, y: bounds.y, width, height };
  const visible = workAreas.some((area) => intersects(candidate, area));
  if (!visible) {
    return {
      width,
      height,
      ...(bounds.isMaximized !== undefined ? { isMaximized: bounds.isMaximized } : {}),
    };
  }

  return {
    x: bounds.x,
    y: bounds.y,
    width,
    height,
    ...(bounds.isMaximized !== undefined ? { isMaximized: bounds.isMaximized } : {}),
  };
}

/** Reads window bounds from disk, returning defaults on any read/parse issue. */
export function loadWindowBounds(filePath: string, workAreas: readonly Rect[]): WindowBounds {
  try {
    const raw = readFileSync(filePath, 'utf8');
    return clampWindowBounds(parseWindowBounds(raw), workAreas);
  } catch {
    return { ...DEFAULT_WINDOW_BOUNDS };
  }
}

/** Persists window bounds atomically (temp file then rename). */
export function saveWindowBounds(filePath: string, bounds: WindowBounds): void {
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(bounds), 'utf8');
  renameSync(tmpPath, filePath);
}
