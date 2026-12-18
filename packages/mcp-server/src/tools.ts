import {
  RELEASE_STAGES,
  SUPPORTED_PLATFORMS,
  assertNoPlaintextSecrets,
  redactObject,
  redactSecrets,
} from '@ai-workspace-lab/release-orchestrator-core';
import type {
  PlatformId,
  ReleaseOrchestratorApi,
  ReleaseProjectConfig,
  ReleaseRun,
  StageId,
} from '@ai-workspace-lab/release-orchestrator-core';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validatePlatformId(raw: unknown): PlatformId {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(
      `Invalid platform: expected non-empty string. Supported platforms: ${SUPPORTED_PLATFORMS.join(', ')}.`,
    );
  }
  const normalized = raw.trim().toLowerCase();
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

export function validatePlatformsList(raw: unknown): PlatformId[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error('Invalid "platforms": expected an array of platform identifiers.');
  }
  const seen = new Set<PlatformId>();
  const result: PlatformId[] = [];
  for (const item of raw) {
    const valid = validatePlatformId(item);
    if (!seen.has(valid)) {
      seen.add(valid);
      result.push(valid);
    }
  }
  return result;
}

export function validateStageId(raw: unknown): StageId {
  if (typeof raw !== 'string' || !(RELEASE_STAGES as readonly string[]).includes(raw)) {
    throw new Error(
      `Invalid stage "${String(raw)}". Supported stages: ${RELEASE_STAGES.join(', ')}.`,
    );
  }
  return raw as StageId;
}

export function validateProjectConfigInput(rawArgs: unknown): ReleaseProjectConfig {
  assertNoPlaintextSecrets(rawArgs);
  if (!isRecord(rawArgs)) {
    throw new Error('Invalid project payload: expected a JSON object.');
  }

  const candidate = isRecord(rawArgs.project) ? rawArgs.project : rawArgs;
  assertNoPlaintextSecrets(candidate);

  if (typeof candidate.id !== 'string' || candidate.id.trim() === '') {
    throw new Error('Invalid project: "id" must be a non-empty string.');
  }
  if (typeof candidate.name !== 'string' || candidate.name.trim() === '') {
    throw new Error('Invalid project: "name" must be a non-empty string.');
  }
  if (typeof candidate.appRepo !== 'string' || candidate.appRepo.trim() === '') {
    throw new Error('Invalid project: "appRepo" must be a non-empty string.');
  }
  if (typeof candidate.defaultBranch !== 'string' || candidate.defaultBranch.trim() === '') {
    throw new Error('Invalid project: "defaultBranch" must be a non-empty string.');
  }
  if (
    candidate.backend !== 'hybrid-local-remote' &&
    candidate.backend !== 'github-actions'
  ) {
    throw new Error(
      'Invalid project: "backend" must be "hybrid-local-remote" or "github-actions".',
    );
  }
  if (!isRecord(candidate.platforms)) {
    throw new Error('Invalid project: "platforms" must be an object.');
  }

  for (const key of Object.keys(candidate.platforms)) {
    validatePlatformId(key);
  }

  return candidate as unknown as ReleaseProjectConfig;
}

function requireNonEmptyString(args: Record<string, unknown>, field: string): string {
  const val = args[field];
  if (typeof val !== 'string' || val.trim() === '') {
    throw new Error(`Invalid parameter "${field}": expected a non-empty string.`);
  }
  return val.trim();
}

function requirePositiveInteger(args: Record<string, unknown>, field: string): number {
  const val = args[field];
  if (typeof val !== 'number' || !Number.isInteger(val) || val <= 0) {
    throw new Error(`Invalid parameter "${field}": expected a positive integer.`);
  }
  return val;
}

function optionalBoolean(args: Record<string, unknown>, field: string): boolean | undefined {
  const val = args[field];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'boolean') {
    throw new Error(`Invalid parameter "${field}": expected a boolean.`);
  }
  return val;
}

function optionalHost(
  args: Record<string, unknown>,
): ReleaseRun['requestedByHost'] | undefined {
  const val = args.requestedByHost;
  if (val === undefined) {
    return undefined;
  }
  if (
    typeof val !== 'string' ||
    !VALID_REQUEST_HOSTS.has(val as NonNullable<ReleaseRun['requestedByHost']>)
  ) {
    throw new Error(
      'Invalid parameter "requestedByHost": expected one of dsh, agy, codex, gpt, grok, cli.',
    );
  }
  return val as ReleaseRun['requestedByHost'];
}

const PLATFORM_ENUM = [...SUPPORTED_PLATFORMS];
const STAGE_ENUM = [...RELEASE_STAGES];

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'release_projects_list',
    description:
      'List all configured release projects (safe metadata only, never secrets).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'release_project_upsert',
    description:
      'Create or update a release project configuration. Rejects any plaintext secrets, tokens, private keys, or HarmonyOS platforms.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'object',
          description:
            'ReleaseProjectConfig object (id, name, appRepo, defaultBranch, backend, platforms for macos/windows/linux/ios/android).',
        },
      },
      required: ['project'],
      additionalProperties: true,
    },
  },
  {
    name: 'release_credentials_status',
    description:
      'Probe credential readiness (GitHub CLI, Vault token, Apple notary keychain, fastforge, fastlane) returning non-secret readiness booleans only.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'release_preflight',
    description:
      'Run release preflight checks across requested platforms (macos, windows, linux, ios, android; HarmonyOS excluded).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project identifier (e.g. xconnect).' },
        tag: { type: 'string', description: 'Release git tag (e.g. v1.2.3).' },
        version: { type: 'string', description: 'Semantic version (e.g. 1.2.3).' },
        buildNumber: { type: 'integer', minimum: 1, description: 'Monotonic build number.' },
        platforms: {
          type: 'array',
          items: { type: 'string', enum: PLATFORM_ENUM },
          description: 'Target platforms (defaults to all enabled platforms in project).',
        },
      },
      required: ['projectId', 'tag', 'version', 'buildNumber'],
      additionalProperties: false,
    },
  },
  {
    name: 'release_run',
    description:
      'Start an asynchronous 7-stage release orchestration run and return a job handle { runId, status, currentStage, dryRun, backend } immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project identifier.' },
        tag: { type: 'string', description: 'Release git tag.' },
        version: { type: 'string', description: 'Semantic version.' },
        buildNumber: { type: 'integer', minimum: 1, description: 'Monotonic build number.' },
        platforms: {
          type: 'array',
          items: { type: 'string', enum: PLATFORM_ENUM },
          description: 'Subset of platforms to release.',
        },
        dryRun: {
          type: 'boolean',
          description: 'If true, execute full pipeline in safe dry-run mode without external mutations.',
        },
        requestedByHost: {
          type: 'string',
          enum: ['dsh', 'agy', 'codex', 'gpt', 'grok', 'cli'],
          description: 'Originating host client.',
        },
        simulateFailStage: {
          type: 'string',
          enum: STAGE_ENUM,
          description: 'Optional dry-run failure injection stage for testing resume flows.',
        },
        simulateFailPlatform: {
          type: 'string',
          enum: PLATFORM_ENUM,
          description: 'Optional dry-run failure injection platform for testing resume flows.',
        },
      },
      required: ['projectId', 'tag', 'version', 'buildNumber'],
      additionalProperties: false,
    },
  },
  {
    name: 'release_status',
    description:
      'Get full redacted status for a specific runId, or list redacted RunSummary records (optionally filtered by projectId).',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Specific release run ID to inspect.' },
        projectId: { type: 'string', description: 'Filter run summaries by project ID.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'release_resume',
    description:
      'Resume a failed or interrupted release run from a specific stage or platform.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Release run ID to resume.' },
        stage: {
          type: 'string',
          enum: STAGE_ENUM,
          description: 'Optional stage to resume from.',
        },
        platform: {
          type: 'string',
          enum: PLATFORM_ENUM,
          description: 'Optional platform to retry.',
        },
        dryRun: { type: 'boolean', description: 'Optional dry-run override.' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'release_cancel',
    description: 'Cancel an active or queued release run.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Release run ID to cancel.' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'release_verify',
    description:
      'Verify published release artifacts, store tracks, download page, and GitOps rollout consistency.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project identifier.' },
        tag: { type: 'string', description: 'Release git tag.' },
        dryRun: { type: 'boolean', description: 'Run verification in dry-run mode.' },
      },
      required: ['projectId', 'tag'],
      additionalProperties: false,
    },
  },
  {
    name: 'release_announce',
    description:
      'Generate bilingual (zh/en) release announcement draft for a completed release run.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Release run ID.' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'release_review_pack',
    description:
      'Generate redacted 3-store app review submission pack (Apple 2.1(b) English draft + rotation checklist, Google Play 50-char release name & <en-US> notes, Microsoft Store MSIX identity/version summary) for human gate sign-off.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Release run ID.' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'release_device_guard',
    description:
      'Check remote device active processes and VPN tunnel status before replacing a desktop client binary (blocks replacement if tunnel is active).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project identifier.' },
        platform: { type: 'string', enum: PLATFORM_ENUM, description: 'Target platform.' },
        sshTargetOverride: { type: 'string', description: 'Optional dynamic IP or SSH host alias override.' },
        dryRun: { type: 'boolean', description: 'Simulate check without remote SSH execution.' },
      },
      required: ['projectId', 'platform'],
      additionalProperties: false,
    },
  },
  {
    name: 'release_acp_status',
    description:
      'Inspect available ACP headless code-agent binaries (Codex, Grok Build, Antigravity, Gemini) and their curated model map.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

export async function executeMcpTool(
  orchestrator: ReleaseOrchestratorApi,
  name: string,
  rawArgs: unknown = {},
): Promise<unknown> {
  const args = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
  if (!isRecord(args)) {
    throw new Error(`Invalid arguments for tool "${name}": expected a JSON object.`);
  }

  let result: unknown;

  try {
    switch (name) {
      case 'release_projects_list': {
        result = await orchestrator.listProjects();
        break;
      }

      case 'release_project_upsert': {
        const project = validateProjectConfigInput(args);
        result = await orchestrator.saveProject(project);
        break;
      }

      case 'release_credentials_status': {
        result = await orchestrator.getCredentialReadiness();
        break;
      }

      case 'release_preflight': {
        const projectId = requireNonEmptyString(args, 'projectId');
        const tag = requireNonEmptyString(args, 'tag');
        const version = requireNonEmptyString(args, 'version');
        const buildNumber = requirePositiveInteger(args, 'buildNumber');
        const platforms = validatePlatformsList(args.platforms);
        result = await orchestrator.preflight({
          projectId,
          tag,
          version,
          buildNumber,
          platforms,
        });
        break;
      }

      case 'release_run': {
        const projectId = requireNonEmptyString(args, 'projectId');
        const tag = requireNonEmptyString(args, 'tag');
        const version = requireNonEmptyString(args, 'version');
        const buildNumber = requirePositiveInteger(args, 'buildNumber');
        const platforms = validatePlatformsList(args.platforms);
        const dryRun = optionalBoolean(args, 'dryRun');
        const requestedByHost = optionalHost(args);
        const simulateFailStage =
          args.simulateFailStage !== undefined
            ? validateStageId(args.simulateFailStage)
            : undefined;
        const simulateFailPlatform =
          args.simulateFailPlatform !== undefined
            ? validatePlatformId(args.simulateFailPlatform)
            : undefined;

        const run = await orchestrator.startRun({
          projectId,
          tag,
          version,
          buildNumber,
          platforms,
          dryRun,
          requestedByHost,
          simulateFailStage,
          simulateFailPlatform,
        });

        result = {
          runId: run.runId,
          status: run.status,
          currentStage: run.currentStage,
          dryRun: run.dryRun,
          backend: run.backend,
        };
        break;
      }

      case 'release_status': {
        if (args.runId !== undefined) {
          const runId = requireNonEmptyString(args, 'runId');
          const run = await orchestrator.getRun(runId);
          if (!run) {
            throw new Error(`Release run "${runId}" was not found.`);
          }
          result = run;
        } else {
          const projectId =
            args.projectId !== undefined
              ? requireNonEmptyString(args, 'projectId')
              : undefined;
          result = await orchestrator.listRuns(projectId);
        }
        break;
      }

      case 'release_resume': {
        const runId = requireNonEmptyString(args, 'runId');
        const stage = args.stage !== undefined ? validateStageId(args.stage) : undefined;
        const platform =
          args.platform !== undefined ? validatePlatformId(args.platform) : undefined;
        const dryRun = optionalBoolean(args, 'dryRun');
        result = await orchestrator.resumeRun(runId, { stage, platform, dryRun });
        break;
      }

      case 'release_cancel': {
        const runId = requireNonEmptyString(args, 'runId');
        result = await orchestrator.cancelRun(runId);
        break;
      }

      case 'release_verify': {
        const projectId = requireNonEmptyString(args, 'projectId');
        const tag = requireNonEmptyString(args, 'tag');
        const dryRun = optionalBoolean(args, 'dryRun');
        result = await orchestrator.verifyRelease({ projectId, tag, dryRun });
        break;
      }

      case 'release_announce': {
        const runId = requireNonEmptyString(args, 'runId');
        result = await orchestrator.generateAnnouncement(runId);
        break;
      }

      case 'release_review_pack': {
        const runId = requireNonEmptyString(args, 'runId');
        result = await orchestrator.generateReviewPack(runId);
        break;
      }

      case 'release_device_guard': {
        const projectId = requireNonEmptyString(args, 'projectId');
        const platform = validatePlatformId(args.platform);
        const sshTargetOverride =
          typeof args.sshTargetOverride === 'string' && args.sshTargetOverride.trim()
            ? args.sshTargetOverride.trim()
            : undefined;
        const dryRun = optionalBoolean(args, 'dryRun');
        result = await orchestrator.checkDeviceInstallGuard({
          projectId,
          platform,
          sshTargetOverride,
          dryRun,
        });
        break;
      }

      case 'release_acp_status': {
        result = await orchestrator.getAcpStatus();
        break;
      }

      default:
        throw new Error(`Unknown MCP tool: "${name}".`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecrets(message));
  }

  return redactObject(result);
}
