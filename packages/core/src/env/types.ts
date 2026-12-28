import type { ManagedProcess, ProcessRunResult } from '@athanga/shared/process';

export type EnvironmentKind = 'direct' | 'worktree' | 'docker';

export interface FileEntry {
  name: string;
  path: string;
  kind: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
}

export interface FileStat {
  path: string;
  kind: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  modifiedAt: string;
}

export interface FileReadResult {
  path: string;
  content: string;
  bytes: number;
  truncated: boolean;
  warning?: string | undefined;
}

export interface FileAccess {
  readonly root: string;
  read(targetPath: string, options?: { maxBytes?: number | undefined }): FileReadResult;
  write(targetPath: string, content: string): { path: string; bytes: number };
  list(
    dirPath?: string,
    options?: { maxDepth?: number | undefined; ignore?: readonly string[] | undefined },
  ): FileEntry[];
  stat(targetPath: string): FileStat;
  delete(targetPath: string): void;
}

export interface ExecOptions {
  cwd?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  extraEnv?: Record<string, string> | undefined;
  shell?: boolean | undefined;
}

export interface ShellOptions {
  cwd?: string | undefined;
  cols?: number | undefined;
  rows?: number | undefined;
}

export interface GitStatusEntry {
  status: string;
  path: string;
}

export interface GitStatusResult {
  branch: string;
  clean: boolean;
  entries: GitStatusEntry[];
}

export interface GitCommitSummary {
  hash: string;
  author: string;
  date: string;
  message: string;
}

export interface GitCheckResult {
  available: boolean;
  version?: string | undefined;
  error?: string | undefined;
}

export interface FileChangeEvent {
  eventType: 'rename' | 'change';
  path: string;
  timestamp: string;
}

/**
 * Shared execution environment interface across Direct, Worktree, and Docker (F-19).
 * `openShell()` throws `ENV_UNAVAILABLE` until `node-pty` arrives in WP-14.
 */
export interface Environment {
  readonly kind: EnvironmentKind;
  readonly root: string;
  readonly files: FileAccess;
  exec(command: string, args?: readonly string[], opts?: ExecOptions): ManagedProcess;
  execAndWait(
    command: string,
    args?: readonly string[],
    opts?: ExecOptions,
  ): Promise<ProcessRunResult>;
  openShell(opts?: ShellOptions): Promise<never>;
  diff(): Promise<string>;
  dispose(): Promise<void>;
}

export interface EnvironmentPolicy {
  selectKind(context: { root: string; trusted?: boolean | undefined }): EnvironmentKind;
}
