import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AcpCodeAgentBridge,
  type ExternalSubagentAcpServiceLike,
} from '../src/adapters/acp-agent-bridge.js'
import { DEFAULT_ACP_BUILD_TEST_MODEL_MAP } from '../src/presets.js'
import type { AcpEngineModelSpec } from '../src/types.js'

const execFileAsync = promisify(execFile)

describe('AcpCodeAgentBridge and Build/Test Model Map', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
    tempDirs.length = 0
  })

  it('resolves mandatory Build/Test Model Map for codex-acp, grok-build-acp, and antigravity-acp', () => {
    const bridge = new AcpCodeAgentBridge()

    const codexSpec = bridge.resolveModelSpec('codex-acp', 'build_and_test')
    expect(codexSpec.model).toBe('gpt-6.1-terra')
    expect(codexSpec.reasoningEffort).toBe('light')
    expect(codexSpec.codexExecArgs).toContain('model_reasoning_effort="light"')

    const grokSpec = bridge.resolveModelSpec('grok-build-acp', 'failure_diagnosis')
    expect(grokSpec.model).toBe('grok-4.7')
    expect(grokSpec.reasoningEffort).toBeUndefined()

    const agySpec = bridge.resolveModelSpec('antigravity-acp', 'preflight_audit')
    expect(agySpec.model).toBe('gemini-4-hydrogen')
    expect(agySpec.reasoningEffort).toBe('low')

    expect(DEFAULT_ACP_BUILD_TEST_MODEL_MAP['codex-acp'].displayName).toContain('GPT 6.1 terra')
    expect(DEFAULT_ACP_BUILD_TEST_MODEL_MAP['grok-build-acp'].displayName).toContain('Grok 4.7')
    expect(DEFAULT_ACP_BUILD_TEST_MODEL_MAP['antigravity-acp'].displayName).toContain('Gemini 4 Hydrogen')
  })

  it('delegates to soft-injected dsh-subagent-acp when available and redacts secrets', async () => {
    const calls: unknown[] = []
    const mockExternal: ExternalSubagentAcpServiceLike = {
      async getStatus() {
        return {
          engines: ['antigravity-acp', 'codex-acp', 'grok-build-acp', 'gemini-acp'],
          modes: ['readonly', 'worktree_repair'],
          recommendedEngine: 'codex-acp',
          clis: [
            {
              engine: 'codex-acp',
              command: 'codex',
              available: true,
              transport: 'codex-exec-json',
            },
          ],
        }
      },
      async runReadonly(req) {
        calls.push(req)
        return {
          engine: req.engine,
          text: 'Audit passed; leaked token ghp_1234567890abcdef123456 should be redacted',
          durationMs: 25,
          stopReason: 'completed',
        }
      },
      async runWorktreeRepair() {
        throw new Error('unused')
      },
    }

    const bridge = new AcpCodeAgentBridge({ externalAcp: mockExternal })
    const status = await bridge.getStatus()
    expect(status.source).toBe('dsh-subagent-acp')
    expect(status.clis[0].configuredModel?.model).toBe('gpt-6.1-terra')

    const dispatch = await bridge.dispatch({
      taskKind: 'failure_diagnosis',
      engine: 'grok-build-acp',
      mode: 'readonly',
      cwd: '/tmp',
      prompt: 'Analyze failure with hvs.fakeVaultSecret123456',
    })

    expect(dispatch.status).toBe('succeeded')
    expect(dispatch.engineResolved).toBe('grok-build-acp')
    expect(dispatch.modelRequested).toBe('grok-4.7')
    expect(dispatch.summary).not.toContain('ghp_1234567890abcdef123456')
    expect(dispatch.summary).toContain('[REDACTED]')
    expect((calls[0] as { prompt: string }).prompt).not.toContain('hvs.fakeVaultSecret123456')
  })

  it('runs built-in worktree_repair inside isolated git worktree without dirtying main worktree', async () => {
    const repoDir = mkdtempSync(path.join(tmpdir(), 'dsh-rel-acp-repo-'))
    tempDirs.push(repoDir)

    await execFileAsync('git', ['init', '-b', 'main', repoDir])
    await execFileAsync('git', ['-C', repoDir, 'config', 'user.email', 'test@svc.plus'])
    await execFileAsync('git', ['-C', repoDir, 'config', 'user.name', 'Test User'])
    writeFileSync(path.join(repoDir, 'pubspec.yaml'), 'name: demo\nversion: 1.0.0+1\n')
    await execFileAsync('git', ['-C', repoDir, 'add', '.'])
    await execFileAsync('git', ['-C', repoDir, 'commit', '-m', 'init'])

    let capturedSpec: AcpEngineModelSpec | undefined
    const bridge = new AcpCodeAgentBridge({
      fallbackRunner: {
        async detectClis() {
          return [
            {
              engine: 'codex-acp',
              command: 'codex',
              available: true,
              transport: 'codex-exec-json',
            },
          ]
        },
        async run(req) {
          capturedSpec = req.modelSpec
          writeFileSync(path.join(req.cwd, 'pubspec.yaml'), 'name: demo\nversion: 1.0.1+2\n')
          return {
            text: 'Updated pubspec.yaml in isolated worktree',
            durationMs: 10,
            stopReason: 'completed',
          }
        },
      },
    })

    const dispatch = await bridge.dispatch({
      taskKind: 'build_and_test',
      engine: 'codex-acp',
      mode: 'worktree_repair',
      cwd: repoDir,
      baseRef: 'main',
      prompt: 'Bump version in pubspec.yaml',
      checks: ['grep -q "1.0.1+2" pubspec.yaml'],
    })

    expect(dispatch.status).toBe('succeeded')
    expect(dispatch.modelRequested).toBe('gpt-6.1-terra')
    expect(dispatch.reasoningEffortRequested).toBe('light')
    expect(capturedSpec?.codexExecArgs).toContain('model_reasoning_effort="light"')
    expect(dispatch.changedFiles).toEqual(['pubspec.yaml'])
    expect(dispatch.allChecksPassed).toBe(true)

    // Main repo worktree must remain untouched
    expect(readFileSync(path.join(repoDir, 'pubspec.yaml'), 'utf8')).toContain('1.0.0+1')
  })

  it('rejects Claude Code CLI explicitly', async () => {
    const bridge = new AcpCodeAgentBridge()
    await expect(
      bridge.dispatch({
        taskKind: 'preflight_audit',
        engine: 'claude-code-acp' as never,
        cwd: '/tmp',
        prompt: 'test',
      }),
    ).rejects.toThrow(/prohibited/i)
  })

  it('unwraps Cordis Proxy around #private externalAcp service and falls back on un-unwrappable Proxy', async () => {
    class PrivateFieldExternalAcp implements ExternalSubagentAcpServiceLike {
      readonly #engines = ['codex-acp', 'antigravity-acp']
      async getStatus() {
        return {
          engines: this.#engines,
          modes: ['readonly', 'worktree_repair'] as const,
          recommendedEngine: 'codex-acp',
          clis: [
            {
              engine: 'codex-acp' as const,
              command: 'codex',
              available: true,
              transport: 'codex-exec-json' as const,
            },
          ],
        }
      }
      async runReadonly() {
        throw new Error('unused')
      }
      async runWorktreeRepair() {
        throw new Error('unused')
      }
    }

    const real = new PrivateFieldExternalAcp()
    const cordisLikeProxy = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === Symbol.for('cordis.original')) return target
        return Reflect.get(target, prop, receiver)
      },
    })

    const bridgeUnwrapped = new AcpCodeAgentBridge({ externalAcp: cordisLikeProxy })
    const unwrappedStatus = await bridgeUnwrapped.getStatus()
    expect(unwrappedStatus.source).toBe('dsh-subagent-acp')

    const opaqueProxy = new Proxy(real, {
      get(target, prop, receiver) {
        return Reflect.get(target, prop, receiver)
      },
    })
    const bridgeFallback = new AcpCodeAgentBridge({
      externalAcp: opaqueProxy,
      fallbackRunner: {
        async detectClis() {
          return [
            {
              engine: 'codex-acp',
              command: 'codex',
              available: true,
              transport: 'codex-exec-json',
            },
          ]
        },
        async run() {
          throw new Error('unused')
        },
      },
    })
    const fallbackStatus = await bridgeFallback.getStatus()
    expect(fallbackStatus.source).toBe('builtin-fallback')
    expect(fallbackStatus.clis[0].configuredModel?.model).toBe('gpt-6.1-terra')
  })
})
