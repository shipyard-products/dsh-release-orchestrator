import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  AcpCodeAgentBridge,
  PostReleaseVerifier,
  createCompositeStageExecutor,
  type ExternalSubagentAcpServiceLike,
} from './adapters/index.js'
import { CredentialProbe } from './credentials.js'
import { applyReleaseOrchestratorRoutes } from './routes.js'
import {
  ReleaseStateMachine,
  type CredentialProbeLike,
  type ReleaseStageExecutor,
} from './state-machine.js'
import { ReleaseOrchestratorStore } from './store.js'
import { applyReleaseOrchestratorTools } from './tools.js'
import {
  PLUGIN_NAME,
  type AcpAssistInput,
  type AcpDispatchRecord,
  type AcpStatusResponse,
  type CreateRunInput,
  type CredentialsReadiness,
  type PreflightInput,
  type PreflightReport,
  type ReleaseLogEntry,
  type ReleaseProjectConfig,
  type ReleaseRun,
  type ReleaseRunSummary,
  type ResumeRunInput,
} from './types.js'

export * from './types.js'
export * from './redaction.js'
export * from './presets.js'
export * from './store.js'
export * from './credentials.js'
export * from './state-machine.js'
export * from './adapters/index.js'
export { applyReleaseOrchestratorRoutes, type ReleaseOrchestratorRouteOptions } from './routes.js'
export { applyReleaseOrchestratorTools } from './tools.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    releaseOrchestrator: ReleaseOrchestratorService
  }

  interface Events {
    'release-orchestrator/run-updated'(run: ReleaseRun): void
  }
}

export interface ReleaseOrchestratorConfig {
  readonly dshHome?: string
  readonly dataDir?: string
  readonly defaultAcpEngine?: string
}

export const Config = z.object({
  dshHome: z.string(),
  dataDir: z.string(),
  defaultAcpEngine: z.string().default('auto'),
})

export interface ReleaseOrchestratorDeps {
  readonly store?: ReleaseOrchestratorStore
  readonly credProbe?: CredentialProbeLike
  readonly acpBridge?: AcpCodeAgentBridge
  readonly executor?: ReleaseStageExecutor
  readonly fetchFn?: typeof fetch
}

export const name = PLUGIN_NAME
export const inject: string[] = []

function onServiceAvailable(
  ctx: Context,
  serviceName: string,
  callback: (serviceCtx: Context) => () => void,
): void {
  const injectFn = (ctx as unknown as {
    inject?: (deps: string[], cb: (c: Context) => void) => void
  }).inject
  if (typeof injectFn === 'function') {
    injectFn.call(ctx, [serviceName], (serviceCtx: Context) => {
      const dispose = callback(serviceCtx)
      serviceCtx.effect(() => dispose, `dsh-release-orchestrator: ${serviceName}`)
    })
  }
}

interface ServiceInternals {
  readonly store: ReleaseOrchestratorStore
  readonly credProbe: CredentialProbeLike
  readonly acpBridge: AcpCodeAgentBridge
  readonly stateMachine: ReleaseStateMachine
  readonly verifier: PostReleaseVerifier
}

const kSelf = Symbol('releaseOrchestratorSelf')
const serviceInternals = new WeakMap<object, ServiceInternals>()

function getInternals(instance: ReleaseOrchestratorService): ServiceInternals {
  const target = (instance as unknown as { [kSelf]?: object })[kSelf] ?? instance
  const state = serviceInternals.get(target)
  if (!state) {
    throw new Error('ReleaseOrchestratorService internal state is uninitialized')
  }
  return state
}

export class ReleaseOrchestratorService extends Service {
  constructor(
    ctx: Context,
    config: Partial<ReleaseOrchestratorConfig> = {},
    deps: ReleaseOrchestratorDeps = {},
  ) {
    super(ctx, 'releaseOrchestrator')
    Object.defineProperty(this, kSelf, {
      value: this,
      enumerable: false,
      configurable: false,
      writable: false,
    })

    const store =
      deps.store
      ?? new ReleaseOrchestratorStore({
        ...(config.dshHome?.trim() ? { dshHome: config.dshHome.trim() } : {}),
        ...(config.dataDir?.trim() ? { dataDir: config.dataDir.trim() } : {}),
      })
    const credProbe = deps.credProbe ?? new CredentialProbe()
    const acpBridge = deps.acpBridge ?? new AcpCodeAgentBridge()
    const executor =
      deps.executor
      ?? createCompositeStageExecutor({
        store,
        credProbe,
        acpBridge,
        fetchFn: deps.fetchFn,
      })
    const stateMachine = new ReleaseStateMachine(store, executor, credProbe)
    const verifier = new PostReleaseVerifier(store, {
      fetchFn: deps.fetchFn,
      acpBridge,
    })

    serviceInternals.set(this, {
      store,
      credProbe,
      acpBridge,
      stateMachine,
      verifier,
    })
  }

  setExternalAcpService(service?: ExternalSubagentAcpServiceLike): void {
    getInternals(this).acpBridge.setExternalAcpService(service)
  }

  listProjects(): ReleaseProjectConfig[] {
    return getInternals(this).store.listProjects()
  }

  getProject(projectId: string): ReleaseProjectConfig | undefined {
    return getInternals(this).store.getProject(projectId)
  }

  saveProject(config: ReleaseProjectConfig): ReleaseProjectConfig {
    return getInternals(this).store.saveProject(config)
  }

  async probeCredentials(): Promise<CredentialsReadiness> {
    return getInternals(this).credProbe.probeAll()
  }

  async getAcpStatus(projectId?: string): Promise<AcpStatusResponse> {
    const s = getInternals(this)
    const project = projectId ? s.store.getProject(projectId) : undefined
    return s.acpBridge.getStatus(project?.acpPolicy)
  }

  async runPreflight(input: PreflightInput): Promise<PreflightReport> {
    return getInternals(this).stateMachine.runPreflight(input)
  }

  listRuns(filter?: { readonly projectId?: string; readonly limit?: number }): ReleaseRunSummary[] {
    return getInternals(this).store.listRuns(filter)
  }

  getRun(runId: string): ReleaseRun | undefined {
    return getInternals(this).store.getRun(runId)
  }

  readRunLogs(
    runId: string,
    afterSeq = 0,
  ): { readonly logs: ReleaseLogEntry[]; readonly lastSeq: number } {
    return getInternals(this).store.readLogs(runId, afterSeq)
  }

  async createRun(input: CreateRunInput): Promise<ReleaseRun> {
    const run = await getInternals(this).stateMachine.createRun(input)
    this.ctx.emit('release-orchestrator/run-updated', run)
    return run
  }

  async resumeRun(runId: string, input: ResumeRunInput = {}): Promise<ReleaseRun> {
    const run = await getInternals(this).stateMachine.resumeRun(runId, input)
    this.ctx.emit('release-orchestrator/run-updated', run)
    return run
  }

  async cancelRun(runId: string): Promise<ReleaseRun> {
    const run = await getInternals(this).stateMachine.cancelRun(runId)
    this.ctx.emit('release-orchestrator/run-updated', run)
    return run
  }

  async dispatchAcpAssist(
    runId: string,
    input: AcpAssistInput,
  ): Promise<{ readonly run: ReleaseRun; readonly dispatch: AcpDispatchRecord }> {
    const result = await getInternals(this).stateMachine.dispatchAcpAssist(runId, input)
    this.ctx.emit('release-orchestrator/run-updated', result.run)
    return result
  }

  async verifyLiveEndpoints(projectId: string, tag: string, dryRun = false) {
    const s = getInternals(this)
    const project = s.store.getProject(projectId)
    if (!project) throw new Error(`Unknown release project "${projectId}"`)
    return s.verifier.verifyLiveEndpoints(project, tag, dryRun)
  }
}

export function apply(ctx: Context, config: Partial<ReleaseOrchestratorConfig> = {}): void {
  const service = new ReleaseOrchestratorService(ctx, config)

  onServiceAvailable(ctx, 'subagentAcp', (acpCtx) => {
    const ext = (acpCtx as unknown as { get?: (k: string) => unknown }).get?.('subagentAcp') as
      | ExternalSubagentAcpServiceLike
      | undefined
    service.setExternalAcpService(ext)
    return () => {
      service.setExternalAcpService(undefined)
    }
  })

  onServiceAvailable(ctx, 'webServer', (webCtx) =>
    applyReleaseOrchestratorRoutes(webCtx, { service }),
  )

  onServiceAvailable(ctx, 'tools', (toolsCtx) =>
    applyReleaseOrchestratorTools(toolsCtx, service),
  )
}
