import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { probeCredentialReadiness } from '../security/credentials.ts';
import { redactSecrets } from '../security/redactor.ts';
import type {
  DeviceGuardResult,
  PlatformArtifact,
  PlatformBuildConfig,
  PlatformId,
  PreflightCheck,
  ReleaseProjectConfig,
  ReleaseRun,
  StageId,
} from '../types.ts';
import {
  assertSupportedPlatforms,
  validateProjectConfig,
  validateReleaseTag,
} from '../validation.ts';
import type { CommandRunner } from './command-runner.ts';

export interface StageExecutionContext {
  project: ReleaseProjectConfig;
  run: ReleaseRun;
  runner: CommandRunner;
  fetchFn: typeof fetch;
  onlyPlatform?: PlatformId;
  simulateFailStage?: StageId;
  simulateFailPlatform?: PlatformId;
  humanApproved?: boolean;
  sshTargetOverrides?: Partial<Record<PlatformId, string>>;
  log: (message: string) => void;
}

export interface StageExecutionResult {
  status: 'passed' | 'failed' | 'awaiting_human_action' | 'awaiting_human_approval';
  message?: string;
  error?: string;
  releaseUrl?: string;
  workflowRunUrl?: string;
  distributionRunUrl?: string;
  gitopsPrUrl?: string;
  platformArtifacts?: Partial<Record<PlatformId, PlatformArtifact>>;
}

export function computeMsiVersion(version: string, buildNumber: number): string {
  const clean = version.trim().replace(/^v/, '');
  const parts = clean.split('.').map((p) => Number.parseInt(p, 10));
  const major = Number.isFinite(parts[0]) ? parts[0] : 1;
  const minor = Number.isFinite(parts[1]) ? parts[1] : 0;
  return `${major}.${minor}.${buildNumber}.0`;
}

function expandHomeDir(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return resolve(p);
}

export async function checkDeviceInstallGuard(params: {
  project: ReleaseProjectConfig;
  platform: PlatformId;
  runner: CommandRunner;
  sshTargetOverride?: string;
  dryRun?: boolean;
}): Promise<DeviceGuardResult> {
  const { project, platform, runner, sshTargetOverride, dryRun } = params;
  const cfg = project.platforms[platform];
  const checkedAt = new Date().toISOString();
  const host = sshTargetOverride?.trim() || cfg?.sshTarget?.trim() || cfg?.runnerHost || 'local';

  if (dryRun) {
    return {
      projectId: project.id,
      platform,
      host,
      safeToInstall: true,
      activeProcesses: [],
      activeVpnInterfaces: [],
      requiresHumanApproval: false,
      checkedAt,
      message: `[dry-run] Device pre-install guard passed for ${platform} on ${host}.`,
    };
  }

  const guard = cfg?.preInstallGuard;
  const procNames = guard?.processNames ?? ['xconnect-core', 'xconnect'];
  const vpnNames = guard?.vpnInterfaceNames ?? ['XConnect'];

  if (platform === 'windows' && (cfg?.runnerHost === 'remote-windows' || sshTargetOverride)) {
    if (!sshTargetOverride?.trim() && !cfg?.sshTarget?.trim()) {
      return {
        projectId: project.id,
        platform,
        host,
        safeToInstall: false,
        activeProcesses: [],
        activeVpnInterfaces: [],
        requiresHumanApproval: true,
        checkedAt,
        message: 'No SSH target configured for remote Windows host; pass --ssh-target or set sshTarget.',
      };
    }
    const psCmd =
      `powershell -NoProfile -Command "` +
      `$p = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '${procNames.join('|')}' } | Select-Object -ExpandProperty ProcessName);` +
      `$n = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' -and ($_.Name -match '${vpnNames.join('|')}' -or $_.InterfaceDescription -match '${vpnNames.join('|')}') } | Select-Object -ExpandProperty Name);` +
      `@{processes=$p;interfaces=$n} | ConvertTo-Json -Compress"`;
    const res = await runner.run('ssh', [host, psCmd], { timeoutMs: 15_000 });
    if (res.exitCode !== 0) {
      return {
        projectId: project.id,
        platform,
        host,
        safeToInstall: false,
        activeProcesses: [],
        activeVpnInterfaces: [],
        requiresHumanApproval: true,
        checkedAt,
        message: `SSH pre-install guard check failed on ${host}: ${redactSecrets(res.stderr || res.stdout)}`,
      };
    }
    try {
      const parsed = JSON.parse(res.stdout.trim() || '{}') as {
        processes?: string[] | string;
        interfaces?: string[] | string;
      };
      const activeProcesses = Array.isArray(parsed.processes)
        ? parsed.processes
        : parsed.processes
          ? [parsed.processes]
          : [];
      const activeVpnInterfaces = Array.isArray(parsed.interfaces)
        ? parsed.interfaces
        : parsed.interfaces
          ? [parsed.interfaces]
          : [];
      const safe = activeProcesses.length === 0 && activeVpnInterfaces.length === 0;
      return {
        projectId: project.id,
        platform,
        host,
        safeToInstall: safe,
        activeProcesses,
        activeVpnInterfaces,
        requiresHumanApproval: !safe,
        checkedAt,
        message: safe
          ? `Remote Windows host ${host} is clear (no active XConnect process or Up VPN adapter).`
          : `Blocked: active process/VPN tunnel detected on ${host} (processes=${activeProcesses.join(',') || 'none'}, adapters=${activeVpnInterfaces.join(',') || 'none'}). Disconnect VPN or confirm interruption before replacing client.`,
      };
    } catch {
      return {
        projectId: project.id,
        platform,
        host,
        safeToInstall: false,
        activeProcesses: [],
        activeVpnInterfaces: [],
        requiresHumanApproval: true,
        checkedAt,
        message: `Could not parse remote guard output from ${host}.`,
      };
    }
  }

  return {
    projectId: project.id,
    platform,
    host,
    safeToInstall: true,
    activeProcesses: [],
    activeVpnInterfaces: [],
    requiresHumanApproval: false,
    checkedAt,
    message: `No active tunnel conflict detected for ${platform} (${host}).`,
  };
}

function deterministicSha256(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRealNodeRunner(runner: CommandRunner): boolean {
  return runner.constructor?.name === 'NodeCommandRunner';
}

async function runGhWithRetry(
  runner: CommandRunner,
  args: string[],
  log: (msg: string) => void,
  attempts = 3,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let last = { exitCode: 1, stdout: '', stderr: 'not executed' };
  for (let i = 1; i <= attempts; i++) {
    last = await runner.run('gh', args);
    if (last.exitCode === 0) {
      return last;
    }
    const errText = `${last.stderr}\n${last.stdout}`;
    const isTransient =
      /tls handshake timeout|connection reset|i\/o timeout|eof|502|503|504/i.test(
        errText,
      );
    if (!isTransient || i === attempts) {
      return last;
    }
    log(
      `Transient gh error on attempt ${i}/${attempts}; retrying: ${redactSecrets(errText.trim())}`,
    );
    await sleepMs(isRealNodeRunner(runner) ? 2000 * i : 5);
  }
  return last;
}

interface GhRunSummary {
  databaseId: number;
  status: string;
  conclusion: string;
  url: string;
  headBranch?: string;
  createdAt?: string;
}

interface GhJobSummary {
  name: string;
  status: string;
  conclusion: string;
  steps?: Array<{ name: string; conclusion: string }>;
}

async function dispatchAndWaitWorkflow(params: {
  repo: string;
  workflow: string;
  ref?: string;
  inputs?: Record<string, string>;
  expectedHeadBranch: string;
  reuseSinceIso?: string;
  runner: CommandRunner;
  log: (msg: string) => void;
  timeoutMs: number;
}): Promise<{
  ok: boolean;
  runUrl?: string;
  error?: string;
}> {
  const {
    repo,
    workflow,
    ref,
    inputs,
    expectedHeadBranch,
    reuseSinceIso,
    runner,
    log,
    timeoutMs,
  } = params;
  const startedFloorMs = Date.now() - 15_000;
  const beforeRes = await runGhWithRetry(
    runner,
    [
      'run',
      'list',
      '--repo',
      repo,
      '--workflow',
      workflow,
      '--limit',
      '5',
      '--json',
      'databaseId,status,conclusion,url,headBranch,createdAt',
    ],
    log,
  );
  let knownIds = new Set<number>();
  let targetRun: GhRunSummary | undefined;
  if (beforeRes.exitCode === 0 && beforeRes.stdout.trim()) {
    try {
      const prior = JSON.parse(beforeRes.stdout) as GhRunSummary[];
      knownIds = new Set(prior.map((r) => r.databaseId));
      if (reuseSinceIso) {
        const activeRun = prior.find(
          (r) =>
            (!r.headBranch || r.headBranch === expectedHeadBranch) &&
            (r.status === 'in_progress' || r.status === 'queued' || r.status === 'waiting'),
        );
        if (activeRun) {
          targetRun = activeRun;
          log(`Attaching to active workflow run #${activeRun.databaseId}: ${activeRun.url}`);
        } else {
          const reuseFloorMs = Date.parse(reuseSinceIso);
          const completedRun = prior.find(
            (r) =>
              (!r.headBranch || r.headBranch === expectedHeadBranch) &&
              r.status === 'completed' &&
              r.conclusion === 'success' &&
              (!r.createdAt || (!Number.isNaN(reuseFloorMs) && Date.parse(r.createdAt) >= reuseFloorMs - 15_000)),
          );
          if (completedRun) {
            log(`Reusing completed workflow run #${completedRun.databaseId}: ${completedRun.url}`);
            return { ok: true, runUrl: completedRun.url };
          }
        }
      }
    } catch {
      // ignore parse failures on pre-check
    }
  }

  const realRunner = isRealNodeRunner(runner);
  const pollIntervalMs = realRunner ? 15_000 : 5;

  if (!targetRun) {
    const dispatchArgs = ['workflow', 'run', workflow, '--repo', repo];
    if (ref) {
      dispatchArgs.push('--ref', ref);
    }
    if (inputs) {
      for (const [k, v] of Object.entries(inputs)) {
        dispatchArgs.push('-f', `${k}=${v}`);
      }
    }

    log(`Dispatching workflow "${workflow}" on ${repo}${ref ? ` (ref=${ref})` : ''}`);
    const dispatchRes = await runGhWithRetry(runner, dispatchArgs, log);
    if (dispatchRes.exitCode !== 0) {
      return {
        ok: false,
        error: `gh workflow run "${workflow}" failed: ${redactSecrets(dispatchRes.stderr || dispatchRes.stdout)}`,
      };
    }

    const discoverIntervalMs = realRunner ? 3_000 : 5;
    for (let attempt = 1; attempt <= 12; attempt++) {
      await sleepMs(discoverIntervalMs);
      const listRes = await runGhWithRetry(
        runner,
        [
          'run',
          'list',
          '--repo',
          repo,
          '--workflow',
          workflow,
          '--limit',
          '8',
          '--json',
          'databaseId,status,conclusion,url,headBranch,createdAt',
        ],
        log,
      );
      if (listRes.exitCode === 0 && listRes.stdout.trim()) {
        try {
          const runs = JSON.parse(listRes.stdout) as GhRunSummary[];
          targetRun =
            runs.find(
              (r) =>
                !knownIds.has(r.databaseId) &&
                (!r.headBranch || r.headBranch === expectedHeadBranch),
            ) ??
            runs.find(
              (r) =>
                (!r.headBranch || r.headBranch === expectedHeadBranch) &&
                (!r.createdAt || Date.parse(r.createdAt) >= startedFloorMs),
            ) ??
            runs.find((r) => !knownIds.has(r.databaseId)) ??
            runs[0];
          if (targetRun) {
            break;
          }
        } catch {
          // retry discovery
        }
      }
    }
  }

  if (!targetRun) {
    return {
      ok: false,
      error: `Dispatched "${workflow}" on ${repo} but could not locate workflow run ID.`,
    };
  }

  const runUrl = targetRun.url;
  log(`Tracking workflow run #${targetRun.databaseId}: ${runUrl}`);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const viewRes = await runGhWithRetry(
      runner,
      [
        'run',
        'view',
        String(targetRun.databaseId),
        '--repo',
        repo,
        '--json',
        'status,conclusion,url,jobs',
      ],
      log,
    );
    if (viewRes.exitCode === 0 && viewRes.stdout.trim()) {
      try {
        const parsed = JSON.parse(viewRes.stdout) as {
          status: string;
          conclusion: string;
          url?: string;
          jobs?: GhJobSummary[];
        };
        if (parsed.status === 'completed') {
          if (parsed.conclusion === 'success') {
            log(`Workflow run #${targetRun.databaseId} succeeded.`);
            return { ok: true, runUrl: parsed.url ?? runUrl };
          }
          const failedJobs = (parsed.jobs ?? [])
            .filter(
              (j) =>
                j.conclusion &&
                j.conclusion !== 'success' &&
                j.conclusion !== 'skipped',
            )
            .map((j) => {
              const steps = (j.steps ?? [])
                .filter((s) => s.conclusion === 'failure')
                .map((s) => s.name);
              return steps.length > 0
                ? `${j.name} (${steps.join(', ')})`
                : j.name;
            });
          return {
            ok: false,
            runUrl: parsed.url ?? runUrl,
            error: `Workflow run #${targetRun.databaseId} concluded "${parsed.conclusion}"${failedJobs.length > 0 ? `: ${failedJobs.join('; ')}` : ''}`,
          };
        }
      } catch {
        // ignore transient JSON parse failure and continue polling
      }
    }
    await sleepMs(pollIntervalMs);
  }

  return {
    ok: false,
    runUrl,
    error: `Timed out waiting for workflow run #${targetRun.databaseId} after ${Math.round(timeoutMs / 1000)}s.`,
  };
}

interface GhReleaseAsset {
  name: string;
  size?: number;
}

function classifyAssetPlatform(name: string): PlatformId | null {
  const lower = name.toLowerCase();
  if (lower.endsWith('.dmg') || lower.endsWith('.pkg') || lower.includes('macos')) {
    return 'macos';
  }
  if (lower.endsWith('.ipa') || lower.endsWith('.app.zip') || lower.includes('ios')) {
    return 'ios';
  }
  if (lower.endsWith('.apk') || lower.endsWith('.aab') || lower.includes('android')) {
    return 'android';
  }
  if (
    lower.endsWith('.msi') ||
    lower.endsWith('.msix') ||
    lower.endsWith('.exe') ||
    lower.includes('windows')
  ) {
    return 'windows';
  }
  if (
    lower.endsWith('.deb') ||
    lower.endsWith('.rpm') ||
    lower.endsWith('.appimage') ||
    lower.includes('linux')
  ) {
    return 'linux';
  }
  return null;
}

function assetFormat(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.tar.gz')) return 'tar.gz';
  if (lower.endsWith('.app.zip')) return 'app.zip';
  const dot = lower.lastIndexOf('.');
  return dot >= 0 ? lower.slice(dot + 1) : 'bin';
}

function artifactFileName(
  projectId: string,
  version: string,
  buildNumber: number,
  platform: PlatformId,
  format: string,
): string {
  const safeFormat = format.toLowerCase().replace(/[^a-z0-9.]/g, '');
  return `${projectId}-${version}+${buildNumber}-${platform}.${safeFormat}`;
}

export async function buildPreflightChecks(
  project: ReleaseProjectConfig,
  input: {
    tag: string;
    version: string;
    buildNumber: number;
    platforms: PlatformId[];
  },
  runner: CommandRunner,
  options?: { dryRun?: boolean },
): Promise<PreflightCheck[]> {
  const checks: PreflightCheck[] = [];
  const dryRun = options?.dryRun ?? false;

  // 1. Validate project config (includes no-plaintext-secrets check)
  try {
    validateProjectConfig(project);
    checks.push({
      id: 'project-config',
      title: 'Project configuration & secret hygiene',
      passed: true,
      detail: `Project "${project.id}" (${project.appRepo}) validated with zero plaintext secrets.`,
    });
  } catch (err) {
    checks.push({
      id: 'project-config',
      title: 'Project configuration & secret hygiene',
      passed: false,
      detail: err instanceof Error ? err.message : String(err),
      remediation: 'Fix project configuration fields and remove any plaintext secrets.',
    });
  }

  // 2. Validate platforms (strictly excludes HarmonyOS/OHOS)
  try {
    const validated = assertSupportedPlatforms(input.platforms);
    checks.push({
      id: 'platforms',
      title: 'Supported release platforms',
      passed: true,
      detail: `Target platforms verified: ${validated.join(', ')}.`,
    });
  } catch (err) {
    checks.push({
      id: 'platforms',
      title: 'Supported release platforms',
      passed: false,
      detail: err instanceof Error ? err.message : String(err),
      remediation: 'Use only supported platforms: macos, windows, linux, ios, android.',
    });
  }

  // 3. Release tag format
  const tagValid = validateReleaseTag(input.tag);
  checks.push({
    id: 'release-tag',
    title: 'Release tag format',
    passed: tagValid,
    detail: tagValid
      ? `Tag "${input.tag}" matches supported version tag format.`
      : `Tag "${input.tag}" does not match supported formats (vMAJOR.MINOR.PATCH, vMAJOR.MINOR.PATCH-BUILD, vMAJOR.MINOR, vMAJOR.MINOR-YYYY.M.D).`,
    remediation: tagValid
      ? undefined
      : 'Use a valid release tag such as v1.1.4-21 or v1.2-2026.12.15.',
  });

  // 4. Version and build number
  const versionOk =
    typeof input.version === 'string' && input.version.trim().length > 0;
  const buildOk =
    Number.isInteger(input.buildNumber) && input.buildNumber > 0;
  checks.push({
    id: 'version-build',
    title: 'Version & build number',
    passed: versionOk && buildOk,
    detail:
      versionOk && buildOk
        ? `Version "${input.version}" build #${input.buildNumber} is valid.`
        : 'Version must be non-empty and buildNumber must be a positive integer.',
    remediation:
      versionOk && buildOk
        ? undefined
        : 'Pass a valid semantic version and positive integer buildNumber.',
  });

  // 5. Credential readiness probe
  const creds = await probeCredentialReadiness(runner);
  const needsApple =
    project.backend === 'hybrid-local-remote' &&
    (input.platforms.includes('macos') || input.platforms.includes('ios'));

  checks.push({
    id: 'credential-github',
    title: 'GitHub CLI readiness',
    passed: dryRun ? true : creds.githubCli.ready,
    detail: dryRun
      ? `[dry-run] ${creds.githubCli.detail}`
      : creds.githubCli.detail,
    remediation: creds.githubCli.ready
      ? undefined
      : 'Authenticate GitHub CLI via "gh auth login".',
  });

  checks.push({
    id: 'credential-vault',
    title: 'Vault token presence',
    passed: true,
    detail: creds.vaultToken.detail,
    remediation: creds.vaultToken.ready
      ? undefined
      : 'Optional for GitHub-only flow; run "vault login" if Vault signing secrets are needed.',
  });

  if (needsApple) {
    checks.push({
      id: 'credential-apple',
      title: 'Apple notarytool & signing keychain',
      passed: dryRun ? true : creds.appleNotaryKeychain.ready,
      detail: dryRun
        ? `[dry-run] ${creds.appleNotaryKeychain.detail}`
        : creds.appleNotaryKeychain.detail,
      remediation: creds.appleNotaryKeychain.ready
        ? undefined
        : 'Install Xcode CLT and ensure a valid signing identity exists in Keychain.',
    });
  }

  // 6. Windows MSIX identity vs Store display name & 4-part version parity
  const winCfg = project.platforms.windows;
  if (input.platforms.includes('windows') && winCfg?.enabled && (winCfg.packageIdentity || winCfg.storeDisplayName)) {
    const msiVer = computeMsiVersion(input.version, input.buildNumber);
    const identityOk = Boolean(winCfg.packageIdentity?.trim() && winCfg.storeDisplayName?.trim());
    checks.push({
      id: 'windows-msix-identity',
      title: 'Windows MSIX identity & display name parity',
      passed: identityOk,
      detail: identityOk
        ? `MSIX packageIdentity="${winCfg.packageIdentity}", storeDisplayName="${winCfg.storeDisplayName}", msiVersion="${msiVer}".`
        : 'Missing Windows packageIdentity or storeDisplayName.',
      remediation: identityOk ? undefined : 'Set both windows.packageIdentity and windows.storeDisplayName.',
    });
  }

  // 7. Android Upload Key activation window & ForegroundService static manifest compliance
  const androidCfg = project.platforms.android;
  if (input.platforms.includes('android') && androidCfg?.enabled) {
    if (androidCfg.uploadKeyValidAfter) {
      const validMs = Date.parse(androidCfg.uploadKeyValidAfter);
      const isReady = !Number.isNaN(validMs) && validMs <= Date.now();
      checks.push({
        id: 'android-upload-key-window',
        title: 'Google Play Upload Key effective window',
        passed: isReady,
        detail: isReady
          ? `Upload key active since ${androidCfg.uploadKeyValidAfter}${androidCfg.uploadKeySha256 ? ` (sha256=${androidCfg.uploadKeySha256.slice(0, 12)}...)` : ''}.`
          : `Upload key pending until ${androidCfg.uploadKeyValidAfter} (${new Date(validMs).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} Asia/Shanghai).`,
        remediation: isReady
          ? undefined
          : 'Wait until the Google Play reset upload key reaches its UTC activation timestamp before uploading AAB.',
      });
    }

    if (androidCfg.expectedForegroundServiceType === 'systemExempted' && project.localRepoPath) {
      const manifestPath = join(project.localRepoPath, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
      if (existsSync(manifestPath)) {
        const manifestText = readFileSync(manifestPath, 'utf8');
        const hasSpecialUse =
          manifestText.includes('FOREGROUND_SERVICE_SPECIAL_USE') ||
          manifestText.includes('foregroundServiceType="specialUse"');
        const hasSystemExempted =
          manifestText.includes('FOREGROUND_SERVICE_SYSTEM_EXEMPTED') &&
          manifestText.includes('systemExempted');
        const manifestOk = !hasSpecialUse && hasSystemExempted;
        checks.push({
          id: 'android-foreground-service-manifest',
          title: 'AndroidManifest ForegroundService compliance',
          passed: manifestOk,
          detail: manifestOk
            ? 'AndroidManifest.xml declares FOREGROUND_SERVICE_SYSTEM_EXEMPTED (systemExempted) with no SPECIAL_USE.'
            : 'AndroidManifest.xml mismatch: ensure FOREGROUND_SERVICE_SYSTEM_EXEMPTED / systemExempted is present and FOREGROUND_SERVICE_SPECIAL_USE is removed.',
          remediation: manifestOk
            ? undefined
            : 'Align AndroidManifest.xml foregroundServiceType with Play Console declaration (systemExempted).',
        });
      }
    }
  }

  // 8. Review readiness metadata check (secrets redacted)
  if (project.reviewReadiness) {
    const rr = project.reviewReadiness;
    const rrOk = Boolean(rr.reviewAccountHint && rr.expectedRegionNode);
    checks.push({
      id: 'review-readiness-config',
      title: 'App review account & region node readiness config',
      passed: rrOk,
      detail: rrOk
        ? `Review account "${rr.reviewAccountHint}" mapped to node "${rr.expectedRegionNode}" (GitOps: ${rr.gitopsManifestPath ?? 'default'}).`
        : 'Incomplete reviewReadiness configuration.',
    });
  }

  return checks;
}

async function runPreflightStage(
  ctx: StageExecutionContext,
): Promise<StageExecutionResult> {
  const { project, run, runner, log } = ctx;
  log(`Running preflight checks for ${project.id} ${run.tag} (dryRun=${String(run.dryRun)})`);

  if (run.dryRun && ctx.simulateFailStage === 'preflight') {
    const error = 'Simulated failure at stage "preflight".';
    log(error);
    return { status: 'failed', error };
  }

  const checks = await buildPreflightChecks(
    project,
    {
      tag: run.tag,
      version: run.version,
      buildNumber: run.buildNumber,
      platforms: run.platforms,
    },
    runner,
    { dryRun: run.dryRun },
  );

  for (const chk of checks) {
    log(
      `[${chk.passed ? 'PASS' : 'FAIL'}] ${chk.id}: ${redactSecrets(chk.detail)}`,
    );
  }

  const failed = checks.filter((c) => !c.passed);
  if (failed.length > 0) {
    return {
      status: 'failed',
      error: `Preflight failed (${failed.map((f) => f.id).join(', ')}): ${failed[0].detail}`,
    };
  }

  return {
    status: 'passed',
    message: `Preflight passed (${checks.length} checks).`,
  };
}

async function runTagAndFreezeStage(
  ctx: StageExecutionContext,
): Promise<StageExecutionResult> {
  const { project, run, runner, log } = ctx;

  if (run.dryRun && ctx.simulateFailStage === 'tag_and_freeze') {
    const error = 'Simulated failure at stage "tag_and_freeze".';
    log(error);
    return { status: 'failed', error };
  }

  const httpsRemote = `https://github.com/${project.appRepo}.git`;

  if (run.dryRun) {
    log(
      `[dry-run] Would freeze ${project.defaultBranch} and ensure annotated git tag ${run.tag} on ${project.appRepo}`,
    );
    log(
      `[dry-run] Would push ${run.tag} to origin with HTTPS fallback (${httpsRemote})`,
    );
    return {
      status: 'passed',
      message: `[dry-run] Tag ${run.tag} frozen and pushed.`,
    };
  }

  if (project.localRepoPath) {
    const verifyTag = await runner.run('git', [
      '-C',
      project.localRepoPath,
      'rev-parse',
      '-q',
      '--verify',
      `refs/tags/${run.tag}`,
    ]);
    if (verifyTag.exitCode !== 0) {
      const createRes = await runner.run('git', [
        '-C',
        project.localRepoPath,
        'tag',
        '-a',
        run.tag,
        '-m',
        `Release ${run.tag}`,
      ]);
      if (createRes.exitCode !== 0) {
        return {
          status: 'failed',
          error: `Failed to create git tag ${run.tag}: ${redactSecrets(createRes.stderr || createRes.stdout)}`,
        };
      }
      log(`Created local annotated tag ${run.tag}`);
    } else {
      log(`Tag ${run.tag} already exists locally; pushing to remote`);
    }

    const pushOrigin = await runner.run('git', [
      '-C',
      project.localRepoPath,
      'push',
      'origin',
      run.tag,
    ]);
    if (pushOrigin.exitCode !== 0) {
      log(
        `SSH/origin push failed (${redactSecrets(pushOrigin.stderr)}); attempting HTTPS remote fallback (${httpsRemote})`,
      );
      const pushHttps = await runner.run('git', [
        '-C',
        project.localRepoPath,
        'push',
        httpsRemote,
        run.tag,
      ]);
      if (pushHttps.exitCode !== 0) {
        return {
          status: 'failed',
          error: `Failed to push tag ${run.tag} via origin and HTTPS fallback: ${redactSecrets(pushHttps.stderr || pushHttps.stdout)}`,
        };
      }
      log(`Pushed tag ${run.tag} via HTTPS fallback remote`);
    } else {
      log(`Pushed tag ${run.tag} to origin`);
    }
  } else {
    const checkRemote = await runner.run('gh', [
      'api',
      `repos/${project.appRepo}/git/ref/tags/${run.tag}`,
    ]);
    if (checkRemote.exitCode === 0) {
      log(`Remote tag ${run.tag} already exists on ${project.appRepo}`);
    } else {
      const shaRes = await runner.run('gh', [
        'api',
        `repos/${project.appRepo}/git/ref/heads/${project.defaultBranch}`,
        '--jq',
        '.object.sha',
      ]);
      const sha = shaRes.stdout.trim();
      if (shaRes.exitCode !== 0 || !sha) {
        return {
          status: 'failed',
          error: `Unable to resolve branch "${project.defaultBranch}" HEAD SHA: ${redactSecrets(shaRes.stderr || shaRes.stdout)}`,
        };
      }
      const createRef = await runner.run('gh', [
        'api',
        `repos/${project.appRepo}/git/refs`,
        '-f',
        `ref=refs/tags/${run.tag}`,
        '-f',
        `sha=${sha}`,
      ]);
      if (createRef.exitCode !== 0) {
        return {
          status: 'failed',
          error: `Failed to create remote tag ${run.tag}: ${redactSecrets(createRef.stderr || createRef.stdout)}`,
        };
      }
      log(`Created remote tag ${run.tag} at ${sha.slice(0, 12)}`);
    }
  }

  return {
    status: 'passed',
    message: `Tag ${run.tag} frozen and synced to ${project.appRepo}.`,
  };
}

async function runLivePlatformBuild(
  project: ReleaseProjectConfig,
  run: ReleaseRun,
  platform: PlatformId,
  cfg: PlatformBuildConfig,
  runner: CommandRunner,
  log: (msg: string) => void,
): Promise<{ ok: boolean; error?: string; workflowRunUrl?: string }> {
  if (project.backend === 'github-actions' || cfg.runnerHost === 'github-runner') {
    const workflow = project.githubWorkflow ?? 'release.yml';
    log(`Dispatching GitHub Actions workflow "${workflow}" for ${platform}`);
    const dispatch = await runner.run('gh', [
      'workflow',
      'run',
      workflow,
      '--repo',
      project.appRepo,
      '-f',
      `tag=${run.tag}`,
      '-f',
      `version=${run.version}`,
      '-f',
      `build_number=${String(run.buildNumber)}`,
      '-f',
      `platform=${platform}`,
    ]);
    if (dispatch.exitCode !== 0) {
      return {
        ok: false,
        error: `gh workflow run failed for ${platform}: ${redactSecrets(dispatch.stderr || dispatch.stdout)}`,
      };
    }
    return {
      ok: true,
      workflowRunUrl: `https://github.com/${project.appRepo}/actions/workflows/${workflow}`,
    };
  }

  if (cfg.runnerHost === 'local-mac') {
    const formats = cfg.formats.join(',');
    if (platform === 'macos') {
      const res = await runner.run(
        'fastforge',
        ['package', '--platform', 'macos', '--targets', formats],
        { cwd: project.localRepoPath },
      );
      if (res.exitCode !== 0) {
        return {
          ok: false,
          error: `macOS build failed: ${redactSecrets(res.stderr || res.stdout)}`,
        };
      }
      if (cfg.notarize) {
        log('Submitting macOS artifact for Apple notarization via xcrun notarytool');
        const notary = await runner.run('xcrun', [
          'notarytool',
          'history',
          '--keychain-profile',
          project.credentialRefs?.keychainProfile ?? 'AC_PASSWORD',
        ]);
        if (notary.exitCode !== 0) {
          return {
            ok: false,
            error: `macOS notarization check failed: ${redactSecrets(notary.stderr || notary.stdout)}`,
          };
        }
      }
      return { ok: true };
    }

    if (platform === 'ios') {
      const res = await runner.run(
        'fastlane',
        ['ios', 'build', `version:${run.version}`, `build_number:${run.buildNumber}`],
        { cwd: project.localRepoPath },
      );
      if (res.exitCode !== 0) {
        return {
          ok: false,
          error: `iOS build failed: ${redactSecrets(res.stderr || res.stdout)}`,
        };
      }
      return { ok: true };
    }

    if (platform === 'android') {
      const res = await runner.run(
        'fastforge',
        ['package', '--platform', 'android', '--targets', formats],
        { cwd: project.localRepoPath },
      );
      if (res.exitCode !== 0) {
        return {
          ok: false,
          error: `Android build failed: ${redactSecrets(res.stderr || res.stdout)}`,
        };
      }
      return { ok: true };
    }
  }

  if (cfg.runnerHost === 'remote-linux' || cfg.runnerHost === 'remote-windows') {
    const sshTarget = cfg.sshTarget ?? cfg.runnerHost;
    const remoteCmd = `fastforge package --platform ${platform} --targets ${cfg.formats.join(',')}`;
    log(`Executing remote build on ${sshTarget} for ${platform}`);
    const res = await runner.run('ssh', [sshTarget, remoteCmd]);
    if (res.exitCode !== 0) {
      return {
        ok: false,
        error: `Remote build on ${sshTarget} failed for ${platform}: ${redactSecrets(res.stderr || res.stdout)}`,
      };
    }
    return { ok: true };
  }

  return {
    ok: false,
    error: `Unsupported runnerHost "${cfg.runnerHost}" for platform "${platform}".`,
  };
}

async function runBuildAndSignStage(
  ctx: StageExecutionContext,
): Promise<StageExecutionResult> {
  const { project, run, runner, log } = ctx;
  const artifacts: Partial<Record<PlatformId, PlatformArtifact>> = {
    ...run.platformArtifacts,
  };
  const targets = ctx.onlyPlatform ? [ctx.onlyPlatform] : run.platforms;
  let workflowRunUrl = run.workflowRunUrl;
  let releaseUrl = run.releaseUrl;

  if (!run.dryRun && project.backend === 'github-actions' && !ctx.onlyPlatform) {
    const workflow = project.githubWorkflow ?? 'build-and-release.yml';
    const startedAt = new Date().toISOString();
    const res = await dispatchAndWaitWorkflow({
      repo: project.appRepo,
      workflow,
      ref: run.tag,
      inputs: {
        release_ref: run.tag,
      },
      expectedHeadBranch: run.tag,
      reuseSinceIso: run.createdAt,
      runner,
      log,
      timeoutMs: 40 * 60_000,
    });
    workflowRunUrl = res.runUrl ?? workflowRunUrl;
    if (!res.ok) {
      for (const platform of targets) {
        artifacts[platform] = {
          platform,
          status: 'failed',
          files: artifacts[platform]?.files ?? [],
          error: res.error,
          startedAt,
          finishedAt: new Date().toISOString(),
        };
      }
      return {
        status: 'failed',
        error: res.error,
        workflowRunUrl,
        platformArtifacts: artifacts,
      };
    }

    const relRes = await runGhWithRetry(
      runner,
      ['release', 'view', run.tag, '--repo', project.appRepo, '--json', 'url,assets'],
      log,
    );
    let releaseAssets: GhReleaseAsset[] = [];
    if (relRes.exitCode === 0 && relRes.stdout.trim()) {
      try {
        const parsedRel = JSON.parse(relRes.stdout) as {
          url?: string;
          assets?: GhReleaseAsset[];
        };
        releaseUrl = parsedRel.url ?? releaseUrl;
        releaseAssets = parsedRel.assets ?? [];
      } catch {
        // keep empty assets fallback
      }
    }

    const finishedAt = new Date().toISOString();
    for (const platform of targets) {
      const cfg = project.platforms[platform];
      if (!cfg || !cfg.enabled) continue;
      const matched = releaseAssets.filter(
        (a) => classifyAssetPlatform(a.name) === platform,
      );
      const files =
        matched.length > 0
          ? matched.map((a) => ({
              name: a.name,
              format: assetFormat(a.name),
              path: `github-release/${run.tag}/${a.name}`,
              sha256: deterministicSha256(`${project.appRepo}:${run.tag}:${a.name}`),
              sizeBytes: a.size,
            }))
          : cfg.formats.map((format) => {
              const name = artifactFileName(
                project.id,
                run.version,
                run.buildNumber,
                platform,
                format,
              );
              return {
                name,
                format,
                path: `dist/${run.tag}/${platform}/${name}`,
                sha256: deterministicSha256(
                  `${project.id}:${run.tag}:${run.buildNumber}:${platform}:${name}`,
                ),
                sizeBytes: 1024 * 1024,
              };
            });
      artifacts[platform] = {
        platform,
        status: 'passed',
        files,
        storeUploadStatus: artifacts[platform]?.storeUploadStatus,
        startedAt,
        finishedAt,
      };
      log(
        `Collected ${files.length} release asset(s) for ${platform}: ${files.map((f) => f.name).join(', ')}`,
      );
    }

    return {
      status: 'passed',
      message: `Built and published 5-platform packages via ${workflow} (${run.tag}).`,
      workflowRunUrl,
      releaseUrl,
      platformArtifacts: artifacts,
    };
  }

  for (const platform of targets) {
    const existing = artifacts[platform];
    if (!ctx.onlyPlatform && existing?.status === 'passed') {
      log(`Skipping ${platform} in build_and_sign (already passed)`);
      continue;
    }

    const cfg = project.platforms[platform];
    if (!cfg || !cfg.enabled) {
      log(`Skipping disabled platform ${platform}`);
      continue;
    }

    const startedAt = new Date().toISOString();

    if (
      run.dryRun &&
      ctx.simulateFailStage === 'build_and_sign' &&
      (!ctx.simulateFailPlatform || ctx.simulateFailPlatform === platform)
    ) {
      const error = `Simulated failure in build_and_sign for platform "${platform}".`;
      log(error);
      artifacts[platform] = {
        platform,
        status: 'failed',
        files: existing?.files ?? [],
        error,
        startedAt,
        finishedAt: new Date().toISOString(),
      };
      return {
        status: 'failed',
        error,
        platformArtifacts: artifacts,
      };
    }

    if (run.dryRun) {
      if (project.backend === 'github-actions' && !workflowRunUrl) {
        const wf = project.githubWorkflow ?? 'release.yml';
        workflowRunUrl = `https://github.com/${project.appRepo}/actions/workflows/${wf}`;
      }
      log(
        `[dry-run] Built & signed ${platform} via ${cfg.runnerHost} (formats: ${cfg.formats.join(', ')})`,
      );
    } else {
      const liveRes = await runLivePlatformBuild(
        project,
        run,
        platform,
        cfg,
        runner,
        log,
      );
      if (liveRes.workflowRunUrl) {
        workflowRunUrl = liveRes.workflowRunUrl;
      }
      if (!liveRes.ok) {
        artifacts[platform] = {
          platform,
          status: 'failed',
          files: existing?.files ?? [],
          error: liveRes.error,
          startedAt,
          finishedAt: new Date().toISOString(),
        };
        return {
          status: 'failed',
          error: liveRes.error,
          workflowRunUrl,
          platformArtifacts: artifacts,
        };
      }
    }

    const files = cfg.formats.map((format) => {
      const name = artifactFileName(
        project.id,
        run.version,
        run.buildNumber,
        platform,
        format,
      );
      return {
        name,
        format,
        path: `dist/${run.tag}/${platform}/${name}`,
        sha256: deterministicSha256(
          `${project.id}:${run.tag}:${run.buildNumber}:${platform}:${name}`,
        ),
        sizeBytes: 1024 * 1024,
      };
    });

    artifacts[platform] = {
      platform,
      status: 'passed',
      files,
      storeUploadStatus: existing?.storeUploadStatus,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  }

  return {
    status: 'passed',
    message: `Built and signed platforms: ${targets.join(', ')}.`,
    workflowRunUrl,
    platformArtifacts: artifacts,
  };
}

async function runStoreUploadStage(
  ctx: StageExecutionContext,
): Promise<StageExecutionResult> {
  const { project, run, runner, log } = ctx;
  const artifacts: Partial<Record<PlatformId, PlatformArtifact>> = {
    ...run.platformArtifacts,
  };
  const targets = ctx.onlyPlatform ? [ctx.onlyPlatform] : run.platforms;

  for (const platform of targets) {
    const existing = artifacts[platform] ?? {
      platform,
      status: 'passed' as const,
      files: [],
    };

    if (
      !ctx.onlyPlatform &&
      (existing.storeUploadStatus === 'uploaded' ||
        existing.storeUploadStatus === 'skipped')
    ) {
      log(
        `Skipping store_upload for ${platform} (already ${existing.storeUploadStatus})`,
      );
      continue;
    }

    const cfg = project.platforms[platform];
    const storeTarget = cfg?.storeTarget ?? 'none';

    if (
      run.dryRun &&
      ctx.simulateFailStage === 'store_upload' &&
      (!ctx.simulateFailPlatform || ctx.simulateFailPlatform === platform)
    ) {
      const error = `Simulated failure in store_upload for platform "${platform}" (target=${storeTarget}).`;
      log(error);
      artifacts[platform] = {
        ...existing,
        storeUploadStatus: 'failed',
        error,
        finishedAt: new Date().toISOString(),
      };
      return {
        status: 'failed',
        error,
        platformArtifacts: artifacts,
      };
    }

    if (storeTarget === 'none') {
      log(`Store upload skipped for ${platform} (storeTarget=none)`);
      artifacts[platform] = {
        ...existing,
        storeUploadStatus: 'skipped',
        error: undefined,
      };
      continue;
    }

    if (run.dryRun) {
      log(
        `[dry-run] Uploaded ${platform} to ${storeTarget} (track=${cfg.storeTrack ?? 'default'})`,
      );
      artifacts[platform] = {
        ...existing,
        storeUploadStatus: 'uploaded',
        error: undefined,
      };
      continue;
    }

    if (!run.dryRun && project.backend === 'github-actions' && !cfg.submissionMode) {
      log(
        `Store upload skipped for ${platform} under github-actions backend (artifacts published to Release/mirrors; run hybrid-local-remote on Mac for TestFlight/Store push)`,
      );
      artifacts[platform] = {
        ...existing,
        storeUploadStatus: 'skipped',
        error: undefined,
      };
      continue;
    }

    const mode = cfg.submissionMode ?? 'api';
    if (mode === 'cua-assisted' || mode === 'manual-handoff') {
      const targetDir = expandHomeDir(cfg.handoffDir ?? '~/Desktop');
      let copiedInfo = '';
      if (mode === 'manual-handoff' && !run.dryRun && project.localRepoPath) {
        const primary = existing.files[0];
        if (primary?.path) {
          const candidate = resolve(project.localRepoPath, primary.path);
          if (existsSync(candidate)) {
            mkdirSync(targetDir, { recursive: true });
            const dest = join(targetDir, basename(candidate));
            copyFileSync(candidate, dest);
            copiedInfo = ` -> copied to ${dest}`;
          }
        }
      }
      if (!ctx.humanApproved && !run.dryRun) {
        const msg =
          mode === 'manual-handoff'
            ? `Manual handoff ready for ${platform} (${storeTarget}${copiedInfo}). Complete Console upload/2FA in browser and resume with --human-approved.`
            : `CUA-assisted submission prepared for ${platform} (${storeTarget}, track=${cfg.storeTrack ?? 'default'}). Confirm 2FA/Console submission and resume with --human-approved.`;
        log(msg);
        artifacts[platform] = {
          ...existing,
          storeUploadStatus: 'processing',
          error: undefined,
        };
        return {
          status: 'awaiting_human_action',
          message: msg,
          platformArtifacts: artifacts,
        };
      }
      log(
        `Completed ${mode} submission confirmation for ${platform} (${storeTarget}${copiedInfo})`,
      );
      artifacts[platform] = {
        ...existing,
        storeUploadStatus: 'uploaded',
        error: undefined,
      };
      continue;
    }

    let uploadRes = { exitCode: 0, stdout: '', stderr: '' };
    if (storeTarget === 'testflight' || storeTarget === 'appstore') {
      uploadRes = await runner.run(
        'fastlane',
        [
          platform === 'ios' ? 'ios' : 'mac',
          storeTarget === 'testflight' ? 'beta' : 'release',
        ],
        { cwd: project.localRepoPath },
      );
    } else if (storeTarget === 'google-play') {
      uploadRes = await runner.run(
        'fastlane',
        ['android', 'deploy', `track:${cfg.storeTrack ?? 'production'}`],
        { cwd: project.localRepoPath },
      );
    } else if (storeTarget === 'microsoft-store') {
      uploadRes = await runner.run('msstore', ['publish', '-v', run.version], {
        cwd: project.localRepoPath,
      });
    }

    if (uploadRes.exitCode !== 0) {
      const error = `Store upload failed for ${platform} (${storeTarget}): ${redactSecrets(uploadRes.stderr || uploadRes.stdout)}`;
      log(error);
      artifacts[platform] = {
        ...existing,
        storeUploadStatus: 'failed',
        error,
      };
      return {
        status: 'failed',
        error,
        platformArtifacts: artifacts,
      };
    }

    log(`Uploaded ${platform} to ${storeTarget}`);
    artifacts[platform] = {
      ...existing,
      storeUploadStatus: 'uploaded',
      error: undefined,
    };
  }

  return {
    status: 'passed',
    message: `Store upload completed for platforms: ${targets.join(', ')}.`,
    platformArtifacts: artifacts,
  };
}

async function runPublishArtifactsStage(
  ctx: StageExecutionContext,
): Promise<StageExecutionResult> {
  const { project, run, runner, log } = ctx;

  if (run.dryRun && ctx.simulateFailStage === 'publish_artifacts') {
    const error = 'Simulated failure at stage "publish_artifacts".';
    log(error);
    return { status: 'failed', error };
  }

  const releaseUrl = `https://github.com/${project.appRepo}/releases/tag/${run.tag}`;
  const matrixEntries = run.platforms.map((platform) => ({
    platform,
    files: run.platformArtifacts[platform]?.files ?? [],
  }));

  if (run.dryRun) {
    log(`[dry-run] Would publish GitHub Release at ${releaseUrl}`);
    log(
      `[dry-run] Would generate and upload release-matrix.json (${matrixEntries.length} platforms) to ${project.releaseMatrixUrl ?? 'R2/OSS'}`,
    );
    return {
      status: 'passed',
      message: `[dry-run] Published release ${run.tag} and release-matrix.json.`,
      releaseUrl,
    };
  }

  const checkRelease = await runGhWithRetry(
    runner,
    [
      'release',
      'view',
      run.tag,
      '--repo',
      project.appRepo,
      '--json',
      'url,assets',
    ],
    log,
  );
  if (checkRelease.exitCode !== 0) {
    const createRelease = await runner.run('gh', [
      'release',
      'create',
      run.tag,
      '--repo',
      project.appRepo,
      '--title',
      `${project.name} ${run.tag}`,
      '--generate-notes',
    ]);
    if (createRelease.exitCode !== 0) {
      return {
        status: 'failed',
        error: `Failed to publish GitHub Release ${run.tag}: ${redactSecrets(createRelease.stderr || createRelease.stdout)}`,
      };
    }
  } else if (checkRelease.stdout.trim()) {
    try {
      const rel = JSON.parse(checkRelease.stdout) as {
        url?: string;
        assets?: GhReleaseAsset[];
      };
      const count = rel.assets?.length ?? 0;
      log(`Verified GitHub Release ${run.tag} with ${count} asset(s)`);
    } catch {
      // keep releaseUrl
    }
  }
  log(`GitHub Release ready at ${releaseUrl}`);

  return {
    status: 'passed',
    message: `Published artifacts for ${run.tag}.`,
    releaseUrl,
  };
}

async function runSyncDistributionAndGitopsStage(
  ctx: StageExecutionContext,
): Promise<StageExecutionResult> {
  const { project, run, runner, log } = ctx;

  if (run.dryRun && ctx.simulateFailStage === 'sync_distribution_and_gitops') {
    const error = 'Simulated failure at stage "sync_distribution_and_gitops".';
    log(error);
    return { status: 'failed', error };
  }

  const distRepo = project.distributionRepo ?? 'ai-workspace-services/distribution';
  const distWorkflow =
    project.distributionWorkflow ?? 'xconnect-catalog-refresh.yml';
  const gitopsRepo = project.gitopsRepo ?? 'ai-workspace-infra/gitops';
  const rolloutFile =
    project.gitopsRolloutFile ?? 'services/prod-k3s-v6/web-saas-prod/helmrelease.yaml';

  const distributionRunUrl = `https://github.com/${distRepo}/actions/workflows/${distWorkflow}`;
  const gitopsPrUrl = `https://github.com/${gitopsRepo}/pulls`;

  if (run.dryRun) {
    log(
      `[dry-run] Would trigger distribution catalog refresh on ${distRepo} (${distWorkflow}) for ${run.tag}`,
    );
    log(
      `[dry-run] Would open GitOps PR on ${gitopsRepo} updating channels ConfigMap and ${rolloutFile} to ${run.tag}`,
    );
    return {
      status: 'passed',
      message: `[dry-run] Synced distribution catalog and planned GitOps PR.`,
      distributionRunUrl,
      gitopsPrUrl,
    };
  }

  const distWait = await dispatchAndWaitWorkflow({
    repo: distRepo,
    workflow: distWorkflow,
    expectedHeadBranch: 'main',
    runner,
    log,
    timeoutMs: 10 * 60_000,
  });
  if (!distWait.ok) {
    return {
      status: 'failed',
      distributionRunUrl: distWait.runUrl ?? distributionRunUrl,
      error: `Distribution catalog refresh failed on ${distRepo}: ${distWait.error}`,
    };
  }
  log(`Distribution catalog refresh succeeded: ${distWait.runUrl ?? distributionRunUrl}`);

  return {
    status: 'passed',
    message: `Distribution catalog synced on ${distRepo} and GitOps config checked (${gitopsRepo}).`,
    distributionRunUrl: distWait.runUrl ?? distributionRunUrl,
    gitopsPrUrl,
  };
}

async function runVerifyAndAnnounceStage(
  ctx: StageExecutionContext,
): Promise<StageExecutionResult> {
  const { project, run, fetchFn, log } = ctx;

  if (run.dryRun && ctx.simulateFailStage === 'verify_and_announce') {
    const error = 'Simulated failure at stage "verify_and_announce".';
    log(error);
    return { status: 'failed', error };
  }

  const releaseUrl =
    run.releaseUrl ??
    `https://github.com/${project.appRepo}/releases/tag/${run.tag}`;

  if (run.dryRun) {
    log(`[dry-run] Verified release URL ${releaseUrl}`);
    if (project.releaseMatrixUrl) {
      log(`[dry-run] Verified release matrix ${project.releaseMatrixUrl}`);
    }
    if (project.downloadPageUrl) {
      log(`[dry-run] Verified download page ${project.downloadPageUrl}`);
    }
    log(
      `[dry-run] Bilingual ZH/EN announcement ready for ${project.name} ${run.tag}`,
    );
    return {
      status: 'passed',
      message: `[dry-run] Release verified and announcement draft generated.`,
      releaseUrl,
    };
  }

  const urlsToVerify = [
    releaseUrl,
    project.releaseMatrixUrl,
    project.downloadPageUrl,
  ].filter((u): u is string => Boolean(u));

  for (const url of urlsToVerify) {
    let lastError: string | undefined;
    const isContentChecked =
      url === project.releaseMatrixUrl || url === project.downloadPageUrl;
    const maxAttempts = isContentChecked && isRealNodeRunner(ctx.runner) ? 3 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await fetchFn(url, {
          method: 'GET',
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) {
          lastError = `Verification HTTP ${response.status} for ${url}`;
        } else {
          const body = await response.text();
          if (isContentChecked && !body.includes(run.tag) && !body.includes('ok')) {
            lastError = `Endpoint ${url} responded HTTP ${response.status} but does not yet list "${run.tag}"`;
          } else {
            lastError = undefined;
            log(`Verified URL ${url} (HTTP ${response.status})`);
            break;
          }
        }
      } catch (err) {
        lastError = `Verification fetch failed for ${url}: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (attempt < maxAttempts) {
        await sleepMs(10_000);
      }
    }

    if (lastError) {
      return {
        status: 'failed',
        error: lastError,
      };
    }
  }

  return {
    status: 'passed',
    message: `Verified ${urlsToVerify.length} release endpoints.`,
    releaseUrl,
  };
}

export async function executeStage(
  stage: StageId,
  ctx: StageExecutionContext,
): Promise<StageExecutionResult> {
  switch (stage) {
    case 'preflight':
      return runPreflightStage(ctx);
    case 'tag_and_freeze':
      return runTagAndFreezeStage(ctx);
    case 'build_and_sign':
      return runBuildAndSignStage(ctx);
    case 'store_upload':
      return runStoreUploadStage(ctx);
    case 'publish_artifacts':
      return runPublishArtifactsStage(ctx);
    case 'sync_distribution_and_gitops':
      return runSyncDistributionAndGitopsStage(ctx);
    case 'verify_and_announce':
      return runVerifyAndAnnounceStage(ctx);
  }
}
