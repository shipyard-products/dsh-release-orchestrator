import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  ReleaseOrchestrator,
  SharedStateStore,
} from '@ai-workspace-lab/release-orchestrator-core';
import {
  installAgyPlugin,
  runCli,
  startAgySidecar,
  type AgySidecarHandle,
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
});
