import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  bumpRolloutRevisionYaml,
  computeGitOpsChangePreview,
  diagnoseVaultOidcFailure,
  updateDownloadChannelsConfigMapYaml,
} from '../src/adapters/distribution-gitops-adapter.js'
import { buildGitHubWorkflowDispatchArgs } from '../src/adapters/github-actions-adapter.js'
import { parsePubspecVersion, validateTagFormat } from '../src/adapters/preflight-adapter.js'
import { DEFAULT_TAG_PATTERN, createDefaultXConnectProjectConfig } from '../src/presets.js'

describe('Release Adapters', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
    tempDirs.length = 0
  })

  it('parses pubspec.yaml version+buildNumber and validates all supported tag regex formats', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dsh-rel-pubspec-'))
    tempDirs.push(dir)
    writeFileSync(
      path.join(dir, 'pubspec.yaml'),
      'name: xconnect\nversion: 1.1.5+24\nmsix_config:\n  display_name: XConnect One\n',
    )

    const parsed = parsePubspecVersion(dir)
    expect(parsed.version).toBe('1.1.5')
    expect(parsed.buildNumber).toBe(24)
    expect(parsed.hasMsixConfig).toBe(true)

    expect(validateTagFormat('v1.1.5', DEFAULT_TAG_PATTERN)).toBe(true)
    expect(validateTagFormat('v1.1.5-24', DEFAULT_TAG_PATTERN)).toBe(true)
    expect(validateTagFormat('v1.1-2026.12.14', DEFAULT_TAG_PATTERN)).toBe(true)
    expect(validateTagFormat('1.1.5', DEFAULT_TAG_PATTERN)).toBe(false)
  })

  it('enforces --ref <tag> and -f release_ref=<tag> for GitHub Actions dispatches', () => {
    const args = buildGitHubWorkflowDispatchArgs(
      'ai-workspace-xstream/xconnect-app',
      'xconnect-multi-platform-release.yaml',
      'v1.1.5',
      { platform: 'linux' },
    )
    const refIdx = args.indexOf('--ref')
    expect(refIdx).toBeGreaterThan(-1)
    expect(args[refIdx + 1]).toBe('v1.1.5')
    expect(args).toContain('release_ref=v1.1.5')
    expect(args).toContain('release_tag=v1.1.5')
  })

  it('computes deterministic GitOps ConfigMap + HelmRelease rollout-revision diff', () => {
    const gitopsDir = mkdtempSync(path.join(tmpdir(), 'dsh-rel-gitops-'))
    tempDirs.push(gitopsDir)

    const cmRel = 'services/prod-k3s-v6/web-saas-prod/download-channels-configmap.yaml'
    const hrRel = 'services/prod-k3s-v6/web-saas-prod/helmrelease.yaml'
    mkdirSync(path.dirname(path.join(gitopsDir, cmRel)), { recursive: true })

    writeFileSync(
      path.join(gitopsDir, cmRel),
      `apiVersion: v1
kind: ConfigMap
metadata:
  name: web-saas-download-channels
  namespace: web-saas-prod
data:
  download-channels.json: |
    {
      "schemaVersion": 1,
      "products": {
        "xconnect": {
          "matrixPath": "/releases/xconnect/release-matrix.json",
          "stores": {
            "ios": []
          }
        }
      }
    }
`,
    )

    writeFileSync(
      path.join(gitopsDir, hrRel),
      `apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: web-saas-prod
spec:
  postRenderers:
    - kustomize:
        patches:
          - patch: |
              spec:
                template:
                  metadata:
                    annotations:
                      delivery.svc.plus/rollout-revision: "v2026.12.01-prev"
`,
    )

    const project = createDefaultXConnectProjectConfig({
      gitops: {
        repoSlug: 'ai-workspace-infra/gitops',
        localRepoPath: gitopsDir,
        downloadChannelsPath: cmRel,
        helmReleasePath: hrRel,
        rolloutRevisionAnnotation: 'delivery.svc.plus/rollout-revision',
      },
    })

    const preview = computeGitOpsChangePreview(project, 'v1.1.5', 24, {
      windows: [
        {
          id: 'microsoft-store',
          name: 'Microsoft Store',
          nameZh: 'Microsoft Store',
          status: 'live',
          url: 'https://apps.microsoft.com/detail/example',
          availableInCn: true,
        },
      ],
    })

    expect(preview.changed).toBe(true)
    expect(preview.previousRolloutRevision).toBe('v2026.12.01-prev')
    expect(preview.nextRolloutRevision).toBe('v1.1.5-b24-release-sync')
    expect(preview.configMapUpdatedContent).toContain('https://apps.microsoft.com/detail/example')
    expect(preview.helmReleaseUpdatedContent).toContain(
      'delivery.svc.plus/rollout-revision: "v1.1.5-b24-release-sync"',
    )
    expect(preview.unifiedDiffPreview).toContain(cmRel)
    expect(preview.unifiedDiffPreview).toContain(hrRel)
  })

  it('produces actionable Vault OIDC remediation when distribution workflow fails auth', () => {
    const project = createDefaultXConnectProjectConfig()
    const hint = diagnoseVaultOidcFailure(
      'Vault login failed: permission denied; bound_claims mismatch on role github-actions-distribution-catalog-prod',
      project,
    )
    expect(hint).toContain('github-actions-distribution-catalog-prod')
    expect(hint).toContain('id-token: write')
    expect(hint).toContain('bound_claims')
  })

  it('leaves ConfigMap and HelmRelease unchanged when store links match existing config', () => {
    const cm = `apiVersion: v1\ndata:\n  download-channels.json: |\n    {"products":{"xconnect":{"stores":{"ios":[]}}}}\n`
    const unchanged = updateDownloadChannelsConfigMapYaml(cm, 'xconnect', { ios: [] })
    expect(unchanged.changed).toBe(false)

    const hr = `                    annotations:\n                      delivery.svc.plus/rollout-revision: "v1"\n`
    const unchangedHr = bumpRolloutRevisionYaml(hr, 'delivery.svc.plus/rollout-revision', 'v1')
    expect(unchangedHr.changed).toBe(false)
  })
})
