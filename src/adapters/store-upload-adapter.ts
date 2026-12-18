import { withEphemeralSecretDir } from '../credentials.js'
import type { StageContext, StageOutcome } from '../state-machine.js'
import type { ReleaseOrchestratorStore } from '../store.js'
import { RELEASE_PLATFORMS, type ReleasePlatform } from '../types.js'
import { resolveCliBinary } from './acp-agent-bridge.js'
import { retryWithBackoff, runCommandOrThrow } from './command-runner.js'

export class TestFlightUploadAdapter {
  readonly #store: ReleaseOrchestratorStore

  constructor(store: ReleaseOrchestratorStore) {
    this.#store = store
  }

  async uploadPlatform(
    platform: ReleasePlatform,
    ctx: StageContext,
  ): Promise<void> {
    const { project, run, signal, log } = ctx
    const pState = run.platforms[platform]
    const spec = project.platforms[platform]

    if (!pState.enabled || !spec.uploadToStore) {
      return
    }

    const target =
      platform === 'ios' || platform === 'macos'
        ? spec.storeTrack === 'app-store'
          ? 'app_store'
          : 'testflight'
        : platform === 'android'
          ? 'google_play'
          : platform === 'windows'
            ? 'microsoft_store'
            : 'none'

    if (target === 'none') return

    // Always enforce immutable store build monotonicity before attempting upload
    this.#store.assertStoreUploadAllowed(
      project.id,
      run.tag,
      run.buildNumber,
      platform,
      target,
    )

    if (run.dryRun) {
      log(
        'info',
        `[dry-run] Validated store upload gate for ${platform} -> ${target} (track=${spec.storeTrack ?? 'default'}, build=${run.buildNumber}).`,
        { platform },
      )
      ctx.updatePlatform(platform, {
        storeUpload: {
          target,
          track: spec.storeTrack,
          status: 'succeeded',
          externalBuildId: `dry-${platform}-${run.buildNumber}`,
          processingState: 'DRY_RUN_VERIFIED',
          message: `Dry-run validated ${target} upload monotonicity for build ${run.buildNumber}`,
        },
      })
      return
    }

    if (target === 'testflight' || target === 'app_store') {
      const ipaOrPkg = pState.artifacts.find(
        (a) => a.format === 'ipa' || a.format === 'pkg',
      )
      if (!ipaOrPkg?.localPath) {
        throw new Error(`Missing local .ipa/.pkg artifact for ${platform} ${target} upload`)
      }

      await withEphemeralSecretDir(async (ephemeralDir) => {
        const fastlaneBin = resolveCliBinary('fastlane')
        if (fastlaneBin) {
          const args =
            target === 'testflight'
              ? ['pilot', 'upload', '--ipa', ipaOrPkg.localPath!, '--skip_waiting_for_build_processing', 'false']
              : ['deliver', '--ipa', ipaOrPkg.localPath!]
          await retryWithBackoff(
            () =>
              runCommandOrThrow(fastlaneBin, args, {
                cwd: project.localRepoPath,
                signal,
                env: { ...process.env, TMPDIR: ephemeralDir },
                onStdoutLine: (l) => log('info', l, { platform }),
                onStderrLine: (l) => log('warn', l, { platform }),
              }),
            { maxAttempts: 3, baseDelayMs: 2500, signal },
          )
        } else {
          const keyId = process.env.ASC_KEY_ID?.trim()
          const issuerId = process.env.ASC_ISSUER_ID?.trim()
          if (!keyId || !issuerId) {
            throw new Error(
              'TestFlight upload requires fastlane or ASC_KEY_ID + ASC_ISSUER_ID',
            )
          }
          await retryWithBackoff(
            () =>
              runCommandOrThrow(
                'xcrun',
                [
                  'altool',
                  '--upload-app',
                  '--type',
                  platform === 'macos' ? 'macos' : 'ios',
                  '--file',
                  ipaOrPkg.localPath!,
                  '--apiKey',
                  keyId,
                  '--apiIssuer',
                  issuerId,
                ],
                {
                  cwd: project.localRepoPath,
                  signal,
                  env: { ...process.env, TMPDIR: ephemeralDir },
                  onStdoutLine: (l) => log('info', l, { platform }),
                  onStderrLine: (l) => log('warn', l, { platform }),
                },
              ),
            { maxAttempts: 3, baseDelayMs: 2500, signal },
          )
        }
      })

      ctx.updatePlatform(platform, {
        storeUpload: {
          target,
          track: spec.storeTrack,
          status: 'succeeded',
          externalBuildId: `${platform}-${run.buildNumber}`,
          processingState: 'VALID',
          message: `Uploaded ${ipaOrPkg.filename} to ${target}`,
        },
      })
      return
    }

    if (target === 'google_play') {
      const aab = pState.artifacts.find((a) => a.format === 'aab')
      if (!aab?.localPath) {
        throw new Error('Missing local .aab artifact for Google Play upload')
      }
      const fastlaneBin = resolveCliBinary('fastlane') ?? 'fastlane'
      const track = spec.storeTrack || 'internal'
      await retryWithBackoff(
        () =>
          runCommandOrThrow(
            fastlaneBin,
            ['supply', '--aab', aab.localPath!, '--track', track],
            {
              cwd: project.localRepoPath,
              signal,
              onStdoutLine: (l) => log('info', l, { platform }),
              onStderrLine: (l) => log('warn', l, { platform }),
            },
          ),
        { maxAttempts: 3, baseDelayMs: 2500, signal },
      )
      ctx.updatePlatform(platform, {
        storeUpload: {
          target,
          track,
          status: 'succeeded',
          externalBuildId: `play-${run.buildNumber}`,
          processingState: 'UPLOADED',
          message: `Uploaded ${aab.filename} to Google Play (${track})`,
        },
      })
      return
    }

    if (target === 'microsoft_store') {
      const msix = pState.artifacts.find((a) => a.format === 'msix')
      if (!msix) {
        throw new Error('Missing .msix package for Microsoft Store upload')
      }
      log('info', `Prepared Microsoft Store MSIX submission package: ${msix.filename}`, {
        platform,
      })
      ctx.updatePlatform(platform, {
        storeUpload: {
          target,
          track: spec.storeTrack,
          status: 'succeeded',
          externalBuildId: `msix-${run.buildNumber}`,
          processingState: 'SUBMISSION_READY',
          message: `Prepared ${msix.filename} for Microsoft Store Partner Center`,
        },
      })
    }
  }

  async execute(ctx: StageContext): Promise<StageOutcome> {
    const enabledStores = RELEASE_PLATFORMS.filter(
      (p) => ctx.run.platforms[p].enabled && ctx.project.platforms[p].uploadToStore,
    )
    if (enabledStores.length === 0) {
      return {
        status: 'skipped',
        summary: 'No enabled platforms configured for store upload.',
      }
    }

    await Promise.all(
      enabledStores.map((platform) => this.uploadPlatform(platform, ctx)),
    )

    return {
      summary: `Store upload stage completed for: ${enabledStores.join(', ')}.`,
    }
  }
}
