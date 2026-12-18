import type {
  AcpAssistInput,
  AcpDispatchRecord,
  AcpStatusResponse,
  CreateRunInput,
  CredentialsReadiness,
  PreflightInput,
  PreflightReport,
  ReleaseLogEntry,
  ReleaseProjectConfig,
  ReleaseRun,
  ReleaseRunSummary,
  ResumeRunInput,
} from '../types.js'

export interface ReleaseOrchestratorTransport {
  listProjects(): Promise<{
    readonly projects: ReleaseProjectConfig[]
    readonly credentialsReady: CredentialsReadiness
  }>
  saveProject(project: ReleaseProjectConfig): Promise<ReleaseProjectConfig>
  getAcpStatus(projectId?: string): Promise<AcpStatusResponse>
  runPreflight(input: PreflightInput): Promise<PreflightReport>
  listRuns(projectId?: string): Promise<ReleaseRunSummary[]>
  createRun(input: CreateRunInput): Promise<ReleaseRun>
  getRun(
    runId: string,
    afterSeq?: number,
  ): Promise<{
    readonly run: ReleaseRun
    readonly logs: ReleaseLogEntry[]
    readonly lastSeq: number
  }>
  resumeRun(runId: string, input: ResumeRunInput): Promise<ReleaseRun>
  cancelRun(runId: string): Promise<ReleaseRun>
  dispatchAcpAssist(
    runId: string,
    input: AcpAssistInput,
  ): Promise<{ readonly run: ReleaseRun; readonly dispatch: AcpDispatchRecord }>
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  })
  const text = await res.text()
  if (!text.trim()) {
    throw new Error(`Empty response from host (HTTP ${res.status})`)
  }
  const parsed = JSON.parse(text) as T & { error?: string }
  if (!res.ok) {
    throw new Error(parsed.error || `Request failed (HTTP ${res.status})`)
  }
  return parsed
}

export function createHttpReleaseTransport(): ReleaseOrchestratorTransport {
  const base = '/plugins/release-orchestrator'
  return {
    async listProjects() {
      return requestJson(`${base}/projects`, { method: 'GET' })
    },
    async saveProject(project) {
      const res = await requestJson<{ project: ReleaseProjectConfig }>(
        `${base}/projects/${encodeURIComponent(project.id)}`,
        { method: 'PUT', body: JSON.stringify(project) },
      )
      return res.project
    },
    async getAcpStatus(projectId) {
      const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''
      return requestJson(`${base}/acp/status${qs}`, { method: 'GET' })
    },
    async runPreflight(input) {
      const res = await requestJson<{ report: PreflightReport }>(
        `${base}/runs/preflight`,
        { method: 'POST', body: JSON.stringify(input) },
      )
      return res.report
    },
    async listRuns(projectId) {
      const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''
      const res = await requestJson<{ runs: ReleaseRunSummary[] }>(
        `${base}/runs${qs}`,
        { method: 'GET' },
      )
      return res.runs
    },
    async createRun(input) {
      const res = await requestJson<{ run: ReleaseRun }>(`${base}/runs`, {
        method: 'POST',
        body: JSON.stringify(input),
      })
      return res.run
    },
    async getRun(runId, afterSeq = 0) {
      return requestJson(
        `${base}/runs/${encodeURIComponent(runId)}?afterSeq=${afterSeq}`,
        { method: 'GET' },
      )
    },
    async resumeRun(runId, input) {
      const res = await requestJson<{ run: ReleaseRun }>(
        `${base}/runs/${encodeURIComponent(runId)}/resume`,
        { method: 'POST', body: JSON.stringify(input) },
      )
      return res.run
    },
    async cancelRun(runId) {
      const res = await requestJson<{ run: ReleaseRun }>(
        `${base}/runs/${encodeURIComponent(runId)}/cancel`,
        { method: 'POST', body: '{}' },
      )
      return res.run
    },
    async dispatchAcpAssist(runId, input) {
      return requestJson(
        `${base}/runs/${encodeURIComponent(runId)}/acp-assist`,
        { method: 'POST', body: JSON.stringify(input) },
      )
    },
  }
}
