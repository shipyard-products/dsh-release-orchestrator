import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { runCli } from '../src/index.ts';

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

describe('packages/cli', () => {
  let tempHome: string;
  let tempTargetDir: string;
  let prevHome: string | undefined;

  before(() => {
    prevHome = process.env.RELEASE_ORCH_HOME;
    tempHome = mkdtempSync(join(tmpdir(), 'release-orch-cli-test-'));
    tempTargetDir = mkdtempSync(join(tmpdir(), 'release-orch-cli-hosts-'));
    process.env.RELEASE_ORCH_HOME = tempHome;
  });

  after(() => {
    if (prevHome === undefined) {
      delete process.env.RELEASE_ORCH_HOME;
    } else {
      process.env.RELEASE_ORCH_HOME = prevHome;
    }
    rmSync(tempHome, { recursive: true, force: true });
    rmSync(tempTargetDir, { recursive: true, force: true });
  });

  it('prints help text with --help', async () => {
    const buf = createBufferIo();
    const code = await runCli(['--help'], { io: buf.io });
    assert.equal(code, 0);
    assert.equal(buf.getStderr(), '');
    assert.match(buf.getStdout(), /init-xconnect/);
    assert.match(buf.getStdout(), /install-host/);
  });

  it('rejects HarmonyOS platforms cleanly', async () => {
    const buf = createBufferIo();
    const code = await runCli(
      [
        'preflight',
        '--project',
        'xconnect-app',
        '--tag',
        'v1.0.0',
        '--version',
        '1.0.0',
        '--build',
        '1',
        '--platforms',
        'macos,harmonyos',
      ],
      { io: buf.io },
    );
    assert.equal(code, 1);
    assert.match(buf.getStderr(), /HarmonyOS|OpenHarmony|excluded/i);
  });

  it('runs init-xconnect, preflight, run --dry-run --wait, status --json, and announce end-to-end', async () => {
    // 1. init-xconnect
    const initBuf = createBufferIo();
    const initCode = await runCli(['init-xconnect', '--json'], { io: initBuf.io });
    assert.equal(initCode, 0, initBuf.getStderr());
    const savedProject = JSON.parse(initBuf.getStdout()) as { id: string };
    assert.equal(savedProject.id, 'xconnect-app');

    // 2. projects
    const projBuf = createBufferIo();
    const projCode = await runCli(['projects', '--json'], { io: projBuf.io });
    assert.equal(projCode, 0, projBuf.getStderr());
    const projects = JSON.parse(projBuf.getStdout()) as Array<{ id: string }>;
    assert.ok(projects.some((p) => p.id === 'xconnect-app'));

    // 3. preflight
    const preBuf = createBufferIo();
    const preCode = await runCli(
      [
        'preflight',
        '--project',
        'xconnect-app',
        '--tag',
        'v1.2.0',
        '--version',
        '1.2.0',
        '--build',
        '120',
        '--platforms',
        'macos,linux',
        '--json',
      ],
      { io: preBuf.io },
    );
    assert.equal(preCode, 0, preBuf.getStderr());
    const preReport = JSON.parse(preBuf.getStdout()) as { ok: boolean; projectId: string };
    assert.equal(preReport.ok, true);
    assert.equal(preReport.projectId, 'xconnect-app');

    // 4. run --dry-run --wait
    const runBuf = createBufferIo();
    const runCode = await runCli(
      [
        'run',
        '--project',
        'xconnect-app',
        '--tag',
        'v1.2.0',
        '--version',
        '1.2.0',
        '--build',
        '120',
        '--platforms',
        'macos,linux',
        '--dry-run',
        '--wait',
        '--host',
        'cli',
        '--json',
      ],
      { io: runBuf.io },
    );
    assert.equal(runCode, 0, runBuf.getStderr());
    const finalRun = JSON.parse(runBuf.getStdout()) as {
      runId: string;
      status: string;
      dryRun: boolean;
    };
    assert.ok(finalRun.runId);
    assert.equal(finalRun.status, 'succeeded');
    assert.equal(finalRun.dryRun, true);

    // 5. status --json (both list and single runId)
    const listStatusBuf = createBufferIo();
    const listStatusCode = await runCli(
      ['status', '--project', 'xconnect-app', '--json'],
      { io: listStatusBuf.io },
    );
    assert.equal(listStatusCode, 0, listStatusBuf.getStderr());
    const runs = JSON.parse(listStatusBuf.getStdout()) as Array<{ runId: string }>;
    assert.ok(runs.some((r) => r.runId === finalRun.runId));

    const singleStatusBuf = createBufferIo();
    const singleStatusCode = await runCli(
      ['status', finalRun.runId, '--json'],
      { io: singleStatusBuf.io },
    );
    assert.equal(singleStatusCode, 0, singleStatusBuf.getStderr());
    const fetchedRun = JSON.parse(singleStatusBuf.getStdout()) as { runId: string };
    assert.equal(fetchedRun.runId, finalRun.runId);

    // 6. announce
    const annBuf = createBufferIo();
    const annCode = await runCli(['announce', finalRun.runId, '--json'], {
      io: annBuf.io,
    });
    assert.equal(annCode, 0, annBuf.getStderr());
    const announcement = JSON.parse(annBuf.getStdout()) as {
      runId: string;
      zh: string;
      en: string;
    };
    assert.equal(announcement.runId, finalRun.runId);
    assert.ok(announcement.zh.length > 0);
    assert.ok(announcement.en.length > 0);

    // 7. review-pack, device-guard --dry-run, acp-status, ledger
    const packBuf = createBufferIo();
    const packCode = await runCli(['review-pack', finalRun.runId, '--json'], { io: packBuf.io });
    assert.equal(packCode, 0, packBuf.getStderr());
    const pack = JSON.parse(packBuf.getStdout()) as { humanApprovalRequired: boolean; googlePlay: { releaseName: string } };
    assert.equal(pack.humanApprovalRequired, true);
    assert.equal(pack.googlePlay.releaseName, '120 (1.2.0)');

    const guardBuf = createBufferIo();
    const guardCode = await runCli(['device-guard', '--project', 'xconnect-app', '--platform', 'windows', '--dry-run', '--json'], { io: guardBuf.io });
    assert.equal(guardCode, 0, guardBuf.getStderr());
    assert.equal((JSON.parse(guardBuf.getStdout()) as { safeToInstall: boolean }).safeToInstall, true);

    const acpBuf = createBufferIo();
    const acpCode = await runCli(['acp-status', '--json'], { io: acpBuf.io });
    assert.equal(acpCode, 0, acpBuf.getStderr());
    assert.ok((JSON.parse(acpBuf.getStdout()) as { modelMap: Record<string, unknown> }).modelMap['codex-acp']);

    const ledgerBuf = createBufferIo();
    const ledgerCode = await runCli(['ledger', '--json'], { io: ledgerBuf.io });
    assert.equal(ledgerCode, 0, ledgerBuf.getStderr());
    assert.ok(Array.isArray(JSON.parse(ledgerBuf.getStdout())));
  });

  it('install-host prints instructions and safely writes host configs with --target-dir', async () => {
    const agyConfigPath = join(tempTargetDir, 'mcp_config.json');
    writeFileSync(
      agyConfigPath,
      JSON.stringify({ mcpServers: { existing: { command: 'echo' } } }, null, 2),
      'utf8',
    );

    for (const host of ['agy', 'codex', 'grok', 'dsh'] as const) {
      const buf = createBufferIo();
      const code = await runCli(
        ['install-host', host, '--target-dir', tempTargetDir, '--json'],
        { io: buf.io },
      );
      assert.equal(code, 0, buf.getStderr());
      const out = JSON.parse(buf.getStdout()) as {
        host: string;
        writtenPath: string;
      };
      assert.equal(out.host, host);
      assert.ok(existsSync(out.writtenPath));
    }

    // Verify existing AGY entry was preserved during safe merge
    const mergedAgy = JSON.parse(readFileSync(agyConfigPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    assert.ok(mergedAgy.mcpServers.existing);
    assert.ok(mergedAgy.mcpServers['release-orchestrator']);
  });
});
