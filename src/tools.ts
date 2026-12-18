import type { Context } from '@deepseek-ai/cordis'
import type { ReleaseOrchestratorService } from './index.js'
import { sanitizeValueForOutput } from './redaction.js'
import {
  RELEASE_PLATFORMS,
  RELEASE_STAGES,
  type AcpCodeAgentEngine,
  type AcpCodeAgentMode,
  type AcpTaskKind,
  type ReasoningEffort,
  type ReleasePlatform,
  type ReleaseStageId,
} from './types.js'

interface ToolOutputBlock {
  type: string
  [key: string]: unknown
}

interface ToolDefinitionLike {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: Record<string, unknown>, value: unknown) => ToolOutputBlock[]
  }
  execute: (input: Record<string, unknown>, execution?: unknown) => Promise<unknown>
}

interface ToolRegistryLike {
  register?(definition: ToolDefinitionLike): () => void
}

function createJsonToolOutput() {
  return {
    schema: {},
    render: (_args: Record<string, unknown>, value: unknown): ToolOutputBlock[] => {
      const safe = sanitizeValueForOutput(value)
      const text =
        typeof safe === 'string'
          ? safe
          : safe === null || safe === undefined
            ? ''
            : JSON.stringify(safe, null, 2)
      return [{ type: 'text', text }]
    },
  }
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

export function applyReleaseOrchestratorTools(
  ctx: Context,
  service: ReleaseOrchestratorService,
): () => void {
  const registry = (ctx as unknown as { get?: (key: string) => unknown }).get?.('tools') as
    | ToolRegistryLike
    | undefined
  if (!registry || typeof registry.register !== 'function') {
    return () => {}
  }

  const disposers: Array<() => void> = []

  disposers.push(
    registry.register({
      name: 'release_preflight',
      description:
        'Run deterministic 5-platform release preflight checks (git cleanliness, pubspec/native version alignment, tag format, toolchain, sanitized credentials readiness, Vault OIDC alignment, and optional ACP readonly audit).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['projectId'],
        properties: {
          projectId: { type: 'string' },
          version: { type: 'string' },
          buildNumber: { type: 'number' },
          tag: { type: 'string' },
          platforms: { type: 'array', items: { type: 'string', enum: [...RELEASE_PLATFORMS] } },
          enableAcpAudit: { type: 'boolean' },
          acpEngine: {
            type: 'string',
            enum: ['auto', 'antigravity-acp', 'codex-acp', 'grok-build-acp', 'gemini-acp'],
          },
        },
      },
      output: createJsonToolOutput(),
      execute: async (input) => {
        return service.runPreflight({
          projectId: String(input.projectId ?? ''),
          version: typeof input.version === 'string' ? input.version : undefined,
          buildNumber: typeof input.buildNumber === 'number' ? input.buildNumber : undefined,
          tag: typeof input.tag === 'string' ? input.tag : undefined,
          platforms: toStringArray(input.platforms),
          enableAcpAudit: input.enableAcpAudit === true,
          acpEngine: typeof input.acpEngine === 'string' ? (input.acpEngine as AcpCodeAgentEngine) : undefined,
        })
      },
    }),
  )

  disposers.push(
    registry.register({
      name: 'release_run',
      description:
        'Start a deterministic 7-stage multi-platform release run (macOS, iOS, Android, Windows, Linux; HarmonyOS excluded) with optional dryRun.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['projectId', 'version', 'buildNumber'],
        properties: {
          projectId: { type: 'string' },
          version: { type: 'string' },
          buildNumber: { type: 'number' },
          tag: { type: 'string' },
          platforms: { type: 'array', items: { type: 'string', enum: [...RELEASE_PLATFORMS] } },
          dryRun: { type: 'boolean' },
          enableAcpAudit: { type: 'boolean' },
          acpEngine: {
            type: 'string',
            enum: ['auto', 'antigravity-acp', 'codex-acp', 'grok-build-acp', 'gemini-acp'],
          },
        },
      },
      output: createJsonToolOutput(),
      execute: async (input) => {
        return service.createRun({
          projectId: String(input.projectId ?? ''),
          version: String(input.version ?? ''),
          buildNumber: Number(input.buildNumber),
          tag: typeof input.tag === 'string' ? input.tag : undefined,
          platforms: toStringArray(input.platforms),
          dryRun: input.dryRun === true,
          enableAcpAudit: input.enableAcpAudit === true,
          acpEngine: typeof input.acpEngine === 'string' ? (input.acpEngine as AcpCodeAgentEngine) : undefined,
        })
      },
    }),
  )

  disposers.push(
    registry.register({
      name: 'release_resume',
      description:
        'Resume a paused or failed release run from a specific stage or retry only selected failed platforms.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['runId'],
        properties: {
          runId: { type: 'string' },
          fromStage: { type: 'string', enum: [...RELEASE_STAGES] },
          retryPlatforms: { type: 'array', items: { type: 'string', enum: [...RELEASE_PLATFORMS] } },
          acpAssist: { type: 'boolean' },
          acpEngine: {
            type: 'string',
            enum: ['auto', 'antigravity-acp', 'codex-acp', 'grok-build-acp', 'gemini-acp'],
          },
          acpMode: { type: 'string', enum: ['readonly', 'worktree_repair'] },
        },
      },
      output: createJsonToolOutput(),
      execute: async (input) => {
        return service.resumeRun(String(input.runId ?? ''), {
          fromStage: typeof input.fromStage === 'string' ? (input.fromStage as ReleaseStageId) : undefined,
          retryPlatforms: toStringArray(input.retryPlatforms),
          acpAssist: input.acpAssist === true,
          acpEngine: typeof input.acpEngine === 'string' ? (input.acpEngine as AcpCodeAgentEngine) : undefined,
          acpMode: typeof input.acpMode === 'string' ? (input.acpMode as AcpCodeAgentMode) : undefined,
        })
      },
    }),
  )

  disposers.push(
    registry.register({
      name: 'release_status',
      description:
        'Query release run status, 7-stage progress, 5-platform artifact SHA256 matrix, sanitized logs, or list recent runs.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string' },
          projectId: { type: 'string' },
          afterSeq: { type: 'number' },
        },
      },
      output: createJsonToolOutput(),
      execute: async (input) => {
        const runId = typeof input.runId === 'string' ? input.runId.trim() : ''
        if (runId) {
          const run = service.getRun(runId)
          if (!run) throw new Error(`Unknown release run "${runId}"`)
          const afterSeq = typeof input.afterSeq === 'number' ? input.afterSeq : 0
          const { logs, lastSeq } = service.readRunLogs(runId, afterSeq)
          return { run, logs, lastSeq }
        }
        return {
          projects: service.listProjects().map((p) => ({ id: p.id, displayName: p.displayName, repoSlug: p.repoSlug })),
          runs: service.listRuns({
            projectId: typeof input.projectId === 'string' ? input.projectId : undefined,
          }),
          credentialsReady: await service.probeCredentials(),
        }
      },
    }),
  )

  disposers.push(
    registry.register({
      name: 'release_verify',
      description:
        'Verify live dual-region release-matrix.json (R2 & Aliyun OSS), GitHub Release asset count, and download page tag/store-link presence.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['projectId', 'tag'],
        properties: {
          projectId: { type: 'string' },
          tag: { type: 'string' },
          dryRun: { type: 'boolean' },
        },
      },
      output: createJsonToolOutput(),
      execute: async (input) => {
        return service.verifyLiveEndpoints(
          String(input.projectId ?? ''),
          String(input.tag ?? ''),
          input.dryRun === true,
        )
      },
    }),
  )

  disposers.push(
    registry.register({
      name: 'release_acp_dispatch',
      description:
        'Dispatch an external Headless Code Agent via ACP (antigravity-acp / codex-acp / grok-build-acp / gemini-acp) using the Build/Test Model Map (GPT 6.1 terra light, Grok 4.7, Gemini 4 Hydrogen low) in readonly or isolated worktree_repair mode with strict env-scrubbing.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['runId', 'taskKind'],
        properties: {
          runId: { type: 'string' },
          taskKind: {
            type: 'string',
            enum: [
              'build_and_test',
              'preflight_audit',
              'failure_diagnosis',
              'worktree_fix',
              'gitops_pr_prepare',
              'release_notes_draft',
            ],
          },
          engine: {
            type: 'string',
            enum: ['auto', 'antigravity-acp', 'codex-acp', 'grok-build-acp', 'gemini-acp'],
          },
          mode: { type: 'string', enum: ['readonly', 'worktree_repair'] },
          stageId: { type: 'string', enum: [...RELEASE_STAGES] },
          platform: { type: 'string', enum: [...RELEASE_PLATFORMS] },
          prompt: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string', enum: ['low', 'light', 'medium', 'high'] },
          checks: { type: 'array', items: { type: 'string' } },
          keepWorktree: { type: 'boolean' },
        },
      },
      output: createJsonToolOutput(),
      execute: async (input) => {
        return service.dispatchAcpAssist(String(input.runId ?? ''), {
          taskKind: input.taskKind as AcpTaskKind,
          engine: typeof input.engine === 'string' ? (input.engine as AcpCodeAgentEngine) : undefined,
          mode: typeof input.mode === 'string' ? (input.mode as AcpCodeAgentMode) : undefined,
          stageId: typeof input.stageId === 'string' ? (input.stageId as ReleaseStageId) : undefined,
          platform: typeof input.platform === 'string' ? (input.platform as ReleasePlatform) : undefined,
          prompt: typeof input.prompt === 'string' ? input.prompt : undefined,
          model: typeof input.model === 'string' ? input.model : undefined,
          reasoningEffort:
            typeof input.reasoningEffort === 'string'
              ? (input.reasoningEffort as ReasoningEffort)
              : undefined,
          checks: toStringArray(input.checks),
          keepWorktree: input.keepWorktree === true,
        })
      },
    }),
  )

  return () => {
    for (const dispose of disposers) {
      dispose()
    }
  }
}
