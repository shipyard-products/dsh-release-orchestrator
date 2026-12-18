import {
  RELEASE_STAGES,
  SUPPORTED_PLATFORMS,
  redactObject,
  redactSecrets,
} from '@ai-workspace-lab/release-orchestrator-core';
import type { ReleaseOrchestratorApi } from '@ai-workspace-lab/release-orchestrator-core';
import { MCP_TOOLS, executeMcpTool } from './tools.ts';

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export const MCP_RESOURCES = [
  {
    uri: 'release://projects',
    name: 'Release Projects',
    description:
      'Registered release projects with platform targets and non-secret credential references.',
    mimeType: 'application/json',
  },
  {
    uri: 'release://skill',
    name: 'Release Orchestrator Skill Guide',
    description:
      'Operational guide covering the 5 supported platforms, 7 release stages, fail-closed security rules, and async Job-Handle usage.',
    mimeType: 'text/markdown',
  },
] as const;

const SKILL_MARKDOWN = `# Multi-Platform Release Orchestrator Skill

## Supported Platforms (5)
${SUPPORTED_PLATFORMS.map((p) => `- \`${p}\``).join('\n')}

Explicitly excluded: HarmonyOS / OpenHarmony (\`harmonyos\`, \`ohos\`, \`hap\`).

## Release Stages (7)
${RELEASE_STAGES.map((s, idx) => `${idx + 1}. \`${s}\``).join('\n')}

## Security & Fail-Closed Rules
- Never pass plaintext tokens, passwords, private keys, or \`.p8\` contents into project configs or tool arguments.
- Use \`release_credentials_status\` to check non-secret readiness booleans only.
- Use \`release_preflight\` before triggering \`release_run\`.

## Async Job-Handle Pattern
1. Call \`release_run\` (returns \`{ runId, status, currentStage, dryRun, backend }\` immediately).
2. Poll \`release_status\` with \`{ runId }\` until \`status\` reaches \`succeeded\`, \`failed\`, or \`canceled\`.
3. On failure, inspect failed stage/platform and call \`release_resume\`.
4. After completion, call \`release_verify\` and \`release_announce\`.
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function makeError(
  id: string | number | null,
  code: number,
  message: string,
): JsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message: redactSecrets(message),
    },
  };
}

export interface McpProtocolHandlerOptions {
  onShutdown?: () => void;
}

export function createMcpProtocolHandler(
  orchestrator: ReleaseOrchestratorApi,
  options: McpProtocolHandlerOptions = {},
): (rawMessage: unknown) => Promise<JsonRpcResponse | null> {
  return async (rawMessage: unknown): Promise<JsonRpcResponse | null> => {
    if (!isRecord(rawMessage) || typeof rawMessage.method !== 'string') {
      const id = isRecord(rawMessage) && (typeof rawMessage.id === 'string' || typeof rawMessage.id === 'number' || rawMessage.id === null)
        ? rawMessage.id
        : null;
      return makeError(id, -32600, 'Invalid Request: expected JSON-RPC 2.0 object with string "method".');
    }

    const hasId = Object.prototype.hasOwnProperty.call(rawMessage, 'id') && rawMessage.id !== undefined;
    const id = hasId
      ? (rawMessage.id as string | number | null)
      : null;
    const method = rawMessage.method;
    const params = isRecord(rawMessage.params) ? rawMessage.params : {};

    // JSON-RPC notifications have no id and expect no response.
    if (!hasId || method.startsWith('notifications/')) {
      if (method === 'shutdown') {
        options.onShutdown?.();
      }
      return hasId ? { jsonrpc: '2.0', id, result: {} } : null;
    }

    try {
      switch (method) {
        case 'initialize': {
          const clientVersion =
            typeof params.protocolVersion === 'string'
              ? params.protocolVersion
              : '2024-11-05';
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: clientVersion,
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
              },
              serverInfo: {
                name: 'release-orchestrator-mcp',
                version: '0.1.0',
              },
            },
          };
        }

        case 'ping': {
          return {
            jsonrpc: '2.0',
            id,
            result: {},
          };
        }

        case 'shutdown': {
          options.onShutdown?.();
          return {
            jsonrpc: '2.0',
            id,
            result: {},
          };
        }

        case 'tools/list': {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              tools: MCP_TOOLS,
            },
          };
        }

        case 'tools/call': {
          const toolName = params.name;
          if (typeof toolName !== 'string' || toolName.trim() === '') {
            return makeError(id, -32602, 'Invalid params: "name" must be a non-empty string.');
          }
          const toolArgs = params.arguments ?? {};
          try {
            const toolResult = await executeMcpTool(orchestrator, toolName, toolArgs);
            const structured = isRecord(toolResult) ? { structuredContent: toolResult } : {};
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify(toolResult, null, 2),
                  },
                ],
                ...structured,
              },
            };
          } catch (toolErr) {
            const msg = toolErr instanceof Error ? toolErr.message : String(toolErr);
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: redactSecrets(msg),
                  },
                ],
                isError: true,
              },
            };
          }
        }

        case 'resources/list': {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              resources: MCP_RESOURCES,
            },
          };
        }

        case 'resources/read': {
          const uri = params.uri;
          if (typeof uri !== 'string' || uri.trim() === '') {
            return makeError(id, -32602, 'Invalid params: "uri" must be a non-empty string.');
          }
          if (uri === 'release://projects') {
            const projects = redactObject(await orchestrator.listProjects());
            return {
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  {
                    uri,
                    mimeType: 'application/json',
                    text: JSON.stringify(projects, null, 2),
                  },
                ],
              },
            };
          }
          if (uri === 'release://skill') {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  {
                    uri,
                    mimeType: 'text/markdown',
                    text: SKILL_MARKDOWN,
                  },
                ],
              },
            };
          }
          return makeError(id, -32602, `Unknown resource URI: "${uri}".`);
        }

        default:
          return makeError(id, -32601, `Method not found: "${method}".`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return makeError(id, -32603, msg);
    }
  };
}
