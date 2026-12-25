import type { AthangaShell } from '../../shared/shell-types.js';

declare global {
  interface Window {
    readonly athangaShell: AthangaShell;
  }
}

export {};
