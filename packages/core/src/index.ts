export { SUPPORTED_PLATFORMS, RELEASE_STAGES } from './types.ts';
export type {
  AcpEngineId,
  AcpModelSpec,
  AcpPolicyConfig,
  AnnouncementDraft,
  CredentialReadiness,
  DeviceGuardResult,
  DevicePreInstallGuardConfig,
  ExecutionBackend,
  ImmutableLedgerEntry,
  PlatformArtifact,
  PlatformBuildConfig,
  PlatformId,
  PreflightCheck,
  PreflightReport,
  ReleaseOrchestratorApi,
  ReleaseProjectConfig,
  ReleaseRun,
  ResumeRunInput,
  ReviewPackDraft,
  ReviewReadinessConfig,
  RunStatus,
  RunSummary,
  StageId,
  StageRecord,
  StageStatus,
  StartRunInput,
  StoreChannelConfig,
  StoreSubmissionMode,
  VerifyReleaseInput,
  VerifyReleaseReport,
} from './types.ts';

export {
  assertSupportedPlatforms,
  createDefaultXConnectProject,
  validateProjectConfig,
  validateReleaseTag,
} from './validation.ts';

export {
  assertNoPlaintextSecrets,
  redactObject,
  redactSecrets,
} from './security/redactor.ts';

export { probeCredentialReadiness } from './security/credentials.ts';

export {
  DEFAULT_ACP_MODEL_MAP,
  detectAcpEngines,
  scrubAcpEnv,
} from './acp/bridge.ts';

export { ImmutableReleaseError, SharedStateStore } from './store/state-store.ts';
export type { StateStoreOptions } from './store/state-store.ts';

export { NodeCommandRunner } from './adapters/command-runner.ts';
export type {
  CommandOptions,
  CommandResult,
  CommandRunner,
} from './adapters/command-runner.ts';

export {
  buildPreflightChecks,
  checkDeviceInstallGuard,
  computeMsiVersion,
  executeStage,
} from './adapters/stages.ts';
export type {
  StageExecutionContext,
  StageExecutionResult,
} from './adapters/stages.ts';

export { ReleaseOrchestrator } from './engine/orchestrator.ts';
export type { OrchestratorOptions } from './engine/orchestrator.ts';
