import type { StageContext, StageOutcome } from '../state-machine.js'
import { RELEASE_PLATFORMS, type ReleaseArtifact } from '../types.js'
import { retryWithBackoff, runCommandOrThrow } from './command-runner.js'

export interface ReleaseMatrixPayload {
  readonly schemaVersion: 1
  readonly product: string
  readonly version: string
  readonly buildNumber: number
  readonly tag: string
  readonly generatedAt: string
  readonly platforms: Record<
    string,
    readonly {
      readonly filename: string
      readonly arch: string
      readonly format: string
      readonly sha256: string
      readonly sizeBytes: number
      readonly r2Url: string
      readonly ossUrl: string
      readonly githubUrl?: string
    }[]
  >
}

export function buildReleaseMatrixPayload(ctx: StageContext): ReleaseMatrixPayload {
  const { project, run } = ctx
  const platforms: ReleaseMatrixPayload['platforms'] = {}
  const r2Base = project.mirrors.r2BaseUrl.replace(/\/+$/, '')
  const ossBase = project.mirrors.ossBaseUrl.replace(/\/+$/, '')

  for (const platform of RELEASE_PLATFORMS) {
    const pState = run.platforms[platform]
    if (!pState.enabled || pState.artifacts.length === 0) continue
    platforms[platform] = pState.artifacts.map((a) => ({
      filename: a.filename,
      arch: a.arch,
      format: a.format,
      sha256: a.sha256,
      sizeBytes: a.sizeBytes,
      r2Url: `${r2Base}/releases/${project.id}/${run.tag}/${a.filename}`,
      ossUrl: `${ossBase}/releases/${project.id}/${run.tag}/${a.filename}`,
      ...(a.downloadUrls?.github ? { githubUrl: a.downloadUrls.github } : {}),
    }))
  }

  return {
    schemaVersion: 1,
    product: project.id,
    version: run.version,
    buildNumber: run.buildNumber,
    tag: run.tag,
    generatedAt: new Date().toISOString(),
    platforms,
  }
}

export class ArtifactPublishAdapter {
  async execute(ctx: StageContext): Promise<StageOutcome> {
    const { project, run, signal, log } = ctx
    const matrix = buildReleaseMatrixPayload(ctx)
    const r2Base = project.mirrors.r2BaseUrl.replace(/\/+$/, '')
    const ossBase = project.mirrors.ossBaseUrl.replace(/\/+$/, '')

    if (run.dryRun) {
      for (const platform of RELEASE_PLATFORMS) {
        const pState = run.platforms[platform]
        if (!pState.enabled) continue
        const updatedArtifacts: ReleaseArtifact[] = pState.artifacts.map((a) => ({
          ...a,
          downloadUrls: {
            github: `https://github.com/${project.repoSlug}/releases/download/${run.tag}/${a.filename}`,
            r2: `${r2Base}/releases/${project.id}/${run.tag}/${a.filename}`,
            oss: `${ossBase}/releases/${project.id}/${run.tag}/${a.filename}`,
          },
        }))
        ctx.updatePlatform(platform, { artifacts: updatedArtifacts })
      }
      log(
        'info',
        `[dry-run] Generated release-matrix.json for ${Object.keys(matrix.platforms).length} platforms (${r2Base} & ${ossBase}).`,
      )
      return {
        summary: `[dry-run] Prepared GitHub Release & dual-region R2/OSS matrix (${Object.keys(matrix.platforms).length} platforms).`,
        metadata: { matrix },
      }
    }

    const localFiles: string[] = []
    for (const platform of RELEASE_PLATFORMS) {
      const pState = run.platforms[platform]
      if (!pState.enabled) continue
      for (const art of pState.artifacts) {
        if (art.localPath) localFiles.push(art.localPath)
      }
    }

    if (localFiles.length > 0) {
      await retryWithBackoff(
        () =>
          runCommandOrThrow(
            'gh',
            ['release', 'create', run.tag, '--repo', project.repoSlug, '--title', `${project.displayName} ${run.tag}`, ...localFiles],
            {
              cwd: project.localRepoPath,
              signal,
              timeoutMs: 120_000,
              onStdoutLine: (l) => log('info', l),
              onStderrLine: (l) => log('warn', l),
            },
          ),
        { maxAttempts: 3, baseDelayMs: 2000, signal },
      )
    }

    for (const platform of RELEASE_PLATFORMS) {
      const pState = run.platforms[platform]
      if (!pState.enabled) continue
      const updatedArtifacts: ReleaseArtifact[] = pState.artifacts.map((a) => ({
        ...a,
        downloadUrls: {
          github: `https://github.com/${project.repoSlug}/releases/download/${run.tag}/${a.filename}`,
          r2: `${r2Base}/releases/${project.id}/${run.tag}/${a.filename}`,
          oss: `${ossBase}/releases/${project.id}/${run.tag}/${a.filename}`,
        },
      }))
      ctx.updatePlatform(platform, { artifacts: updatedArtifacts })
    }

    return {
      summary: `Published release artifacts for ${run.tag} and generated dual-region release-matrix.json.`,
      metadata: { matrix },
    }
  }
}
