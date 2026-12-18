#!/usr/bin/env node
import { createHash, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import {
  ReleaseOrchestrator,
  redactObject,
  redactSecrets,
} from '@ai-workspace-lab/release-orchestrator-core';
import type { ReleaseOrchestratorApi } from '@ai-workspace-lab/release-orchestrator-core';
import { createMcpProtocolHandler } from './protocol.ts';
import { executeMcpTool } from './tools.ts';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

export interface HttpGatewayOptions {
  orchestrator?: ReleaseOrchestratorApi;
  authToken?: string;
  host?: string;
  port?: number;
}

export interface HttpGatewayHandle {
  server: Server;
  start(port?: number, host?: string): Promise<{ port: number; host: string; url: string }>;
  stop(): Promise<void>;
}

function constantTimeEquals(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

function extractBearerToken(headerValue: string | string[] | undefined): string | null {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : null;
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const safePayload = redactObject(payload);
  const body = JSON.stringify(safePayload, null, 2);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

class HttpRequestError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpRequestError(413, 'Request body exceeds 1 MiB limit.');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }

  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpRequestError(400, 'Invalid JSON request body.');
  }
}

function classifyToolErrorStatus(message: string): number {
  const lower = message.toLowerCase();
  if (lower.includes('was not found') || lower.includes('not found')) {
    return 404;
  }
  return 400;
}

export function createHttpGateway(options: HttpGatewayOptions = {}): HttpGatewayHandle {
  const orchestrator = options.orchestrator ?? new ReleaseOrchestrator();
  const handleMcp = createMcpProtocolHandler(orchestrator);

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      const expectedToken =
        options.authToken !== undefined
          ? options.authToken
          : process.env.RELEASE_ORCH_GATEWAY_TOKEN;
      const authConfigured =
        typeof expectedToken === 'string' && expectedToken.trim() !== '';

      // Unauthenticated health probe
      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, {
          ok: true,
          service: 'release-orchestrator-mcp-gateway',
          authConfigured,
        });
        return;
      }

      // Fail-Closed Bearer auth for all other routes
      if (!authConfigured) {
        sendJson(res, 503, {
          error:
            'Gateway authentication is not configured (RELEASE_ORCH_GATEWAY_TOKEN missing). Fail-closed.',
        });
        return;
      }

      const providedToken = extractBearerToken(req.headers.authorization);
      if (!providedToken || !constantTimeEquals(providedToken, expectedToken)) {
        sendJson(res, 401, {
          error: 'Unauthorized: missing or invalid Bearer token.',
        });
        return;
      }

      // MCP JSON-RPC 2.0 over HTTP
      if (method === 'POST' && pathname === '/mcp') {
        const body = await readJsonBody(req);
        if (Array.isArray(body)) {
          if (body.length === 0) {
            sendJson(res, 400, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32600, message: 'Invalid Request: empty batch.' },
            });
            return;
          }
          const responses = [];
          for (const item of body) {
            const resp = await handleMcp(item);
            if (resp !== null) {
              responses.push(resp);
            }
          }
          if (responses.length === 0) {
            res.writeHead(204);
            res.end();
            return;
          }
          sendJson(res, 200, responses);
          return;
        }

        const resp = await handleMcp(body);
        if (resp === null) {
          res.writeHead(204);
          res.end();
          return;
        }
        sendJson(res, 200, resp);
        return;
      }

      // REST endpoints for ChatGPT Custom GPT Actions / remote integrations
      if (method === 'GET' && pathname === '/api/projects') {
        const result = await executeMcpTool(orchestrator, 'release_projects_list', {});
        sendJson(res, 200, result);
        return;
      }

      if (method === 'PUT' && pathname === '/api/projects') {
        const body = await readJsonBody(req);
        const result = await executeMcpTool(orchestrator, 'release_project_upsert', body);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/credentials') {
        const result = await executeMcpTool(
          orchestrator,
          'release_credentials_status',
          {},
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/preflight') {
        const body = await readJsonBody(req);
        const result = await executeMcpTool(orchestrator, 'release_preflight', body);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/runs') {
        const body = await readJsonBody(req);
        const result = await executeMcpTool(orchestrator, 'release_run', body);
        sendJson(res, 202, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/runs') {
        const projectId = url.searchParams.get('projectId') ?? undefined;
        const result = await executeMcpTool(
          orchestrator,
          'release_status',
          projectId ? { projectId } : {},
        );
        sendJson(res, 200, result);
        return;
      }

      const runMatch = /^\/api\/runs\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && runMatch) {
        const runId = decodeURIComponent(runMatch[1]);
        const result = await executeMcpTool(orchestrator, 'release_status', { runId });
        sendJson(res, 200, result);
        return;
      }

      const resumeMatch = /^\/api\/runs\/([^/]+)\/resume$/.exec(pathname);
      if (method === 'POST' && resumeMatch) {
        const runId = decodeURIComponent(resumeMatch[1]);
        const body = await readJsonBody(req);
        const payload =
          typeof body === 'object' && body !== null && !Array.isArray(body)
            ? { ...(body as Record<string, unknown>), runId }
            : { runId };
        const result = await executeMcpTool(orchestrator, 'release_resume', payload);
        sendJson(res, 200, result);
        return;
      }

      const cancelMatch = /^\/api\/runs\/([^/]+)\/cancel$/.exec(pathname);
      if (method === 'POST' && cancelMatch) {
        const runId = decodeURIComponent(cancelMatch[1]);
        const result = await executeMcpTool(orchestrator, 'release_cancel', { runId });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/verify') {
        const body = await readJsonBody(req);
        const result = await executeMcpTool(orchestrator, 'release_verify', body);
        sendJson(res, 200, result);
        return;
      }

      const announceMatch = /^\/api\/runs\/([^/]+)\/announce$/.exec(pathname);
      if (method === 'GET' && announceMatch) {
        const runId = decodeURIComponent(announceMatch[1]);
        const result = await executeMcpTool(orchestrator, 'release_announce', { runId });
        sendJson(res, 200, result);
        return;
      }

      const reviewPackMatch = /^\/api\/runs\/([^/]+)\/review-pack$/.exec(pathname);
      if (method === 'GET' && reviewPackMatch) {
        const runId = decodeURIComponent(reviewPackMatch[1]);
        const result = await executeMcpTool(orchestrator, 'release_review_pack', { runId });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/device-guard') {
        const body = await readJsonBody(req);
        const result = await executeMcpTool(orchestrator, 'release_device_guard', body);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/acp/status') {
        const result = await executeMcpTool(orchestrator, 'release_acp_status', {});
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof HttpRequestError) {
        sendJson(res, err.statusCode, { error: redactSecrets(err.message) });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const safeMessage = redactSecrets(message);
      const status = classifyToolErrorStatus(safeMessage);
      sendJson(res, status, { error: safeMessage });
    }
  });

  return {
    server,
    start(port = options.port ?? 8787, host = options.host ?? '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const addr = server.address() as AddressInfo;
          const actualPort = addr ? addr.port : port;
          const actualHost = addr ? addr.address : host;
          resolve({
            port: actualPort,
            host: actualHost,
            url: `http://${actualHost}:${actualPort}`,
          });
        });
      });
    },
    stop() {
      return new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    },
  };
}

function isMainModule(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const resolvedEntry = realpathSync(process.argv[1]);
    return import.meta.url === pathToFileURL(resolvedEntry).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainModule()) {
  const port = Number(process.env.RELEASE_ORCH_GATEWAY_PORT ?? 8787);
  const host = process.env.RELEASE_ORCH_GATEWAY_HOST ?? '127.0.0.1';
  const gateway = createHttpGateway({ port, host });
  gateway
    .start(port, host)
    .then(({ url }) => {
      process.stdout.write(`release-orch-mcp HTTP gateway listening on ${url}\n`);
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`release-orch-mcp gateway error: ${msg}\n`);
      process.exitCode = 1;
    });
}
