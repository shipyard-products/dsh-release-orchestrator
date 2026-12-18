import { randomUUID } from 'node:crypto';
import {
  NodeCommandRunner,
  type CommandRunner,
} from '../adapters/command-runner.ts';
import {
  buildPreflightChecks,
  checkDeviceInstallGuard,
  computeMsiVersion,
  executeStage,
} from '../adapters/stages.ts';
import {
  DEFAULT_ACP_MODEL_MAP,
  detectAcpEngines,
} from '../acp/bridge.ts';
import { probeCredentialReadiness } from '../security/credentials.ts';
import { redactSecrets } from '../security/redactor.ts';
import { SharedStateStore } from '../store/state-store.ts';
import {
  RELEASE_STAGES,
  type AcpEngineId,
  type AcpModelSpec,
  type AnnouncementDraft,
  type CredentialReadiness,
  type DeviceGuardResult,
  type ImmutableLedgerEntry,
  type PlatformId,
  type PreflightReport,
  type ReleaseOrchestratorApi,
  type ReleaseProjectConfig,
  type ReleaseRun,
  type ResumeRunInput,
  type ReviewPackDraft,
  type RunSummary,
  type StageId,
  type StageRecord,
  type StartRunInput,
  type VerifyReleaseInput,
  type VerifyReleaseReport,
} from '../types.ts';
import {
  assertSupportedPlatforms,
  validateProjectConfig,
  validateReleaseTag,
} from '../validation.ts';

export interface OrchestratorOptions {
  store?: SharedStateStore;
  runner?: CommandRunner;
  fetchFn?: typeof fetch;
}

interface InternalExecutionOptions {
  onlyPlatform?: PlatformId;
  simulateFailStage?: StageId;
  simulateFailPlatform?: PlatformId;
  humanApproved?: boolean;
  sshTargetOverrides?: Partial<Record<PlatformId, string>>;
}

function createInitialStages(): Record<StageId, StageRecord> {
  const stages = {} as Record<StageId, StageRecord>;
  for (const stageId of RELEASE_STAGES) {
    stages[stageId] = {
      id: stageId,
      status: 'pending',
      logs: [],
    };
  }
  return stages;
}

function getEnabledPlatforms(project: ReleaseProjectConfig): PlatformId[] {
  const enabled: string[] = [];
  for (const [platform, cfg] of Object.entries(project.platforms)) {
    if (cfg && cfg.enabled) {
      enabled.push(platform);
    }
  }
  return assertSupportedPlatforms(enabled);
}

export class ReleaseOrchestrator implements ReleaseOrchestratorApi {
  private readonly store: SharedStateStore;
  private readonly runner: CommandRunner;
  private readonly fetchFn: typeof fetch;
  private readonly pendingExecutions: Map<string, Promise<ReleaseRun>>;

  constructor(options?: OrchestratorOptions) {
    this.store = options?.store ?? new SharedStateStore();
    this.runner = options?.runner ?? new NodeCommandRunner();
    this.fetchFn = options?.fetchFn ?? globalThis.fetch;
    this.pendingExecutions = new Map();
  }

  async listProjects(): Promise<ReleaseProjectConfig[]> {
    return this.store.listProjects();
  }

  async saveProject(
    project: ReleaseProjectConfig,
  ): Promise<ReleaseProjectConfig> {
    validateProjectConfig(project);
    return this.store.saveProject(project);
  }

  async preflight(input: {
    projectId: string;
    tag: string;
    version: string;
    buildNumber: number;
    platforms?: PlatformId[];
  }): Promise<PreflightReport> {
    const project = await this.store.getProject(input.projectId);
    if (!project) {
      throw new Error(`Project "${input.projectId}" not found.`);
    }

    const platforms = input.platforms
      ? assertSupportedPlatforms(input.platforms)
      : getEnabledPlatforms(project);

    const checks = await buildPreflightChecks(
      project,
      {
        tag: input.tag,
        version: input.version,
        buildNumber: input.buildNumber,
        platforms,
      },
      this.runner,
      { dryRun: false },
    );

    return {
      projectId: project.id,
      tag: input.tag,
      version: input.version,
      buildNumber: input.buildNumber,
      platforms,
      ok: checks.every((c) => c.passed),
      checkedAt: new Date().toISOString(),
      checks,
    };
  }

  async startRun(input: StartRunInput): Promise<ReleaseRun> {
    const project = await this.store.getProject(input.projectId);
    if (!project) {
      throw new Error(`Project "${input.projectId}" not found.`);
    }

    validateProjectConfig(project);

    if (!validateReleaseTag(input.tag)) {
      throw new Error(
        `Invalid release tag "${input.tag}". Supported formats: vMAJOR.MINOR.PATCH, vMAJOR.MINOR.PATCH-BUILD, vMAJOR.MINOR, vMAJOR.MINOR-YYYY.M.D.`,
      );
    }

    if (typeof input.version !== 'string' || input.version.trim() === '') {
      throw new Error('Version must be a non-empty string.');
    }

    if (!Number.isInteger(input.buildNumber) || input.buildNumber <= 0) {
      throw new Error('buildNumber must be a positive integer.');
    }

    const platforms = input.platforms
      ? assertSupportedPlatforms(input.platforms)
      : getEnabledPlatforms(project);

    if (!input.dryRun) {
      await this.store.assertLedgerNotPublished(
        project.id,
        input.tag,
        input.buildNumber,
      );
    }

    const now = new Date().toISOString();
    const runId = `run_${Date.now()}_${randomUUID().slice(0, 8)}`;

    const initialRun: ReleaseRun = {
      runId,
      projectId: project.id,
      tag: input.tag,
      version: input.version,
      buildNumber: input.buildNumber,
      platforms,
      backend: project.backend,
      dryRun: input.dryRun ?? false,
      status: 'queued',
      currentStage: 'preflight',
      createdAt: now,
      updatedAt: now,
      requestedByHost: input.requestedByHost,
      stages: createInitialStages(),
      platformArtifacts: {},
    };

    const saved = await this.store.saveRun(initialRun);

    this.launchExecution(saved.runId, 'preflight', {
      simulateFailStage: input.simulateFailStage,
      simulateFailPlatform: input.simulateFailPlatform,
      humanApproved: input.humanApproved,
      sshTargetOverrides: input.sshTargetOverrides,
    });

    return saved;
  }

  async getRun(runId: string): Promise<ReleaseRun | null> {
    return this.store.getRun(runId);
  }

  async listRuns(projectId?: string): Promise<RunSummary[]> {
    return this.store.listRuns(projectId);
  }

  async waitForRun(runId: string): Promise<ReleaseRun> {
    const pending = this.pendingExecutions.get(runId);
    if (pending) {
      await pending;
    }
    const run = await this.store.getRun(runId);
    if (!run) {
      throw new Error(`Release run "${runId}" not found.`);
    }
    return run;
  }

  async resumeRun(runId: string, input?: ResumeRunInput): Promise<ReleaseRun> {
    const existing = await this.store.getRun(runId);
    if (!existing) {
      throw new Error(`Release run "${runId}" not found.`);
    }

    if (existing.status === 'running' || existing.status === 'queued') {
      throw new Error(
        `Release run "${runId}" is already "${existing.status}" and cannot be resumed.`,
      );
    }

    if (existing.status === 'succeeded') {
      throw new Error(
        `Release run "${runId}" already succeeded and does not need resuming.`,
      );
    }

    let startStage: StageId;
    if (input?.stage) {
      if (!RELEASE_STAGES.includes(input.stage)) {
        throw new Error(`Unsupported stage "${String(input.stage)}".`);
      }
      startStage = input.stage;
    } else {
      const failedOrCanceled = RELEASE_STAGES.find((stageId) => {
        const st = existing.stages[stageId]?.status;
        return (
          st === 'failed' ||
          st === 'canceled' ||
          st === 'awaiting_human_action' ||
          st === 'awaiting_human_approval'
        );
      });
      startStage = failedOrCanceled ?? existing.currentStage;
    }

    let onlyPlatform: PlatformId | undefined;
    if (input?.platform) {
      const [validated] = assertSupportedPlatforms([input.platform]);
      if (!existing.platforms.includes(validated)) {
        throw new Error(
          `Platform "${validated}" is not part of release run "${runId}" (${existing.platforms.join(', ')}).`,
        );
      }
      onlyPlatform = validated;
    }

    const startIdx = RELEASE_STAGES.indexOf(startStage);

    const updated = await this.store.updateRun(runId, (current) => {
      const now = new Date().toISOString();
      const nextStages = { ...current.stages };

      for (let i = startIdx; i < RELEASE_STAGES.length; i++) {
        const stageId = RELEASE_STAGES[i];
        const prev = nextStages[stageId];
        if (
          i === startIdx ||
          prev.status !== 'passed' ||
          input?.stage !== undefined
        ) {
          nextStages[stageId] = {
            ...prev,
            status: 'pending',
            error: undefined,
            finishedAt: undefined,
            logs: [
              ...prev.logs,
              `[${now}] Resuming stage "${stageId}"${onlyPlatform && i === startIdx ? ` (platform=${onlyPlatform})` : ''}`,
            ],
          };
        }
      }

      const nextArtifacts = { ...current.platformArtifacts };
      if (onlyPlatform && nextArtifacts[onlyPlatform]) {
        const art = nextArtifacts[onlyPlatform]!;
        nextArtifacts[onlyPlatform] = {
          ...art,
          error: undefined,
          status:
            startStage === 'build_and_sign' ? 'pending' : art.status,
          storeUploadStatus:
            startStage === 'store_upload' ? undefined : art.storeUploadStatus,
        };
      }

      return {
        ...current,
        dryRun: input?.dryRun ?? current.dryRun,
        status: 'running',
        currentStage: startStage,
        lastError: undefined,
        finishedAt: undefined,
        updatedAt: now,
        stages: nextStages,
        platformArtifacts: nextArtifacts,
      };
    });

    this.launchExecution(runId, startStage, {
      onlyPlatform,
      humanApproved: input?.humanApproved,
      sshTargetOverrides: input?.sshTargetOverrides,
    });
    return updated;
  }

  async cancelRun(runId: string): Promise<ReleaseRun> {
    const existing = await this.store.getRun(runId);
    if (!existing) {
      throw new Error(`Release run "${runId}" not found.`);
    }

    if (existing.status === 'succeeded') {
      throw new Error(
        `Release run "${runId}" has already succeeded and cannot be canceled.`,
      );
    }

    if (existing.status === 'canceled') {
      return existing;
    }

    return this.store.updateRun(runId, (current) => {
      if (current.status === 'succeeded' || current.status === 'canceled') {
        return current;
      }
      const now = new Date().toISOString();
      const nextStages = { ...current.stages };
      const curStage = nextStages[current.currentStage];
      if (curStage && (curStage.status === 'running' || curStage.status === 'pending')) {
        nextStages[current.currentStage] = {
          ...curStage,
          status: 'canceled',
          finishedAt: now,
          logs: [...curStage.logs, `[${now}] Stage canceled by user.`],
        };
      }
      return {
        ...current,
        status: 'canceled',
        finishedAt: now,
        updatedAt: now,
        stages: nextStages,
      };
    });
  }

  async verifyRelease(
    input: VerifyReleaseInput,
  ): Promise<VerifyReleaseReport> {
    const project = await this.store.getProject(input.projectId);
    if (!project) {
      throw new Error(`Project "${input.projectId}" not found.`);
    }

    const dryRun = input.dryRun ?? false;
    const checks: PreflightCheck[] = [];

    const tagValid = validateReleaseTag(input.tag);
    checks.push({
      id: 'tag-format',
      title: 'Release tag format',
      passed: tagValid,
      detail: tagValid
        ? `Tag "${input.tag}" is valid.`
        : `Tag "${input.tag}" is invalid.`,
    });

    const releaseUrl = `https://github.com/${project.appRepo}/releases/tag/${input.tag}`;
    const endpoints: Array<{ id: string; title: string; url?: string }> = [
      { id: 'github-release', title: 'GitHub Release page', url: releaseUrl },
      {
        id: 'release-matrix',
        title: 'Primary release-matrix.json',
        url: project.releaseMatrixUrl,
      },
      {
        id: 'cn-release-matrix',
        title: 'CN mirror release-matrix.json',
        url: project.cnReleaseMatrixUrl,
      },
      {
        id: 'download-page',
        title: 'Public download page',
        url: project.downloadPageUrl,
      },
    ];

    for (const ep of endpoints) {
      if (!ep.url) {
        continue;
      }
      if (dryRun) {
        checks.push({
          id: ep.id,
          title: ep.title,
          passed: true,
          detail: `[dry-run] Simulated HTTP 200 OK for ${ep.url}`,
        });
        continue;
      }

      try {
        const res = await this.fetchFn(ep.url, {
          method: 'GET',
          signal: AbortSignal.timeout(5_000),
        });
        checks.push({
          id: ep.id,
          title: ep.title,
          passed: res.ok,
          detail: `HTTP ${res.status} from ${ep.url}`,
          remediation: res.ok
            ? undefined
            : `Ensure ${ep.url} is published and reachable.`,
        });
      } catch (err) {
        checks.push({
          id: ep.id,
          title: ep.title,
          passed: false,
          detail: `Request failed for ${ep.url}: ${err instanceof Error ? err.message : String(err)}`,
          remediation: `Check network connectivity and deployment status for ${ep.url}.`,
        });
      }
    }

    return {
      projectId: project.id,
      tag: input.tag,
      ok: checks.every((c) => c.passed),
      checkedAt: new Date().toISOString(),
      checks,
    };
  }

  async generateAnnouncement(runId: string): Promise<AnnouncementDraft> {
    const run = await this.store.getRun(runId);
    if (!run) {
      throw new Error(`Release run "${runId}" not found.`);
    }
    const project = await this.store.getProject(run.projectId);
    if (!project) {
      throw new Error(`Project "${run.projectId}" not found.`);
    }

    const releaseUrl =
      run.releaseUrl ??
      `https://github.com/${project.appRepo}/releases/tag/${run.tag}`;
    const downloadPageUrl = project.downloadPageUrl;
    const platformList = run.platforms.join(', ');

    const zhLines: string[] = [
      `【版本发布】${project.name} ${run.tag}（v${run.version} Build ${run.buildNumber}）已发布`,
      `支持平台：${platformList}`,
      `GitHub Release：${releaseUrl}`,
    ];
    if (downloadPageUrl) {
      zhLines.push(`官方下载页：${downloadPageUrl}`);
    }
    if (project.storeChannels?.iosTestflightUrl) {
      zhLines.push(`iOS TestFlight：${project.storeChannels.iosTestflightUrl}`);
    }
    if (project.storeChannels?.iosAppStoreUrl) {
      zhLines.push(`iOS App Store：${project.storeChannels.iosAppStoreUrl}`);
    }
    if (project.storeChannels?.androidPlayUrl) {
      zhLines.push(`Google Play：${project.storeChannels.androidPlayUrl}`);
    }
    if (project.storeChannels?.windowsStoreUrl) {
      zhLines.push(`Microsoft Store：${project.storeChannels.windowsStoreUrl}`);
    }

    const enLines: string[] = [
      `[Release] ${project.name} ${run.tag} (v${run.version} Build ${run.buildNumber}) is now available!`,
      `Supported platforms: ${platformList}`,
      `GitHub Release: ${releaseUrl}`,
    ];
    if (downloadPageUrl) {
      enLines.push(`Download page: ${downloadPageUrl}`);
    }
    if (project.storeChannels?.iosTestflightUrl) {
      enLines.push(`iOS TestFlight: ${project.storeChannels.iosTestflightUrl}`);
    }
    if (project.storeChannels?.iosAppStoreUrl) {
      enLines.push(`iOS App Store: ${project.storeChannels.iosAppStoreUrl}`);
    }
    if (project.storeChannels?.androidPlayUrl) {
      enLines.push(`Google Play: ${project.storeChannels.androidPlayUrl}`);
    }
    if (project.storeChannels?.windowsStoreUrl) {
      enLines.push(`Microsoft Store: ${project.storeChannels.windowsStoreUrl}`);
    }

    return {
      runId: run.runId,
      projectId: project.id,
      tag: run.tag,
      releaseUrl,
      downloadPageUrl,
      zh: redactSecrets(zhLines.join('\n')),
      en: redactSecrets(enLines.join('\n')),
    };
  }

  async getCredentialReadiness(): Promise<CredentialReadiness> {
    return probeCredentialReadiness(this.runner);
  }

  async getAcpStatus(): Promise<{
    checkedAt: string;
    availableEngines: AcpEngineId[];
    modelMap: Record<AcpEngineId, AcpModelSpec>;
  }> {
    return detectAcpEngines(this.runner);
  }

  async listLedgerEntries(projectId?: string): Promise<ImmutableLedgerEntry[]> {
    return this.store.listLedgerEntries(projectId);
  }

  async checkDeviceInstallGuard(input: {
    projectId: string;
    platform: PlatformId;
    sshTargetOverride?: string;
    dryRun?: boolean;
  }): Promise<DeviceGuardResult> {
    const project = await this.store.getProject(input.projectId);
    if (!project) {
      throw new Error(`Project "${input.projectId}" not found.`);
    }
    return checkDeviceInstallGuard({
      project,
      platform: input.platform,
      runner: this.runner,
      sshTargetOverride: input.sshTargetOverride,
      dryRun: input.dryRun,
    });
  }

  async generateReviewPack(runId: string): Promise<ReviewPackDraft> {
    const run = await this.store.getRun(runId);
    if (!run) {
      throw new Error(`Release run "${runId}" not found.`);
    }
    const project = await this.store.getProject(run.projectId);
    if (!project) {
      throw new Error(`Project "${run.projectId}" not found.`);
    }

    const rr = project.reviewReadiness;
    const regionNode = rr?.expectedRegionNode ?? 'us-xconnect-01.svc.plus';
    const purchaseUrl =
      rr?.storePurchaseUrl ??
      project.downloadPageUrl ??
      'https://xconnect.svc.plus/panel/subscription';
    const reviewAccount = rr?.reviewAccountHint ?? 'review@svc.plus';
    const msiVersion = computeMsiVersion(run.version, run.buildNumber);
    const winIdentity =
      project.platforms.windows?.packageIdentity ??
      'XWorkTechnologiesLLC.XConnectVPN';
    const winDisplay =
      project.platforms.windows?.storeDisplayName ?? project.name;
    const playReleaseName = `${run.buildNumber} (${run.version})`.slice(0, 50);

    const guideline21bDraftEn = [
      'Hello App Review Team,',
      '',
      `Thank you for reviewing ${project.name} (${run.version}, Build ${run.buildNumber}). Please find the details of our business model below:`,
      '1. Users may self-host nodes and import configurations at no cost, without mandatory account registration.',
      `2. Optional managed network acceleration plans are available through the web user portal (${purchaseUrl}) and are not bundled as mandatory In-App Purchases in this release.`,
      `3. For verification, please sign in using the protected App Review demo credentials in App Review Information, select the "${regionNode}" node, connect, verify reachability in Safari, and disconnect.`,
    ].join('\n');

    const playNotes = [
      '<en-US>',
      `${project.name} ${run.version} (${run.buildNumber}):`,
      '- Align foreground service declaration (systemExempted) and adaptive icon presentation',
      '- Stability, tunnel cleanup, and connection reliability improvements',
      '</en-US>',
    ].join('\n');

    const handoffMarkdown = [
      `# ${project.name} ${run.tag} Review & Store Handoff`,
      '',
      '- **Human Gate**: Required before clicking Submit for Review or sending App Review replies.',
      `- **Backend / GitOps**: ${(rr?.backendServices ?? ['accounts', 'portal']).join(', ')} (${rr?.gitopsManifestPath ?? 'gitops managed'})`,
      `- **Review Account**: \`${reviewAccount}\` -> node \`${regionNode}\` (never commit password/UUID/session)`,
      `- **Windows MSIX**: Identity \`${winIdentity}\` / Display \`${winDisplay}\` / Version \`${msiVersion}\``,
      `- **Google Play**: Release Name \`${playReleaseName}\` (${playReleaseName.length}/50), ForegroundService \`${project.platforms.android?.expectedForegroundServiceType ?? 'systemExempted'}\``,
    ].join('\n');

    return {
      runId: run.runId,
      projectId: project.id,
      tag: run.tag,
      version: run.version,
      buildNumber: run.buildNumber,
      generatedAt: new Date().toISOString(),
      humanApprovalRequired: true,
      apple: {
        reviewNotesEn: redactSecrets(
          `Sign in with demo account (${reviewAccount}), choose node ${regionNode}, connect, test Safari, and disconnect.`,
        ),
        guideline21bDraftEn: redactSecrets(guideline21bDraftEn),
        reviewAccountRotationChecklist: [
          `Verify ${reviewAccount} quota & ${regionNode} sync returns HTTP 200 (not 403 / quota_exhausted).`,
          'Rotate the protected review account password in Portal admin after dialog screenshots or token rotation before final Apple submission.',
          'Never embed plaintext password, raw UUID, or bearer token in Git or App Review notes sent outside App Review Information.',
        ],
      },
      googlePlay: {
        releaseName: playReleaseName,
        releaseNameLengthOk: playReleaseName.length > 0 && playReleaseName.length <= 50,
        releaseNotesEnUs: redactSecrets(playNotes),
        foregroundServiceDeclaration:
          project.platforms.android?.expectedForegroundServiceType ?? 'systemExempted',
      },
      microsoftStore: {
        packageIdentity: winIdentity,
        storeDisplayName: winDisplay,
        msiVersion,
        releaseNotesEn: `${project.name} ${run.version} (${msiVersion}) stability & DNS tunnel probe improvements.`,
      },
      handoffMarkdown: redactSecrets(handoffMarkdown),
    };
  }

  private launchExecution(
    runId: string,
    startStage: StageId,
    opts: InternalExecutionOptions,
  ): void {
    const execPromise = this.executeFromStage(runId, startStage, opts).finally(
      () => {
        if (this.pendingExecutions.get(runId) === execPromise) {
          this.pendingExecutions.delete(runId);
        }
      },
    );
    this.pendingExecutions.set(runId, execPromise);
  }

  private async executeFromStage(
    runId: string,
    startStage: StageId,
    opts: InternalExecutionOptions,
  ): Promise<ReleaseRun> {
    const startIdx = RELEASE_STAGES.indexOf(startStage);

    // Yield one microtask so startRun/resumeRun callers receive the initial handle before mutations begin
    await Promise.resolve();

    let latestRun = await this.store.getRun(runId);
    if (!latestRun) {
      throw new Error(`Release run "${runId}" not found.`);
    }

    const project = await this.store.getProject(latestRun.projectId);
    if (!project) {
      throw new Error(`Project "${latestRun.projectId}" not found.`);
    }

    for (let i = startIdx; i < RELEASE_STAGES.length; i++) {
      const stageId = RELEASE_STAGES[i];

      // Check cancellation before starting stage
      const currentSnapshot = await this.store.getRun(runId);
      if (!currentSnapshot || currentSnapshot.status === 'canceled') {
        return currentSnapshot ?? latestRun;
      }

      // Skip already passed stages unless explicitly resuming a stage with platform filter
      if (
        currentSnapshot.stages[stageId]?.status === 'passed' &&
        !(i === startIdx && opts.onlyPlatform)
      ) {
        continue;
      }

      const stageStartedAt = new Date().toISOString();
      latestRun = await this.store.updateRun(runId, (cur) => {
        if (cur.status === 'canceled') {
          return cur;
        }
        return {
          ...cur,
          status: 'running',
          currentStage: stageId,
          updatedAt: stageStartedAt,
          stages: {
            ...cur.stages,
            [stageId]: {
              ...cur.stages[stageId],
              status: 'running',
              startedAt: cur.stages[stageId].startedAt ?? stageStartedAt,
              error: undefined,
            },
          },
        };
      });

      if (latestRun.status === 'canceled') {
        return latestRun;
      }

      const stageLogs: string[] = [];
      const stageResult = await executeStage(stageId, {
        project,
        run: latestRun,
        runner: this.runner,
        fetchFn: this.fetchFn,
        onlyPlatform: i === startIdx ? opts.onlyPlatform : undefined,
        simulateFailStage: opts.simulateFailStage,
        simulateFailPlatform: opts.simulateFailPlatform,
        humanApproved: opts.humanApproved,
        sshTargetOverrides: opts.sshTargetOverrides,
        log: (msg) => {
          stageLogs.push(
            `[${new Date().toISOString()}] ${redactSecrets(msg)}`,
          );
        },
      });

      const stageFinishedAt = new Date().toISOString();

      latestRun = await this.store.updateRun(runId, (cur) => {
        if (cur.status === 'canceled') {
          return cur;
        }
        const prevStage = cur.stages[stageId];
        const mergedLogs = [...prevStage.logs, ...stageLogs];
        const nextArtifacts = stageResult.platformArtifacts
          ? { ...cur.platformArtifacts, ...stageResult.platformArtifacts }
          : cur.platformArtifacts;

        if (stageResult.status === 'failed') {
          const safeError = redactSecrets(
            stageResult.error ?? `Stage "${stageId}" failed.`,
          );
          return {
            ...cur,
            status: 'failed',
            currentStage: stageId,
            updatedAt: stageFinishedAt,
            finishedAt: stageFinishedAt,
            lastError: safeError,
            releaseUrl: stageResult.releaseUrl ?? cur.releaseUrl,
            workflowRunUrl: stageResult.workflowRunUrl ?? cur.workflowRunUrl,
            distributionRunUrl:
              stageResult.distributionRunUrl ?? cur.distributionRunUrl,
            gitopsPrUrl: stageResult.gitopsPrUrl ?? cur.gitopsPrUrl,
            platformArtifacts: nextArtifacts,
            stages: {
              ...cur.stages,
              [stageId]: {
                ...prevStage,
                status: 'failed',
                finishedAt: stageFinishedAt,
                error: safeError,
                logs: mergedLogs,
              },
            },
          };
        }

        if (
          stageResult.status === 'awaiting_human_action' ||
          stageResult.status === 'awaiting_human_approval'
        ) {
          const pausedStatus = stageResult.status;
          return {
            ...cur,
            status: pausedStatus,
            currentStage: stageId,
            updatedAt: stageFinishedAt,
            platformArtifacts: nextArtifacts,
            stages: {
              ...cur.stages,
              [stageId]: {
                ...prevStage,
                status: pausedStatus,
                finishedAt: stageFinishedAt,
                message: stageResult.message,
                error: undefined,
                logs: mergedLogs,
              },
            },
          };
        }

        const isLastStage = i === RELEASE_STAGES.length - 1;
        return {
          ...cur,
          status: isLastStage ? 'succeeded' : 'running',
          currentStage: stageId,
          updatedAt: stageFinishedAt,
          finishedAt: isLastStage ? stageFinishedAt : undefined,
          releaseUrl: stageResult.releaseUrl ?? cur.releaseUrl,
          workflowRunUrl: stageResult.workflowRunUrl ?? cur.workflowRunUrl,
          distributionRunUrl:
            stageResult.distributionRunUrl ?? cur.distributionRunUrl,
          gitopsPrUrl: stageResult.gitopsPrUrl ?? cur.gitopsPrUrl,
          platformArtifacts: nextArtifacts,
          stages: {
            ...cur.stages,
            [stageId]: {
              ...prevStage,
              status: 'passed',
              finishedAt: stageFinishedAt,
              message: stageResult.message,
              error: undefined,
              logs: mergedLogs,
            },
          },
        };
      });

      if (
        latestRun.status === 'failed' ||
        latestRun.status === 'canceled' ||
        latestRun.status === 'awaiting_human_action' ||
        latestRun.status === 'awaiting_human_approval'
      ) {
        return latestRun;
      }

      if (stageId === 'publish_artifacts' && !latestRun.dryRun && latestRun.stages.publish_artifacts.status === 'passed') {
        const digests: Partial<Record<PlatformId, string[]>> = {};
        for (const [plat, art] of Object.entries(latestRun.platformArtifacts)) {
          if (art?.files?.length) {
            digests[plat as PlatformId] = art.files.map((f) => f.sha256);
          }
        }
        await this.store.recordLedgerEntry({
          projectId: latestRun.projectId,
          tag: latestRun.tag,
          version: latestRun.version,
          buildNumber: latestRun.buildNumber,
          status: 'published',
          publishedAt: stageFinishedAt,
          runId: latestRun.runId,
          releaseUrl: latestRun.releaseUrl,
          digests,
        });
      }
    }

    return latestRun;
  }
}
