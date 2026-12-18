import type {
  AcpBuildTestModelMap,
  AcpTaskModelMap,
  ReleaseProjectConfig,
} from './types.js'

/**
 * Default Build & Test Model Map for ACP / Headless Code Agents:
 * - GPT 6.1 terra (light reasoning mode) -> codex-acp
 * - Grok 4.7 -> grok-build-acp
 * - Gemini 4 Hydrogen (low) -> antigravity-acp (agy)
 */
export const DEFAULT_ACP_BUILD_TEST_MODEL_MAP: AcpBuildTestModelMap = {
  'codex-acp': {
    engine: 'codex-acp',
    displayName: 'GPT 6.1 terra (light)',
    model: 'gpt-6.1-terra',
    reasoningEffort: 'light',
    codexExecArgs: ['-c', 'model_reasoning_effort="light"'],
    acpModelMatchers: ['gpt-6.1-terra', 'gpt-6.1', 'terra'],
    acpReasoningMatchers: ['light', 'low'],
  },
  'grok-build-acp': {
    engine: 'grok-build-acp',
    displayName: 'Grok 4.7',
    model: 'grok-4.7',
    acpModelMatchers: ['grok-4.7', 'grok 4.7', 'grok4.7'],
  },
  'antigravity-acp': {
    engine: 'antigravity-acp',
    displayName: 'Gemini 4 Hydrogen (low)',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    acpModelMatchers: ['gemini-4-hydrogen', 'gemini 4 hydrogen', 'hydrogen'],
    acpReasoningMatchers: ['low'],
  },
  'gemini-acp': {
    engine: 'gemini-acp',
    displayName: 'Gemini 4 Hydrogen (low)',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    acpModelMatchers: ['gemini-4-hydrogen', 'gemini-2.5-pro'],
    acpReasoningMatchers: ['low'],
  },
}

export const DEFAULT_ACP_TASK_MODEL_MAP: AcpTaskModelMap = {
  build_and_test: {
    engine: 'codex-acp',
    mode: 'worktree_repair',
    model: DEFAULT_ACP_BUILD_TEST_MODEL_MAP['codex-acp'].model,
    reasoningEffort: 'light',
  },
  preflight_audit: {
    engine: 'antigravity-acp',
    mode: 'readonly',
    model: DEFAULT_ACP_BUILD_TEST_MODEL_MAP['antigravity-acp'].model,
    reasoningEffort: 'low',
  },
  failure_diagnosis: {
    engine: 'grok-build-acp',
    mode: 'readonly',
    model: DEFAULT_ACP_BUILD_TEST_MODEL_MAP['grok-build-acp'].model,
  },
  worktree_fix: {
    engine: 'codex-acp',
    mode: 'worktree_repair',
    model: DEFAULT_ACP_BUILD_TEST_MODEL_MAP['codex-acp'].model,
    reasoningEffort: 'light',
  },
  gitops_pr_prepare: {
    engine: 'codex-acp',
    mode: 'worktree_repair',
    model: DEFAULT_ACP_BUILD_TEST_MODEL_MAP['codex-acp'].model,
    reasoningEffort: 'light',
  },
  release_notes_draft: {
    engine: 'antigravity-acp',
    mode: 'readonly',
    model: DEFAULT_ACP_BUILD_TEST_MODEL_MAP['antigravity-acp'].model,
    reasoningEffort: 'low',
  },
}

export const DEFAULT_TAG_PATTERN =
  '^(?:v\\d+\\.\\d+\\.\\d+(?:-\\d+)?|v\\d+\\.\\d+-\\d{4}\\.\\d{1,2}\\.\\d{1,2})$'

export function createDefaultXConnectProjectConfig(
  overrides: Partial<ReleaseProjectConfig> = {},
): ReleaseProjectConfig {
  const now = new Date().toISOString()
  return {
    id: 'xconnect',
    displayName: 'XConnect One (xconnect-app)',
    repoSlug: 'ai-workspace-xstream/xconnect-app',
    localRepoPath: '/Users/shenlan/workspaces/ai-workspace-xstream/xconnect-app',
    defaultBranch: 'main',
    tagPattern: DEFAULT_TAG_PATTERN,
    executionBackend: 'hybrid_self_hosted',
    platforms: {
      macos: {
        enabled: true,
        backend: 'local_mac',
        formats: ['dmg', 'pkg'],
        uploadToStore: false,
        storeTrack: 'direct',
        workflowFile: 'xconnect-multi-platform-release.yaml',
      },
      ios: {
        enabled: true,
        backend: 'local_mac',
        formats: ['ipa'],
        uploadToStore: true,
        storeTrack: 'testflight',
        workflowFile: 'xconnect-multi-platform-release.yaml',
      },
      android: {
        enabled: true,
        backend: 'remote_node',
        nodeId: 'linux-builder-1',
        formats: ['apk', 'aab'],
        uploadToStore: true,
        storeTrack: 'internal',
        workflowFile: 'xconnect-multi-platform-release.yaml',
      },
      windows: {
        enabled: true,
        backend: 'remote_node',
        nodeId: 'windows-builder-1',
        formats: ['msix', 'msi', 'zip'],
        uploadToStore: false,
        storeTrack: 'partner-center',
        workflowFile: 'windows-store-msix.yml',
      },
      linux: {
        enabled: true,
        backend: 'remote_node',
        nodeId: 'linux-builder-1',
        formats: ['AppImage', 'deb', 'rpm', 'tar.gz'],
        uploadToStore: false,
        storeTrack: 'apt-rpm',
        workflowFile: 'xconnect-multi-platform-release.yaml',
      },
    },
    remoteNodes: [
      {
        id: 'linux-builder-1',
        label: 'Linux Builder (x64/arm64)',
        os: 'linux',
        arch: 'x64',
        transport: 'ssh',
        host: 'linux-builder.svc.plus',
        port: 22,
        user: 'builder',
        workspaceDir: '/srv/builds/xconnect-app',
        enabled: true,
      },
      {
        id: 'windows-builder-1',
        label: 'Windows Builder (x64)',
        os: 'windows',
        arch: 'x64',
        transport: 'ssh',
        host: 'win-builder.svc.plus',
        port: 22,
        user: 'builder',
        workspaceDir: 'C:\\builds\\xconnect-app',
        enabled: true,
      },
    ],
    githubActions: {
      releaseWorkflow: 'xconnect-multi-platform-release.yaml',
      enableHttpsPushFallback: true,
      maxNetworkRetries: 3,
    },
    mirrors: {
      r2BaseUrl: 'https://dl.svc.plus',
      ossBaseUrl: 'https://cn-dl.svc.plus',
      matrixPath: '/releases/xconnect/release-matrix.json',
      downloadPageUrl: 'https://xconnect.svc.plus/download?product=xconnect',
    },
    distribution: {
      repoSlug: 'ai-workspace-infra/distribution',
      localRepoPath: '/Users/shenlan/workspaces/ai-workspace-lab/distribution',
      refreshWorkflow: 'xconnect-catalog-refresh.yml',
      vaultOidcRole: 'github-actions-distribution-catalog-prod',
    },
    gitops: {
      repoSlug: 'ai-workspace-infra/gitops',
      localRepoPath: '/Users/shenlan/workspaces/ai-workspace-infra/gitops',
      downloadChannelsPath: 'services/prod-k3s-v6/web-saas-prod/download-channels-configmap.yaml',
      helmReleasePath: 'services/prod-k3s-v6/web-saas-prod/helmrelease.yaml',
      rolloutRevisionAnnotation: 'delivery.svc.plus/rollout-revision',
    },
    storeLinks: {
      ios: [
        {
          id: 'app-store',
          name: 'App Store',
          nameZh: 'App Store（海外区）',
          status: 'testflight',
          url: 'https://testflight.apple.com/join/5gPuRsBr',
          availableInCn: false,
          note: 'iPhone · iPad · Mac · Public beta',
          noteZh: 'iPhone · iPad · Mac · 公测版本',
        },
        {
          id: 'testflight',
          name: 'TestFlight',
          nameZh: 'TestFlight 公测',
          status: 'testflight',
          url: 'https://testflight.apple.com/join/5gPuRsBr',
          availableInCn: true,
          note: 'iPhone · iPad · Mac · Public beta',
          noteZh: 'iPhone · iPad · Mac · 公测版本',
        },
      ],
      android: [
        {
          id: 'google-play',
          name: 'Google Play',
          nameZh: 'Google Play',
          status: 'live',
          url: 'https://play.google.com/store/apps/details?id=plus.svc.xconnect',
          availableInCn: false,
        },
        {
          id: 'google-play-testing',
          name: 'Google Play testing',
          nameZh: 'Google Play 测试',
          status: 'live',
          url: 'https://play.google.com/apps/testing/plus.svc.xconnect',
          availableInCn: false,
        },
      ],
      windows: [
        {
          id: 'microsoft-store',
          name: 'Microsoft Store',
          nameZh: 'Microsoft Store',
          status: 'coming_soon',
          url: '',
          availableInCn: true,
          note: 'Microsoft Store package in preparation; MSI/ZIP direct install is available.',
          noteZh: 'Microsoft Store 暂未上架，当前提供 MSI 与 ZIP 直装包。',
        },
      ],
      macos: [
        {
          id: 'mac-app-store',
          name: 'Mac App Store',
          nameZh: 'Mac App Store',
          status: 'coming_soon',
          url: '',
          availableInCn: false,
          note: 'Mac App Store listing in preparation; use DMG direct install meanwhile.',
          noteZh: 'Mac App Store 暂未上架，当前提供 DMG 直装包。',
        },
      ],
    },
    acpPolicy: {
      enabled: true,
      preferredEngine: 'auto',
      allowWorktreeRepair: true,
      autoDiagnoseOnFailure: true,
      timeoutMs: 300_000,
      verificationChecks: ['flutter analyze', 'flutter test'],
      modelMap: DEFAULT_ACP_BUILD_TEST_MODEL_MAP,
      taskModelMap: DEFAULT_ACP_TASK_MODEL_MAP,
    },
    updatedAt: now,
    ...overrides,
  }
}

export function createDefaultXWorkmateProjectConfig(
  overrides: Partial<ReleaseProjectConfig> = {},
): ReleaseProjectConfig {
  const now = new Date().toISOString()
  return {
    id: 'xworkmate',
    displayName: 'XWorkmate (xworkmate-app)',
    repoSlug: 'ai-workspace-lab/xworkmate-app',
    localRepoPath: '/Users/shenlan/workspaces/ai-workspace-lab/xworkmate-app',
    defaultBranch: 'main',
    tagPattern: DEFAULT_TAG_PATTERN,
    executionBackend: 'hybrid_self_hosted',
    platforms: {
      macos: {
        enabled: true,
        backend: 'local_mac',
        formats: ['dmg', 'pkg'],
        uploadToStore: false,
        storeTrack: 'direct',
        workflowFile: 'release.yml',
      },
      ios: {
        enabled: true,
        backend: 'local_mac',
        formats: ['ipa'],
        uploadToStore: true,
        storeTrack: 'testflight',
        workflowFile: 'release.yml',
      },
      android: {
        enabled: true,
        backend: 'remote_node',
        nodeId: 'linux-builder-1',
        formats: ['apk', 'aab'],
        uploadToStore: true,
        storeTrack: 'internal',
        workflowFile: 'release.yml',
      },
      windows: {
        enabled: true,
        backend: 'remote_node',
        nodeId: 'windows-builder-1',
        formats: ['msix', 'msi', 'zip'],
        uploadToStore: false,
        storeTrack: 'partner-center',
        workflowFile: 'release.yml',
      },
      linux: {
        enabled: true,
        backend: 'remote_node',
        nodeId: 'linux-builder-1',
        formats: ['AppImage', 'deb', 'rpm', 'tar.gz'],
        uploadToStore: false,
        storeTrack: 'apt-rpm',
        workflowFile: 'release.yml',
      },
    },
    remoteNodes: [
      {
        id: 'linux-builder-1',
        label: 'Linux Builder (x64/arm64)',
        os: 'linux',
        arch: 'x64',
        transport: 'ssh',
        host: 'linux-builder.svc.plus',
        port: 22,
        user: 'builder',
        workspaceDir: '/srv/builds/xworkmate-app',
        enabled: true,
      },
      {
        id: 'windows-builder-1',
        label: 'Windows Builder (x64)',
        os: 'windows',
        arch: 'x64',
        transport: 'ssh',
        host: 'win-builder.svc.plus',
        port: 22,
        user: 'builder',
        workspaceDir: 'C:\\builds\\xworkmate-app',
        enabled: true,
      },
    ],
    githubActions: {
      releaseWorkflow: 'release.yml',
      enableHttpsPushFallback: true,
      maxNetworkRetries: 3,
    },
    mirrors: {
      r2BaseUrl: 'https://dl.svc.plus',
      ossBaseUrl: 'https://cn-dl.svc.plus',
      matrixPath: '/releases/xworkmate/release-matrix.json',
      downloadPageUrl: 'https://xworkmate.svc.plus/download?product=xworkmate',
    },
    distribution: {
      repoSlug: 'ai-workspace-infra/distribution',
      localRepoPath: '/Users/shenlan/workspaces/ai-workspace-lab/distribution',
      refreshWorkflow: 'sync-distribution.yml',
      vaultOidcRole: 'github-actions-distribution-catalog-prod',
    },
    gitops: {
      repoSlug: 'ai-workspace-infra/gitops',
      localRepoPath: '/Users/shenlan/workspaces/ai-workspace-infra/gitops',
      downloadChannelsPath: 'services/prod-k3s-v6/web-saas-prod/download-channels-configmap.yaml',
      helmReleasePath: 'services/prod-k3s-v6/web-saas-prod/helmrelease.yaml',
      rolloutRevisionAnnotation: 'delivery.svc.plus/rollout-revision',
    },
    storeLinks: {},
    acpPolicy: {
      enabled: true,
      preferredEngine: 'auto',
      allowWorktreeRepair: true,
      autoDiagnoseOnFailure: true,
      timeoutMs: 300_000,
      verificationChecks: ['flutter analyze', 'flutter test'],
      modelMap: DEFAULT_ACP_BUILD_TEST_MODEL_MAP,
      taskModelMap: DEFAULT_ACP_TASK_MODEL_MAP,
    },
    updatedAt: now,
    ...overrides,
  }
}

export function createDefaultProjectPresets(): ReleaseProjectConfig[] {
  return [
    createDefaultXConnectProjectConfig(),
    createDefaultXWorkmateProjectConfig(),
  ]
}
