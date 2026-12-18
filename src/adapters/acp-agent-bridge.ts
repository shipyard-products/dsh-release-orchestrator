import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import {
  DEFAULT_ACP_BUILD_TEST_MODEL_MAP,
  DEFAULT_ACP_TASK_MODEL_MAP,
} from '../presets.js'
import { buildScrubbedAcpEnv, redactReleaseText } from '../redaction.js'
import type {
  AcpAgentPolicy,
  AcpBuildTestModelMap,
  AcpCodeAgentEngine,
  AcpCodeAgentMode,
  AcpDetectedCliInfo,
  AcpDispatchRecord,
  AcpEngineModelSpec,
  AcpPresetEngine,
  AcpStatusResponse,
  AcpTaskKind,
  AcpTaskModelMap,
  ReasoningEffort,
  ReleasePlatform,
  ReleaseStageId,
} from '../types.js'

const execFileAsync = promisify(execFile)

/**
 * Shape matching `@ai-workspace-lab/dsh-subagent-acp` (`ctx.subagentAcp`),
 * injected softly when the peer plugin is installed in the active DSH profile.
 */
export interface ExternalSubagentAcpServiceLike {
  getStatus(): Promise<{
    readonly engines: readonly string[]
    readonly modes: readonly AcpCodeAgentMode[]
    readonly clis: readonly AcpDetectedCliInfo[]
    readonly recommendedEngine?: string
  }>
  runReadonly(request: {
    readonly engine: string
    readonly prompt: string
    readonly cwd: string
    readonly model?: string
    readonly args?: readonly string[]
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
    readonly onEvent?: (event: { readonly kind: string; readonly text?: string }) => void
  }): Promise<{
    readonly engine: string
    readonly text: string
    readonly durationMs: number
    readonly stopReason: string
    readonly error?: string
  }>
  runWorktreeRepair(request: {
    readonly engine: string
    readonly prompt: string
    readonly repoDir: string
    readonly baseRef?: string
    readonly model?: string
    readonly args?: readonly string[]
    readonly checks?: readonly string[]
    readonly keepWorktree?: boolean
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
    readonly onEvent?: (event: { readonly kind: string; readonly text?: string }) => void
  }): Promise<{
    readonly run: {
      readonly engine: string
      readonly text: string
      readonly durationMs: number
      readonly stopReason: string
      readonly error?: string
    }
    readonly branch: string
    readonly diffStat: string
    readonly changedFiles: readonly string[]
    readonly allChecksPassed: boolean
  }>
}

export interface AcpBridgeDispatchRequest {
  readonly taskKind: AcpTaskKind
  readonly engine?: AcpCodeAgentEngine
  readonly mode?: AcpCodeAgentMode
  readonly stageId?: ReleaseStageId
  readonly platform?: ReleasePlatform
  readonly cwd: string
  readonly baseRef?: string
  readonly prompt: string
  readonly model?: string
  readonly reasoningEffort?: ReasoningEffort
  readonly checks?: readonly string[]
  readonly keepWorktree?: boolean
  readonly policy?: AcpAgentPolicy
  readonly signal?: AbortSignal
  readonly onLog?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export interface AcpFallbackRunner {
  detectClis(): Promise<AcpDetectedCliInfo[]>
  run(request: {
    readonly engine: Exclude<AcpPresetEngine, 'custom'>
    readonly mode: AcpCodeAgentMode
    readonly cwd: string
    readonly prompt: string
    readonly modelSpec?: AcpEngineModelSpec
    readonly timeoutMs: number
    readonly signal?: AbortSignal
    readonly onEvent?: (line: string) => void
  }): Promise<{
    readonly text: string
    readonly durationMs: number
    readonly stopReason: string
    readonly error?: string
  }>
}

const AUTO_PRIORITY: readonly Exclude<AcpPresetEngine, 'custom'>[] = [
  'codex-acp',
  'antigravity-acp',
  'grok-build-acp',
  'gemini-acp',
]

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = statSync(filePath)
    if (!stat.isFile()) return false
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveCliBinary(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!command) return undefined
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    return isExecutableFile(command) ? command : undefined
  }
  const home = env.HOME || os.homedir()
  const dirs = [
    ...(env.PATH ?? '').split(path.delimiter),
    ...(home
      ? [
          path.join(home, '.local', 'bin'),
          path.join(home, '.grok', 'bin'),
          path.join(home, '.cargo', 'bin'),
        ]
      : []),
    path.dirname(process.execPath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean)

  for (const dir of dirs) {
    const candidate = path.join(dir, command)
    if (isExecutableFile(candidate)) return candidate
  }
  return undefined
}

function assertNotClaudeCode(engine: string): void {
  if (/claude(?:-code)?(?:-acp)?/i.test(engine)) {
    throw new Error('Claude Code CLI is strictly prohibited by the ACP policy')
  }
}

async function readVersionLine(
  binPath: string,
  env: Record<string, string>,
): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(binPath, ['--version'], {
      timeout: 5000,
      env,
      maxBuffer: 64 * 1024,
    })
    const line = `${stdout}\n${stderr}`.trim().split(/\r?\n/)[0]?.trim()
    return line ? redactReleaseText(line) : undefined
  } catch {
    return undefined
  }
}

export async function detectBuiltinAcpClis(
  env: NodeJS.ProcessEnv = process.env,
  modelMap: AcpBuildTestModelMap = DEFAULT_ACP_BUILD_TEST_MODEL_MAP,
): Promise<AcpDetectedCliInfo[]> {
  const scrubbed = buildScrubbedAcpEnv(undefined, env)
  const agyPath = resolveCliBinary('agy', env)
  const geminiPath = resolveCliBinary('gemini', env)
  const codexAcpPath = resolveCliBinary('codex-acp', env)
  const codexPath = codexAcpPath ? undefined : resolveCliBinary('codex', env)
  const grokPath = resolveCliBinary('grok', env)

  // Never invoke `codex-acp --version` because @agentclientprotocol/codex-acp enters stdio mode and blocks.
  const [agyVer, geminiVer, codexVer, grokVer] = await Promise.all([
    agyPath ? readVersionLine(agyPath, scrubbed) : Promise.resolve(undefined),
    geminiPath ? readVersionLine(geminiPath, scrubbed) : Promise.resolve(undefined),
    !codexAcpPath && codexPath ? readVersionLine(codexPath, scrubbed) : Promise.resolve(undefined),
    grokPath ? readVersionLine(grokPath, scrubbed) : Promise.resolve(undefined),
  ])

  return [
    {
      engine: 'antigravity-acp',
      command: 'agy',
      ...(agyPath ? { resolvedPath: agyPath } : {}),
      available: agyPath !== undefined,
      ...(agyVer ? { version: agyVer } : {}),
      transport: 'acp-stdio',
      configuredModel: modelMap['antigravity-acp'],
    },
    {
      engine: 'gemini-acp',
      command: 'gemini',
      ...(geminiPath ? { resolvedPath: geminiPath } : {}),
      available: geminiPath !== undefined,
      ...(geminiVer ? { version: geminiVer } : {}),
      transport: 'acp-stdio',
      configuredModel: modelMap['gemini-acp'],
    },
    codexAcpPath
      ? {
          engine: 'codex-acp',
          command: 'codex-acp',
          resolvedPath: codexAcpPath,
          available: true,
          transport: 'acp-stdio',
          configuredModel: modelMap['codex-acp'],
        }
      : {
          engine: 'codex-acp',
          command: 'codex',
          ...(codexPath ? { resolvedPath: codexPath } : {}),
          available: codexPath !== undefined,
          ...(codexVer ? { version: codexVer } : {}),
          transport: codexPath ? 'codex-exec-json' : 'acp-stdio',
          configuredModel: modelMap['codex-acp'],
        },
    {
      engine: 'grok-build-acp',
      command: 'grok',
      ...(grokPath ? { resolvedPath: grokPath } : {}),
      available: grokPath !== undefined,
      ...(grokVer ? { version: grokVer } : {}),
      transport: 'acp-stdio',
      configuredModel: modelMap['grok-build-acp'],
    },
  ]
}

function findMatchingOptionId(
  options: readonly unknown[],
  matchers: readonly string[],
): string | undefined {
  const lowered = matchers.map((m) => m.toLowerCase())
  for (const item of options) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const candidateId =
      typeof rec.modelId === 'string'
        ? rec.modelId
        : typeof rec.id === 'string'
          ? rec.id
          : typeof rec.value === 'string'
            ? rec.value
            : ''
    const candidateName = typeof rec.name === 'string' ? rec.name : ''
    const haystack = `${candidateId} ${candidateName}`.toLowerCase()
    if (lowered.some((m) => haystack.includes(m)) && candidateId) {
      return candidateId
    }
  }
  return undefined
}

async function runBuiltinAcpProcess(request: {
  readonly engine: Exclude<AcpPresetEngine, 'custom'>
  readonly mode: AcpCodeAgentMode
  readonly cwd: string
  readonly prompt: string
  readonly modelSpec?: AcpEngineModelSpec
  readonly timeoutMs: number
  readonly signal?: AbortSignal
  readonly onEvent?: (line: string) => void
}): Promise<{
  readonly text: string
  readonly durationMs: number
  readonly stopReason: string
  readonly error?: string
}> {
  const startedAt = Date.now()
  const scrubbedEnv = buildScrubbedAcpEnv()

  // Fallback for `codex exec --json` when codex-acp binary is absent
  if (request.engine === 'codex-acp' && !resolveCliBinary('codex-acp')) {
    const codexBin = resolveCliBinary('codex')
    if (!codexBin) {
      throw new Error('Neither codex-acp nor codex CLI is available on PATH')
    }
    const sandbox = request.mode === 'readonly' ? 'read-only' : 'workspace-write'
    const modelArgs = request.modelSpec?.model ? ['-m', request.modelSpec.model] : []
    const effortArgs = request.modelSpec?.codexExecArgs
      ? [...request.modelSpec.codexExecArgs]
      : request.modelSpec?.reasoningEffort
        ? ['-c', `model_reasoning_effort="${request.modelSpec.reasoningEffort}"`]
        : []

    return new Promise((resolve, reject) => {
      const args = [
        'exec',
        '--json',
        '--sandbox',
        sandbox,
        '-C',
        request.cwd,
        ...modelArgs,
        ...effortArgs,
        request.prompt,
      ]
      const child = spawn(codexBin, args, {
        cwd: request.cwd,
        env: scrubbedEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const chunks: string[] = []
      const errChunks: string[] = []
      const timer = setTimeout(() => child.kill('SIGTERM'), request.timeoutMs)
      timer.unref?.()
      request.signal?.addEventListener('abort', () => child.kill('SIGTERM'), { once: true })

      const rl = createInterface({ input: child.stdout })
      rl.on('line', (line) => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>
          if (parsed.type === 'item.completed' && parsed.item && typeof parsed.item === 'object') {
            const item = parsed.item as Record<string, unknown>
            if (typeof item.text === 'string') {
              chunks.push(item.text)
              request.onEvent?.(redactReleaseText(item.text))
            }
          } else if (typeof parsed.text === 'string') {
            chunks.push(parsed.text)
            request.onEvent?.(redactReleaseText(parsed.text))
          }
        } catch {
          if (line.trim()) chunks.push(line)
        }
      })
      child.stderr.on('data', (d: Buffer | string) => {
        errChunks.push(typeof d === 'string' ? d : d.toString('utf8'))
      })
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        const text = redactReleaseText(chunks.join('\n').trim())
        resolve({
          text,
          durationMs: Date.now() - startedAt,
          stopReason: code === 0 ? 'completed' : 'error',
          ...(code !== 0 ? { error: redactReleaseText(errChunks.join('')) || `Exited with ${code}` } : {}),
        })
      })
    })
  }

  // Standard ACP JSON-RPC over stdio (agy acp / grok agent stdio / codex-acp / gemini --acp)
  let command = ''
  let args: string[] = []
  if (request.engine === 'antigravity-acp') {
    command = resolveCliBinary('agy') ?? 'agy'
    args = request.mode === 'readonly' ? ['acp', '--sandbox'] : ['acp']
  } else if (request.engine === 'grok-build-acp') {
    command = resolveCliBinary('grok') ?? 'grok'
    args = ['agent', 'stdio']
  } else if (request.engine === 'gemini-acp') {
    command = resolveCliBinary('gemini') ?? 'gemini'
    args = [
      '--acp',
      '--approval-mode',
      request.mode === 'readonly' ? 'plan' : 'auto_edit',
      ...(request.modelSpec?.model ? ['-m', request.modelSpec.model] : []),
    ]
  } else {
    command = resolveCliBinary('codex-acp') ?? 'codex-acp'
    args = []
  }

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: request.cwd,
      env: scrubbedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let nextId = 1
    let sessionId: string | undefined
    const pending = new Map<
      number,
      { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
    >()
    const textParts: string[] = []
    const errChunks: string[] = []

    const send = (payload: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    }

    const sendReq = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((res, rej) => {
        const id = nextId++
        pending.set(id, { resolve: res, reject: rej })
        send({ jsonrpc: '2.0', id, method, params })
      })

    const timer = setTimeout(() => {
      if (sessionId) {
        try {
          send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
        } catch {
          // ignore
        }
      }
      child.kill('SIGTERM')
      for (const p of pending.values()) p.reject(new Error(`ACP timed out after ${request.timeoutMs}ms`))
      pending.clear()
    }, request.timeoutMs)
    timer.unref?.()

    request.signal?.addEventListener('abort', () => child.kill('SIGTERM'), { once: true })

    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      if (typeof msg.id === 'number' && ('result' in msg || 'error' in msg)) {
        const waiter = pending.get(msg.id)
        if (!waiter) return
        pending.delete(msg.id)
        if (msg.error && typeof msg.error === 'object') {
          waiter.reject(new Error(String((msg.error as Record<string, unknown>).message ?? JSON.stringify(msg.error))))
        } else {
          waiter.resolve((msg.result ?? {}) as Record<string, unknown>)
        }
        return
      }
      if (msg.method === 'session/update' && msg.params && typeof msg.params === 'object') {
        const update = ((msg.params as Record<string, unknown>).update ?? msg.params) as Record<string, unknown>
        const content = update.content as Record<string, unknown> | string | undefined
        const chunk =
          typeof content === 'string'
            ? content
            : content && typeof content === 'object' && typeof content.text === 'string'
              ? content.text
              : typeof update.text === 'string'
                ? update.text
                : ''
        if (chunk) {
          textParts.push(chunk)
          request.onEvent?.(redactReleaseText(chunk))
        }
      }
      if (msg.id !== undefined && msg.method === 'session/request_permission') {
        const params = (msg.params ?? {}) as Record<string, unknown>
        const opts = Array.isArray(params.options) ? (params.options as Array<Record<string, unknown>>) : []
        const targetKind = request.mode === 'readonly' ? 'reject_once' : 'allow_once'
        const opt = opts.find((o) => o.kind === targetKind)
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: opt?.optionId
            ? { outcome: { outcome: 'selected', optionId: opt.optionId } }
            : { outcome: { outcome: 'cancelled' } },
        })
      }
    })

    child.stderr.on('data', (d: Buffer | string) => {
      errChunks.push(typeof d === 'string' ? d : d.toString('utf8'))
    })

    const runHandshake = async () => {
      try {
        await sendReq('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: '@ai-workspace-lab/dsh-release-orchestrator', version: '0.1.0' },
        })
        const sessionRes = await sendReq('session/new', { cwd: request.cwd, mcpServers: [] })
        sessionId = typeof sessionRes.sessionId === 'string' ? sessionRes.sessionId : undefined
        if (!sessionId) throw new Error('ACP session/new returned no sessionId')

        // Apply Model Map selection (`GPT 6.1 terra light`, `Grok 4.7`, `Gemini 4 Hydrogen low`) when advertised
        if (request.modelSpec) {
          const modelsObj = sessionRes.models as { availableModels?: unknown[] } | undefined
          if (modelsObj && Array.isArray(modelsObj.availableModels)) {
            const matchedModelId = findMatchingOptionId(modelsObj.availableModels, [
              request.modelSpec.model,
              ...(request.modelSpec.acpModelMatchers ?? []),
            ])
            if (matchedModelId) {
              await sendReq('session/set_model', { sessionId, modelId: matchedModelId }).catch(() => undefined)
            }
          }
          if (request.modelSpec.reasoningEffort && Array.isArray(sessionRes.configOptions)) {
            for (const cfg of sessionRes.configOptions as Array<Record<string, unknown>>) {
              if (cfg.category === 'thought_level' && typeof cfg.id === 'string' && Array.isArray(cfg.options)) {
                const matchedLevel = findMatchingOptionId(cfg.options, [
                  request.modelSpec.reasoningEffort,
                  ...(request.modelSpec.acpReasoningMatchers ?? []),
                ])
                if (matchedLevel) {
                  await sendReq('session/set_config_option', {
                    sessionId,
                    configId: cfg.id,
                    value: matchedLevel,
                  }).catch(() => undefined)
                }
              }
            }
          }
        }

        const promptRes = await sendReq('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: request.prompt }],
        })
        if (textParts.length === 0 && typeof promptRes.text === 'string') {
          textParts.push(promptRes.text)
        }
        child.stdin.end()
        clearTimeout(timer)
        resolve({
          text: redactReleaseText(textParts.join('')),
          durationMs: Date.now() - startedAt,
          stopReason: 'completed',
        })
      } catch (err) {
        clearTimeout(timer)
        child.kill('SIGTERM')
        reject(new Error(redactReleaseText(err instanceof Error ? err.message : String(err))))
      }
    }

    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })

    void runHandshake()
  })
}

async function runWithIsolatedWorktree(
  repoDir: string,
  baseRef: string,
  checks: readonly string[],
  keepWorktree: boolean,
  runner: (worktreePath: string) => Promise<{ text: string; stopReason: string; error?: string }>,
): Promise<{
  readonly branch: string
  readonly diffStat: string
  readonly changedFiles: string[]
  readonly allChecksPassed: boolean
  readonly text: string
  readonly stopReason: string
  readonly error?: string
}> {
  const { stdout: topOut } = await execFileAsync('git', ['-C', repoDir, 'rev-parse', '--show-toplevel'])
  const repoRoot = topOut.trim()
  const branch = `acp-rel-repair/${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`
  const worktreeBase = mkdtempSync(path.join(os.tmpdir(), 'dsh-rel-acp-wt-'))
  const worktreePath = path.join(worktreeBase, 'tree')

  await execFileAsync('git', ['-C', repoRoot, 'worktree', 'add', '-b', branch, worktreePath, baseRef])

  try {
    const runOutcome = await runner(worktreePath)
    const { stdout: statOut } = await execFileAsync('git', ['-C', worktreePath, 'diff', '--stat'])
    const { stdout: namesOut } = await execFileAsync('git', ['-C', worktreePath, 'diff', '--name-only'])
    const changedFiles = namesOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)

    let allChecksPassed = true
    const scrubbedEnv = buildScrubbedAcpEnv()
    for (const cmd of checks) {
      try {
        await execFileAsync('sh', ['-lc', cmd], { cwd: worktreePath, env: scrubbedEnv, timeout: 180_000 })
      } catch {
        allChecksPassed = false
        break
      }
    }

    return {
      branch,
      diffStat: redactReleaseText(statOut.trim()),
      changedFiles,
      allChecksPassed,
      text: runOutcome.text,
      stopReason: runOutcome.stopReason,
      ...(runOutcome.error ? { error: runOutcome.error } : {}),
    }
  } finally {
    if (!keepWorktree) {
      await execFileAsync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', worktreePath]).catch(() => undefined)
      await execFileAsync('git', ['-C', repoRoot, 'branch', '-D', branch]).catch(() => undefined)
      rmSync(worktreeBase, { recursive: true, force: true })
    }
  }
}

const CORDIS_ORIGINAL_SYMBOL = Symbol.for('cordis.original')

export function unwrapCordisProxy<T>(value: T): T {
  let current: unknown = value
  for (let i = 0; i < 4 && current && typeof current === 'object'; i += 1) {
    const next = Reflect.get(current, CORDIS_ORIGINAL_SYMBOL)
    if (!next || next === current || typeof next !== 'object') {
      break
    }
    current = next
  }
  return current as T
}

function isProxyPrivateReceiverError(err: unknown): boolean {
  if (!(err instanceof TypeError)) return false
  return /Receiver must be an instance of|Cannot read private member|Cannot write private member|private method/i.test(
    err.message,
  )
}

export class AcpCodeAgentBridge {
  #externalAcp?: ExternalSubagentAcpServiceLike
  readonly #fallbackRunner: AcpFallbackRunner

  constructor(options: {
    readonly externalAcp?: ExternalSubagentAcpServiceLike
    readonly fallbackRunner?: AcpFallbackRunner
  } = {}) {
    this.#externalAcp = options.externalAcp ? unwrapCordisProxy(options.externalAcp) : undefined
    this.#fallbackRunner = options.fallbackRunner ?? {
      detectClis: () => detectBuiltinAcpClis(),
      run: (req) => runBuiltinAcpProcess(req),
    }
  }

  setExternalAcpService(service?: ExternalSubagentAcpServiceLike): void {
    this.#externalAcp = service ? unwrapCordisProxy(service) : undefined
  }

  async getStatus(policy?: AcpAgentPolicy): Promise<AcpStatusResponse> {
    const modelMap = policy?.modelMap ?? DEFAULT_ACP_BUILD_TEST_MODEL_MAP
    const taskModelMap = policy?.taskModelMap ?? DEFAULT_ACP_TASK_MODEL_MAP

    if (this.#externalAcp) {
      try {
        const ext = await this.#externalAcp.getStatus()
        return {
          source: 'dsh-subagent-acp',
          engines: ext.engines,
          modes: ext.modes,
          clis: ext.clis.map((cli) => ({
            ...cli,
            configuredModel: modelMap[cli.engine],
          })),
          ...(ext.recommendedEngine ? { recommendedEngine: ext.recommendedEngine } : {}),
          modelMap,
          taskModelMap,
        }
      } catch (err) {
        if (!isProxyPrivateReceiverError(err)) {
          throw err
        }
      }
    }

    const clis = await this.#fallbackRunner.detectClis()
    const enriched = clis.map((cli) => ({
      ...cli,
      configuredModel: modelMap[cli.engine],
    }))
    const recommended =
      AUTO_PRIORITY.map((eng) => enriched.find((c) => c.engine === eng && c.available))
        .find(Boolean)?.engine

    return {
      source: 'builtin-fallback',
      engines: ['antigravity-acp', 'codex-acp', 'grok-build-acp', 'gemini-acp', 'custom'],
      modes: ['readonly', 'worktree_repair'],
      clis: enriched,
      ...(recommended ? { recommendedEngine: recommended } : {}),
      modelMap,
      taskModelMap,
    }
  }

  resolveModelSpec(
    engine: Exclude<AcpPresetEngine, 'custom'>,
    taskKind: AcpTaskKind,
    policy?: AcpAgentPolicy,
    explicitModel?: string,
    explicitEffort?: ReasoningEffort,
  ): AcpEngineModelSpec {
    const modelMap = policy?.modelMap ?? DEFAULT_ACP_BUILD_TEST_MODEL_MAP
    const taskSpec = (policy?.taskModelMap ?? DEFAULT_ACP_TASK_MODEL_MAP)[taskKind]
    const baseSpec = modelMap[engine]

    const resolvedModel =
      explicitModel?.trim()
      || (taskSpec?.engine === engine && taskSpec.model ? taskSpec.model : undefined)
      || baseSpec.model
    const resolvedEffort =
      explicitEffort
      ?? (taskSpec?.engine === engine ? taskSpec.reasoningEffort : undefined)
      ?? baseSpec.reasoningEffort

    return {
      ...baseSpec,
      model: resolvedModel,
      ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
      ...(engine === 'codex-acp' && resolvedEffort
        ? { codexExecArgs: ['-c', `model_reasoning_effort="${resolvedEffort}"`] }
        : {}),
    }
  }

  async #resolveEngine(
    requested: AcpCodeAgentEngine | undefined,
    taskKind: AcpTaskKind,
    policy?: AcpAgentPolicy,
  ): Promise<Exclude<AcpPresetEngine, 'custom'>> {
    const taskRoute = (policy?.taskModelMap ?? DEFAULT_ACP_TASK_MODEL_MAP)[taskKind]
    const candidate =
      requested && requested !== 'auto'
        ? requested
        : policy?.preferredEngine && policy.preferredEngine !== 'auto'
          ? policy.preferredEngine
          : taskRoute?.engine && taskRoute.engine !== 'auto'
            ? taskRoute.engine
            : 'auto'

    assertNotClaudeCode(candidate)
    if (candidate !== 'auto' && candidate !== 'custom') {
      return candidate
    }

    const status = await this.getStatus(policy)
    const rec = status.recommendedEngine
    if (rec && rec !== 'auto' && rec !== 'custom') {
      return rec as Exclude<AcpPresetEngine, 'custom'>
    }
    return 'codex-acp'
  }

  async dispatch(request: AcpBridgeDispatchRequest): Promise<AcpDispatchRecord> {
    const dispatchId = `acp-${randomUUID().slice(0, 8)}`
    const startedAtMs = Date.now()
    const startedAt = new Date(startedAtMs).toISOString()
    const engineRequested = request.engine ?? request.policy?.preferredEngine ?? 'auto'
    const engineResolved = await this.#resolveEngine(
      request.engine,
      request.taskKind,
      request.policy,
    )
    const taskRoute = (request.policy?.taskModelMap ?? DEFAULT_ACP_TASK_MODEL_MAP)[request.taskKind]
    const mode: AcpCodeAgentMode = request.mode ?? taskRoute?.mode ?? 'readonly'

    if (mode === 'worktree_repair' && request.policy?.allowWorktreeRepair === false) {
      throw new Error('ACP worktree_repair mode is disabled by project acpPolicy')
    }

    const modelSpec = this.resolveModelSpec(
      engineResolved,
      request.taskKind,
      request.policy,
      request.model,
      request.reasoningEffort,
    )

    const scrubbedPrompt = redactReleaseText(request.prompt)
    const timeoutMs = request.policy?.timeoutMs ?? 300_000

    request.onLog?.(
      'info',
      `Dispatching ACP [${engineResolved}] (model=${modelSpec.model}${modelSpec.reasoningEffort ? `, reasoning=${modelSpec.reasoningEffort}` : ''}, mode=${mode}, task=${request.taskKind})`,
    )

    try {
      if (this.#externalAcp) {
        try {
          if (mode === 'worktree_repair') {
            if (!existsSync(path.join(request.cwd, '.git'))) {
              throw new Error(`worktree_repair requires a git repository at ${request.cwd}`)
            }
            const res = await this.#externalAcp.runWorktreeRepair({
              engine: engineResolved,
              prompt: scrubbedPrompt,
              repoDir: request.cwd,
              baseRef: request.baseRef ?? 'main',
              model: modelSpec.model,
              ...(engineResolved === 'codex-acp' && modelSpec.codexExecArgs
                ? { args: modelSpec.codexExecArgs }
                : {}),
              checks: request.checks ?? request.policy?.verificationChecks ?? [],
              keepWorktree: request.keepWorktree,
              timeoutMs,
              signal: request.signal,
              onEvent: (ev) => {
                if (ev.text?.trim()) request.onLog?.('info', redactReleaseText(ev.text))
              },
            })

            return {
              dispatchId,
              ...(request.stageId ? { stageId: request.stageId } : {}),
              ...(request.platform ? { platform: request.platform } : {}),
              taskKind: request.taskKind,
              engineRequested,
              engineResolved,
              mode,
              modelRequested: modelSpec.model,
              ...(modelSpec.reasoningEffort ? { reasoningEffortRequested: modelSpec.reasoningEffort } : {}),
              status: res.run.stopReason === 'error' ? 'failed' : 'succeeded',
              startedAt,
              finishedAt: new Date().toISOString(),
              durationMs: Date.now() - startedAtMs,
              summary: redactReleaseText(res.run.text || 'ACP worktree_repair completed'),
              worktreeBranch: res.branch,
              diffStat: redactReleaseText(res.diffStat),
              changedFiles: res.changedFiles,
              allChecksPassed: res.allChecksPassed,
              ...(res.run.error ? { error: redactReleaseText(res.run.error) } : {}),
            }
          }

          const res = await this.#externalAcp.runReadonly({
            engine: engineResolved,
            prompt: scrubbedPrompt,
            cwd: request.cwd,
            model: modelSpec.model,
            ...(engineResolved === 'codex-acp' && modelSpec.codexExecArgs
              ? { args: modelSpec.codexExecArgs }
              : {}),
            timeoutMs,
            signal: request.signal,
            onEvent: (ev) => {
              if (ev.text?.trim()) request.onLog?.('info', redactReleaseText(ev.text))
            },
          })

          return {
            dispatchId,
            ...(request.stageId ? { stageId: request.stageId } : {}),
            ...(request.platform ? { platform: request.platform } : {}),
            taskKind: request.taskKind,
            engineRequested,
            engineResolved,
            mode,
            modelRequested: modelSpec.model,
            ...(modelSpec.reasoningEffort ? { reasoningEffortRequested: modelSpec.reasoningEffort } : {}),
            status: res.stopReason === 'error' ? 'failed' : 'succeeded',
            startedAt,
            finishedAt: new Date().toISOString(),
            durationMs: Date.now() - startedAtMs,
            summary: redactReleaseText(res.text || 'ACP readonly task completed'),
            ...(res.error ? { error: redactReleaseText(res.error) } : {}),
          }
        } catch (extErr) {
          if (!isProxyPrivateReceiverError(extErr)) {
            throw extErr
          }
          request.onLog?.(
            'warn',
            'External dsh-subagent-acp proxy rejected #private receiver; falling back to built-in ACP runner.',
          )
        }
      }

      // Built-in fallback path (works standalone without dsh-subagent-acp)
      if (mode === 'worktree_repair') {
        const wtRes = await runWithIsolatedWorktree(
          request.cwd,
          request.baseRef ?? 'main',
          request.checks ?? request.policy?.verificationChecks ?? [],
          Boolean(request.keepWorktree),
          (wtPath) =>
            this.#fallbackRunner.run({
              engine: engineResolved,
              mode,
              cwd: wtPath,
              prompt: scrubbedPrompt,
              modelSpec,
              timeoutMs,
              signal: request.signal,
              onEvent: (line) => request.onLog?.('info', line),
            }),
        )

        return {
          dispatchId,
          ...(request.stageId ? { stageId: request.stageId } : {}),
          ...(request.platform ? { platform: request.platform } : {}),
          taskKind: request.taskKind,
          engineRequested,
          engineResolved,
          mode,
          modelRequested: modelSpec.model,
          ...(modelSpec.reasoningEffort ? { reasoningEffortRequested: modelSpec.reasoningEffort } : {}),
          status: wtRes.stopReason === 'error' ? 'failed' : 'succeeded',
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAtMs,
          summary: redactReleaseText(wtRes.text || 'ACP worktree_repair completed'),
          worktreeBranch: wtRes.branch,
          diffStat: wtRes.diffStat,
          changedFiles: wtRes.changedFiles,
          allChecksPassed: wtRes.allChecksPassed,
          ...(wtRes.error ? { error: redactReleaseText(wtRes.error) } : {}),
        }
      }

      const runRes = await this.#fallbackRunner.run({
        engine: engineResolved,
        mode,
        cwd: request.cwd,
        prompt: scrubbedPrompt,
        modelSpec,
        timeoutMs,
        signal: request.signal,
        onEvent: (line) => request.onLog?.('info', line),
      })

      return {
        dispatchId,
        ...(request.stageId ? { stageId: request.stageId } : {}),
        ...(request.platform ? { platform: request.platform } : {}),
        taskKind: request.taskKind,
        engineRequested,
        engineResolved,
        mode,
        modelRequested: modelSpec.model,
        ...(modelSpec.reasoningEffort ? { reasoningEffortRequested: modelSpec.reasoningEffort } : {}),
        status: runRes.stopReason === 'error' ? 'failed' : 'succeeded',
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAtMs,
        summary: redactReleaseText(runRes.text || 'ACP readonly task completed'),
        ...(runRes.error ? { error: redactReleaseText(runRes.error) } : {}),
      }
    } catch (err) {
      const msg = redactReleaseText(err instanceof Error ? err.message : String(err))
      request.onLog?.('error', `ACP dispatch failed: ${msg}`)
      return {
        dispatchId,
        ...(request.stageId ? { stageId: request.stageId } : {}),
        ...(request.platform ? { platform: request.platform } : {}),
        taskKind: request.taskKind,
        engineRequested,
        engineResolved,
        mode,
        modelRequested: modelSpec.model,
        ...(modelSpec.reasoningEffort ? { reasoningEffortRequested: modelSpec.reasoningEffort } : {}),
        status: 'failed',
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAtMs,
        summary: `ACP dispatch failed: ${msg}`,
        error: msg,
      }
    }
  }
}
