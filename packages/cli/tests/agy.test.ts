import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  ReleaseOrchestrator,
  SharedStateStore,
} from '@ai-workspace-lab/release-orchestrator-core';
import {
  discoverPublishTargets,
  installAgyPlugin,
  publishNpmBatch,
  runCli,
  startAgySidecar,
  topoSortPackages,
  type AgySidecarHandle,
  type LiveCiSnapshot,
} from '../src/index.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');

function createBufferIo() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

describe('AGY plugin bundle, installer, and sidecar UI', () => {
  let tempRoot: string;
  let tempStoreHome: string;
  let tempInstallHome: string;
  let sidecar: AgySidecarHandle | null = null;
  let authedSidecar: AgySidecarHandle | null = null;

  before(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'release-orch-agy-test-'));
    tempStoreHome = join(tempRoot, 'store-home');
    tempInstallHome = join(tempRoot, 'install-home');
  });

  after(async () => {
    if (sidecar) {
      await sidecar.close();
      sidecar = null;
    }
    if (authedSidecar) {
      await authedSidecar.close();
      authedSidecar = null;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('installs AGY plugin cleanly with dry-run, local-node, --force, and --use-npx modes', () => {
    // 1. dry-run makes no disk modifications
    const dryResult = installAgyPlugin({
      home: tempInstallHome,
      repoRoot: REPO_ROOT,
      dryRun: true,
    });
    assert.equal(dryResult.ok, true);
    assert.equal(dryResult.dryRun, true);
    assert.equal(dryResult.mode, 'local-node');
    assert.equal(existsSync(dryResult.pluginDir), false);
    assert.ok(dryResult.filesCopied.includes('plugin.json'));
    assert.ok(dryResult.filesCopied.includes('mcp_config.json'));
    assert.ok(dryResult.filesCopied.includes('assets/logo.svg'));
    assert.ok(dryResult.filesCopied.includes('rules/release-guardrails.md'));
    assert.ok(dryResult.filesCopied.includes('skills/release-orchestrator/SKILL.md'));
    assert.ok(dryResult.filesCopied.includes('sidecars/release-orchestrator/sidecar.json'));

    // 2. Real local-node install copies all files and rewrites absolute paths
    const realResult = installAgyPlugin({
      home: tempInstallHome,
      repoRoot: REPO_ROOT,
    });
    assert.equal(realResult.ok, true);
    assert.equal(realResult.existed, false);
    assert.ok(existsSync(join(realResult.pluginDir, 'plugin.json')));
    assert.ok(existsSync(join(realResult.pluginDir, 'assets', 'logo.svg')));

    const mcpConfig = JSON.parse(
      readFileSync(join(realResult.pluginDir, 'mcp_config.json'), 'utf8'),
    ) as { mcpServers: Record<string, { command: string; args: string[] }> };
    assert.ok(mcpConfig.mcpServers.ro);
    assert.equal(mcpConfig.mcpServers.ro.command, process.execPath);
    assert.equal(
      mcpConfig.mcpServers.ro.args[0],
      join(REPO_ROOT, 'packages', 'mcp-server', 'src', 'stdio.ts'),
    );

    const sidecarConfig = JSON.parse(
      readFileSync(
        join(realResult.pluginDir, 'sidecars', 'release-orchestrator', 'sidecar.json'),
        'utf8',
      ),
    ) as { command: string; args: string[]; has_web_ui: boolean };
    assert.equal(sidecarConfig.has_web_ui, true);
    assert.equal(sidecarConfig.command, process.execPath);
    assert.deepEqual(sidecarConfig.args, [
      join(REPO_ROOT, 'packages', 'cli', 'src', 'cli.ts'),
      'ui',
    ]);

    // 3. Re-install without --force refuses overwrite
    assert.throws(
      () =>
        installAgyPlugin({
          home: tempInstallHome,
          repoRoot: REPO_ROOT,
        }),
      /--force/i,
    );

    // 4. --force + --use-npx overwrites with npx commands
    const npxResult = installAgyPlugin({
      home: tempInstallHome,
      repoRoot: REPO_ROOT,
      force: true,
      useNpx: true,
    });
    assert.equal(npxResult.existed, true);
    assert.equal(npxResult.mode, 'npx');
    assert.equal(npxResult.mcpCommand, 'npx');
    assert.equal(npxResult.sidecarCommand, 'npx');
  });

  it('install-agy CLI subcommand supports --target-dir, --dry-run, and --json', async () => {
    const customDir = join(tempRoot, 'custom-plugin-dir');
    const buf = createBufferIo();
    const code = await runCli(
      ['install-agy', '--target-dir', customDir, '--json'],
      { io: buf.io },
    );
    assert.equal(code, 0, buf.getStderr());
    const payload = JSON.parse(buf.getStdout()) as {
      ok: boolean;
      pluginId: string;
      pluginDir: string;
    };
    assert.equal(payload.ok, true);
    assert.equal(payload.pluginId, 'dsh-release-orchestrator');
    assert.equal(payload.pluginDir, customDir);
    assert.ok(existsSync(join(customDir, 'plugin.json')));
  });

  it('keeps all MCP qualified tool names within AGY 64-character limit', () => {
    const pluginJson = JSON.parse(
      readFileSync(join(REPO_ROOT, 'integrations', 'agy-plugin', 'plugin.json'), 'utf8'),
    ) as { name: string };
    const mcpJson = JSON.parse(
      readFileSync(join(REPO_ROOT, 'integrations', 'agy-plugin', 'mcp_config.json'), 'utf8'),
    ) as { mcpServers: Record<string, unknown> };
    const toolsSrc = readFileSync(
      join(REPO_ROOT, 'packages', 'mcp-server', 'src', 'tools.ts'),
      'utf8',
    );
    const toolNames = Array.from(toolsSrc.matchAll(/name:\s*'([^']+)'/g)).map((m) => m[1]);
    assert.ok(toolNames.length >= 13);

    for (const serverKey of Object.keys(mcpJson.mcpServers)) {
      for (const toolName of toolNames) {
        const fq = `mcp_${pluginJson.name}_${serverKey}_${toolName}`;
        assert.ok(
          fq.length <= 64,
          `Qualified MCP tool name exceeds 64 chars (${fq.length}): ${fq}`,
        );
      }
    }
  });

  it('serves AGY Web UI sidecar endpoints cleanly without secrets', async () => {
    const store = new SharedStateStore({ homeDir: tempStoreHome });
    const orchestrator = new ReleaseOrchestrator({ store });
    sidecar = await startAgySidecar({
      orchestrator,
      port: 0,
      silent: true,
    });

    // 1. HTML root + healthz + initial state
    const htmlRes = await fetch(`${sidecar.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Release Ops/);
    assert.match(html, /\.stage-tag\.passed/);
    assert.match(html, /view-run-detail/);
    assert.match(html, /autopoll-check/);
    assert.match(html, /renderLiveCi/);

    const healthRes = await fetch(`${sidecar.url}/healthz`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; platforms: string[] };
    assert.equal(health.ok, true);
    assert.deepEqual(health.platforms, ['macos', 'windows', 'linux', 'ios', 'android']);

    // 2. Init XConnect project
    const initRes = await fetch(`${sidecar.url}/api/init-xconnect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(initRes.status, 200);
    const initData = (await initRes.json()) as { ok: boolean; project: { id: string } };
    assert.equal(initData.ok, true);
    assert.equal(initData.project.id, 'xconnect-app');

    // 3. Reject HarmonyOS on preflight
    const harmonyRes = await fetch(`${sidecar.url}/api/preflight`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: 'xconnect-app',
        tag: 'v1.2.1',
        version: '1.2.1',
        buildNumber: 201,
        platforms: ['macos', 'harmonyos'],
      }),
    });
    assert.equal(harmonyRes.status, 400);

    // 4. Valid preflight
    const preRes = await fetch(`${sidecar.url}/api/preflight`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: 'xconnect-app',
        tag: 'v1.2.1',
        version: '1.2.1',
        buildNumber: 201,
        platforms: ['macos', 'linux'],
      }),
    });
    assert.equal(preRes.status, 200);
    const preReport = (await preRes.json()) as { ok: boolean };
    assert.equal(preReport.ok, true);

    // 5. Device guard dry-run
    const guardRes = await fetch(`${sidecar.url}/api/device-guard`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: 'xconnect-app',
        platform: 'windows',
        dryRun: true,
      }),
    });
    assert.equal(guardRes.status, 200);
    const guard = (await guardRes.json()) as { safeToInstall: boolean };
    assert.equal(guard.safeToInstall, true);

    // 6. Start dry-run release, wait until settled, then request review-pack and announce
    const startRes = await fetch(`${sidecar.url}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: 'xconnect-app',
        tag: 'v1.2.1',
        version: '1.2.1',
        buildNumber: 201,
        platforms: ['macos', 'linux'],
        dryRun: true,
      }),
    });
    assert.equal(startRes.status, 200);
    const startedRun = (await startRes.json()) as { runId: string; requestedByHost: string };
    assert.equal(startedRun.requestedByHost, 'agy');

    // Poll /api/state until background execution settles so temp dir cleanup doesn't race
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const stRes = await fetch(`${sidecar.url}/api/state`);
      const st = (await stRes.json()) as {
        runs: Array<{ runId: string; status: string }>;
      };
      const found = st.runs.find((r) => r.runId === startedRun.runId);
      if (found && (found.status === 'succeeded' || found.status === 'failed' || found.status === 'canceled')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    // 7. /api/state includes progress & stageCatalog, and /api/runs/:runId returns drill-down details
    const stateRes = await fetch(`${sidecar.url}/api/state`);
    assert.equal(stateRes.status, 200);
    const stateJson = (await stateRes.json()) as {
      stageCatalog: Array<{ id: string }>;
      runs: Array<{
        runId: string;
        progress: { completedStages: number; totalStages: number; percent: number };
      }>;
    };
    assert.equal(stateJson.stageCatalog.length, 7);
    const stateRun = stateJson.runs.find((r) => r.runId === startedRun.runId);
    assert.ok(stateRun?.progress);
    assert.equal(stateRun.progress.totalStages, 7);
    assert.equal(stateRun.progress.completedStages, 7);
    assert.equal(stateRun.progress.percent, 100);

    const detailRes = await fetch(`${sidecar.url}/api/runs/${encodeURIComponent(startedRun.runId)}?live=0`);
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as {
      ok: boolean;
      progress: { percent: number };
      stageDetails: Array<{ id: string; logs: string[] }>;
      platformRows: Array<{ platform: string }>;
      liveCi: LiveCiSnapshot;
    };
    assert.equal(detailJson.ok, true);
    assert.equal(detailJson.progress.percent, 100);
    assert.equal(detailJson.stageDetails.length, 7);
    assert.ok(detailJson.stageDetails[0].logs.length > 0);
    assert.deepEqual(
      detailJson.platformRows.map((p) => p.platform),
      ['macos', 'windows', 'linux', 'ios', 'android'],
    );
    assert.equal(detailJson.liveCi.available, false);

    const notFoundRes = await fetch(`${sidecar.url}/api/runs/run_nonexistent_12345`);
    assert.equal(notFoundRes.status, 404);

    const packRes = await fetch(
      `${sidecar.url}/api/runs/${encodeURIComponent(startedRun.runId)}/review-pack`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    );
    assert.equal(packRes.status, 200);
    const pack = (await packRes.json()) as { handoffMarkdown: string; humanApprovalRequired: boolean };
    assert.equal(pack.humanApprovalRequired, true);
    assert.ok(pack.handoffMarkdown.length > 0);

    const annRes = await fetch(
      `${sidecar.url}/api/runs/${encodeURIComponent(startedRun.runId)}/announce`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    );
    assert.equal(annRes.status, 200);
    const ann = (await annRes.json()) as { zh: string; en: string };
    assert.ok(ann.zh.length > 0 && ann.en.length > 0);
  });

  it('enforces ANTIGRAVITY_SIDECAR_UI_TOKEN on mutating POST requests when configured', async () => {
    const store = new SharedStateStore({ homeDir: join(tempRoot, 'store-authed') });
    const orchestrator = new ReleaseOrchestrator({ store });
    authedSidecar = await startAgySidecar({
      orchestrator,
      port: 0,
      uiToken: 'test-sidecar-token-123',
      silent: true,
    });

    const unauthRes = await fetch(`${authedSidecar.url}/api/init-xconnect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthRes.status, 401);

    const authRes = await fetch(`${authedSidecar.url}/api/init-xconnect`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sidecar-token': 'test-sidecar-token-123',
      },
      body: '{}',
    });
    assert.equal(authRes.status, 200);
  });

  it('serves liveCi drill-down with secret redaction and fail-open error handling', async () => {
    const store = new SharedStateStore({ homeDir: join(tempRoot, 'store-ci-probe') });
    const orchestrator = new ReleaseOrchestrator({ store });
    const ciSidecar = await startAgySidecar({
      orchestrator,
      port: 0,
      silent: true,
      ciProbe: async (run) => {
        if (run.tag === 'v1.2.9') {
          throw new Error('gh failure with Bearer secret-token-value-123');
        }
        return {
          available: true,
          repo: 'ai-workspace-xstream/xconnect-app',
          workflowRunId: 50212427536,
          displayTitle: 'Build and Release Flutter Packages',
          status: 'in_progress',
          fetchedAt: new Date().toISOString(),
          jobs: [
            {
              id: 1,
              name: 'build (ios, arm64)',
              shortName: 'build (ios, arm64)',
              platform: 'ios',
              status: 'completed',
              conclusion: 'success',
              completedSteps: 2,
              totalSteps: 2,
              steps: [
                { number: 1, name: 'Checkout', status: 'completed', conclusion: 'success' },
                {
                  number: 2,
                  name: 'Upload with ghp_1234567890abcdefghijklmnopqrstuvwx',
                  status: 'completed',
                  conclusion: 'success',
                },
              ],
            },
          ],
        };
      },
    });

    try {
      await fetch(`${ciSidecar.url}/api/init-xconnect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });

      const r1Res = await fetch(`${ciSidecar.url}/api/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: 'xconnect-app',
          tag: 'v1.2.8',
          version: '1.2.8',
          buildNumber: 208,
          platforms: ['ios'],
          dryRun: true,
        }),
      });
      const r1 = (await r1Res.json()) as { runId: string };
      for (let i = 0; i < 120; i += 1) {
        const s = (await (await fetch(`${ciSidecar.url}/api/runs/${r1.runId}?live=0`)).json()) as {
          run: { status: string };
        };
        if (s.run.status === 'succeeded' || s.run.status === 'failed' || s.run.status === 'canceled') break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const d1 = (await (await fetch(`${ciSidecar.url}/api/runs/${r1.runId}`)).json()) as {
        liveCi: LiveCiSnapshot;
      };
      assert.equal(d1.liveCi.available, true);
      assert.equal(d1.liveCi.jobs.length, 1);
      assert.equal(d1.liveCi.jobs[0].steps[1].name.includes('ghp_'), false);
      assert.match(d1.liveCi.jobs[0].steps[1].name, /REDACTED/i);

      const r2Res = await fetch(`${ciSidecar.url}/api/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: 'xconnect-app',
          tag: 'v1.2.9',
          version: '1.2.9',
          buildNumber: 209,
          platforms: ['ios'],
          dryRun: true,
        }),
      });
      const r2 = (await r2Res.json()) as { runId: string };
      for (let i = 0; i < 120; i += 1) {
        const s = (await (await fetch(`${ciSidecar.url}/api/runs/${r2.runId}?live=0`)).json()) as {
          run: { status: string };
        };
        if (s.run.status === 'succeeded' || s.run.status === 'failed' || s.run.status === 'canceled') break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const d2 = (await (await fetch(`${ciSidecar.url}/api/runs/${r2.runId}`)).json()) as {
        liveCi: LiveCiSnapshot;
      };
      assert.equal(d2.liveCi.available, false);
      assert.equal(d2.liveCi.reason?.includes('secret-token-value-123'), false);
      assert.match(d2.liveCi.reason ?? '', /REDACTED/i);
    } finally {
      await ciSidecar.close();
    }
  });

  it('discovers, topologically sorts, filters scope, and temporarily resolves workspace:* during publishNpmBatch', () => {
    const mockMono = join(tempRoot, 'mock-mono');
    const coreDir = join(mockMono, 'packages', 'core');
    const cliDir = join(mockMono, 'packages', 'cli');
    const otherScopeDir = join(tempRoot, 'other-scope-plugin');
    mkdirSync(coreDir, { recursive: true });
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(otherScopeDir, { recursive: true });

    writeFileSync(join(mockMono, 'package.json'), JSON.stringify({ name: 'mock-mono', version: '0.1.0', private: true }));
    writeFileSync(join(coreDir, 'package.json'), JSON.stringify({ name: '@ai-workspace-lab/mock-core', version: '0.1.0' }));
    writeFileSync(
      join(cliDir, 'package.json'),
      JSON.stringify({
        name: '@ai-workspace-lab/mock-cli',
        version: '0.1.0',
        dependencies: { '@ai-workspace-lab/mock-core': 'workspace:*' },
      }),
    );
    writeFileSync(join(otherScopeDir, 'package.json'), JSON.stringify({ name: '@other/plugin', version: '0.1.0' }));

    const discovered = discoverPublishTargets([mockMono, otherScopeDir]);
    assert.equal(discovered.length, 3);
    const ordered = topoSortPackages(discovered);
    assert.equal(ordered[0].manifest.name, '@ai-workspace-lab/mock-core');

    const observedPublishDeps: Array<{ name: string; dep?: string }> = [];
    const batch = publishNpmBatch({
      dirs: [mockMono, otherScopeDir],
      scope: '@ai-workspace-lab/',
      dryRun: false,
      execFn: (cmd, args, cwd) => {
        if (cmd === 'npm' && args[0] === 'whoami') return 'ai-workspace-lab';
        if (cmd === 'npm' && args[0] === 'view' && args[1].lastIndexOf('@') > 0) {
          throw new Error('404 Not Found');
        }
        if (cmd === 'npm' && args[0] === 'view') {
          return '0.1.0';
        }
        if (cmd === 'npm' && args[0] === 'publish') {
          const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as {
            name: string;
            dependencies?: Record<string, string>;
          };
          observedPublishDeps.push({
            name: pkg.name,
            dep: pkg.dependencies?.['@ai-workspace-lab/mock-core'],
          });
          return '';
        }
        return '';
      },
    });

    assert.equal(batch.ok, true);
    assert.equal(batch.summary.published, 2);
    assert.equal(batch.summary.skippedScope, 1);
    assert.deepEqual(observedPublishDeps, [
      { name: '@ai-workspace-lab/mock-core', dep: undefined },
      { name: '@ai-workspace-lab/mock-cli', dep: '^0.1.0' },
    ]);
    // Verify original workspace:* was restored cleanly on disk
    const restoredCli = JSON.parse(readFileSync(join(cliDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    assert.equal(restoredCli.dependencies['@ai-workspace-lab/mock-core'], 'workspace:*');
  });
});
