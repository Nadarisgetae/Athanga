import { spawn, type ChildProcess } from 'node:child_process';

/** Minimal baseline OS variables allowed when cleaning an environment for child processes. */
export const BASE_SAFE_ENV_KEYS: readonly string[] =
  process.platform === 'win32'
    ? ['PATH', 'PATHEXT', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE']
    : ['PATH', 'HOME', 'TMPDIR', 'LANG', 'TERM'];

/**
 * Builds a cleaned environment containing only keys in `allowList` (case-insensitive on Windows)
 * plus optional `extra` entries. Prevents parent secrets from leaking into child processes (rule 3.2 #8).
 */
export function cleanEnv(
  allowList: readonly string[] = BASE_SAFE_ENV_KEYS,
  baseEnv: NodeJS.ProcessEnv = process.env,
  extra?: Record<string, string>,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const isWindows = process.platform === 'win32';
  const wanted = new Set(allowList.map((k) => (isWindows ? k.toUpperCase() : k)));

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    const normalized = isWindows ? key.toUpperCase() : key;
    if (wanted.has(normalized)) {
      result[key] = value;
    }
  }

  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      result[key] = value;
    }
  }
  return result;
}

/** Kills a process and its entire descendant tree (uses `taskkill /T /F` on Windows). */
export async function killTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }

  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      let finished = false;
      const done = () => {
        if (finished) {
          return;
        }
        finished = true;
        clearTimeout(guard);
        resolve();
      };
      // Guard against a hung taskkill in restricted environments; fall back to direct kill.
      const guard = setTimeout(() => {
        killer.kill('SIGKILL');
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Process already exited.
        }
        done();
      }, 3000);
      killer.once('error', () => {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Process already exited.
        }
        done();
      });
      killer.once('close', done);
    });
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Process already exited.
    }
  }
}

export interface SpawnManagedOptions {
  cwd?: string | undefined;
  envAllowList?: readonly string[] | undefined;
  extraEnv?: Record<string, string> | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  shell?: boolean | undefined;
}

export interface ProcessRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

export interface ManagedProcess {
  child: ChildProcess;
  done: Promise<ProcessRunResult>;
  kill: () => Promise<void>;
}

/**
 * Shared child-process runner (F-03). Applies a cleaned environment, optional timeout,
 * abort signal, and full process-tree termination on cancel or timeout.
 */
export function spawnManaged(
  command: string,
  args: readonly string[],
  options: SpawnManagedOptions = {},
): ManagedProcess {
  const env = cleanEnv(options.envAllowList ?? BASE_SAFE_ENV_KEYS, process.env, options.extraEnv);
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env,
    shell: options.shell ?? false,
    windowsHide: true,
    // POSIX needs a new process group so killTree(-pid) terminates descendants.
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let aborted = false;
  let settled = false;

  const kill = async (): Promise<void> => {
    if (child.pid !== undefined) {
      await killTree(child.pid);
    }
  };

  let timer: NodeJS.Timeout | undefined;
  const onAbort = () => {
    if (!settled) {
      aborted = true;
      void kill();
    }
  };

  if (options.signal) {
    if (options.signal.aborted) {
      aborted = true;
      void kill();
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      if (!settled) {
        timedOut = true;
        void kill();
      }
    }, options.timeoutMs);
  }

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });

  const done = new Promise<ProcessRunResult>((resolve, reject) => {
    const cleanup = () => {
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      options.signal?.removeEventListener('abort', onAbort);
    };

    child.once('error', (err) => {
      cleanup();
      reject(err);
    });
    child.once('close', (exitCode) => {
      cleanup();
      resolve({ exitCode, stdout, stderr, timedOut, aborted });
    });
  });

  return { child, done, kill };
}
