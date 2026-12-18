/**
 * Domain types, contracts, and constants for `@ai-workspace-lab/dsh-release-orchestrator`.
 * Explicitly scoped to macOS, iOS, Android, Windows, and Linux (excluding HarmonyOS).
 */

export const PLUGIN_NAME = '@ai-workspace-lab/dsh-release-orchestrator' as const
export const PLUGIN_VERSION = '0.1.0' as const

export const RELEASE_PLATFORMS = [
  'macos',
  'ios',
  'android',
  'windows',
  'linux',
] as const

export type ReleasePlatform = (typeof RELEASE_PLATFORMS)[number]

export const FORBIDDEN_PLATFORMS = [
  'harmonyos',
  'ohos',
  'hap',
  'openharmony',
] as const

export const RELEASE_STAGES = [
  'preflight',
  'tag_and_freeze',
  'build_and_sign',
  'store_upload',
  'publish_artifacts',
  'sync_distribution_and_gitops',
  'verify_and_announce',
] as const

export type ReleaseStageId = (typeof RELEASE_STAGES)[number]

export type StageStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'cancelled'

export type RunStatus =
  | 'queued'
  | 'running'
  | 'paused_on_failure'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export type ExecutionBackend =
  | 'hybrid_self_hosted'
  | 'github_actions'
  | 'mixed'

export type PlatformBackend = 'local_mac' | 'remote_node' | 'github_actions'

// ============================================================================
// ACP / Headless Code Agent Integration & Model Map
// ============================================================================

export type AcpPresetEngine =
  | 'antigravity-acp'
  | 'codex-acp'
  | 'grok-build-acp'
  | 'gemini-acp'
  | 'custom'

export type AcpCodeAgentEngine = 'auto' | AcpPresetEngine

export type AcpCodeAgentMode = 'readonly' | 'worktree_repair'

export type AcpTaskKind =
  | 'build_and_test'
  | 'preflight_audit'
  | 'failure_diagnosis'
  | 'worktree_fix'
  | 'gitops_pr_prepare'
  | 'release_notes_draft'

export type ReasoningEffort = 'low' | 'light' | 'medium' | 'high'

export interface AcpEngineModelSpec {
  readonly engine: Exclude<AcpPresetEngine, 'custom'>
  readonly displayName: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffort
  readonly codexExecArgs?: readonly string[]
  readonly acpModelMatchers?: readonly string[]
  readonly acpReasoningMatchers?: readonly string[]
}

export type AcpBuildTestModelMap = Readonly<
  Record<Exclude<AcpPresetEngine, 'custom'>, AcpEngineModelSpec>
>

export type AcpTaskModelMap = Readonly<
  Record<
    AcpTaskKind,
    {
      readonly engine: AcpCodeAgentEngine
      readonly mode: AcpCodeAgentMode
      readonly model?: string
      readonly reasoningEffort?: ReasoningEffort
    }
  >
>

export interface AcpAgentPolicy {
  readonly enabled: boolean
  readonly preferredEngine: AcpCodeAgentEngine
  readonly allowWorktreeRepair: boolean
  readonly autoDiagnoseOnFailure: boolean
  readonly timeoutMs: number
  readonly verificationChecks?: readonly string[]
  readonly modelMap?: AcpBuildTestModelMap
  readonly taskModelMap?: AcpTaskModelMap
}

export interface AcpDetectedCliInfo {
  readonly engine: Exclude<AcpPresetEngine, 'custom'>
  readonly command: string
  readonly resolvedPath?: string
  readonly available: boolean
  readonly version?: string
  readonly transport: 'acp-stdio' | 'gemini-headless' | 'codex-exec-json'
  readonly acpReady?: boolean
  readonly authMethods?: readonly string[]
  readonly acpReason?: string
  readonly configuredModel?: AcpEngineModelSpec
}

export interface AcpStatusResponse {
  readonly source: 'dsh-subagent-acp' | 'builtin-fallback'
  readonly engines: readonly string[]
  readonly modes: readonly AcpCodeAgentMode[]
  readonly clis: readonly AcpDetectedCliInfo[]
  readonly recommendedEngine?: string
  readonly modelMap: AcpBuildTestModelMap
  readonly taskModelMap: AcpTaskModelMap
}

export interface AcpDispatchRecord {
  readonly dispatchId: string
  readonly stageId?: ReleaseStageId
  readonly platform?: ReleasePlatform
  readonly taskKind: AcpTaskKind
  readonly engineRequested: AcpCodeAgentEngine
  readonly engineResolved: string
  readonly mode: AcpCodeAgentMode
  readonly modelRequested?: string
  readonly reasoningEffortRequested?: ReasoningEffort
  readonly status: 'running' | 'succeeded' | 'failed'
  readonly startedAt: string
  readonly finishedAt?: string
  readonly durationMs?: number
  readonly summary: string
  readonly worktreeBranch?: string
  readonly diffStat?: string
  readonly changedFiles?: readonly string[]
  readonly allChecksPassed?: boolean
  readonly error?: string
}

// ============================================================================
// Project & Infrastructure Configuration (Zero Plaintext Secrets)
// ============================================================================

export interface RemoteBuildNodeConfig {
  readonly id: string
  readonly label?: string
  readonly os: 'linux' | 'windows' | 'macos'
  readonly arch: 'x64' | 'arm64' | 'universal'
  readonly transport: 'ssh' | 'woodpecker' | 'dsh_remote'
  readonly host: string
  readonly port?: number
  readonly user?: string
  readonly workspaceDir: string
  readonly enabled: boolean
}

export interface PlatformBuildSpec {
  readonly enabled: boolean
  readonly backend: PlatformBackend
  readonly nodeId?: string
  readonly formats: readonly string[]
  readonly uploadToStore: boolean
  readonly storeTrack?: string
  readonly workflowFile?: string
}

export interface StoreChannelEntry {
  readonly id: string
  readonly name: string
  readonly nameZh: string
  readonly status: 'live' | 'testflight' | 'coming_soon' | 'disabled'
  readonly url: string
  readonly availableInCn: boolean
  readonly note?: string
  readonly noteZh?: string
}

export interface ReleaseProjectConfig {
  readonly id: string
  readonly displayName: string
  readonly repoSlug: string
  readonly localRepoPath: string
  readonly defaultBranch: string
  readonly tagPattern: string
  readonly executionBackend: ExecutionBackend
  readonly platforms: Readonly<Record<ReleasePlatform, PlatformBuildSpec>>
  readonly remoteNodes: readonly RemoteBuildNodeConfig[]
  readonly githubActions: {
    readonly releaseWorkflow: string
    readonly enableHttpsPushFallback: boolean
    readonly maxNetworkRetries: number
  }
  readonly mirrors: {
    readonly r2BaseUrl: string
    readonly ossBaseUrl: string
    readonly matrixPath: string
    readonly downloadPageUrl: string
  }
  readonly distribution: {
    readonly repoSlug: string
    readonly localRepoPath?: string
    readonly refreshWorkflow: string
    readonly vaultOidcRole: string
  }
  readonly gitops: {
    readonly repoSlug: string
    readonly localRepoPath?: string
    readonly downloadChannelsPath: string
    readonly helmReleasePath: string
    readonly rolloutRevisionAnnotation: string
  }
  readonly storeLinks: Readonly<Partial<Record<ReleasePlatform, readonly StoreChannelEntry[]>>>
  readonly acpPolicy: AcpAgentPolicy
  readonly updatedAt: string
}

// ============================================================================
// Sanitized Credential Readiness (Fail-Closed View)
// ============================================================================

export interface CredentialProbeDetail {
  readonly ready: boolean
  readonly source: 'keychain' | 'vault' | 'gh_cli' | 'env' | 'file' | 'missing'
  readonly note?: string
}

export interface CredentialsReadiness {
  readonly appleCert: boolean
  readonly ascApiKey: boolean
  readonly googlePlayKey: boolean
  readonly windowsCert: boolean
  readonly vault: boolean
  readonly github: boolean
  readonly checkedAt: string
  readonly details: Readonly<Record<string, CredentialProbeDetail>>
}

// ============================================================================
// Preflight, Artifacts, State Machine, Logs, Ledger
// ============================================================================

export interface PreflightCheckItem {
  readonly id: string
  readonly category: 'git' | 'version' | 'toolchain' | 'credentials' | 'vault_oidc' | 'acp'
  readonly severity: 'pass' | 'warn' | 'blocker'
  readonly platform?: ReleasePlatform
  readonly title: string
  readonly message: string
  readonly remediation?: string
}

export interface PreflightReport {
  readonly projectId: string
  readonly version: string
  readonly buildNumber: number
  readonly tag: string
  readonly passed: boolean
  readonly blockersCount: number
  readonly warningsCount: number
  readonly credentialsReady: CredentialsReadiness
  readonly items: readonly PreflightCheckItem[]
  readonly acpAudit?: AcpDispatchRecord
  readonly checkedAt: string
}

export interface ReleaseArtifact {
  readonly platform: ReleasePlatform
  readonly arch: string
  readonly format: string
  readonly filename: string
  readonly localPath?: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly signed: boolean
  readonly notarized?: boolean
  readonly dsymVerified?: boolean
  readonly downloadUrls?: {
    readonly github?: string
    readonly r2?: string
    readonly oss?: string
  }
}

export interface StoreUploadOutcome {
  readonly target: 'testflight' | 'app_store' | 'google_play' | 'microsoft_store' | 'none'
  readonly track?: string
  readonly status: StageStatus
  readonly externalBuildId?: string
  readonly processingState?: string
  readonly message?: string
}

export interface PlatformRunState {
  readonly platform: ReleasePlatform
  readonly enabled: boolean
  readonly backend: PlatformBackend
  readonly status: StageStatus
  readonly startedAt?: string
  readonly finishedAt?: string
  readonly durationMs?: number
  readonly artifacts: readonly ReleaseArtifact[]
  readonly storeUpload?: StoreUploadOutcome
  readonly error?: string
}

export interface StageResult {
  readonly stageId: ReleaseStageId
  readonly status: StageStatus
  readonly attempts: number
  readonly startedAt?: string
  readonly finishedAt?: string
  readonly durationMs?: number
  readonly summary?: string
  readonly error?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface ReleaseLogEntry {
  readonly seq: number
  readonly timestamp: string
  readonly level: 'info' | 'warn' | 'error'
  readonly stageId?: ReleaseStageId
  readonly platform?: ReleasePlatform
  readonly source: 'orchestrator' | 'adapter' | 'acp'
  readonly message: string
}

export interface ReleaseRun {
  readonly runId: string
  readonly projectId: string
  readonly repoSlug: string
  readonly version: string
  readonly buildNumber: number
  readonly tag: string
  readonly dryRun: boolean
  readonly status: RunStatus
  readonly currentStage?: ReleaseStageId
  readonly createdAt: string
  readonly updatedAt: string
  readonly finishedAt?: string
  readonly credentialsReady: CredentialsReadiness
  readonly stages: Readonly<Record<ReleaseStageId, StageResult>>
  readonly platforms: Readonly<Record<ReleasePlatform, PlatformRunState>>
  readonly acpDispatches: readonly AcpDispatchRecord[]
  readonly artifactsReportPath?: string
  readonly announcementDraft?: {
    readonly zh: string
    readonly en: string
  }
  readonly storeLinksSnapshot?: Readonly<Partial<Record<ReleasePlatform, readonly StoreChannelEntry[]>>>
}

export interface ReleaseRunSummary {
  readonly runId: string
  readonly projectId: string
  readonly version: string
  readonly buildNumber: number
  readonly tag: string
  readonly dryRun: boolean
  readonly status: RunStatus
  readonly currentStage?: ReleaseStageId
  readonly createdAt: string
  readonly updatedAt: string
  readonly finishedAt?: string
}

export interface ImmutableLedgerEntry {
  readonly key: string
  readonly projectId: string
  readonly tag: string
  readonly buildNumber: number
  readonly artifacts: Readonly<
    Record<
      string,
      {
        readonly platform: ReleasePlatform
        readonly filename: string
        readonly sha256: string
        readonly recordedAt: string
      }
    >
  >
  readonly storeSubmissions: Readonly<
    Record<
      string,
      {
        readonly platform: ReleasePlatform
        readonly target: string
        readonly track?: string
        readonly externalBuildId?: string
        readonly submittedAt: string
      }
    >
  >
}

// ============================================================================
// Service / HTTP / Tool Input Contracts
// ============================================================================

export interface PreflightInput {
  readonly projectId: string
  readonly version?: string
  readonly buildNumber?: number
  readonly tag?: string
  readonly platforms?: readonly string[]
  readonly enableAcpAudit?: boolean
  readonly acpEngine?: AcpCodeAgentEngine
}

export interface CreateRunInput {
  readonly projectId: string
  readonly version: string
  readonly buildNumber: number
  readonly tag?: string
  readonly platforms?: readonly string[]
  readonly dryRun?: boolean
  readonly enableAcpAudit?: boolean
  readonly acpEngine?: AcpCodeAgentEngine
  readonly storeLinksOverride?: Readonly<Partial<Record<ReleasePlatform, readonly StoreChannelEntry[]>>>
  readonly autoStart?: boolean
}

export interface ResumeRunInput {
  readonly fromStage?: ReleaseStageId
  readonly retryPlatforms?: readonly string[]
  readonly acpAssist?: boolean
  readonly acpEngine?: AcpCodeAgentEngine
  readonly acpMode?: AcpCodeAgentMode
}

export interface AcpAssistInput {
  readonly taskKind: AcpTaskKind
  readonly engine?: AcpCodeAgentEngine
  readonly mode?: AcpCodeAgentMode
  readonly stageId?: ReleaseStageId
  readonly platform?: ReleasePlatform
  readonly prompt?: string
  readonly model?: string
  readonly reasoningEffort?: ReasoningEffort
  readonly checks?: readonly string[]
  readonly keepWorktree?: boolean
}

export function isReleasePlatform(value: unknown): value is ReleasePlatform {
  return typeof value === 'string' && (RELEASE_PLATFORMS as readonly string[]).includes(value)
}

export function assertSupportedPlatforms(platforms: readonly string[]): ReleasePlatform[] {
  const result: ReleasePlatform[] = []
  const seen = new Set<ReleasePlatform>()
  for (const raw of platforms) {
    const normalized = raw.trim().toLowerCase()
    if (!normalized) continue
    if ((FORBIDDEN_PLATFORMS as readonly string[]).includes(normalized) || normalized.includes('harmony')) {
      throw new Error(
        `Platform "${raw}" is explicitly excluded by release policy (HarmonyOS/OHOS is not supported; supported platforms: ${RELEASE_PLATFORMS.join(', ')})`,
      )
    }
    if (!isReleasePlatform(normalized)) {
      throw new Error(
        `Unsupported release platform "${raw}". Allowed platforms: ${RELEASE_PLATFORMS.join(', ')}`,
      )
    }
    if (!seen.has(normalized)) {
      seen.add(normalized)
      result.push(normalized)
    }
  }
  if (result.length === 0) {
    throw new Error('At least one supported release platform must be selected')
  }
  return result
}

export function isReleaseStageId(value: unknown): value is ReleaseStageId {
  return typeof value === 'string' && (RELEASE_STAGES as readonly string[]).includes(value)
}
