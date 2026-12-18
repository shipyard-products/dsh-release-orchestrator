import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import type { CredentialProbeLike } from '../state-machine.js'
import type {
  PreflightCheckItem,
  PreflightInput,
  PreflightReport,
  ReleaseLogEntry,
  ReleaseProjectConfig,
} from '../types.js'
import {
  resolveCliBinary,
  type AcpCodeAgentBridge,
} from './acp-agent-bridge.js'
import { runCommand } from './command-runner.js'

export interface ParsedPubspec {
  readonly name?: string
  readonly versionRaw?: string
  readonly version?: string
  readonly buildNumber?: number
  readonly hasMsixConfig: boolean
  readonly msixVersion?: string
}

export function parsePubspecVersion(repoPath: string): ParsedPubspec {
  const pubspecPath = path.join(repoPath, 'pubspec.yaml')
  if (!existsSync(pubspecPath)) {
    return { hasMsixConfig: false }
  }
  const raw = readFileSync(pubspecPath, 'utf8')
  const doc = (yaml.load(raw) ?? {}) as Record<string, unknown>
  const versionRaw = typeof doc.version === 'string' ? doc.version.trim() : undefined
  let version: string | undefined
  let buildNumber: number | undefined

  if (versionRaw) {
    const match = versionRaw.match(/^(\d+\.\d+\.\d+)(?:\+(\d+))?$/)
    if (match) {
      version = match[1]
      if (match[2]) {
        buildNumber = Number.parseInt(match[2], 10)
      }
    }
  }

  const msixCfg =
    doc.msix_config && typeof doc.msix_config === 'object'
      ? (doc.msix_config as Record<string, unknown>)
      : undefined
  const msixVersion =
    typeof msixCfg?.msix_version === 'string' ? msixCfg.msix_version.trim() : undefined

  return {
    name: typeof doc.name === 'string' ? doc.name.trim() : undefined,
    versionRaw,
    version,
    buildNumber,
    hasMsixConfig: Boolean(msixCfg),
    ...(msixVersion ? { msixVersion } : {}),
  }
}

export function validateTagFormat(tag: string, patternStr: string): boolean {
  try {
    const re = new RegExp(patternStr)
    return re.test(tag)
  } catch {
    return /^v\d+\.\d+\.\d+(?:-\d+)?$/.test(tag)
  }
}

function checkNativeVersionWiring(
  repoPath: string,
  expectedVersion: string,
  expectedBuild: number,
  items: PreflightCheckItem[],
): void {
  // iOS & macOS Info.plist + PacketTunnel extension alignment
  const plistTargets = [
    { platform: 'ios' as const, rel: 'ios/Runner/Info.plist', label: 'iOS Runner Info.plist' },
    {
      platform: 'ios' as const,
      rel: 'ios/PacketTunnel/Info.plist',
      label: 'iOS PacketTunnel Extension Info.plist',
    },
    { platform: 'macos' as const, rel: 'macos/Runner/Info.plist', label: 'macOS Runner Info.plist' },
  ]

  for (const target of plistTargets) {
    const abs = path.join(repoPath, target.rel)
    if (!existsSync(abs)) continue
    const xml = readFileSync(abs, 'utf8')
    const usesFlutterVars =
      xml.includes('$(FLUTTER_BUILD_NAME)') || xml.includes('$(MARKETING_VERSION)')
    const usesBuildVar =
      xml.includes('$(FLUTTER_BUILD_NUMBER)') || xml.includes('$(CURRENT_PROJECT_VERSION)')
    if (usesFlutterVars && usesBuildVar) {
      items.push({
        id: `version-${target.rel}`,
        category: 'version',
        severity: 'pass',
        platform: target.platform,
        title: `${target.label} version inheritance`,
        message: `${target.rel} binds CFBundleShortVersionString/CFBundleVersion dynamically to Flutter build variables.`,
      })
    } else {
      const hasLiteralVer = xml.includes(`<string>${expectedVersion}</string>`)
      const hasLiteralBuild = xml.includes(`<string>${expectedBuild}</string>`)
      items.push({
        id: `version-${target.rel}`,
        category: 'version',
        severity: hasLiteralVer && hasLiteralBuild ? 'pass' : 'blocker',
        platform: target.platform,
        title: `${target.label} literal version check`,
        message:
          hasLiteralVer && hasLiteralBuild
            ? `${target.rel} matches ${expectedVersion}+${expectedBuild}.`
            : `${target.rel} does not match ${expectedVersion}+${expectedBuild} and does not inherit Flutter build variables.`,
        remediation: 'Switch Info.plist to $(FLUTTER_BUILD_NAME)/$(FLUTTER_BUILD_NUMBER) or sync literal strings.',
      })
    }
  }

  // Android build.gradle / build.gradle.kts
  const gradlePath = ['android/app/build.gradle', 'android/app/build.gradle.kts']
    .map((rel) => path.join(repoPath, rel))
    .find((p) => existsSync(p))
  if (gradlePath) {
    const gradle = readFileSync(gradlePath, 'utf8')
    const readsPubspecOrFlutter =
      gradle.includes('flutter.versionCode')
      || gradle.includes('flutterExt')
      || gradle.includes('pubspec.yaml')
    items.push({
      id: 'version-android-gradle',
      category: 'version',
      severity: readsPubspecOrFlutter ? 'pass' : 'warn',
      platform: 'android',
      title: 'Android Gradle versionName / versionCode alignment',
      message: readsPubspecOrFlutter
        ? `${path.relative(repoPath, gradlePath)} resolves versionName/versionCode from Flutter/pubspec.yaml.`
        : `${path.relative(repoPath, gradlePath)} may hardcode versionName/versionCode.`,
    })
  }

  // Windows Runner.rc + MSIX
  const runnerRc = path.join(repoPath, 'windows/runner/Runner.rc')
  if (existsSync(runnerRc)) {
    const rc = readFileSync(runnerRc, 'utf8')
    const hasMacros =
      rc.includes('FLUTTER_VERSION_MAJOR') && rc.includes('FLUTTER_VERSION_BUILD')
    items.push({
      id: 'version-windows-rc',
      category: 'version',
      severity: hasMacros ? 'pass' : 'warn',
      platform: 'windows',
      title: 'Windows Runner.rc version macros',
      message: hasMacros
        ? 'windows/runner/Runner.rc maps FILEVERSION/PRODUCTVERSION to FLUTTER_VERSION_*.'
        : 'windows/runner/Runner.rc is missing FLUTTER_VERSION_* macros.',
    })
  }

  // Linux packaging (nfpm / debian)
  const nfpmPath = path.join(repoPath, 'packaging/nfpm/nfpm.yaml')
  if (existsSync(nfpmPath)) {
    const nfpm = readFileSync(nfpmPath, 'utf8')
    const usesVar = nfpm.includes('${VERSION}') || nfpm.includes(expectedVersion)
    items.push({
      id: 'version-linux-nfpm',
      category: 'version',
      severity: usesVar ? 'pass' : 'warn',
      platform: 'linux',
      title: 'Linux nFPM packaging version',
      message: usesVar
        ? 'packaging/nfpm/nfpm.yaml parameterizes version via ${VERSION}.'
        : `packaging/nfpm/nfpm.yaml version differs from ${expectedVersion}.`,
    })
  }
}

export class PreflightAdapter {
  readonly #credProbe: CredentialProbeLike
  readonly #acpBridge?: AcpCodeAgentBridge

  constructor(credProbe: CredentialProbeLike, acpBridge?: AcpCodeAgentBridge) {
    this.#credProbe = credProbe
    this.#acpBridge = acpBridge
  }

  async run(
    project: ReleaseProjectConfig,
    input: PreflightInput,
    log?: (level: ReleaseLogEntry['level'], message: string) => void,
  ): Promise<PreflightReport> {
    const items: PreflightCheckItem[] = []
    const repoExists = existsSync(project.localRepoPath)
    const pubspec = repoExists ? parsePubspecVersion(project.localRepoPath) : { hasMsixConfig: false }

    const version = input.version?.trim() || pubspec.version || '0.0.0'
    const buildNumber = input.buildNumber ?? pubspec.buildNumber ?? 1
    const tag = input.tag?.trim() || `v${version}`

    log?.('info', `Running preflight for ${project.id} (${version}+${buildNumber}, tag=${tag})`)

    // 1. Pubspec contract check
    if (!repoExists) {
      items.push({
        id: 'repo-path',
        category: 'git',
        severity: 'blocker',
        title: 'Local repository availability',
        message: `Local repository path does not exist: ${project.localRepoPath}`,
        remediation: 'Clone the repository or update localRepoPath in Release Orchestrator settings.',
      })
    } else {
      if (pubspec.version && pubspec.buildNumber !== undefined) {
        const matches = pubspec.version === version && pubspec.buildNumber === buildNumber
        items.push({
          id: 'pubspec-version',
          category: 'version',
          severity: matches ? 'pass' : 'blocker',
          title: 'pubspec.yaml version+build contract',
          message: matches
            ? `pubspec.yaml declares ${pubspec.versionRaw} matching requested ${version}+${buildNumber}.`
            : `pubspec.yaml declares ${pubspec.versionRaw}, expected ${version}+${buildNumber}.`,
          ...(matches ? {} : { remediation: `Update pubspec.yaml version to ${version}+${buildNumber} before tagging.` }),
        })
      } else {
        items.push({
          id: 'pubspec-version',
          category: 'version',
          severity: 'warn',
          title: 'pubspec.yaml version detection',
          message: 'No pubspec.yaml version: x.y.z+N found; skipping Flutter version lock check.',
        })
      }

      if (pubspec.hasMsixConfig) {
        if (pubspec.msixVersion) {
          const expectedMsix = `${version}.${buildNumber}`
          const ok = pubspec.msixVersion.startsWith(version) || pubspec.msixVersion === expectedMsix
          items.push({
            id: 'msix-version',
            category: 'version',
            severity: ok ? 'pass' : 'blocker',
            platform: 'windows',
            title: 'MSIX msix_version consistency',
            message: ok
              ? `msix_version (${pubspec.msixVersion}) aligns with ${version}.`
              : `msix_version (${pubspec.msixVersion}) does not match ${version}.`,
          })
        } else {
          items.push({
            id: 'msix-config',
            category: 'version',
            severity: 'pass',
            platform: 'windows',
            title: 'MSIX config present',
            message: 'pubspec.yaml defines msix_config (version derived from build pipeline).',
          })
        }
      }

      checkNativeVersionWiring(project.localRepoPath, version, buildNumber, items)

      // 2. Git clean & branch check
      const gitDir = path.join(project.localRepoPath, '.git')
      if (existsSync(gitDir)) {
        const statusRes = await runCommand('git', ['status', '--porcelain'], {
          cwd: project.localRepoPath,
          timeoutMs: 8000,
        })
        const dirtyFiles = statusRes.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
        items.push({
          id: 'git-clean-worktree',
          category: 'git',
          severity: dirtyFiles.length === 0 ? 'pass' : 'warn',
          title: 'Git working tree cleanliness',
          message:
            dirtyFiles.length === 0
              ? 'Working tree is clean.'
              : `Working tree has ${dirtyFiles.length} uncommitted changes (recommended clean before live tag).`,
          ...(dirtyFiles.length > 0
            ? { remediation: 'Commit or stash local modifications before running a live tag_and_freeze.' }
            : {}),
        })

        const branchRes = await runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd: project.localRepoPath,
          timeoutMs: 5000,
        })
        const branch = branchRes.stdout.trim()
        items.push({
          id: 'git-branch',
          category: 'git',
          severity: branch === project.defaultBranch ? 'pass' : 'warn',
          title: 'Target branch check',
          message:
            branch === project.defaultBranch
              ? `On default release branch "${project.defaultBranch}".`
              : `Current branch is "${branch}" (configured default: "${project.defaultBranch}").`,
        })
      }
    }

    // 3. Tag regex validation
    const tagOk = validateTagFormat(tag, project.tagPattern)
    items.push({
      id: 'tag-regex',
      category: 'version',
      severity: tagOk ? 'pass' : 'blocker',
      title: 'Release tag format contract',
      message: tagOk
        ? `Tag "${tag}" matches configured tagPattern.`
        : `Tag "${tag}" does not match configured pattern (${project.tagPattern}).`,
      ...(tagOk ? {} : { remediation: 'Use vX.Y.Z, vX.Y.Z-BUILD, or vX.Y-YYYY.M.D.' }),
    })

    // 4. Toolchain probes
    const toolsToCheck = ['git', 'flutter', 'gh', 'fastforge', 'fastlane', 'xcodebuild']
    for (const tool of toolsToCheck) {
      const bin = resolveCliBinary(tool)
      items.push({
        id: `toolchain-${tool}`,
        category: 'toolchain',
        severity: bin ? 'pass' : tool === 'git' ? 'blocker' : 'warn',
        title: `CLI toolchain: ${tool}`,
        message: bin ? `${tool} resolved at ${bin}` : `${tool} not found on PATH`,
      })
    }

    // 5. Credentials readiness (Zero-secret)
    const credentialsReady = await this.#credProbe.probeAll()
    items.push({
      id: 'cred-apple',
      category: 'credentials',
      severity: credentialsReady.appleCert ? 'pass' : 'warn',
      platform: 'macos',
      title: 'Apple Signing Identity',
      message: credentialsReady.details.appleCert?.note ?? 'Unknown',
    })
    items.push({
      id: 'cred-asc',
      category: 'credentials',
      severity: credentialsReady.ascApiKey ? 'pass' : 'warn',
      platform: 'ios',
      title: 'App Store Connect / TestFlight API Key',
      message: credentialsReady.details.ascApiKey?.note ?? 'Unknown',
    })
    items.push({
      id: 'cred-github',
      category: 'credentials',
      severity: credentialsReady.github ? 'pass' : 'warn',
      title: 'GitHub CLI / Actions Auth',
      message: credentialsReady.details.github?.note ?? 'Unknown',
    })
    items.push({
      id: 'cred-vault',
      category: 'vault_oidc',
      severity: credentialsReady.vault ? 'pass' : 'warn',
      title: 'Vault Token / OIDC Context',
      message: credentialsReady.details.vault?.note ?? 'Unknown',
    })

    // 6. Distribution Vault OIDC workflow verification
    if (project.distribution.localRepoPath && existsSync(project.distribution.localRepoPath)) {
      const wfPath = path.join(
        project.distribution.localRepoPath,
        '.github/workflows',
        project.distribution.refreshWorkflow,
      )
      if (existsSync(wfPath)) {
        const wfText = readFileSync(wfPath, 'utf8')
        const hasIdToken = wfText.includes('id-token: write')
        const hasRole = wfText.includes(project.distribution.vaultOidcRole)
        items.push({
          id: 'distribution-vault-oidc',
          category: 'vault_oidc',
          severity: hasIdToken && hasRole ? 'pass' : 'warn',
          title: 'Distribution workflow Vault OIDC bound_claims alignment',
          message:
            hasIdToken && hasRole
              ? `${project.distribution.refreshWorkflow} declares id-token: write and role "${project.distribution.vaultOidcRole}".`
              : `${project.distribution.refreshWorkflow} may be missing id-token: write or role "${project.distribution.vaultOidcRole}".`,
        })
      }
    }

    // 7. Optional ACP readonly preflight audit
    let acpAudit = undefined
    if (input.enableAcpAudit && this.#acpBridge && repoExists) {
      acpAudit = await this.#acpBridge.dispatch({
        taskKind: 'preflight_audit',
        engine: input.acpEngine ?? project.acpPolicy.preferredEngine,
        mode: 'readonly',
        stageId: 'preflight',
        cwd: project.localRepoPath,
        policy: project.acpPolicy,
        prompt: [
          `Perform a readonly release preflight & store compliance audit for ${project.repoSlug}.`,
          `Target version=${version}, buildNumber=${buildNumber}, tag=${tag}.`,
          `Check pubspec.yaml, ios/macos entitlements/privacy descriptions, android build.gradle, windows MSIX, and Linux nfpm.`,
          `Return concise pass/warn/blocker bullet findings.`,
        ].join('\n'),
        onLog: log ? (lvl, msg) => log(lvl, msg) : undefined,
      })
    }

    const blockersCount = items.filter((i) => i.severity === 'blocker').length
    const warningsCount = items.filter((i) => i.severity === 'warn').length

    return {
      projectId: project.id,
      version,
      buildNumber,
      tag,
      passed: blockersCount === 0,
      blockersCount,
      warningsCount,
      credentialsReady,
      items,
      ...(acpAudit ? { acpAudit } : {}),
      checkedAt: new Date().toISOString(),
    }
  }
}
