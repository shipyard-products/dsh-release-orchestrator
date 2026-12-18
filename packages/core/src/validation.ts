import {
  SUPPORTED_PLATFORMS,
  type PlatformId,
  type ReleaseProjectConfig,
} from './types.ts';
import { assertNoPlaintextSecrets } from './security/redactor.ts';

const SUPPORTED_PLATFORM_SET = new Set<string>(SUPPORTED_PLATFORMS);

const EXPLICITLY_EXCLUDED_PLATFORMS = new Set([
  'harmony',
  'harmonyos',
  'harmony-os',
  'ohos',
  'openharmony',
  'open-harmony',
  'hap',
]);

const TAG_PATTERNS: readonly RegExp[] = [
  // vMAJOR.MINOR.PATCH
  /^v\d+\.\d+\.\d+$/,
  // vMAJOR.MINOR.PATCH-BUILD (e.g. v1.1.4-21)
  /^v\d+\.\d+\.\d+-\d+$/,
  // vMAJOR.MINOR
  /^v\d+\.\d+$/,
  // vMAJOR.MINOR-YYYY.M.D (e.g. v1.2-2026.12.15 or v1.2-2026.5.1)
  /^v\d+\.\d+-\d{4}\.(?:0?[1-9]|1[0-2])\.(?:0?[1-9]|[12]\d|3[01])$/,
];

const PROJECT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const REPO_SLUG_PATTERN = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;

export function assertSupportedPlatforms(
  platforms: readonly string[],
): PlatformId[] {
  if (!Array.isArray(platforms) || platforms.length === 0) {
    throw new Error(
      `At least one supported platform is required. Supported platforms: ${SUPPORTED_PLATFORMS.join(', ')}.`,
    );
  }

  const result: PlatformId[] = [];
  const seen = new Set<PlatformId>();

  for (const rawPlatform of platforms) {
    if (typeof rawPlatform !== 'string' || rawPlatform.trim() === '') {
      throw new Error(
        `Invalid platform entry "${String(rawPlatform)}". Supported platforms: ${SUPPORTED_PLATFORMS.join(', ')}.`,
      );
    }

    const normalized = rawPlatform.trim().toLowerCase();

    if (
      EXPLICITLY_EXCLUDED_PLATFORMS.has(normalized) ||
      normalized.includes('harmony') ||
      normalized.includes('ohos')
    ) {
      throw new Error(
        `Platform "${rawPlatform}" is explicitly unsupported (HarmonyOS / OpenHarmony / OHOS / HAP are excluded). Supported platforms: ${SUPPORTED_PLATFORMS.join(', ')}.`,
      );
    }

    if (!SUPPORTED_PLATFORM_SET.has(normalized)) {
      throw new Error(
        `Unsupported platform "${rawPlatform}". Supported platforms: ${SUPPORTED_PLATFORMS.join(', ')}.`,
      );
    }

    const valid = normalized as PlatformId;
    if (!seen.has(valid)) {
      seen.add(valid);
      result.push(valid);
    }
  }

  return result;
}

export function validateReleaseTag(tag: string): boolean {
  if (typeof tag !== 'string') {
    return false;
  }
  const trimmed = tag.trim();
  if (trimmed !== tag || trimmed.length === 0) {
    return false;
  }
  return TAG_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function validateProjectConfig(project: ReleaseProjectConfig): void {
  if (!project || typeof project !== 'object') {
    throw new Error('Project configuration must be an object.');
  }

  assertNoPlaintextSecrets(project);

  if (
    typeof project.id !== 'string' ||
    !PROJECT_ID_PATTERN.test(project.id)
  ) {
    throw new Error(
      'Project "id" must be a non-empty alphanumeric slug (allowed: letters, digits, ".", "_", "-").',
    );
  }

  if (typeof project.name !== 'string' || project.name.trim() === '') {
    throw new Error('Project "name" must be a non-empty string.');
  }

  if (
    typeof project.appRepo !== 'string' ||
    !REPO_SLUG_PATTERN.test(project.appRepo.trim())
  ) {
    throw new Error(
      'Project "appRepo" must be a valid "owner/repo" slug (e.g. "ai-workspace-xstream/xconnect-app").',
    );
  }

  if (
    typeof project.defaultBranch !== 'string' ||
    project.defaultBranch.trim() === ''
  ) {
    throw new Error('Project "defaultBranch" must be a non-empty string.');
  }

  if (
    project.backend !== 'hybrid-local-remote' &&
    project.backend !== 'github-actions'
  ) {
    throw new Error(
      `Unsupported execution backend "${String(project.backend)}". Expected "hybrid-local-remote" or "github-actions".`,
    );
  }

  if (!project.platforms || typeof project.platforms !== 'object') {
    throw new Error('Project "platforms" configuration map is required.');
  }

  const platformKeys = Object.keys(project.platforms);
  assertSupportedPlatforms(platformKeys);

  const enabledPlatforms = platformKeys.filter((key) => {
    const cfg = project.platforms[key as PlatformId];
    return cfg && cfg.enabled === true;
  });

  if (enabledPlatforms.length === 0) {
    throw new Error(
      `Project "${project.id}" must enable at least one supported platform (${SUPPORTED_PLATFORMS.join(', ')}).`,
    );
  }

  assertSupportedPlatforms(enabledPlatforms);
}

export function createDefaultXConnectProject(): ReleaseProjectConfig {
  return {
    id: 'xconnect-app',
    name: 'XConnect App',
    appRepo: 'ai-workspace-xstream/xconnect-app',
    defaultBranch: 'main',
    backend: 'github-actions',
    githubWorkflow: 'build-and-release.yml',
    distributionRepo: 'ai-workspace-services/distribution',
    distributionWorkflow: 'xconnect-catalog-refresh.yml',
    gitopsRepo: 'ai-workspace-infra/gitops',
    gitopsChannelsFiles: [
      'services/prod-k3s-v6/web-saas-prod/download-channels-configmap.yaml',
    ],
    gitopsRolloutFile: 'services/prod-k3s-v6/web-saas-prod/helmrelease.yaml',
    downloadPageUrl: 'https://xconnect.svc.plus/download?product=xconnect',
    releaseMatrixUrl: 'https://dl.svc.plus/releases/xconnect/release-matrix.json',
    cnReleaseMatrixUrl:
      'https://cn-dl.svc.plus/releases/xconnect/release-matrix.json',
    credentialRefs: {
      appleTeamId: 'APPLE_TEAM_ID',
      ascKeyIdRef: 'ASC_KEY_ID',
      keychainProfile: 'AC_PASSWORD',
      vaultAddr: 'https://vault.svc.plus',
      vaultRoleRef: 'release-orchestrator',
      githubAuthMode: 'gh-cli',
    },
    platforms: {
      macos: {
        enabled: true,
        formats: ['dmg', 'pkg', 'zip'],
        runnerHost: 'local-mac',
        signingProfile: 'Developer ID Application',
        notarize: true,
        storeTarget: 'appstore',
        storeTrack: 'production',
      },
      windows: {
        enabled: true,
        formats: ['msix', 'exe'],
        runnerHost: 'remote-windows',
        storeTarget: 'microsoft-store',
        storeTrack: 'production',
        packageIdentity: 'XWorkTechnologiesLLC.XConnectVPN',
        storeDisplayName: 'XConnect',
        preInstallGuard: {
          enabled: true,
          processNames: ['xconnect-core', 'xconnect'],
          vpnInterfaceNames: ['XConnect'],
          allowDynamicSshOverride: true,
        },
      },
      linux: {
        enabled: true,
        formats: ['appimage', 'deb', 'tar.gz'],
        runnerHost: 'remote-linux',
        storeTarget: 'none',
      },
      ios: {
        enabled: true,
        formats: ['ipa'],
        runnerHost: 'local-mac',
        signingProfile: 'Apple Distribution',
        storeTarget: 'testflight',
        storeTrack: 'external',
      },
      android: {
        enabled: true,
        formats: ['aab', 'apk'],
        runnerHost: 'local-mac',
        storeTarget: 'google-play',
        storeTrack: 'production',
        expectedForegroundServiceType: 'systemExempted',
        handoffDir: '~/Desktop',
      },
    },
    storeChannels: {
      iosTestflightUrl: 'https://testflight.apple.com/join/5gPuRsBr',
      windowsStoreUrl: 'https://apps.microsoft.com/detail/9mx4zclgfk5h',
      androidPlayUrl: 'https://play.google.com/store/apps/details?id=plus.svc.xconnect',
    },
    reviewReadiness: {
      reviewAccountHint: 'review@svc.plus',
      expectedRegionNode: 'us-xconnect-01.svc.plus',
      backendServices: ['accounts', 'portal'],
      gitopsManifestPath: 'services/prod-k3s-v6/web-saas-prod/helmrelease.yaml',
      appleReviewGuideline: '2.1(b)',
      storePurchaseUrl: 'https://xconnect.svc.plus/panel/subscription',
    },
  };
}
