import { execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { URL } from 'node:url';
import { promisify } from 'node:util';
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
  ReleaseProjectConfig,
  ReleaseRun,
  StageId,
  StageStatus,
} from '@ai-workspace-lab/release-orchestrator-core';

const execFileAsync = promisify(execFile);

const MAX_BODY_BYTES = 256 * 1024;
const STALE_RUN_THRESHOLD_MS = 120_000;
const CI_CACHE_TTL_MS = 5_000;
const GH_TIMEOUT_MS = 5_000;

const EXCLUDED_HARMONY_ALIASES = new Set([
  'harmonyos',
  'harmony',
  'openharmony',
  'ohos',
  'hap',
]);

export const STAGE_CATALOG: ReadonlyArray<{
  id: StageId;
  order: number;
  label: string;
  labelZh: string;
}> = [
  { id: 'preflight', order: 1, label: 'Preflight', labelZh: '发布前预检' },
  { id: 'tag_and_freeze', order: 2, label: 'Tag & Freeze', labelZh: '打标与冻结' },
  { id: 'build_and_sign', order: 3, label: 'Build & Sign', labelZh: '多端构建签名' },
  { id: 'store_upload', order: 4, label: 'Store Upload', labelZh: '商店提审上传' },
  { id: 'publish_artifacts', order: 5, label: 'Publish Artifacts', labelZh: '发布下载产物' },
  {
    id: 'sync_distribution_and_gitops',
    order: 6,
    label: 'Sync Distribution & GitOps',
    labelZh: '同步分发与 GitOps',
  },
  { id: 'verify_and_announce', order: 7, label: 'Verify & Announce', labelZh: '校验与发布公告' },
];

export interface StageDetailProgress {
  id: StageId;
  order: number;
  label: string;
  labelZh: string;
  status: StageStatus;
  isCurrent: boolean;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  message?: string;
  error?: string;
  logs: string[];
}

export interface PlatformDetailRow {
  platform: PlatformId;
  enabled: boolean;
  status: StageStatus;
  storeUploadStatus?: string;
  files: Array<{
    name: string;
    format: string;
    sha256: string;
    sizeBytes?: number;
  }>;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
}

export interface RunProgressSummary {
  completedStages: number;
  totalStages: number;
  percent: number;
  elapsedMs: number;
  isStale: boolean;
  activeStageLabel: string;
  activeStageLabelZh: string;
}

export interface LiveCiStep {
  number: number;
  name: string;
  status: string;
  conclusion: string;
  durationMs?: number;
}

export interface LiveCiJob {
  id: number;
  name: string;
  shortName: string;
  platform?: PlatformId | 'prepare' | 'publish' | 'other';
  status: string;
  conclusion: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  url?: string;
  completedSteps: number;
  totalSteps: number;
  activeStepName?: string;
  failedStepName?: string;
  steps: LiveCiStep[];
}

export interface LiveCiSnapshot {
  available: boolean;
  reason?: string;
  repo?: string;
  workflowRunId?: number;
  displayTitle?: string;
  status?: string;
  conclusion?: string;
  url?: string;
  createdAt?: string;
  updatedAt?: string;
  fetchedAt: string;
  jobs: LiveCiJob[];
}

export type CiProbeFn = (
  run: ReleaseRun,
  project: ReleaseProjectConfig | undefined,
) => Promise<LiveCiSnapshot>;

export interface AgySidecarOptions {
  orchestrator?: ReleaseOrchestratorApi;
  port?: number;
  host?: string;
  uiToken?: string;
  silent?: boolean;
  ciProbe?: CiProbeFn;
}

export interface AgySidecarHandle {
  server: Server;
  port: number;
  url: string;
  close: () => Promise<void>;
}

function parseTimestampMs(iso?: string): number | undefined {
  if (!iso) {
    return undefined;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function computeDurationMs(startIso?: string, endIso?: string): number | undefined {
  const startMs = parseTimestampMs(startIso);
  if (startMs === undefined) {
    return undefined;
  }
  const endMs = parseTimestampMs(endIso) ?? Date.now();
  return Math.max(0, endMs - startMs);
}

export function computeRunProgress(
  run: ReleaseRun,
  project?: ReleaseProjectConfig,
  nowMs: number = Date.now(),
): {
  summary: RunProgressSummary;
  stageDetails: StageDetailProgress[];
  platformRows: PlatformDetailRow[];
} {
  const stageDetails: StageDetailProgress[] = STAGE_CATALOG.map((meta) => {
    const rec = run.stages?.[meta.id];
    const status: StageStatus = rec?.status ?? 'pending';
    const durationMs =
      rec?.startedAt !== undefined
        ? status === 'running'
          ? computeDurationMs(rec.startedAt, undefined)
          : rec.finishedAt
            ? computeDurationMs(rec.startedAt, rec.finishedAt)
            : undefined
        : undefined;
    return {
      id: meta.id,
      order: meta.order,
      label: meta.label,
      labelZh: meta.labelZh,
      status,
      isCurrent: run.currentStage === meta.id,
      startedAt: rec?.startedAt,
      finishedAt: rec?.finishedAt,
      durationMs,
      message: rec?.message,
      error: rec?.error,
      logs: Array.isArray(rec?.logs) ? [...rec.logs] : [],
    };
  });

  const totalStages = STAGE_CATALOG.length;
  const completedStages = stageDetails.filter(
    (s) => s.status === 'passed' || s.status === 'skipped',
  ).length;
  const hasRunningStage = stageDetails.some((s) => s.status === 'running');

  let percent: number;
  if (run.status === 'succeeded') {
    percent = 100;
  } else {
    const units = completedStages + (run.status === 'running' && hasRunningStage ? 0.5 : 0);
    const raw = Math.round((units / totalStages) * 100);
    percent = run.status === 'running' ? Math.min(95, raw) : raw;
  }

  const createdMs = parseTimestampMs(run.createdAt) ?? nowMs;
  const finishedMs = parseTimestampMs(run.finishedAt);
  const elapsedMs = Math.max(0, (finishedMs ?? nowMs) - createdMs);
  const updatedMs = parseTimestampMs(run.updatedAt) ?? createdMs;
  const isStale = run.status === 'running' && nowMs - updatedMs > STALE_RUN_THRESHOLD_MS;

  const activeMeta =
    STAGE_CATALOG.find((m) => m.id === run.currentStage) ??
    STAGE_CATALOG.find((m) => stageDetails.find((d) => d.id === m.id && d.status === 'running')) ??
    STAGE_CATALOG[0];

  const platformRows: PlatformDetailRow[] = SUPPORTED_PLATFORMS.map((platform) => {
    const artifact = run.platformArtifacts?.[platform];
    const selectedInRun = run.platforms.includes(platform);
    const enabled = project?.platforms?.[platform]?.enabled ?? selectedInRun;
    const defaultStatus: StageStatus = selectedInRun ? 'pending' : 'skipped';
    const status: StageStatus = artifact?.status ?? defaultStatus;
    const durationMs =
      artifact?.startedAt !== undefined
        ? computeDurationMs(artifact.startedAt, artifact.finishedAt)
        : undefined;
    return {
      platform,
      enabled,
      status,
      storeUploadStatus: artifact?.storeUploadStatus,
      files: Array.isArray(artifact?.files)
        ? artifact.files.map((f) => ({
            name: f.name,
            format: f.format,
            sha256: f.sha256,
            sizeBytes: f.sizeBytes,
          }))
        : [],
      error: artifact?.error,
      startedAt: artifact?.startedAt,
      finishedAt: artifact?.finishedAt,
      durationMs,
    };
  });

  return {
    summary: {
      completedStages,
      totalStages,
      percent,
      elapsedMs,
      isStale,
      activeStageLabel: activeMeta.label,
      activeStageLabelZh: activeMeta.labelZh,
    },
    stageDetails,
    platformRows,
  };
}

function cleanCiJobShortName(name: string): string {
  const firstLine = name.split(/\r?\n/)[0]?.trim() || name.trim() || 'job';
  return firstLine.length > 64 ? `${firstLine.slice(0, 61)}...` : firstLine;
}

function inferCiJobPlatform(name: string): LiveCiJob['platform'] {
  const firstLine = (name.split(/\r?\n/)[0] ?? name).toLowerCase();
  if (/\bios\b|iphoneos/.test(firstLine)) return 'ios';
  if (/\bmacos\b/.test(firstLine)) return 'macos';
  if (/\bwindows\b/.test(firstLine)) return 'windows';
  if (/\blinux\b/.test(firstLine)) return 'linux';
  if (/\bandroid\b/.test(firstLine)) return 'android';
  if (/\bprepare\b/.test(firstLine)) return 'prepare';
  if (/\bpublish\b|\bsync-release-matrix\b|^release$/.test(firstLine)) return 'publish';
  return 'other';
}

interface GhStepPayload {
  number?: number;
  name?: string;
  status?: string;
  conclusion?: string;
  startedAt?: string;
  completedAt?: string;
}

interface GhJobPayload {
  databaseId?: number;
  name?: string;
  status?: string;
  conclusion?: string;
  startedAt?: string;
  completedAt?: string;
  url?: string;
  steps?: GhStepPayload[];
}

interface GhRunViewPayload {
  databaseId?: number;
  displayTitle?: string;
  status?: string;
  conclusion?: string;
  url?: string;
  createdAt?: string;
  updatedAt?: string;
  jobs?: GhJobPayload[];
}

export function createCachedGitHubCiProbe(): CiProbeFn {
  const cache = new Map<string, { expiresAt: number; snapshot: LiveCiSnapshot }>();

  return async (run: ReleaseRun, project: ReleaseProjectConfig | undefined): Promise<LiveCiSnapshot> => {
    const fetchedAt = new Date().toISOString();
    if (run.dryRun) {
      return { available: false, reason: 'dry-run mode', fetchedAt, jobs: [] };
    }
    if (run.backend !== 'github-actions') {
      return { available: false, reason: 'non-github-actions backend', fetchedAt, jobs: [] };
    }
    const repo = project?.appRepo?.trim();
    if (!repo) {
      return { available: false, reason: 'missing project appRepo', fetchedAt, jobs: [] };
    }

    const cached = cache.get(run.runId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.snapshot;
    }

    try {
      let workflowRunId: number | undefined;
      const urlMatch = run.workflowRunUrl?.match(/\/actions\/runs\/(\d+)/);
      if (urlMatch) {
        workflowRunId = Number(urlMatch[1]);
      }

      if (!workflowRunId) {
        const { stdout: listOut } = await execFileAsync(
          'gh',
          [
            'run',
            'list',
            '--repo',
            repo,
            '--branch',
            run.tag,
            '--limit',
            '3',
            '--json',
            'databaseId,displayTitle,status,conclusion,url,createdAt,updatedAt',
          ],
          { timeout: GH_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
        );
        const listRuns = JSON.parse(listOut || '[]') as Array<{ databaseId?: number }>;
        if (Array.isArray(listRuns) && listRuns.length > 0 && typeof listRuns[0]?.databaseId === 'number') {
          workflowRunId = listRuns[0].databaseId;
        }
      }

      if (!workflowRunId) {
        const emptySnap: LiveCiSnapshot = {
          available: false,
          reason: `No GitHub Actions run found for ${repo} @ ${run.tag}`,
          repo,
          fetchedAt,
          jobs: [],
        };
        cache.set(run.runId, { expiresAt: Date.now() + CI_CACHE_TTL_MS, snapshot: emptySnap });
        return emptySnap;
      }

      const { stdout: viewOut } = await execFileAsync(
        'gh',
        [
          'run',
          'view',
          String(workflowRunId),
          '--repo',
          repo,
          '--json',
          'databaseId,displayTitle,status,conclusion,url,createdAt,updatedAt,jobs',
        ],
        { timeout: GH_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      );

      const raw = JSON.parse(viewOut || '{}') as GhRunViewPayload;
      const jobs: LiveCiJob[] = (raw.jobs ?? []).map((j) => {
        const jobName = String(j.name ?? 'job');
        const steps: LiveCiStep[] = (j.steps ?? []).map((s, idx) => ({
          number: typeof s.number === 'number' ? s.number : idx + 1,
          name: String(s.name ?? `Step ${idx + 1}`),
          status: String(s.status ?? 'pending'),
          conclusion: String(s.conclusion ?? ''),
          durationMs: computeDurationMs(s.startedAt, s.completedAt),
        }));
        const completedSteps = steps.filter((s) => s.status === 'completed').length;
        const activeStep = steps.find((s) => s.status === 'in_progress');
        const failedStep = steps.find((s) => s.conclusion === 'failure' || s.conclusion === 'cancelled');
        return {
          id: typeof j.databaseId === 'number' ? j.databaseId : 0,
          name: jobName,
          shortName: cleanCiJobShortName(jobName),
          platform: inferCiJobPlatform(jobName),
          status: String(j.status ?? 'unknown'),
          conclusion: String(j.conclusion ?? ''),
          startedAt: j.startedAt,
          completedAt: j.completedAt,
          durationMs: computeDurationMs(j.startedAt, j.completedAt),
          url: j.url,
          completedSteps,
          totalSteps: steps.length,
          activeStepName: activeStep?.name,
          failedStepName: failedStep?.name,
          steps,
        };
      });

      const snapshot: LiveCiSnapshot = {
        available: true,
        repo,
        workflowRunId: raw.databaseId ?? workflowRunId,
        displayTitle: raw.displayTitle,
        status: raw.status,
        conclusion: raw.conclusion,
        url: raw.url,
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
        fetchedAt,
        jobs,
      };
      cache.set(run.runId, { expiresAt: Date.now() + CI_CACHE_TTL_MS, snapshot });
      return snapshot;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failSnap: LiveCiSnapshot = {
        available: false,
        reason: redactSecrets(msg),
        repo,
        fetchedAt,
        jobs: [],
      };
      cache.set(run.runId, { expiresAt: Date.now() + CI_CACHE_TTL_MS, snapshot: failSnap });
      return failSnap;
    }
  };
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const safePayload = redactObject(payload);
  const body = `${JSON.stringify(safePayload)}\n`;
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function isTokenValid(req: IncomingMessage, url: URL, expectedToken: string): boolean {
  if (!expectedToken) {
    return true;
  }
  const headerRaw = req.headers['x-sidecar-token'];
  const headerToken = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
  const queryToken = url.searchParams.get('token') ?? undefined;
  const candidate = (headerToken ?? queryToken ?? '').trim();
  if (!candidate) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  if (expectedBuf.length !== candidateBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, candidateBuf);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new SidecarHttpError(413, `Request body exceeds ${MAX_BODY_BYTES} bytes limit.`);
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) {
    return {};
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SidecarHttpError(400, 'Request JSON body must be an object.');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof SidecarHttpError) {
      throw err;
    }
    throw new SidecarHttpError(400, 'Invalid JSON request body.');
  }
}

class SidecarHttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function parsePlatformsInput(value: unknown): PlatformId[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const rawList = Array.isArray(value)
    ? value.map((item) => String(item).trim().toLowerCase()).filter(Boolean)
    : typeof value === 'string'
      ? value
          .split(',')
          .map((item) => item.trim().toLowerCase())
          .filter(Boolean)
      : null;

  if (!rawList) {
    throw new SidecarHttpError(400, 'platforms must be an array or comma-separated string.');
  }
  if (rawList.length === 0) {
    return [...SUPPORTED_PLATFORMS];
  }

  const out: PlatformId[] = [];
  const seen = new Set<PlatformId>();
  for (const token of rawList) {
    if (EXCLUDED_HARMONY_ALIASES.has(token)) {
      throw new SidecarHttpError(
        400,
        `Unsupported platform "${token}": HarmonyOS / OpenHarmony is explicitly excluded.`,
      );
    }
    if (!(SUPPORTED_PLATFORMS as readonly string[]).includes(token)) {
      throw new SidecarHttpError(
        400,
        `Unsupported platform "${token}". Allowed: ${SUPPORTED_PLATFORMS.join(', ')}.`,
      );
    }
    const platform = token as PlatformId;
    if (!seen.has(platform)) {
      seen.add(platform);
      out.push(platform);
    }
  }
  return out;
}

function parseSinglePlatform(value: unknown, fallback: PlatformId = 'windows'): PlatformId {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const token = String(value).trim().toLowerCase();
  if (EXCLUDED_HARMONY_ALIASES.has(token)) {
    throw new SidecarHttpError(
      400,
      `Unsupported platform "${token}": HarmonyOS / OpenHarmony is explicitly excluded.`,
    );
  }
  if (!(SUPPORTED_PLATFORMS as readonly string[]).includes(token)) {
    throw new SidecarHttpError(
      400,
      `Unsupported platform "${token}". Allowed: ${SUPPORTED_PLATFORMS.join(', ')}.`,
    );
  }
  return token as PlatformId;
}

function parseOptionalStage(value: unknown): StageId | undefined {
  if (value === undefined || value === null || String(value).trim() === '') {
    return undefined;
  }
  const stage = String(value).trim();
  if (!(RELEASE_STAGES as readonly string[]).includes(stage)) {
    throw new SidecarHttpError(
      400,
      `Invalid stage "${stage}". Allowed: ${RELEASE_STAGES.join(', ')}.`,
    );
  }
  return stage as StageId;
}

function buildSidecarHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Release Ops — DSH Release Orchestrator</title>
<style>
  :root {
    --bg: #f8fafc; --panel: #f1f5f9; --card: #ffffff; --border: #e2e8f0;
    --text: #0f172a; --muted: #64748b; --primary: #0284c7; --primary-fg: #ffffff;
    --ok-bg: #dcfce7; --ok-fg: #166534; --warn-bg: #fef3c7; --warn-fg: #92400e;
    --err-bg: #fee2e2; --err-fg: #991b1b; --badge-bg: #e0f2fe; --badge-fg: #075985;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f172a; --panel: #162033; --card: #1e293b; --border: #334155;
      --text: #f1f5f9; --muted: #94a3b8; --primary: #38bdf8; --primary-fg: #082f49;
      --ok-bg: #064e3b; --ok-fg: #6ee7b7; --warn-bg: #451a03; --warn-fg: #fcd34d;
      --err-bg: #450a0a; --err-fg: #fca5a5; --badge-bg: #0c4a6e; --badge-fg: #7dd3fc;
    }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--text);
    font: 12.5px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
  }
  body { display: flex; flex-direction: column; overflow: hidden; }
  a { color: var(--primary); text-decoration: none; }
  a:hover { text-decoration: underline; }
  .hd {
    padding: 8px 12px; border-bottom: 1px solid var(--border); background: var(--panel);
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-shrink: 0;
  }
  .hd-title { font-weight: 700; font-size: 13px; display: flex; align-items: center; gap: 6px; }
  .hd-actions { display: flex; gap: 6px; align-items: center; flex-shrink: 0; }
  .platforms-bar {
    display: flex; gap: 4px; padding: 6px 12px; border-bottom: 1px solid var(--border);
    background: var(--bg); flex-wrap: wrap; align-items: center; justify-content: space-between; flex-shrink: 0;
  }
  .pill {
    font-size: 10.5px; padding: 1px 7px; border-radius: 999px; font-weight: 600;
    background: var(--badge-bg); color: var(--badge-fg); display: inline-flex; align-items: center; gap: 4px;
  }
  .pill.ok { background: var(--ok-bg); color: var(--ok-fg); }
  .pill.warn { background: var(--warn-bg); color: var(--warn-fg); }
  .pill.err { background: var(--err-bg); color: var(--err-fg); }
  .pill.muted { background: var(--panel); color: var(--muted); border: 1px solid var(--border); }
  .tabs { display: flex; border-bottom: 1px solid var(--border); background: var(--bg); flex-shrink: 0; }
  .tab {
    flex: 1; text-align: center; padding: 8px 4px; cursor: pointer; font-weight: 600;
    color: var(--muted); border: 0; border-bottom: 2px solid transparent; background: none; font-size: 12px;
  }
  .tab.active { color: var(--text); border-bottom-color: var(--primary); }
  .status-line {
    padding: 5px 12px; font-size: 11.5px; color: var(--muted); border-bottom: 1px solid var(--border);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex-shrink: 0;
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .status-line.ok { color: var(--ok-fg); }
  .status-line.err { color: var(--err-fg); }
  .main { flex: 1; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 10px; }
  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 10px;
    display: flex; flex-direction: column; gap: 8px;
  }
  .card-hd { font-weight: 600; font-size: 12.5px; display: flex; justify-content: space-between; align-items: center; gap: 6px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 6px; }
  .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .lbl { font-size: 11px; color: var(--muted); display: block; margin-bottom: 2px; }
  input[type=text], input[type=number], select {
    width: 100%; height: 28px; padding: 0 8px; border-radius: 6px;
    border: 1px solid var(--border); background: var(--bg); color: var(--text); font: inherit;
  }
  button {
    height: 26px; padding: 0 9px; border-radius: 6px; border: 1px solid var(--border);
    background: var(--panel); color: var(--text); font: inherit; font-size: 11.5px; font-weight: 500; cursor: pointer;
  }
  button:hover { filter: brightness(0.97); }
  button.primary { background: var(--primary); border-color: var(--primary); color: var(--primary-fg); font-weight: 600; }
  button.danger { background: var(--err-bg); border-color: transparent; color: var(--err-fg); }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  .chk-row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; font-size: 11.5px; }
  .chk-row label { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
  .run-card {
    border: 1px solid var(--border); border-radius: 8px; padding: 9px 10px;
    background: var(--bg); display: flex; flex-direction: column; gap: 6px;
    transition: border-color 0.15s ease;
  }
  .run-card:hover { border-color: var(--primary); }
  .run-clickable { cursor: pointer; }
  .prog-row { display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--muted); }
  .prog-track {
    flex: 1; height: 6px; border-radius: 999px; background: var(--border); overflow: hidden; min-width: 60px;
  }
  .prog-fill {
    height: 100%; border-radius: 999px; background: var(--primary); transition: width 0.25s ease;
  }
  .prog-fill.ok { background: #16a34a; }
  .prog-fill.err { background: #dc2626; }
  .prog-fill.running {
    background: linear-gradient(90deg, #0284c7, #38bdf8, #0284c7);
    background-size: 200% 100%;
    animation: progMove 1.4s linear infinite;
  }
  @keyframes progMove {
    0% { background-position: 0% 0%; }
    100% { background-position: 200% 0%; }
  }
  .live-dot {
    width: 7px; height: 7px; border-radius: 999px; background: #f59e0b; display: inline-block;
    animation: pulseDot 1.3s ease-in-out infinite;
  }
  @keyframes pulseDot {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.4; transform: scale(0.85); }
  }
  .stages { display: flex; gap: 4px; flex-wrap: wrap; }
  .stage-tag {
    font-size: 10.5px; padding: 2px 6px; border-radius: 5px; border: 1px solid var(--border);
    color: var(--muted); background: var(--card); cursor: pointer; user-select: none;
  }
  .stage-tag:hover { border-color: var(--primary); }
  .stage-tag.passed, .stage-tag.succeeded { background: var(--ok-bg); color: var(--ok-fg); border-color: transparent; }
  .stage-tag.failed { background: var(--err-bg); color: var(--err-fg); border-color: transparent; }
  .stage-tag.running { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; font-weight: 600; }
  .stage-tag.skipped { border-style: dashed; opacity: 0.75; }
  .plat-mini { display: flex; gap: 4px; flex-wrap: wrap; }
  .plat-chip {
    font-size: 10px; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--border); color: var(--muted);
  }
  .plat-chip.passed { background: var(--ok-bg); color: var(--ok-fg); border-color: transparent; }
  .plat-chip.failed { background: var(--err-bg); color: var(--err-fg); border-color: transparent; }
  .plat-chip.running { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; }
  .detail-nav {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 8px 10px; border-radius: 8px; background: var(--panel); border: 1px solid var(--border);
    position: sticky; top: 0; z-index: 5;
  }
  .stage-item {
    border: 1px solid var(--border); border-radius: 7px; background: var(--bg); overflow: hidden;
  }
  .stage-hd {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding: 7px 9px; cursor: pointer; user-select: none;
  }
  .stage-hd:hover { background: var(--panel); }
  .stage-body {
    border-top: 1px solid var(--border); padding: 8px 9px; background: var(--card);
    display: flex; flex-direction: column; gap: 6px;
  }
  .ci-job {
    border: 1px solid var(--border); border-radius: 7px; background: var(--bg); overflow: hidden;
  }
  .ci-job-hd {
    display: flex; flex-direction: column; gap: 4px; padding: 7px 9px; cursor: pointer; user-select: none;
  }
  .ci-job-hd:hover { background: var(--panel); }
  .ci-steps {
    border-top: 1px solid var(--border); padding: 6px 9px; background: var(--card);
    display: flex; flex-direction: column; gap: 3px; font-size: 11px;
  }
  .ci-step-row { display: flex; justify-content: space-between; gap: 8px; align-items: center; }
  .alert-err {
    padding: 7px 9px; border-radius: 6px; background: var(--err-bg); color: var(--err-fg);
    font-size: 11.5px; word-break: break-word;
  }
  pre {
    margin: 0; padding: 8px; border-radius: 6px; background: var(--panel); border: 1px solid var(--border);
    max-height: 220px; overflow: auto; white-space: pre-wrap; word-break: break-word;
    font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
  th, td { text-align: left; padding: 5px 6px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; }
  .empty { color: var(--muted); text-align: center; padding: 14px 6px; font-size: 12px; }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div class="hd">
    <div class="hd-title">Release Ops <span class="pill">AGY Sidecar</span></div>
    <div class="hd-actions">
      <button onclick="initXConnect()">Init XConnect</button>
      <button onclick="refreshCurrent()">刷新</button>
    </div>
  </div>
  <div class="platforms-bar" id="platforms-bar">
    <div class="row" style="gap:4px;">
      <span class="pill">macos</span>
      <span class="pill">windows</span>
      <span class="pill">linux</span>
      <span class="pill">ios</span>
      <span class="pill">android</span>
      <span class="pill warn">HarmonyOS Excluded</span>
    </div>
    <label style="font-size:11px;display:inline-flex;align-items:center;gap:4px;cursor:pointer;color:var(--muted);">
      <input type="checkbox" id="autopoll-check" checked onchange="syncPollTimer()"> 自动轮询 5s
    </label>
  </div>
  <div class="tabs" id="main-tabs">
    <button class="tab active" id="tab-releases" onclick="setTab('releases')">发版 / Runs</button>
    <button class="tab" id="tab-preflight" onclick="setTab('preflight')">预检与守卫</button>
    <button class="tab" id="tab-ledger" onclick="setTab('ledger')">账本 / Ledger</button>
  </div>
  <div class="status-line" id="status-line"><span>正在加载状态...</span></div>

  <div class="main">
    <div id="view-releases" style="display:flex;flex-direction:column;gap:10px;">
      <div class="card">
        <div class="card-hd"><span>启动五端发版 (7-Stage Orchestrator)</span></div>
        <div class="grid">
          <div>
            <span class="lbl">项目 (Project)</span>
            <select id="project-select"></select>
          </div>
          <div>
            <span class="lbl">Tag</span>
            <input type="text" id="tag-input" value="v1.1.5-28" placeholder="v1.1.5-28">
          </div>
          <div>
            <span class="lbl">Version</span>
            <input type="text" id="version-input" value="1.1.5" placeholder="1.1.5">
          </div>
          <div>
            <span class="lbl">Build #</span>
            <input type="number" id="build-input" value="28" min="1">
          </div>
        </div>
        <div class="chk-row" id="platform-checks">
          <label><input type="checkbox" value="macos" checked> macos</label>
          <label><input type="checkbox" value="windows" checked> windows</label>
          <label><input type="checkbox" value="linux" checked> linux</label>
          <label><input type="checkbox" value="ios" checked> ios</label>
          <label><input type="checkbox" value="android" checked> android</label>
        </div>
        <div class="row" style="justify-content:space-between;">
          <div class="chk-row">
            <label><input type="checkbox" id="dryrun-check" checked> dryRun (推荐先预演)</label>
            <label><input type="checkbox" id="human-check"> humanApproved</label>
          </div>
          <div class="row">
            <button onclick="runPreflight()">先跑预检</button>
            <button class="primary" onclick="startRun()">Start Run</button>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-hd">
          <span>发版记录 / 点击任意卡片下钻进度</span>
          <span id="runs-count" class="pill">0</span>
        </div>
        <div id="runs-list" style="display:flex;flex-direction:column;gap:8px;"><div class="empty">暂无运行记录</div></div>
      </div>

      <div class="card hidden" id="drawer-card">
        <div class="card-hd">
          <span id="drawer-title">输出预览</span>
          <div class="row">
            <button onclick="copyDrawer('drawer-body')">复制</button>
            <button onclick="closeDrawer('drawer-card')">关闭</button>
          </div>
        </div>
        <pre id="drawer-body"></pre>
      </div>
    </div>

    <div id="view-run-detail" class="hidden" style="display:flex;flex-direction:column;gap:10px;">
      <div class="detail-nav">
        <div class="row">
          <button onclick="closeRunDetail()">← 返回列表</button>
          <strong id="detail-title">-</strong>
          <span id="detail-status-pill" class="pill">-</span>
        </div>
        <button onclick="refreshRunDetail(true)">刷新实时进度</button>
      </div>

      <div class="card" id="detail-summary-card"></div>

      <div class="card" id="detail-ci-card">
        <div class="card-hd">
          <span>实时 GitHub Actions CI 下钻</span>
          <button onclick="refreshRunDetail(true)">刷新 CI</button>
        </div>
        <div id="detail-ci-body"><div class="empty">加载中...</div></div>
      </div>

      <div class="card">
        <div class="card-hd"><span>7 阶段执行时间线与日志 (点击展开日志)</span></div>
        <div id="detail-stages-list" style="display:flex;flex-direction:column;gap:6px;"></div>
      </div>

      <div class="card">
        <div class="card-hd"><span>五端构建产物与商店上传状态</span></div>
        <div id="detail-platforms-table"></div>
      </div>

      <div class="card hidden" id="detail-drawer-card">
        <div class="card-hd">
          <span id="detail-drawer-title">输出预览</span>
          <div class="row">
            <button onclick="copyDrawer('detail-drawer-body')">复制</button>
            <button onclick="closeDrawer('detail-drawer-card')">关闭</button>
          </div>
        </div>
        <pre id="detail-drawer-body"></pre>
      </div>
    </div>

    <div id="view-preflight" class="hidden" style="display:flex;flex-direction:column;gap:10px;">
      <div class="card">
        <div class="card-hd"><span>非明文凭据就绪度 (Zero-Secret Readiness)</span></div>
        <div id="cred-matrix"><div class="empty">加载中...</div></div>
      </div>

      <div class="card">
        <div class="card-hd"><span>预检结果 (Preflight Checks)</span><button onclick="runPreflight()">运行预检</button></div>
        <div id="preflight-result"><div class="empty">点击「运行预检」检查 Clean Tree、账本唯一性、Upload Key 与系统权限清单</div></div>
      </div>

      <div class="card">
        <div class="card-hd"><span>远程设备 VPN 守卫 (Device Guard)</span></div>
        <div class="grid">
          <div>
            <span class="lbl">目标平台</span>
            <select id="guard-platform">
              <option value="windows">windows</option>
              <option value="macos">macos</option>
              <option value="linux">linux</option>
            </select>
          </div>
          <div>
            <span class="lbl">动态 SSH 主机 / IP (可选)</span>
            <input type="text" id="guard-ssh" placeholder="user@host 或动态 IP">
          </div>
        </div>
        <div class="row" style="justify-content:space-between;">
          <label style="font-size:11.5px;display:inline-flex;align-items:center;gap:4px;">
            <input type="checkbox" id="guard-dryrun" checked> dryRun
          </label>
          <button onclick="runDeviceGuard()">检查在线进程 / VPN</button>
        </div>
        <div id="guard-result"></div>
      </div>

      <div class="card">
        <div class="card-hd"><span>ACP 无头编码 Agent 路由 (ACP Readiness)</span></div>
        <div id="acp-table"><div class="empty">加载中...</div></div>
      </div>
    </div>

    <div id="view-ledger" class="hidden" style="display:flex;flex-direction:column;gap:10px;">
      <div class="card">
        <div class="card-hd"><span>不可变发版账本 (ledger.json)</span><span id="ledger-count" class="pill">0</span></div>
        <div id="ledger-table"><div class="empty">暂无账本记录</div></div>
      </div>
    </div>
  </div>

<script>
const params = new URLSearchParams(window.location.search);
const sidecarToken = params.get('token') || '';
let cachedState = null;
let activeTab = 'releases';
let selectedRunId = null;
let currentDetail = null;
const expandedStages = new Set();
const expandedCiJobs = new Set();
let pollTimer = null;

function setStatus(msg, kind) {
  const el = document.getElementById('status-line');
  el.textContent = msg;
  el.className = 'status-line' + (kind ? ' ' + kind : '');
}

function setTab(name) {
  activeTab = name;
  selectedRunId = null;
  document.getElementById('view-run-detail').classList.add('hidden');
  for (const id of ['releases', 'preflight', 'ledger']) {
    document.getElementById('tab-' + id).classList.toggle('active', id === name);
    document.getElementById('view-' + id).classList.toggle('hidden', id !== name);
  }
  syncPollTimer();
}

async function apiFetch(path, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (sidecarToken) {
    headers['x-sidecar-token'] = sidecarToken;
  }
  if (opts.body && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || ('HTTP ' + res.status));
  }
  return data;
}

function selectedPlatforms() {
  const boxes = document.querySelectorAll('#platform-checks input[type=checkbox]:checked');
  return Array.from(boxes).map((b) => b.value);
}

function formPayload() {
  return {
    projectId: document.getElementById('project-select').value || 'xconnect-app',
    tag: document.getElementById('tag-input').value.trim(),
    version: document.getElementById('version-input').value.trim(),
    buildNumber: Number(document.getElementById('build-input').value || 0),
    platforms: selectedPlatforms(),
    dryRun: document.getElementById('dryrun-check').checked,
    humanApproved: document.getElementById('human-check').checked,
  };
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtDuration(ms) {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return '-';
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return totalSec + 's';
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min + 'm ' + sec + 's';
}

function fmtBytes(bytes) {
  if (!bytes || !Number.isFinite(bytes)) return '';
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

function statusPillClass(status) {
  if (status === 'succeeded' || status === 'passed' || status === 'success') return 'ok';
  if (status === 'failed' || status === 'failure' || status === 'timed_out') return 'err';
  if (status === 'running' || status === 'in_progress' || status === 'queued') return 'warn';
  return 'muted';
}

function stageIcon(status) {
  if (status === 'passed' || status === 'succeeded') return '✓';
  if (status === 'failed') return '✕';
  if (status === 'running') return '●';
  if (status === 'skipped') return '–';
  return '○';
}

function renderProjects(projects) {
  const sel = document.getElementById('project-select');
  const prev = sel.value;
  if (!projects || projects.length === 0) {
    sel.innerHTML = '<option value="xconnect-app">xconnect-app (点击 Init XConnect 创建)</option>';
    return;
  }
  sel.innerHTML = projects.map((p) => '<option value="' + esc(p.id) + '">' + esc(p.id) + ' (' + esc(p.name) + ')</option>').join('');
  if (prev && projects.some((p) => p.id === prev)) {
    sel.value = prev;
  }
}

function renderCredentials(creds) {
  if (!creds) return;
  const rows = [
    ['GitHub CLI (gh)', creds.githubCli],
    ...(creds.npmCli ? [['NPM Registry (npm)', creds.npmCli]] : []),
    ['HashiCorp Vault', creds.vaultToken],
    ['Apple Notary Keychain', creds.appleNotaryKeychain],
    ['Fastforge CLI', creds.fastforge],
    ['Fastlane CLI', creds.fastlane],
  ];
  document.getElementById('cred-matrix').innerHTML = '<table><thead><tr><th>检查项</th><th>状态</th><th>说明</th></tr></thead><tbody>' +
    rows.map(([label, item]) => '<tr><td>' + esc(label) + '</td><td><span class="pill ' + (item.ready ? 'ok' : 'warn') + '">' + (item.ready ? 'READY' : 'NOT READY') + '</span></td><td>' + esc(item.detail) + '</td></tr>').join('') +
    '</tbody></table>';
}

function renderRuns(runs) {
  document.getElementById('runs-count').textContent = String((runs || []).length);
  if (!runs || runs.length === 0) {
    document.getElementById('runs-list').innerHTML = '<div class="empty">暂无运行记录，请先选择参数并点击 Start Run</div>';
    return;
  }
  const catalog = (cachedState && cachedState.stageCatalog) || [];
  document.getElementById('runs-list').innerHTML = runs.map((r) => {
    const prog = r.progress || { completedStages: 0, totalStages: 7, percent: 0, elapsedMs: 0, isStale: false };
    const cls = statusPillClass(r.status);
    const fillCls = r.status === 'succeeded' ? 'ok' : r.status === 'failed' ? 'err' : r.status === 'running' ? 'running' : '';
    const stageBadges = (catalog.length ? catalog.map((c) => c.id) : Object.keys(r.stages || {})).map((st) => {
      const stStatus = r.stages && r.stages[st] ? r.stages[st].status : 'pending';
      return '<span class="stage-tag ' + esc(stStatus) + '" onclick="event.stopPropagation();openRunDetail(\\'' + esc(r.runId) + '\\', \\'' + esc(st) + '\\')">' + stageIcon(stStatus) + ' ' + esc(st) + '</span>';
    }).join('');
    const platMini = (r.platforms || []).map((p) => {
      const art = r.platformArtifacts && r.platformArtifacts[p];
      const pSt = art ? art.status : (r.status === 'running' && r.currentStage === 'build_and_sign' ? 'running' : 'pending');
      return '<span class="plat-chip ' + esc(pSt) + '">' + esc(p) + '</span>';
    }).join('');
    const canResume = r.status === 'failed' || prog.isStale;
    return '<div class="run-card">' +
      '<div class="run-clickable" onclick="openRunDetail(\\'' + esc(r.runId) + '\\')">' +
        '<div class="row" style="justify-content:space-between;">' +
          '<div class="row" style="gap:5px;">' +
            (r.status === 'running' ? '<span class="live-dot"></span>' : '') +
            '<strong>' + esc(r.tag) + '</strong>' +
            '<span style="color:var(--muted);">#' + esc(r.buildNumber) + ' · ' + esc(r.projectId) + (r.dryRun ? ' · dryRun' : '') + '</span>' +
          '</div>' +
          '<div class="row" style="gap:4px;">' +
            (prog.isStale ? '<span class="pill warn">心跳过期 · 可接管</span>' : '') +
            '<span class="pill ' + cls + '">' + esc(r.status) + '</span>' +
          '</div>' +
        '</div>' +
        '<div style="font-size:11px;color:var(--muted);margin:3px 0;">runId: <code>' + esc(r.runId) + '</code> · 阶段: ' + esc(prog.activeStageLabelZh || r.currentStage) + ' · 耗时 ' + fmtDuration(prog.elapsedMs) + '</div>' +
        '<div class="prog-row">' +
          '<div class="prog-track"><div class="prog-fill ' + fillCls + '" style="width:' + esc(prog.percent) + '%"></div></div>' +
          '<span><strong>' + esc(prog.percent) + '%</strong> (' + esc(prog.completedStages) + '/' + esc(prog.totalStages) + ')</span>' +
        '</div>' +
      '</div>' +
      '<div class="stages">' + stageBadges + '</div>' +
      '<div class="plat-mini">' + platMini + '</div>' +
      '<div class="row" style="margin-top:2px;">' +
        '<button class="primary" onclick="event.stopPropagation();openRunDetail(\\'' + esc(r.runId) + '\\')">详情 / 下钻 ▸</button>' +
        '<button onclick="event.stopPropagation();openReviewPack(\\'' + esc(r.runId) + '\\')">Review Pack</button>' +
        '<button onclick="event.stopPropagation();openAnnounce(\\'' + esc(r.runId) + '\\')">Announce</button>' +
        (canResume ? '<button onclick="event.stopPropagation();resumeRun(\\'' + esc(r.runId) + '\\')">' + (prog.isStale ? '接管恢复' : 'Resume') + '</button>' : '') +
        (r.status === 'running' || r.status === 'pending' ? '<button class="danger" onclick="event.stopPropagation();cancelRun(\\'' + esc(r.runId) + '\\')">Cancel</button>' : '') +
      '</div>' +
    '</div>';
  }).join('');
}

async function openRunDetail(runId, focusStageId) {
  selectedRunId = runId;
  if (focusStageId) {
    expandedStages.add(focusStageId);
  }
  for (const id of ['releases', 'preflight', 'ledger']) {
    document.getElementById('view-' + id).classList.add('hidden');
  }
  document.getElementById('view-run-detail').classList.remove('hidden');
  await refreshRunDetail(true);
  syncPollTimer();
}

function closeRunDetail() {
  selectedRunId = null;
  currentDetail = null;
  document.getElementById('view-run-detail').classList.add('hidden');
  document.getElementById('view-' + activeTab).classList.remove('hidden');
  syncPollTimer();
}

async function refreshRunDetail(withLiveCi) {
  if (!selectedRunId) return;
  try {
    const query = withLiveCi ? '' : '?live=0';
    const detail = await apiFetch('/api/runs/' + encodeURIComponent(selectedRunId) + query);
    currentDetail = detail;
    renderRunDetail(detail);
    const p = detail.progress || {};
    setStatus('下钻: ' + detail.run.tag + ' (' + (p.percent ?? 0) + '% · ' + (p.activeStageLabelZh || detail.run.currentStage) + ')', statusPillClass(detail.run.status) === 'err' ? 'err' : 'ok');
  } catch (err) {
    setStatus('加载运行详情失败: ' + err.message, 'err');
  }
}

function toggleStageExpand(stageId) {
  if (expandedStages.has(stageId)) {
    expandedStages.delete(stageId);
  } else {
    expandedStages.add(stageId);
  }
  if (currentDetail) renderRunDetailStages(currentDetail.stageDetails || []);
}

function toggleCiJobExpand(jobKey) {
  if (expandedCiJobs.has(jobKey)) {
    expandedCiJobs.delete(jobKey);
  } else {
    expandedCiJobs.add(jobKey);
  }
  if (currentDetail) renderLiveCi(currentDetail.liveCi);
}

function renderRunDetail(detail) {
  const r = detail.run;
  const p = detail.progress || {};
  document.getElementById('detail-title').textContent = r.tag + ' #' + r.buildNumber;
  const pill = document.getElementById('detail-status-pill');
  pill.textContent = r.status;
  pill.className = 'pill ' + statusPillClass(r.status);

  const fillCls = r.status === 'succeeded' ? 'ok' : r.status === 'failed' ? 'err' : r.status === 'running' ? 'running' : '';
  const links = [];
  if (r.workflowRunUrl) links.push('<a href="' + esc(r.workflowRunUrl) + '" target="_blank" rel="noopener noreferrer">GitHub Actions ↗</a>');
  if (r.releaseUrl) links.push('<a href="' + esc(r.releaseUrl) + '" target="_blank" rel="noopener noreferrer">GitHub Release ↗</a>');
  if (r.distributionRunUrl) links.push('<a href="' + esc(r.distributionRunUrl) + '" target="_blank" rel="noopener noreferrer">Distribution CI ↗</a>');
  if (r.gitopsPrUrl) links.push('<a href="' + esc(r.gitopsPrUrl) + '" target="_blank" rel="noopener noreferrer">GitOps PR ↗</a>');

  const canResume = r.status === 'failed' || p.isStale;

  document.getElementById('detail-summary-card').innerHTML =
    '<div class="row" style="justify-content:space-between;">' +
      '<div><strong>' + esc(p.activeStageLabelZh || r.currentStage) + '</strong> <span style="color:var(--muted);">(' + esc(p.activeStageLabel || r.currentStage) + ')</span></div>' +
      (p.isStale ? '<span class="pill warn">心跳过期 · CLI已脱离</span>' : '') +
    '</div>' +
    '<div class="prog-row">' +
      '<div class="prog-track"><div class="prog-fill ' + fillCls + '" style="width:' + esc(p.percent ?? 0) + '%"></div></div>' +
      '<span><strong>' + esc(p.percent ?? 0) + '%</strong> (' + esc(p.completedStages ?? 0) + '/' + esc(p.totalStages ?? 7) + ' 阶段)</span>' +
    '</div>' +
    '<div style="font-size:11px;color:var(--muted);">' +
      'runId: <code>' + esc(r.runId) + '</code> · host: ' + esc(r.requestedByHost || '-') + ' · 耗时: ' + fmtDuration(p.elapsedMs) + ' · 更新于: ' + esc(r.updatedAt) +
    '</div>' +
    (r.lastError ? '<div class="alert-err"><strong>最近错误:</strong> ' + esc(r.lastError) + '</div>' : '') +
    (links.length ? '<div class="row" style="font-size:11.5px;">' + links.join(' · ') + '</div>' : '') +
    '<div class="row" style="margin-top:2px;">' +
      '<button onclick="openReviewPack(\\'' + esc(r.runId) + '\\', true)">Review Pack</button>' +
      '<button onclick="openAnnounce(\\'' + esc(r.runId) + '\\', true)">Announce</button>' +
      (canResume ? '<button class="primary" onclick="resumeRun(\\'' + esc(r.runId) + '\\')">' + (p.isStale ? '接管并继续同步' : 'Resume') + '</button>' : '') +
      (r.status === 'running' || r.status === 'pending' ? '<button class="danger" onclick="cancelRun(\\'' + esc(r.runId) + '\\')">Cancel</button>' : '') +
    '</div>';

  // Auto-expand active or failed stage on first open
  if (expandedStages.size === 0) {
    const interesting = (detail.stageDetails || []).find((s) => s.status === 'running' || s.status === 'failed') ||
      (detail.stageDetails || []).find((s) => s.isCurrent);
    if (interesting) expandedStages.add(interesting.id);
  }

  renderLiveCi(detail.liveCi);
  renderRunDetailStages(detail.stageDetails || []);
  renderRunDetailPlatforms(detail.platformRows || []);
}

function renderLiveCi(ci) {
  const el = document.getElementById('detail-ci-body');
  if (!ci) {
    el.innerHTML = '<div class="empty">未获取到 CI 状态</div>';
    return;
  }
  if (!ci.available) {
    el.innerHTML = '<div style="font-size:11.5px;color:var(--muted);">实时 CI 未启用或不可用: ' + esc(ci.reason || 'unavailable') + '</div>';
    return;
  }
  const ciCls = statusPillClass(ci.conclusion || ci.status);
  const header = '<div class="row" style="justify-content:space-between;margin-bottom:6px;">' +
    '<div style="font-size:11.5px;"><strong>' + esc(ci.displayTitle || 'GitHub Actions') + '</strong>' +
      (ci.url ? ' · <a href="' + esc(ci.url) + '" target="_blank" rel="noopener noreferrer">Run #' + esc(ci.workflowRunId) + ' ↗</a>' : '') +
    '</div>' +
    '<span class="pill ' + ciCls + '">' + esc(ci.conclusion || ci.status || 'unknown') + '</span>' +
  '</div>';

  if (!ci.jobs || ci.jobs.length === 0) {
    el.innerHTML = header + '<div class="empty">暂无 CI Job 记录</div>';
    return;
  }

  const jobsHtml = ci.jobs.map((job, idx) => {
    const jobKey = String(job.id || idx);
    const expanded = expandedCiJobs.has(jobKey);
    const jCls = statusPillClass(job.conclusion || job.status);
    const pct = job.totalSteps > 0 ? Math.round((job.completedSteps / job.totalSteps) * 100) : 0;
    const fillCls = jCls === 'ok' ? 'ok' : jCls === 'err' ? 'err' : jCls === 'warn' ? 'running' : '';
    const stepSummary = job.failedStepName
      ? ('失败步骤: ' + job.failedStepName)
      : job.activeStepName
        ? ('当前步骤: ' + job.activeStepName)
        : (job.completedSteps + '/' + job.totalSteps + ' steps');

    const stepsHtml = expanded
      ? '<div class="ci-steps">' + (job.steps || []).map((st) => {
          const sCls = statusPillClass(st.conclusion || st.status);
          return '<div class="ci-step-row">' +
            '<span><span class="pill ' + sCls + '" style="font-size:9.5px;padding:0 5px;">' + stageIcon(st.conclusion === 'success' ? 'passed' : st.conclusion === 'failure' ? 'failed' : st.status === 'in_progress' ? 'running' : 'pending') + '</span> #' + esc(st.number) + ' ' + esc(st.name) + '</span>' +
            '<span style="color:var(--muted);flex-shrink:0;">' + fmtDuration(st.durationMs) + '</span>' +
          '</div>';
        }).join('') + '</div>'
      : '';

    return '<div class="ci-job">' +
      '<div class="ci-job-hd" onclick="toggleCiJobExpand(\\'' + esc(jobKey) + '\\')">' +
        '<div class="row" style="justify-content:space-between;">' +
          '<div class="row" style="gap:5px;">' +
            '<span class="pill">' + esc(job.platform || 'job') + '</span>' +
            '<strong style="font-size:11.5px;">' + esc(job.shortName) + '</strong>' +
          '</div>' +
          '<span class="pill ' + jCls + '">' + esc(job.conclusion || job.status) + '</span>' +
        '</div>' +
        '<div class="prog-row">' +
          '<div class="prog-track"><div class="prog-fill ' + fillCls + '" style="width:' + esc(pct) + '%"></div></div>' +
          '<span>' + esc(stepSummary) + ' · ' + fmtDuration(job.durationMs) + ' ' + (expanded ? '▾' : '▸') + '</span>' +
        '</div>' +
      '</div>' +
      stepsHtml +
    '</div>';
  }).join('');

  el.innerHTML = header + '<div style="display:flex;flex-direction:column;gap:6px;">' + jobsHtml + '</div>';
}

function renderRunDetailStages(stageDetails) {
  document.getElementById('detail-stages-list').innerHTML = stageDetails.map((st) => {
    const expanded = expandedStages.has(st.id);
    const cls = statusPillClass(st.status);
    const logsText = (st.logs && st.logs.length) ? st.logs.join('\\n') : '(当前阶段暂无本地日志输出)';
    return '<div class="stage-item">' +
      '<div class="stage-hd" onclick="toggleStageExpand(\\'' + esc(st.id) + '\\')">' +
        '<div class="row" style="gap:6px;">' +
          '<span class="pill ' + cls + '">' + stageIcon(st.status) + ' ' + esc(st.order) + '</span>' +
          '<div><strong>' + esc(st.labelZh) + '</strong> <span style="color:var(--muted);font-size:11px;">' + esc(st.id) + '</span></div>' +
        '</div>' +
        '<div class="row" style="gap:5px;font-size:11px;color:var(--muted);">' +
          (st.durationMs !== undefined ? '<span>' + fmtDuration(st.durationMs) + '</span>' : '') +
          '<span class="pill muted">' + esc((st.logs || []).length) + ' 日志</span>' +
          '<span>' + (expanded ? '▾' : '▸') + '</span>' +
        '</div>' +
      '</div>' +
      (expanded
        ? '<div class="stage-body">' +
            (st.message ? '<div style="font-size:11.5px;">' + esc(st.message) + '</div>' : '') +
            (st.error ? '<div class="alert-err">' + esc(st.error) + '</div>' : '') +
            '<pre>' + esc(logsText) + '</pre>' +
          '</div>'
        : '') +
    '</div>';
  }).join('');
}

function renderRunDetailPlatforms(rows) {
  document.getElementById('detail-platforms-table').innerHTML =
    '<table><thead><tr><th>平台</th><th>构建状态</th><th>商店上传</th><th>产物文件</th></tr></thead><tbody>' +
    rows.map((row) => {
      const filesHtml = (row.files && row.files.length)
        ? row.files.map((f) => '<div><code>' + esc(f.name) + '</code> <span style="color:var(--muted);">(' + esc(f.format) + (f.sizeBytes ? ', ' + fmtBytes(f.sizeBytes) : '') + ')</span></div>').join('')
        : '<span style="color:var(--muted);">等待产出</span>';
      return '<tr>' +
        '<td><strong>' + esc(row.platform) + '</strong></td>' +
        '<td><span class="pill ' + statusPillClass(row.status) + '">' + esc(row.status) + '</span>' + (row.error ? '<div style="color:var(--err-fg);font-size:10.5px;">' + esc(row.error) + '</div>' : '') + '</td>' +
        '<td>' + (row.storeUploadStatus ? '<span class="pill ' + (row.storeUploadStatus === 'uploaded' ? 'ok' : 'muted') + '">' + esc(row.storeUploadStatus) + '</span>' : '-') + '</td>' +
        '<td>' + filesHtml + '</td>' +
      '</tr>';
    }).join('') +
    '</tbody></table>';
}

function renderAcp(acp) {
  if (!acp) return;
  const available = new Set(acp.availableEngines || []);
  const entries = Object.entries(acp.modelMap || {});
  document.getElementById('acp-table').innerHTML = '<table><thead><tr><th>Engine</th><th>可用性</th><th>Model / Effort</th></tr></thead><tbody>' +
    entries.map(([k, spec]) => '<tr><td><code>' + esc(k) + '</code></td><td><span class="pill ' + (available.has(spec.engine) ? 'ok' : 'warn') + '">' + (available.has(spec.engine) ? 'INSTALLED' : 'MISSING') + '</span></td><td>' + esc(spec.model) + (spec.reasoningEffort ? ' (' + esc(spec.reasoningEffort) + ')' : '') + '</td></tr>').join('') +
    '</tbody></table>';
}

function renderLedger(ledger) {
  document.getElementById('ledger-count').textContent = String((ledger || []).length);
  if (!ledger || ledger.length === 0) {
    document.getElementById('ledger-table').innerHTML = '<div class="empty">暂无不可变发版账本记录</div>';
    return;
  }
  document.getElementById('ledger-table').innerHTML = '<table><thead><tr><th>项目</th><th>Tag</th><th>Build</th><th>状态</th><th>平台</th><th>时间</th></tr></thead><tbody>' +
    ledger.map((e) => '<tr><td>' + esc(e.projectId) + '</td><td><strong>' + esc(e.tag) + '</strong></td><td>#' + esc(e.buildNumber) + '</td><td><span class="pill ok">' + esc(e.status) + '</span></td><td>' + esc((e.platforms || []).join(', ')) + '</td><td>' + esc(e.publishedAt) + '</td></tr>').join('') +
    '</tbody></table>';
}

function shouldAutoPoll() {
  const chk = document.getElementById('autopoll-check');
  if (!chk || !chk.checked) return false;
  const runs = (cachedState && cachedState.runs) || [];
  if (runs.some((r) => r.status === 'running' || r.status === 'pending')) return true;
  if (selectedRunId && currentDetail) {
    if (currentDetail.run && (currentDetail.run.status === 'running' || currentDetail.run.status === 'pending')) return true;
    if (currentDetail.liveCi && (currentDetail.liveCi.status === 'in_progress' || currentDetail.liveCi.status === 'queued')) return true;
  }
  return false;
}

function syncPollTimer() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (shouldAutoPoll()) {
    pollTimer = setInterval(() => {
      void refreshCurrent(true);
    }, 5000);
  }
}

async function refreshCurrent(quiet) {
  if (selectedRunId) {
    await refreshRunDetail(true);
  } else {
    await loadState(quiet);
  }
}

async function loadState(quiet) {
  try {
    const state = await apiFetch('/api/state');
    cachedState = state;
    renderProjects(state.projects);
    renderCredentials(state.credentials);
    renderRuns(state.runs);
    renderAcp(state.acp);
    renderLedger(state.ledger);
    syncPollTimer();
    if (!selectedRunId) {
      const runningCnt = (state.runs || []).filter((r) => r.status === 'running').length;
      setStatus(
        '就绪 · 项目 ' + state.projects.length + ' · 运行记录 ' + state.runs.length +
        (runningCnt ? (' (' + runningCnt + ' 个进行中)') : '') + ' · 账本 ' + state.ledger.length,
        'ok',
      );
    }
  } catch (err) {
    if (!quiet) setStatus('加载状态失败: ' + err.message, 'err');
  }
}

async function initXConnect() {
  try {
    await apiFetch('/api/init-xconnect', { method: 'POST', body: '{}' });
    setStatus('已初始化默认 xconnect-app 5 端项目配置', 'ok');
    await loadState();
  } catch (err) {
    setStatus('初始化失败: ' + err.message, 'err');
  }
}

async function runPreflight() {
  try {
    setTab('preflight');
    const p = formPayload();
    const report = await apiFetch('/api/preflight', { method: 'POST', body: JSON.stringify(p) });
    document.getElementById('preflight-result').innerHTML =
      '<div style="margin-bottom:6px;"><span class="pill ' + (report.ok ? 'ok' : 'err') + '">' + (report.ok ? 'PREFLIGHT PASS' : 'PREFLIGHT BLOCKED') + '</span> ' + esc(report.tag) + ' (#' + esc(report.buildNumber) + ')</div>' +
      '<table><thead><tr><th>检查项</th><th>结果</th><th>详情</th></tr></thead><tbody>' +
      (report.checks || []).map((c) => '<tr><td>' + esc(c.title) + '</td><td><span class="pill ' + (c.passed ? 'ok' : 'err') + '">' + (c.passed ? 'OK' : 'FAIL') + '</span></td><td>' + esc(c.detail) + (c.remediation ? '<div style="color:var(--muted);">建议: ' + esc(c.remediation) + '</div>' : '') + '</td></tr>').join('') +
      '</tbody></table>';
    setStatus('预检完成: ' + (report.ok ? '通过' : '存在阻塞项'), report.ok ? 'ok' : 'err');
  } catch (err) {
    setStatus('预检失败: ' + err.message, 'err');
  }
}

async function startRun() {
  try {
    const p = formPayload();
    const run = await apiFetch('/api/runs', { method: 'POST', body: JSON.stringify(p) });
    setStatus('已启动发版 runId=' + run.runId + ' (' + run.status + ')', 'ok');
    await loadState();
    await openRunDetail(run.runId);
  } catch (err) {
    setStatus('启动失败: ' + err.message, 'err');
  }
}

async function resumeRun(runId) {
  try {
    const humanApproved = document.getElementById('human-check').checked;
    const run = await apiFetch('/api/runs/' + encodeURIComponent(runId) + '/resume', {
      method: 'POST',
      body: JSON.stringify({ humanApproved }),
    });
    setStatus('已恢复 runId=' + run.runId + ' (' + run.status + ')', 'ok');
    await loadState();
    if (selectedRunId === runId) {
      await refreshRunDetail(true);
    }
  } catch (err) {
    setStatus('恢复失败: ' + err.message, 'err');
  }
}

async function cancelRun(runId) {
  try {
    await apiFetch('/api/runs/' + encodeURIComponent(runId) + '/cancel', { method: 'POST', body: '{}' });
    setStatus('已取消 runId=' + runId, 'ok');
    await loadState();
    if (selectedRunId === runId) {
      await refreshRunDetail(false);
    }
  } catch (err) {
    setStatus('取消失败: ' + err.message, 'err');
  }
}

async function openReviewPack(runId, inDetail) {
  try {
    const pack = await apiFetch('/api/runs/' + encodeURIComponent(runId) + '/review-pack', { method: 'POST', body: '{}' });
    showDrawer(inDetail ? 'detail-drawer' : 'drawer', '3-Store Review Pack (' + runId + ')', pack.handoffMarkdown || JSON.stringify(pack, null, 2));
  } catch (err) {
    setStatus('生成 Review Pack 失败: ' + err.message, 'err');
  }
}

async function openAnnounce(runId, inDetail) {
  try {
    const draft = await apiFetch('/api/runs/' + encodeURIComponent(runId) + '/announce', { method: 'POST', body: '{}' });
    showDrawer(inDetail ? 'detail-drawer' : 'drawer', '双语公告草稿 (' + draft.tag + ')', '=== 中文 ===\\n' + draft.zh + '\\n\\n=== EN ===\\n' + draft.en);
  } catch (err) {
    setStatus('生成公告失败: ' + err.message, 'err');
  }
}

async function runDeviceGuard() {
  try {
    const projectId = document.getElementById('project-select').value || 'xconnect-app';
    const platform = document.getElementById('guard-platform').value;
    const sshTargetOverride = document.getElementById('guard-ssh').value.trim() || undefined;
    const dryRun = document.getElementById('guard-dryrun').checked;
    const guard = await apiFetch('/api/device-guard', {
      method: 'POST',
      body: JSON.stringify({ projectId, platform, sshTargetOverride, dryRun }),
    });
    document.getElementById('guard-result').innerHTML =
      '<div style="margin-top:6px;"><span class="pill ' + (guard.safeToInstall ? 'ok' : 'err') + '">' + (guard.safeToInstall ? 'SAFE TO INSTALL' : 'BLOCKED') + '</span> ' + esc(guard.message) + '</div>';
    setStatus('设备守卫检查完成: ' + (guard.safeToInstall ? '安全' : '检测到活跃 VPN/进程'), guard.safeToInstall ? 'ok' : 'err');
  } catch (err) {
    setStatus('设备守卫检查失败: ' + err.message, 'err');
  }
}

function showDrawer(prefix, title, body) {
  document.getElementById(prefix + '-title').textContent = title;
  document.getElementById(prefix + '-body').textContent = body;
  document.getElementById(prefix + '-card').classList.remove('hidden');
}

function closeDrawer(cardId) {
  document.getElementById(cardId).classList.add('hidden');
}

async function copyDrawer(bodyId) {
  const txt = document.getElementById(bodyId).textContent || '';
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(txt);
    setStatus('已复制到剪贴板', 'ok');
  }
}

loadState();
</script>
</body>
</html>
`;
}

export async function startAgySidecar(
  options: AgySidecarOptions = {},
): Promise<AgySidecarHandle> {
  const orchestrator = options.orchestrator ?? new ReleaseOrchestrator();
  const host = options.host ?? '127.0.0.1';
  const envPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ?? process.env.PORT ?? 0);
  const requestedPort =
    options.port !== undefined ? options.port : Number.isFinite(envPort) && envPort >= 0 ? envPort : 0;
  const uiToken = (options.uiToken ?? process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? '').trim();
  const ciProbe = options.ciProbe ?? createCachedGitHubCiProbe();

  const html = buildSidecarHtml();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${host}`);
      const method = (req.method ?? 'GET').toUpperCase();

      if (method !== 'GET' && !isTokenValid(req, url, uiToken)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized sidecar token' });
        return;
      }

      if (method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/health')) {
        sendJson(res, 200, {
          ok: true,
          service: 'dsh-release-orchestrator-sidecar',
          platforms: [...SUPPORTED_PLATFORMS],
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && url.pathname === '/api/state') {
        const [projects, credentials, runSummaries, ledger, acp] = await Promise.all([
          orchestrator.listProjects(),
          orchestrator.getCredentialReadiness(),
          orchestrator.listRuns(),
          orchestrator.listLedgerEntries(),
          orchestrator.getAcpStatus(),
        ]);
        const projectMap = new Map(projects.map((p) => [p.id, p]));
        const detailedRuns = await Promise.all(
          runSummaries.slice(0, 20).map(async (s) => {
            const fullRun = await orchestrator.getRun(s.runId);
            if (!fullRun) {
              return s;
            }
            const { summary } = computeRunProgress(fullRun, projectMap.get(fullRun.projectId));
            return { ...fullRun, progress: summary };
          }),
        );
        sendJson(res, 200, {
          ok: true,
          projects,
          credentials,
          runs: detailedRuns,
          ledger,
          acp,
          supportedPlatforms: [...SUPPORTED_PLATFORMS],
          stages: [...RELEASE_STAGES],
          stageCatalog: STAGE_CATALOG,
        });
        return;
      }

      const runDetailMatch = url.pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (method === 'GET' && runDetailMatch) {
        const runId = decodeURIComponent(runDetailMatch[1]);
        const run = await orchestrator.getRun(runId);
        if (!run) {
          sendJson(res, 404, { ok: false, error: `Release run "${runId}" not found.` });
          return;
        }
        const projects = await orchestrator.listProjects();
        const project = projects.find((p) => p.id === run.projectId);
        const { summary, stageDetails, platformRows } = computeRunProgress(run, project);

        let liveCi: LiveCiSnapshot;
        if (url.searchParams.get('live') === '0') {
          liveCi = {
            available: false,
            reason: 'skipped via ?live=0',
            fetchedAt: new Date().toISOString(),
            jobs: [],
          };
        } else {
          try {
            liveCi = await ciProbe(run, project);
          } catch (probeErr) {
            const errMsg = probeErr instanceof Error ? probeErr.message : String(probeErr);
            liveCi = {
              available: false,
              reason: redactSecrets(errMsg),
              fetchedAt: new Date().toISOString(),
              jobs: [],
            };
          }
        }

        sendJson(res, 200, {
          ok: true,
          run,
          project: project ?? null,
          progress: summary,
          stageDetails,
          platformRows,
          liveCi,
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/acp-status') {
        const acp = await orchestrator.getAcpStatus();
        sendJson(res, 200, acp);
        return;
      }

      if (method === 'GET' && url.pathname === '/api/ledger') {
        const projectId = url.searchParams.get('projectId') ?? undefined;
        const entries = await orchestrator.listLedgerEntries(projectId);
        sendJson(res, 200, entries);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/init-xconnect') {
        await readJsonBody(req);
        const project = await orchestrator.saveProject(createDefaultXConnectProject());
        sendJson(res, 200, { ok: true, project });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/preflight') {
        const body = await readJsonBody(req);
        const projectId = String(body.projectId ?? 'xconnect-app').trim() || 'xconnect-app';
        const tag = String(body.tag ?? '').trim();
        const version = String(body.version ?? '').trim();
        const buildNumber = Number(body.buildNumber);
        if (!tag || !version || !Number.isInteger(buildNumber) || buildNumber <= 0) {
          throw new SidecarHttpError(
            400,
            'preflight requires non-empty tag, version, and positive integer buildNumber.',
          );
        }
        const platforms = parsePlatformsInput(body.platforms);
        const report = await orchestrator.preflight({
          projectId,
          tag,
          version,
          buildNumber,
          platforms,
        });
        sendJson(res, 200, report);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/runs') {
        const body = await readJsonBody(req);
        const projectId = String(body.projectId ?? 'xconnect-app').trim() || 'xconnect-app';
        const tag = String(body.tag ?? '').trim();
        const version = String(body.version ?? '').trim();
        const buildNumber = Number(body.buildNumber);
        if (!tag || !version || !Number.isInteger(buildNumber) || buildNumber <= 0) {
          throw new SidecarHttpError(
            400,
            'startRun requires non-empty tag, version, and positive integer buildNumber.',
          );
        }
        const platforms = parsePlatformsInput(body.platforms);
        const run = await orchestrator.startRun({
          projectId,
          tag,
          version,
          buildNumber,
          platforms,
          dryRun: body.dryRun !== false,
          humanApproved: body.humanApproved === true,
          requestedByHost: 'agy',
        });
        sendJson(res, 200, run);
        return;
      }

      const runActionMatch = url.pathname.match(
        /^\/api\/runs\/([^/]+)\/(resume|cancel|review-pack|announce)$/,
      );
      if (method === 'POST' && runActionMatch) {
        const runId = decodeURIComponent(runActionMatch[1]);
        const action = runActionMatch[2];
        const body = await readJsonBody(req);

        if (action === 'resume') {
          const stage = parseOptionalStage(body.fromStage ?? body.stage);
          const platform =
            body.platform !== undefined && body.platform !== null && String(body.platform).trim() !== ''
              ? parseSinglePlatform(body.platform)
              : undefined;
          const resumed = await orchestrator.resumeRun(runId, {
            stage,
            platform,
            dryRun: typeof body.dryRun === 'boolean' ? body.dryRun : undefined,
            humanApproved: typeof body.humanApproved === 'boolean' ? body.humanApproved : undefined,
          });
          sendJson(res, 200, resumed);
          return;
        }
        if (action === 'cancel') {
          const canceled = await orchestrator.cancelRun(runId);
          sendJson(res, 200, canceled);
          return;
        }
        if (action === 'review-pack') {
          const pack = await orchestrator.generateReviewPack(runId);
          sendJson(res, 200, pack);
          return;
        }
        if (action === 'announce') {
          const draft = await orchestrator.generateAnnouncement(runId);
          sendJson(res, 200, draft);
          return;
        }
      }

      if (method === 'POST' && url.pathname === '/api/device-guard') {
        const body = await readJsonBody(req);
        const projectId = String(body.projectId ?? 'xconnect-app').trim() || 'xconnect-app';
        const platform = parseSinglePlatform(body.platform, 'windows');
        const sshTargetOverride =
          typeof body.sshTargetOverride === 'string' && body.sshTargetOverride.trim() !== ''
            ? body.sshTargetOverride.trim()
            : undefined;
        const guard = await orchestrator.checkDeviceInstallGuard({
          projectId,
          platform,
          sshTargetOverride,
          dryRun: body.dryRun === true,
        });
        sendJson(res, 200, guard);
        return;
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${method} ${url.pathname}` });
    } catch (err) {
      const status = err instanceof SidecarHttpError ? err.statusCode : 400;
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, status, { ok: false, error: redactSecrets(msg) });
    }
  });

  return new Promise<AgySidecarHandle>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', rejectPromise);
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
      if (!options.silent) {
        process.stdout.write(`[sidecar] listening on ${host}:${boundPort}\n`);
      }
      resolvePromise({
        server,
        port: boundPort,
        url: `http://${host}:${boundPort}`,
        close: () =>
          new Promise<void>((resolveClose, rejectClose) => {
            server.close((closeErr) => {
              if (closeErr) {
                rejectClose(closeErr);
              } else {
                resolveClose();
              }
            });
            server.closeAllConnections?.();
          }),
      });
    });
  });
}
