import type {
  ExecutionBackend,
  PlatformArtifact,
  PlatformId,
  ReleaseProjectConfig,
  ReleaseRun,
  StageId,
  StageStatus,
  StoreChannelConfig,
} from '@ai-workspace-lab/release-orchestrator-core';

export const PLUGIN_ID = 'release-orchestrator' as const;
export const DEFAULT_API_BASE_PATH = '/plugins/release-orchestrator' as const;

export const CLIENT_PLATFORMS = [
  'macos',
  'windows',
  'linux',
  'ios',
  'android',
] as const satisfies readonly PlatformId[];

export const EXCLUDED_PLATFORMS = [
  'harmonyos',
  'openharmony',
  'ohos',
  'hap',
] as const;

export const CLIENT_STAGES = [
  { id: 'preflight', order: 1, label: 'Preflight', labelZh: '发布前预检' },
  { id: 'tag_and_freeze', order: 2, label: 'Tag & Freeze', labelZh: '打标与冻结' },
  { id: 'build_and_sign', order: 3, label: 'Build & Sign', labelZh: '多端构建签名' },
  { id: 'store_upload', order: 4, label: 'Store Upload', labelZh: '商店提审上传' },
  { id: 'publish_artifacts', order: 5, label: 'Publish Artifacts', labelZh: '发布下载产物' },
  { id: 'sync_distribution_and_gitops', order: 6, label: 'Sync Distribution & GitOps', labelZh: '同步分发与 GitOps' },
  { id: 'verify_and_announce', order: 7, label: 'Verify & Announce', labelZh: '校验与发布公告' },
] as const satisfies ReadonlyArray<{
  id: StageId;
  order: number;
  label: string;
  labelZh: string;
}>;

const PLATFORM_LABELS: Record<PlatformId, string> = {
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
  ios: 'iOS',
  android: 'Android',
};

export type ClientSlotName =
  | 'sidebar.panellist'
  | 'main'
  | 'settings.section'
  | 'bot-team.catalog';

export interface BotTeamCatalogScenarioEntry {
  id: string;
  slot: 'bot-team.catalog';
  ownerPluginId: string;
  category: 'engineering';
  badgeZh: string;
  badgeEn: string;
  titleZh: string;
  titleEn: string;
  hasHumanGate: boolean;
}

export interface SidebarPanelEntry {
  id: string;
  slot: 'sidebar.panellist';
  label: string;
  labelEn: string;
  title: string;
  icon: string;
  order: number;
  targetViewId: string;
}

export interface MainViewActionDescriptor {
  id: string;
  label: string;
  method: 'GET' | 'POST' | 'PUT';
  path: string;
}

export interface MainViewDescriptor {
  id: string;
  pluginId: string;
  slot: 'main';
  title: string;
  titleEn: string;
  supportedPlatforms: readonly PlatformId[];
  excludedPlatforms: readonly string[];
  stages: typeof CLIENT_STAGES;
  apiRoutes: {
    state: string;
    projects: string;
    projectById: string;
    preflight: string;
    runs: string;
    runDetail: string;
    resume: string;
    cancel: string;
    verify: string;
    announce: string;
  };
  actions: MainViewActionDescriptor[];
  buildViewModel: typeof buildReleasePanelViewModel;
}

export interface SettingsFieldSchema {
  name: string;
  label: string;
  labelZh: string;
  type: 'text' | 'url' | 'select' | 'boolean' | 'string-array' | 'info';
  required?: boolean;
  defaultValue?: string | boolean | string[];
  options?: Array<{ value: string; label: string }>;
  placeholder?: string;
  description?: string;
}

export interface SettingsGroupSchema {
  id: string;
  title: string;
  titleZh: string;
  fields: SettingsFieldSchema[];
}

export interface SettingsSectionDescriptor {
  id: string;
  slot: 'settings.section';
  title: string;
  titleEn: string;
  containsSecrets: false;
  groups: SettingsGroupSchema[];
}

export type ClientSlotEntry =
  | SidebarPanelEntry
  | MainViewDescriptor
  | SettingsSectionDescriptor
  | BotTeamCatalogScenarioEntry;

export function createBotTeamCatalogEntries(): BotTeamCatalogScenarioEntry[] {
  return [
    {
      id: 'multi-platform-release-loop',
      slot: 'bot-team.catalog',
      ownerPluginId: PLUGIN_ID,
      category: 'engineering',
      badgeZh: '五端发版',
      badgeEn: '5-Platform Release',
      titleZh: '五端协同构建 & 合规发版闭环',
      titleEn: '5-Platform Build, Test & Release Loop',
      hasHumanGate: true,
    },
    {
      id: 'app-store-review-and-submission',
      slot: 'bot-team.catalog',
      ownerPluginId: PLUGIN_ID,
      category: 'engineering',
      badgeZh: '三端提审',
      badgeEn: '3-Store Review',
      titleZh: '三端应用商店提审、合规核验与 CUA 辅助上架',
      titleEn: '3-Store App Review, Compliance & CUA-Assisted Submission',
      hasHumanGate: true,
    },
  ];
}

export interface DshClientContext {
  registerSlot?: (slot: ClientSlotName, entry: ClientSlotEntry) => void;
  slots?: {
    register?: (slot: ClientSlotName, entry: ClientSlotEntry) => void;
  };
  locale?: {
    t?: (key: string, fallback?: string) => string;
  };
  apiBasePath?: string;
}

export interface PlatformMatrixRow {
  platform: PlatformId;
  label: string;
  enabled: boolean;
  runnerHost: string;
  formats: string[];
  storeTarget: string;
  storeTrack?: string;
  status: StageStatus;
  storeUploadStatus?: PlatformArtifact['storeUploadStatus'];
  artifactCount: number;
  artifacts: PlatformArtifact['files'];
  error?: string;
}

export interface StageProgressItem {
  id: StageId;
  order: number;
  label: string;
  labelZh: string;
  status: StageStatus;
  isCurrent: boolean;
  startedAt?: string;
  finishedAt?: string;
  message?: string;
  error?: string;
  logsCount: number;
}

export interface StoreChannelSummaryItem {
  channel: 'iosTestflight' | 'iosAppStore' | 'androidPlay' | 'windowsStore' | 'macAppStore';
  platform: PlatformId;
  label: string;
  url?: string;
  configured: boolean;
  uploadStatus?: PlatformArtifact['storeUploadStatus'];
}

export interface ReleasePanelViewModel {
  pluginId: typeof PLUGIN_ID;
  supportedPlatforms: readonly PlatformId[];
  excludedPlatforms: readonly string[];
  projects: Array<{
    id: string;
    name: string;
    appRepo: string;
    backend: ExecutionBackend;
    enabledPlatforms: PlatformId[];
  }>;
  activeProjectId: string | null;
  hasActiveRun: boolean;
  run: {
    runId: string;
    projectId: string;
    tag: string;
    version: string;
    buildNumber: number;
    status: ReleaseRun['status'];
    currentStage: StageId;
    backend: ExecutionBackend;
    dryRun: boolean;
    lastError?: string;
    releaseUrl?: string;
    workflowRunUrl?: string;
    distributionRunUrl?: string;
    gitopsPrUrl?: string;
  } | null;
  platformMatrix: PlatformMatrixRow[];
  stages: StageProgressItem[];
  progress: {
    completedStages: number;
    totalStages: number;
    percent: number;
  };
  resumeAction: {
    visible: boolean;
    enabled: boolean;
    label: string;
    labelZh: string;
    runId: string | null;
    targetStage: StageId | null;
    failedPlatforms: PlatformId[];
    endpoint: string | null;
  };
  storeChannels: {
    configuredCount: number;
    channels: StoreChannelSummaryItem[];
  };
}

function buildStoreChannelsSummary(
  storeChannels: StoreChannelConfig | undefined,
  run: ReleaseRun | null,
): ReleasePanelViewModel['storeChannels'] {
  const iosStatus = run?.platformArtifacts.ios?.storeUploadStatus;
  const androidStatus = run?.platformArtifacts.android?.storeUploadStatus;
  const windowsStatus = run?.platformArtifacts.windows?.storeUploadStatus;
  const macosStatus = run?.platformArtifacts.macos?.storeUploadStatus;

  const channels: StoreChannelSummaryItem[] = [
    {
      channel: 'iosTestflight',
      platform: 'ios',
      label: 'Apple TestFlight',
      url: storeChannels?.iosTestflightUrl,
      configured: Boolean(storeChannels?.iosTestflightUrl),
      uploadStatus: iosStatus,
    },
    {
      channel: 'iosAppStore',
      platform: 'ios',
      label: 'App Store',
      url: storeChannels?.iosAppStoreUrl,
      configured: Boolean(storeChannels?.iosAppStoreUrl),
      uploadStatus: iosStatus,
    },
    {
      channel: 'androidPlay',
      platform: 'android',
      label: 'Google Play',
      url: storeChannels?.androidPlayUrl,
      configured: Boolean(storeChannels?.androidPlayUrl),
      uploadStatus: androidStatus,
    },
    {
      channel: 'windowsStore',
      platform: 'windows',
      label: 'Microsoft Store',
      url: storeChannels?.windowsStoreUrl,
      configured: Boolean(storeChannels?.windowsStoreUrl),
      uploadStatus: windowsStatus,
    },
    {
      channel: 'macAppStore',
      platform: 'macos',
      label: 'Mac App Store',
      url: storeChannels?.macAppStoreUrl,
      configured: Boolean(storeChannels?.macAppStoreUrl),
      uploadStatus: macosStatus,
    },
  ];

  return {
    configuredCount: channels.filter((c) => c.configured).length,
    channels,
  };
}

/**
 * Pure view-model builder for the DSH main release panel.
 * Always presents the 5 supported platforms (macOS, Windows, Linux, iOS, Android),
 * explicitly excludes HarmonyOS/OpenHarmony, and computes 7-stage progress,
 * resume-from-failure action state, and TestFlight/Store channel summary.
 */
export function buildReleasePanelViewModel(
  run: ReleaseRun | null,
  projects: ReleaseProjectConfig[],
  apiBasePath: string = DEFAULT_API_BASE_PATH,
): ReleasePanelViewModel {
  const basePath = apiBasePath.replace(/\/+$/, '');
  const activeProject =
    (run ? projects.find((p) => p.id === run.projectId) : undefined) ??
    projects[0] ??
    null;

  const platformMatrix: PlatformMatrixRow[] = CLIENT_PLATFORMS.map((platform) => {
    const projectCfg = activeProject?.platforms?.[platform];
    const artifact = run?.platformArtifacts?.[platform];
    const isSelectedInRun = run ? run.platforms.includes(platform) : Boolean(projectCfg?.enabled);
    const defaultStatus: StageStatus = run
      ? isSelectedInRun
        ? 'pending'
        : 'skipped'
      : 'pending';

    return {
      platform,
      label: PLATFORM_LABELS[platform],
      enabled: projectCfg?.enabled ?? isSelectedInRun,
      runnerHost: projectCfg?.runnerHost ?? 'github-runner',
      formats: projectCfg?.formats ? [...projectCfg.formats] : [],
      storeTarget: projectCfg?.storeTarget ?? 'none',
      storeTrack: projectCfg?.storeTrack,
      status: artifact?.status ?? defaultStatus,
      storeUploadStatus: artifact?.storeUploadStatus,
      artifactCount: artifact?.files.length ?? 0,
      artifacts: artifact?.files ? [...artifact.files] : [],
      error: artifact?.error,
    };
  });

  const stages: StageProgressItem[] = CLIENT_STAGES.map((stageMeta) => {
    const record = run?.stages?.[stageMeta.id];
    return {
      id: stageMeta.id,
      order: stageMeta.order,
      label: stageMeta.label,
      labelZh: stageMeta.labelZh,
      status: record?.status ?? 'pending',
      isCurrent: run?.currentStage === stageMeta.id,
      startedAt: record?.startedAt,
      finishedAt: record?.finishedAt,
      message: record?.message,
      error: record?.error,
      logsCount: record?.logs.length ?? 0,
    };
  });

  const completedStages = stages.filter(
    (s) => s.status === 'passed' || s.status === 'skipped',
  ).length;
  const totalStages = CLIENT_STAGES.length;
  const percent = Math.round((completedStages / totalStages) * 100);

  const failedStage = stages.find((s) => s.status === 'failed')?.id ?? null;
  const failedPlatforms = platformMatrix
    .filter((row) => row.status === 'failed')
    .map((row) => row.platform);
  const canResume = Boolean(
    run && (run.status === 'failed' || run.status === 'canceled'),
  );

  return {
    pluginId: PLUGIN_ID,
    supportedPlatforms: CLIENT_PLATFORMS,
    excludedPlatforms: EXCLUDED_PLATFORMS,
    projects: projects.map((project) => ({
      id: project.id,
      name: project.name,
      appRepo: project.appRepo,
      backend: project.backend,
      enabledPlatforms: CLIENT_PLATFORMS.filter(
        (platform) => Boolean(project.platforms?.[platform]?.enabled),
      ),
    })),
    activeProjectId: activeProject?.id ?? null,
    hasActiveRun: Boolean(run),
    run: run
      ? {
          runId: run.runId,
          projectId: run.projectId,
          tag: run.tag,
          version: run.version,
          buildNumber: run.buildNumber,
          status: run.status,
          currentStage: run.currentStage,
          backend: run.backend,
          dryRun: run.dryRun,
          lastError: run.lastError,
          releaseUrl: run.releaseUrl,
          workflowRunUrl: run.workflowRunUrl,
          distributionRunUrl: run.distributionRunUrl,
          gitopsPrUrl: run.gitopsPrUrl,
        }
      : null,
    platformMatrix,
    stages,
    progress: {
      completedStages,
      totalStages,
      percent,
    },
    resumeAction: {
      visible: canResume,
      enabled: canResume,
      label: 'Resume from failure',
      labelZh: '从失败处恢复',
      runId: run?.runId ?? null,
      targetStage: failedStage ?? run?.currentStage ?? null,
      failedPlatforms,
      endpoint: run ? `${basePath}/runs/${run.runId}/resume` : null,
    },
    storeChannels: buildStoreChannelsSummary(activeProject?.storeChannels, run),
  };
}

export function createSettingsSectionDescriptor(): SettingsSectionDescriptor {
  return {
    id: PLUGIN_ID,
    slot: 'settings.section',
    title: '多端发版设置 / Release Orchestrator',
    titleEn: 'Release Orchestrator Settings',
    containsSecrets: false,
    groups: [
      {
        id: 'repository',
        title: 'Repository & Backend',
        titleZh: '仓库与执行后端',
        fields: [
          {
            name: 'appRepo',
            label: 'App Repository',
            labelZh: '应用仓库 (owner/repo)',
            type: 'text',
            required: true,
            placeholder: 'svc-design/xworkmate',
          },
          {
            name: 'defaultBranch',
            label: 'Default Branch',
            labelZh: '默认分支',
            type: 'text',
            defaultValue: 'main',
          },
          {
            name: 'backend',
            label: 'Execution Backend',
            labelZh: '执行后端',
            type: 'select',
            defaultValue: 'hybrid-local-remote',
            options: [
              { value: 'hybrid-local-remote', label: 'Hybrid Local + Remote SSH' },
              { value: 'github-actions', label: 'GitHub Actions' },
            ],
          },
        ],
      },
      {
        id: 'runners',
        title: 'Build Runners (local-mac / remote-linux / remote-windows)',
        titleZh: '多端构建节点',
        fields: [
          {
            name: 'runners.local-mac.enabled',
            label: 'local-mac Enabled (macOS / iOS)',
            labelZh: '启用 local-mac (macOS / iOS)',
            type: 'boolean',
            defaultValue: true,
          },
          {
            name: 'runners.local-mac.keychainProfile',
            label: 'local-mac Keychain Profile Name',
            labelZh: 'local-mac Keychain Profile 引用名',
            type: 'text',
            placeholder: 'AC_PASSWORD',
            description: 'Reference name only; actual credentials remain in OS Keychain.',
          },
          {
            name: 'runners.remote-linux.sshTarget',
            label: 'remote-linux SSH Target',
            labelZh: 'remote-linux SSH 目标',
            type: 'text',
            placeholder: 'builder@linux-build-01',
          },
          {
            name: 'runners.remote-windows.sshTarget',
            label: 'remote-windows SSH Target',
            labelZh: 'remote-windows SSH 目标',
            type: 'text',
            placeholder: 'builder@win-build-01',
          },
        ],
      },
      {
        id: 'distribution',
        title: 'Distribution & GitOps Sync',
        titleZh: '分发与 GitOps 同步',
        fields: [
          {
            name: 'distributionRepo',
            label: 'Distribution Repository',
            labelZh: '分发仓库',
            type: 'text',
            placeholder: 'svc-design/xworkmate-release',
          },
          {
            name: 'gitopsRepo',
            label: 'GitOps Repository',
            labelZh: 'GitOps 仓库',
            type: 'text',
            placeholder: 'svc-design/gitops',
          },
          {
            name: 'gitopsChannelsFiles',
            label: 'GitOps Channels Files',
            labelZh: 'GitOps 渠道清单路径',
            type: 'string-array',
            defaultValue: [],
          },
          {
            name: 'gitopsRolloutFile',
            label: 'GitOps Rollout File',
            labelZh: 'GitOps 发布文件',
            type: 'text',
          },
        ],
      },
      {
        id: 'storeChannels',
        title: 'Store Channels & Security Notice',
        titleZh: '应用商店链接与安全声明',
        fields: [
          {
            name: 'storeChannels.iosTestflightUrl',
            label: 'iOS TestFlight URL',
            labelZh: 'iOS TestFlight 链接',
            type: 'url',
          },
          {
            name: 'storeChannels.iosAppStoreUrl',
            label: 'iOS App Store URL',
            labelZh: 'iOS App Store 链接',
            type: 'url',
          },
          {
            name: 'storeChannels.androidPlayUrl',
            label: 'Google Play URL',
            labelZh: 'Google Play 链接',
            type: 'url',
          },
          {
            name: 'storeChannels.windowsStoreUrl',
            label: 'Microsoft Store URL',
            labelZh: 'Microsoft Store 链接',
            type: 'url',
          },
          {
            name: 'storeChannels.macAppStoreUrl',
            label: 'Mac App Store URL',
            labelZh: 'Mac App Store 链接',
            type: 'url',
          },
          {
            name: 'credentialSecurityNote',
            label: 'Credential Storage Policy',
            labelZh: '凭据安全策略',
            type: 'info',
            description:
              'Zero plaintext secrets: tokens, passwords, and .p8 keys are never stored in DSH plugin settings. Configure gh CLI, macOS Keychain, or Vault externally.',
          },
        ],
      },
    ],
  };
}

function registerClientSlot(
  ctx: DshClientContext,
  slot: ClientSlotName,
  entry: ClientSlotEntry,
): void {
  if (typeof ctx.registerSlot === 'function') {
    ctx.registerSlot(slot, entry);
    return;
  }
  if (ctx.slots && typeof ctx.slots.register === 'function') {
    ctx.slots.register(slot, entry);
    return;
  }
  throw new Error('DshClientContext must provide registerSlot or slots.register');
}

export function applyClient(clientCtx: DshClientContext): {
  pluginId: string;
  registeredSlots: ClientSlotName[];
} {
  const basePath = (clientCtx.apiBasePath ?? DEFAULT_API_BASE_PATH).replace(/\/+$/, '');
  const label = clientCtx.locale?.t?.('releaseOrchestrator.sidebar.label', '多端发版') ?? '多端发版';

  const sidebarEntry: SidebarPanelEntry = {
    id: PLUGIN_ID,
    slot: 'sidebar.panellist',
    label,
    labelEn: 'Release',
    title: '多端发版 / Release',
    icon: 'rocket',
    order: 60,
    targetViewId: 'release-orchestrator-main',
  };

  const mainEntry: MainViewDescriptor = {
    id: 'release-orchestrator-main',
    pluginId: PLUGIN_ID,
    slot: 'main',
    title: '多端发版编排',
    titleEn: 'Multi-Platform Release Orchestrator',
    supportedPlatforms: CLIENT_PLATFORMS,
    excludedPlatforms: EXCLUDED_PLATFORMS,
    stages: CLIENT_STAGES,
    apiRoutes: {
      state: `${basePath}/state`,
      projects: `${basePath}/projects`,
      projectById: `${basePath}/projects/:id`,
      preflight: `${basePath}/runs/preflight`,
      runs: `${basePath}/runs`,
      runDetail: `${basePath}/runs/:runId`,
      resume: `${basePath}/runs/:runId/resume`,
      cancel: `${basePath}/runs/:runId/cancel`,
      verify: `${basePath}/verify`,
      announce: `${basePath}/runs/:runId/announce`,
    },
    actions: [
      {
        id: 'preflight',
        label: '预检 / Preflight',
        method: 'POST',
        path: `${basePath}/runs/preflight`,
      },
      {
        id: 'start_run',
        label: '开始发版 / Start Release',
        method: 'POST',
        path: `${basePath}/runs`,
      },
      {
        id: 'resume_from_failure',
        label: '从失败处恢复 / Resume from Failure',
        method: 'POST',
        path: `${basePath}/runs/:runId/resume`,
      },
      {
        id: 'cancel_run',
        label: '取消发版 / Cancel',
        method: 'POST',
        path: `${basePath}/runs/:runId/cancel`,
      },
      {
        id: 'verify_release',
        label: '校验产物 / Verify',
        method: 'POST',
        path: `${basePath}/verify`,
      },
    ],
    buildViewModel: buildReleasePanelViewModel,
  };

  const settingsEntry = createSettingsSectionDescriptor();
  const catalogEntries = createBotTeamCatalogEntries();

  registerClientSlot(clientCtx, 'sidebar.panellist', sidebarEntry);
  registerClientSlot(clientCtx, 'main', mainEntry);
  registerClientSlot(clientCtx, 'settings.section', settingsEntry);
  for (const entry of catalogEntries) {
    registerClientSlot(clientCtx, 'bot-team.catalog', entry);
  }

  return {
    pluginId: PLUGIN_ID,
    registeredSlots: ['sidebar.panellist', 'main', 'settings.section', 'bot-team.catalog'],
  };
}
