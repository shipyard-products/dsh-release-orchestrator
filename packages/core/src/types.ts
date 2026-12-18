export const SUPPORTED_PLATFORMS = [
  'macos',
  'windows',
  'linux',
  'ios',
  'android',
] as const;

export type PlatformId = (typeof SUPPORTED_PLATFORMS)[number];

export const RELEASE_STAGES = [
  'preflight',
  'tag_and_freeze',
  'build_and_sign',
  'store_upload',
  'publish_artifacts',
  'sync_distribution_and_gitops',
  'verify_and_announce',
] as const;

export type StageId = (typeof RELEASE_STAGES)[number];

export type ExecutionBackend = 'hybrid-local-remote' | 'github-actions';

export type StageStatus =
  | 'pending'
  | 'running'
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'canceled'
  | 'awaiting_human_approval'
  | 'awaiting_human_action';

export type RunStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'canceled'
  | 'awaiting_human_approval'
  | 'awaiting_human_action';

export type StoreSubmissionMode = 'api' | 'cua-assisted' | 'manual-handoff';

export interface DevicePreInstallGuardConfig {
  enabled: boolean;
  processNames?: string[];
  vpnInterfaceNames?: string[];
  allowDynamicSshOverride?: boolean;
}

export interface PlatformBuildConfig {
  enabled: boolean;
  formats: string[];
  runnerHost: 'local-mac' | 'remote-linux' | 'remote-windows' | 'github-runner';
  sshTarget?: string;
  signingProfile?: string;
  notarize?: boolean;
  storeTarget?: 'testflight' | 'appstore' | 'google-play' | 'microsoft-store' | 'none';
  storeTrack?: string;
  submissionMode?: StoreSubmissionMode;
  handoffDir?: string;
  packageIdentity?: string;
  storeDisplayName?: string;
  uploadKeySha1?: string;
  uploadKeySha256?: string;
  uploadKeyValidAfter?: string;
  expectedForegroundServiceType?: 'systemExempted' | 'dataSync' | 'none';
  preInstallGuard?: DevicePreInstallGuardConfig;
}

export interface ReviewReadinessConfig {
  reviewAccountHint?: string;
  expectedRegionNode?: string;
  backendServices?: string[];
  gitopsManifestPath?: string;
  appleReviewGuideline?: string;
  storePurchaseUrl?: string;
}

export type AcpEngineId =
  | 'codex-acp'
  | 'grok-build-acp'
  | 'antigravity-acp'
  | 'gemini-acp';

export interface AcpModelSpec {
  engine: AcpEngineId;
  displayName: string;
  model: string;
  reasoningEffort?: 'low' | 'light' | 'medium' | 'high';
  binaryCandidates: string[];
}

export interface AcpPolicyConfig {
  enabled: boolean;
  preferredEngine?: AcpEngineId | 'auto';
  allowWorktreeRepair?: boolean;
  modelMap?: Partial<Record<AcpEngineId, AcpModelSpec>>;
}

export interface ImmutableLedgerEntry {
  projectId: string;
  tag: string;
  version: string;
  buildNumber: number;
  status: 'published';
  publishedAt: string;
  runId: string;
  releaseUrl?: string;
  digests: Partial<Record<PlatformId, string[]>>;
}

export interface DeviceGuardResult {
  projectId: string;
  platform: PlatformId;
  host: string;
  safeToInstall: boolean;
  activeProcesses: string[];
  activeVpnInterfaces: string[];
  requiresHumanApproval: boolean;
  checkedAt: string;
  message: string;
}

export interface ReviewPackDraft {
  runId: string;
  projectId: string;
  tag: string;
  version: string;
  buildNumber: number;
  generatedAt: string;
  humanApprovalRequired: true;
  apple: {
    reviewNotesEn: string;
    guideline21bDraftEn: string;
    reviewAccountRotationChecklist: string[];
  };
  googlePlay: {
    releaseName: string;
    releaseNameLengthOk: boolean;
    releaseNotesEnUs: string;
    foregroundServiceDeclaration: string;
  };
  microsoftStore: {
    packageIdentity: string;
    storeDisplayName: string;
    msiVersion: string;
    releaseNotesEn: string;
  };
  handoffMarkdown: string;
}

export interface StoreChannelConfig {
  iosTestflightUrl?: string;
  iosAppStoreUrl?: string;
  androidPlayUrl?: string;
  windowsStoreUrl?: string;
  macAppStoreUrl?: string;
}

export interface ReleaseProjectConfig {
  id: string;
  name: string;
  appRepo: string;
  localRepoPath?: string;
  defaultBranch: string;
  backend: ExecutionBackend;
  githubWorkflow?: string;
  distributionRepo?: string;
  distributionWorkflow?: string;
  gitopsRepo?: string;
  gitopsChannelsFiles?: string[];
  gitopsRolloutFile?: string;
  downloadPageUrl?: string;
  releaseMatrixUrl?: string;
  cnReleaseMatrixUrl?: string;
  credentialRefs?: {
    appleTeamId?: string;
    ascKeyIdRef?: string;
    keychainProfile?: string;
    vaultAddr?: string;
    vaultRoleRef?: string;
    githubAuthMode?: 'gh-cli' | 'env';
  };
  platforms: Record<PlatformId, PlatformBuildConfig>;
  storeChannels?: StoreChannelConfig;
  reviewReadiness?: ReviewReadinessConfig;
  acpPolicy?: AcpPolicyConfig;
}

export interface PreflightCheck {
  id: string;
  title: string;
  passed: boolean;
  detail: string;
  remediation?: string;
}

export interface PreflightReport {
  projectId: string;
  tag: string;
  version: string;
  buildNumber: number;
  platforms: PlatformId[];
  ok: boolean;
  checkedAt: string;
  checks: PreflightCheck[];
}

export interface PlatformArtifact {
  platform: PlatformId;
  status: StageStatus;
  files: Array<{
    name: string;
    format: string;
    path?: string;
    sha256: string;
    sizeBytes?: number;
  }>;
  storeUploadStatus?: 'uploaded' | 'processing' | 'skipped' | 'failed';
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface StageRecord {
  id: StageId;
  status: StageStatus;
  startedAt?: string;
  finishedAt?: string;
  message?: string;
  error?: string;
  logs: string[];
}

export interface ReleaseRun {
  runId: string;
  projectId: string;
  tag: string;
  version: string;
  buildNumber: number;
  platforms: PlatformId[];
  backend: ExecutionBackend;
  dryRun: boolean;
  status: RunStatus;
  currentStage: StageId;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  requestedByHost?: 'dsh' | 'agy' | 'codex' | 'gpt' | 'grok' | 'cli';
  releaseUrl?: string;
  workflowRunUrl?: string;
  distributionRunUrl?: string;
  gitopsPrUrl?: string;
  stages: Record<StageId, StageRecord>;
  platformArtifacts: Partial<Record<PlatformId, PlatformArtifact>>;
  lastError?: string;
}

export interface RunSummary {
  runId: string;
  projectId: string;
  tag: string;
  version: string;
  buildNumber: number;
  status: RunStatus;
  currentStage: StageId;
  dryRun: boolean;
  createdAt: string;
  updatedAt: string;
  requestedByHost?: ReleaseRun['requestedByHost'];
}

export interface CredentialReadiness {
  checkedAt: string;
  githubCli: { ready: boolean; detail: string };
  npmCli?: { ready: boolean; detail: string };
  vaultToken: { ready: boolean; detail: string };
  appleNotaryKeychain: { ready: boolean; detail: string };
  fastforge: { ready: boolean; detail: string };
  fastlane: { ready: boolean; detail: string };
}

export interface AnnouncementDraft {
  runId: string;
  projectId: string;
  tag: string;
  releaseUrl?: string;
  downloadPageUrl?: string;
  zh: string;
  en: string;
}

export interface StartRunInput {
  projectId: string;
  tag: string;
  version: string;
  buildNumber: number;
  platforms?: PlatformId[];
  dryRun?: boolean;
  requestedByHost?: ReleaseRun['requestedByHost'];
  simulateFailStage?: StageId;
  simulateFailPlatform?: PlatformId;
  sshTargetOverrides?: Partial<Record<PlatformId, string>>;
  allowDisconnectActiveVpn?: boolean;
  humanApproved?: boolean;
}

export interface ResumeRunInput {
  stage?: StageId;
  platform?: PlatformId;
  dryRun?: boolean;
  sshTargetOverrides?: Partial<Record<PlatformId, string>>;
  allowDisconnectActiveVpn?: boolean;
  humanApproved?: boolean;
}

export interface VerifyReleaseInput {
  projectId: string;
  tag: string;
  dryRun?: boolean;
}

export interface VerifyReleaseReport {
  projectId: string;
  tag: string;
  ok: boolean;
  checkedAt: string;
  checks: PreflightCheck[];
}

export interface ReleaseOrchestratorApi {
  listProjects(): Promise<ReleaseProjectConfig[]>;
  saveProject(project: ReleaseProjectConfig): Promise<ReleaseProjectConfig>;
  preflight(input: {
    projectId: string;
    tag: string;
    version: string;
    buildNumber: number;
    platforms?: PlatformId[];
  }): Promise<PreflightReport>;
  startRun(input: StartRunInput): Promise<ReleaseRun>;
  getRun(runId: string): Promise<ReleaseRun | null>;
  listRuns(projectId?: string): Promise<RunSummary[]>;
  resumeRun(runId: string, input?: ResumeRunInput): Promise<ReleaseRun>;
  cancelRun(runId: string): Promise<ReleaseRun>;
  verifyRelease(input: VerifyReleaseInput): Promise<VerifyReleaseReport>;
  generateAnnouncement(runId: string): Promise<AnnouncementDraft>;
  generateReviewPack(runId: string): Promise<ReviewPackDraft>;
  checkDeviceInstallGuard(input: {
    projectId: string;
    platform: PlatformId;
    sshTargetOverride?: string;
    dryRun?: boolean;
  }): Promise<DeviceGuardResult>;
  getAcpStatus(): Promise<{
    checkedAt: string;
    availableEngines: AcpEngineId[];
    modelMap: Record<AcpEngineId, AcpModelSpec>;
  }>;
  listLedgerEntries(projectId?: string): Promise<ImmutableLedgerEntry[]>;
  getCredentialReadiness(): Promise<CredentialReadiness>;
}
