import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import {
  ReleaseOrchestrator,
  SUPPORTED_PLATFORMS,
  createDefaultXConnectProject,
} from '@ai-workspace-lab/release-orchestrator-core';
import {
  MCP_TOOLS,
  createHttpGateway,
  executeMcpTool,
  startStdioServer,
} from '../src/index.ts';

const EXPECTED_TOOL_NAMES = [
  'release_projects_list',
  'release_project_upsert',
  'release_credentials_status',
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
];

async function waitForTerminalRun(
  orchestrator: ReleaseOrchestrator,
  runId: string,
) {
  return orchestrator.waitForRun(runId);
}

describe('packages/mcp-server', () => {
  let tempHome: string;
  let prevHome: string | undefined;
  let prevGatewayToken: string | undefined;

  before(() => {
    prevHome = process.env.RELEASE_ORCH_HOME;
    prevGatewayToken = process.env.RELEASE_ORCH_GATEWAY_TOKEN;
    tempHome = mkdtempSync(join(tmpdir(), 'release-orch-mcp-test-'));
    process.env.RELEASE_ORCH_HOME = tempHome;
    delete process.env.RELEASE_ORCH_GATEWAY_TOKEN;
  });

  after(() => {
    if (prevHome === undefined) {
      delete process.env.RELEASE_ORCH_HOME;
    } else {
      process.env.RELEASE_ORCH_HOME = prevHome;
    }
    if (prevGatewayToken === undefined) {
      delete process.env.RELEASE_ORCH_GATEWAY_TOKEN;
    } else {
      process.env.RELEASE_ORCH_GATEWAY_TOKEN = prevGatewayToken;
    }
    rmSync(tempHome, { recursive: true, force: true });
  });

  it('exposes all 13 MCP tool definitions with valid schemas and 5 supported platforms', () => {
    const names = MCP_TOOLS.map((t) => t.name);
    for (const expected of EXPECTED_TOOL_NAMES) {
      assert.ok(names.includes(expected), `Missing MCP tool: ${expected}`);
    }
    assert.equal(MCP_TOOLS.length, EXPECTED_TOOL_NAMES.length);

    for (const tool of MCP_TOOLS) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(typeof tool.description, 'string');
      assert.ok(tool.description.length > 0);
    }

    const preflightTool = MCP_TOOLS.find((t) => t.name === 'release_preflight');
    assert.ok(preflightTool);
    const platformsSchema = preflightTool.inputSchema.properties.platforms as {
      items?: { enum?: string[] };
    };
    assert.deepEqual(platformsSchema.items?.enum, [...SUPPORTED_PLATFORMS]);
  });

  it('rejects plaintext secrets in release_project_upsert and excludes HarmonyOS', async () => {
    const orchestrator = new ReleaseOrchestrator();
    const project = createDefaultXConnectProject();

    await assert.rejects(
      () =>
        executeMcpTool(orchestrator, 'release_project_upsert', {
          project: {
            ...project,
            apiToken: 'ghp_1234567890abcdef1234567890abcdef1234',
          },
        }),
      /secret|token|plaintext/i,
    );

    await assert.rejects(
      () =>
        executeMcpTool(orchestrator, 'release_project_upsert', {
          project: {
            ...project,
            platforms: {
              ...project.platforms,
              harmonyos: {
                enabled: true,
                formats: ['hap'],
                runnerHost: 'local-mac',
              },
            },
          },
        }),
      /HarmonyOS|OpenHarmony|excluded/i,
    );

    for (const badPlatform of ['harmonyos', 'ohos', 'hap']) {
      await assert.rejects(
        () =>
          executeMcpTool(orchestrator, 'release_preflight', {
            projectId: project.id,
            tag: 'v1.0.0',
            version: '1.0.0',
            buildNumber: 1,
            platforms: [badPlatform],
          }),
        /HarmonyOS|OpenHarmony|excluded/i,
      );
    }
  });

  it('completes JSON-RPC 2.0 stdio round-trip (initialize, tools/list, tools/call preflight + run)', async () => {
    const orchestrator = new ReleaseOrchestrator();
    await orchestrator.saveProject(createDefaultXConnectProject());

    const input = new PassThrough();
    const output = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];

    let buffer = '';
    output.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) {
          responses.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
    });

    const server = startStdioServer({ orchestrator, input, output });

    const send = (msg: Record<string, unknown>) => {
      input.write(`${JSON.stringify(msg)}\n`);
    };

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1.0.0' } },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'ping' });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
    send({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'release://skill' } });
    send({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'release_preflight',
        arguments: {
          projectId: 'xconnect-app',
          tag: 'v0.9.0',
          version: '0.9.0',
          buildNumber: 90,
          platforms: ['macos', 'linux'],
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'release_run',
        arguments: {
          projectId: 'xconnect-app',
          tag: 'v0.9.0',
          version: '0.9.0',
          buildNumber: 90,
          platforms: ['macos', 'linux'],
          dryRun: true,
          requestedByHost: 'agy',
        },
      },
    });
    send({ jsonrpc: '2.0', id: 8, method: 'shutdown' });

    await server.done;

    assert.equal(responses.length, 8);
    assert.equal(responses[0].id, 1);
    assert.ok((responses[0].result as Record<string, unknown>).serverInfo);

    assert.equal(responses[1].id, 2);
    assert.deepEqual(responses[1].result, {});

    assert.equal(responses[2].id, 3);
    const toolsList = (responses[2].result as { tools: unknown[] }).tools;
    assert.equal(toolsList.length, 13);

    assert.equal(responses[3].id, 4);
    const resourcesList = (responses[3].result as { resources: Array<{ uri: string }> }).resources;
    assert.deepEqual(
      resourcesList.map((r) => r.uri),
      ['release://projects', 'release://skill'],
    );

    assert.equal(responses[4].id, 5);
    const skillRead = responses[4].result as { contents: Array<{ text: string }> };
    assert.match(skillRead.contents[0].text, /Supported Platforms/);

    assert.equal(responses[5].id, 6);
    const preflightCall = responses[5].result as {
      isError?: boolean;
      structuredContent: { projectId: string; tag: string; checks: unknown[] };
    };
    assert.notEqual(preflightCall.isError, true);
    assert.equal(preflightCall.structuredContent.projectId, 'xconnect-app');
    assert.equal(preflightCall.structuredContent.tag, 'v0.9.0');
    assert.ok(Array.isArray(preflightCall.structuredContent.checks));

    assert.equal(responses[6].id, 7);
    const runCall = responses[6].result as {
      structuredContent: {
        runId: string;
        status: string;
        currentStage: string;
        dryRun: boolean;
        backend: string;
      };
    };
    assert.ok(runCall.structuredContent.runId);
    assert.equal(runCall.structuredContent.dryRun, true);
    assert.ok(runCall.structuredContent.currentStage);
    assert.ok(runCall.structuredContent.backend);

    assert.equal(responses[7].id, 8);
    await waitForTerminalRun(orchestrator, runCall.structuredContent.runId);
  });

  it('enforces Fail-Closed Bearer auth and serves REST + /mcp endpoints on HTTP gateway', async () => {
    const orchestrator = new ReleaseOrchestrator();
    const unconfiguredGateway = createHttpGateway({ orchestrator });
    const unconfiguredAddr = await unconfiguredGateway.start(0, '127.0.0.1');

    try {
      const healthRes = await fetch(`${unconfiguredAddr.url}/healthz`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { ok: boolean; authConfigured: boolean };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.authConfigured, false);

      const failClosedRes = await fetch(`${unconfiguredAddr.url}/api/projects`);
      assert.equal(failClosedRes.status, 503);
    } finally {
      await unconfiguredGateway.stop();
    }

    const token = 'test-gateway-token-secret';
    const gateway = createHttpGateway({ orchestrator, authToken: token });
    const { url } = await gateway.start(0, '127.0.0.1');

    const authHeaders = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };

    try {
      const missingAuth = await fetch(`${url}/api/projects`);
      assert.equal(missingAuth.status, 401);

      const wrongAuth = await fetch(`${url}/api/projects`, {
        headers: { authorization: 'Bearer wrong-token' },
      });
      assert.equal(wrongAuth.status, 401);

      const upsertRes = await fetch(`${url}/api/projects`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ project: createDefaultXConnectProject() }),
      });
      assert.equal(upsertRes.status, 200);

      const projectsRes = await fetch(`${url}/api/projects`, { headers: authHeaders });
      assert.equal(projectsRes.status, 200);
      const projects = (await projectsRes.json()) as Array<{ id: string }>;
      assert.ok(projects.some((p) => p.id === 'xconnect-app'));

      const credsRes = await fetch(`${url}/api/credentials`, { headers: authHeaders });
      assert.equal(credsRes.status, 200);
      const creds = (await credsRes.json()) as {
        githubCli: { ready: boolean };
        vaultToken: { ready: boolean };
      };
      assert.equal(typeof creds.githubCli.ready, 'boolean');
      assert.equal(typeof creds.vaultToken.ready, 'boolean');

      const preflightRes = await fetch(`${url}/api/preflight`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          projectId: 'xconnect-app',
          tag: 'v1.0.1',
          version: '1.0.1',
          buildNumber: 101,
          platforms: ['macos', 'ios'],
        }),
      });
      assert.equal(preflightRes.status, 200);

      // Start dry-run with simulated failure so we can also exercise resume
      const runRes = await fetch(`${url}/api/runs`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          projectId: 'xconnect-app',
          tag: 'v1.0.1',
          version: '1.0.1',
          buildNumber: 101,
          platforms: ['macos', 'ios'],
          dryRun: true,
          requestedByHost: 'gpt',
          simulateFailStage: 'build_and_sign',
          simulateFailPlatform: 'ios',
        }),
      });
      assert.equal(runRes.status, 202);
      const jobHandle = (await runRes.json()) as { runId: string; dryRun: boolean };
      assert.ok(jobHandle.runId);
      assert.equal(jobHandle.dryRun, true);

      const failedRun = await waitForTerminalRun(orchestrator, jobHandle.runId);
      assert.equal(failedRun.status, 'failed');

      const getRunRes = await fetch(`${url}/api/runs/${jobHandle.runId}`, {
        headers: authHeaders,
      });
      assert.equal(getRunRes.status, 200);

      const resumeRes = await fetch(`${url}/api/runs/${jobHandle.runId}/resume`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ stage: 'build_and_sign', platform: 'ios', dryRun: true }),
      });
      assert.equal(resumeRes.status, 200);

      const finishedRun = await waitForTerminalRun(orchestrator, jobHandle.runId);
      assert.equal(finishedRun.status, 'succeeded');

      const verifyRes = await fetch(`${url}/api/verify`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ projectId: 'xconnect-app', tag: 'v1.0.1', dryRun: true }),
      });
      assert.equal(verifyRes.status, 200);

      const announceRes = await fetch(`${url}/api/runs/${jobHandle.runId}/announce`, {
        headers: authHeaders,
      });
      assert.equal(announceRes.status, 200);
      const announce = (await announceRes.json()) as { zh: string; en: string };
      assert.ok(announce.zh.length > 0);
      assert.ok(announce.en.length > 0);

      // Cancel flow on a new run
      const runToCancelRes = await fetch(`${url}/api/runs`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          projectId: 'xconnect-app',
          tag: 'v1.0.2',
          version: '1.0.2',
          buildNumber: 102,
          dryRun: true,
        }),
      });
      const cancelTarget = (await runToCancelRes.json()) as { runId: string };
      const cancelRes = await fetch(`${url}/api/runs/${cancelTarget.runId}/cancel`, {
        method: 'POST',
        headers: authHeaders,
      });
      assert.equal(cancelRes.status, 200);
      const canceledRun = await waitForTerminalRun(orchestrator, cancelTarget.runId);
      assert.equal(canceledRun.status, 'canceled');

      // POST /mcp JSON-RPC over HTTP
      const mcpRes = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'http-1',
          method: 'tools/call',
          params: {
            name: 'release_projects_list',
            arguments: {},
          },
        }),
      });
      assert.equal(mcpRes.status, 200);
      const mcpJson = (await mcpRes.json()) as {
        id: string;
        result: { content: Array<{ text: string }> };
      };
      assert.equal(mcpJson.id, 'http-1');
      assert.match(mcpJson.result.content[0].text, /xconnect/);
    } finally {
      await gateway.stop();
    }
  });
});
