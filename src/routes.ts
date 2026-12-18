import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { ReleaseOrchestratorService } from './index.js'
import { SecretPersistenceError, redactReleaseText, sanitizeValueForOutput } from './redaction.js'
import { ImmutableReleaseError } from './store.js'
import type {
  AcpAssistInput,
  AcpCodeAgentEngine,
  AcpCodeAgentMode,
  AcpTaskKind,
  CreateRunInput,
  PreflightInput,
  ReasoningEffort,
  ReleaseProjectConfig,
  ReleaseStageId,
  ResumeRunInput,
} from './types.js'

const MAX_BODY_BYTES = 256 * 1024
const ROUTE_BASE = '/plugins/release-orchestrator'

interface WebRouteLike {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void
  readonly auth?: 'anonymous' | 'required' | 'deny'
}

interface WebServerLike {
  register?(route: WebRouteLike): () => void
}

export interface ReleaseOrchestratorRouteOptions {
  readonly service: ReleaseOrchestratorService
  readonly verifyHost?: (req: IncomingMessage) => Promise<boolean>
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds 256 KB limit')
    this.name = 'PayloadTooLargeError'
  }
}

function defaultHostVerifier(): (req: IncomingMessage) => Promise<boolean> {
  return async (req: IncomingMessage) => {
    const host = (req.headers.host ?? '').toLowerCase()
    return (
      host.startsWith('127.0.0.1')
      || host.startsWith('localhost')
      || host.startsWith('[::1]')
    )
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const safe = sanitizeValueForOutput(body)
  res.statusCode = statusCode
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(safe))
}

function sendError(res: ServerResponse, statusCode: number, error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error)
  sendJson(res, statusCode, {
    error: redactReleaseText(msg),
    ...(error instanceof ImmutableReleaseError ? { code: error.code } : {}),
  })
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    total += buf.byteLength
    if (total > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError()
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  const parsed = JSON.parse(text) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected JSON object body')
  }
  return parsed as Record<string, unknown>
}

export function applyReleaseOrchestratorRoutes(
  ctx: Context,
  options: ReleaseOrchestratorRouteOptions,
): () => void {
  const webServer = ((ctx as unknown as { webServer?: WebServerLike }).webServer
    ?? (ctx as unknown as { get?: (key: string) => unknown }).get?.('webServer')) as
    | WebServerLike
    | undefined

  if (!webServer || typeof webServer.register !== 'function') {
    return () => {}
  }

  const verifyHost = options.verifyHost ?? defaultHostVerifier()
  const { service } = options

  const handler = async (
    req: IncomingMessage,
    res: ServerResponse,
    peer?: unknown,
  ): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase()
    const parsedUrl = new URL(req.url ?? ROUTE_BASE, 'http://127.0.0.1')
    const pathname = parsedUrl.pathname.replace(/\/+$/, '')

    const isWriteMethod = method === 'POST' || method === 'PUT' || method === 'DELETE'
    const hasAdmittedPeer = peer !== undefined && options.verifyHost === undefined
    if (isWriteMethod && !hasAdmittedPeer && !(await verifyHost(req))) {
      sendError(res, 403, 'Forbidden: operator verification required for write action')
      return
    }

    try {
      // GET /plugins/release-orchestrator/projects
      if (pathname === `${ROUTE_BASE}/projects` && method === 'GET') {
        const projects = service.listProjects()
        const credentialsReady = await service.probeCredentials()
        sendJson(res, 200, { projects, credentialsReady })
        return
      }

      // PUT /plugins/release-orchestrator/projects/:id
      const projectMatch = pathname.match(/^\/plugins\/release-orchestrator\/projects\/([^/]+)$/)
      if (projectMatch && method === 'PUT') {
        const id = decodeURIComponent(projectMatch[1])
        const body = await readJsonBody(req)
        const saved = service.saveProject({
          ...(body as unknown as ReleaseProjectConfig),
          id,
        })
        sendJson(res, 200, { project: saved })
        return
      }

      // GET /plugins/release-orchestrator/acp/status
      if (pathname === `${ROUTE_BASE}/acp/status` && method === 'GET') {
        const projectId = parsedUrl.searchParams.get('projectId') ?? undefined
        const acpStatus = await service.getAcpStatus(projectId)
        sendJson(res, 200, acpStatus)
        return
      }

      // POST /plugins/release-orchestrator/runs/preflight
      if (pathname === `${ROUTE_BASE}/runs/preflight` && method === 'POST') {
        const body = await readJsonBody(req)
        const input: PreflightInput = {
          projectId: String(body.projectId ?? ''),
          ...(typeof body.version === 'string' ? { version: body.version } : {}),
          ...(typeof body.buildNumber === 'number' ? { buildNumber: body.buildNumber } : {}),
          ...(typeof body.tag === 'string' ? { tag: body.tag } : {}),
          ...(Array.isArray(body.platforms) ? { platforms: body.platforms.map(String) } : {}),
          ...(typeof body.enableAcpAudit === 'boolean' ? { enableAcpAudit: body.enableAcpAudit } : {}),
          ...(typeof body.acpEngine === 'string' ? { acpEngine: body.acpEngine as AcpCodeAgentEngine } : {}),
        }
        const report = await service.runPreflight(input)
        sendJson(res, 200, { report })
        return
      }

      // GET /plugins/release-orchestrator/runs
      if (pathname === `${ROUTE_BASE}/runs` && method === 'GET') {
        const projectId = parsedUrl.searchParams.get('projectId') ?? undefined
        const runs = service.listRuns({ projectId })
        sendJson(res, 200, { runs })
        return
      }

      // POST /plugins/release-orchestrator/runs
      if (pathname === `${ROUTE_BASE}/runs` && method === 'POST') {
        const body = await readJsonBody(req)
        const input: CreateRunInput = {
          projectId: String(body.projectId ?? ''),
          version: String(body.version ?? ''),
          buildNumber: Number(body.buildNumber),
          ...(typeof body.tag === 'string' ? { tag: body.tag } : {}),
          ...(Array.isArray(body.platforms) ? { platforms: body.platforms.map(String) } : {}),
          ...(typeof body.dryRun === 'boolean' ? { dryRun: body.dryRun } : {}),
          ...(typeof body.enableAcpAudit === 'boolean' ? { enableAcpAudit: body.enableAcpAudit } : {}),
          ...(typeof body.acpEngine === 'string' ? { acpEngine: body.acpEngine as AcpCodeAgentEngine } : {}),
          ...(typeof body.autoStart === 'boolean' ? { autoStart: body.autoStart } : {}),
        }
        const run = await service.createRun(input)
        sendJson(res, 201, { run })
        return
      }

      // POST /plugins/release-orchestrator/runs/:runId/resume
      const resumeMatch = pathname.match(/^\/plugins\/release-orchestrator\/runs\/([^/]+)\/resume$/)
      if (resumeMatch && method === 'POST') {
        const runId = decodeURIComponent(resumeMatch[1])
        const body = await readJsonBody(req)
        const input: ResumeRunInput = {
          ...(typeof body.fromStage === 'string' ? { fromStage: body.fromStage as ReleaseStageId } : {}),
          ...(Array.isArray(body.retryPlatforms) ? { retryPlatforms: body.retryPlatforms.map(String) } : {}),
          ...(typeof body.acpAssist === 'boolean' ? { acpAssist: body.acpAssist } : {}),
          ...(typeof body.acpEngine === 'string' ? { acpEngine: body.acpEngine as AcpCodeAgentEngine } : {}),
          ...(typeof body.acpMode === 'string' ? { acpMode: body.acpMode as AcpCodeAgentMode } : {}),
        }
        const run = await service.resumeRun(runId, input)
        sendJson(res, 200, { run })
        return
      }

      // POST /plugins/release-orchestrator/runs/:runId/cancel
      const cancelMatch = pathname.match(/^\/plugins\/release-orchestrator\/runs\/([^/]+)\/cancel$/)
      if (cancelMatch && method === 'POST') {
        const runId = decodeURIComponent(cancelMatch[1])
        const run = await service.cancelRun(runId)
        sendJson(res, 200, { run })
        return
      }

      // POST /plugins/release-orchestrator/runs/:runId/acp-assist
      const acpMatch = pathname.match(/^\/plugins\/release-orchestrator\/runs\/([^/]+)\/acp-assist$/)
      if (acpMatch && method === 'POST') {
        const runId = decodeURIComponent(acpMatch[1])
        const body = await readJsonBody(req)
        const input: AcpAssistInput = {
          taskKind: (typeof body.taskKind === 'string' ? body.taskKind : 'failure_diagnosis') as AcpTaskKind,
          ...(typeof body.engine === 'string' ? { engine: body.engine as AcpCodeAgentEngine } : {}),
          ...(typeof body.mode === 'string' ? { mode: body.mode as AcpCodeAgentMode } : {}),
          ...(typeof body.stageId === 'string' ? { stageId: body.stageId as ReleaseStageId } : {}),
          ...(typeof body.platform === 'string' ? { platform: body.platform as never } : {}),
          ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
          ...(typeof body.model === 'string' ? { model: body.model } : {}),
          ...(typeof body.reasoningEffort === 'string' ? { reasoningEffort: body.reasoningEffort as ReasoningEffort } : {}),
        }
        const result = await service.dispatchAcpAssist(runId, input)
        sendJson(res, 200, result)
        return
      }

      // GET /plugins/release-orchestrator/runs/:runId
      const runDetailMatch = pathname.match(/^\/plugins\/release-orchestrator\/runs\/([^/]+)$/)
      if (runDetailMatch && method === 'GET') {
        const runId = decodeURIComponent(runDetailMatch[1])
        const run = service.getRun(runId)
        if (!run) {
          sendError(res, 404, `Release run "${runId}" not found`)
          return
        }
        const afterSeq = Number(parsedUrl.searchParams.get('afterSeq') ?? '0') || 0
        const { logs, lastSeq } = service.readRunLogs(runId, afterSeq)
        sendJson(res, 200, { run, logs, lastSeq })
        return
      }

      sendError(res, 404, `Unknown release-orchestrator endpoint: ${method} ${pathname}`)
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendError(res, 413, error)
        return
      }
      if (error instanceof SecretPersistenceError) {
        sendError(res, 400, error)
        return
      }
      if (error instanceof ImmutableReleaseError) {
        sendError(res, error.statusCode, error)
        return
      }
      sendError(res, 400, error)
    }
  }

  return webServer.register({
    kind: 'prefix',
    path: ROUTE_BASE,
    handler,
  })
}
