#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { ReleaseOrchestrator } from '@ai-workspace-lab/release-orchestrator-core';
import type { ReleaseOrchestratorApi } from '@ai-workspace-lab/release-orchestrator-core';
import { createMcpProtocolHandler } from './protocol.ts';

export interface StdioServerOptions {
  orchestrator?: ReleaseOrchestratorApi;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

export interface StdioServerHandle {
  close(): void;
  done: Promise<void>;
}

export function startStdioServer(options: StdioServerOptions = {}): StdioServerHandle {
  const orchestrator = options.orchestrator ?? new ReleaseOrchestrator();
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;

  let closed = false;
  let pending = Promise.resolve();

  const rl = createInterface({
    input,
    crlfDelay: Infinity,
  });

  const handleMessage = createMcpProtocolHandler(orchestrator, {
    onShutdown: () => {
      closed = true;
      setImmediate(() => {
        rl.close();
      });
    },
  });

  const writeLine = (payload: unknown): void => {
    output.write(`${JSON.stringify(payload)}\n`);
  };

  const done = new Promise<void>((resolve) => {
    rl.on('line', (line: string) => {
      const trimmed = line.trim();
      if (!trimmed || closed) {
        return;
      }

      pending = pending.then(async () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          writeLine({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32700,
              message: 'Parse error: invalid JSON payload.',
            },
          });
          return;
        }

        const response = await handleMessage(parsed);
        if (response !== null) {
          writeLine(response);
        }
      });
    });

    rl.on('close', () => {
      pending.finally(() => resolve());
    });
  });

  return {
    close: () => {
      closed = true;
      rl.close();
    },
    done,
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
  const server = startStdioServer();
  server.done.catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`release-orch-mcp fatal error: ${msg}\n`);
    process.exitCode = 1;
  });
}
