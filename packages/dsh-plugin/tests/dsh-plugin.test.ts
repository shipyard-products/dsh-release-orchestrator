import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ReleaseOrchestrator,
  SharedStateStore,
  type CommandRunner,
  type ReleaseProjectConfig,
  type ReleaseRun,
} from '@ai-workspace-lab/release-orchestrator-core';
import {
  apply as applyHost,
  inject as hostInject,
  name as hostPluginName,
  type AgentToolDefinition,
  type CordisContext,
  type RouteRequest,
  type RouteResult,
  type WebRouteHandler,
} from '../src/index.ts';
import {
  applyClient,
  buildReleasePanelViewModel,
  type ClientSlotEntry,
  type ClientSlotName,
  type DshClientContext,
  type MainViewDescriptor,
  type SettingsSectionDescriptor,
  type SidebarPanelEntry,
} from '../src/client.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

interface RegisteredRoute {
  method: 'GET' | 'POST' | 'PUT';
  pattern: string;
  handler: WebRouteHandler;
}

class MockRouter {
  readonly routes: RegisteredRoute[] = [];

  get(path: string, handler: WebRouteHandler): void {
    this.routes.push({ method: 'GET', pattern: path, handler });
  }

  post(path: string, handler: WebRouteHandler): void {
    this.routes.push({ method: 'POST', pattern: path, handler });
  }

  put(path: string, handler: WebRouteHandler): void {
    this.routes.push({ method: 'PUT', pattern: path, handler });
  }

  async dispatch(
    method: 'GET' | 'POST' | 'PUT',
    urlPath: string,
    body?: unknown,
  ): Promise<RouteResult> {
    for (const route of this.routes) {
      if (route.method !== method) {
        continue;
      }
      const params = matchRoute(route.pattern, urlPath);
      if (!params) {
        continue;
      }
      const req: RouteRequest = {
        params,
        query: {},
        body,
      };
      const result = await route.handler(req);
      assert.ok(result, `Expected route ${method} ${urlPath} to return RouteResult`);
      return result;
    }
    throw new Error(`No registered route matched ${method} ${urlPath}`);
  }
}

function matchRoute(
  pattern: string,
  actualPath: string,
): Record<string, string> | null {
  const patternParts = pattern.split('/').filter(Boolean);
  const actualParts = actualPath.split('/').filter(Boolean);
  if (patternParts.length !== actualParts.length) {
    return null;
  }
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i++) {
    const p = patternParts[i];
    const a = actualParts[i];
    if (p.startsWith(':')) {
      params[p.slice(1)] = decodeURIComponent(a);
    } else if (p !== a) {
      return null;
    }
  }
  return params;
}

class MockToolRegistry {
  readonly tools = new Map<string, AgentToolDefinition<any, any>>();

  register(tool: AgentToolDefinition<any, any>): void {
    this.tools.set(tool.name, tool);
  }

  async invoke<T = unknown>(
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<T> {
    const tool = this.tools.get(toolName);
    assert.ok(tool, `Expected tool "${toolName}" to be registered`);
    return (await tool.execute(input)) as T;
  }
}

function createValidProject(id = 'xconnect-app'): ReleaseProjectConfig {
  return {
    id,
    name: 'XConnect App',
    appRepo: 'ai-workspace-xstream/xconnect-app',
    defaultBranch: 'main',
    backend: 'hybrid-local-remote',
    githubWorkflow: 'release.yml',
    distributionRepo: 'ai-workspace-infra/distribution',
    distributionWorkflow: 'sync-release-catalog.yml',
    gitopsRepo: 'ai-workspace-infra/gitops',
    gitopsChannelsFiles: ['apps/xconnect/channels.yaml'],
    gitopsRolloutFile: 'apps/xconnect/rollout-revision.yaml',
    downloadPageUrl: 'https://xconnect.svc.plus/download',
    releaseMatrixUrl: 'https://dl.svc.plus/xconnect/release-matrix.json',
    cnReleaseMatrixUrl: 'https://cn-dl.svc.plus/xconnect/release-matrix.json',
    credentialRefs: {
      appleTeamId: 'TEAM123456',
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
      },
    },
    storeChannels: {
      iosTestflightUrl: 'https://testflight.apple.com/join/5gPuRsBr',
      windowsStoreUrl: 'https://apps.microsoft.com/detail/9mx4zclgfk5h',
      androidPlayUrl: 'https://play.google.com/store/apps/details?id=plus.svc.xconnect',
    },
  };
}

async function pollUntil(
  fn: () => Promise<ReleaseRun>,
  predicate: (run: ReleaseRun) => boolean,
  timeoutMs = 5000,
): Promise<ReleaseRun> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await fn();
    if (predicate(run)) {
      return run;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  const finalRun = await fn();
  throw new Error(
    `Timed out waiting for run condition. Current status=${finalRun.status}, stage=${finalRun.currentStage}`,
  );
}

describe('dsh-plugin package metadata & cordis patch', () => {
  it('mirrors DSH 0.2.2-rc.5 metadata and cordis.patch.yml defaults', () => {
    const pkg = JSON.parse(
      readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'),
    ) as Record<string, any>;

    assert.equal(pkg.name, '@ai-workspace-lab/dsh-release-orchestrator');
    assert.equal(pkg.version, '0.1.1');
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.main, './lib/index.js');
    assert.equal(pkg.exports['.'].default, './lib/index.js');
    assert.equal(pkg.exports['./client'].default, './lib/dsh-client.js');
    assert.equal(pkg.exports['./package.json'], './package.json');
    assert.equal(pkg.exports['./cordis.patch.yml'], './cordis.patch.yml');
    assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
    assert.deepEqual(hostInject, ['webServer', 'tools']);
    assert.equal(pkg.dsh.client.platform, 'web');
    assert.deepEqual(pkg.dsh.client.inject, [
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-client-ui-renderer',
      '@deepseek-ai/dsh-client-ui-settings',
    ]);
    assert.equal(pkg.dsh.compatibility.dshReleases['0.2.2-rc.5'], 'compatible');
    assert.equal(pkg.dsh.compatibility.dshReleases['0.4.0-rc.1'], 'compatible');
    assert.equal(pkg.dsh.compatibility.dsh, '>=0.2.2-0 <0.2.3-0 || >=0.3.0-rc.1 <0.5.0-0');
    assert.deepEqual(pkg.dependencies, undefined);

    const patchYaml = readFileSync(join(PLUGIN_ROOT, 'cordis.patch.yml'), 'utf8');
    assert.match(patchYaml, /^- insert:\n    - id: release-orchestrator/m);
    assert.match(patchYaml, /name: "@ai-workspace-lab\/dsh-release-orchestrator"/);
    assert.match(patchYaml, /defaultBackend: hybrid-local-remote/);
    assert.match(patchYaml, /excludeHarmonyOs: true/);
  });
});

describe('dsh-plugin Host routes & Agent tools', () => {
  it('registers all 10 routes and 7 tools sharing one orchestrator instance', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'dsh-plugin-test-'));
    try {
      const router = new MockRouter();
      const tools = new MockToolRegistry();
      const ctx: CordisContext = { router, tools };

      assert.equal(hostPluginName, 'release-orchestrator');
      const handle = applyHost(ctx, { homeDir: tempHome });

      assert.equal(handle.routes.length, 14);
      assert.deepEqual(
        router.routes.map((r) => `${r.method} ${r.pattern}`),
        [
          'GET /plugins/release-orchestrator/state',
          'GET /plugins/release-orchestrator/projects',
          'PUT /plugins/release-orchestrator/projects/:id',
          'POST /plugins/release-orchestrator/runs/preflight',
          'POST /plugins/release-orchestrator/runs',
          'GET /plugins/release-orchestrator/runs/:runId',
          'POST /plugins/release-orchestrator/runs/:runId/resume',
          'POST /plugins/release-orchestrator/runs/:runId/cancel',
          'POST /plugins/release-orchestrator/verify',
          'GET /plugins/release-orchestrator/runs/:runId/announce',
          'GET /plugins/release-orchestrator/runs/:runId/review-pack',
          'POST /plugins/release-orchestrator/device-guard',
          'GET /plugins/release-orchestrator/acp/status',
          'GET /plugins/release-orchestrator/ledger',
        ],
      );

      assert.deepEqual(handle.tools, [
        'release_preflight',
        'release_run',
        'release_status',
        'release_resume',
        'release_cancel',
        'release_verify',
        'release_announce',
        'release_review_pack',
        'release_device_guard',
        'release_acp_status',
      ]);

      const stateRes = await router.dispatch(
        'GET',
        '/plugins/release-orchestrator/state',
      );
      assert.equal(stateRes.status, 200);
      const stateBody = stateRes.body as Record<string, any>;
      assert.equal(stateBody.plugin, 'release-orchestrator');
      assert.ok(stateBody.credentials);
      assert.equal(typeof stateBody.projectsCount, 'number');
      assert.ok(Array.isArray(stateBody.recentRuns));
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('registers one authenticated DSH webServer route and dispatches plugin endpoints', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'dsh-plugin-webserver-'));
    try {
      let registeredRoute: {
        kind: 'prefix';
        path: string;
        auth: 'required';
        handler: (req: { method?: string; url?: string }, res: {
          statusCode: number;
          setHeader: (name: string, value: string) => void;
          end: (body?: string) => void;
        }) => void | Promise<void>;
      } | undefined;
      const webServer = {
        register(route: NonNullable<typeof registeredRoute>) {
          registeredRoute = route;
          return () => {};
        },
      };
      const tools = new MockToolRegistry();
      applyHost({ webServer, tools } as CordisContext, { homeDir: tempHome });

      assert.ok(registeredRoute);
      assert.equal(registeredRoute.kind, 'prefix');
      assert.equal(registeredRoute.path, '/plugins/release-orchestrator');
      assert.equal(registeredRoute.auth, 'required');

      let body = '';
      const response = {
        statusCode: 0,
        setHeader() {},
        end(value = '') { body = value; },
      };
      await registeredRoute.handler({
        method: 'GET',
        url: '/plugins/release-orchestrator/state',
      }, response);
      assert.equal(response.statusCode, 200);
      assert.equal(JSON.parse(body).plugin, 'release-orchestrator');
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('rejects secret payloads and HarmonyOS platforms on PUT /projects/:id', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'dsh-plugin-secrets-'));
    try {
      const router = new MockRouter();
      const tools = new MockToolRegistry();
      applyHost({ router, tools }, { homeDir: tempHome });

      const baseProject = createValidProject('test-app');

      // Secret key rejection
      const secretKeyRes = await router.dispatch(
        'PUT',
        '/plugins/release-orchestrator/projects/test-app',
        {
          ...baseProject,
          credentialRefs: {
            ...baseProject.credentialRefs,
            token: 'ghp_1234567890abcdef1234567890abcdef',
          },
        },
      );
      assert.equal(secretKeyRes.status, 400);
      assert.match((secretKeyRes.body as { error: string }).error, /secret|token/i);
      assert.doesNotMatch(
        JSON.stringify(secretKeyRes.body),
        /ghp_1234567890abcdef1234567890abcdef/,
      );

      // Private key PEM rejection
      const pemRes = await router.dispatch(
        'PUT',
        '/plugins/release-orchestrator/projects/test-app',
        {
          ...baseProject,
          notes:
            '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF\n-----END PRIVATE KEY-----',
        },
      );
      assert.equal(pemRes.status, 400);

      // HarmonyOS exclusion
      const harmonyRes = await router.dispatch(
        'PUT',
        '/plugins/release-orchestrator/projects/test-app',
        {
          ...baseProject,
          platforms: {
            ...baseProject.platforms,
            harmonyos: {
              enabled: true,
              formats: ['hap'],
              runnerHost: 'local-mac',
            },
          },
        },
      );
      assert.equal(harmonyRes.status, 400);
      assert.match((harmonyRes.body as { error: string }).error, /harmony|unsupported/i);

      // Valid sanitized save succeeds
      const okRes = await router.dispatch(
        'PUT',
        '/plugins/release-orchestrator/projects/test-app',
        baseProject,
      );
      assert.equal(okRes.status, 200);
      assert.equal((okRes.body as { project: ReleaseProjectConfig }).project.id, 'test-app');

      const listRes = await router.dispatch(
        'GET',
        '/plugins/release-orchestrator/projects',
      );
      assert.equal(listRes.status, 200);
      const listed = (listRes.body as { projects: ReleaseProjectConfig[] }).projects;
      assert.ok(listed.some((p) => p.id === 'test-app'));
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('supports preflight, async run, failure polling, resume, verify, and announce across HTTP routes & DSH tools', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'dsh-plugin-flow-'));
    try {
      const router = new MockRouter();
      const tools = new MockToolRegistry();
      const fastRunner: CommandRunner = {
        async run(cmd) {
          if (cmd === 'security') {
            return {
              stdout: '1) ABC123 "Apple Distribution: Test"\n1 valid identities found\n',
              stderr: '',
              exitCode: 0,
            };
          }
          return { stdout: 'ok\n', stderr: '', exitCode: 0 };
        },
      };
      const orchestrator = new ReleaseOrchestrator({
        store: new SharedStateStore({ homeDir: tempHome }),
        runner: fastRunner,
      });
      applyHost({ router, tools }, { orchestrator });

      const project = createValidProject('xconnect-app');
      const saveRes = await router.dispatch(
        'PUT',
        '/plugins/release-orchestrator/projects/xconnect-app',
        project,
      );
      assert.equal(saveRes.status, 200);

      // 1. Preflight via HTTP route and DSH tool
      const preflightRouteRes = await router.dispatch(
        'POST',
        '/plugins/release-orchestrator/runs/preflight',
        {
          projectId: 'xconnect-app',
          tag: 'v1.2.0-10',
          version: '1.2.0',
          buildNumber: 10,
        },
      );
      assert.equal(preflightRouteRes.status, 200);
      const preflightBody = preflightRouteRes.body as {
        ok: boolean;
        platforms: string[];
        checks: Array<{ id: string; passed: boolean }>;
      };
      assert.equal(preflightBody.ok, true);
      for (const id of ['project-config', 'platforms', 'release-tag', 'version-build']) {
        const chk = preflightBody.checks.find((c) => c.id === id);
        assert.ok(chk?.passed, `Expected preflight check "${id}" to pass`);
      }

      const preflightToolRes = await tools.invoke<{
        ok: boolean;
        platforms: string[];
        checks: Array<{ id: string; passed: boolean }>;
      }>(
        'release_preflight',
        {
          projectId: 'xconnect-app',
          tag: 'v1.2.0-10',
          version: '1.2.0',
          buildNumber: 10,
        },
      );
      assert.equal(preflightToolRes.ok, true);
      assert.deepEqual(preflightToolRes.platforms, [
        'macos',
        'windows',
        'linux',
        'ios',
        'android',
      ]);

      // 2. Start dry-run with simulated iOS build_and_sign failure via HTTP route
      const startRes = await router.dispatch(
        'POST',
        '/plugins/release-orchestrator/runs',
        {
          projectId: 'xconnect-app',
          tag: 'v1.2.0-10',
          version: '1.2.0',
          buildNumber: 10,
          dryRun: true,
          simulateFailStage: 'build_and_sign',
          simulateFailPlatform: 'ios',
        },
      );
      assert.equal(startRes.status, 202);
      const initialRun = startRes.body as ReleaseRun;
      assert.ok(initialRun.runId);

      // 3. Poll status via GET /runs/:runId until failed
      const failedRun = await pollUntil(async () => {
        const res = await router.dispatch(
          'GET',
          `/plugins/release-orchestrator/runs/${initialRun.runId}`,
        );
        assert.equal(res.status, 200);
        return res.body as ReleaseRun;
      }, (run) => run.status === 'failed');

      assert.equal(failedRun.currentStage, 'build_and_sign');
      assert.equal(failedRun.platformArtifacts.ios?.status, 'failed');

      // Check view model for failed run
      const failedVm = buildReleasePanelViewModel(failedRun, [project]);
      assert.equal(failedVm.resumeAction.visible, true);
      assert.equal(failedVm.resumeAction.targetStage, 'build_and_sign');
      assert.deepEqual(failedVm.resumeAction.failedPlatforms, ['ios']);

      // 4. Resume via HTTP route and poll via DSH tool release_status
      const resumeRes = await router.dispatch(
        'POST',
        `/plugins/release-orchestrator/runs/${initialRun.runId}/resume`,
        { dryRun: true },
      );
      assert.equal(resumeRes.status, 202);

      const succeededRun = await pollUntil(
        () => tools.invoke<ReleaseRun>('release_status', { runId: initialRun.runId }),
        (run) => run.status === 'succeeded',
      );
      assert.equal(succeededRun.status, 'succeeded');
      assert.equal(succeededRun.stages.verify_and_announce.status, 'passed');

      // 5. Verify & Announce via both HTTP route and DSH tool
      const verifyRes = await router.dispatch(
        'POST',
        '/plugins/release-orchestrator/verify',
        {
          projectId: 'xconnect-app',
          tag: 'v1.2.0-10',
          dryRun: true,
        },
      );
      assert.equal(verifyRes.status, 200);
      assert.equal((verifyRes.body as { ok: boolean }).ok, true);

      const verifyToolRes = await tools.invoke<{ ok: boolean }>('release_verify', {
        projectId: 'xconnect-app',
        tag: 'v1.2.0-10',
        dryRun: true,
      });
      assert.equal(verifyToolRes.ok, true);

      const announceRes = await router.dispatch(
        'GET',
        `/plugins/release-orchestrator/runs/${initialRun.runId}/announce`,
      );
      assert.equal(announceRes.status, 200);
      assert.ok((announceRes.body as { zh: string }).zh.includes('v1.2.0-10'));

      const announceToolRes = await tools.invoke<{ en: string }>(
        'release_announce',
        { runId: initialRun.runId },
      );
      assert.ok(announceToolRes.en.includes('v1.2.0-10'));

      // 6. Start via DSH tool & verify cancel/status lifecycle settles cleanly
      const toolStarted = await tools.invoke<ReleaseRun>('release_run', {
        projectId: 'xconnect-app',
        tag: 'v1.2.0-11',
        version: '1.2.0',
        buildNumber: 11,
        dryRun: true,
      });
      assert.ok(toolStarted.runId);
      const cancelRes = await router.dispatch(
        'POST',
        `/plugins/release-orchestrator/runs/${toolStarted.runId}/cancel`,
      );
      assert.ok(cancelRes.status === 200 || cancelRes.status === 409);
      await pollUntil(
        () => tools.invoke<ReleaseRun>('release_status', { runId: toolStarted.runId }),
        (run) =>
          run.status === 'canceled' ||
          run.status === 'succeeded' ||
          run.status === 'failed',
      );
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});

describe('dsh-plugin Client slot registration & view model', () => {
  it('registers sidebar.panellist, main, and secret-free settings.section slots', () => {
    const registered = new Map<ClientSlotName, ClientSlotEntry>();
    const clientCtx: DshClientContext = {
      registerSlot(slot, entry) {
        registered.set(slot, entry);
      },
    };

    const result = applyClient(clientCtx);
    assert.equal(result.pluginId, 'release-orchestrator');
    assert.deepEqual(result.registeredSlots, [
      'sidebar.panellist',
      'main',
      'settings.section',
      'bot-team.catalog',
    ]);

    const sidebar = registered.get('sidebar.panellist') as SidebarPanelEntry;
    assert.equal(sidebar.id, 'release-orchestrator');
    assert.equal(sidebar.label, '多端发版');
    assert.equal(sidebar.labelEn, 'Release');

    const mainView = registered.get('main') as MainViewDescriptor;
    assert.deepEqual(mainView.supportedPlatforms, [
      'macos',
      'windows',
      'linux',
      'ios',
      'android',
    ]);
    assert.ok(mainView.excludedPlatforms.includes('harmonyos'));
    assert.equal(mainView.stages.length, 7);

    const settings = registered.get('settings.section') as SettingsSectionDescriptor;
    assert.equal(settings.id, 'release-orchestrator');
    assert.equal(settings.containsSecrets, false);

    const allFields = settings.groups.flatMap((g) => g.fields);
    const fieldNames = allFields.map((f) => f.name);
    assert.ok(fieldNames.includes('appRepo'));
    assert.ok(fieldNames.includes('backend'));
    assert.ok(fieldNames.includes('runners.local-mac.keychainProfile'));
    assert.ok(fieldNames.includes('runners.remote-linux.sshTarget'));
    assert.ok(fieldNames.includes('runners.remote-windows.sshTarget'));
    assert.ok(fieldNames.includes('distributionRepo'));
    assert.ok(fieldNames.includes('gitopsRepo'));
    assert.ok(fieldNames.includes('storeChannels.iosTestflightUrl'));

    // Ensure ZERO password/token inputs
    for (const field of allFields) {
      assert.notEqual((field as { type: string }).type, 'password');
      assert.doesNotMatch(
        field.name.toLowerCase(),
        /(password|passwd|secret|token|apikey|privatekey|p8)/,
      );
    }
  });

  it('builds 5-platform matrix, 7-stage progress, and store channel summary view model', () => {
    const project = createValidProject('xconnect-app');
    const vm = buildReleasePanelViewModel(null, [project]);

    assert.equal(vm.platformMatrix.length, 5);
    assert.deepEqual(
      vm.platformMatrix.map((row) => row.platform),
      ['macos', 'windows', 'linux', 'ios', 'android'],
    );
    assert.equal(
      vm.platformMatrix.some((row) => (row.platform as string) === 'harmonyos'),
      false,
    );
    assert.ok(vm.excludedPlatforms.includes('harmonyos'));
    assert.equal(vm.stages.length, 7);
    assert.equal(vm.progress.totalStages, 7);
    assert.equal(vm.resumeAction.visible, false);
    assert.equal(vm.storeChannels.configuredCount, 3);
    assert.equal(vm.storeChannels.channels[0].label, 'Apple TestFlight');
    assert.equal(
      vm.storeChannels.channels[0].url,
      'https://testflight.apple.com/join/5gPuRsBr',
    );
  });
});
