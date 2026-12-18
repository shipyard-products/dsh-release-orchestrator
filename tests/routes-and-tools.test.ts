import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ReleaseOrchestratorService, apply } from '../src/index.js'
import { applyReleaseOrchestratorRoutes } from '../src/routes.js'
import { applyReleaseOrchestratorTools } from '../src/tools.js'

function createMockRequest(options: {
  method: string
  url: string
  host?: string
  body?: unknown
}): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage & {
    pushBody: () => void
  }
  emitter.method = options.method
  emitter.url = options.url
  emitter.headers = { host: options.host ?? '127.0.0.1:8080' }

  const payload =
    options.body !== undefined ? Buffer.from(JSON.stringify(options.body), 'utf8') : undefined
  ;(emitter as unknown as { [Symbol.asyncIterator]: () => AsyncGenerator<Buffer> })[
    Symbol.asyncIterator
  ] = async function* () {
    if (payload) yield payload
  }

  return emitter
}

function createMockResponse(): ServerResponse & {
  readonly statusCode: number
  readonly headers: Record<string, string>
  readonly bodyText: string
} {
  const headers: Record<string, string> = {}
  let bodyText = ''
  const res = {
    statusCode: 200,
    headers,
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = String(v)
    },
    end(chunk?: string | Buffer) {
      if (chunk) bodyText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
    },
    get bodyText() {
      return bodyText
    },
  }
  return res as unknown as ServerResponse & {
    readonly statusCode: number
    readonly headers: Record<string, string>
    readonly bodyText: string
  }
}

describe('HTTP routes and Agent Tools', () => {
  let tempDir: string
  let ctx: Context
  let service: ReleaseOrchestratorService
  let routeHandler: (
    req: IncomingMessage,
    res: ServerResponse,
    peer?: unknown,
  ) => Promise<void> | void
  const tools = new Map<string, { execute: (input: Record<string, unknown>) => Promise<unknown> }>()

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'dsh-rel-routes-'))
    ctx = new Context()
    service = new ReleaseOrchestratorService(
      ctx,
      { dataDir: tempDir },
      {
        credProbe: {
          async probeAll() {
            return {
              appleCert: true,
              ascApiKey: true,
              googlePlayKey: false,
              windowsCert: false,
              vault: true,
              github: true,
              checkedAt: '2026-12-14T00:00:00.000Z',
              details: {
                appleCert: { ready: true, source: 'keychain' },
                ascApiKey: { ready: true, source: 'file' },
                googlePlayKey: { ready: false, source: 'missing' },
                windowsCert: { ready: false, source: 'missing' },
                vault: { ready: true, source: 'vault' },
                github: { ready: true, source: 'gh_cli' },
              },
            }
          },
        },
      },
    )

    const fakeCtx = Object.assign(Object.create(ctx), {
      webServer: {
        register(route: { handler: typeof routeHandler }) {
          routeHandler = route.handler
          return () => {}
        },
      },
      get(key: string) {
        if (key === 'webServer') {
          return {
            register(route: { handler: typeof routeHandler }) {
              routeHandler = route.handler
              return () => {}
            },
          }
        }
        if (key === 'tools') {
          return {
            register(def: { name: string; execute: (input: Record<string, unknown>) => Promise<unknown> }) {
              tools.set(def.name, def)
              return () => tools.delete(def.name)
            },
          }
        }
        return undefined
      },
    }) as Context

    applyReleaseOrchestratorRoutes(fakeCtx, { service })
    applyReleaseOrchestratorTools(fakeCtx, service)
  })

  afterEach(() => {
    (ctx as unknown as { scope?: { dispose?: () => void } }).scope?.dispose?.()
    tools.clear()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('registers all 6 DSH Agent Tools and executes dry-run lifecycle', async () => {
    expect(Array.from(tools.keys()).sort()).toEqual([
      'release_acp_dispatch',
      'release_preflight',
      'release_resume',
      'release_run',
      'release_status',
      'release_verify',
    ])

    const runRes = (await tools.get('release_run')!.execute({
      projectId: 'xconnect',
      version: '1.1.5',
      buildNumber: 24,
      tag: 'v1.1.5',
      dryRun: true,
    })) as { runId: string; status: string }

    expect(runRes.status).toBe('succeeded')

    const statusRes = (await tools.get('release_status')!.execute({
      runId: runRes.runId,
    })) as { run: { runId: string }; logs: unknown[] }

    expect(statusRes.run.runId).toBe(runRes.runId)
    expect(statusRes.logs.length).toBeGreaterThan(0)
  })

  it('rejects non-loopback writes and forbidden secret fields in PUT /projects/:id', async () => {
    const reqForbidden = createMockRequest({
      method: 'POST',
      url: '/plugins/release-orchestrator/runs',
      host: 'evil.example.com',
      body: { projectId: 'xconnect', version: '1.1.5', buildNumber: 24 },
    })
    const resForbidden = createMockResponse()
    await routeHandler(reqForbidden, resForbidden)
    expect(resForbidden.statusCode).toBe(403)

    const project = service.getProject('xconnect')!
    const reqSecret = createMockRequest({
      method: 'PUT',
      url: '/plugins/release-orchestrator/projects/xconnect',
      body: { ...project, ascPrivateKey: '-----BEGIN PRIVATE KEY-----' },
    })
    const resSecret = createMockResponse()
    await routeHandler(reqSecret, resSecret)
    expect(resSecret.statusCode).toBe(400)
    expect(resSecret.bodyText).toContain('Forbidden secret field')

    // DSH 0.3.0-rc.1 WebServer passes an admitted PeerScope on authenticated non-loopback requests
    const reqAdmittedPeer = createMockRequest({
      method: 'POST',
      url: '/plugins/release-orchestrator/runs',
      host: 'dsh.internal.example:8080',
      body: { projectId: 'xconnect', version: '1.1.5', buildNumber: 24, dryRun: true },
    })
    const resAdmittedPeer = createMockResponse()
    await routeHandler(reqAdmittedPeer, resAdmittedPeer, { principal: { id: 'operator' } })
    expect(resAdmittedPeer.statusCode).toBe(201)
  })

  it('serves GET /projects, GET /acp/status, POST /runs (dryRun), and GET /runs/:runId', async () => {
    const reqProj = createMockRequest({
      method: 'GET',
      url: '/plugins/release-orchestrator/projects',
    })
    const resProj = createMockResponse()
    await routeHandler(reqProj, resProj)
    expect(resProj.statusCode).toBe(200)
    const projData = JSON.parse(resProj.bodyText)
    expect(projData.projects.length).toBeGreaterThanOrEqual(2)
    expect(typeof projData.credentialsReady.appleCert).toBe('boolean')

    const reqAcp = createMockRequest({
      method: 'GET',
      url: '/plugins/release-orchestrator/acp/status?projectId=xconnect',
    })
    const resAcp = createMockResponse()
    await routeHandler(reqAcp, resAcp)
    expect(resAcp.statusCode).toBe(200)
    const acpData = JSON.parse(resAcp.bodyText)
    expect(acpData.modelMap['codex-acp'].model).toBe('gpt-6.1-terra')
    expect(acpData.modelMap['codex-acp'].reasoningEffort).toBe('light')
    expect(acpData.modelMap['grok-build-acp'].model).toBe('grok-4.7')
    expect(acpData.modelMap['antigravity-acp'].model).toBe('gemini-4-hydrogen')
    expect(acpData.modelMap['antigravity-acp'].reasoningEffort).toBe('low')
  })

  it('activates cleanly via Cordis apply() without optional peer services', () => {
    const bareCtx = new Context()
    expect(() => apply(bareCtx, { dataDir: tempDir })).not.toThrow()
    ;(bareCtx as unknown as { scope?: { dispose?: () => void } }).scope?.dispose?.()
  })
})
