import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { URL } from 'node:url';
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
  StageId,
} from '@ai-workspace-lab/release-orchestrator-core';

const MAX_BODY_BYTES = 256 * 1024;
const EXCLUDED_HARMONY_ALIASES = new Set([
  'harmonyos',
  'harmony',
  'openharmony',
  'ohos',
  'hap',
]);

export interface AgySidecarOptions {
  orchestrator?: ReleaseOrchestratorApi;
  port?: number;
  host?: string;
  uiToken?: string;
  silent?: boolean;
}

export interface AgySidecarHandle {
  server: Server;
  port: number;
  url: string;
  close: () => Promise<void>;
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
  .hd {
    padding: 8px 12px; border-bottom: 1px solid var(--border); background: var(--panel);
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-shrink: 0;
  }
  .hd-title { font-weight: 700; font-size: 13px; display: flex; align-items: center; gap: 6px; }
  .hd-actions { display: flex; gap: 6px; flex-shrink: 0; }
  .platforms-bar {
    display: flex; gap: 4px; padding: 6px 12px; border-bottom: 1px solid var(--border);
    background: var(--bg); flex-wrap: wrap; flex-shrink: 0;
  }
  .pill {
    font-size: 10.5px; padding: 1px 7px; border-radius: 999px; font-weight: 600;
    background: var(--badge-bg); color: var(--badge-fg);
  }
  .pill.ok { background: var(--ok-bg); color: var(--ok-fg); }
  .pill.warn { background: var(--warn-bg); color: var(--warn-fg); }
  .pill.err { background: var(--err-bg); color: var(--err-fg); }
  .tabs { display: flex; border-bottom: 1px solid var(--border); background: var(--bg); flex-shrink: 0; }
  .tab {
    flex: 1; text-align: center; padding: 8px 4px; cursor: pointer; font-weight: 600;
    color: var(--muted); border: 0; border-bottom: 2px solid transparent; background: none; font-size: 12px;
  }
  .tab.active { color: var(--text); border-bottom-color: var(--primary); }
  .status-line {
    padding: 5px 12px; font-size: 11.5px; color: var(--muted); border-bottom: 1px solid var(--border);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex-shrink: 0;
  }
  .status-line.ok { color: var(--ok-fg); }
  .status-line.err { color: var(--err-fg); }
  .main { flex: 1; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 10px; }
  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 10px;
    display: flex; flex-direction: column; gap: 8px;
  }
  .card-hd { font-weight: 600; font-size: 12.5px; display: flex; justify-content: space-between; align-items: center; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 6px; }
  .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .lbl { font-size: 11px; color: var(--muted); display: block; margin-bottom: 2px; }
  input[type=text], input[type=number], select {
    width: 100%; height: 28px; padding: 0 8px; border-radius: 6px;
    border: 1px solid var(--border); background: var(--bg); color: var(--text); font: inherit;
  }
  button {
    height: 27px; padding: 0 10px; border-radius: 6px; border: 1px solid var(--border);
    background: var(--panel); color: var(--text); font: inherit; font-weight: 500; cursor: pointer;
  }
  button.primary { background: var(--primary); border-color: var(--primary); color: var(--primary-fg); font-weight: 600; }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  .chk-row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; font-size: 11.5px; }
  .chk-row label { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
  .stages { display: flex; gap: 3px; flex-wrap: wrap; }
  .stage-tag { font-size: 10px; padding: 2px 5px; border-radius: 4px; border: 1px solid var(--border); color: var(--muted); }
  .stage-tag.succeeded { background: var(--ok-bg); color: var(--ok-fg); border-color: transparent; }
  .stage-tag.failed { background: var(--err-bg); color: var(--err-fg); border-color: transparent; }
  .stage-tag.running { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; }
  pre {
    margin: 0; padding: 8px; border-radius: 6px; background: var(--panel); border: 1px solid var(--border);
    max-height: 220px; overflow: auto; white-space: pre-wrap; word-break: break-word;
    font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
  th, td { text-align: left; padding: 5px 6px; border-bottom: 1px solid var(--border); }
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
      <button onclick="loadState()">刷新</button>
    </div>
  </div>
  <div class="platforms-bar" id="platforms-bar">
    <span class="pill">macos</span>
    <span class="pill">windows</span>
    <span class="pill">linux</span>
    <span class="pill">ios</span>
    <span class="pill">android</span>
    <span class="pill warn">HarmonyOS Excluded</span>
  </div>
  <div class="tabs">
    <button class="tab active" id="tab-releases" onclick="setTab('releases')">发版 / Runs</button>
    <button class="tab" id="tab-preflight" onclick="setTab('preflight')">预检与守卫</button>
    <button class="tab" id="tab-ledger" onclick="setTab('ledger')">账本 / Ledger</button>
  </div>
  <div class="status-line" id="status-line">正在加载状态...</div>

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
            <input type="text" id="tag-input" value="v1.2.0" placeholder="v1.2.0">
          </div>
          <div>
            <span class="lbl">Version</span>
            <input type="text" id="version-input" value="1.2.0" placeholder="1.2.0">
          </div>
          <div>
            <span class="lbl">Build #</span>
            <input type="number" id="build-input" value="27" min="1">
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
        <div class="card-hd"><span>发版记录 / Active & Recent Runs</span><span id="runs-count" class="pill">0</span></div>
        <div id="runs-list"><div class="empty">暂无运行记录</div></div>
      </div>

      <div class="card hidden" id="drawer-card">
        <div class="card-hd">
          <span id="drawer-title">输出预览</span>
          <div class="row">
            <button onclick="copyDrawer()">复制</button>
            <button onclick="closeDrawer()">关闭</button>
          </div>
        </div>
        <pre id="drawer-body"></pre>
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

function setStatus(msg, kind) {
  const el = document.getElementById('status-line');
  el.textContent = msg;
  el.className = 'status-line' + (kind ? ' ' + kind : '');
}

function setTab(name) {
  for (const id of ['releases', 'preflight', 'ledger']) {
    document.getElementById('tab-' + id).classList.toggle('active', id === name);
    document.getElementById('view-' + id).classList.toggle('hidden', id !== name);
  }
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
  document.getElementById('runs-list').innerHTML = runs.map((r) => {
    const cls = r.status === 'succeeded' ? 'ok' : r.status === 'failed' ? 'err' : 'warn';
    const stageBadges = (cachedState && cachedState.stages || []).map((st) => {
      const stStatus = r.stages && r.stages[st] ? r.stages[st].status : 'pending';
      return '<span class="stage-tag ' + esc(stStatus) + '">' + esc(st) + '</span>';
    }).join('');
    return '<div style="border-top:1px solid var(--border);padding:8px 0;">' +
      '<div class="row" style="justify-content:space-between;">' +
        '<div><strong>' + esc(r.tag) + '</strong> <span style="color:var(--muted);">#' + esc(r.buildNumber) + ' · ' + esc(r.projectId) + (r.dryRun ? ' · dryRun' : '') + '</span></div>' +
        '<span class="pill ' + cls + '">' + esc(r.status) + '</span>' +
      '</div>' +
      '<div style="font-size:11px;color:var(--muted);margin:3px 0;">runId: <code>' + esc(r.runId) + '</code> · currentStage: ' + esc(r.currentStage) + '</div>' +
      '<div class="stages" style="margin:4px 0;">' + stageBadges + '</div>' +
      '<div class="row" style="margin-top:6px;">' +
        '<button onclick="openReviewPack(\\'' + esc(r.runId) + '\\')">Review Pack</button>' +
        '<button onclick="openAnnounce(\\'' + esc(r.runId) + '\\')">Announce</button>' +
        (r.status === 'failed' ? '<button class="primary" onclick="resumeRun(\\'' + esc(r.runId) + '\\')">Resume</button>' : '') +
        (r.status === 'running' || r.status === 'pending' ? '<button onclick="cancelRun(\\'' + esc(r.runId) + '\\')">Cancel</button>' : '') +
      '</div>' +
    '</div>';
  }).join('');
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

async function loadState() {
  try {
    const state = await apiFetch('/api/state');
    cachedState = state;
    renderProjects(state.projects);
    renderCredentials(state.credentials);
    renderRuns(state.runs);
    renderAcp(state.acp);
    renderLedger(state.ledger);
    setStatus('就绪 · 项目 ' + state.projects.length + ' 个 · 运行记录 ' + state.runs.length + ' 条 · 账本 ' + state.ledger.length + ' 条', 'ok');
  } catch (err) {
    setStatus('加载状态失败: ' + err.message, 'err');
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
    setTimeout(loadState, 800);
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
    setTimeout(loadState, 800);
  } catch (err) {
    setStatus('恢复失败: ' + err.message, 'err');
  }
}

async function cancelRun(runId) {
  try {
    await apiFetch('/api/runs/' + encodeURIComponent(runId) + '/cancel', { method: 'POST', body: '{}' });
    setStatus('已取消 runId=' + runId, 'ok');
    await loadState();
  } catch (err) {
    setStatus('取消失败: ' + err.message, 'err');
  }
}

async function openReviewPack(runId) {
  try {
    const pack = await apiFetch('/api/runs/' + encodeURIComponent(runId) + '/review-pack', { method: 'POST', body: '{}' });
    showDrawer('3-Store Review Pack (' + runId + ')', pack.handoffMarkdown || JSON.stringify(pack, null, 2));
  } catch (err) {
    setStatus('生成 Review Pack 失败: ' + err.message, 'err');
  }
}

async function openAnnounce(runId) {
  try {
    const draft = await apiFetch('/api/runs/' + encodeURIComponent(runId) + '/announce', { method: 'POST', body: '{}' });
    showDrawer('双语公告草稿 (' + draft.tag + ')', '=== 中文 ===\\n' + draft.zh + '\\n\\n=== EN ===\\n' + draft.en);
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

function showDrawer(title, body) {
  document.getElementById('drawer-title').textContent = title;
  document.getElementById('drawer-body').textContent = body;
  document.getElementById('drawer-card').classList.remove('hidden');
}

function closeDrawer() {
  document.getElementById('drawer-card').classList.add('hidden');
}

async function copyDrawer() {
  const txt = document.getElementById('drawer-body').textContent || '';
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
        const detailedRuns = await Promise.all(
          runSummaries.slice(0, 20).map(async (s) => (await orchestrator.getRun(s.runId)) ?? s),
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
          }),
      });
    });
  });
}
