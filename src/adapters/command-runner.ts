import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { redactReleaseText } from '../redaction.js'

export interface CommandRunOptions {
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly onStdoutLine?: (line: string) => void
  readonly onStderrLine?: (line: string) => void
  readonly extraSecrets?: readonly string[]
}

export interface CommandRunResult {
  readonly command: string
  readonly args: readonly string[]
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
}

export class CommandExecutionError extends Error {
  readonly result: CommandRunResult

  constructor(message: string, result: CommandRunResult) {
    super(redactReleaseText(message))
    this.name = 'CommandExecutionError'
    this.result = result
  }
}

export async function runCommand(
  command: string,
  args: readonly string[],
  options: CommandRunOptions,
): Promise<CommandRunResult> {
  const startedAt = Date.now()
  const timeoutMs = options.timeoutMs ?? 600_000
  const extraSecrets = options.extraSecrets ?? []

  return new Promise<CommandRunResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error(`Command "${command}" aborted before start`))
      return
    }

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    let stdoutBuf = ''
    let stderrBuf = ''
    let timedOut = false
    let settled = false

    const flushLines = (
      buf: string,
      cb?: (line: string) => void,
    ): string => {
      const parts = buf.split(/\r?\n/)
      const rem = parts.pop() ?? ''
      if (cb) {
        for (const line of parts) {
          const clean = redactReleaseText(line, extraSecrets, options.env)
          if (clean.trim()) cb(clean)
        }
      }
      return rem
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      stdoutChunks.push(text)
      stdoutBuf = flushLines(stdoutBuf + text, options.onStdoutLine)
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      stderrChunks.push(text)
      stderrBuf = flushLines(stderrBuf + text, options.onStderrLine)
    })

    const cleanup = () => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    const onAbort = () => {
      if (settled) return
      child.kill('SIGTERM')
      setTimeout(() => {
        if (!settled) child.kill('SIGKILL')
      }, 2000).unref?.()
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      onAbort()
    }, timeoutMs)
    timer.unref?.()

    child.on('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(redactReleaseText(err.message, extraSecrets, options.env)))
    })

    child.on('close', (exitCode, signal) => {
      if (settled) return
      settled = true
      cleanup()
      if (stdoutBuf.trim() && options.onStdoutLine) {
        options.onStdoutLine(redactReleaseText(stdoutBuf, extraSecrets, options.env))
      }
      if (stderrBuf.trim() && options.onStderrLine) {
        options.onStderrLine(redactReleaseText(stderrBuf, extraSecrets, options.env))
      }

      const result: CommandRunResult = {
        command,
        args,
        exitCode,
        signal,
        stdout: redactReleaseText(stdoutChunks.join(''), extraSecrets, options.env),
        stderr: redactReleaseText(stderrChunks.join(''), extraSecrets, options.env),
        durationMs: Date.now() - startedAt,
      }

      if (timedOut) {
        reject(
          new CommandExecutionError(
            `Command "${command} ${args.join(' ')}" timed out after ${timeoutMs}ms`,
            result,
          ),
        )
        return
      }
      if (options.signal?.aborted) {
        reject(
          new CommandExecutionError(
            `Command "${command} ${args.join(' ')}" was cancelled`,
            result,
          ),
        )
        return
      }
      resolve(result)
    })
  })
}

export async function runCommandOrThrow(
  command: string,
  args: readonly string[],
  options: CommandRunOptions,
): Promise<CommandRunResult> {
  const result = await runCommand(command, args, options)
  if (result.exitCode !== 0) {
    const tail = (result.stderr || result.stdout).trim().split(/\r?\n/).slice(-8).join('\n')
    throw new CommandExecutionError(
      `Command "${command} ${args.join(' ')}" failed with exit code ${result.exitCode}: ${tail}`,
      result,
    )
  }
  return result
}

export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  options: {
    readonly maxAttempts?: number
    readonly baseDelayMs?: number
    readonly isRetryable?: (err: unknown) => boolean
    readonly onRetry?: (attempt: number, err: unknown, delayMs: number) => void
    readonly signal?: AbortSignal
  } = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3)
  const baseDelayMs = options.baseDelayMs ?? 1000
  let lastError: unknown

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.signal?.aborted) {
      throw new Error('Operation cancelled')
    }
    try {
      return await fn(attempt)
    } catch (err) {
      lastError = err
      const retryable = options.isRetryable ? options.isRetryable(err) : isTransientNetworkError(err)
      if (!retryable || attempt >= maxAttempts) {
        throw err
      }
      const delayMs = baseDelayMs * 2 ** (attempt - 1)
      options.onRetry?.(attempt, err, delayMs)
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, delayMs)
        t.unref?.()
        options.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(t)
            reject(new Error('Operation cancelled during retry backoff'))
          },
          { once: true },
        )
      })
    }
  }
  throw lastError
}

export function isTransientNetworkError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err)
  return /(?:TLS handshake timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|Connection reset|unexpected EOF|ssh: connect to host .* Operation timed out)/i.test(
    text,
  )
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}
