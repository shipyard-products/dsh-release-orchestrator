import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ReleaseOrchestrator,
  SharedStateStore,
  assertNoPlaintextSecrets,
  assertSupportedPlatforms,
  createDefaultXConnectProject,
  probeCredentialReadiness,
  redactObject,
  redactSecrets,
  validateProjectConfig,
  validateReleaseTag,
  type CommandRunner,
  type ReleaseProjectConfig,
} from '../src/index.ts';

function createTempHome(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-release-orch-test-'));
}

test('validation: assertSupportedPlatforms allows 5 platforms and explicitly rejects HarmonyOS', () => {
  const valid = assertSupportedPlatforms([
    'macos',
    'windows',
    'linux',
    'ios',
    'android',
    'macos',
  ]);
  assert.deepEqual(valid, ['macos', 'windows', 'linux', 'ios', 'android']);

  const rejectedHarmony = [
    'harmony',
    'harmonyos',
    'HarmonyOS',
    'ohos',
    'openharmony',
    'hap',
  ];
  for (const platform of rejectedHarmony) {
    assert.throws(
      () => assertSupportedPlatforms(['macos', platform]),
      /HarmonyOS|OpenHarmony|OHOS|unsupported/i,
    );
  }

  assert.throws(() => assertSupportedPlatforms([]), /At least one/);
  assert.throws(() => assertSupportedPlatforms(['freebsd']), /Unsupported platform/);
});

test('validation: validateReleaseTag accepts supported tag formats and rejects invalid ones', () => {
  assert.equal(validateReleaseTag('v1.1.4'), true);
  assert.equal(validateReleaseTag('v1.1.4-21'), true);
  assert.equal(validateReleaseTag('v1.2'), true);
  assert.equal(validateReleaseTag('v1.2-2026.12.15'), true);
  assert.equal(validateReleaseTag('v2.0-2026.5.1'), true);

  assert.equal(validateReleaseTag('1.1.4'), false);
  assert.equal(validateReleaseTag('v1'), false);
  assert.equal(validateReleaseTag('v1.2.3-abc'), false);
  assert.equal(validateReleaseTag('v1.2-2026.13.01'), false);
  assert.equal(validateReleaseTag(' v1.1.4 '), false);
  assert.equal(validateReleaseTag(''), false);
});

test('validation: createDefaultXConnectProject is valid and rejects HarmonyOS or plaintext secrets', () => {
  const project = createDefaultXConnectProject();
  assert.doesNotThrow(() => validateProjectConfig(project));
  assert.equal(project.appRepo, 'ai-workspace-xstream/xconnect-app');
  assert.equal(
    project.storeChannels?.windowsStoreUrl,
    'https://apps.microsoft.com/detail/9mx4zclgfk5h',
  );
  assert.equal(
    project.storeChannels?.iosTestflightUrl,
    'https://testflight.apple.com/join/5gPuRsBr',
  );
  assert.equal(project.distributionRepo, 'ai-workspace-services/distribution');
  assert.equal(project.gitopsRepo, 'ai-workspace-infra/gitops');

  const badPlatforms = {
    ...project,
    platforms: {
      ...project.platforms,
      harmonyos: {
        enabled: true,
        formats: ['hap'],
        runnerHost: 'remote-linux',
      },
    },
  } as unknown as ReleaseProjectConfig;
  assert.throws(() => validateProjectConfig(badPlatforms), /HarmonyOS|unsupported/i);
});

test('security/redactor: redactSecrets and redactObject scrub all secret patterns', () => {
  const raw = [
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'ghp_1234567890abcdef1234',
    'github_pat_11ABCDEFG_0123456789abcdef',
    'hvs.CAESIJ1234567890abcdef',
    'AKIAIOSFODNN7EXAMPLE',
    'X-Vault-Token: s.mysecrettoken123',
    'password=super_secret_pw&token=tok_999&secret=sec_888',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF\n-----END PRIVATE KEY-----',
  ].join('\n');

  const redacted = redactSecrets(raw);
  assert.ok(!redacted.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!redacted.includes('ghp_1234567890'));
  assert.ok(!redacted.includes('github_pat_11ABCDEFG'));
  assert.ok(!redacted.includes('hvs.CAESIJ'));
  assert.ok(!redacted.includes('AKIAIOSFODNN7EXAMPLE'));
  assert.ok(!redacted.includes('s.mysecrettoken123'));
  assert.ok(!redacted.includes('super_secret_pw'));
  assert.ok(!redacted.includes('tok_999'));
  assert.ok(!redacted.includes('sec_888'));
  assert.ok(!redacted.includes('MIIEvQIBADANBgkqhkiG9w0BAQEF'));
  assert.ok(redacted.includes('[REDACTED]'));

  const obj = redactObject({
    vaultRoleRef: 'release-orchestrator',
    ascKeyIdRef: 'ASC_KEY_ID',
    token: 'plain-token-value',
    nested: {
      logs: ['line with ghp_secret12345678'],
    },
  });
  assert.equal(obj.vaultRoleRef, 'release-orchestrator');
  assert.equal(obj.ascKeyIdRef, 'ASC_KEY_ID');
  assert.equal(obj.token, '[REDACTED]');
  assert.equal(obj.nested.logs[0], 'line with [REDACTED]');
});

test('security/redactor: assertNoPlaintextSecrets blocks secret keys/values while allowing safe refs', () => {
  assert.doesNotThrow(() =>
    assertNoPlaintextSecrets({
      vaultRoleRef: 'release-orchestrator',
      ascKeyIdRef: 'ASC_KEY_ID',
      keychainProfile: 'AC_PASSWORD',
      githubAuthMode: 'gh-cli',
      credentialsReady: true,
    }),
  );

  for (const badPayload of [
    { token: 'abc' },
    { secret: 'xyz' },
    { password: 'pw' },
    { privateKey: 'pem' },
    { apiKey: 'key' },
    { p8Content: 'content' },
    { keystorePassword: 'kspw' },
    { nested: { note: 'ghp_1234567890abcdef' } },
  ]) {
    assert.throws(
      () => assertNoPlaintextSecrets(badPayload),
      /Plaintext secret|Forbidden secret field/,
    );
  }
});

test('security/credentials: probeCredentialReadiness probes tools safely via CommandRunner', async () => {
  const mockRunner: CommandRunner = {
    async run(cmd, args) {
      if (cmd === 'gh' && args[0] === 'auth') {
        return {
          exitCode: 0,
          stdout: 'Logged in to github.com as bot (Bearer ghp_shouldnotleak1234)',
          stderr: '',
        };
      }
      if (cmd === 'xcrun') {
        return { exitCode: 0, stdout: 'notarytool 1.0.0', stderr: '' };
      }
      if (cmd === 'security') {
        return {
          exitCode: 0,
          stdout: '1) ABC "Developer ID Application"\n     1 valid identities found',
          stderr: '',
        };
      }
      if (cmd === 'fastforge') {
        return { exitCode: 0, stdout: 'fastforge 0.5.0', stderr: '' };
      }
      if (cmd === 'fastlane') {
        return { exitCode: 127, stdout: '', stderr: 'fastlane: command not found' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unknown' };
    },
  };

  const readiness = await probeCredentialReadiness(mockRunner);
  assert.equal(readiness.githubCli.ready, true);
  assert.ok(!readiness.githubCli.detail.includes('ghp_shouldnotleak1234'));
  assert.equal(readiness.appleNotaryKeychain.ready, true);
  assert.equal(readiness.fastforge.ready, true);
  assert.equal(readiness.fastlane.ready, false);
  assert.equal(typeof readiness.vaultToken.ready, 'boolean');
});

test('store: SharedStateStore persists atomically under RELEASE_ORCH_HOME across restarts', async () => {
  const tmpHome = createTempHome();
  const prevHome = process.env.RELEASE_ORCH_HOME;
  process.env.RELEASE_ORCH_HOME = tmpHome;

  try {
    const store1 = new SharedStateStore();
    assert.equal(store1.getProjectsFilePath(), join(tmpHome, 'projects.json'));
    assert.equal(store1.getRunsDir(), join(tmpHome, 'runs'));

    const project = createDefaultXConnectProject();
    await store1.saveProject(project);

    const store2 = new SharedStateStore();
    const loadedProjects = await store2.listProjects();
    assert.equal(loadedProjects.length, 1);
    assert.equal(loadedProjects[0].id, project.id);

    const orch = new ReleaseOrchestrator({ store: store2 });
    const handle = await orch.startRun({
      projectId: project.id,
      tag: 'v1.1.4-21',
      version: '1.1.4',
      buildNumber: 21,
      dryRun: true,
      requestedByHost: 'cli',
    });

    assert.equal(handle.status, 'queued');
    const finished = await orch.waitForRun(handle.runId);
    assert.equal(finished.status, 'succeeded');

    // Verify new store instance sees persisted run
    const store3 = new SharedStateStore();
    const persisted = await store3.getRun(handle.runId);
    assert.ok(persisted);
    assert.equal(persisted.status, 'succeeded');
    const runs = await store3.listRuns(project.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].runId, handle.runId);
  } finally {
    if (prevHome === undefined) {
      delete process.env.RELEASE_ORCH_HOME;
    } else {
      process.env.RELEASE_ORCH_HOME = prevHome;
    }
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('orchestrator: full 7-stage dryRun execution completes all stages and platforms', async () => {
  const tmpHome = createTempHome();
  try {
    const store = new SharedStateStore({ homeDir: tmpHome });
    const orch = new ReleaseOrchestrator({ store });
    const project = createDefaultXConnectProject();
    await orch.saveProject(project);

    const run = await orch.startRun({
      projectId: project.id,
      tag: 'v1.2-2026.12.15',
      version: '1.2.0',
      buildNumber: 100,
      dryRun: true,
      requestedByHost: 'dsh',
    });

    assert.equal(run.status, 'queued');
    const completed = await orch.waitForRun(run.runId);
    assert.equal(completed.status, 'succeeded');
    assert.equal(completed.currentStage, 'verify_and_announce');
    assert.ok(completed.releaseUrl?.includes('v1.2-2026.12.15'));
    assert.ok(completed.distributionRunUrl?.includes('ai-workspace-services/distribution'));
    assert.ok(completed.gitopsPrUrl?.includes('ai-workspace-infra/gitops'));

    for (const stage of Object.values(completed.stages)) {
      assert.equal(stage.status, 'passed');
    }

    for (const p of ['macos', 'windows', 'linux', 'ios', 'android'] as const) {
      const art = completed.platformArtifacts[p];
      assert.ok(art, `Missing artifact record for ${p}`);
      assert.equal(art.status, 'passed');
      assert.ok(art.files.length > 0);
      assert.equal(art.files[0].sha256.length, 64);
      if (p === 'linux') {
        assert.equal(art.storeUploadStatus, 'skipped');
      } else {
        assert.equal(art.storeUploadStatus, 'uploaded');
      }
    }

    const announcement = await orch.generateAnnouncement(run.runId);
    assert.ok(announcement.zh.includes('v1.2-2026.12.15'));
    assert.ok(announcement.zh.includes('https://testflight.apple.com/join/5gPuRsBr'));
    assert.ok(announcement.en.includes('https://apps.microsoft.com/detail/9mx4zclgfk5h'));

    const verifyDry = await orch.verifyRelease({
      projectId: project.id,
      tag: 'v1.2-2026.12.15',
      dryRun: true,
    });
    assert.equal(verifyDry.ok, true);
    assert.ok(verifyDry.checks.length >= 4);
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('orchestrator: failure injection at build_and_sign and store_upload supports resumeRun without re-running passed platforms', async () => {
  const tmpHome = createTempHome();
  try {
    const store = new SharedStateStore({ homeDir: tmpHome });
    const orch = new ReleaseOrchestrator({ store });
    const project = createDefaultXConnectProject();
    await orch.saveProject(project);

    // 1. Fail at build_and_sign on windows
    const handle1 = await orch.startRun({
      projectId: project.id,
      tag: 'v1.1.4-21',
      version: '1.1.4',
      buildNumber: 21,
      dryRun: true,
      simulateFailStage: 'build_and_sign',
      simulateFailPlatform: 'windows',
    });

    const failed1 = await orch.waitForRun(handle1.runId);
    assert.equal(failed1.status, 'failed');
    assert.equal(failed1.currentStage, 'build_and_sign');
    assert.equal(failed1.stages.preflight.status, 'passed');
    assert.equal(failed1.stages.tag_and_freeze.status, 'passed');
    assert.equal(failed1.stages.build_and_sign.status, 'failed');
    assert.equal(failed1.platformArtifacts.macos?.status, 'passed');
    assert.equal(failed1.platformArtifacts.windows?.status, 'failed');

    const macFinishedAtBeforeResume = failed1.platformArtifacts.macos?.finishedAt;
    const preflightFinishedAtBeforeResume = failed1.stages.preflight.finishedAt;

    // Resume without platform filter -> skips macos and preflight/tag_and_freeze, finishes rest
    const resumedHandle1 = await orch.resumeRun(handle1.runId);
    assert.equal(resumedHandle1.status, 'running');
    const succeeded1 = await orch.waitForRun(handle1.runId);
    assert.equal(succeeded1.status, 'succeeded');
    assert.equal(
      succeeded1.platformArtifacts.macos?.finishedAt,
      macFinishedAtBeforeResume,
    );
    assert.equal(
      succeeded1.stages.preflight.finishedAt,
      preflightFinishedAtBeforeResume,
    );
    assert.equal(succeeded1.platformArtifacts.windows?.status, 'passed');

    // 2. Fail at store_upload on ios, then resume ONLY ios on store_upload
    const handle2 = await orch.startRun({
      projectId: project.id,
      tag: 'v1.1.4-22',
      version: '1.1.4',
      buildNumber: 22,
      dryRun: true,
      simulateFailStage: 'store_upload',
      simulateFailPlatform: 'ios',
    });

    const failed2 = await orch.waitForRun(handle2.runId);
    assert.equal(failed2.status, 'failed');
    assert.equal(failed2.currentStage, 'store_upload');
    assert.equal(failed2.platformArtifacts.macos?.storeUploadStatus, 'uploaded');
    assert.equal(failed2.platformArtifacts.windows?.storeUploadStatus, 'uploaded');
    assert.equal(failed2.platformArtifacts.linux?.storeUploadStatus, 'skipped');
    assert.equal(failed2.platformArtifacts.ios?.storeUploadStatus, 'failed');

    await orch.resumeRun(handle2.runId, {
      stage: 'store_upload',
      platform: 'ios',
    });
    const succeeded2 = await orch.waitForRun(handle2.runId);
    assert.equal(succeeded2.status, 'succeeded');
    assert.equal(succeeded2.platformArtifacts.ios?.storeUploadStatus, 'uploaded');
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('orchestrator: cancelRun cancels queued/active run cleanly', async () => {
  const tmpHome = createTempHome();
  try {
    const store = new SharedStateStore({ homeDir: tmpHome });
    const orch = new ReleaseOrchestrator({ store });
    const project = createDefaultXConnectProject();
    await orch.saveProject(project);

    const handle = await orch.startRun({
      projectId: project.id,
      tag: 'v1.1.4',
      version: '1.1.4',
      buildNumber: 1,
      dryRun: true,
    });

    const canceled = await orch.cancelRun(handle.runId);
    assert.equal(canceled.status, 'canceled');

    const finalState = await orch.waitForRun(handle.runId);
    assert.equal(finalState.status, 'canceled');
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('store & orchestrator: concurrent updateRun lock fencing, preflight, and live verifyRelease', async () => {
  const tmpHome = createTempHome();
  try {
    const store = new SharedStateStore({ homeDir: tmpHome });
    const project = createDefaultXConnectProject();
    await store.saveProject(project);

    const mockFetch = (async () =>
      new Response('ok', { status: 200 })) as unknown as typeof fetch;
    const mockRunner: CommandRunner = {
      async run(cmd) {
        if (cmd === 'gh') {
          return { exitCode: 0, stdout: 'Logged in', stderr: '' };
        }
        return { exitCode: 127, stdout: '', stderr: 'not installed' };
      },
    };

    const orch = new ReleaseOrchestrator({
      store,
      runner: mockRunner,
      fetchFn: mockFetch,
    });

    const preflight = await orch.preflight({
      projectId: project.id,
      tag: 'v1.1.4-21',
      version: '1.1.4',
      buildNumber: 21,
      platforms: ['linux'],
    });
    assert.equal(preflight.ok, true);

    const verified = await orch.verifyRelease({
      projectId: project.id,
      tag: 'v1.1.4-21',
      dryRun: false,
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.checks.length, 5);

    const ghProject: ReleaseProjectConfig = {
      ...project,
      id: 'xconnect-gh',
      backend: 'github-actions',
    };
    await orch.saveProject(ghProject);
    const ghRun = await orch.startRun({
      projectId: ghProject.id,
      tag: 'v1.1.4',
      version: '1.1.4',
      buildNumber: 5,
      platforms: ['macos', 'linux'],
      dryRun: true,
    });
    const completedGh = await orch.waitForRun(ghRun.runId);
    assert.equal(completedGh.status, 'succeeded');
    assert.ok(completedGh.workflowRunUrl?.includes('build-and-release.yml'));

    // Concurrent updateRun mutations must all be preserved via lockfile fencing
    await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        store.updateRun(ghRun.runId, (cur) => ({
          ...cur,
          stages: {
            ...cur.stages,
            preflight: {
              ...cur.stages.preflight,
              logs: [...cur.stages.preflight.logs, `concurrent-entry-${idx}`],
            },
          },
        })),
      ),
    );
    const reloaded = await store.getRun(ghRun.runId);
    assert.ok(reloaded);
    for (let idx = 0; idx < 6; idx++) {
      assert.ok(
        reloaded.stages.preflight.logs.includes(`concurrent-entry-${idx}`),
      );
    }
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('orchestrator: live github-actions backend dispatches, polls, collects 5-platform assets, and syncs distribution', async () => {
  const tmpHome = createTempHome();
  try {
    const store = new SharedStateStore({ homeDir: tmpHome });
    const project = createDefaultXConnectProject();
    await store.saveProject(project);

    let appDispatched = false;
    let distDispatched = false;
    const mockRunner: CommandRunner = {
      async run(cmd, args) {
        if (cmd === 'gh' && args[0] === 'auth') {
          return { exitCode: 0, stdout: 'Logged in', stderr: '' };
        }
        if (cmd === 'gh' && args[0] === 'api' && args[1]?.includes('/git/ref/tags/')) {
          return { exitCode: 0, stdout: '{"ref":"refs/tags/v1.1.5-26"}', stderr: '' };
        }
        if (cmd === 'gh' && args[0] === 'workflow' && args[1] === 'run') {
          const repoIdx = args.indexOf('--repo');
          const repo = repoIdx >= 0 ? args[repoIdx + 1] : '';
          if (repo === 'ai-workspace-xstream/xconnect-app') {
            appDispatched = true;
          } else if (repo === 'ai-workspace-services/distribution') {
            distDispatched = true;
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
          const repoIdx = args.indexOf('--repo');
          const repo = repoIdx >= 0 ? args[repoIdx + 1] : '';
          if (repo === 'ai-workspace-xstream/xconnect-app') {
            return {
              exitCode: 0,
              stdout: JSON.stringify(
                appDispatched
                  ? [{ databaseId: 9001, status: 'in_progress', conclusion: '', url: 'https://github.com/ai-workspace-xstream/xconnect-app/actions/runs/9001', headBranch: 'v1.1.5-26' }]
                  : [],
              ),
              stderr: '',
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify(
              distDispatched
                ? [{ databaseId: 9002, status: 'in_progress', conclusion: '', url: 'https://github.com/ai-workspace-services/distribution/actions/runs/9002', headBranch: 'main' }]
                : [],
            ),
            stderr: '',
          };
        }
        if (cmd === 'gh' && args[0] === 'run' && args[1] === 'view') {
          const runId = args[2];
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: 'completed',
              conclusion: 'success',
              url: `https://github.com/${runId === '9001' ? 'ai-workspace-xstream/xconnect-app' : 'ai-workspace-services/distribution'}/actions/runs/${runId}`,
              jobs: [],
            }),
            stderr: '',
          };
        }
        if (cmd === 'gh' && args[0] === 'release' && args[1] === 'view') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              url: 'https://github.com/ai-workspace-xstream/xconnect-app/releases/tag/v1.1.5-26',
              assets: [
                { name: 'xconnect.dmg', size: 10 },
                { name: 'xconnect-windows.msi', size: 10 },
                { name: 'xconnect-linux-amd64.deb', size: 10 },
                { name: 'xconnect.ipa', size: 10 },
                { name: 'app-release.apk', size: 10 },
              ],
            }),
            stderr: '',
          };
        }
        return { exitCode: 127, stdout: '', stderr: 'not installed' };
      },
    };
    const mockFetch = (async () =>
      new Response('{"tag":"v1.1.5-26"}', { status: 200 })) as unknown as typeof fetch;

    const orch = new ReleaseOrchestrator({
      store,
      runner: mockRunner,
      fetchFn: mockFetch,
    });
    const run = await orch.startRun({
      projectId: project.id,
      tag: 'v1.1.5-26',
      version: '1.1.5',
      buildNumber: 26,
      dryRun: false,
    });
    const done = await orch.waitForRun(run.runId);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.workflowRunUrl, 'https://github.com/ai-workspace-xstream/xconnect-app/actions/runs/9001');
    assert.equal(done.distributionRunUrl, 'https://github.com/ai-workspace-services/distribution/actions/runs/9002');
    assert.equal(done.platformArtifacts.macos?.files[0].name, 'xconnect.dmg');
    assert.equal(done.platformArtifacts.ios?.files[0].name, 'xconnect.ipa');
    assert.equal(done.platformArtifacts.android?.files[0].name, 'app-release.apk');
    assert.equal(done.platformArtifacts.windows?.files[0].name, 'xconnect-windows.msi');
    assert.equal(done.platformArtifacts.linux?.files[0].name, 'xconnect-linux-amd64.deb');
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('orchestrator: attaches to active workflow run on resume without duplicate dispatch', async () => {
  const tmpHome = createTempHome();
  try {
    const store = new SharedStateStore({ homeDir: tmpHome });
    const project = createDefaultXConnectProject();
    await store.saveProject(project);

    let appDispatched = false;
    let distDispatched = false;
    const mockRunner: CommandRunner = {
      async run(cmd, args) {
        if (cmd === 'gh' && args[0] === 'auth') {
          return { exitCode: 0, stdout: 'Logged in', stderr: '' };
        }
        if (cmd === 'gh' && args[0] === 'api' && args[1]?.includes('/git/ref/tags/')) {
          return { exitCode: 0, stdout: '{"ref":"refs/tags/v1.1.5-26"}', stderr: '' };
        }
        if (cmd === 'gh' && args[0] === 'workflow' && args[1] === 'run') {
          const repoIdx = args.indexOf('--repo');
          const repo = repoIdx >= 0 ? args[repoIdx + 1] : '';
          if (repo === 'ai-workspace-xstream/xconnect-app') {
            appDispatched = true;
          } else if (repo === 'ai-workspace-services/distribution') {
            distDispatched = true;
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
          const repoIdx = args.indexOf('--repo');
          const repo = repoIdx >= 0 ? args[repoIdx + 1] : '';
          if (repo === 'ai-workspace-xstream/xconnect-app') {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                {
                  databaseId: 9101,
                  status: 'in_progress',
                  conclusion: '',
                  url: 'https://github.com/ai-workspace-xstream/xconnect-app/actions/runs/9101',
                  headBranch: 'v1.1.5-26',
                },
              ]),
              stderr: '',
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify(
              distDispatched
                ? [{ databaseId: 9102, status: 'in_progress', conclusion: '', url: 'https://github.com/ai-workspace-services/distribution/actions/runs/9102', headBranch: 'main' }]
                : [],
            ),
            stderr: '',
          };
        }
        if (cmd === 'gh' && args[0] === 'run' && args[1] === 'view') {
          const runId = args[2];
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: 'completed',
              conclusion: 'success',
              url: `https://github.com/${runId === '9101' ? 'ai-workspace-xstream/xconnect-app' : 'ai-workspace-services/distribution'}/actions/runs/${runId}`,
              jobs: [],
            }),
            stderr: '',
          };
        }
        if (cmd === 'gh' && args[0] === 'release' && args[1] === 'view') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              url: 'https://github.com/ai-workspace-xstream/xconnect-app/releases/tag/v1.1.5-26',
              assets: [
                { name: 'xconnect.dmg', size: 10 },
                { name: 'xconnect-windows.msi', size: 10 },
                { name: 'xconnect-linux-amd64.deb', size: 10 },
                { name: 'xconnect.ipa', size: 10 },
                { name: 'app-release.apk', size: 10 },
              ],
            }),
            stderr: '',
          };
        }
        return { exitCode: 127, stdout: '', stderr: 'not installed' };
      },
    };
    const mockFetch = (async () =>
      new Response('{"tag":"v1.1.5-26"}', { status: 200 })) as unknown as typeof fetch;

    const orch = new ReleaseOrchestrator({
      store,
      runner: mockRunner,
      fetchFn: mockFetch,
    });
    const run = await orch.startRun({
      projectId: project.id,
      tag: 'v1.1.5-26',
      version: '1.1.5',
      buildNumber: 26,
      dryRun: false,
    });
    const done = await orch.waitForRun(run.runId);
    assert.equal(done.status, 'succeeded');
    assert.equal(appDispatched, false);
    assert.equal(distDispatched, true);
    assert.equal(done.workflowRunUrl, 'https://github.com/ai-workspace-xstream/xconnect-app/actions/runs/9101');
    assert.equal(done.distributionRunUrl, 'https://github.com/ai-workspace-services/distribution/actions/runs/9102');
    assert.equal(done.platformArtifacts.macos?.files[0].name, 'xconnect.dmg');
    assert.equal(done.platformArtifacts.ios?.files[0].name, 'xconnect.ipa');
    assert.equal(done.platformArtifacts.android?.files[0].name, 'app-release.apk');
    assert.equal(done.platformArtifacts.windows?.files[0].name, 'xconnect-windows.msi');
    assert.equal(done.platformArtifacts.linux?.files[0].name, 'xconnect-linux-amd64.deb');
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('orchestrator: validates uploadKeyValidAfter, device install guard, review pack, ledger immutability, and ACP model map', async () => {
  const tmpHome = createTempHome();
  try {
    const store = new SharedStateStore({ homeDir: tmpHome });
    const base = createDefaultXConnectProject();
    const futureIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const mockRunner: CommandRunner = {
      async run(cmd, args) {
        if (cmd === 'gh' && args[0] === 'auth') {
          return { exitCode: 0, stdout: 'Logged in', stderr: '' };
        }
        if (cmd === 'ssh') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ processes: ['xconnect-core'], interfaces: ['XConnect'] }),
            stderr: '',
          };
        }
        if (cmd === 'which') {
          return { exitCode: 0, stdout: '/usr/local/bin/codex', stderr: '' };
        }
        return { exitCode: 127, stdout: '', stderr: 'not installed' };
      },
    };

    const orch = new ReleaseOrchestrator({ store, runner: mockRunner });
    const blockedProject: ReleaseProjectConfig = {
      ...base,
      id: 'xconnect-key-pending',
      platforms: {
        ...base.platforms,
        android: {
          ...base.platforms.android,
          uploadKeyValidAfter: futureIso,
          uploadKeySha256: 'abcdef1234567890',
        },
      },
    };
    await orch.saveProject(blockedProject);

    const pre = await orch.preflight({
      projectId: blockedProject.id,
      tag: 'v1.1.5-27',
      version: '1.1.5',
      buildNumber: 27,
      platforms: ['android', 'windows'],
    });
    assert.equal(pre.ok, false);
    assert.equal(pre.checks.find((c) => c.id === 'android-upload-key-window')?.passed, false);
    assert.equal(pre.checks.find((c) => c.id === 'windows-msix-identity')?.passed, true);

    const guardBlocked = await orch.checkDeviceInstallGuard({
      projectId: blockedProject.id,
      platform: 'windows',
      sshTargetOverride: 'Administrator@192.168.0.106',
    });
    assert.equal(guardBlocked.safeToInstall, false);
    assert.equal(guardBlocked.requiresHumanApproval, true);
    assert.deepEqual(guardBlocked.activeProcesses, ['xconnect-core']);
    assert.deepEqual(guardBlocked.activeVpnInterfaces, ['XConnect']);

    const cuaProject: ReleaseProjectConfig = {
      ...base,
      id: 'xconnect-cua',
      platforms: {
        ...base.platforms,
        android: {
          ...base.platforms.android,
          submissionMode: 'cua-assisted',
        },
      },
    };
    await orch.saveProject(cuaProject);
    const run = await orch.startRun({
      projectId: cuaProject.id,
      tag: 'v1.1.5-27',
      version: '1.1.5',
      buildNumber: 27,
      platforms: ['android'],
      dryRun: true,
    });
    const done = await orch.waitForRun(run.runId);
    assert.equal(done.status, 'succeeded');

    const pack = await orch.generateReviewPack(done.runId);
    assert.equal(pack.humanApprovalRequired, true);
    assert.equal(pack.googlePlay.releaseName, '27 (1.1.5)');
    assert.equal(pack.googlePlay.releaseNameLengthOk, true);
    assert.equal(pack.microsoftStore.packageIdentity, 'XWorkTechnologiesLLC.XConnectVPN');
    assert.equal(pack.microsoftStore.msiVersion, '1.1.27.0');
    assert.ok(pack.apple.guideline21bDraftEn.includes('us-xconnect-01.svc.plus'));

    await store.recordLedgerEntry({
      projectId: cuaProject.id,
      tag: 'v1.1.5-27',
      version: '1.1.5',
      buildNumber: 27,
      status: 'published',
      publishedAt: new Date().toISOString(),
      runId: done.runId,
      digests: { android: ['sha-a'] },
    });
    await assert.rejects(
      () => store.assertLedgerNotPublished(cuaProject.id, 'v1.1.5-27', 27),
      /Immutable ledger guard/i,
    );

    const acp = await orch.getAcpStatus();
    assert.equal(acp.modelMap['codex-acp'].model, 'gpt-6.1-terra');
    assert.equal(acp.modelMap['grok-build-acp'].model, 'grok-4.7');
    assert.equal(acp.modelMap['antigravity-acp'].model, 'gemini-4-hydrogen');
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});
