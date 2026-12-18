import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_ACP_BUILD_TEST_MODEL_MAP,
  ReleaseOrchestratorService,
  parsePubspecVersion,
} from '../src/index.js'

const XCONNECT_REPO = '/Users/shenlan/workspaces/ai-workspace-xstream/xconnect-app'
const DISTRIBUTION_REPO = '/Users/shenlan/workspaces/ai-workspace-lab/distribution'
const GITOPS_REPO = '/Users/shenlan/workspaces/ai-workspace-infra/gitops'

const hasLocalWorkspaces =
  existsSync(XCONNECT_REPO) && existsSync(DISTRIBUTION_REPO) && existsSync(GITOPS_REPO)

describe.skipIf(!hasLocalWorkspaces)(
  'Phase 4 E2E Dry-Run against ai-workspace-xstream/xconnect-app',
  () => {
    let tempDir: string
    let ctx: Context
    let service: ReleaseOrchestratorService

    beforeEach(() => {
      tempDir = mkdtempSync(path.join(tmpdir(), 'dsh-xconnect-e2e-'))
      ctx = new Context()
      service = new ReleaseOrchestratorService(ctx, { dataDir: tempDir })
    })

    afterEach(() => {
      ;(ctx as unknown as { scope?: { dispose?: () => void } }).scope?.dispose?.()
      rmSync(tempDir, { recursive: true, force: true })
    })

    it('runs full 7-stage dry-run for xconnect-app without mutating external repos or leaking secrets', async () => {
      const pubspec = parsePubspecVersion(XCONNECT_REPO)
      expect(pubspec.version).toBeTruthy()
      expect(pubspec.buildNumber).toBeTypeOf('number')

      const version = pubspec.version!
      const buildNumber = pubspec.buildNumber!
      const tag = `v${version}`

      // 1. Preflight check against real xconnect-app + distribution workflow
      const preflight = await service.runPreflight({
        projectId: 'xconnect',
        version,
        buildNumber,
        tag,
        platforms: ['macos', 'ios', 'android', 'windows', 'linux'],
      })

      expect(preflight.projectId).toBe('xconnect')
      expect(preflight.blockersCount).toBe(0)
      expect(preflight.passed).toBe(true)
      expect(preflight.items.some((i) => i.id === 'pubspec-version' && i.severity === 'pass')).toBe(
        true,
      )
      expect(
        preflight.items.some((i) => i.id === 'distribution-vault-oidc' && i.severity === 'pass'),
      ).toBe(true)

      // 2. Verify ACP Build/Test Model Map & CLI probing
      const acpStatus = await service.getAcpStatus('xconnect')
      expect(acpStatus.modelMap['codex-acp'].model).toBe(
        DEFAULT_ACP_BUILD_TEST_MODEL_MAP['codex-acp'].model,
      )
      expect(acpStatus.modelMap['codex-acp'].reasoningEffort).toBe('light')
      expect(acpStatus.modelMap['grok-build-acp'].model).toBe('grok-4.7')
      expect(acpStatus.modelMap['antigravity-acp'].model).toBe('gemini-4-hydrogen')
      expect(acpStatus.modelMap['antigravity-acp'].reasoningEffort).toBe('low')

      // 3. Execute full 7-stage dry-run with a simulated Microsoft Store link update for GitOps diff preview
      const run = await service.createRun({
        projectId: 'xconnect',
        version,
        buildNumber,
        tag,
        platforms: ['macos', 'ios', 'android', 'windows', 'linux'],
        dryRun: true,
        storeLinksOverride: {
          windows: [
            {
              id: 'microsoft-store',
              name: 'Microsoft Store',
              nameZh: 'Microsoft Store',
              status: 'live',
              url: 'https://apps.microsoft.com/detail/9NBLGGH42THS',
              availableInCn: true,
            },
          ],
        },
      })

      expect(run.status).toBe('succeeded')
      expect(run.stages.preflight.status).toBe('succeeded')
      expect(run.stages.tag_and_freeze.status).toBe('succeeded')
      expect(run.stages.build_and_sign.status).toBe('succeeded')
      expect(run.stages.store_upload.status).toBe('succeeded')
      expect(run.stages.publish_artifacts.status).toBe('succeeded')
      expect(run.stages.sync_distribution_and_gitops.status).toBe('succeeded')
      expect(run.stages.verify_and_announce.status).toBe('succeeded')

      // TestFlight gate validated for iOS
      expect(run.platforms.ios.storeUpload?.target).toBe('testflight')
      expect(run.platforms.ios.storeUpload?.processingState).toBe('DRY_RUN_VERIFIED')

      // Dual-region matrix metadata present
      const matrix = run.stages.publish_artifacts.metadata?.matrix as {
        platforms: Record<string, Array<{ r2Url: string; ossUrl: string; sha256: string }>>
      }
      expect(Object.keys(matrix.platforms).sort()).toEqual([
        'android',
        'ios',
        'linux',
        'macos',
        'windows',
      ])
      expect(matrix.platforms.macos[0].r2Url).toContain('https://dl.svc.plus/releases/xconnect/')
      expect(matrix.platforms.macos[0].ossUrl).toContain('https://cn-dl.svc.plus/releases/xconnect/')

      // GitOps ConfigMap & HelmRelease rollout-revision preview generated without touching disk
      const gitopsMeta = run.stages.sync_distribution_and_gitops.metadata as {
        gitopsChanged: boolean
        gitopsDiffPreview: string
        nextRolloutRevision: string
      }
      expect(gitopsMeta.gitopsChanged).toBe(true)
      expect(gitopsMeta.gitopsDiffPreview).toContain('download-channels-configmap.yaml')
      expect(gitopsMeta.gitopsDiffPreview).toContain('helmrelease.yaml')
      expect(gitopsMeta.gitopsDiffPreview).toContain('delivery.svc.plus/rollout-revision')

      // Sanitized Markdown report + bilingual announcements written
      expect(run.artifactsReportPath && existsSync(run.artifactsReportPath)).toBe(true)
      const reportMd = readFileSync(run.artifactsReportPath!, 'utf8')
      expect(reportMd).toContain(`Release Verification Report: xconnect ${tag}`)
      expect(reportMd).not.toContain('BEGIN PRIVATE KEY')
      expect(run.announcementDraft?.zh).toContain(tag)
      expect(run.announcementDraft?.en).toContain(tag)
    }, 30_000)
  },
)
