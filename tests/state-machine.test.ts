import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ReleaseStateMachine,
  type CredentialProbeLike,
  type ReleaseStageExecutor,
  type StageContext,
  type StageOutcome,
} from '../src/state-machine.js'
import { ImmutableReleaseError, ReleaseOrchestratorStore } from '../src/store.js'
import {
  RELEASE_PLATFORMS,
  RELEASE_STAGES,
  assertSupportedPlatforms,
  type CredentialsReadiness,
  type PreflightInput,
  type PreflightReport,
  type ReleasePlatform,
  type ReleaseProjectConfig,
  type ReleaseStageId,
} from '../src/types.js'

const MOCK_READINESS: CredentialsReadiness = {
  appleCert: true,
  ascApiKey: true,
  googlePlayKey: true,
  windowsCert: true,
  vault: true,
  github: true,
  checkedAt: '2026-12-14T00:00:00.000Z',
  details: {
    appleCert: { ready: true, source: 'keychain' },
    ascApiKey: { ready: true, source: 'file' },
    googlePlayKey: { ready: true, source: 'file' },
    windowsCert: { ready: true, source: 'file' },
    vault: { ready: true, source: 'vault' },
    github: { ready: true, source: 'gh_cli' },
  },
}

const fakeCredProbe: CredentialProbeLike = {
  async probeAll() {
    return MOCK_READINESS
  },
}

function createMockExecutor(options?: {
  failStage?: ReleaseStageId
  failPlatformOnce?: ReleasePlatform
}): ReleaseStageExecutor & { executedStages: string[]; builtPlatforms: string[] } {
  const executedStages: string[] = []
  const builtPlatforms: string[] = []
  let failedOnce = false

  return {
    executedStages,
    builtPlatforms,
    async runPreflight(project: ReleaseProjectConfig, input: PreflightInput): Promise<PreflightReport> {
      return {
        projectId: project.id,
        version: input.version ?? '1.1.5',
        buildNumber: input.buildNumber ?? 24,
        tag: input.tag ?? 'v1.1.5',
        passed: true,
        blockersCount: 0,
        warningsCount: 0,
        credentialsReady: MOCK_READINESS,
        items: [],
        checkedAt: new Date().toISOString(),
      }
    },
    async executeStage(stageId: ReleaseStageId, ctx: StageContext): Promise<StageOutcome> {
      executedStages.push(stageId)
      if (options?.failStage === stageId) {
        throw new Error(`Simulated failure at ${stageId}`)
      }

      if (stageId === 'build_and_sign') {
        const targets = RELEASE_PLATFORMS.filter((p) => {
          if (!ctx.run.platforms[p].enabled) return false
          if (ctx.retryPlatforms && !ctx.retryPlatforms.has(p)) return false
          return true
        })

        for (const p of targets) {
          builtPlatforms.push(p)
          if (options?.failPlatformOnce === p && !failedOnce) {
            failedOnce = true
            ctx.updatePlatform(p, {
              status: 'failed',
              error: `Simulated build error on ${p} with token ghp_secret1234567890abcdef`,
            })
            throw new Error(`Build failed for platform ${p}`)
          }
          ctx.updatePlatform(p, {
            status: 'succeeded',
            artifacts: [
              {
                platform: p,
                arch: 'x64',
                format: p === 'ios' ? 'ipa' : 'zip',
                filename: `xconnect-${ctx.run.version}-${p}.${p === 'ios' ? 'ipa' : 'zip'}`,
                sha256: `sha256-${p}-${ctx.run.buildNumber}`.padEnd(64, '0'),
                sizeBytes: 1024,
                signed: true,
              },
            ],
          })
        }
      }

      if (stageId === 'store_upload') {
        for (const p of RELEASE_PLATFORMS) {
          if (!ctx.run.platforms[p].enabled) continue
          if (p === 'ios') {
            ctx.updatePlatform(p, {
              storeUpload: {
                target: 'testflight',
                track: 'testflight',
                status: 'succeeded',
                externalBuildId: `tf-${ctx.run.buildNumber}`,
              },
            })
          } else if (p === 'android') {
            ctx.updatePlatform(p, {
              storeUpload: {
                target: 'google_play',
                track: 'internal',
                status: 'succeeded',
                externalBuildId: `gp-${ctx.run.buildNumber}`,
              },
            })
          }
        }
      }

      return { summary: `${stageId} done` }
    },
    async runAcpAssist(_project, _run, input) {
      return {
        dispatchId: 'acp-test-1',
        stageId: input.stageId,
        platform: input.platform,
        taskKind: input.taskKind,
        engineRequested: input.engine ?? 'auto',
        engineResolved: 'grok-build-acp',
        mode: input.mode ?? 'readonly',
        modelRequested: 'grok-4.7',
        status: 'succeeded',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 12,
        summary: 'Diagnosed transient build failure.',
      }
    },
  }
}

describe('ReleaseStateMachine and Store', () => {
  let tempDir: string
  let store: ReleaseOrchestratorStore

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'dsh-rel-orch-test-'))
    store = new ReleaseOrchestratorStore({ dataDir: tempDir })
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('rejects HarmonyOS / OHOS platforms explicitly', () => {
    expect(() => assertSupportedPlatforms(['macos', 'harmonyos'])).toThrow(/excluded/i)
    expect(() => assertSupportedPlatforms(['ohos'])).toThrow(/excluded/i)
    expect(assertSupportedPlatforms(['macos', 'ios', 'android', 'windows', 'linux'])).toEqual([
      'macos',
      'ios',
      'android',
      'windows',
      'linux',
    ])
  })

  it('executes all 7 stages and 5 platforms cleanly', async () => {
    const executor = createMockExecutor()
    const sm = new ReleaseStateMachine(store, executor, fakeCredProbe)
    const run = await sm.createRun({
      projectId: 'xconnect',
      version: '1.1.5',
      buildNumber: 24,
      tag: 'v1.1.5',
    })

    expect(run.status).toBe('succeeded')
    expect(executor.executedStages).toEqual([...RELEASE_STAGES])
    expect(executor.builtPlatforms).toEqual([...RELEASE_PLATFORMS])
    for (const stage of RELEASE_STAGES) {
      expect(run.stages[stage].status).toBe('succeeded')
    }
    for (const platform of RELEASE_PLATFORMS) {
      expect(run.platforms[platform].status).toBe('succeeded')
      expect(run.platforms[platform].artifacts.length).toBe(1)
    }

    const { logs } = store.readLogs(run.runId, 0)
    expect(logs.length).toBeGreaterThan(0)
  })

  it('pauses on single-platform failure, redacts error logs, runs auto ACP RCA, and resumes only failed platform', async () => {
    const executor = createMockExecutor({ failPlatformOnce: 'windows' })
    const sm = new ReleaseStateMachine(store, executor, fakeCredProbe)

    const paused = await sm.createRun({
      projectId: 'xconnect',
      version: '1.1.5',
      buildNumber: 25,
      tag: 'v1.1.5-25',
    })

    expect(paused.status).toBe('paused_on_failure')
    expect(paused.currentStage).toBe('build_and_sign')
    expect(paused.stages.preflight.status).toBe('succeeded')
    expect(paused.stages.tag_and_freeze.status).toBe('succeeded')
    expect(paused.stages.build_and_sign.status).toBe('failed')
    expect(paused.platforms.macos.status).toBe('succeeded')
    expect(paused.platforms.windows.status).toBe('failed')
    expect(paused.platforms.windows.error).not.toContain('ghp_secret1234567890abcdef')
    expect(paused.acpDispatches.length).toBe(1)
    expect(paused.acpDispatches[0].engineResolved).toBe('grok-build-acp')

    // Clear recorded stage list and resume ONLY windows
    executor.executedStages.length = 0
    executor.builtPlatforms.length = 0

    const resumed = await sm.resumeRun(paused.runId, {
      retryPlatforms: ['windows'],
    })

    expect(resumed.status).toBe('succeeded')
    // Did NOT re-run preflight or tag_and_freeze
    expect(executor.executedStages).toEqual([
      'build_and_sign',
      'store_upload',
      'publish_artifacts',
      'sync_distribution_and_gitops',
      'verify_and_announce',
    ])
    // Only rebuilt windows
    expect(executor.builtPlatforms).toEqual(['windows'])
    expect(resumed.platforms.windows.status).toBe('succeeded')
    expect(resumed.platforms.macos.status).toBe('succeeded')
  })

  it('blocks silent overwrite of already-published store build or conflicting SHA256 in immutable ledger', async () => {
    const executor = createMockExecutor()
    const sm = new ReleaseStateMachine(store, executor, fakeCredProbe)

    const first = await sm.createRun({
      projectId: 'xconnect',
      version: '1.1.5',
      buildNumber: 24,
      tag: 'v1.1.5',
    })
    expect(first.status).toBe('succeeded')

    // Attempt to upload same buildNumber 24 again to TestFlight -> must fail immutable guard
    expect(() =>
      store.assertStoreUploadAllowed('xconnect', 'v1.1.5', 24, 'ios', 'testflight'),
    ).toThrow(ImmutableReleaseError)

    // Attempt to upload lower buildNumber 23 -> must fail monotonicity guard
    expect(() =>
      store.assertStoreUploadAllowed('xconnect', 'v1.1.6', 23, 'ios', 'testflight'),
    ).toThrow(ImmutableReleaseError)

    // Attempt to overwrite artifact SHA256 for same (xconnect, v1.1.5, 24)
    expect(() =>
      store.verifyAndRecordArtifact('xconnect', 'v1.1.5', 24, {
        platform: 'ios',
        arch: 'arm64',
        format: 'ipa',
        filename: 'xconnect-1.1.5-ios.ipa',
        sha256: 'different-sha'.padEnd(64, 'f'),
        sizeBytes: 2048,
        signed: true,
      }),
    ).toThrow(ImmutableReleaseError)
  })
})
