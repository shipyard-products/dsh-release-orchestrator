import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  RELEASE_STAGES,
  ReleaseOrchestrator,
  SUPPORTED_PLATFORMS,
  createDefaultXConnectProject,
  redactObject,
  redactSecrets,
} from '@ai-workspace-lab/release-orchestrator-core';
import type {
  PlatformId,
  ReleaseOrchestratorApi,
  ReleaseRun,
  StageId,
} from '@ai-workspace-lab/release-orchestrator-core';
import { startAgySidecar } from './agy-sidecar.ts';
import { installAgyPlugin } from './install-agy.ts';
import { publishNpmBatch } from './publish-npm.ts';

export { computeRunProgress, STAGE_CATALOG, startAgySidecar } from './agy-sidecar.ts';
export type {
  AgySidecarHandle,
  AgySidecarOptions,
  CiProbeFn,
  LiveCiJob,
  LiveCiSnapshot,
  LiveCiStep,
  PlatformDetailRow,
  RunProgressSummary,
  StageDetailProgress,
} from './agy-sidecar.ts';
export { installAgyPlugin } from './install-agy.ts';
export type { InstallAgyOptions, InstallAgyResult } from './install-agy.ts';
export {
  discoverPublishTargets,
  publishNpmBatch,
  topoSortPackages,
} from './publish-npm.ts';
export type {
  DiscoveredNpmPackage,
  PublishItemStatus,
  PublishNpmBatchOptions,
  PublishNpmBatchResult,
  PublishPackageResult,
} from './publish-npm.ts';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface CliRunOptions {
  orchestrator?: ReleaseOrchestratorApi;
  io?: CliIo;
  pollIntervalMs?: number;
  waitTimeoutMs?: number;
}

export type InstallHostTarget = 'agy' | 'codex' | 'grok' | 'dsh';

const EXCLUDED_HARMONY_ALIASES = new Set([
  'harmonyos',
  'harmony',
  'openharmony',
  'ohos',
  'hap',
]);

const VALID_REQUEST_HOSTS = new Set<NonNullable<ReleaseRun['requestedByHost']>>([
  'dsh',
  'agy',
  'codex',
  'gpt',
  'grok',
  'cli',
]);

const VALID_INSTALL_HOSTS = new Set<InstallHostTarget>(['agy', 'codex', 'grok', 'dsh']);

export const HELP_TEXT = `release-orch - Multi-Platform Release Orchestrator CLI

Supported platforms: ${SUPPORTED_PLATFORMS.join(', ')} (HarmonyOS/OpenHarmony excluded)

Usage:
  release-orch <command> [options]

Commands:
  projects                         List configured release projects
  init-xconnect                    Initialize default XConnect 5-platform project config
  credentials                      Check non-secret credential readiness booleans
  preflight                        Run release preflight checks
  run                              Start a 7-stage release run (async job handle unless --wait)
  status [runId]                   Show status for a runId or list recent runs
  resume [runId]                   Resume a failed/interrupted release run
  cancel [runId]                   Cancel an active release run
  verify                           Verify published release artifacts and GitOps state
  announce [runId]                 Generate bilingual (zh/en) release announcement draft
  review-pack [runId]              Generate redacted 3-store review & handoff pack
  device-guard                     Check remote device active process/VPN tunnel guard
  acp-status                       Check ACP headless code-agent readiness & model map
  ledger                           List immutable release ledger entries
  ui                               Start Antigravity (AGY) auxiliary pane Web UI sidecar
  install-agy                      Install native AGY plugin into ~/.gemini/config/plugins/
  publish-npm                      Topologically build & publish @ai-workspace-lab NPM packages
  install-host <agy|codex|grok|dsh> Print host integration setup (or write with --target-dir)

Options:
  --project <id>                   Project ID (default: xconnect-app where applicable)
  --tag <tag>                      Release git tag or npm dist-tag (e.g. v1.2.3 / latest)
  --version <semver>               Semantic version (e.g. 1.2.3)
  --build <number>                 Positive integer build number
  --platforms <csv>                Comma-separated platforms (${SUPPORTED_PLATFORMS.join(',')})
  --stage <stageId>                Stage ID (${RELEASE_STAGES.join(', ')})
  --platform <platformId>          Single target platform
  --ssh-target <host>              Optional dynamic IP or SSH host override for device-guard
  --human-approved                 Confirm human gate for manual/CUA submission
  --run-id <runId>                 Release run ID
  --dry-run                        Run without external mutations
  --force                          Overwrite existing plugin target when running install-agy
  --use-npx                        Use npx instead of local node path in install-agy
  --dirs <csv>                     Comma-separated repo paths for publish-npm batch mode
  --scope <prefix>                 Package scope filter for publish-npm (default: @ai-workspace-lab/)
  --otp <code>                     NPM 2FA one-time password for publish-npm
  --no-build                       Skip npm/pnpm build step in publish-npm
  --port <number>                  Listen port override for ui sidecar server
  --wait                           Poll until run reaches terminal state
  --json                           Output redacted JSON
  --host <host>                    Originating host (dsh|agy|codex|grok|gpt|cli)
  --target-dir <dir>               Target directory for install-host / install-agy config output
  -h, --help                       Show this help message
`;

export interface ParsedCliArgs {
  command: string | null;
  positionals: string[];
  project?: string;
  tag?: string;
  version?: string;
  build?: number;
  platforms?: PlatformId[];
  stage?: StageId;
  platform?: PlatformId;
  sshTarget?: string;
  humanApproved: boolean;
  runId?: string;
  dryRun: boolean;
  force: boolean;
  useNpx: boolean;
  dirs?: string[];
  scope?: string;
  otp?: string;
  noBuild: boolean;
  port?: number;
  wait: boolean;
  json: boolean;
  host?: string;
  targetDir?: string;
  simulateFailStage?: StageId;
  simulateFailPlatform?: PlatformId;
  help: boolean;
}

function validatePlatformToken(raw: string): PlatformId {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    throw new Error(
      `Invalid empty platform value. Supported platforms: ${SUPPORTED_PLATFORMS.join(', ')}.`,
    );
  }
  if (EXCLUDED_HARMONY_ALIASES.has(normalized)) {
    throw new Error(
      `Unsupported platform "${raw}": HarmonyOS / OpenHarmony (${normalized}) is explicitly excluded. Supported platforms: ${SUPPORTED_PLATFORMS.join(', ')}.`,
    );
  }
  if (!(SUPPORTED_PLATFORMS as readonly string[]).includes(normalized)) {
    throw new Error(
      `Unsupported platform "${raw}". Supported platforms: ${SUPPORTED_PLATFORMS.join(', ')}.`,
    );
  }
  return normalized as PlatformId;
}

function validateStageToken(raw: string): StageId {
  if (!(RELEASE_STAGES as readonly string[]).includes(raw)) {
    throw new Error(
      `Invalid stage "${raw}". Supported stages: ${RELEASE_STAGES.join(', ')}.`,
    );
  }
  return raw as StageId;
}

function parsePlatformsCsv(raw: string): PlatformId[] {
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error('--platforms requires at least one platform.');
  }
  const seen = new Set<PlatformId>();
  const out: PlatformId[] = [];
  for (const part of parts) {
    const valid = validatePlatformToken(part);
    if (!seen.has(valid)) {
      seen.add(valid);
      out.push(valid);
    }
  }
  return out;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {
    command: null,
    positionals: [],
    humanApproved: false,
    dryRun: false,
    force: false,
    useNpx: false,
    noBuild: false,
    wait: false,
    json: false,
    help: false,
  };

  const takeValue = (flag: string, inlineVal: string | undefined, idx: number): [string, number] => {
    if (inlineVal !== undefined) {
      return [inlineVal, idx];
    }
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Flag "${flag}" requires a value.`);
    }
    return [next, idx + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === '-h' || arg === '--help') {
      parsed.help = true;
      continue;
    }
    if (arg === '--dry-run') {
      parsed.dryRun = true;
      continue;
    }
    if (arg === '--force') {
      parsed.force = true;
      continue;
    }
    if (arg === '--use-npx') {
      parsed.useNpx = true;
      continue;
    }
    if (arg === '--no-build') {
      parsed.noBuild = true;
      continue;
    }
    if (arg === '--wait') {
      parsed.wait = true;
      continue;
    }
    if (arg === '--json') {
      parsed.json = true;
      continue;
    }
    if (arg === '--human-approved') {
      parsed.humanApproved = true;
      continue;
    }

    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
      const inlineVal = eqIdx === -1 ? undefined : arg.slice(eqIdx + 1);

      switch (flagName) {
        case '--project': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.project = val;
          i = nextIdx;
          break;
        }
        case '--tag': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.tag = val;
          i = nextIdx;
          break;
        }
        case '--version': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.version = val;
          i = nextIdx;
          break;
        }
        case '--build': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          const num = Number(val);
          if (!Number.isInteger(num) || num <= 0) {
            throw new Error(`Invalid --build value "${val}": expected a positive integer.`);
          }
          parsed.build = num;
          i = nextIdx;
          break;
        }
        case '--platforms': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.platforms = parsePlatformsCsv(val);
          i = nextIdx;
          break;
        }
        case '--stage': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.stage = validateStageToken(val);
          i = nextIdx;
          break;
        }
        case '--platform': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.platform = validatePlatformToken(val);
          i = nextIdx;
          break;
        }
        case '--ssh-target': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.sshTarget = val;
          i = nextIdx;
          break;
        }
        case '--run-id': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.runId = val;
          i = nextIdx;
          break;
        }
        case '--host': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.host = val;
          i = nextIdx;
          break;
        }
        case '--target-dir': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.targetDir = val;
          i = nextIdx;
          break;
        }
        case '--dirs': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.dirs = val
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          i = nextIdx;
          break;
        }
        case '--scope': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.scope = val;
          i = nextIdx;
          break;
        }
        case '--otp': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.otp = val;
          i = nextIdx;
          break;
        }
        case '--port': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          const portNum = Number(val);
          if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
            throw new Error(`Invalid --port value "${val}": expected 0..65535.`);
          }
          parsed.port = portNum;
          i = nextIdx;
          break;
        }
        case '--simulate-fail-stage': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.simulateFailStage = validateStageToken(val);
          i = nextIdx;
          break;
        }
        case '--simulate-fail-platform': {
          const [val, nextIdx] = takeValue(flagName, inlineVal, i);
          parsed.simulateFailPlatform = validatePlatformToken(val);
          i = nextIdx;
          break;
        }
        default:
          throw new Error(`Unknown flag: ${flagName}`);
      }
      continue;
    }

    if (parsed.command === null) {
      parsed.command = arg;
    } else {
      parsed.positionals.push(arg);
    }
  }

  return parsed;
}

function requireOption(value: string | undefined, name: string): string {
  if (!value || value.trim() === '') {
    throw new Error(`Missing required option ${name}.`);
  }
  return value.trim();
}

function requireBuildNumber(value: number | undefined): number {
  if (value === undefined) {
    throw new Error('Missing required option --build <positive-integer>.');
  }
  return value;
}

async function pollUntilTerminal(
  orchestrator: ReleaseOrchestratorApi,
  runId: string,
  pollIntervalMs: number,
  waitTimeoutMs: number,
): Promise<ReleaseRun> {
  const deadline = Date.now() + waitTimeoutMs;
  while (Date.now() < deadline) {
    const run = await orchestrator.getRun(runId);
    if (!run) {
      throw new Error(`Release run "${runId}" disappeared while waiting.`);
    }
    if (
      run.status === 'succeeded' ||
      run.status === 'failed' ||
      run.status === 'canceled'
    ) {
      return run;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, pollIntervalMs));
  }
  throw new Error(`Timed out waiting for release run "${runId}" after ${waitTimeoutMs}ms.`);
}

export interface HostInstallSpec {
  host: InstallHostTarget;
  fileName: string;
  instructions: string;
  configContent: string;
  isJsonConfig: boolean;
}

export function buildHostInstallSpec(host: InstallHostTarget): HostInstallSpec {
  switch (host) {
    case 'agy': {
      const mcpEntry = {
        command: 'release-orch-mcp',
        args: [],
        env: {
          RELEASE_ORCH_HOME: '${HOME}/.release-orchestrator',
        },
      };
      return {
        host,
        fileName: 'mcp_config.json',
        isJsonConfig: true,
        configContent: JSON.stringify(
          {
            mcpServers: {
              'release-orchestrator': mcpEntry,
            },
          },
          null,
          2,
        ),
        instructions: [
          'Antigravity (AGY) MCP setup:',
          '1. Ensure `@ai-workspace-lab/release-orchestrator-mcp` (`release-orch-mcp`) is on PATH or point `command` to `node` with `packages/mcp-server/src/stdio.ts`.',
          '2. Merge the `release-orchestrator` entry into your AGY `mcp_config.json` (zero plaintext secrets stored).',
        ].join('\n'),
      };
    }

    case 'codex': {
      const toml = [
        '[mcp_servers.release_orchestrator]',
        'command = "release-orch-mcp"',
        'args = []',
        '',
        '[mcp_servers.release_orchestrator.env]',
        'RELEASE_ORCH_HOME = "${HOME}/.release-orchestrator"',
      ].join('\n');
      return {
        host,
        fileName: 'release-orchestrator-codex.toml',
        isJsonConfig: false,
        configContent: `${toml}\n`,
        instructions: [
          'OpenAI Codex CLI / Desktop MCP setup:',
          '1. Append the TOML block below to `~/.codex/config.toml`.',
          '2. Keep secrets in `gh` CLI / Vault / macOS Keychain — never in config.toml.',
        ].join('\n'),
      };
    }

    case 'grok': {
      const gatewayConfig = {
        transport: 'streamable-http-jsonrpc',
        endpoint: 'http://127.0.0.1:8787/mcp',
        healthcheck: 'http://127.0.0.1:8787/healthz',
        authHeader: 'Authorization: Bearer ${RELEASE_ORCH_GATEWAY_TOKEN}',
        restBaseUrl: 'http://127.0.0.1:8787/api',
      };
      return {
        host,
        fileName: 'release-orchestrator-gateway.json',
        isJsonConfig: true,
        configContent: JSON.stringify(gatewayConfig, null, 2),
        instructions: [
          'Grok / Remote HTTP Gateway setup:',
          '1. Export `RELEASE_ORCH_GATEWAY_TOKEN` in your environment (Fail-Closed: gateway returns 503 if unset).',
          '2. Start the HTTP gateway: `node packages/mcp-server/src/http-gateway.ts`.',
          '3. Configure your remote client with Bearer auth against `/mcp` or `/api/*`.',
        ].join('\n'),
      };
    }

    case 'dsh': {
      const dshConfig = {
        plugin: '@ai-workspace-lab/dsh-release-orchestrator',
        mcpServer: {
          command: 'release-orch-mcp',
          args: [],
        },
        supportedPlatforms: [...SUPPORTED_PLATFORMS],
        excludedPlatforms: ['harmonyos', 'openharmony', 'ohos', 'hap'],
      };
      return {
        host,
        fileName: 'dsh-release-orchestrator.json',
        isJsonConfig: true,
        configContent: JSON.stringify(dshConfig, null, 2),
        instructions: [
          'DSH Plugin setup:',
          '1. Link or install `@ai-workspace-lab/dsh-release-orchestrator` in your DSH plugins directory.',
          '2. Configure `release-orch-mcp` as the backing MCP tool server.',
        ].join('\n'),
      };
    }
  }
}

function writeHostConfigSafely(targetDir: string, spec: HostInstallSpec): string {
  const resolvedDir = resolve(targetDir);
  mkdirSync(resolvedDir, { recursive: true });
  const targetPath = join(resolvedDir, spec.fileName);

  if (spec.host === 'agy' && existsSync(targetPath)) {
    const existingRaw = readFileSync(targetPath, 'utf8').trim();
    if (existingRaw) {
      const existingParsed = JSON.parse(existingRaw) as Record<string, unknown>;
      const newParsed = JSON.parse(spec.configContent) as {
        mcpServers: Record<string, unknown>;
      };
      const existingServers =
        typeof existingParsed.mcpServers === 'object' &&
        existingParsed.mcpServers !== null &&
        !Array.isArray(existingParsed.mcpServers)
          ? (existingParsed.mcpServers as Record<string, unknown>)
          : {};
      const merged = {
        ...existingParsed,
        mcpServers: {
          ...existingServers,
          ...newParsed.mcpServers,
        },
      };
      writeFileSync(targetPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
      return targetPath;
    }
  }

  writeFileSync(
    targetPath,
    spec.configContent.endsWith('\n') ? spec.configContent : `${spec.configContent}\n`,
    'utf8',
  );
  return targetPath;
}

function emitOutput(io: CliIo, jsonMode: boolean, payload: unknown, humanText: string): void {
  const safePayload = redactObject(payload);
  if (jsonMode) {
    io.stdout(`${JSON.stringify(safePayload, null, 2)}\n`);
  } else {
    io.stdout(`${redactSecrets(humanText)}\n`);
  }
}

export async function runCli(
  argv: string[],
  options: CliRunOptions = {},
): Promise<number> {
  const io: CliIo = options.io ?? {
    stdout: (text: string) => process.stdout.write(text),
    stderr: (text: string) => process.stderr.write(text),
  };

  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${redactSecrets(msg)}\n`);
    return 1;
  }

  if (parsed.help || parsed.command === null) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const orchestrator = options.orchestrator ?? new ReleaseOrchestrator();
  const pollIntervalMs = options.pollIntervalMs ?? 25;
  const waitTimeoutMs = options.waitTimeoutMs ?? 60_000;

  try {
    switch (parsed.command) {
      case 'projects': {
        const projects = await orchestrator.listProjects();
        const lines =
          projects.length === 0
            ? 'No projects configured. Run `release-orch init-xconnect` to create the default XConnect config.'
            : projects
                .map(
                  (p) =>
                    `- ${p.id} (${p.name}) repo=${p.appRepo} backend=${p.backend}`,
                )
                .join('\n');
        emitOutput(io, parsed.json, projects, lines);
        return 0;
      }

      case 'init-xconnect': {
        const defaults = createDefaultXConnectProject();
        if (parsed.project) {
          defaults.id = parsed.project;
        }
        const saved = await orchestrator.saveProject(defaults);
        emitOutput(
          io,
          parsed.json,
          saved,
          `Initialized project "${saved.id}" (${saved.name}) for platforms: ${Object.keys(saved.platforms).join(', ')}`,
        );
        return 0;
      }

      case 'credentials': {
        const creds = await orchestrator.getCredentialReadiness();
        const lines = [
          `Credential Readiness (${creds.checkedAt}):`,
          `  githubCli:           ${creds.githubCli.ready ? 'READY' : 'NOT READY'} (${creds.githubCli.detail})`,
          ...(creds.npmCli
            ? [`  npmCli:              ${creds.npmCli.ready ? 'READY' : 'NOT READY'} (${creds.npmCli.detail})`]
            : []),
          `  vaultToken:          ${creds.vaultToken.ready ? 'READY' : 'NOT READY'} (${creds.vaultToken.detail})`,
          `  appleNotaryKeychain: ${creds.appleNotaryKeychain.ready ? 'READY' : 'NOT READY'} (${creds.appleNotaryKeychain.detail})`,
          `  fastforge:           ${creds.fastforge.ready ? 'READY' : 'NOT READY'} (${creds.fastforge.detail})`,
          `  fastlane:            ${creds.fastlane.ready ? 'READY' : 'NOT READY'} (${creds.fastlane.detail})`,
        ].join('\n');
        emitOutput(io, parsed.json, creds, lines);
        return 0;
      }

      case 'preflight': {
        const projectId = parsed.project ?? 'xconnect-app';
        const tag = requireOption(parsed.tag, '--tag');
        const version = requireOption(parsed.version, '--version');
        const buildNumber = requireBuildNumber(parsed.build);
        const report = await orchestrator.preflight({
          projectId,
          tag,
          version,
          buildNumber,
          platforms: parsed.platforms,
        });
        const lines = [
          `Preflight [${report.ok ? 'PASS' : 'FAIL'}] project=${report.projectId} tag=${report.tag} platforms=${report.platforms.join(',')}`,
          ...report.checks.map(
            (c) => `  [${c.passed ? 'OK' : 'FAIL'}] ${c.id}: ${c.detail}`,
          ),
        ].join('\n');
        emitOutput(io, parsed.json, report, lines);
        return report.ok ? 0 : 1;
      }

      case 'run': {
        const projectId = parsed.project ?? 'xconnect-app';
        const tag = requireOption(parsed.tag, '--tag');
        const version = requireOption(parsed.version, '--version');
        const buildNumber = requireBuildNumber(parsed.build);

        let requestedByHost: ReleaseRun['requestedByHost'] = 'cli';
        if (parsed.host !== undefined) {
          if (
            !VALID_REQUEST_HOSTS.has(
              parsed.host as NonNullable<ReleaseRun['requestedByHost']>,
            )
          ) {
            throw new Error(
              `Invalid --host "${parsed.host}": expected dsh, agy, codex, gpt, grok, or cli.`,
            );
          }
          requestedByHost = parsed.host as NonNullable<ReleaseRun['requestedByHost']>;
        }

        const started = await orchestrator.startRun({
          projectId,
          tag,
          version,
          buildNumber,
          platforms: parsed.platforms,
          dryRun: parsed.dryRun,
          requestedByHost,
          simulateFailStage: parsed.simulateFailStage,
          simulateFailPlatform: parsed.simulateFailPlatform,
        });

        if (!parsed.wait) {
          const handle = {
            runId: started.runId,
            status: started.status,
            currentStage: started.currentStage,
            dryRun: started.dryRun,
            backend: started.backend,
          };
          emitOutput(
            io,
            parsed.json,
            handle,
            `Started release run ${handle.runId} status=${handle.status} stage=${handle.currentStage} dryRun=${handle.dryRun} backend=${handle.backend}`,
          );
          return 0;
        }

        const finalRun = await pollUntilTerminal(
          orchestrator,
          started.runId,
          pollIntervalMs,
          waitTimeoutMs,
        );
        emitOutput(
          io,
          parsed.json,
          finalRun,
          `Run ${finalRun.runId} finished: status=${finalRun.status} stage=${finalRun.currentStage} tag=${finalRun.tag}`,
        );
        return finalRun.status === 'failed' ? 1 : 0;
      }

      case 'status': {
        const runId = parsed.runId ?? parsed.positionals[0];
        if (runId) {
          const run = await orchestrator.getRun(runId);
          if (!run) {
            throw new Error(`Release run "${runId}" was not found.`);
          }
          emitOutput(
            io,
            parsed.json,
            run,
            `Run ${run.runId}: project=${run.projectId} tag=${run.tag} status=${run.status} stage=${run.currentStage} dryRun=${run.dryRun}`,
          );
          return 0;
        }

        const runs = await orchestrator.listRuns(parsed.project);
        const lines =
          runs.length === 0
            ? 'No release runs found.'
            : runs
                .map(
                  (r) =>
                    `- ${r.runId} project=${r.projectId} tag=${r.tag} status=${r.status} stage=${r.currentStage}`,
                )
                .join('\n');
        emitOutput(io, parsed.json, runs, lines);
        return 0;
      }

      case 'resume': {
        const runId = requireOption(
          parsed.runId ?? parsed.positionals[0],
          '--run-id or <runId>',
        );
        const resumed = await orchestrator.resumeRun(runId, {
          stage: parsed.stage,
          platform: parsed.platform,
          dryRun: parsed.dryRun ? true : undefined,
          humanApproved: parsed.humanApproved ? true : undefined,
        });

        if (!parsed.wait) {
          emitOutput(
            io,
            parsed.json,
            resumed,
            `Resumed run ${resumed.runId}: status=${resumed.status} stage=${resumed.currentStage}`,
          );
          return 0;
        }

        const finalRun = await pollUntilTerminal(
          orchestrator,
          resumed.runId,
          pollIntervalMs,
          waitTimeoutMs,
        );
        emitOutput(
          io,
          parsed.json,
          finalRun,
          `Resumed run ${finalRun.runId} finished: status=${finalRun.status} stage=${finalRun.currentStage}`,
        );
        return finalRun.status === 'failed' ? 1 : 0;
      }

      case 'cancel': {
        const runId = requireOption(
          parsed.runId ?? parsed.positionals[0],
          '--run-id or <runId>',
        );
        const canceled = await orchestrator.cancelRun(runId);
        emitOutput(
          io,
          parsed.json,
          canceled,
          `Canceled run ${canceled.runId}: status=${canceled.status}`,
        );
        return 0;
      }

      case 'verify': {
        const projectId = parsed.project ?? 'xconnect-app';
        const tag = requireOption(parsed.tag, '--tag');
        const report = await orchestrator.verifyRelease({
          projectId,
          tag,
          dryRun: parsed.dryRun,
        });
        const lines = [
          `Verify [${report.ok ? 'PASS' : 'FAIL'}] project=${report.projectId} tag=${report.tag}`,
          ...report.checks.map(
            (c) => `  [${c.passed ? 'OK' : 'FAIL'}] ${c.id}: ${c.detail}`,
          ),
        ].join('\n');
        emitOutput(io, parsed.json, report, lines);
        return report.ok ? 0 : 1;
      }

      case 'announce': {
        const runId = requireOption(
          parsed.runId ?? parsed.positionals[0],
          '--run-id or <runId>',
        );
        const draft = await orchestrator.generateAnnouncement(runId);
        const lines = [
          `=== ZH (${draft.tag}) ===`,
          draft.zh,
          '',
          `=== EN (${draft.tag}) ===`,
          draft.en,
        ].join('\n');
        emitOutput(io, parsed.json, draft, lines);
        return 0;
      }

      case 'review-pack': {
        const runId = requireOption(
          parsed.runId ?? parsed.positionals[0],
          '--run-id or <runId>',
        );
        const pack = await orchestrator.generateReviewPack(runId);
        emitOutput(io, parsed.json, pack, pack.handoffMarkdown);
        return 0;
      }

      case 'device-guard': {
        const projectId = parsed.project ?? 'xconnect-app';
        if (!parsed.platform) {
          throw new Error('Missing required option --platform <macos|windows|linux|ios|android>.');
        }
        const guard = await orchestrator.checkDeviceInstallGuard({
          projectId,
          platform: parsed.platform,
          sshTargetOverride: parsed.sshTarget,
          dryRun: parsed.dryRun,
        });
        emitOutput(
          io,
          parsed.json,
          guard,
          `[${guard.safeToInstall ? 'SAFE' : 'BLOCKED'}] ${guard.message}`,
        );
        return guard.safeToInstall ? 0 : 1;
      }

      case 'acp-status': {
        const acp = await orchestrator.getAcpStatus();
        const lines = [
          `ACP Status (${acp.checkedAt}): available=[${acp.availableEngines.join(', ') || 'none'}]`,
          ...Object.values(acp.modelMap).map(
            (m) => `  - ${m.engine}: ${m.model}${m.reasoningEffort ? ` (${m.reasoningEffort})` : ''}`,
          ),
        ].join('\n');
        emitOutput(io, parsed.json, acp, lines);
        return 0;
      }

      case 'ledger': {
        const entries = await orchestrator.listLedgerEntries(parsed.project);
        const lines =
          entries.length === 0
            ? 'Immutable release ledger is empty.'
            : entries
                .map(
                  (e) =>
                    `- ${e.projectId} ${e.tag} (build #${e.buildNumber}) status=${e.status} publishedAt=${e.publishedAt}`,
                )
                .join('\n');
        emitOutput(io, parsed.json, entries, lines);
        return 0;
      }

      case 'ui': {
        const handle = await startAgySidecar({
          orchestrator,
          port: parsed.port,
        });
        await new Promise<void>((resolveWait) => {
          const onSignal = (): void => {
            process.off('SIGINT', onSignal);
            process.off('SIGTERM', onSignal);
            void handle.close().finally(() => resolveWait());
          };
          process.on('SIGINT', onSignal);
          process.on('SIGTERM', onSignal);
        });
        return 0;
      }

      case 'install-agy': {
        const result = installAgyPlugin({
          pluginDir: parsed.targetDir,
          force: parsed.force,
          dryRun: parsed.dryRun,
          useNpx: parsed.useNpx,
        });
        const humanLines = [
          `Installed AGY plugin "${result.pluginId}" (${result.mode}${result.dryRun ? ', dry-run' : ''})`,
          `  pluginDir:      ${result.pluginDir}`,
          `  mcpCommand:     ${result.mcpCommand} ${result.mcpArgs.join(' ')}`,
          `  sidecarCommand: ${result.sidecarCommand} ${result.sidecarArgs.join(' ')}`,
          `  validate:       ${result.validateCommand}`,
        ].join('\n');
        emitOutput(io, parsed.json, result, humanLines);
        return 0;
      }

      case 'publish-npm': {
        const report = publishNpmBatch({
          dirs: parsed.dirs,
          scope: parsed.scope,
          dryRun: parsed.dryRun,
          otp: parsed.otp,
          tag: parsed.tag ?? 'latest',
          build: !parsed.noBuild,
        });
        const humanLines = [
          `NPM Batch Publish (${report.dryRun ? 'dry-run' : 'live'}, user=${report.npmUser ?? 'unknown'}, scope=${report.scope})`,
          ...report.results.map((r) => `  [${r.status}] ${r.name}@${r.version} — ${r.detail}`),
          `Summary: total=${report.summary.total} published=${report.summary.published} dryRun=${report.summary.dryRun} skippedAlready=${report.summary.skippedAlreadyPublished} skippedScope=${report.summary.skippedScope} failed=${report.summary.failed}`,
        ].join('\n');
        emitOutput(io, parsed.json, report, humanLines);
        return report.ok ? 0 : 1;
      }

      case 'install-host': {
        const hostArg = (parsed.positionals[0] ?? parsed.host ?? '').trim().toLowerCase();
        if (!VALID_INSTALL_HOSTS.has(hostArg as InstallHostTarget)) {
          throw new Error(
            `Invalid host "${hostArg}": expected one of agy, codex, grok, dsh.`,
          );
        }
        const hostTarget = hostArg as InstallHostTarget;
        const spec = buildHostInstallSpec(hostTarget);
        let writtenPath: string | undefined;
        if (parsed.targetDir) {
          writtenPath = writeHostConfigSafely(parsed.targetDir, spec);
        }

        const payload = {
          host: spec.host,
          fileName: spec.fileName,
          writtenPath,
          instructions: spec.instructions,
          configContent: spec.configContent,
        };
        const humanLines = [
          spec.instructions,
          '',
          writtenPath ? `Wrote config safely to: ${writtenPath}` : `Target file: ${spec.fileName}`,
          '',
          spec.configContent,
        ].join('\n');
        emitOutput(io, parsed.json, payload, humanLines);
        return 0;
      }

      default:
        throw new Error(`Unknown command "${parsed.command}". Run --help for usage.`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${redactSecrets(msg)}\n`);
    return 1;
  }
}
