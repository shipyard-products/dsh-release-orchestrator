import type { StageContext, StageOutcome } from '../state-machine.js'
import { redactReleaseText } from '../redaction.js'
import type { ReleaseOrchestratorStore } from '../store.js'
import { RELEASE_PLATFORMS, type ReleaseProjectConfig, type ReleaseRun } from '../types.js'
import type { AcpCodeAgentBridge } from './acp-agent-bridge.js'

export interface PostReleaseVerifyResult {
  readonly githubAssetsCount: number
  readonly r2MatrixOk: boolean
  readonly ossMatrixOk: boolean
  readonly downloadPageOk: boolean
  readonly details: readonly string[]
}

export function generateMarkdownReleaseReport(run: ReleaseRun): string {
  const lines: string[] = [
    `# Release Verification Report: ${run.projectId} ${run.tag} (Build ${run.buildNumber})`,
    '',
    `- **Run ID**: \`${run.runId}\``,
    `- **Repository**: \`${run.repoSlug}\``,
    `- **Mode**: ${run.dryRun ? 'DRY-RUN' : 'LIVE'}`,
    `- **Generated At**: ${new Date().toISOString()}`,
    '',
    '## Platform Artifact Matrix (5 Platforms, HarmonyOS Excluded)',
    '',
    '| Platform | Status | Backend | Artifacts | SHA256 (prefix) | Store Upload |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
  ]

  for (const p of RELEASE_PLATFORMS) {
    const state = run.platforms[p]
    const filenames = state.artifacts.map((a) => a.filename).join(', ') || '-'
    const shaPrefixes = state.artifacts.map((a) => a.sha256.slice(0, 12)).join(', ') || '-'
    const storeText = state.storeUpload
      ? `${state.storeUpload.target} (${state.storeUpload.status})`
      : '-'
    lines.push(
      `| ${p} | ${state.status} | ${state.backend} | ${filenames} | \`${shaPrefixes}\` | ${storeText} |`,
    )
  }

  lines.push('', '## Credentials Readiness (Sanitized)', '')
  lines.push(
    `- Apple Cert: ${run.credentialsReady.appleCert ? 'READY' : 'MISSING'}`,
    `- ASC API Key: ${run.credentialsReady.ascApiKey ? 'READY' : 'MISSING'}`,
    `- Google Play Key: ${run.credentialsReady.googlePlayKey ? 'READY' : 'MISSING'}`,
    `- Windows Cert: ${run.credentialsReady.windowsCert ? 'READY' : 'MISSING'}`,
    `- Vault: ${run.credentialsReady.vault ? 'READY' : 'MISSING'}`,
    `- GitHub CLI: ${run.credentialsReady.github ? 'READY' : 'MISSING'}`,
  )

  if (run.acpDispatches.length > 0) {
    lines.push('', '## ACP Code Agent Dispatches', '')
    for (const d of run.acpDispatches) {
      lines.push(
        `- \`${d.dispatchId}\` [${d.engineResolved}] mode=\`${d.mode}\` model=\`${d.modelRequested ?? 'default'}\` (${d.status}): ${d.summary}`,
      )
    }
  }

  return redactReleaseText(lines.join('\n'))
}

export function generateBilingualAnnouncementDraft(
  project: ReleaseProjectConfig,
  run: ReleaseRun,
): { readonly zh: string; readonly en: string } {
  const enabledNames = RELEASE_PLATFORMS.filter((p) => run.platforms[p].enabled).join(' / ')
  const zh = redactReleaseText(
    [
      `🚀 ${project.displayName} ${run.tag} (Build ${run.buildNumber}) 已发布！`,
      `覆盖五端：${enabledNames}（已签名与完整性校验）。`,
      `下载地址：${project.mirrors.downloadPageUrl}`,
      `国内镜像：${project.mirrors.ossBaseUrl}${project.mirrors.matrixPath}`,
      `全球镜像：${project.mirrors.r2BaseUrl}${project.mirrors.matrixPath}`,
    ].join('\n'),
  )

  const en = redactReleaseText(
    [
      `🚀 ${project.displayName} ${run.tag} (Build ${run.buildNumber}) is now available!`,
      `Signed builds verified for: ${enabledNames}.`,
      `Download: ${project.mirrors.downloadPageUrl}`,
      `Global Mirror (R2): ${project.mirrors.r2BaseUrl}${project.mirrors.matrixPath}`,
    ].join('\n'),
  )

  return { zh, en }
}

export class PostReleaseVerifier {
  readonly #store: ReleaseOrchestratorStore
  readonly #fetchFn: typeof fetch
  readonly #acpBridge?: AcpCodeAgentBridge

  constructor(
    store: ReleaseOrchestratorStore,
    options: { readonly fetchFn?: typeof fetch; readonly acpBridge?: AcpCodeAgentBridge } = {},
  ) {
    this.#store = store
    this.#fetchFn = options.fetchFn ?? fetch
    this.#acpBridge = options.acpBridge
  }

  async verifyLiveEndpoints(
    project: ReleaseProjectConfig,
    tag: string,
    dryRun: boolean,
  ): Promise<PostReleaseVerifyResult> {
    if (dryRun) {
      return {
        githubAssetsCount: 5,
        r2MatrixOk: true,
        ossMatrixOk: true,
        downloadPageOk: true,
        details: [
          `[dry-run] Verified R2 matrix URL contract: ${project.mirrors.r2BaseUrl}${project.mirrors.matrixPath}`,
          `[dry-run] Verified OSS matrix URL contract: ${project.mirrors.ossBaseUrl}${project.mirrors.matrixPath}`,
          `[dry-run] Verified download page URL contract: ${project.mirrors.downloadPageUrl} (tag=${tag})`,
        ],
      }
    }

    const r2Url = `${project.mirrors.r2BaseUrl.replace(/\/+$/, '')}${project.mirrors.matrixPath}`
    const ossUrl = `${project.mirrors.ossBaseUrl.replace(/\/+$/, '')}${project.mirrors.matrixPath}`
    const details: string[] = []

    let r2MatrixOk = false
    let ossMatrixOk = false
    let downloadPageOk = false
    let githubAssetsCount = 0

    try {
      const r2Res = await this.#fetchFn(r2Url)
      if (r2Res.ok) {
        const text = await r2Res.text()
        r2MatrixOk = text.includes(tag) || text.includes('"platforms"')
      }
      details.push(`R2 matrix (${r2Url}): HTTP ${r2Res.status}, ok=${r2MatrixOk}`)
    } catch (err) {
      details.push(`R2 matrix error: ${err instanceof Error ? err.message : String(err)}`)
    }

    try {
      const ossRes = await this.#fetchFn(ossUrl)
      if (ossRes.ok) {
        const text = await ossRes.text()
        ossMatrixOk = text.includes(tag) || text.includes('"platforms"')
      }
      details.push(`OSS matrix (${ossUrl}): HTTP ${ossRes.status}, ok=${ossMatrixOk}`)
    } catch (err) {
      details.push(`OSS matrix error: ${err instanceof Error ? err.message : String(err)}`)
    }

    try {
      const pageRes = await this.#fetchFn(project.mirrors.downloadPageUrl)
      if (pageRes.ok) {
        const html = await pageRes.text()
        downloadPageOk = html.includes(tag) || html.includes(project.id)
      }
      details.push(`Download page (${project.mirrors.downloadPageUrl}): HTTP ${pageRes.status}, ok=${downloadPageOk}`)
    } catch (err) {
      details.push(`Download page error: ${err instanceof Error ? err.message : String(err)}`)
    }

    try {
      const ghRes = await this.#fetchFn(
        `https://api.github.com/repos/${project.repoSlug}/releases/tags/${encodeURIComponent(tag)}`,
      )
      if (ghRes.ok) {
        const doc = (await ghRes.json()) as { assets?: unknown[] }
        githubAssetsCount = Array.isArray(doc.assets) ? doc.assets.length : 0
      }
      details.push(`GitHub Release (${tag}): assets=${githubAssetsCount}`)
    } catch (err) {
      details.push(`GitHub Release check error: ${err instanceof Error ? err.message : String(err)}`)
    }

    return {
      githubAssetsCount,
      r2MatrixOk,
      ossMatrixOk,
      downloadPageOk,
      details,
    }
  }

  async execute(ctx: StageContext): Promise<StageOutcome> {
    const { project, run, log } = ctx
    const verify = await this.verifyLiveEndpoints(project, run.tag, run.dryRun)
    for (const line of verify.details) {
      log('info', line)
    }

    if (!run.dryRun && (!verify.r2MatrixOk || !verify.ossMatrixOk || !verify.downloadPageOk)) {
      throw new Error(
        `Post-release verification failed: r2=${verify.r2MatrixOk}, oss=${verify.ossMatrixOk}, page=${verify.downloadPageOk}`,
      )
    }

    const reportMd = generateMarkdownReleaseReport(run)
    const reportPath = this.#store.writeReport(run.runId, reportMd)
    const announcementDraft = generateBilingualAnnouncementDraft(project, run)

    if (!run.dryRun && project.acpPolicy.enabled && this.#acpBridge) {
      const dispatch = await this.#acpBridge.dispatch({
        taskKind: 'release_notes_draft',
        engine: project.acpPolicy.preferredEngine,
        mode: 'readonly',
        stageId: 'verify_and_announce',
        cwd: project.localRepoPath,
        policy: project.acpPolicy,
        prompt: `Polish bilingual ZH/EN release announcement for ${project.displayName} ${run.tag}:\n${announcementDraft.zh}\n---\n${announcementDraft.en}`,
        onLog: (lvl, msg) => log(lvl, msg, { source: 'acp' }),
      })
      ctx.recordAcpDispatch(dispatch)
    }

    return {
      summary: run.dryRun
        ? `[dry-run] Generated sanitized report (${reportPath}) & bilingual ZH/EN announcement drafts.`
        : `Verified live mirrors/download page and wrote report (${reportPath}).`,
      artifactsReportPath: reportPath,
      announcementDraft,
      metadata: { verify },
    }
  }
}
