import type { CredentialProbeLike, ReleaseStageExecutor, StageContext, StageOutcome } from '../state-machine.js'
import type { ReleaseOrchestratorStore } from '../store.js'
import {
  RELEASE_PLATFORMS,
  type AcpAssistInput,
  type AcpDispatchRecord,
  type PreflightInput,
  type PreflightReport,
  type ReleaseLogEntry,
  type ReleasePlatform,
  type ReleaseProjectConfig,
  type ReleaseRun,
  type ReleaseStageId,
} from '../types.js'
import { AcpCodeAgentBridge } from './acp-agent-bridge.js'
import { ArtifactPublishAdapter } from './artifact-publish-adapter.js'
import { DistributionAndGitOpsAdapter } from './distribution-gitops-adapter.js'
import { GitHubActionsAdapter } from './github-actions-adapter.js'
import { FastforgeLocalMacAdapter } from './local-mac-adapter.js'
import { PostReleaseVerifier } from './post-release-verifier.js'
import { PreflightAdapter } from './preflight-adapter.js'
import { RemoteHostSshAdapter } from './remote-host-ssh-adapter.js'
import { TestFlightUploadAdapter } from './store-upload-adapter.js'
import { TagFreezeAdapter } from './tag-freeze-adapter.js'

export {
  AcpCodeAgentBridge,
  detectBuiltinAcpClis,
  resolveCliBinary,
  type ExternalSubagentAcpServiceLike,
} from './acp-agent-bridge.js'
export { ArtifactPublishAdapter, buildReleaseMatrixPayload } from './artifact-publish-adapter.js'
export {
  bumpRolloutRevisionYaml,
  computeGitOpsChangePreview,
  diagnoseVaultOidcFailure,
  DistributionAndGitOpsAdapter,
  updateDownloadChannelsConfigMapYaml,
} from './distribution-gitops-adapter.js'
export { buildGitHubWorkflowDispatchArgs, GitHubActionsAdapter } from './github-actions-adapter.js'
export { FastforgeLocalMacAdapter } from './local-mac-adapter.js'
export {
  PostReleaseVerifier,
  generateBilingualAnnouncementDraft,
  generateMarkdownReleaseReport,
} from './post-release-verifier.js'
export { PreflightAdapter, parsePubspecVersion, validateTagFormat } from './preflight-adapter.js'
export { RemoteHostSshAdapter } from './remote-host-ssh-adapter.js'
export { TestFlightUploadAdapter } from './store-upload-adapter.js'
export { TagFreezeAdapter } from './tag-freeze-adapter.js'

export interface CompositeExecutorDeps {
  readonly store: ReleaseOrchestratorStore
  readonly credProbe: CredentialProbeLike
  readonly acpBridge: AcpCodeAgentBridge
  readonly fetchFn?: typeof fetch
}

export function createCompositeStageExecutor(
  deps: CompositeExecutorDeps,
): ReleaseStageExecutor {
  const preflight = new PreflightAdapter(deps.credProbe, deps.acpBridge)
  const tagFreeze = new TagFreezeAdapter()
  const localMac = new FastforgeLocalMacAdapter()
  const remoteNode = new RemoteHostSshAdapter()
  const gha = new GitHubActionsAdapter()
  const storeUpload = new TestFlightUploadAdapter(deps.store)
  const artifactPublish = new ArtifactPublishAdapter()
  const distGitops = new DistributionAndGitOpsAdapter(deps.acpBridge)
  const verifier = new PostReleaseVerifier(deps.store, {
    fetchFn: deps.fetchFn,
    acpBridge: deps.acpBridge,
  })

  async function buildSinglePlatform(
    platform: ReleasePlatform,
    ctx: StageContext,
  ): Promise<void> {
    const spec = ctx.project.platforms[platform]
    const useGha =
      ctx.project.executionBackend === 'github_actions'
      || spec.backend === 'github_actions'

    if (useGha) {
      await gha.dispatchPlatformBuild(platform, ctx)
      return
    }
    if (platform === 'macos' || platform === 'ios') {
      await localMac.buildPlatform(platform, ctx)
      return
    }
    await remoteNode.buildPlatform(platform, ctx)
  }

  return {
    async runPreflight(
      project: ReleaseProjectConfig,
      input: PreflightInput,
      log?: (level: ReleaseLogEntry['level'], message: string) => void,
    ): Promise<PreflightReport> {
      return preflight.run(project, input, log)
    },

    async executeStage(
      stageId: ReleaseStageId,
      ctx: StageContext,
    ): Promise<StageOutcome> {
      switch (stageId) {
        case 'preflight': {
          const report = await preflight.run(
            ctx.project,
            {
              projectId: ctx.project.id,
              version: ctx.run.version,
              buildNumber: ctx.run.buildNumber,
              tag: ctx.run.tag,
            },
            (lvl, msg) => ctx.log(lvl, msg),
          )
          if (report.acpAudit) {
            ctx.recordAcpDispatch(report.acpAudit)
          }
          if (!report.passed && !ctx.run.dryRun) {
            const blockers = report.items
              .filter((i) => i.severity === 'blocker')
              .map((i) => `${i.title}: ${i.message}`)
              .join('; ')
            throw new Error(`Preflight blocked release: ${blockers}`)
          }
          return {
            summary: `Preflight completed (blockers=${report.blockersCount}, warnings=${report.warningsCount}).`,
            metadata: { report },
          }
        }
        case 'tag_and_freeze':
          return tagFreeze.execute(ctx)
        case 'build_and_sign': {
          const targets = RELEASE_PLATFORMS.filter((p) => {
            if (!ctx.run.platforms[p].enabled) return false
            if (ctx.retryPlatforms && !ctx.retryPlatforms.has(p)) return false
            return true
          })
          const results = await Promise.allSettled(
            targets.map((platform) =>
              buildSinglePlatform(platform, ctx).catch((err) => {
                ctx.updatePlatform(platform, {
                  status: 'failed',
                  finishedAt: new Date().toISOString(),
                  error: err instanceof Error ? err.message : String(err),
                })
                throw err
              }),
            ),
          )
          const failed = results
            .map((r, idx) => ({ r, p: targets[idx] }))
            .filter((entry) => entry.r.status === 'rejected')
          if (failed.length > 0) {
            throw new Error(
              `Build/sign failed for platforms: ${failed.map((f) => f.p).join(', ')}`,
            )
          }
          return {
            summary: `Built & signed platforms: ${targets.join(', ')}.`,
          }
        }
        case 'store_upload':
          return storeUpload.execute(ctx)
        case 'publish_artifacts':
          return artifactPublish.execute(ctx)
        case 'sync_distribution_and_gitops':
          return distGitops.execute(ctx)
        case 'verify_and_announce':
          return verifier.execute(ctx)
      }
    },

    async runAcpAssist(
      project: ReleaseProjectConfig,
      run: ReleaseRun,
      input: AcpAssistInput,
      log: StageContext['log'],
    ): Promise<AcpDispatchRecord> {
      const tailLogs = deps.store
        .readLogs(run.runId, 0)
        .logs.slice(-30)
        .map((l) => `[${l.level}] ${l.stageId ?? '-'}/${l.platform ?? '-'}: ${l.message}`)
        .join('\n')

      const prompt =
        input.prompt?.trim()
        || [
          `Release Run: ${run.runId} (${project.repoSlug}, tag=${run.tag}, build=${run.buildNumber})`,
          `Task: ${input.taskKind}, Stage: ${input.stageId ?? run.currentStage ?? 'unknown'}, Platform: ${input.platform ?? 'all'}`,
          `Recent sanitized logs:\n${tailLogs || '(no logs yet)'}`,
          input.mode === 'worktree_repair'
            ? 'Diagnose and apply minimal safe fix in this isolated git worktree, then verify with checks.'
            : 'Provide concise root-cause analysis and actionable remediation steps.',
        ].join('\n\n')

      return deps.acpBridge.dispatch({
        taskKind: input.taskKind,
        engine: input.engine ?? project.acpPolicy.preferredEngine,
        mode: input.mode,
        stageId: input.stageId,
        platform: input.platform,
        cwd: project.localRepoPath,
        baseRef: project.defaultBranch,
        prompt,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        checks: input.checks,
        keepWorktree: input.keepWorktree,
        policy: project.acpPolicy,
        onLog: (lvl, msg) => log(lvl, msg, { source: 'acp' }),
      })
    },
  }
}
