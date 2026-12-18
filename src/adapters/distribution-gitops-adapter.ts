import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { StageContext, StageOutcome } from '../state-machine.js'
import type { ReleasePlatform, ReleaseProjectConfig, StoreChannelEntry } from '../types.js'
import type { AcpCodeAgentBridge } from './acp-agent-bridge.js'
import { retryWithBackoff, runCommandOrThrow } from './command-runner.js'

export interface GitOpsChangePreview {
  readonly changed: boolean
  readonly configMapPath: string
  readonly helmReleasePath: string
  readonly previousRolloutRevision?: string
  readonly nextRolloutRevision: string
  readonly configMapUpdatedContent: string
  readonly helmReleaseUpdatedContent: string
  readonly unifiedDiffPreview: string
}

export function diagnoseVaultOidcFailure(
  errorText: string,
  project: ReleaseProjectConfig,
): string | undefined {
  if (!/(?:permission denied|bound_claims|invalid_token|vault|oidc|role)/i.test(errorText)) {
    return undefined
  }
  return [
    `Vault OIDC Remediation for ${project.distribution.repoSlug} (${project.distribution.refreshWorkflow}):`,
    `1. Verify GitHub Actions workflow declares \`permissions: { contents: read, id-token: write }\` and \`environment: prod\`.`,
    `2. Verify Vault JWT role \`${project.distribution.vaultOidcRole}\` includes \`bound_claims\` matching repository \`${project.distribution.repoSlug}\` and ref \`refs/heads/main\` (or environment \`prod\`).`,
    `3. Check \`vault-action@v4\` audience (\`jwtGithubAudience: vault\`) and KV v2 read policy for \`kv/data/prod/platform/storage/*\`.`,
  ].join('\n')
}

export function bumpRolloutRevisionYaml(
  helmReleaseContent: string,
  annotationKey: string,
  nextRevision: string,
): {
  readonly updatedContent: string
  readonly previousRevision?: string
  readonly changed: boolean
} {
  const escapedKey = annotationKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const lineRegex = new RegExp(`^(\\s*${escapedKey}:\\s*)(?:"([^"]*)"|'([^']*)'|([^\\s#]+))(.*)$`, 'm')
  const match = helmReleaseContent.match(lineRegex)
  if (!match) {
    return { updatedContent: helmReleaseContent, changed: false }
  }
  const previousRevision = match[2] ?? match[3] ?? match[4] ?? ''
  if (previousRevision === nextRevision) {
    return { updatedContent: helmReleaseContent, previousRevision, changed: false }
  }
  const updatedContent = helmReleaseContent.replace(
    lineRegex,
    `$1"${nextRevision}"$5`,
  )
  return { updatedContent, previousRevision, changed: true }
}

export function updateDownloadChannelsConfigMapYaml(
  configMapContent: string,
  productId: string,
  storeLinksOverride: Readonly<Partial<Record<ReleasePlatform, readonly StoreChannelEntry[]>>> | undefined,
): {
  readonly updatedContent: string
  readonly changed: boolean
} {
  if (!storeLinksOverride || Object.keys(storeLinksOverride).length === 0) {
    return { updatedContent: configMapContent, changed: false }
  }

  const blockMarker = '  download-channels.json: |'
  const idx = configMapContent.indexOf(blockMarker)
  if (idx === -1) {
    return { updatedContent: configMapContent, changed: false }
  }

  const header = configMapContent.slice(0, idx + blockMarker.length)
  const jsonBlockRaw = configMapContent.slice(idx + blockMarker.length)
  const lines = jsonBlockRaw.split(/\r?\n/)
  const jsonLines = lines.map((line) => (line.startsWith('    ') ? line.slice(4) : line))
  const parsed = JSON.parse(jsonLines.join('\n')) as {
    products?: Record<string, { matrixPath?: string; stores?: Record<string, unknown> }>
  }

  const products = parsed.products ?? {}
  const existingProduct = products[productId] ?? { matrixPath: `/releases/${productId}/release-matrix.json`, stores: {} }
  const currentStoresJson = JSON.stringify(existingProduct.stores ?? {})
  const nextStores = {
    ...(existingProduct.stores ?? {}),
    ...storeLinksOverride,
  }
  const nextStoresJson = JSON.stringify(nextStores)

  if (currentStoresJson === nextStoresJson) {
    return { updatedContent: configMapContent, changed: false }
  }

  const updatedDoc = {
    ...parsed,
    products: {
      ...products,
      [productId]: {
        ...existingProduct,
        stores: nextStores,
      },
    },
  }
  const formattedJson = JSON.stringify(updatedDoc, null, 2)
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n')

  return {
    updatedContent: `${header}\n${formattedJson}\n`,
    changed: true,
  }
}

export function computeGitOpsChangePreview(
  project: ReleaseProjectConfig,
  tag: string,
  buildNumber: number,
  storeLinksSnapshot?: Readonly<Partial<Record<ReleasePlatform, readonly StoreChannelEntry[]>>>,
): GitOpsChangePreview {
  const gitopsRoot = project.gitops.localRepoPath
  if (!gitopsRoot || !existsSync(gitopsRoot)) {
    return {
      changed: false,
      configMapPath: project.gitops.downloadChannelsPath,
      helmReleasePath: project.gitops.helmReleasePath,
      nextRolloutRevision: `${tag}-b${buildNumber}`,
      configMapUpdatedContent: '',
      helmReleaseUpdatedContent: '',
      unifiedDiffPreview: `GitOps localRepoPath not present (${gitopsRoot ?? 'unset'}); skipped local diff preview.`,
    }
  }

  const cmAbs = path.join(gitopsRoot, project.gitops.downloadChannelsPath)
  const hrAbs = path.join(gitopsRoot, project.gitops.helmReleasePath)
  const cmRaw = existsSync(cmAbs) ? readFileSync(cmAbs, 'utf8') : ''
  const hrRaw = existsSync(hrAbs) ? readFileSync(hrAbs, 'utf8') : ''

  const cmResult = updateDownloadChannelsConfigMapYaml(cmRaw, project.id, storeLinksSnapshot)
  const nextRevision = `${tag}-b${buildNumber}-release-sync`
  const hrResult = cmResult.changed
    ? bumpRolloutRevisionYaml(hrRaw, project.gitops.rolloutRevisionAnnotation, nextRevision)
    : { updatedContent: hrRaw, previousRevision: undefined, changed: false }

  const diffLines: string[] = []
  if (cmResult.changed) {
    diffLines.push(`--- a/${project.gitops.downloadChannelsPath}`)
    diffLines.push(`+++ b/${project.gitops.downloadChannelsPath}`)
    diffLines.push(`@@ store links updated for product "${project.id}" @@`)
  }
  if (hrResult.changed) {
    diffLines.push(`--- a/${project.gitops.helmReleasePath}`)
    diffLines.push(`+++ b/${project.gitops.helmReleasePath}`)
    diffLines.push(`- ${project.gitops.rolloutRevisionAnnotation}: "${hrResult.previousRevision ?? ''}"`)
    diffLines.push(`+ ${project.gitops.rolloutRevisionAnnotation}: "${nextRevision}"`)
  }
  if (diffLines.length === 0) {
    diffLines.push(
      `No store link changes detected for "${project.id}"; ConfigMap and HelmRelease (${project.gitops.rolloutRevisionAnnotation}) remain unchanged.`,
    )
  }

  return {
    changed: cmResult.changed || hrResult.changed,
    configMapPath: project.gitops.downloadChannelsPath,
    helmReleasePath: project.gitops.helmReleasePath,
    ...(hrResult.previousRevision ? { previousRolloutRevision: hrResult.previousRevision } : {}),
    nextRolloutRevision: nextRevision,
    configMapUpdatedContent: cmResult.updatedContent,
    helmReleaseUpdatedContent: hrResult.updatedContent,
    unifiedDiffPreview: diffLines.join('\n'),
  }
}

export class DistributionAndGitOpsAdapter {
  readonly #acpBridge?: AcpCodeAgentBridge

  constructor(acpBridge?: AcpCodeAgentBridge) {
    this.#acpBridge = acpBridge
  }

  async execute(ctx: StageContext): Promise<StageOutcome> {
    const { project, run, signal, log } = ctx

    // 1. Trigger distribution catalog refresh workflow
    if (run.dryRun) {
      log(
        'info',
        `[dry-run] Would trigger ${project.distribution.repoSlug} workflow "${project.distribution.refreshWorkflow}" (Vault OIDC role: ${project.distribution.vaultOidcRole}).`,
      )
    } else {
      try {
        await retryWithBackoff(
          () =>
            runCommandOrThrow(
              'gh',
              ['workflow', 'run', project.distribution.refreshWorkflow, '--repo', project.distribution.repoSlug, '--ref', 'main'],
              {
                cwd: project.localRepoPath,
                signal,
                timeoutMs: 30_000,
                onStdoutLine: (l) => log('info', l),
                onStderrLine: (l) => log('warn', l),
              },
            ),
          { maxAttempts: project.githubActions.maxNetworkRetries, baseDelayMs: 2000, signal },
        )
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const remediation = diagnoseVaultOidcFailure(msg, project)
        throw new Error(remediation ? `${msg}\n\n${remediation}` : msg)
      }
    }

    // 2. Compute GitOps download-channels-configmap + helmrelease rollout-revision diff
    const gitopsPreview = computeGitOpsChangePreview(
      project,
      run.tag,
      run.buildNumber,
      run.storeLinksSnapshot,
    )

    log('info', `GitOps ConfigMap/HelmRelease preview:\n${gitopsPreview.unifiedDiffPreview}`)

    if (!run.dryRun && gitopsPreview.changed && project.gitops.localRepoPath && project.acpPolicy.enabled && project.acpPolicy.allowWorktreeRepair && this.#acpBridge) {
      const dispatch = await this.#acpBridge.dispatch({
        taskKind: 'gitops_pr_prepare',
        engine: project.acpPolicy.preferredEngine,
        mode: 'worktree_repair',
        stageId: 'sync_distribution_and_gitops',
        cwd: project.gitops.localRepoPath,
        policy: project.acpPolicy,
        prompt: [
          `Update ${project.gitops.downloadChannelsPath} for product "${project.id}" and bump ${project.gitops.rolloutRevisionAnnotation} to "${gitopsPreview.nextRolloutRevision}" in ${project.gitops.helmReleasePath}.`,
          `Diff preview:\n${gitopsPreview.unifiedDiffPreview}`,
        ].join('\n\n'),
        onLog: (lvl, msg) => log(lvl, msg, { source: 'acp' }),
      })
      ctx.recordAcpDispatch(dispatch)
    }

    return {
      summary: run.dryRun
        ? `[dry-run] Verified distribution catalog refresh (${project.distribution.refreshWorkflow}) & GitOps preview (changed=${gitopsPreview.changed}).`
        : `Triggered distribution refresh (${project.distribution.refreshWorkflow}) and prepared GitOps rollout sync (changed=${gitopsPreview.changed}).`,
      metadata: {
        distributionWorkflow: project.distribution.refreshWorkflow,
        gitopsChanged: gitopsPreview.changed,
        nextRolloutRevision: gitopsPreview.nextRolloutRevision,
        gitopsDiffPreview: gitopsPreview.unifiedDiffPreview,
      },
    }
  }
}
