import { spawn } from 'node:child_process';

export interface CommandOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  input?: string;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut?: boolean;
}

export interface CommandRunner {
  run(
    cmd: string,
    args: readonly string[],
    opts?: CommandOptions,
  ): Promise<CommandResult>;
}

export class NodeCommandRunner implements CommandRunner {
  private readonly defaultTimeoutMs: number;

  constructor(defaultTimeoutMs = 120_000) {
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  run(
    cmd: string,
    args: readonly string[],
    opts?: CommandOptions,
  ): Promise<CommandResult> {
    return new Promise((resolve) => {
      const timeoutMs = opts?.timeoutMs ?? this.defaultTimeoutMs;
      const mergedEnv = opts?.env
        ? { ...process.env, ...opts.env }
        : process.env;

      let settled = false;
      let timedOut = false;
      let stdout = '';
      let stderr = '';

      const child = spawn(cmd, [...args], {
        cwd: opts?.cwd,
        env: mergedEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              child.kill('SIGTERM');
              setTimeout(() => {
                if (!settled) {
                  child.kill('SIGKILL');
                }
              }, 2000).unref();
            }, timeoutMs)
          : undefined;

      if (timer) {
        timer.unref();
      }

      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdout += chunk.toString();
      });

      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderr += chunk.toString();
      });

      child.on('error', (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        resolve({
          stdout,
          stderr: stderr ? `${stderr}\n${err.message}` : err.message,
          exitCode: 127,
          timedOut,
        });
      });

      child.on('close', (code: number | null) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        resolve({
          stdout,
          stderr,
          exitCode: code ?? (timedOut ? 124 : 1),
          timedOut,
        });
      });

      if (opts?.input !== undefined) {
        child.stdin?.write(opts.input);
      }
      child.stdin?.end();
    });
  }
}
